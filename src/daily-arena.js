'use strict'

/* Daily Arena: persisted WhatsApp native polls, group scheduling and vote standings. */
const { database } = require('./auth-store')
const { createHash } = require('crypto')

const DEBATES = [
  ['Satoru Gojo vs Son Goku', 'Gojo', 'Goku'],
  ['Sung Jinwoo vs Rimuru Tempest', 'Sung Jinwoo', 'Rimuru'],
  ['Naruto Uzumaki vs Ichigo Kurosaki', 'Naruto', 'Ichigo'],
  ['Saitama vs Goku', 'Saitama', 'Goku'],
  ['Levi Ackerman vs Kakashi Hatake', 'Levi', 'Kakashi'],
  ['Anos Voldigoad vs Rimuru Tempest', 'Anos', 'Rimuru'],
  ['Luffy vs Naruto', 'Luffy', 'Naruto'],
  ['Sukuna vs Makima', 'Sukuna', 'Makima'],
  ['Gojo vs Makima', 'Gojo', 'Makima'],
  ['Jinwoo vs Ainz Ooal Gown', 'Jinwoo', 'Ainz']
]
const activeTimers = new Map()
const livePollMessages = new Map()
let scheduler = null
let baileysRef = null

function pool () {
  const p = database()
  if (!p) throw Object.assign(new Error('DATABASE_URL is required for Daily Arena.'), { status: 503 })
  return p
}

async function ensureSchema () {
  await pool().query(`
    CREATE TABLE IF NOT EXISTS axyon_arena_polls (
      id TEXT PRIMARY KEY,
      group_jid TEXT NOT NULL,
      message_id TEXT NOT NULL,
      question TEXT NOT NULL,
      options JSONB NOT NULL,
      message JSONB,
      poll_creator_jid TEXT,
      poll_creator_lid TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      is_automatic BOOLEAN NOT NULL DEFAULT FALSE,
      local_date TEXT,
      closes_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      closed_at TIMESTAMPTZ,
      result JSONB,
      verdict TEXT,
      UNIQUE(group_jid, local_date)
    );
    ALTER TABLE axyon_arena_polls ADD COLUMN IF NOT EXISTS poll_creator_jid TEXT;
    ALTER TABLE axyon_arena_polls ADD COLUMN IF NOT EXISTS poll_creator_lid TEXT;
    CREATE INDEX IF NOT EXISTS axyon_arena_polls_open_idx ON axyon_arena_polls(status, closes_at);
    CREATE TABLE IF NOT EXISTS axyon_arena_votes (
      poll_id TEXT NOT NULL REFERENCES axyon_arena_polls(id) ON DELETE CASCADE,
      voter_jid TEXT NOT NULL,
      option_index INT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY(poll_id, voter_jid)
    );
    CREATE TABLE IF NOT EXISTS axyon_arena_participants (
      group_jid TEXT NOT NULL,
      voter_jid TEXT NOT NULL,
      votes_count INT NOT NULL DEFAULT 0,
      last_vote_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY(group_jid, voter_jid)
    );
  `)
}

function localParts (date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: process.env.AXYON_ARENA_TIMEZONE || 'Africa/Lagos',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date)
  return Object.fromEntries(parts.map(p => [p.type, p.value]))
}
function localDateKey (date = new Date()) {
  const p = localParts(date)
  return `${p.year}-${p.month}-${p.day}`
}
function randomDebate () { return DEBATES[Math.floor(Math.random() * DEBATES.length)] }
function cleanQuestion (s) { return String(s || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240) }
function optionsFromQuestion (question) {
  const match = String(question).match(/^(.+?)\s+(?:vs\.?|versus)\s+(.+)$/i)
  if (!match) return null
  const a = cleanQuestion(match[1]); const b = cleanQuestion(match[2])
  if (!a || !b || a.toLowerCase() === b.toLowerCase()) return null
  return { question: `${a} vs ${b}: who wins?`, options: [a, b] }
}

async function getPoll (id) {
  const r = await pool().query('SELECT * FROM axyon_arena_polls WHERE id=$1', [id])
  return r.rows[0] || null
}
async function getPollByMessage (messageId) {
  const r = await pool().query("SELECT * FROM axyon_arena_polls WHERE message_id=$1 AND status='open' ORDER BY created_at DESC LIMIT 1", [String(messageId)])
  return r.rows[0] || null
}

function byteReplacer (_key, value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { __axyonBytes: Buffer.from(value).toString('base64') }
  return value
}
function reviveBytes (value) {
  if (!value || typeof value !== 'object') return value
  if (typeof value.__axyonBytes === 'string') return Buffer.from(value.__axyonBytes, 'base64')
  if (value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data)
  if (!Array.isArray(value)) {
    const keys = Object.keys(value)
    if (keys.length && keys.every(k => /^\d+$/.test(k))) {
      const nums = keys.sort((a,b) => Number(a)-Number(b)).map(k => value[k])
      if (nums.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return Buffer.from(nums)
    }
    for (const key of keys) value[key] = reviveBytes(value[key])
    return value
  }
  return value.map(reviveBytes)
}
function normalJid (value, baileys) {
  if (!value || typeof value !== 'string') return ''
  try { return baileys?.jidNormalizedUser ? baileys.jidNormalizedUser(value) : value.replace(/:\d+(?=@)/, '') } catch { return value.replace(/:\d+(?=@)/, '') }
}
function uniqueJids (values, baileys) {
  return [...new Set((values || []).map(value => normalJid(value, baileys)).filter(Boolean))]
}
function bytes (value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value === 'string' && value) return Buffer.from(value, 'base64')
  return null
}
function voteJidCandidates (incoming, user, poll, baileys) {
  const key = incoming?.key || {}
  return {
    creator: uniqueJids([
      poll?.poll_creator_lid, user?.lid,
      poll?.poll_creator_jid, user?.id,
      incoming?.pollCreationMessageKey?.participantAlt,
      incoming?.pollCreationMessageKey?.participant
    ], baileys),
    voter: uniqueJids([
      key.participantAlt, key.participant, key.senderPn, key.senderLid,
      key.remoteJidAlt,
      key.fromMe ? user?.lid : null,
      key.fromMe ? user?.id : null,
      incoming?.participantAlt, incoming?.participant
    ], baileys)
  }
}
async function createPoll (sock, { jid, question, options, durationMinutes = 360, automatic = false, localDate = null, pin = true }) {
  await ensureSchema()
  if (!String(jid).endsWith('@g.us')) throw new Error('Daily Arena polls can only be sent to WhatsApp groups.')
  const id = `arena_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const closesAt = new Date(Date.now() + Math.max(5, Math.min(1440, Number(durationMinutes) || 360)) * 60000)
  const sent = await sock.sendMessage(jid, { poll: { name: cleanQuestion(question), values: options.map(cleanQuestion), selectableCount: 1 } })
  if (!sent?.key?.id) throw new Error('WhatsApp did not return a poll message ID.')
  const message = sent.message || null
  const creatorJid = normalJid(sock.user?.id || '', baileysRef)
  const creatorLid = normalJid(sock.user?.lid || '', baileysRef)
  await pool().query(`INSERT INTO axyon_arena_polls(id,group_jid,message_id,question,options,message,poll_creator_jid,poll_creator_lid,is_automatic,local_date,closes_at)
    VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10,$11)`, [
    id, jid, sent.key.id, question, JSON.stringify(options),
    message ? JSON.stringify(message, byteReplacer) : null,
    creatorJid || null, creatorLid || null, !!automatic, localDate, closesAt.toISOString()
  ])
  if (message) livePollMessages.set(String(sent.key.id), message)
  let pinned = false
  if (pin) {
    try {
      await sock.sendMessage(jid, { pin: { type: 1, time: 86400, key: sent.key } })
      pinned = true
    } catch {}
  }
  return { id, key: sent.key, closesAt, pinned }
}

async function updateVotes (messageId, pollUpdates, baileys) {
  const poll = await getPollByMessage(messageId)
  if (!poll || poll.status !== 'open' || new Date(poll.closes_at).getTime() <= Date.now()) return false
  const savedMessage = poll.message && typeof poll.message === 'string' ? JSON.parse(poll.message) : poll.message
  const creation = livePollMessages.get(String(messageId)) || (savedMessage && baileys?.proto?.Message?.fromObject ? baileys.proto.Message.fromObject(reviveBytes(savedMessage)) : reviveBytes(savedMessage))
  const aggregateFn = baileys?.getAggregateVotesInPollMessage
  if (!creation || typeof aggregateFn !== 'function') return false
  let aggregate
  try { aggregate = aggregateFn({ message: creation, pollUpdates }) } catch { return false }
  if (!Array.isArray(aggregate)) return false
  const client = await pool().connect()
  try {
    await client.query('BEGIN')
    for (let i = 0; i < aggregate.length; i++) {
      for (const voter of (aggregate[i]?.voters || [])) {
        const voterJid = String(voter)
        if (!voterJid || voterJid === 'undefined') continue
        const saved = await client.query(`INSERT INTO axyon_arena_votes(poll_id,voter_jid,option_index) VALUES($1,$2,$3)
          ON CONFLICT(poll_id,voter_jid) DO UPDATE SET option_index=EXCLUDED.option_index,updated_at=NOW()
          RETURNING (xmax = 0) AS first_vote`, [poll.id, voterJid, i])
        if (saved.rows[0]?.first_vote) {
          await client.query(`INSERT INTO axyon_arena_participants(group_jid,voter_jid,votes_count,last_vote_at)
            VALUES($1,$2,1,NOW()) ON CONFLICT(group_jid,voter_jid) DO UPDATE SET votes_count=axyon_arena_participants.votes_count+1,last_vote_at=NOW()`, [poll.group_jid, voterJid])
        }
      }
    }
    await client.query('COMMIT')
    return true
  } catch (e) { await client.query('ROLLBACK'); throw e } finally { client.release() }
}

async function tally (pollId) {
  const poll = await getPoll(pollId)
  if (!poll) return null
  const rows = (await pool().query('SELECT option_index,COUNT(*)::int AS votes FROM axyon_arena_votes WHERE poll_id=$1 GROUP BY option_index', [pollId])).rows
  const counts = (poll.options || []).map((name, index) => ({ name, votes: Number(rows.find(r => Number(r.option_index) === index)?.votes || 0) }))
  const total = counts.reduce((n, x) => n + x.votes, 0)
  return { poll, counts: counts.map(x => ({ ...x, percent: total ? Math.round(x.votes * 100 / total) : 0 })), total }
}

async function researchMatchup (question) {
  const key = String(process.env.SERPAPI_API_KEY || '').trim()
  if (!key) return []
  const queries = [`${question} official abilities feats`, `Death Battle episode analysis ${question} site:deathbattle.com OR site:deathbattle.fandom.com`]
  const collected = []
  for (const q of queries) {
    try {
      const url = new URL('https://serpapi.com/search.json')
      url.searchParams.set('engine', 'google')
      url.searchParams.set('q', q)
      url.searchParams.set('api_key', key)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 7000)
      const response = await fetch(url, { signal: controller.signal })
      clearTimeout(timer)
      if (!response.ok) continue
      const data = await response.json()
      for (const item of (data.organic_results || []).slice(0, 4)) {
        if (!item.link || !item.snippet) continue
        collected.push({ title: String(item.title || '').slice(0, 160), link: String(item.link).slice(0, 500), snippet: String(item.snippet).slice(0, 500) })
      }
    } catch {}
  }
  const seen = new Set()
  return collected.filter(x => !seen.has(x.link) && seen.add(x.link)).slice(0, 8)
}

async function buildVerdict ({ question, counts, total, ai, aiEnabled = true }) {
  if (!total) return 'No votes were recorded before the deadline, so there is no group winner. The matchup remains open for debate.'
  if (!aiEnabled) return `The group voted ${counts.map(x => `${x.name} ${x.percent}%`).join(' versus ')}. AI analysis is disabled in Daily Arena settings.`
  const sources = await researchMatchup(question)
  const result = await ai?.generateArenaVerdict?.({ question, counts, total, sources }).catch(() => null)
  const text = result || `The group voted ${counts.map(x => `${x.name} ${x.percent}%`).join(' versus ')}. That's the community result, not a verified power-scaling statistic. A researched independent verdict is unavailable right now, so AXYON won't pretend to have checked external sources.`
  const refs = sources.length ? `\n\n*Research checked:*\n${sources.slice(0, 4).map(s => `• ${s.title} — ${s.link}`).join('\n')}` : '\n\n_No external search results were available for this debate. No internet-wide percentages or Death Battle verdicts are claimed._'
  return `${text}${refs}`
}

async function closePoll (sock, pollId, ai, { force = false, aiEnabled = true } = {}) {
  const poll = await getPoll(pollId)
  if (!poll || poll.status !== 'open') return null
  if (!force && new Date(poll.closes_at).getTime() > Date.now()) return null
  const result = await tally(pollId)
  const verdict = await buildVerdict({ question: poll.question, counts: result.counts, total: result.total, ai, aiEnabled })
  const closed = await pool().query("UPDATE axyon_arena_polls SET status='closed',closed_at=NOW(),result=$2::jsonb,verdict=$3 WHERE id=$1 AND status='open' RETURNING id", [pollId, JSON.stringify({ counts: result.counts, total: result.total }), verdict])
  if (!closed.rowCount) return null
  const lines = result.counts.map(x => `• *${x.name}:* ${x.votes} votes (${x.percent}%)`)
  const text = `⚔️ *DAILY ARENA — FINAL VERDICT*\n\n*${poll.question}*\n\n${lines.join('\n')}\n\nTotal votes: *${result.total}*\n\n🤖 *AXYON'S ANALYSIS*\n${verdict}\n\n_The poll is closed in AXYON's records. WhatsApp's native poll itself may still accept votes._`
  await sock.sendMessage(poll.group_jid, { text })
  activeTimers.delete(pollId)
  return result
}

async function closeDue (sock, ai, settings = {}) {
  await ensureSchema()
  const due = (await pool().query("SELECT id FROM axyon_arena_polls WHERE status='open' AND closes_at<=NOW() ORDER BY closes_at LIMIT 30")).rows
  for (const row of due) await closePoll(sock, row.id, ai, { aiEnabled: settings.arenaAiVerdict !== false }).catch(() => {})
}

async function runDaily (sock, settings) {
  const selected = Array.isArray(settings.autoArenaGroups) ? settings.autoArenaGroups : []
  if (!selected.length) return
  const groups = (await pool().query("SELECT group_jid FROM axyon_groups WHERE enabled=TRUE AND status='ACTIVE' AND group_jid=ANY($1::text[])", [selected])).rows
  const now = localParts()
  const targetTime = String(settings.arenaDailyTime || '18:00')
  if (`${now.hour}:${now.minute}` !== targetTime) return
  const today = localDateKey()
  for (const row of groups) {
    const already = await pool().query('SELECT 1 FROM axyon_arena_polls WHERE group_jid=$1 AND local_date=$2 LIMIT 1', [row.group_jid, today])
    const active = await pool().query("SELECT 1 FROM axyon_arena_polls WHERE group_jid=$1 AND status='open' LIMIT 1", [row.group_jid])
    if (already.rowCount || active.rowCount) continue
    const [question, a, b] = randomDebate()
    try {
      await createPoll(sock, { jid: row.group_jid, question: `⚔️ DAILY ARENA: ${question}?`, options: [a, b], durationMinutes: settings.arenaDurationMinutes || 360, automatic: true, localDate: today, pin: settings.arenaAutoPin !== false })
    } catch (e) {
      if (e.code !== '23505') throw e
    }
  }
}

function start (sock, { ai, baileys, logger } = {}) {
  baileysRef = baileys || baileysRef
  if (scheduler) clearInterval(scheduler)
  void ensureSchema().catch(e => logger?.warn?.({ err: e }, 'Daily Arena schema setup failed'))
  scheduler = setInterval(async () => {
    try {
      await ensureSchema()
      const settings = await require('./axyon-store').settings()
      await runDaily(sock, settings)
      await closeDue(sock, ai, settings)
    } catch (e) { logger?.warn?.({ err: e }, 'Daily Arena scheduler tick failed') }
  }, 30000)
  scheduler.unref?.()
  return scheduler
}

function optionIndexForSelection (optionNames, selectedHashValue) {
  const selectedHash = Buffer.from(selectedHashValue)
  return (Array.isArray(optionNames) ? optionNames : []).findIndex(name =>
    createHash('sha256').update(Buffer.from(String(name))).digest().equals(selectedHash)
  )
}

async function removeDecryptedVote (poll, voterJid) {
  if (!poll || !voterJid) return false
  const client = await pool().connect()
  try {
    await client.query('BEGIN')
    const removed = await client.query('DELETE FROM axyon_arena_votes WHERE poll_id=$1 AND voter_jid=$2 RETURNING poll_id', [poll.id, voterJid])
    if (removed.rowCount) {
      await client.query(`UPDATE axyon_arena_participants SET votes_count=GREATEST(votes_count-1,0),last_vote_at=NOW()
        WHERE group_jid=$1 AND voter_jid=$2`, [poll.group_jid, voterJid])
      await client.query('DELETE FROM axyon_arena_participants WHERE group_jid=$1 AND voter_jid=$2 AND votes_count<=0', [poll.group_jid, voterJid])
    }
    await client.query('COMMIT')
    return !!removed.rowCount
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}

async function saveDecryptedVote (poll, voterJid, selectedOptions) {
  if (!poll || !voterJid || !Array.isArray(selectedOptions)) return false
  if (!selectedOptions.length) return removeDecryptedVote(poll, voterJid)
  const optionIndex = optionIndexForSelection(poll.options, selectedOptions[0])
  if (optionIndex < 0) return false
  const client = await pool().connect()
  try {
    await client.query('BEGIN')
    const saved = await client.query(`INSERT INTO axyon_arena_votes(poll_id,voter_jid,option_index) VALUES($1,$2,$3)
      ON CONFLICT(poll_id,voter_jid) DO UPDATE SET option_index=EXCLUDED.option_index,updated_at=NOW()
      RETURNING (xmax = 0) AS first_vote`, [poll.id, voterJid, optionIndex])
    if (saved.rows[0]?.first_vote) {
      await client.query(`INSERT INTO axyon_arena_participants(group_jid,voter_jid,votes_count,last_vote_at)
        VALUES($1,$2,1,NOW()) ON CONFLICT(group_jid,voter_jid) DO UPDATE SET votes_count=axyon_arena_participants.votes_count+1,last_vote_at=NOW()`, [poll.group_jid, voterJid])
    }
    await client.query('COMMIT')
    return true
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}

/**
 * Baileys 7.0.1 currently receives pollUpdateMessage inside messages.upsert,
 * but its internal decrypt-and-emit block is commented out. Decrypt here using
 * the original poll's persisted messageSecret, then save the selected option.
 */
async function handleIncomingMessages (messages, baileys, user, logger) {
  const decrypt = baileys?.decryptPollVote
  if (typeof decrypt !== 'function') return
  for (const incoming of messages || []) {
    try {
      const content = baileys?.normalizeMessageContent?.(incoming?.message) || incoming?.message || {}
      const update = content.pollUpdateMessage
      const creationKey = update?.pollCreationMessageKey
      const pollId = creationKey?.id
      const vote = update?.vote
      if (!pollId || !vote?.encPayload || !vote?.encIv) continue

      const poll = await getPollByMessage(pollId).catch(() => null)
      if (!poll || poll.status !== 'open' || new Date(poll.closes_at).getTime() <= Date.now()) continue

      let creation
      try {
        const saved = poll.message && typeof poll.message === 'string' ? JSON.parse(poll.message) : poll.message
        creation = baileys?.proto?.Message?.fromObject
          ? baileys.proto.Message.fromObject(reviveBytes(saved))
          : reviveBytes(saved)
      } catch { creation = null }

      const secret = bytes(creation?.messageContextInfo?.messageSecret)
      if (!secret?.length) {
        logger?.warn?.({ pollId }, 'Daily Arena cannot decrypt vote: stored poll message has no messageSecret')
        continue
      }

      const { creator: creatorCandidates, voter: voterCandidates } =
        voteJidCandidates(incoming, user, poll, baileys)

      let decrypted = null
      let voter = ''
      let creator = ''
      const payload = {
        encPayload: bytes(vote.encPayload),
        encIv: bytes(vote.encIv)
      }
      if (!payload.encPayload?.length || !payload.encIv?.length) continue

      // WhatsApp may address the creator and voter using different PN/LID
      // forms. Try the recorded creator LID first, then every available
      // normalised form; never assume both sides use the same JID namespace.
      for (const creatorJid of creatorCandidates) {
        for (const voterJid of voterCandidates) {
          try {
            const result = await decrypt(payload, {
              pollEncKey: secret,
              pollCreatorJid: creatorJid,
              pollMsgId: String(pollId),
              voterJid
            })
            if (result && Array.isArray(result.selectedOptions)) {
              decrypted = result
              creator = creatorJid
              voter = voterJid
              break
            }
          } catch { /* try the next PN/LID combination */ }
        }
        if (decrypted) break
      }

      if (!decrypted || !voter) {
        logger?.warn?.({
          pollId,
          creatorCandidates: creatorCandidates.length,
          voterCandidates: voterCandidates.length,
          keyParticipant: key.participant || null,
          keyParticipantAlt: key.participantAlt || null
        }, 'Daily Arena poll vote decryption failed for all PN/LID combinations')
        continue
      }

      const ok = await saveDecryptedVote(poll, voter, decrypted.selectedOptions).catch(error => {
        logger?.warn?.({ err: error, pollId }, 'Daily Arena could not save decrypted vote')
        return false
      })
      if (ok) logger?.debug?.({ pollId, voter, creator, withdrawn: decrypted.selectedOptions.length === 0 }, 'Daily Arena vote recorded')
    } catch (error) {
      logger?.warn?.({ err: error, messageId: incoming?.key?.id }, 'Daily Arena could not process inbound poll update')
    }
  }
}

async function handleMessageUpdates (updates, baileys, logger) {
  for (const entry of updates || []) {
    const messageId = entry?.key?.id
    const pollUpdates = entry?.update?.pollUpdates
    if (!messageId || !Array.isArray(pollUpdates) || !pollUpdates.length) continue
    await updateVotes(messageId, pollUpdates, baileys).catch(error => logger?.warn?.({ err: error, messageId }, 'Daily Arena aggregate poll update failed'))
  }
}

async function leaderboard (jid, limit = 10) {
  await ensureSchema()
  return (await pool().query(`SELECT voter_jid, votes_count FROM axyon_arena_participants WHERE group_jid=$1 ORDER BY votes_count DESC,last_vote_at ASC LIMIT $2`, [jid, Math.max(1, Math.min(25, Number(limit) || 10))])).rows
}
async function activePoll (jid) {
  await ensureSchema()
  const r = await pool().query("SELECT id,question,options,closes_at,message_id FROM axyon_arena_polls WHERE group_jid=$1 AND status='open' ORDER BY created_at DESC LIMIT 1", [jid])
  return r.rows[0] || null
}
async function history (jid, limit = 5) {
  await ensureSchema()
  return (await pool().query("SELECT question,status,created_at,result,verdict FROM axyon_arena_polls WHERE group_jid=$1 ORDER BY created_at DESC LIMIT $2", [jid, Math.max(1, Math.min(20, Number(limit) || 5))])).rows
}

module.exports = { start, createPoll, handleIncomingMessages, handleMessageUpdates, closePoll, getPoll, activePoll, leaderboard, history, randomDebate, optionsFromQuestion, ensureSchema, localDateKey, localParts, reviveBytes, normalJid, uniqueJids, bytes, voteJidCandidates, optionIndexForSelection }
