'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const store = require('../src/axyon-store')
const { createCommands } = require('../src/axyon-commands')
const { createAxyon, applyProgress } = require('../src/axyon-rpg')

test('!xp shows a progress bar, lifetime XP, daily earnings and training allowance', async () => {
  const originalPlayer = store.player
  const originalNeed = store.xpNeed
  store.player = async () => ({ name: 'Hunter', rank: 'S', level: 12, xp: 80, xpTotal: 5000, xpToday: 45, trainingXpToday: 10 })
  store.xpNeed = () => 700
  let sent = ''
  const axyon = createAxyon({})
  axyon.send = async (_sock, _jid, _message, text) => { sent = text; return true }
  try {
    const commands = createCommands({ axyon })
    await commands.BY_NAME.get('xp').handler({}, {}, { userId: 'hunter-1', jid: 'chat', prefix: '!' })
    assert.match(sent, /HUNTER EXPERIENCE/)
    assert.match(sent, /▰/)
    assert.match(sent, /Lifetime XP: \*5,000\*/)
    assert.match(sent, /Battles and other sources: \*35 XP\*/)
    assert.match(sent, /Training today: \*10 \/ 25 XP\*/)
  } finally { store.player = originalPlayer; store.xpNeed = originalNeed }
})

test('progress rewards increase lifetime XP independently from current level XP', () => {
  const player = { name: 'Hunter', rank: 'E', level: 1, grade: 1, xp: 20, xpTotal: 120, zen: 0, coins: 0, maxMp: 0, mp: 0, maxHp: 100, hp: 100, atk: 6, def: 4, str: 5, vit: 5, sta: 5, per: 5 }
  const result = applyProgress(player, { xp: 50 })
  assert.equal(result.player.xp, 70)
  assert.equal(result.player.xpTotal, 170)
})
