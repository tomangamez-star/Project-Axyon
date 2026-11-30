'use strict'
/*
 * END-TO-END HARNESS
 *
 * This is not a unit test. It boots the real command router and the real
 * dashboard HTTP handler against a real Postgres database, and drives them the
 * way WhatsApp and a browser would:
 *
 *   - a fake socket records every message the bot sends
 *   - messages are fed in as `fromMe: true` (the connected account) and
 *     `fromMe: false` (a player), in groups and in DMs
 *   - the dashboard is exercised over real HTTP with a real login, real CSRF
 *     and real cookies
 *
 * Run: DATABASE_URL=... node tools/e2e.js
 */
const http = require('http')
const assert = require('assert/strict')

const GROUP = '120363000000000001@g.us'
const DM = '2348011111111@s.whatsapp.net'
const OWNER = '2348000000001'
const PLAYER = '2348022222222'

/* Must be set before access.js is first required. */
process.env.OWNER_NUMBERS = OWNER

const store = require('../src/axyon-store')
const { database } = require('../src/auth-store')
const { createAxyon } = require('../src/axyon-rpg')
const { createCommands } = require('../src/axyon-commands')
const { shouldHandleUpsert, resolveButtonId } = require('../src/message-guard')
const { createDashboard } = require('../src/dashboard')

let pass = 0
let fail = 0
const failures = []

function ok (name, cond, detail = '') {
  if (cond) { pass++; console.log(`  \u2713 ${name}`) } else { fail++; failures.push(name); console.log(`  \u2717 ${name}${detail ? ` \u2014 ${detail}` : ''}`) }
}

/* ------------------------------------------------------------- fake socket */

function makeSock () {
  const sent = []
  return {
    sent,
    user: { id: `${OWNER}@s.whatsapp.net` },
    async sendMessage (jid, content, opts) {
      sent.push({ jid, content, opts })
      return { key: { id: `sent-${sent.length}` } }
    },
    async relayMessage (jid, message, opts) {
      sent.push({ jid, content: { relayed: message }, opts })
      return { key: { id: `relay-${sent.length}` } }
    },
    async groupMetadata (jid) {
      return {
        subject: 'Test Gate',
        participants: [
          { id: `${OWNER}@s.whatsapp.net`, admin: 'admin' },
          { id: `${PLAYER}@s.whatsapp.net`, admin: null }
        ]
      }
    },
    async groupParticipantsUpdate (jid, ids, action) {
      sent.push({ jid, content: { participantsUpdate: { ids, action } } })
      return []
    },
    __sendNativeButtons (s, j, body, footer, defs, owner) {
      sent.push({ jid: j, content: { buttons: defs, body, footer, owner } })
      return true
    }
  }
}

function msg (from, text, { group = true, fromMe = false, id = null } = {}) {
  return {
    key: {
      remoteJid: group ? GROUP : `${from}@s.whatsapp.net`,
      participant: group ? `${from}@s.whatsapp.net` : undefined,
      fromMe,
      id: id || `msg-${Math.random().toString(36).slice(2)}`
    },
    pushName: from === OWNER ? 'AXYON' : 'Hunter',
    message: { conversation: text }
  }
}

function lastText (sock) {
  const s = [...sock.sent].reverse().find(x => x.content?.text || x.content?.body)
  return s ? (s.content.text || s.content.body) : ''
}

function allText (sock) { return sock.sent.map(x => x.content?.text || x.content?.body || '').join('\n---\n') }

/* ------------------------------------------------------------------- boot */

async function main () {
  const logger = { info () {}, warn () {}, error () {}, child () { return logger } }
  const axyon = createAxyon({
    logger,
    sendButtons: (s, j, body, footer, defs, owner) => s.__sendNativeButtons(s, j, body, footer, defs, owner)
  })
  const commands = createCommands({ axyon, logger })
  const sock = makeSock()

  /* Route exactly as server.js does. */
  async function deliver (m, type = 'notify') {
    const content = m.message
    const prefix = await commands.buildContext(sock, m, content).then(c => c.prefix).catch(() => '!')
    if (!shouldHandleUpsert(content, { fromMe: !!m.key.fromMe, type, prefix })) return false
    const button = resolveButtonId(content)
    if (button && await commands.section(sock, m, button)) return true
    return commands.handle(sock, m, content)
  }

  console.log('\n=== 1. PRE-FLIGHT: schema and clean state ===')
  await store.ensureSchema()
  const settings = await store.settings()
  ok('default prefix is !', settings.prefix === '!', settings.prefix)
  ok('no players yet', (await store.playerCount()) === 0)
  /* The group must be registered before anything else, because an
   * unregistered group only answers commands with a registration prompt. */
  await store.registerGroup(GROUP, 'Test Gate', OWNER)
  ok('test group registered', !!(await store.group(GROUP)))

  console.log('\n=== 2. THE REPORTED BUG: !arise from the connected account ===')
  sock.sent.length = 0
  const arose = await deliver(msg(OWNER, '!arise', { fromMe: true }))
  ok('!arise from fromMe:true is routed', arose === true)
  ok('!arise produced a reply', sock.sent.length > 0, `${sock.sent.length} messages`)
  const ariseText = lastText(sock)
  /* The banner is rendered in a Unicode display font now, so the literal
   * ASCII "ARISE" is not present — the sigil, the credit line and the
   * awakening line are what identify the new greeting. */
  ok('reply is the new ARISE greeting',
    ariseText.includes('⬡') && /AWAKENING COMPLETE/.test(ariseText), ariseText.slice(0, 60))
  ok('greeting credits the configured creators',
    /Lil Clutch/.test(ariseText) && /Montai/.test(ariseText))
  ok('greeting does not credit the old creator', !/Chat Nova/i.test(ariseText))
  ok('greeting is NOT the old RYUDEN copy', !/RYUDEN|CHOOSE YOUR PATH/i.test(ariseText))
  ok('greeting has no button grid', !sock.sent.some(x => x.content?.buttons))
  const owner = await store.player(OWNER)
  ok('player row created', !!owner)
  ok('starts at rank E', owner.rank === 'E', owner.rank)
  ok('starts at level 1', owner.level === 1, String(owner.level))
  ok('starts at grade 1', owner.grade === 1, String(owner.grade))
  ok('max HP is 100 at grade 1', owner.maxHp === 100, String(owner.maxHp))
  ok('Power Energy is 50 at rank E', owner.maxPowerEnergy === 50, String(owner.maxPowerEnergy))

  console.log('\n=== 3. !arise in a DM ===')
  sock.sent.length = 0
  const dm = await deliver(msg(PLAYER, '!arise', { group: false, fromMe: false }))
  ok('!arise works in an incoming DM from another player', dm === true)
  ok('DM reply produced', sock.sent.length > 0)
  ok('DM player created', !!(await store.player(PLAYER)))

  console.log('\n=== 3A. Connected-account !arise in a DM uses the bot identity ===')
  const connectedDmUser = '2348055555555'
  const previousSockUser = sock.user
  sock.user = { id: `${connectedDmUser}@s.whatsapp.net` }
  sock.sent.length = 0
  const connectedDm = await deliver(msg('2348099999999', '!arise', { group: false, fromMe: true }))
  ok('connected-account DM !arise is handled', connectedDm === true)
  ok('connected-account DM creates the connected account profile', !!(await store.player(connectedDmUser)))
  ok('connected-account DM does not register the recipient as sender', !(await store.player('2348099999999')))
  sock.user = previousSockUser

  console.log('\n=== 3B. Returning hunters cannot register twice or lose progress ===')
  await store.savePlayer({
    ...(await store.player(PLAYER)),
    rank: 'D',
    level: 8,
    xp: 321,
    zen: 4321,
    coins: 8765,
    stage: 4,
    wins: 3
  })
  await store.addItem(PLAYER, 'arise-regression-token', 2)
  const countBeforeRepeat = await store.playerCount()
  sock.sent.length = 0
  const repeated = await deliver(msg(PLAYER, '!arise', { group: false, fromMe: false }))
  const afterRepeat = await store.player(PLAYER)
  ok('repeat !arise is still handled', repeated === true)
  ok('repeat !arise shows returning-hunter greeting', /WELCOME BACK/.test(lastText(sock)))
  ok('repeat !arise does not create another player row', (await store.playerCount()) === countBeforeRepeat)
  ok('repeat !arise preserves rank and level', afterRepeat.rank === 'D' && afterRepeat.level === 8)
  ok('repeat !arise preserves XP and balances', afterRepeat.xp === 321 && afterRepeat.zen === 4321 && afterRepeat.coins === 8765)
  ok('repeat !arise preserves stage and wins', afterRepeat.stage === 4 && afterRepeat.wins === 3)
  ok('repeat !arise preserves inventory', await store.inventoryQty(PLAYER, 'arise-regression-token') === 2)

  console.log('\n=== 3C. Existing player HP is migrated and armor stays locked below level 50 ===')
  const legacyId = '2348033333333'
  await store.arise(legacyId, 'Legacy Hunter')
  await database().query(
    'UPDATE axyon_players SET level=14,rank=$2,max_hp=115,hp=100 WHERE user_id=$1',
    [legacyId, 'C']
  )
  const migratedHp = await store.player(legacyId)
  ok('existing level-14 player is recalculated to 140 max HP', migratedHp.maxHp === 140, String(migratedHp.maxHp))

  const armorId = '2348044444444'
  await store.arise(armorId, 'Armor Tester')
  const armorPlayer = await store.player(armorId)
  await store.savePlayer({ ...armorPlayer, level: 50, rank: 'S', zen: 100000, hp: 100 })
  const purchased = await store.buyArmor(armorId, 1)
  await store.equipArmor(armorId, purchased.id)
  const lockedPlayer = await store.player(armorId)
  await store.savePlayer({ ...lockedPlayer, level: 49, rank: 'A' })
  const dormant = await store.armorFor(armorId)
  ok('owned armor is preserved below level 50', dormant.length === 1 && dormant[0].equipped)
  ok('equipped armor gives no protection below level 50', await store.equippedArmor(armorId) === null)
  const durabilityBefore = dormant[0].durability
  await store.wearArmor(armorId, 1)
  const dormantAfter = await store.armorFor(armorId)
  ok('locked armor does not lose durability in battle', dormantAfter[0].durability === durabilityBefore)
  let buyLocked = false
  let equipLocked = false
  try { await store.buyArmor(armorId, 1) } catch (e) { buyLocked = /level 50/i.test(e.message) }
  try { await store.equipArmor(armorId, purchased.id) } catch (e) { equipLocked = /level 50/i.test(e.message) }
  ok('buying armor is rejected below level 50', buyLocked)
  ok('equipping armor is rejected below level 50', equipLocked)
  const reactivatedPlayer = await store.player(armorId)
  await store.savePlayer({ ...reactivatedPlayer, level: 50, rank: 'S' })
  ok('preserved equipped armor reactivates at level 50', (await store.equippedArmor(armorId))?.id === purchased.id)

  console.log('\n=== 4. Every command runs from the connected account ===')
  const cmds = [
    ['!help', /COMMANDS|HELP|CORE/i],
    ['!profile', /RANK|HUNTER|PROFILE/i],
    ['!stages', /STAGE|GATE/i],
    ['!dungeon', /DUNGEON|MODE/i],
    ['!party view', /PARTY/i],
    ['!cards', /CARD/i],
    ['!zen', /ZEN/i],
    ['!top', /RANKING|HUNTER/i],
    ['!requests', /REQUEST/i],
    ['!groups', /GROUP/i]
  ]
  for (const [text, re] of cmds) {
    sock.sent.length = 0
    const handled = await deliver(msg(OWNER, text, { fromMe: true }))
    const out = lastText(sock)
    ok(`${text} handled`, handled === true)
    ok(`${text} replied`, sock.sent.length > 0, 'no output')
    ok(`${text} reply looks right`, re.test(out), out.slice(0, 70))
  }

  console.log('\n=== 5. Registration gate: unregistered player is told to !arise ===')
  const stranger = '2348099999999'
  sock.sent.length = 0
  await deliver(msg(stranger, '!profile', { fromMe: false }))
  ok('unregistered player gets the arise prompt', /arise/i.test(lastText(sock)), lastText(sock).slice(0, 60))

  console.log('\n=== 6. Legacy commands are dead ===')
  for (const legacy of ['/start', '/balance', '/rpg', '/casino', '/daily', '/menu']) {
    sock.sent.length = 0
    const handled = await deliver(msg(OWNER, legacy, { fromMe: true }))
    ok(`${legacy} is not routed`, handled === false)
    ok(`${legacy} produces no output`, sock.sent.length === 0)
  }

  console.log('\n=== 7. Buttons: only where needed ===')
  /*
   * MODE GATE
   * ---------
   * `!stages`, `!fight` and `!attack` belong to COMBAT mode, so the player has
   * to be in it. Switching is a real command, so the harness switches the same
   * way a player would rather than reaching into the database.
   */
  await deliver(msg(OWNER, '!mode combat', { fromMe: true }))
  sock.sent.length = 0
  await deliver(msg(OWNER, '!stages', { fromMe: true }))
  ok('!stages has no buttons', !sock.sent.some(x => x.content?.buttons))

  sock.sent.length = 0
  await deliver(msg(OWNER, '!fight 1', { fromMe: true }))
  const battleButtons = sock.sent.find(x => x.content?.buttons)
  ok('!fight DOES show battle buttons', !!battleButtons)
  ok('battle buttons are the six actions', battleButtons && battleButtons.content.buttons.length === 6,
    battleButtons ? String(battleButtons.content.buttons.length) : 'none')

  console.log('\n=== 8. Battle actions work as plain commands ===')
  sock.sent.length = 0
  await deliver(msg(OWNER, '!attack', { fromMe: true }))
  ok('!attack resolves a turn', sock.sent.length > 0, 'no output')
  ok('!attack reply mentions damage or HP', /HP|damage|strike|hit/i.test(lastText(sock)), lastText(sock).slice(0, 80))
  /* Back to general: registration and the social commands live there. */
  await deliver(msg(OWNER, '!mode general', { fromMe: true }))

  console.log('\n=== 9. Button taps route to real handlers ===')
  sock.sent.length = 0
  const tap = {
    key: { remoteJid: GROUP, participant: `${OWNER}@s.whatsapp.net`, fromMe: true, id: 'tap-1' },
    pushName: 'AXYON',
    message: { interactiveResponseMessage: { nativeFlowResponseMessage: { paramsJson: '{"id":"ax_profile"}' } } }
  }
  const tapped = await deliver(tap)
  ok('ax_profile tap handled', tapped === true)
  ok('ax_profile tap produced a profile', /RANK|HUNTER|PROFILE/i.test(lastText(sock)), lastText(sock).slice(0, 60))

  sock.sent.length = 0
  const badTap = {
    key: { remoteJid: GROUP, participant: `${OWNER}@s.whatsapp.net`, fromMe: true, id: 'tap-2' },
    message: { interactiveResponseMessage: { nativeFlowResponseMessage: { paramsJson: '{"id":"rpg_home"}' } } }
  }
  const badTapped = await deliver(badTap)
  ok('legacy button id is not handled', badTapped === false)
  ok('legacy button id produces no output', sock.sent.length === 0)

  console.log('\n=== 10. Group registration gate ===')
  await store.unregisterGroup(GROUP)
  sock.sent.length = 0
  await deliver(msg(PLAYER, '!profile', { fromMe: false }))
  /*
   * CHANGED CONTRACT: an unregistered group used to be completely silent,
   * which made a working bot look dead. It now answers a COMMAND with one
   * registration prompt (ordinary chat is still ignored).
   */
  ok('unregistered group answers a command with a registration prompt', sock.sent.length === 1, `${sock.sent.length} messages`)
  ok('the prompt names !register', /register/i.test(lastText(sock)), lastText(sock).slice(0, 70))
  sock.sent.length = 0
  await deliver(msg(OWNER, '!register Test Gate', { fromMe: true }))
  ok('AXYON can register the group', /REGISTERED/i.test(lastText(sock)), lastText(sock).slice(0, 60))
  ok('group row exists', !!(await store.group(GROUP)))
  sock.sent.length = 0
  await deliver(msg(PLAYER, '!profile', { fromMe: false }))
  ok('registered group now responds', sock.sent.length > 0)

  console.log('\n=== 11. Prefix change takes effect ===')
  sock.sent.length = 0
  await deliver(msg(OWNER, '!prefix #', { fromMe: true }))
  ok('prefix changed', (await store.settings()).prefix === '#')
  sock.sent.length = 0
  const oldPrefix = await deliver(msg(OWNER, '!profile', { fromMe: true }))
  ok('old prefix no longer routes', oldPrefix === false)
  sock.sent.length = 0
  const newPrefix = await deliver(msg(OWNER, '#profile', { fromMe: true }))
  ok('new prefix routes', newPrefix === true)
  await store.setSetting('prefix', '!')

  console.log('\n=== 12. Duel: challenge, accept, temporary admin ===')
  /* Duels live in their own mode, and only work in a registered group. */
  await deliver(msg(OWNER, '!mode duels', { fromMe: true }))
  sock.sent.length = 0
  await deliver(msg(OWNER, `!duel @${PLAYER}`, { fromMe: true }))
  const duelText = lastText(sock)
  ok('duel challenge created', /DUEL CHALLENGE/i.test(duelText), duelText.slice(0, 60))
  /* `database` is imported at the top of this file. Re-declaring it here with
   * `const` shadowed the module binding for the WHOLE of `main` and put every
   * earlier use at line 198 into its temporal dead zone — the harness crashed
   * with "Cannot access 'database' before initialization" before reaching any
   * duel assertion. Use the module-level import. */
  const pending = (await database().query(
    "SELECT * FROM axyon_duels WHERE status='pending' ORDER BY id DESC LIMIT 1"
  )).rows[0]
  ok('duel row is pending', !!pending)
  if (pending) {
    /* The accepter needs to be in duels mode too — the gate is per player. */
    await deliver(msg(PLAYER, '!mode duels', { fromMe: false }))
    sock.sent.length = 0
    await deliver(msg(PLAYER, `!duel accept ${pending.id}`, { fromMe: false }))
    ok('duel accepted', /DUEL BEGINS/i.test(lastText(sock)), lastText(sock).slice(0, 60))
    const promoted = sock.sent.find(x => x.content?.participantsUpdate)
    ok('temporary admin promotion was actually called', !!promoted,
      promoted ? promoted.content.participantsUpdate.action : 'not called')
    ok('promotion targets both fighters', promoted && promoted.content.participantsUpdate.ids.length === 2)
  }
  /* Back to general so the later sections are not gated by duels mode. */
  await deliver(msg(OWNER, '!mode general', { fromMe: true }))

  console.log('\n=== 13. Dashboard: real HTTP, real login, real CSRF ===')
  const sessions = {
    status: () => ({ primary: { sessionId: 'p', state: 'connected' }, accounts: [{ sessionId: 'p', state: 'connected', phone: '2348000000001', storage: 'postgres', uptimeSec: 10, messagesHandled: 5 }], connected: 1, total: 1 }),
    reconnect: async () => {},
    setPaused: () => ({}),
    pair: async () => ({ id: 'p', code: 'ABCD1234', accountType: 'primary' }),
    remove: async () => true,
    resetAll: async () => ({ removed: 0 })
  }
  const lease = { status: () => ({ owned: true }), forceTakeover: async () => {} }
  const dashboard = createDashboard({ sessions, database: () => null, lease, logger })
  const server = http.createServer((q, r) => { void dashboard.handle(q, r).then(h => { if (!h) r.writeHead(404).end() }) })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`

  let cookie = ''
  async function call (path, opts = {}) {
    const headers = { 'content-type': 'application/json', ...(opts.headers || {}) }
    if (cookie) headers.cookie = cookie
    const res = await fetch(base + path, { ...opts, headers, redirect: 'manual' })
    const set = res.headers.get('set-cookie')
    if (set) cookie = set.split(';')[0]
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }

  const anon = await call('/dashboard/api/admin')
  ok('admin snapshot requires auth', anon.status === 401, String(anon.status))

  /*
   * LOGIN IS BY WHATSAPP CODE.
   *
   * The code is only ever delivered over WhatsApp, so the harness issues it
   * through the same store the server uses and then drives the HTTP verify
   * endpoint exactly as a browser would. The code must never appear in an HTTP
   * response — that is asserted below.
   */
  const dashAuth = require('../src/dash-auth')
  const OWNER_PHONE = '2349110799878'

  const badCode = await call('/dashboard/api/login/verify', { method: 'POST', body: JSON.stringify({ phone: OWNER_PHONE, code: '0000000' }) })
  ok('a code that was never issued is rejected', badCode.status === 401, String(badCode.status))

  const issued = await dashAuth.issueCode(OWNER_PHONE)
  ok('a login code is issued for the owner number', issued.ok === true, issued.message || '')
  ok('the code is 7 or 8 digits', /^[1-9]\d{6,7}$/.test(String(issued.code)), String(issued.code))
  ok('the owner number resolves to admin', issued.role === 'admin', String(issued.role))

  const wrongCode = await call('/dashboard/api/login/verify', { method: 'POST', body: JSON.stringify({ phone: OWNER_PHONE, code: '0000000' }) })
  ok('a wrong code is rejected', wrongCode.status === 401, String(wrongCode.status))

  const login = await call('/dashboard/api/login/verify', { method: 'POST', body: JSON.stringify({ phone: OWNER_PHONE, code: issued.code }) })
  ok('the right code signs in', login.status === 200, String(login.status))
  const csrf = login.json?.csrf
  ok('login returns a CSRF token', !!csrf)
  ok('login returns the admin role', login.json?.role === 'admin', String(login.json?.role))
  ok('login returns the permission list', Array.isArray(login.json?.permissions) && login.json.permissions.includes('authority.write'))
  ok('the code is NOT echoed in the login response', !JSON.stringify(login.json).includes(String(issued.code)))

  const reuse = await call('/dashboard/api/login/verify', { method: 'POST', body: JSON.stringify({ phone: OWNER_PHONE, code: issued.code }) })
  ok('a code is single-use', reuse.status === 401, String(reuse.status))

  const sess = await call('/dashboard/api/session')
  ok('the session endpoint reports the signed-in role', sess.json?.authenticated === true && sess.json?.role === 'admin')
  ok('the session endpoint masks the phone number', !String(sess.json?.phone || '').includes(OWNER_PHONE), String(sess.json?.phone))

  /* A guest must not reach anything sensitive. */
  const guestIssued = await dashAuth.issueCode('2348000009999')
  const guestLogin = await call('/dashboard/api/login/verify', { method: 'POST', body: JSON.stringify({ phone: '2348000009999', code: guestIssued.code }) })
  ok('an unknown number signs in as guest', guestLogin.json?.role === 'guest', String(guestLogin.json?.role))
  const guestToken = guestLogin.json?.token
  const guestOverview = await call('/dashboard/api/overview', { headers: { 'x-architect-token': guestToken } })
  ok('a guest cannot read the overview', guestOverview.status === 403, String(guestOverview.status))
  const guestSnap = await call('/dashboard/api/admin', { headers: { 'x-architect-token': guestToken } })
  ok('a guest can read the game catalogue', guestSnap.status === 200, String(guestSnap.status))
  ok('a guest sees no players', (guestSnap.json?.players || []).length === 0)
  ok('a guest sees no groups', (guestSnap.json?.groups || []).length === 0)
  ok('a guest sees no authority lists', (guestSnap.json?.roles || []).length === 0 && (guestSnap.json?.numbers || []).length === 0)
  ok('a guest sees no audit log', (guestSnap.json?.log || []).length === 0)
  const guestWrite = await call('/dashboard/api/admin/action', { method: 'POST', headers: { 'x-architect-token': guestToken }, body: JSON.stringify({ action: 'player-zen', userId: OWNER, amount: 100 }) })
  ok('a guest cannot write', guestWrite.status === 403, String(guestWrite.status))

  /* Anonymous feedback: no session at all. */
  const fb = await call('/dashboard/api/feedback', { method: 'POST', body: JSON.stringify({ thread: 'e2e-thread-1', body: 'hello from the harness' }) })
  ok('feedback accepts a message with no login', fb.status === 200 && fb.json?.ok === true, String(fb.status))
  const fbThread = await call('/dashboard/api/feedback/thread?thread=e2e-thread-1')
  ok('the feedback thread reads back', (fbThread.json?.messages || []).length === 1)
  const fbInbox = await call('/dashboard/api/feedback/inbox')
  ok('the staff inbox is refused without staff rights', fbInbox.status === 401 || fbInbox.status === 403, String(fbInbox.status))

  /* Sign back in as admin for the rest of the panel tests. */
  const adminIssued = await dashAuth.issueCode(OWNER_PHONE)
  const adminLogin = await call('/dashboard/api/login/verify', { method: 'POST', body: JSON.stringify({ phone: OWNER_PHONE, code: adminIssued.code }) })
  ok('admin signs back in', adminLogin.status === 200, String(adminLogin.status))
  const adminCsrf = adminLogin.json?.csrf
  const adminToken = adminLogin.json?.token
  const adminHeaders = { 'x-architect-token': adminToken, 'x-architect-csrf': adminCsrf }

  const snap = await call('/dashboard/api/admin', { headers: { 'x-architect-token': adminToken } })
  ok('admin snapshot loads when signed in', snap.status === 200, String(snap.status))
  ok('snapshot has groups', Array.isArray(snap.json?.groups))
  ok('snapshot has players', Array.isArray(snap.json?.players))
  ok('snapshot has stages', Array.isArray(snap.json?.stages))
  ok('snapshot has settings', !!snap.json?.settings)
  ok('snapshot reflects the registered group', (snap.json?.groups || []).some(g => g.jid === GROUP))
  ok('snapshot reflects the arisen player', (snap.json?.players || []).some(p => p.userId === OWNER))

  const noCsrf = await call('/dashboard/api/admin/action', { method: 'POST', headers: { 'x-architect-token': adminToken }, body: JSON.stringify({ action: 'group-disable', jid: GROUP }) })
  ok('action without CSRF is refused', noCsrf.status === 403, String(noCsrf.status))

  /* Every button the panel renders, exercised for real. */
  const actions = [
    ['group-disable', { jid: GROUP }, 'group disabled'],
    ['group-enable', { jid: GROUP }, 'group enabled'],
    ['group-prefix', { jid: GROUP, prefix: '?' }, 'group prefix'],
    ['player-heal', { userId: OWNER }, 'player healed'],
    ['player-zen', { userId: OWNER, amount: 500 }, 'zen granted'],
    ['player-clear-battle', { userId: OWNER }, 'battle cleared'],
    ['stage-add', { name: 'E2E Stage', hp: 100, atk: 8, def: 4, xp: 60, zen: 90 }, 'stage added'],
    ['stage-lock', { ordinal: 1, locked: true }, 'stage locked'],
    ['stage-lock', { ordinal: 1, locked: false }, 'stage unlocked'],
    ['floor-add', { name: 'E2E Floor', hp: 200, atk: 12, def: 6, xp: 150, zen: 200, boss: false }, 'floor added'],
    ['mode', { mode: 'party', enabled: true }, 'mode enabled'],
    ['mode', { mode: 'party', maxPlayers: 6 }, 'mode max'],
    ['visual-set', { mode: 'battle', url: 'https://example.com/b.png', caption: 'test' }, 'visual set'],
    ['visual-remove', { mode: 'battle' }, 'visual removed'],
    ['number-add', { userId: '2348033333333' }, 'number added'],
    ['number-remove', { userId: '2348033333333' }, 'number removed'],
    ['role-add', { userId: '2348044444444', role: 'rhm' }, 'role added'],
    ['role-remove', { userId: '2348044444444' }, 'role removed'],
    ['settings', { prefix: '!', zenDailyLimit: 5000, partyMax: 5, partyMin: 2, selfHealPerCombat: 5, classMovesPerDay: 3, cardAbilitiesPerDay: 3, groupRegistrationRequired: true, duelAutoPromote: true }, 'settings saved']
  ]
  for (const [action, payload, label] of actions) {
    const r = await call('/dashboard/api/admin/action', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ action, ...payload })
    })
    ok(`${label} (${action}) returns 200`, r.status === 200, `${r.status} ${r.json?.message || r.text.slice(0, 60)}`)
    ok(`${label} reports ok`, r.json?.ok === true, r.json?.message || '')
  }

  /* Cleanup actions that need a target created above. */
  const stages = (await call('/dashboard/api/admin')).json.stages
  const added = stages.find(s => s.name === 'E2E Stage')
  if (added) {
    const r = await call('/dashboard/api/admin/action', {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ action: 'stage-remove', ordinal: added.ordinal })
    })
    ok('stage-remove returns 200', r.status === 200, String(r.status))
  }
  const floors = (await call('/dashboard/api/admin')).json.floors
  const addedFloor = floors.find(f => f.name === 'E2E Floor')
  if (addedFloor) {
    const r = await call('/dashboard/api/admin/action', {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ action: 'floor-remove', ordinal: addedFloor.ordinal })
    })
    ok('floor-remove returns 200', r.status === 200, String(r.status))
  }

  const unknown = await call('/dashboard/api/admin/action', {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ action: 'not-a-real-action' })
  })
  ok('unknown action returns 400 with a message', unknown.status === 400 && !!(unknown.json?.error || unknown.json?.message), String(unknown.status))

  const badPrefix = await call('/dashboard/api/admin/action', {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ action: 'settings', prefix: 'toolong' })
  })
  ok('invalid input is rejected, not silently ignored', badPrefix.status === 400 && /prefix/i.test(badPrefix.json?.message || ''), badPrefix.json?.message)

  const log = (await call('/dashboard/api/admin')).json.log
  ok('audit log recorded the dashboard actions', (log || []).some(l => String(l.action).startsWith('admin_')), `${(log || []).length} entries`)

  const logout = await call('/dashboard/api/logout', { method: 'POST', headers: adminHeaders, body: '{}' })
  ok('logout succeeds', logout.status === 200, String(logout.status))
  const afterLogout = await call('/dashboard/api/admin')
  ok('admin snapshot refused after logout', afterLogout.status === 401, String(afterLogout.status))

  console.log('\n=== 14. Static assets the panel needs ===')
  for (const asset of ['/dashboard', '/dashboard/app.js', '/dashboard/admin.js', '/dashboard/admin.css', '/dashboard/app.css']) {
    const r = await fetch(base + asset).catch(() => null)
    ok(`${asset} served`, r ? r.status === 200 : false, r ? String(r.status) : 'server closed')
  }

  server.close()

  console.log(`\n${'='.repeat(60)}`)
  console.log(`RESULT: ${pass} passed, ${fail} failed`)
  if (fail) { console.log('FAILURES:'); failures.forEach(f => console.log(`  - ${f}`)) }
  console.log('='.repeat(60))
  process.exit(fail ? 1 : 0)
}

main().catch(e => { console.error('HARNESS CRASHED:', e); process.exit(2) })
