'use strict'
/*
 * ARCHITECT — WhatsApp entry point.
 *
 * WHAT CHANGED FROM THE OLD BUILD
 * -------------------------------
 * The old server mounted a whole second bot underneath this one: a casino, a
 * wallet, an "Odyssey" RPG, cards, duels, music, zones, a cursed-sticker
 * handler and a six-button menu tree. Every one of those had its own command
 * prefix (`/`), its own registration gate (`/start`) and its own button ids.
 * That is why the bot "still behaved like the old setup": the legacy router
 * ran first and answered with legacy copy.
 *
 * All of it is gone. This file now has exactly one command system — AXYON,
 * prefix `!`, registration `!arise` — and one message path. There is no
 * fallback router, so nothing from the old build is reachable.
 *
 * What is kept: pairing, the multi-account session manager, the instance
 * lease, the dashboard, and the output guard that keeps WhatsApp from
 * rate-limiting the account.
 */
const http = require('http')
const pino = require('pino')
const { createAuthState, clearAuthState, listAuthSessions, closeAuthStore, pingDatabase, database } = require('./auth-store')
const { createDashboard } = require('./dashboard')
const { createInstanceLease } = require('./instance-lease')
const { createAxyon } = require('./axyon-rpg')
const { createCommands } = require('./axyon-commands')
const { createAI } = require('./ai')
const { resolveMessageUserId } = require('./identity')
const { shouldHandleUpsert, resolveButtonId, isCommandText, ReplyRateLimiter } = require('./message-guard')
const accountConfig = require('./account-config')
const store = require('./axyon-store')
const cardSpawner = require('./card-spawn')
const dailyArena = require('./daily-arena')
const binaries = require('./binaries')

const logger = pino({ level: process.env.LOG_LEVEL || 'info' })
const port = Number(process.env.PORT || 3000)

/*
 * NO NATIVE BUTTONS.
 *
 * `sendButtons` used to be wired here to the native-flow transport. It is gone:
 * every reply is plain text with numbered options, so there is no interactive
 * payload left to reject, stall or swallow. The option is deliberately not
 * passed at all, so no code path can reach a button sender even if one is
 * reintroduced by accident.
 */
const axyon = createAxyon({ logger })

/*
 * THE ASSISTANT
 * -------------
 * It reads its settings (creators, model, timeout) from the store, so the
 * dashboard can change them without a redeploy. It is handed the command
 * catalogue only — never a handler — so it can explain but not execute.
 */
const ai = createAI({
  logger,
  getConfig: () => aiConfig
})
let aiConfig = { creators: ['Lil Clutch', 'Montai'], botName: 'Architect', aiEnabled: true }
function refreshAIConfig () {
  store.settings().then(s => { aiConfig = s }).catch(() => {})
}
refreshAIConfig()
setInterval(refreshAIConfig, 30000).unref?.()

const axyonCommands = createCommands({ axyon, logger, ai })

/* ------------------------------------------------------------------ output */

/**
 * Keeps the account safe from WhatsApp's burst limits.
 *
 * WHAT WAS WRONG
 * --------------
 * The old guard allowed 3 sends in 1.5 s and then went into a 5-10 second
 * TOTAL BLACKOUT: every send was queued and nothing left the process until a
 * random timer expired. That is the "bot stops responding entirely, then after
 * a long wait replies" symptom, exactly. Three quick commands were enough to
 * trigger it, and the wait was random, so the bot felt unpredictable.
 *
 * WHAT IT DOES NOW
 * --------------
 * A token bucket with a small, FIXED spacing between sends. Sends are never
 * dropped and never blacked out: they are paced. Under a genuine flood the
 * pacing widens gradually instead of slamming shut, and it recovers on its
 * own. Worst case a reply is a few hundred milliseconds late, never seconds.
 */
class GlobalOutputGuard {
  constructor (logger) {
    this.logger = logger
    this.queue = []
    this.draining = false
    this.timer = null
    this.rawSend = null
    this.noticeJid = null
    this.noticeText = ''

    /* Pacing, not blocking. */
    this.baseSpacing = 90          // ms between sends at rest
    this.maxSpacing = 900          // ms between sends under sustained load
    this.spacing = this.baseSpacing
    this.burstWindowMs = 1000
    this.burstLimit = 8            // sends per second before pacing widens
    this.recent = []
    this.lastSendAt = 0

    /* A single stalled send must not hold the queue open forever. */
    this.sendTimeoutMs = Number(process.env.AXYON_SEND_TIMEOUT_MS) || 20000
  }

  setRawSend (fn) { this.rawSend = fn }
  setNoticeText (v) { this.noticeText = String(v || '').trim() }

  /** Current pacing delay, widened when the recent rate is high. */
  currentSpacing () {
    const now = Date.now()
    this.recent = this.recent.filter(t => now - t <= this.burstWindowMs)
    if (this.recent.length <= this.burstLimit) return this.baseSpacing
    const over = this.recent.length - this.burstLimit
    return Math.min(this.maxSpacing, this.baseSpacing + over * 120)
  }

  /**
   * Queues a send. Always resolves with the send's result — it never rejects
   * because of pacing, and it never silently drops a message.
   */
  run (jid, fn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ jid, fn, resolve, reject })
      void this.drain()
    })
  }

  async drain () {
    if (this.draining) return
    this.draining = true
    try {
      while (this.queue.length) {
        const wait = Math.max(0, this.lastSendAt + this.currentSpacing() - Date.now())
        if (wait > 0) await new Promise(r => setTimeout(r, wait))
        const q = this.queue.shift()
        if (!q) break
        this.lastSendAt = Date.now()
        this.recent.push(this.lastSendAt)
        /*
         * A send that never settles must not wedge the queue.
         *
         * `drain` is a single loop: while it awaits one entry, every later
         * message waits behind it. A stalled `relayMessage` therefore silenced
         * the whole bot, not just the one command. Bound each send so a stall
         * costs one message instead of all of them.
         */
        let timer = null
        try {
          const result = await Promise.race([
            Promise.resolve().then(() => q.fn()),
            new Promise((resolve, reject) => {
              timer = setTimeout(
                () => reject(new Error(`send timed out after ${this.sendTimeoutMs}ms`)),
                this.sendTimeoutMs
              )
            })
          ])
          q.resolve(result)
        } catch (e) {
          q.reject(e)
        } finally {
          if (timer) clearTimeout(timer)
        }
      }
    } finally {
      this.draining = false
    }
  }

  /** Kept for compatibility with the dashboard's status view. */
  get cooling () { return false }
  get pending () { return this.queue.length }
}

/* --------------------------------------------------------------- connection */

class WhatsAppConnection {
  constructor (sessionId, primary = false) {
    this.sessionId = sessionId
    this.primary = primary
    this.log = logger.child({ waSession: sessionId })
    this.sock = null
    this.baileys = null
    this.config = null
    this.state = 'starting'
    this.registered = false
    this.storage = 'unknown'
    this.connectedAt = null
    this.generation = 0
    this.reconnectAttempt = 0
    this.pairingReady = false
    this.pairingInFlight = false
    this.stopping = false
    this.paused = false
    this.lastMessageAt = null
    this.messagesHandled = 0
    this.seen = new Map()
    this.ownMessageIds = new Set()
    this.aiThreads = new Map()
    this.outputGuard = new GlobalOutputGuard(this.log)
    this.replyLimiter = new ReplyRateLimiter()
  }

  status () {
    return {
      sessionId: this.sessionId,
      label: this.config?.label || '',
      enabled: this.config?.enabled !== false,
      state: this.state,
      registered: this.registered,
      storage: this.storage,
      phone: this.sock?.user?.id || null,
      paused: this.paused,
      lastMessageAt: this.lastMessageAt,
      messagesHandled: this.messagesHandled,
      uptimeSec: this.connectedAt ? Math.floor((Date.now() - this.connectedAt) / 1000) : 0
    }
  }

  setPaused (value) { this.paused = !!value }

  async start () {
    this.config = await accountConfig.get(this.sessionId, this.primary)
    if (!this.baileys) this.baileys = await import('@whiskeysockets/baileys')
    this.outputGuard.setNoticeText(
      '\u26a0\ufe0f *ARCHITECT COOLDOWN ENDED*\n\nToo many requests arrived at once. Please slow down so the WhatsApp account stays safe.'
    )
    await this.connect()
  }

  async updateConfig (patch) {
    this.config = await accountConfig.save(this.sessionId, patch, this.primary)
    return this.config
  }

  async connect () {
    /*
     * `stopping` is a one-way latch unless it is cleared here.
     *
     * THE BUG THIS FIXES — "the WhatsApp session will not come back"
     * -------------------------------------------------------------
     * `stop()` sets `stopping = true` and nothing ever set it back to false.
     * `connect()` begins with `if (this.stopping) return`, so after ANY stop —
     * a lease handover, a dashboard reconnect, a shutdown that was cancelled —
     * every later `connect()` returned immediately and the session stayed dead
     * for the life of the process. The dashboard showed "disconnected" and
     * Reconnect did nothing, because Reconnect called `connect()` on an object
     * that had permanently decided it was stopping.
     *
     * A fresh `connect()` is by definition not a stop, so the latch is cleared
     * at the top of it. `stop()` still wins for the socket it is closing,
     * because it bumps `generation` and nulls `sock` — the guards below check
     * both.
     */
    this.stopping = false
    const b = this.baileys
    const { state, saveCreds, storage } = await createAuthState(b, this.sessionId)
    this.registered = !!state.creds.registered
    this.storage = storage
    this.state = this.registered ? 'connecting' : 'waiting-for-pair'
    this.pairingReady = false
    const g = ++this.generation
    const { version } = await b.fetchLatestBaileysVersion()
    const sock = b.default({
      version,
      auth: { creds: state.creds, keys: b.makeCacheableSignalKeyStore(state.keys, this.log) },
      browser: b.Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      defaultQueryTimeoutMs: 60000,
      logger: this.log.child({ module: 'baileys' })
    })
    this.sock = sock
    // Expose the exact loaded Baileys namespace to feature modules that build raw protocol messages.
    sock.__axyonBaileys = b

    const rawSend = sock.sendMessage.bind(sock)
    this.outputGuard.setRawSend(rawSend)
    const rawRelayMessage = sock.relayMessage.bind(sock)
    sock.__axyonRelayInteractive = async (jid, message, options = {}) => {
      const result = await this.outputGuard.run(jid, () => rawRelayMessage(jid, message, options))
      const sentId = options.messageId
      if (sentId) { this.ownMessageIds.add(String(sentId)); if (this.ownMessageIds.size > 4000) this.ownMessageIds.delete(this.ownMessageIds.values().next().value) }
      return result
    }
    sock.sendMessage = async (jid, content, opts) => {
      const sent = await this.outputGuard.run(jid, () => rawSend(jid, content, opts))
      const sentId = sent?.key?.id
      if (sentId) { this.ownMessageIds.add(String(sentId)); if (this.ownMessageIds.size > 4000) this.ownMessageIds.delete(this.ownMessageIds.values().next().value) }
      return sent
    }
    /* Native button transport removed — see sendNativeButtons below. */

    sock.ev.on('creds.update', async () => {
      await saveCreds()
      this.registered = !!state.creds.registered
    })

    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (!['notify', 'append'].includes(type)) return
      // Baileys 7.0.1 currently leaves inbound poll-vote decryption disabled in its
      // internal process-message handler. Decrypt raw pollUpdateMessage events here.
      void dailyArena.handleIncomingMessages(messages, this.baileys, sock.user, this.log).catch(e => {
        this.log.warn({ err: e }, 'Daily Arena inbound poll vote processing failed')
      })
      for (const m of messages) {
        void this.handleMessage(sock, m, type).catch(async e => {
          this.log.error({ err: e, jid: m?.key?.remoteJid }, 'WhatsApp command failed')
          if (m?.key?.remoteJid) {
            await sock.sendMessage(m.key.remoteJid, { text: `Command failed: ${e.message}` }, { quoted: m }).catch(() => {})
          }
        })
      }
    })

    sock.ev.on('messages.update', updates => {
      void dailyArena.handleMessageUpdates(updates, this.baileys, this.log).catch(e => {
        this.log.warn({ err: e }, 'Daily Arena poll update handling failed')
      })
    })

    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
      if (this.generation !== g || this.sock !== sock) return
      if (qr) this.pairingReady = true
      if (connection === 'open') {
        this.state = 'connected'
        this.connectedAt = Date.now()
        this.reconnectAttempt = 0
        this.pairingReady = true
        this.log.info('WhatsApp connected')
        if (this.primary) {
          cardSpawner.start(sock)
          dailyArena.start(sock, { ai, baileys: this.baileys, logger: this.log })
        }
        /*
         * Reload the operator's custom room types.
         *
         * They live in the database so they survive a restart, but the
         * capacity rules are enforced in memory by `axyon-modes`. Without this
         * reload a custom type would exist in the table and be invisible to
         * `capacityFor()` after every deploy — the room would silently fall
         * back to a capacity of 1.
         */
        if (this.primary) {
          void (async () => {
            try {
              const rows = await store.roomTypes()
              const modesLib = require('./axyon-modes')
              for (const r of rows) {
                modesLib.registerRoomType({
                  id: r.type_id,
                  name: r.name,
                  minPlayers: r.min_players,
                  defaultMax: r.default_max,
                  hardMax: r.hard_max
                })
              }
              if (rows.length) this.log.info({ count: rows.length }, 'custom room types loaded')
            } catch (err) {
              this.log.warn({ err: err.message }, 'could not load custom room types')
            }
          })()
        }
      }
      if (connection === 'close') void this.onClose(sock, g, lastDisconnect)
    })

    this.log.info({ storage, registered: this.registered }, 'WhatsApp socket started')
  }

  async onClose (sock, g, d) {
    if (this.generation !== g || this.sock !== sock) return
    const code = d?.error?.output?.statusCode
    const message = String(d?.error?.message || '')
    const conflict = code === 440 || /conflict|replaced/i.test(message)
    if (this.primary) cardSpawner.stop(sock)
    this.sock = null
    this.state = code === 401 ? 'logged-out' : conflict ? 'standby-conflict' : 'disconnected'

    /*
     * LOGGED OUT — clear the dead credentials.
     *
     * THE BUG THIS FIXES
     * ------------------
     * A 401 means WhatsApp has invalidated the session: the phone unlinked the
     * device, or the account was logged out elsewhere. The stored `creds` are
     * now worthless, but the old code left them in place and simply returned.
     *
     * The consequence was a session that could never be recovered:
     *   - `connect()` read the dead creds, saw `registered: true`, and tried to
     *     resume a session WhatsApp had already killed — 401 again, forever.
     *   - `pair()` refused with "the primary Architect account is already
     *     linked", because `registered` was still true from those dead creds.
     *
     * So the account was stuck: not connected, and not pairable. Clearing the
     * credentials on 401 puts it back into `waiting-for-pair`, which is the
     * truth — it needs a new pairing code.
     */
    if (code === 401) {
      this.registered = false
      this.pairingReady = false
      try {
        await clearAuthState(this.sessionId)
        this.log.warn({ waSession: this.sessionId }, 'WhatsApp logged this session out; credentials cleared so it can be paired again')
      } catch (e) {
        this.log.error({ err: e?.message }, 'could not clear logged-out credentials')
      }
      return
    }

    if (this.stopping || code === 429) return
    if (conflict) {
      logger.error({ code }, 'WhatsApp session replaced; waiting 60 seconds before one safe recovery attempt')
      this.scheduleReconnect(g, 60000)
      return
    }
    this.reconnectAttempt++
    this.scheduleReconnect(g, Math.min(30000, 2000 * (2 ** Math.min(this.reconnectAttempt, 4))))
  }

  /**
   * Schedules one reconnect attempt, keeping a handle on the timer.
   *
   * The old code called `setTimeout` and dropped the handle. Two consequences:
   * a pending timer survived `stop()` (so a stopped session could still wake up
   * and reconnect), and the timer kept the Node process alive after everything
   * else had finished — which is why the session tests hung instead of exiting.
   *
   * The handle is stored so `stop()` can cancel it, and `unref()`'d so a pending
   * retry never holds the process open on its own.
   */
  scheduleReconnect (g, delayMs) {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.stopping && !this.sock && this.generation === g) void this.connect()
    }, delayMs)
    this.reconnectTimer.unref?.()
  }

  async waitForPairingReady (g, t = 20000) {
    const st = Date.now()
    while (Date.now() - st < t) {
      if (g !== this.generation) throw Error('WhatsApp socket restarted; run /pair again')
      if (this.sock && this.pairingReady) return
      await new Promise(r => setTimeout(r, 150))
    }
    throw Error('WhatsApp did not become pairing-ready')
  }

  async requestPairingCode (raw) {
    if (this.pairingInFlight) throw Error('A pairing request is already running')
    const phone = String(raw).replace(/\D/g, '').replace(/^0+/, '')
    if (!/^\d{8,15}$/.test(phone)) throw Error('Use international format')
    this.pairingInFlight = true
    try {
      await this.resetSocket(true)
      await this.waitForPairingReady(this.generation)
      this.state = 'pairing'
      return await this.sock.requestPairingCode(phone)
    } finally {
      this.pairingInFlight = false
    }
  }

  async resetSocket (clear) {
    this.generation++
    const old = this.sock
    this.sock = null
    try { old?.end(undefined) } catch {}
    if (clear) await clearAuthState(this.sessionId)
    this.reconnectAttempt = 0
    await this.connect()
  }

  async reconnect () { await this.resetSocket(false) }

  /* ------------------------------------------------------------- the router */

  /**
   * ONE message path. No legacy fallback.
   *
   * Order matters:
   *   1. dedupe + config gate
   *   2. the guard decides whether this is worth routing at all
   *   3. button taps go to the AXYON section handler
   *   4. text commands go to the AXYON router
   *   5. anything else is ignored
   */
  async handleMessage (sock, m, type = 'notify') {
    const jid = m?.key?.remoteJid
    const id = m?.key?.id
    if (!jid || !id || jid === 'status@broadcast' || this.seen.has(id)) return
    if (this.config?.enabled === false || this.paused) return

    const content = this.baileys.normalizeMessageContent(m.message) || {}
    const prefix = await this.prefixFor(jid)

    if (!shouldHandleUpsert(content, { fromMe: !!m.key.fromMe, type, prefix })) return

    this.lastMessageAt = new Date().toISOString()
    this.messagesHandled++
    this.seen.set(id, Date.now())
    if (this.seen.size > 2000) this.seen.clear()

    /*
     * FLOOD CONTROL
     * -------------
     * Only a COMMAND is rate-limited. Ordinary conversation is never counted,
     * the bot's own messages are never counted, and the bucket is per chat +
     * per sender (see ReplyRateLimiter). The warning is emitted once per mute
     * window, not on every suppressed message.
     */
    const isCommand = isCommandText(content, prefix)
    if (isCommand) {
      const limit = this.replyLimiter.check(m)
      if (!limit.allowed) {
        if (limit.warn) {
          await sock.sendMessage(jid, {
            text: `\ud83e\udd2b *EASY THERE*\n\nThat is a lot of commands at once. Architect is pausing you here for ${Math.ceil(limit.durationMs / 1000)} seconds.`
          }, { quoted: m }).catch(() => {})
        }
        return
      }
      if (this.replyLimiter.users.size > 500) this.replyLimiter.prune()
    }

    const button = resolveButtonId(content)
    if (button && await axyonCommands.section(sock, m, button)) return

    if (await axyonCommands.handle(sock, m, content)) return

    /*
     * THE ASSISTANT
     * -------------
     * Reached only when the message is NOT a command and NOT a button tap.
     * Two ways in, exactly as specified:
     *   1. the bot is @-mentioned in the text
     *   2. the message is a reply to one of the bot's own messages
     *
     * It is fire-and-forget: the message path returns immediately, so a slow
     * AI provider can never stall the bot for anyone else.
     */
    if (this.isAITrigger(sock, m, content)) {
      const question = this.aiQuestion(content)
      if (question) {
        void this.answerWithAI(sock, m, question).catch(e => {
          this.log.warn({ err: e?.message }, 'AI answer failed')
        })
      }
      return
    }
    // Nothing else. The old build fell through to a legacy router here.
  }

  /** True when this message is addressed to the assistant. */
  isAITrigger (sock, m, content) {
    if (aiConfig?.aiEnabled === false) return false
    const cleanId = value => String(value || '').split(':')[0].split('@')[0].replace(/\D/g, '')
    const selfIds = new Set([sock?.user?.id, sock?.user?.lid, sock?.user?.jid].map(cleanId).filter(Boolean))
    if (!selfIds.size) return false
    const contexts = [
      content?.extendedTextMessage?.contextInfo,
      content?.imageMessage?.contextInfo,
      content?.videoMessage?.contextInfo,
      content?.documentMessage?.contextInfo,
      content?.audioMessage?.contextInfo,
      content?.stickerMessage?.contextInfo,
      content?.buttonsResponseMessage?.contextInfo,
      content?.templateButtonReplyMessage?.contextInfo
    ].filter(Boolean)
    const mentioned = contexts.flatMap(ci => ci.mentionedJid || []).map(cleanId)
    if (mentioned.some(id => selfIds.has(id))) return true

    // Replies to our messages: Baileys may expose the quoted author as participant,
    // participantAlt, or (in a direct chat) the chat JID. Check every context shape.
    for (const ci of contexts) {
      if (ci.stanzaId && this.ownMessageIds?.has(String(ci.stanzaId))) return true
      const authors = [ci.participant, ci.participantAlt, ci.remoteJid, ci.remoteJidAlt].map(cleanId).filter(Boolean)
      if (authors.some(id => selfIds.has(id))) return true
    }

    // Address Architect by name even when the sender doesn't use an @mention.
    const raw = String(content?.conversation || content?.extendedTextMessage?.text || content?.imageMessage?.caption || content?.videoMessage?.caption || '').trim()
    const name = String(aiConfig?.botName || 'Architect').trim()
    if (name && new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(raw)) return true
    return false
  }

  aiQuestion (content) {
    const raw = String(content?.conversation || content?.extendedTextMessage?.text || content?.imageMessage?.caption || content?.videoMessage?.caption || '').trim()
    if (!raw) return ''
    const assistantName = String(aiConfig?.botName || 'Architect').trim()
    const escapedName = assistantName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return raw
      .replace(/@\d{5,20}/g, ' ')
      .replace(assistantName ? new RegExp(`\\b${escapedName}\\b`, 'gi') : /$^/, ' ')
      .replace(/^[\s,:-]+/, '')
      .replace(/\s+/g, ' ')
      .trim() || 'Someone called your name. Reply with a brief, casual acknowledgement, not an offer of assistance.'
  }

  quotedAIText (content) {
    const contexts = [
      content?.extendedTextMessage?.contextInfo,
      content?.imageMessage?.contextInfo,
      content?.videoMessage?.contextInfo,
      content?.documentMessage?.contextInfo,
      content?.audioMessage?.contextInfo
    ].filter(Boolean)
    for (const ci of contexts) {
      const quoted = this.baileys?.normalizeMessageContent?.(ci.quotedMessage) || ci.quotedMessage || {}
      const text = String(quoted.conversation || quoted.extendedTextMessage?.text || quoted.imageMessage?.caption || quoted.videoMessage?.caption || '').trim()
      if (text) return text.slice(0, 900)
    }
    return ''
  }

  async answerWithAI (sock, m, question) {
    const ctx = await axyonCommands.buildContext(sock, m, {})
    const threadKey = `${ctx.jid}:${ctx.userId}`
    const history = this.aiThreads.get(threadKey) || []
    const content = this.baileys.normalizeMessageContent(m.message) || {}
    const quoted = this.quotedAIText(content)
    const contextualQuestion = quoted
      ? `The user is replying to this earlier message: \"${quoted}\"\nTheir message: ${question}`
      : question
    const reply = await axyonCommands.answerAI(sock, m, ctx, contextualQuestion, history)
    if (reply) {
      const next = [...history,
        { role: 'user', content: contextualQuestion.slice(0, 1200) },
        { role: 'assistant', content: String(reply).slice(0, 1200) }
      ].slice(-12)
      this.aiThreads.set(threadKey, next)
      if (this.aiThreads.size > 500) this.aiThreads.delete(this.aiThreads.keys().next().value)
    }
  }

  /** Reads the active prefix without building a full command context. */
  async prefixFor (jid) {
    try {
      const settings = await require('./axyon-store').settings()
      if (String(jid).endsWith('@g.us')) {
        const g = await require('./axyon-store').group(jid)
        if (g?.prefix) return g.prefix
      }
      return settings.prefix
    } catch {
      return '!'
    }
  }

  /* --------------------------------------------------------------- buttons */

  /*
   * REMOVED.
   *
   * `sendNativeButtons` built a WhatsApp native-flow interactive payload and
   * relayed it. That transport is what took `!fight` and `!floor` off the air:
   * the battle card existed only inside the payload, so a rejection or a stall
   * meant no message at all. Every reply is now plain text with numbered
   * options, and the numbered reply is resolved in axyon-commands `handle`.
   *
   * Nothing calls this any more. It is kept as an explicit throw so that a
   * future call site fails loudly in development instead of silently
   * reintroducing the bug.
   */
  async sendNativeButtons () {
    throw new Error('native buttons have been removed; replies are plain text with numbered options')
  }

  async stop () {
    this.stopping = true
    /* Cancel a pending reconnect: a stopped session must not wake up later. */
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    if (this.primary) cardSpawner.stop(this.sock)
    this.generation++
    try { this.sock?.end(undefined) } catch {}
    this.sock = null
  }
}

/* ---------------------------------------------------------------- sessions */

class WhatsAppSessionManager {
  constructor () {
    this.connections = new Map()
    this.primaryId = process.env.WA_SESSION_ID || 'architect-primary'
    this.maxSessions = Math.max(1, Math.min(20, Number(process.env.WA_MAX_SESSIONS) || 5))
  }

  async start () {
    await accountConfig.ensure()
    const saved = await listAuthSessions()
    const ids = [...new Set([this.primaryId, ...saved])]
    for (const id of ids) {
      const c = new WhatsAppConnection(id, id === this.primaryId)
      this.connections.set(id, c)
      await c.start().catch(e => logger.error({ err: e, waSession: id }, 'WhatsApp session failed to start'))
    }
  }

  list () { return [...this.connections.values()].map(c => c.status()) }

  status () {
    const all = this.list()
    const primary = all.find(x => x.sessionId === this.primaryId) || all[0] || null
    return { primary, accounts: all, connected: all.filter(x => x.state === 'connected').length, total: all.length }
  }

  get (id) { return this.connections.get(String(id || this.primaryId)) }

  async pair (phone, label = 'Architect', accountType = 'primary') {
    if (!['primary', 'instance'].includes(accountType)) {
      throw Object.assign(Error('Choose primary or additional instance'), { status: 400 })
    }
    const primary = this.get(this.primaryId)
    if (accountType === 'primary') {
      if (!primary) throw Object.assign(Error('Primary Architect session is not initialized'), { status: 503 })
      /*
       * THE PRIMARY MUST BE RE-PAIRABLE.
       *
       * This used to refuse whenever `primary.registered` was true, which is
       * the wrong test. `registered` only means "credentials exist", not "the
       * session is alive". A logged-out or permanently disconnected primary
       * still had `registered: true`, so the operator was told "already linked"
       * about an account that was not linked to anything — and had no way to
       * recover it, because the primary also could not be removed.
       *
       * The correct test is whether the session is actually CONNECTED. If it
       * is, pairing again would be a mistake and is refused. If it is not, the
       * operator is trying to recover a dead session, which is exactly what
       * pairing is for.
       */
      if (primary.state === 'connected' && primary.registered) {
        throw Object.assign(Error('The primary Architect account is already connected. Choose Additional instance to pair another number, or disconnect it first.'), { status: 409 })
      }
      await primary.updateConfig({ label: 'Architect' })
      const code = await primary.requestPairingCode(phone)
      return { id: primary.sessionId, code, accountType: 'primary' }
    }
    if (this.connections.size >= this.maxSessions) {
      throw Object.assign(Error(`Maximum ${this.maxSessions} WhatsApp accounts reached`), { status: 409 })
    }
    const clean = String(label || 'architect-instance').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-|-$/g, '').slice(0, 30)
    const id = `wa-${clean || Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
    const c = new WhatsAppConnection(id, false)
    this.connections.set(id, c)
    try {
      await accountConfig.save(id, { label: String(label || 'Architect Instance') }, false)
      await c.start()
      const code = await c.requestPairingCode(phone)
      return { id, code, accountType: 'instance' }
    } catch (e) {
      this.connections.delete(id)
      await c.stop().catch(() => {})
      await clearAuthState(id).catch(() => {})
      await accountConfig.remove(id).catch(() => {})
      throw e
    }
  }

  async reconnect (id) {
    const c = this.get(id)
    if (!c) throw Object.assign(Error('WhatsApp account not found'), { status: 404 })
    await c.reconnect()
  }

  setPaused (id, value) {
    const c = this.get(id)
    if (!c) throw Object.assign(Error('WhatsApp account not found'), { status: 404 })
    c.setPaused(value)
    return c.status()
  }

  /**
   * Removes a session.
   *
   * THE PRIMARY IS REMOVABLE WHEN IT IS DEAD.
   *
   * This used to refuse unconditionally: "the primary Architect account cannot
   * be removed here". Combined with the old pairing guard, that made a
   * logged-out primary a permanent dead end — it could not be re-paired and it
   * could not be removed, so the only recovery was a full `remove-all`.
   *
   * The rule now: a primary that is CONNECTED is protected, because removing a
   * live account is destructive and almost always a mistake. A primary that is
   * logged out or disconnected is removable — that is the operator cleaning up
   * a session that no longer works.
   *
   * Removing the primary does not leave the manager without one: a fresh,
   * unpaired primary slot is created immediately, so the dashboard always has
   * something to pair into.
   */
  async remove (id) {
    id = String(id || '')
    const c = this.connections.get(id)
    if (!c) throw Object.assign(Error('WhatsApp account not found'), { status: 404 })

    const isPrimary = id === this.primaryId
    if (isPrimary && c.state === 'connected') {
      throw Object.assign(Error('The primary Architect account is connected. Disconnect it first, then remove it.'), { status: 409 })
    }

    await c.stop()
    await clearAuthState(id)
    await accountConfig.remove(id)
    this.connections.delete(id)

    /* Keep a primary slot available so the dashboard is never left with
     * nothing to pair into. */
    if (isPrimary) {
      const fresh = new WhatsAppConnection(this.primaryId, true)
      this.connections.set(this.primaryId, fresh)
      await accountConfig.save(this.primaryId, { label: 'Architect' }, true)
      await fresh.start().catch(e => logger.error({ err: e, waSession: this.primaryId }, 'fresh primary failed to start'))
    }
    return true
  }

  async resetAll () {
    const ids = [...this.connections.keys()]
    await Promise.allSettled([...this.connections.values()].map(c => c.stop()))
    for (const id of ids) {
      await clearAuthState(id)
      await accountConfig.remove(id)
    }
    this.connections.clear()
    const primary = new WhatsAppConnection(this.primaryId, true)
    this.connections.set(this.primaryId, primary)
    await accountConfig.save(this.primaryId, { label: 'Architect' }, true)
    await primary.start()
    return { removed: ids.length }
  }

  async stop () { await Promise.allSettled([...this.connections.values()].map(c => c.stop())) }
}

/* ------------------------------------------------------------------- boot */

const sessions = new WhatsAppSessionManager()
const lease = createInstanceLease({ database, logger })
const dashboard = createDashboard({ sessions, database, lease, logger })

const healthServer = http.createServer((q, r) => {
  void (async () => {
    if (await dashboard.handle(q, r)) return
    if (q.url === '/' || q.url === '/health') {
      r.writeHead(200, { 'content-type': 'application/json' })
      r.end(JSON.stringify({ ok: true, instance: lease.status(), whatsapp: sessions.status() }))
      return
    }
    r.writeHead(404).end()
  })().catch(e => {
    logger.error({ err: e }, 'HTTP request failed')
    if (!r.headersSent) r.writeHead(500, { 'content-type': 'application/json' })
    r.end(JSON.stringify({ ok: false, error: 'Internal server error' }))
  })
})

async function main () {
  healthServer.listen(port, '0.0.0.0', () => logger.info({ port }, 'Architect health server listening'))
  /*
   * Report the play toolchain at startup. `!play` depends on three external
   * programs that a managed host does not ship, and the old build failed at
   * request time with a generic message. Logging them here means a deploy's
   * logs answer "is yt-dlp installed?" without anyone needing shell access.
   * Deliberately not awaited before the server listens: a slow version probe
   * must never delay the health check.
   */
  void binaries.logStartup(logger).catch(e => logger.warn({ err: e?.message }, 'toolchain check failed'))
  const acquired = await lease.acquire(async () => { await sessions.stop() })
  if (!acquired) return
  await sessions.start()
  logger.info({ accounts: sessions.list().length }, 'Architect control and WhatsApp sessions started')
}

async function shutdown (signal) {
  logger.info({ signal }, 'shutting down')
  await sessions.stop()
  await lease.release()
  healthServer.close()
  await closeAuthStore()
  process.exit(0)
}

process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('unhandledRejection', e => logger.error({ err: e }, 'unhandled rejection'))

/*
 * Boot only when this file is the entry point.
 *
 * Without this guard, `require('./server')` from a test started a real HTTP
 * server and a real WhatsApp connection — so the session manager could not be
 * unit-tested at all, which is why the `stopping` latch and the pairing guard
 * survived for so long. `npm start` still runs it exactly as before.
 */
if (require.main === module) {
  main().catch(e => { logger.fatal({ err: e }, 'startup failed'); process.exit(1) })
}

module.exports = { WhatsAppConnection, WhatsAppSessionManager, GlobalOutputGuard, main }
