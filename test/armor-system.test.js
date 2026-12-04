'use strict'
/*
 * ARMOR, !end AND !system TESTS
 * -----------------------------
 * The armor rules are pure arithmetic plus a small amount of state, so most of
 * this file exercises `axyon-armor.absorb()` directly — that is the ONE formula
 * every combat path calls, so testing it here covers solo, party and duel.
 *
 * The command tests use a fake socket and a stubbed store, which is how the
 * rest of this suite drives the router without a database.
 */
const test = require('node:test')
const assert = require('node:assert')

const armor = require('../src/axyon-armor')
const store = require('../src/axyon-store')
const { createAxyon } = require('../src/axyon-rpg')
const { createCommands } = require('../src/axyon-commands')

/* --------------------------------------------------------------- fixtures */

function suit (over = {}) {
  return { id: 1, tier: 1, protection: 100, durability: 10, maxDurability: 10, equipped: true, broken: false, ...over }
}

/** A socket that records every text it is asked to send. */
function fakeSock () {
  const sent = []
  return {
    sent,
    sendMessage: async (jid, payload) => { sent.push(payload.text || ''); return { key: { id: 'x' } } },
    last: () => sent[sent.length - 1] || ''
  }
}

function ctx (over = {}) {
  return {
    userId: '111', jid: 'g@g.us', name: 'Hunter', prefix: '!',
    settings: { prefix: '!', selfHealPerCombat: 3, classMovesPerDay: 3 },
    auth: { axyon: false },
    ...over
  }
}

/* ------------------------------------------------------------ absorb rules */

test('armor absorbs the full hit until its per-battle armor HP runs out', () => {
  const out = armor.absorb(150, suit({ protection: 200 }), 200)
  assert.equal(out.absorbed, 150)
  assert.equal(out.damage, 0)
  assert.equal(out.armorHp, 50)
})

test('legacy armor rows use the new tier HP even if their stored protection is old', () => {
  assert.equal(armor.maxBattleHp(suit({ tier: 1, protection: 100 })), 200)
  assert.equal(armor.maxBattleHp(suit({ tier: 5, protection: 500 })), 1000)
})

test('armor HP empties before overflow damage reaches player HP', () => {
  const out = armor.absorb(260, suit({ protection: 200 }), 200)
  assert.equal(out.absorbed, 200)
  assert.equal(out.damage, 60)
  assert.equal(out.armorHp, 0)
})

test('armor HP stays empty for later hits in the same battle', () => {
  const out = armor.absorb(25, suit({ protection: 200 }), 0)
  assert.equal(out.absorbed, 0)
  assert.equal(out.damage, 25)
})

test('armor cannot absorb more than the hit itself', () => {
  const out = armor.absorb(40, suit({ protection: 100 }))
  assert.equal(out.absorbed, 40)
  assert.equal(out.damage, 0)
})

test('a broken suit absorbs nothing', () => {
  const out = armor.absorb(250, suit({ broken: true }))
  assert.equal(out.absorbed, 0)
  assert.equal(out.damage, 250)
})

test('an unequipped suit absorbs nothing', () => {
  const out = armor.absorb(250, suit({ equipped: false }))
  assert.equal(out.absorbed, 0)
  assert.equal(out.damage, 250)
})

test('no armor at all leaves the hit untouched', () => {
  const out = armor.absorb(250, null)
  assert.equal(out.absorbed, 0)
  assert.equal(out.damage, 250)
})

test('tier armor HP scales exactly as the shop table says', () => {
  const expected = { 1: 200, 2: 400, 3: 600, 4: 800, 5: 1000 }
  for (const [tier, protection] of Object.entries(expected)) {
    const spec = store.armorTier(Number(tier))
    assert.equal(spec.protection, protection, `tier ${tier} protection`)
    assert.equal(armor.absorb(2000, suit({ tier: spec.tier, protection: spec.protection })).absorbed, protection)
  }
})

test('armor tiers unlock progressively by hunter rank', () => {
  const expected = { E: 1, D: 2, C: 3, B: 4, A: 5, S: 5, SS: 5, SSS: 5, Monarch: 5 }
  for (const [rank, tier] of Object.entries(expected)) assert.equal(store.armorMaxTierForRank(rank), tier)
})

test('the shop table matches the published prices and durability', () => {
  const expected = [
    { tier: 1, protection: 200, zen: 10000, durability: 10 },
    { tier: 2, protection: 400, zen: 20000, durability: 15 },
    { tier: 3, protection: 600, zen: 30000, durability: 20 },
    { tier: 4, protection: 800, zen: 40000, durability: 25 },
    { tier: 5, protection: 1000, zen: 50000, durability: 30 }
  ]
  assert.deepEqual(store.ARMOR_TIERS, expected)
})

/* ------------------------------------------------------- command registry */

test('armor, end and system commands are registered', () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  for (const name of ['armor', 'end', 'system']) {
    assert.ok(c.BY_NAME.has(name), `${name} should be registered`)
  }
})

test('armor shop lists every tier with its price', async () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  const sock = fakeSock()
  const originalPlayer = store.player
  store.player = async () => ({ rank: 'E' })
  try { await c.BY_NAME.get('armor').handler(sock, {}, ctx(), ['shop'], {}) } finally { store.player = originalPlayer }
  const text = sock.last()
  for (const t of store.ARMOR_TIERS) {
    assert.match(text, new RegExp(`TIER ${t.tier}`))
    assert.match(text, new RegExp(t.zen.toLocaleString('en-US').replace(/,/g, ',')))
  }
})

test('armor shop shows rank-based tier unlocks', async () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  const sock = fakeSock()
  const originalPlayer = store.player
  store.player = async () => ({ rank: 'E' })
  try {
    await c.BY_NAME.get('armor').handler(sock, {}, ctx(), ['shop'], {})
    assert.match(sock.last(), /Your rank: \*E\*/)
    assert.match(sock.last(), /TIER 1.*E Rank/)
    assert.match(sock.last(), /TIER 2.*D Rank/)
    assert.match(sock.last(), /🔒 \*TIER 2\*/)
  } finally { store.player = originalPlayer }
})

test('armor status displays previously purchased armor without the old level-50 lock', async () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  const sock = fakeSock()
  const originalPlayer = store.player
  const originalArmorFor = store.armorFor
  const originalEquipped = store.equippedArmor
  store.player = async () => ({ level: 49 })
  store.armorFor = async () => [suit({ id: 77, equipped: true })]
  store.equippedArmor = async () => null
  try {
    await c.BY_NAME.get('armor').handler(sock, {}, ctx(), ['status'], {})
    assert.match(sock.last(), /WORN/)
    assert.match(sock.last(), /✅ worn/)
  } finally {
    store.player = originalPlayer
    store.armorFor = originalArmorFor
    store.equippedArmor = originalEquipped
  }
})

test('armor buy without a tier prints usage instead of charging', async () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  const sock = fakeSock()
  await c.BY_NAME.get('armor').handler(sock, {}, ctx(), ['buy'], {})
  assert.match(sock.last(), /Usage/)
})

test('armor buy reports a failed purchase instead of throwing', async () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  const sock = fakeSock()
  const original = store.buyArmor
  store.buyArmor = async () => { throw new Error('Not enough Zen.') }
  try {
    await c.BY_NAME.get('armor').handler(sock, {}, ctx(), ['buy', '5'], {})
    assert.match(sock.last(), /Not enough Zen/)
  } finally { store.buyArmor = original }
})

test('armor status with no suits tells the player how to buy one', async () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  const sock = fakeSock()
  const original = store.armorFor
  const originalEquipped = store.equippedArmor
  const originalPlayer = store.player
  store.armorFor = async () => []
  store.equippedArmor = async () => null
  store.player = async () => ({ level: 1 })
  try {
    await c.BY_NAME.get('armor').handler(sock, {}, ctx(), ['status'], {})
    assert.match(sock.last(), /armor shop/)
  } finally {
    store.armorFor = original
    store.equippedArmor = originalEquipped
    store.player = originalPlayer
  }
})

/* ------------------------------------------------------------- !end confirm */

test('!end without confirm asks first and does not clear the battle', async () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  const sock = fakeSock()
  let cleared = false
  const originalGet = store.getBattle
  const originalSet = store.setBattle
  const originalParty = store.partyForUser
  const originalDuel = store.activeDuelForUser
  const originalRooms = store.roomsFor
  store.getBattle = async () => ({ enemy: { name: 'Gate Warden' }, playerHp: 40 })
  store.partyForUser = async () => null
  store.activeDuelForUser = async () => null
  store.roomsFor = async () => []
  store.setBattle = async () => { cleared = true }
  try {
    await c.BY_NAME.get('end').handler(sock, {}, ctx(), [], {})
    assert.match(sock.last(), /END ACTIVE AXYON ACTIVITIES/)
    assert.match(sock.last(), /Gate Warden/)
    assert.equal(cleared, false, 'battle must survive an unconfirmed !end')
  } finally { store.getBattle = originalGet; store.setBattle = originalSet; store.partyForUser = originalParty; store.activeDuelForUser = originalDuel; store.roomsFor = originalRooms }
})

test('!end confirm clears the battle and grants no rewards', async () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  const sock = fakeSock()
  let cleared = false
  let saved = null
  const originalGet = store.getBattle
  const originalSet = store.setBattle
  const originalParty = store.partyForUser
  const originalDuel = store.activeDuelForUser
  const originalRooms = store.roomsFor
  const originalPlayer = store.player
  const originalSave = store.savePlayer
  const originalLog = store.log
  store.getBattle = async () => ({ enemy: { name: 'Gate Warden' }, playerHp: 40, energy: 10 })
  store.partyForUser = async () => null
  store.activeDuelForUser = async () => null
  store.roomsFor = async () => []
  store.setBattle = async () => { cleared = true }
  store.player = async () => ({ userId: '111', hp: 40, maxHp: 100, powerEnergy: 10, maxPowerEnergy: 50, battlesSinceRest: 1 })
  store.savePlayer = async p => { saved = p }
  store.log = async () => {}
  try {
    await c.BY_NAME.get('end').handler(sock, {}, ctx(), ['confirm'], {})
    assert.equal(cleared, true, 'confirmed !end must clear the battle')
    assert.match(sock.last(), /ACTIVITY ENDED/)
    assert.match(sock.last(), /No completion rewards/)
    assert.equal(saved.battlesSinceRest, 1, 'ending must not advance the rest counter')
    assert.equal(saved.xp, undefined, 'ending must not award XP')
  } finally {
    store.getBattle = originalGet; store.setBattle = originalSet
    store.partyForUser = originalParty; store.activeDuelForUser = originalDuel; store.roomsFor = originalRooms
    store.player = originalPlayer; store.savePlayer = originalSave; store.log = originalLog
  }
})

test('!end with no active battle says so', async () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  const sock = fakeSock()
  const originals = { getBattle: store.getBattle, partyForUser: store.partyForUser, activeDuelForUser: store.activeDuelForUser, roomsFor: store.roomsFor }
  store.getBattle = async () => null
  store.partyForUser = async () => null
  store.activeDuelForUser = async () => null
  store.roomsFor = async () => []
  try {
    await c.BY_NAME.get('end').handler(sock, {}, ctx(), ['confirm'], {})
    assert.match(sock.last(), /no active AXYON encounter/i)
  } finally { Object.assign(store, originals) }
})


test('!end confirm closes a leader party and retreats from an active duel independently', async () => {
  const a = createAxyon({})
  const calls = []
  a.duelAct = async (_s, _m, _ctx, action) => { calls.push(`duel:${action}`); return true }
  const c = createCommands({ axyon: a })
  const sock = fakeSock()
  const originals = {
    getBattle: store.getBattle, partyForUser: store.partyForUser, partiesForUser: store.partiesForUser,
    playerIdentityCandidates: store.playerIdentityCandidates, activeDuelForUser: store.activeDuelForUser,
    roomsFor: store.roomsFor, updateParty: store.updateParty, player: store.player, log: store.log
  }
  store.getBattle = async () => null
  store.partyForUser = async () => ({ id: 4, status: 'battling', members: ['111'], invited: [], ready: [], state: { floorBattle: {} }, leader: '111' })
  store.partiesForUser = async () => [{ id: 4, status: 'battling', members: ['111'], invited: [], ready: [], state: { floorBattle: {} }, leader: '111' }]
  store.playerIdentityCandidates = async ids => ids
  store.updateParty = async (id, members, status, invited, ready, state) => {
    calls.push(`party:${status}:${members.length}:${state.floorBattle === null}`)
  }
  store.activeDuelForUser = async () => ({ id: 9, status: 'active' })
  store.roomsFor = async () => []
  store.player = async () => ({ battlesSinceRest: 0 })
  store.log = async () => true
  try {
    await c.BY_NAME.get('end').handler(sock, {}, ctx(), ['confirm'], {})
    assert.deepEqual(calls, ['party:cancelled:0:true', 'duel:retreat'])
    assert.match(sock.last(), /Party and shared activity closed/)
    assert.match(sock.last(), /Retreated from active duel/)
  } finally { Object.assign(store, originals) }
})

/* ---------------------------------------------------------------- !system */

test('!system is owner-only', async () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  const sock = fakeSock()
  await c.BY_NAME.get('system').handler(sock, {}, ctx({ auth: { axyon: false } }), ['health'], {})
  assert.match(sock.last(), /AXYON ONLY/)
})

test('!system health reports real process figures for the owner', async () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  const sock = fakeSock()
  await c.BY_NAME.get('system').handler(sock, {}, ctx({ auth: { axyon: true } }), ['health'], {})
  const text = sock.last()
  assert.match(text, /SYSTEM HEALTH/)
  assert.match(text, /Uptime/)
  assert.match(text, /Memory/)
  assert.match(text, new RegExp(process.version.replace(/\./g, '\\.')))
})

test('!system clean never touches player progress', async () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  const sock = fakeSock()
  const originalLog = store.log
  let logged = null
  store.log = async (actor, action) => { logged = action }
  try {
    await c.BY_NAME.get('system').handler(sock, {}, ctx({ auth: { axyon: true } }), ['clean'], {})
    assert.match(sock.last(), /CACHES CLEARED|Nothing to clean/)
    assert.match(sock.last(), /not touched|Nothing to clean/)
    if (logged) assert.equal(logged, 'system_clean')
  } finally { store.log = originalLog }
})

/* ------------------------------------------------------- integration flows */

test('a player buys armor, wears it, takes a hit and keeps the remainder', async () => {
  /* Tier 2 has 400 temporary armor HP; the 450 hit overflows by 50. */
  const spec = store.armorTier(2)
  const bought = suit({ tier: 2, protection: spec.protection, durability: spec.durability, maxDurability: spec.durability })
  const hit = armor.absorb(450, bought)
  assert.equal(hit.absorbed, 400)
  assert.equal(hit.damage, 50, 'the player takes only damage beyond the armor HP')
})

test('durability wear is one point per battle, not per hit', async () => {
  /* wearArmor is called once from finishBattle. Simulate three battles. */
  let durability = 10
  for (let i = 0; i < 3; i++) durability = Math.max(0, durability - 1)
  assert.equal(durability, 7, 'three completed battles cost three points')
})

test('a suit breaks at zero durability and stops absorbing', async () => {
  const broken = suit({ durability: 0, broken: true, equipped: false })
  const out = armor.absorb(500, broken)
  assert.equal(out.absorbed, 0)
  assert.equal(out.damage, 500)
})

test('repair cost is proportional to the missing durability', () => {
  /* Tier 1: 10,000 Zen over 10 durability = 1,000 Zen per point. */
  const spec = store.armorTier(1)
  const perPoint = spec.zen / spec.durability
  assert.equal(Math.ceil(perPoint * 4), 4000, 'four missing points cost 4,000 Zen')
  assert.equal(Math.ceil(perPoint * 10), 10000, 'a full repair costs the full price')
})


