'use strict'

// Reads the shared Telegram artwork archive without sharing AXYON's primary DB.
const { Pool } = require('pg')

const MAX_IMAGE_BYTES = 19 * 1024 * 1024
let archiveDb = null
let schemaPromise = null

function config () {
  return {
    databaseUrl: String(process.env.AXYON_ARCHIVE_DATABASE_URL || '').trim(),
    botToken: String(process.env.TELEGRAM_CARD_ARCHIVE_BOT_TOKEN || '').trim(),
    chatId: String(process.env.TELEGRAM_CARD_ARCHIVE_CHAT_ID || '').trim()
  }
}

function pool () {
  const cfg = config()
  if (!cfg.databaseUrl) throw new Error('AXYON_ARCHIVE_DATABASE_URL is not configured.')
  if (!archiveDb) {
    archiveDb = new Pool({
      connectionString: cfg.databaseUrl,
      ssl: cfg.databaseUrl.includes('localhost') ? false : { rejectUnauthorized: false },
      max: 2,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    })
    archiveDb.on('error', error => console.warn('[AXYON archive] PostgreSQL idle client error:', error.message))
  }
  return archiveDb
}

async function ensureSchema () {
  if (!schemaPromise) {
    schemaPromise = pool().query(`
      CREATE TABLE IF NOT EXISTS axyon_artwork_claims (
        source_url TEXT PRIMARY KEY,
        archive_chat_id TEXT NOT NULL,
        claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        drop_code TEXT
      );
      CREATE INDEX IF NOT EXISTS axyon_artwork_claims_chat_idx
        ON axyon_artwork_claims(archive_chat_id, claimed_at);
    `).catch(error => {
      schemaPromise = null
      throw error
    })
  }
  return schemaPromise
}

function isImageBuffer (buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false
  return (
    (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) ||
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ||
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP' ||
    buffer.subarray(0, 3).toString('ascii') === 'GIF'
  )
}

async function telegramFileBuffer (fileId, token) {
  const apiUrl = new URL(`https://api.telegram.org/bot${token}/getFile`)
  apiUrl.searchParams.set('file_id', fileId)
  const metaResponse = await fetch(apiUrl, { signal: AbortSignal.timeout(15000) })
  if (!metaResponse.ok) throw new Error(`Telegram getFile returned HTTP ${metaResponse.status}.`)
  const meta = await metaResponse.json()
  if (!meta?.ok || !meta?.result?.file_path) throw new Error(meta?.description || 'Telegram did not return a file path.')
  const downloadUrl = `https://api.telegram.org/file/bot${token}/${meta.result.file_path}`
  const response = await fetch(downloadUrl, { signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw new Error(`Telegram artwork download returned HTTP ${response.status}.`)
  const declared = Number(response.headers.get('content-length') || 0)
  if (declared > MAX_IMAGE_BYTES) throw new Error('Archived artwork exceeds the image size limit.')
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length > MAX_IMAGE_BYTES || !isImageBuffer(buffer)) throw new Error('Telegram archive item is not a supported image.')
  return buffer
}

async function reserveRandomArtwork () {
  const cfg = config()
  if (!cfg.databaseUrl || !cfg.botToken || !cfg.chatId) return null
  await ensureSchema()
  const db = pool()
  const client = await db.connect()
  let row = null
  try {
    await client.query('BEGIN')
    const result = await client.query(`
      SELECT c.source_url, c.name, c.series, c.tier, c.media_url,
             c.telegram_file_id, c.telegram_media_type, c.archive_chat_id
      FROM shoob_cards c
      WHERE c.archive_chat_id::text = $1
        AND COALESCE(c.telegram_file_id, '') <> ''
        AND LOWER(COALESCE(c.telegram_media_type, 'photo')) IN ('photo', 'image')
        AND NOT EXISTS (
          SELECT 1 FROM axyon_artwork_claims a
          WHERE a.source_url = c.source_url
        )
      ORDER BY random()
      LIMIT 1
      FOR UPDATE OF c SKIP LOCKED
    `, [cfg.chatId])
    row = result.rows[0] || null
    if (!row) {
      await client.query('COMMIT')
      return null
    }
    await client.query(`
      INSERT INTO axyon_artwork_claims(source_url, archive_chat_id)
      VALUES($1, $2)
      ON CONFLICT(source_url) DO NOTHING
    `, [row.source_url, cfg.chatId])
    const claimed = await client.query('SELECT 1 FROM axyon_artwork_claims WHERE source_url=$1 AND archive_chat_id=$2', [row.source_url, cfg.chatId])
    if (!claimed.rowCount) throw new Error('Could not reserve the selected archive image.')
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }

  const reservation = {
    sourceUrl: row.source_url,
    committed: false,
    async release () {
      if (this.committed) return false
      await db.query('DELETE FROM axyon_artwork_claims WHERE source_url=$1 AND archive_chat_id=$2', [row.source_url, cfg.chatId])
      return true
    },
    async commit (dropCode) {
      await db.query('UPDATE axyon_artwork_claims SET drop_code=$2 WHERE source_url=$1 AND archive_chat_id=$3', [row.source_url, dropCode || null, cfg.chatId])
      this.committed = true
      return true
    }
  }

  try {
    const buffer = await telegramFileBuffer(row.telegram_file_id, cfg.botToken)
    return {
      buffer,
      source: 'Telegram Archive',
      sourceUrl: row.source_url,
      fileUrl: row.media_url || '',
      sourceArtist: '',
      series: row.series || '',
      archiveName: row.name || '',
      archiveFileId: row.telegram_file_id || '',
      archiveChatId: row.archive_chat_id || cfg.chatId,
      archiveTier: Number(row.tier || 0),
      archiveReservation: reservation
    }
  } catch (error) {
    await reservation.release().catch(() => {})
    throw error
  }
}

module.exports = { config, reserveRandomArtwork, telegramFileBuffer, isImageBuffer }
