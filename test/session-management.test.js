'use strict'
/*
 * WHATSAPP SESSION MANAGEMENT
 * ===========================
 *
 * These tests exist because the session manager could not be tested at all
 * before: `require('../src/server')` booted a real HTTP server and a real
 * WhatsApp socket. That is why three separate defects survived in it:
 *
 *   1. `stopping` was a one-way latch — after any stop, `connect()` returned
 *      immediately forever, so a session could never come back.
 *   2. A 401 (logged out) left the dead credentials in place, so the session
 *      could neither reconnect nor be re-paired.
 *   3. The primary could not be re-paired OR removed, so a logged-out primary
 *      was a permanent dead end.
 *
 * Each test below drives the real `WhatsAppSessionManager` and
 * `WhatsAppConnection` with a fake Baileys, and asserts the behaviour the
 * operator asked for.
 */

const test = require('node:test')
const assert = require('node:assert')

/* The auth store is stubbed: these tests are about session STATE, not SQL. */
const authStore = require('../src/auth-store')
const accountConfig = require('../src/account-config')

const cleared = []
const savedCreds = new Map()

authStore.createAuthState = async (baileys, sessionId) => {
  const registered = savedCreds.get(sessionId) === true
  return {
    state: { creds: { registered }, keys: {} },
    saveCreds: async () => {},
    storage: 'test'
  }
}
authStore.clearAuthState = async sessionId => { cleared.push(sessionId); savedCreds.delete(sessionId) }
authStore.listAuthSessions = async () => [...savedCreds.keys()]
authStore.pingDatabase = async () => 1
authStore.database = () => null
authStore.closeAuthStore = async () => {}

accountConfig.get = async (id, primary) => ({ sessionId: id, label: primary ? 'Architect' : 'Instance', enabled: true })
accountConfig.save = async (id, patch, primary) => ({ sessionId: id, label: patch?.label || 'Architect', enabled: true })
accountConfig.remove = async () => {}
accountConfig.ensure = async () => {}

const { WhatsAppConnection, WhatsAppSessionManager } = require('../src/server')

/* --------------------------------------------------------------- fake Baileys */

/**
 * A Baileys stand-in that records what the connection asked it to do and lets a
 * test drive the connection lifecycle by hand.
 */
function fakeBaileys () {
  const sockets = []
  const make = () => {
    const handlers = {}
    const sock = {
      user: { id: '2348012345678:1@s.whatsapp.net' },
      ev: { on: (name, fn) => { (handlers[name] = handlers[name] || []).push(fn) } },
      sendMessage: async () => ({ key: { id: 'x' } }),
      requestPairingCode: async phone => `CODE-${phone}`,
      end: () => {},
      emit: (name, payload) => (handlers[name] || []).forEach(fn => fn(payload)),
      handlers
    }
    sockets.push(sock)
    return sock
  }
  return {
    sockets,
    default: make,
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0] }),
    makeCacheableSignalKeyStore: k => k,
    Browsers: { ubuntu: () => ['Ubuntu', 'Chrome', '1'] },
    normalizeMessageContent: c => c,
    useMultiFileAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} })
  }
}

/** Builds a connection with a fake socket already attached. */
async function makeConnection (sessionId = 'architect-primary', primary = true) {
  const conn = new WhatsAppConnection(sessionId, primary)
  conn.baileys = fakeBaileys()
  conn.log = { info () {}, warn () {}, error () {}, debug () {}, child () { return this } }
  conn.config = { label: 'Architect', enabled: true }
  return conn
}

/* ------------------------------------------------------- 1. the stop latch */

test('a stopped connection can connect again (the stopping latch is cleared)', async () => {
  const conn = await makeConnection()
  await conn.stop()
  assert.equal(conn.stopping, true, 'stop() latched the flag')

  /* This is the exact call the dashboard's Reconnect makes. Before the fix it
   * returned immediately and the session stayed dead forever. */
  await conn.connect()
  assert.equal(conn.stopping, false, 'connect() cleared the latch')
  assert.ok(conn.sock, 'a socket was created')
})

test('reconnect works after a stop', async () => {
  const conn = await makeConnection()
  await conn.stop()
  await conn.reconnect()
  assert.ok(conn.sock, 'reconnect produced a socket')
  assert.equal(conn.stopping, false)
})

test('stop still wins for the socket it is closing', async () => {
  const conn = await makeConnection()
  await conn.connect()
  const first = conn.sock
  await conn.stop()
  assert.equal(conn.sock, null, 'stop nulled the socket')
  assert.notEqual(conn.sock, first)
})

/* --------------------------------------------------- 2. logged-out recovery */

test('a 401 clears the dead credentials so the session can be paired again', async () => {
  cleared.length = 0
  savedCreds.set('architect-primary', true)
  const conn = await makeConnection()
  await conn.connect()
  assert.equal(conn.registered, true, 'started registered')

  /* WhatsApp invalidates the session. */
  conn.sock.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 401 }, message: 'logged out' } }
  })
  await new Promise(r => setTimeout(r, 20))

  assert.equal(conn.state, 'logged-out')
  assert.equal(conn.registered, false, 'registered was cleared')
  assert.ok(cleared.includes('architect-primary'), 'the credentials were cleared from storage')
})

test('a logged-out session does not retry forever', async () => {
  savedCreds.set('architect-primary', true)
  const conn = await makeConnection()
  await conn.connect()
  const before = conn.baileys.sockets.length
  conn.sock.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 401 }, message: 'logged out' } }
  })
  await new Promise(r => setTimeout(r, 60))
  assert.equal(conn.baileys.sockets.length, before, 'no reconnect was attempted after a 401')
})

/* ------------------------------------------------ 3. the primary is re-pairable */

test('a disconnected primary can be paired again', async () => {
  const mgr = new WhatsAppSessionManager()
  const conn = await makeConnection()
  conn.state = 'logged-out'
  conn.registered = false
  conn.requestPairingCode = async phone => `CODE-${phone}`
  mgr.connections.set(mgr.primaryId, conn)

  const result = await mgr.pair('2348012345678', 'Architect', 'primary')
  assert.equal(result.accountType, 'primary')
  assert.match(result.code, /CODE-/)
})

test('a CONNECTED primary is still protected from a second pairing', async () => {
  const mgr = new WhatsAppSessionManager()
  const conn = await makeConnection()
  conn.state = 'connected'
  conn.registered = true
  mgr.connections.set(mgr.primaryId, conn)

  await assert.rejects(
    () => mgr.pair('2348012345678', 'Architect', 'primary'),
    /already connected/i
  )
})

test('a primary that is merely registered but not connected is pairable', async () => {
  /* The old guard tested `registered`, which stays true on a dead session. */
  const mgr = new WhatsAppSessionManager()
  const conn = await makeConnection()
  conn.state = 'disconnected'
  conn.registered = true
  conn.requestPairingCode = async phone => `CODE-${phone}`
  mgr.connections.set(mgr.primaryId, conn)

  const result = await mgr.pair('2348012345678', 'Architect', 'primary')
  assert.equal(result.accountType, 'primary')
})

/* ------------------------------------------------------- 4. remove a session */

test('a logged-out primary can be removed', async () => {
  const mgr = new WhatsAppSessionManager()
  const conn = await makeConnection()
  conn.state = 'logged-out'
  conn.stop = async () => { conn.stopping = true }
  conn.start = async () => {}
  mgr.connections.set(mgr.primaryId, conn)

  await mgr.remove(mgr.primaryId)
  /* A fresh primary slot is created so the dashboard always has one. */
  const fresh = mgr.connections.get(mgr.primaryId)
  assert.ok(fresh, 'a primary slot still exists')
  assert.notEqual(fresh, conn, 'it is a NEW connection, not the removed one')
})

test('a CONNECTED primary cannot be removed', async () => {
  const mgr = new WhatsAppSessionManager()
  const conn = await makeConnection()
  conn.state = 'connected'
  mgr.connections.set(mgr.primaryId, conn)

  await assert.rejects(() => mgr.remove(mgr.primaryId), /connected/i)
})

test('an additional instance can always be removed', async () => {
  const mgr = new WhatsAppSessionManager()
  const conn = await makeConnection('wa-two', false)
  conn.state = 'connected'
  conn.stop = async () => {}
  mgr.connections.set('wa-two', conn)

  await mgr.remove('wa-two')
  assert.equal(mgr.connections.has('wa-two'), false)
})

test('removing an unknown session is a 404, not a crash', async () => {
  const mgr = new WhatsAppSessionManager()
  await assert.rejects(() => mgr.remove('nope'), /not found/i)
})

/* ------------------------------------------- 5. multiple sessions, one primary */

test('several sessions can coexist with exactly one primary', async () => {
  const mgr = new WhatsAppSessionManager()
  const a = await makeConnection(mgr.primaryId, true)
  const b = await makeConnection('wa-two', false)
  const c = await makeConnection('wa-three', false)
  a.state = 'connected'; b.state = 'connected'; c.state = 'disconnected'
  mgr.connections.set(mgr.primaryId, a)
  mgr.connections.set('wa-two', b)
  mgr.connections.set('wa-three', c)

  const status = mgr.status()
  assert.equal(status.total, 3)
  assert.equal(status.connected, 2)
  assert.equal(status.primary.sessionId, mgr.primaryId, 'the primary is identified')
  assert.equal(status.accounts.filter(x => x.sessionId === mgr.primaryId).length, 1)
})

test('the primary is reported even when it is the only session', async () => {
  const mgr = new WhatsAppSessionManager()
  const a = await makeConnection(mgr.primaryId, true)
  a.state = 'logged-out'
  mgr.connections.set(mgr.primaryId, a)
  const status = mgr.status()
  assert.equal(status.total, 1)
  assert.equal(status.primary.state, 'logged-out')
})
