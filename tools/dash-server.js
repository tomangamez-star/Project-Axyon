'use strict'
/*
 * A dashboard server for browser verification.
 *
 * Boots the real `createDashboard` handler with real Postgres and a session
 * manager whose connections are inert but whose STATE is real, so the Remove
 * button can be exercised in a real browser without a WhatsApp socket.
 *
 * Prints the login token on stdout so the browser driver can inject it.
 */
const http = require('http')
const crypto = require('crypto')

const { createDashboard } = require('../src/dashboard')
const { WhatsAppSessionManager } = require('../src/server')
const dashAuth = require('../src/dash-auth')
const { database } = require('../src/auth-store')

const PORT = Number(process.env.PORT || 3111)
const OWNER = process.env.OWNER_TELEGRAM_ID || '2349110799878'

function makeSessions () {
  const mgr = new WhatsAppSessionManager()
  mgr.connections.clear()
  const make = (id, primary, state) => ({
    sessionId: id,
    primary,
    state,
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
  })
  mgr._make = make
  return mgr
}

async function main () {
  await dashAuth.ensureSchema()

  const raw = crypto.randomBytes(32).toString('hex')
  const hash = crypto.createHash('sha256').update(raw).digest('hex')
  const csrf = crypto.randomBytes(16).toString('hex')
  await database().query(
    `INSERT INTO axyon_dash_sessions(token_hash, phone, role, csrf, expires_at)
     VALUES($1,$2,'admin',$3,NOW()+INTERVAL '2 hours')`,
    [hash, OWNER, csrf]
  )

  const sessions = makeSessions()
  /* A logged-out primary: the exact case the Remove button must handle. */
  sessions.connections.set(sessions.primaryId, sessions._make(sessions.primaryId, true, 'logged-out'))
  sessions.connections.set('wa-two', sessions._make('wa-two', false, 'connected'))

  const logger = { info () {}, warn () {}, error () {}, debug () {} }
  const dashboard = createDashboard({
    sessions,
    database,
    lease: { status: () => ({ role: 'active', owned: true }) },
    logger
  })

  const server = http.createServer((q, r) => {
    void (async () => { if (await dashboard.handle(q, r)) return; r.writeHead(404).end() })()
      .catch(e => { if (!r.headersSent) r.writeHead(500); r.end(String(e)) })
  })
  server.listen(PORT, '127.0.0.1', () => {
    console.log(JSON.stringify({ port: PORT, token: raw, csrf, primary: sessions.primaryId }))
  })
}

main().catch(e => { console.error(e); process.exit(1) })
