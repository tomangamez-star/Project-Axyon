'use strict'
/*
 * AXYON RPG tests — progression, combat, economy limits, command registry
 * and the admin moderation surface. No database required: these exercise the
 * pure logic and the registries, which is where the manuscript rules live.
 */
const test = require('node:test')
const assert = require('node:assert')

const store = require('../src/axyon-store')
const storeSource = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/axyon-store.js'), 'utf8')
const commandSource = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/axyon-commands.js'), 'utf8')
const rpg = require('../src/axyon-rpg')
const { createAxyon } = require('../src/axyon-rpg')
const { createCommands } = require('../src/axyon-commands')
const { createAxyonAdmin } = require('../src/axyon-admin')

function freshPlayer (over = {}) {
  return {
    userId: '1', name: 'Hunter', rank: 'E', level: 1, grade: 1, xp: 0, zen: 0, coins: 0,
    hp: 100, maxHp: 100, atk: 6, def: 4, spd: 5, powerEnergy: 50, maxPowerEnergy: 50,
    stage: 1, wins: 0, losses: 0, battlesSinceRest: 0, zenToday: 0, xpToday: 0,
    trainingXpToday: 0, trainingUsesToday: 0, statPoints: 0, dayKey: '', class: 'Fighter',
    classMovesUsed: 0, healUses: 0, cardUses: 0, lastDaily: null, ...over
  }
}

/* ------------------------------------------------------------- manuscript */


test('owner progression and command-combo commands are registered', () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  for (const name of ['givezen', 'takezen', 'givecoins', 'takecoins', 'setlevel', 'setrank', 'setgrade', 'setwins', 'givepoints', 'statpoints', 'allocate', 'transfer', 'cc']) {
    assert.ok(c.BY_NAME.has(name), `${name} should be registered`)
  }
})



test('global purge command and resetall alias are registered', () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  assert.ok(c.BY_NAME.has('purge'))
  assert.ok(c.BY_NAME.has('resetall'))
  assert.equal(c.BY_NAME.get('resetall'), c.BY_NAME.get('purge'))
})


test('the next combat patch commands are registered', () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  for (const name of ['heavy', 'dodge', 'block', 'battleinfo', 'rest', 'train', 'power', 'convert']) {
    assert.ok(c.BY_NAME.has(name), `${name} should be registered`)
  }
})

test('default prefix is ! and registration is !arise', () => {
  assert.strictEqual(store.DEFAULT_SETTINGS.prefix, '!')
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  assert.ok(c.BY_NAME.has('arise'))
})

test('combat allowances match the manuscript', () => {
  assert.strictEqual(store.DEFAULT_SETTINGS.selfHealPerCombat, 5)
  assert.strictEqual(store.DEFAULT_SETTINGS.classMovesPerDay, 3)
  assert.strictEqual(store.DEFAULT_SETTINGS.cardAbilitiesPerDay, 3)
})

test('party is minimum 2, default maximum 5', () => {
  assert.strictEqual(store.DEFAULT_SETTINGS.partyMin, 2)
  assert.strictEqual(store.DEFAULT_SETTINGS.partyMax, 5)
})

test('early-game attack sits in the 5-7 band', () => {
  assert.ok(store.BASE_ATK >= 5 && store.BASE_ATK <= 7)
})

test('Power Energy spans 50 to 220', () => {
  assert.strictEqual(store.POWER_ENERGY_BASE, 50)
  assert.strictEqual(store.POWER_ENERGY_CAP, 220)
  assert.strictEqual(rpg.powerEnergyForRank('E'), 50)
  assert.strictEqual(rpg.powerEnergyForRank('Monarch'), 220)
})

test('the stage ladder preserves its first three stages and adds five new stages', () => {
  assert.strictEqual(store.ORIGINAL_STAGES.length, 8)
  assert.deepStrictEqual(store.ORIGINAL_STAGES.slice(0, 3).map(row => row.key), ['stage_1', 'stage_2', 'stage_3'])
})
test('the dungeon floor catalogue now covers floors one through twenty', () => {
  assert.strictEqual(store.ORIGINAL_FLOORS.length, 20)
  assert.deepStrictEqual(store.ORIGINAL_FLOORS.map(row => row.ordinal), Array.from({ length: 20 }, (_, i) => i + 1))
  assert.ok(store.ORIGINAL_FLOORS[14].boss && store.ORIGINAL_FLOORS[19].boss)
})

test('rank ladder runs E to Monarch', () => {
  assert.strictEqual(store.rankForLevel(1), 'E')
  assert.strictEqual(store.rankForLevel(10), 'D')
  assert.strictEqual(store.rankForLevel(70), 'SSS')
  assert.strictEqual(store.rankForLevel(80), 'Monarch')
})

/* ------------------------------------------------------------ progression */

test('xp accumulates and levels up', () => {
  const r = rpg.applyProgress(freshPlayer(), { xp: 150, zen: 100 })
  assert.strictEqual(r.player.level, 2)
  assert.strictEqual(r.player.xp, 0)
  assert.strictEqual(r.player.zen, 100)
})

test('progression can award Coins alongside XP and Zen', () => {
  const r = rpg.applyProgress(freshPlayer(), { xp: 10, zen: 20, coins: 250 })
  assert.strictEqual(r.player.xp, 10)
  assert.strictEqual(r.player.zen, 20)
  assert.strictEqual(r.player.coins, 250)
})

test('every level gained from one XP reward grants five unspent stat points', () => {
  const p = freshPlayer({ statPoints: 2 })
  const one = store.xpNeed(1)
  const two = store.xpNeed(2)
  const three = store.xpNeed(3)
  const r = rpg.applyProgress(p, { xp: one + two + three })
  assert.equal(r.player.level, 4)
  assert.equal(r.player.statPoints, 17)
  assert.equal(r.events.filter(event => event.type === 'level').length, 3)
})

test('training allowance rises by five for every rank', () => {
  const expected = { E: 5, D: 10, C: 15, B: 20, A: 25, S: 30, SS: 35, SSS: 40, Monarch: 45 }
  for (const [rank, cap] of Object.entries(expected)) assert.equal(rpg.trainingUsesCapForRank(rank), cap)
})

test('grade-up at level 10 grants +4 ATK while max HP stays 100', () => {
  const p = freshPlayer({ level: 9 })
  const r = rpg.applyProgress(p, { xp: store.xpNeed(9) })
  assert.strictEqual(r.player.level, 10)
  assert.strictEqual(r.player.grade, 2)
  assert.strictEqual(r.player.maxHp, 100)
  assert.strictEqual(r.player.atk, 10)
})

test('grade-up does not repeat while inside the same band', () => {
  const p = freshPlayer({ level: 10, grade: 2, maxHp: 100, atk: 10 })
  const r = rpg.applyProgress(p, { xp: 10 })
  assert.strictEqual(r.player.grade, 2)
  assert.strictEqual(r.player.maxHp, 100)
})

test('grade 3 arrives at level 20', () => {
  const p = freshPlayer({ level: 19, grade: 2, maxHp: 190, atk: 10 })
  const r = rpg.applyProgress(p, { xp: store.xpNeed(19) })
  assert.strictEqual(r.player.level, 20)
  assert.strictEqual(r.player.grade, 3)
  assert.strictEqual(r.player.maxHp, 200)
})

test('max HP is 100 through level 10 and level times 10 from level 11', () => {
  for (let level = 1; level <= 10; level++) assert.equal(store.maxHpForLevel(level), 100)
  assert.equal(store.maxHpForLevel(11), 110)
  assert.equal(store.maxHpForLevel(14), 140)
})

test('level 10 to 11 raises max HP to 110 without free healing', () => {
  const p = freshPlayer({ level: 10, grade: 2, hp: 63, maxHp: 100 })
  const r = rpg.applyProgress(p, { xp: store.xpNeed(10) })
  assert.equal(r.player.level, 11)
  assert.equal(r.player.maxHp, 110)
  assert.equal(r.player.hp, 63)
})

test('rank-up restores Power Energy', () => {
  const p = freshPlayer({ level: 9, powerEnergy: 3 })
  const r = rpg.applyProgress(p, { xp: store.xpNeed(9) })
  assert.strictEqual(r.player.rank, 'D')
  assert.strictEqual(r.player.powerEnergy, r.player.maxPowerEnergy)
  assert.strictEqual(r.player.maxPowerEnergy, 70)
})

/* ----------------------------------------------------------------- combat */

test('damage is always at least 1', () => {
  const e = rpg.buildEnemy({ name: 'Gate', hp: 60, atk: 5, def: 2, xp: 40, zen: 60 })
  assert.ok(rpg.playerHit({ atk: 1 }, e) >= 1)
  assert.ok(rpg.enemyHit(e, { def: 99 }) >= 1)
})

test('guard reduces incoming damage', () => {
  const e = rpg.buildEnemy({ name: 'Gate', hp: 60, atk: 20, def: 2 })
  const plain = rpg.enemyHit(e, { def: 4 })
  const guarded = rpg.enemyHit(e, { def: 4 }, 0.6)
  assert.ok(guarded <= plain)
})

test('enemy is built from a stage row', () => {
  const e = rpg.buildEnemy({ name: 'Outer Gate', hp: 60, atk: 5, def: 2, xp: 40, zen: 60 })
  assert.strictEqual(e.name, 'Outer Gate')
  assert.strictEqual(e.hp, 60)
  assert.strictEqual(e.boss, false)
})

/* ---------------------------------------------------------------- economy */

test('daily counters roll over on a new day', () => {
  const rolled = store.rollDay({ dayKey: '2000-01-01', zenToday: 500, xpToday: 500, classMovesUsed: 3, cardUses: 3 })
  assert.strictEqual(rolled.zenToday, 0)
  assert.strictEqual(rolled.xpToday, 0)
  assert.strictEqual(rolled.trainingXpToday, 0)
  assert.strictEqual(rolled.trainingUsesToday, 0)
  assert.strictEqual(rolled.classMovesUsed, 0)
  assert.strictEqual(rolled.cardUses, 0)
})

test('daily counters survive within the same day', () => {
  const same = store.rollDay({ dayKey: store.dayKey(), zenToday: 500, trainingXpToday: 10, trainingUsesToday: 2 })
  assert.strictEqual(same.zenToday, 500)
  assert.strictEqual(same.trainingXpToday, 10)
  assert.strictEqual(same.trainingUsesToday, 2)
})

/* ------------------------------------------------------- command registry */

test('every manuscript command is registered', () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  const need = ['arise', 'profile', 'help', 'stages', 'fight', 'dungeon', 'party', 'duel', 'cards',
    'claim', 'marry', 'requests', 'accept', 'decline', 'divorce', 'zen', 'daily', 'economy', 'reset',
    'prefix', 'register', 'group', 'unregister', 'groups', 'numbers', 'rhm', 'stage', 'flooradmin',
    'modes', 'visual', 'grantcard', 'top']
  const missing = need.filter(n => !c.BY_NAME.has(n))
  assert.deepStrictEqual(missing, [])
})

test('every visible command appears in help', () => {
  const a = createAxyon({})
  const help = a.helpAll('!')
  const missing = a.COMMANDS.filter(x => !x.hidden)
    .filter(x => !help.includes(x.usage.replace(/\{p\}/g, '!')))
  assert.deepStrictEqual(missing.map(x => x.name), [])
})

test('help exposes every section, including media', () => {
  const a = createAxyon({})
  createCommands({ axyon: a }) // registers the commands help renders from
  assert.deepStrictEqual(Object.keys(a.SECTIONS).sort(),
    ['battle', 'cards', 'core', 'duel', 'dungeon', 'economy', 'management', 'media', 'shop', 'social'])
  assert.ok(a.helpPage('core', '!'))
  assert.ok(a.helpPage('media', '!'))
  assert.ok(a.helpPage('shop', '!'))
  assert.strictEqual(a.helpButtons().length, 10)
})

test('the parser honours the prefix and ignores everything else', () => {
  const a = createAxyon({})
  const c = createCommands({ axyon: a })
  assert.strictEqual(c.parse({ conversation: '!arise' }, '!').command, 'arise')
  assert.deepStrictEqual(c.parse({ conversation: '!claim card 1' }, '!').args, ['card', '1'])
  assert.strictEqual(c.parse({ conversation: 'hello' }, '!'), null)
  assert.strictEqual(c.parse({ conversation: '.help' }, '.').command, 'help')
  assert.strictEqual(c.parse({ conversation: '!arise@123' }, '!').command, 'arise')
})

/* ------------------------------------------------------------------ admin */

test('admin exposes snapshot and act', () => {
  const admin = createAxyonAdmin({ logger: { warn () {}, error () {} } })
  assert.strictEqual(typeof admin.snapshot, 'function')
  assert.strictEqual(typeof admin.act, 'function')
})

test('admin rejects an unknown action instead of silently accepting it', async () => {
  const admin = createAxyonAdmin({ logger: { warn () {}, error () {} } })
  const r = await admin.act('definitely-not-an-action', {})
  assert.strictEqual(r.ok, false)
})

test('admin validates input before touching the database', async () => {
  const admin = createAxyonAdmin({ logger: { warn () {}, error () {} } })
  assert.strictEqual((await admin.act('settings', { prefix: 'toolong' })).ok, false)
  assert.strictEqual((await admin.act('visual-set', { mode: 'battle', url: 'not-a-url' })).ok, false)
  assert.strictEqual((await admin.act('number-add', { userId: 'abc' })).ok, false)
  assert.strictEqual((await admin.act('mode', { mode: 'nonsense' })).ok, false)
})


test('profile card exposes new combat stats without replacing existing ATK, DEF or SPD', () => {
  const card = rpg.profileCard({
    userId: '1', name: 'Hunter', rank: 'E', level: 4, grade: 1, xp: 0, zen: 0, coins: 0,
    hp: 100, maxHp: 100, atk: 8, def: 5, spd: 6, str: 7, per: 8, sta: 9, vit: 10, fatigue: 22,
    powerEnergy: 50, maxPowerEnergy: 50, stage: 1, wins: 0, losses: 0, class: 'Fighter'
  })
  for (const value of ['ATK *8*', 'DEF *5*', 'SPD *6*', 'STR *7*', 'PER *8*', 'STA *9*', 'VIT *10*', 'Fatigue *22/100*']) assert.ok(card.includes(value), value)
})


test('leaving a party removes the player from the persisted battle and turn order', () => {
  const next = store.removePartyUsersFromState({ floorBattle: {
    memberIds: ['111', '222'], turnOrder: ['111', '222'], turnIndex: 0,
    players: { '111': { hp: 80 }, '222': { hp: 65 } }, retreats: []
  } }, ['111'])
  assert.deepEqual(next.floorBattle.memberIds, ['222'])
  assert.deepEqual(next.floorBattle.turnOrder, ['222'])
  assert.equal(next.floorBattle.turnIndex, 0)
  assert.equal(next.floorBattle.players['111'], undefined)
  assert.equal(next.floorBattle.players['222'].hp, 65)
  assert.deepEqual(next.floorBattle.retreats, ['111'])
  assert.equal(next.floorBattle.completed, undefined)
})

test('removing the last active party fighter marks the old encounter ended', () => {
  const next = store.removePartyUsersFromState({ floorBattle: {
    memberIds: ['111'], turnOrder: ['111'], turnIndex: 0,
    players: { '111': { hp: 80 } }, retreats: []
  } }, ['111'])
  assert.equal(next.floorBattle.players['111'], undefined)
  assert.equal(next.floorBattle.completed, true)
  assert.equal(next.floorBattle.result, 'retreated')
})

test('currency transfer storage method is exposed and the player command is registered', () => {
  assert.equal(typeof store.transferCurrency, 'function')
  assert.match(storeSource, /SELECT user_id,coins::text AS coins,zen::text AS zen[\s\S]*FOR UPDATE/)
  assert.ok(storeSource.includes('UPDATE axyon_players SET ${field}=${field}-$2::bigint'))
  assert.ok(commandSource.includes('const amount = /^\\d+$/.test(amountToken) ? Number(amountToken) : NaN'))
  const commands = createCommands({ axyon: createAxyon({}) })
  assert.ok(commands.BY_NAME.has('transfer'))
})

test('!transfer moves a positive whole-number amount for a mentioned registered player', async () => {
  const originals = {
    player: store.player, linkPlayerAliases: store.linkPlayerAliases,
    transferCurrency: store.transferCurrency, log: store.log
  }
  let transferArgs = null
  const sent = []
  store.player = async id => ['111', '222'].includes(String(id))
    ? { userId: String(id), name: String(id) === '111' ? 'Sender' : 'Receiver' }
    : null
  store.linkPlayerAliases = async (_ids, preferred) => preferred
  store.transferCurrency = async (...args) => {
    transferArgs = args
    return { ok: true, amount: 8, currency: 'coins', senderAfter: '12', recipientAfter: '18' }
  }
  store.log = async () => true
  try {
    const router = createCommands({ axyon: createAxyon({}) })
    const sock = { sendMessage: async (_jid, payload) => { sent.push(payload.text || '') } }
    await router.BY_NAME.get('transfer').handler(sock, {}, {
      userId: '111', userAliases: [], jid: 'group@g.us', prefix: '!',
      settings: {}, auth: { axyon: false }
    }, ['@Receiver', '8', 'coins'], {
      extendedTextMessage: { contextInfo: { mentionedJid: ['222@s.whatsapp.net'] } }
    })
    assert.deepEqual(transferArgs, ['111', '222', 'coins', 8])
    assert.match(sent.at(-1), /TRANSFER COMPLETE/)
    assert.match(sent.at(-1), /Your remaining balance: \*12 Coins\*/)
  } finally { Object.assign(store, originals) }
})

test('!transfer rejects fractional amounts rather than rounding them down', async () => {
  const originals = {
    player: store.player, linkPlayerAliases: store.linkPlayerAliases,
    transferCurrency: store.transferCurrency
  }
  let transferCalls = 0
  const sent = []
  store.player = async id => ['111', '222'].includes(String(id)) ? { userId: String(id), name: 'Hunter' } : null
  store.linkPlayerAliases = async (_ids, preferred) => preferred
  store.transferCurrency = async () => { transferCalls++; return { ok: true } }
  try {
    const router = createCommands({ axyon: createAxyon({}) })
    const sock = { sendMessage: async (_jid, payload) => { sent.push(payload.text || '') } }
    await router.BY_NAME.get('transfer').handler(sock, {}, {
      userId: '111', userAliases: [], jid: 'group@g.us', prefix: '!', settings: {}, auth: { axyon: false }
    }, ['@Receiver', '1.5', 'zen'], {
      extendedTextMessage: { contextInfo: { mentionedJid: ['222@s.whatsapp.net'] } }
    })
    assert.equal(transferCalls, 0)
    assert.match(sent.at(-1), /positive amount/)
  } finally { Object.assign(store, originals) }
})
