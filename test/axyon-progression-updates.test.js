'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
const store = read('src/axyon-store.js')
const rpg = read('src/axyon-rpg.js')
const commands = read('src/axyon-commands.js')
const dashboard = read('src/dashboard.js')
const cardSpawn = read('src/card-spawn.js')

test('unspent stat points are persisted with an additive database migration', () => {
  assert.match(store, /ADD COLUMN IF NOT EXISTS stat_points INT NOT NULL DEFAULT 0/)
  assert.match(store, /stat_points=\$39/)
  assert.match(store, /statPoints: Number\(r\.stat_points \?\? 0\)/)
})

test('each XP-earned level grants five allocatable points', () => {
  assert.match(rpg, /p\.statPoints = Math\.max\(0, Number\(p\.statPoints\) \|\| 0\) \+ 5/)
  assert.match(rpg, /statPoints: 5/)
  assert.match(commands, /cmd\('statpoints'/)
  assert.match(commands, /cmd\('allocate'/)
  assert.match(commands, /'givepoints'/)
})

test('training uses increase by five for each rank while training XP remains separately capped', () => {
  assert.match(rpg, /function trainingUsesCapForRank/)
  assert.match(rpg, /trainingUsesCapForRank\(p\.rank\)/)
  assert.match(rpg, /const TRAINING_XP_DAILY_CAP = 25/)
})

test('Card Studio update accepts the flat payload sent by the browser and keeps existing artwork', () => {
  assert.match(dashboard, /const rawFields = \{ \.\.\.\(payload\.fields \|\| payload\) \}/)
  assert.match(dashboard, /normalizeStudioInput\(rawFields\)/)
  assert.match(dashboard, /if \(!rawFields\.imageData && !\/\^https:/)
  assert.match(read('public/card-studio.js'), /imageData: \(await readSelectedArtwork\(\)\) \|\| retainedArtworkData/)
})

test('Card Forge uses Baileys edit payload and the automatic schedule is hourly', () => {
  assert.match(cardSpawn, /const AUTO_INTERVAL_MS = 60 \* 60 \* 1000/)
  assert.match(cardSpawn, /sendMessage\(jid, \{ text, edit: key \}\)/)
})

test('party room departure removes the player from room participants and party membership', () => {
  assert.match(commands, /const nextParticipants = remaining\.map/)
  assert.match(commands, /store\.removePartyUsersFromState/)
  assert.match(commands, /You can now start a solo activity/)
})


test('party leave clears both the shared room participant and party roster', async () => {
  const storeModule = require('../src/axyon-store')
  const { createAxyon } = require('../src/axyon-rpg')
  const { createCommands } = require('../src/axyon-commands')
  const originals = {
    openParty: storeModule.openParty, roomsFor: storeModule.roomsFor,
    partiesForUser: storeModule.partiesForUser, playerIdentityCandidates: storeModule.playerIdentityCandidates,
    updateRoom: storeModule.updateRoom, mutateParty: storeModule.mutateParty, log: storeModule.log
  }
  const room = {
    room_key: 'room_party_test', status: 'active', owner_id: '111',
    participants: [{ userId: '111', role: 'leader' }, { userId: '222', role: 'member' }],
    entry_requirements: { partyId: 77 }
  }
  let updatedRoom = null
  let updatedParty = null
  storeModule.openParty = async () => null
  storeModule.partiesForUser = async () => [{ id: 77, leader: '111', members: ['111', '222'], invited: [], ready: ['111'], status: 'started', state: { floorBattle: { players: { '111': {}, '222': {} } } } }]
  storeModule.playerIdentityCandidates = async ids => ids
  storeModule.roomsFor = async () => [room]
  storeModule.updateRoom = async (key, patch) => { updatedRoom = { key, ...patch }; return updatedRoom }
  storeModule.mutateParty = async (id, mutate) => {
    updatedParty = await mutate({
      leader: '111', members: ['111', '222'], invited: [], ready: ['111'],
      status: 'started', state: { floorBattle: { retreats: [], players: { '111': {}, '222': {} } } }
    })
    return updatedParty
  }
  storeModule.log = async () => {}
  try {
    const router = createCommands({ axyon: createAxyon({}) })
    const sent = []
    const sock = { sendMessage: async (jid, payload) => { sent.push(payload.text); return { key: { id: 'test' } } } }
    await router.BY_NAME.get('party').handler(sock, {}, {
      userId: '111', userAliases: [], jid: 'group@g.us', prefix: '!',
      settings: { partyMax: 5 }, auth: { owner: false, axyon: false }
    }, ['leave'], {})
    assert.equal(updatedRoom.participants.length, 1)
    assert.equal(updatedRoom.participants[0].userId, '222')
    assert.equal(updatedRoom.ownerId, '222')
    assert.deepEqual(updatedParty.members, ['222'])
    assert.equal(updatedParty.leader, '222')
    assert.ok(updatedParty.state.floorBattle.retreats.includes('111'))
    assert.match(sent.at(-1), /start a solo activity/)
  } finally {
    Object.assign(storeModule, originals)
  }
})

test('party disband closes the party and linked room so a second disband finds nothing', async () => {
  const storeModule = require('../src/axyon-store')
  const { createAxyon } = require('../src/axyon-rpg')
  const { createCommands } = require('../src/axyon-commands')
  const originals = {
    openParty: storeModule.openParty, roomsFor: storeModule.roomsFor,
    partiesForUser: storeModule.partiesForUser, playerIdentityCandidates: storeModule.playerIdentityCandidates,
    updateParty: storeModule.updateParty, updateRoom: storeModule.updateRoom, log: storeModule.log
  }
  let active = true
  let partyUpdate = null
  const room = {
    room_key: 'room_party_disband', status: 'ready', owner_id: '111',
    participants: [{ userId: '111', role: 'leader' }, { userId: '222', role: 'member' }],
    entry_requirements: { partyId: 77 }
  }
  let roomState = { ...room }
  storeModule.openParty = async () => null
  storeModule.partiesForUser = async () => active ? [{
    id: 77, leader: '111', members: ['111', '222'], invited: ['333'], ready: ['111'],
    status: 'battling', state: { floorBattle: { players: { '111': { hp: 80 }, '222': { hp: 90 } } } }
  }] : []
  storeModule.playerIdentityCandidates = async ids => ids
  storeModule.roomsFor = async () => [roomState]
  storeModule.updateParty = async (id, members, status, invited, ready, state) => {
    partyUpdate = { id, members, status, invited, ready, state }
    active = false
  }
  storeModule.updateRoom = async (key, patch) => { roomState = { ...roomState, ...patch }; return roomState }
  storeModule.log = async () => true
  try {
    const router = createCommands({ axyon: createAxyon({}) })
    const sent = []
    const sock = { sendMessage: async (_jid, payload) => { sent.push(payload.text || '') } }
    const ctx = { userId: '111', userAliases: [], jid: 'group@g.us', prefix: '!', settings: { partyMax: 5 }, auth: { axyon: false } }
    await router.BY_NAME.get('party').handler(sock, {}, ctx, ['disband'], {})
    assert.deepEqual(partyUpdate.members, [])
    assert.equal(partyUpdate.status, 'cancelled')
    assert.deepEqual(partyUpdate.invited, [])
    assert.deepEqual(partyUpdate.ready, [])
    assert.equal(partyUpdate.state.floorBattle, null)
    assert.equal(roomState.status, 'cancelled')
    assert.deepEqual(roomState.participants, [])
    assert.match(sent.at(-1), /Party disbanded/)

    await router.BY_NAME.get('party').handler(sock, {}, ctx, ['disband'], {})
    assert.match(sent.at(-1), /not currently in an active party/i)
  } finally { Object.assign(storeModule, originals) }
})
