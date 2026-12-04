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
