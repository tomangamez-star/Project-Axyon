'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'pg') return { Pool: class Pool {} }
  return originalLoad.call(this, request, parent, isMain)
}
const archive = require('../src/telegram-artwork-archive')
Module._load = originalLoad

test('Telegram archive adapter uses its own database environment variable', () => {
  const previous = {
    database: process.env.DATABASE_URL,
    archive: process.env.AXYON_ARCHIVE_DATABASE_URL,
    token: process.env.TELEGRAM_CARD_ARCHIVE_BOT_TOKEN,
    chat: process.env.TELEGRAM_CARD_ARCHIVE_CHAT_ID
  }
  process.env.DATABASE_URL = 'postgres://primary.example/axyon'
  process.env.AXYON_ARCHIVE_DATABASE_URL = 'postgres://archive.example/tempest'
  process.env.TELEGRAM_CARD_ARCHIVE_BOT_TOKEN = 'test-token'
  process.env.TELEGRAM_CARD_ARCHIVE_CHAT_ID = '-1001234567890'
  assert.deepEqual(archive.config(), {
    databaseUrl: 'postgres://archive.example/tempest',
    botToken: 'test-token',
    chatId: '-1001234567890'
  })
  for (const [key, value] of Object.entries({
    DATABASE_URL: previous.database,
    AXYON_ARCHIVE_DATABASE_URL: previous.archive,
    TELEGRAM_CARD_ARCHIVE_BOT_TOKEN: previous.token,
    TELEGRAM_CARD_ARCHIVE_CHAT_ID: previous.chat
  })) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

test('Telegram archive accepts JPEG, PNG and WebP image bytes and rejects non-images', () => {
  assert.equal(archive.isImageBuffer(Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08])), true)
  assert.equal(archive.isImageBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), true)
  assert.equal(archive.isImageBuffer(Buffer.from('RIFF0000WEBP', 'ascii')), true)
  assert.equal(archive.isImageBuffer(Buffer.from('not an image')), false)
})
