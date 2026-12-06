'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const arena = require('../src/daily-arena')

test('Daily Arena parses a two-character matchup', () => {
  assert.deepEqual(arena.optionsFromQuestion('Gojo vs Goku'), {
    question: 'Gojo vs Goku: who wins?', options: ['Gojo', 'Goku']
  })
  assert.deepEqual(arena.optionsFromQuestion('Rimuru versus Anos'), {
    question: 'Rimuru vs Anos: who wins?', options: ['Rimuru', 'Anos']
  })
})

test('Daily Arena rejects malformed or duplicate matchups', () => {
  assert.equal(arena.optionsFromQuestion('Gojo'), null)
  assert.equal(arena.optionsFromQuestion('Gojo vs Gojo'), null)
  assert.equal(arena.optionsFromQuestion(' vs Goku'), null)
})

test('Daily Arena random debate pool always provides two distinct options', () => {
  for (let i = 0; i < 30; i++) {
    const [question, a, b] = arena.randomDebate()
    assert.ok(question.length > 0)
    assert.ok(a && b && a !== b)
  }
})

test('Daily Arena local date uses YYYY-MM-DD in Nigeria timezone', () => {
  assert.match(arena.localDateKey(new Date('2026-12-04T12:00:00.000Z')), /^2026-12-04$/)
})

test('Daily Arena restores byte fields from PostgreSQL JSONB serialization', () => {
  const encoded = JSON.parse(JSON.stringify({ messageSecret: Buffer.from([1, 2, 3, 254]) }))
  const restored = arena.reviveBytes(encoded)
  assert.ok(Buffer.isBuffer(restored.messageSecret))
  assert.deepEqual([...restored.messageSecret], [1, 2, 3, 254])
})

test('Daily Arena restores numeric-key Uint8Array JSON objects', () => {
  const restored = arena.reviveBytes({ secret: { 0: 9, 1: 8, 2: 7 } })
  assert.ok(Buffer.isBuffer(restored.secret))
  assert.deepEqual([...restored.secret], [9, 8, 7])
})

test('Daily Arena normalizes WhatsApp device JIDs before vote decryption', () => {
  const baileys = { jidNormalizedUser: jid => jid.replace(/:\d+(?=@)/, '') }
  assert.equal(arena.normalJid('123456:44@lid', baileys), '123456@lid')
  assert.equal(arena.normalJid('2348012345678:2@s.whatsapp.net', baileys), '2348012345678@s.whatsapp.net')
})

test('Daily Arena maps decrypted SHA-256 option hashes to the original poll option', () => {
  const { createHash } = require('node:crypto')
  const selected = createHash('sha256').update(Buffer.from('Goku')).digest()
  assert.equal(arena.optionIndexForSelection(['Gojo', 'Goku'], selected), 1)
  assert.equal(arena.optionIndexForSelection(['Gojo', 'Goku'], Buffer.from('not-a-hash')), -1)
})


test('Daily Arena tries stored poll creator LID and voter PN/LID forms in order', () => {
  const baileys = { jidNormalizedUser: jid => jid.replace(/:\d+(?=@)/, '') }
  const candidates = arena.voteJidCandidates(
    { key: { participant: '555:4@lid', participantAlt: '2348012345678:2@s.whatsapp.net' } },
    { id: '2348099999999:1@s.whatsapp.net', lid: '777:8@lid' },
    { poll_creator_jid: '2348099999999:3@s.whatsapp.net', poll_creator_lid: '777:9@lid' },
    baileys
  )
  assert.deepEqual(candidates.creator, ['777@lid', '2348099999999@s.whatsapp.net'])
  assert.deepEqual(candidates.voter, ['2348012345678@s.whatsapp.net', '555@lid'])
})

test('Daily Arena accepts base64 and typed-array poll encryption bytes', () => {
  assert.deepEqual([...arena.bytes(new Uint8Array([1, 2, 3]))], [1, 2, 3])
  assert.deepEqual([...arena.bytes(Buffer.from([4, 5, 6]).toString('base64'))], [4, 5, 6])
})
