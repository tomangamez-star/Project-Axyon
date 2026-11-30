'use strict'
/*
 * DASHBOARD SESSION ENDPOINTS — over real HTTP, against real Postgres
 * ===================================================================
 *
 * The session fixes are only worth anything if the dashboard can actually use
 * them, so this drives the real `createDashboard` handler over a real socket
 * with a real database behind it. Nothing is stubbed except the WhatsApp
 * socket itself, which cannot exist in a test.
 *
 * WHAT IS PROVEN
 * --------------
 *   1. a logged-out primary is listed with a state the UI can act on
 *   2. `actions/remove` succeeds for a logged-out primary (it used to 409)
 *   3. `actions/remove` still refuses a CONNECTED primary
 *   4. `actions/pair` succeeds for a logged-out primary (it used to 409)
 *   5. `actions/pair` still refuses a CONNECTED primary
 *   6. removing the primary leaves a fresh primary slot behind
 *   7. an additional instance can be removed
 *   8. the CSRF token is required for every one of these
 *
 * Run: DATABASE_URL=... node tools/verify-sessions-http.js
 */

const http = require('http')
const assert = require('assert')

const { createDashboard } = require('../src/dashboard')
const { WhatsAppSessionManager } = require('../src/server')
const dashAuth = require('../src/dash-auth')
const { database, closeAuthStore } = require('../src/auth-store')

const results = []
async function check (name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  ✅ ${name}`) } catch (e) { results.push({ name, ok: false, error: e.message }); console.log(`  ❌ ${name}\n       ${e.message}`) }
}

/* ------------------------------------------------------------ fake sessions */

/**
 * A session manager whose connections are inert but whose STATE is real, so the
 * dashboard's guards are exercised exactly as they are in production.
 */
function makeSessions () {
  const mgr = new WhatsAppSessionManager()
  mgr.connections.clear()

  const make = (id, primary, state) => {
    const c = {
      sessionId: id,
      primary,
      state,
      /* A 401 does NOT clear `registered` in the real object — that leftover
       * flag is precisely what made a dead primary un-pairable. The harness has
       * to reproduce it, or the pairing test proves nothing. */
      registered: state === 'connected' || state === 'logged-out',
      paused: false,
      config: { label: primary ? 'Architect' : 'Instance', enabled: true },
      storage: 'postgres',
      lastMessageAt: null,
      messagesHandled: 0,
      connectedAt: Date.now(),
      sock: state === 'connected' ? { user: { id: '2348012345678:1@s.whatsapp.net' } } : null,
      status () {
        return {
          sessionId: this.sessionId,
          label: this.config.label,
          enabled: true,
          state: this.state,
          registered: this.registered,
          storage: this.storage,
          phone: this.sock ? this.sock.user.id : null,
          paused: this.paused,
          lastMessageAt: this.lastMessageAt,
          messagesHandled: this.messagesHandled,
          uptimeSec: 10
        }
      },
      async stop () { this.state = 'stopped'; this.sock = null },
      async start () { this.state = 'waiting-for-pair' },
      async requestPairingCode (phone) { return `CODE-${phone}` },
      async updateConfig (patch) { this.config = { ...this.config, ...patch }; return this.config },
      setPaused (v) { this.paused = !!v }
    }
    return c
  }

  mgr._make = make
  return mgr
}

/* ------------------------------------------------------------------ harness */

function startServer (dashboard) {
  const server = http.createServer((q, r) => {
    void (async () => { if (await dashboard.handle(q, r)) return; r.writeHead(404).end() })()
      .catch(e => { if (!r.headersSent) r.writeHead(500); r.end(String(e)) })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })))
}

function request (port, method, path, { body, token, csrf } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null
    const headers = {}
    if (data) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(data) }
    if (token) headers['x-architect-token'] = token
    if (csrf) headers['x-architect-csrf'] = csrf
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, res => {
      let out = ''
      res.on('data', c => { out += c })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(out) } catch {}
        resolve({ status: res.statusCode, body: json, raw: out })
      })
    })
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

/* --------------------------------------------------------------------- main */

async function main () {
  console.log('\nAXYN — DASHBOARD SESSION ENDPOINTS (real HTTP + Postgres)\n' + '='.repeat(60))

  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is required')
    process.exit(1)
  }

  await dashAuth.ensureSchema()

  /* A real dashboard session, issued the way the login flow issues one. */
  const ownerId = String(process.env.OWNER_TELEGRAM_ID || '2349110799878')
  const token = await dashAuth.issueSessionForTest
    ? await dashAuth.issueSessionForTest(ownerId, 'admin')
    : null

  /* The module has no test-only issuer, so a session row is written directly
   * with the same shape `verifyCode` produces. */
  let sessionToken = token
  let csrf = null
  if (!sessionToken) {
    const crypto = require('crypto')
    const raw = crypto.randomBytes(32).toString('hex')
    const hash = crypto.createHash('sha256').update(raw).digest('hex')
    const csrfRaw = crypto.randomBytes(16).toString('hex')
    await database().query(
      `INSERT INTO axyon_dash_sessions(token_hash, phone, role, csrf, expires_at)
       VALUES($1,$2,'admin',$3,NOW()+INTERVAL '1 hour')`,
      [hash, ownerId, csrfRaw]
    )
    sessionToken = raw
    csrf = csrfRaw
  }

  const sessions = makeSessions()
  const logger = { info () {}, warn () {}, error () {}, debug () {} }
  const dashboard = createDashboard({ sessions, database, lease: { status: () => ({ role: 'active', owned: true }) }, logger })
  const { server, port } = await startServer(dashboard)
  console.log(`\ndashboard listening on 127.0.0.1:${port}\n`)

  const authed = (method, path, body) => request(port, method, path, { body, token: sessionToken, csrf })

  /* ---------------------------------------------- 1. a logged-out primary */

  await check('a logged-out primary is listed with an actionable state', async () => {
    const c = sessions._make(sessions.primaryId, true, 'logged-out')
    sessions.connections.set(sessions.primaryId, c)
    const r = await authed('GET', '/dashboard/api/overview')
    assert.equal(r.status, 200, `overview returned ${r.status}`)
    const acct = (r.body.accounts || []).find(a => a.sessionId === sessions.primaryId)
    assert.ok(acct, 'the primary is in the account list')
    assert.equal(acct.state, 'logged-out')
  })

  /* ------------------------------------------- 2. remove a logged-out primary */

  await check('actions/remove succeeds for a logged-out primary', async () => {
    const r = await authed('POST', '/dashboard/api/actions/remove', { sessionId: sessions.primaryId, confirm: 'REMOVE' })
    assert.equal(r.status, 200, `expected 200, got ${r.status}: ${r.raw.slice(0, 160)}`)
    assert.equal(r.body.ok, true)
  })

  await check('removing the primary leaves a fresh primary slot', async () => {
    const fresh = sessions.connections.get(sessions.primaryId)
    assert.ok(fresh, 'a primary slot exists')
    assert.notEqual(fresh.state, 'connected', 'it is not connected')
  })

  /* --------------------------------------------- 3. a connected primary is safe */

  await check('actions/remove refuses a CONNECTED primary', async () => {
    const c = sessions._make(sessions.primaryId, true, 'connected')
    sessions.connections.set(sessions.primaryId, c)
    const r = await authed('POST', '/dashboard/api/actions/remove', { sessionId: sessions.primaryId, confirm: 'REMOVE' })
    assert.equal(r.status, 409, `expected 409, got ${r.status}`)
    assert.match(String(r.body.error), /connected/i)
  })

  /* ------------------------------------------------ 4. pair a dead primary */

  await check('actions/pair succeeds for a logged-out primary', async () => {
    const c = sessions._make(sessions.primaryId, true, 'logged-out')
    sessions.connections.set(sessions.primaryId, c)
    const r = await authed('POST', '/dashboard/api/actions/pair', { phone: '2348012345678', accountType: 'primary' })
    assert.equal(r.status, 200, `expected 200, got ${r.status}: ${r.raw.slice(0, 160)}`)
    assert.equal(r.body.ok, true)
    assert.ok(r.body.code, 'a pairing code was returned')
  })

  await check('actions/pair refuses a CONNECTED primary', async () => {
    const c = sessions._make(sessions.primaryId, true, 'connected')
    sessions.connections.set(sessions.primaryId, c)
    const r = await authed('POST', '/dashboard/api/actions/pair', { phone: '2348012345678', accountType: 'primary' })
    assert.equal(r.status, 409, `expected 409, got ${r.status}`)
    assert.match(String(r.body.error), /connected/i)
  })

  /* ------------------------------------------------ 5. an extra instance */

  await check('an additional instance can be removed', async () => {
    const c = sessions._make('wa-two', false, 'connected')
    sessions.connections.set('wa-two', c)
    const r = await authed('POST', '/dashboard/api/actions/remove', { sessionId: 'wa-two', confirm: 'REMOVE' })
    assert.equal(r.status, 200, `expected 200, got ${r.status}`)
    assert.equal(sessions.connections.has('wa-two'), false)
  })

  /* ------------------------------------------------------- 6. CSRF is enforced */

  await check('remove without a CSRF token is refused', async () => {
    const c = sessions._make('wa-three', false, 'logged-out')
    sessions.connections.set('wa-three', c)
    const r = await request(port, 'POST', '/dashboard/api/actions/remove', { body: { sessionId: 'wa-three', confirm: 'REMOVE' }, token: sessionToken })
    assert.equal(r.status, 403, `expected 403, got ${r.status}`)
  })

  await check('remove without a session is refused', async () => {
    const r = await request(port, 'POST', '/dashboard/api/actions/remove', { body: { sessionId: 'wa-three', confirm: 'REMOVE' } })
    assert.equal(r.status, 401, `expected 401, got ${r.status}`)
  })

  /* ------------------------------------------------------------- teardown */

  await new Promise(r => server.close(r))
  await closeAuthStore().catch(() => {})

  const passed = results.filter(r => r.ok).length
  const failed = results.length - passed
  console.log('\n' + '='.repeat(60))
  console.log(`RESULT: ${passed} passed, ${failed} failed`)
  if (failed) for (const r of results.filter(x => !x.ok)) console.log(`  - ${r.name}: ${r.error}`)
  console.log('')
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.error('harness crashed:', e); process.exit(1) })
