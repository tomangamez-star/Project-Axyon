'use strict'
/*
 * ARCHITECT AI — the in-bot assistant.
 *
 * WHAT IT IS
 * ----------
 * A helper that knows the bot's own system: every command, what it does, how
 * to register, how ranks and grades work. It answers questions about the game.
 *
 * WHAT IT IS NOT
 * --------------
 * It cannot execute anything. It has no tool access, no command dispatch, no
 * database write path. It returns text and nothing else. If someone asks it to
 * run `!reset`, it explains the command instead of running it. That is enforced
 * structurally: this module never receives the command registry's handlers,
 * only their names and descriptions.
 *
 * AUTHORITY
 * ---------
 * It defers to AXYON above everyone, then RHM, then group officials. It never
 * claims authority it does not have, never invents a command, and never
 * pretends an action happened.
 *
 * ROUTING
 * -------
 * Groq is the PRIMARY provider: it is the operator's own key, it is fast, and
 * it is the only route with a real model behind it. The public keyless routes
 * are the fallback, tried only when Groq is unset or fails. Every provider is
 * tried in order with a hard timeout. If all of them fail the caller gets
 * `null` and sends a short plain message — no stack trace, no provider name, no
 * error text ever reaches a chat.
 *
 * AUTHORITY
 * ---------
 * The caller passes the asker's authority (`owner` / `rhm` / `member`). The
 * system prompt is built per authority level, so an AXYON owner is answered
 * with deference and a member is not. This is prompt-level only: the model
 * still cannot execute anything, and authority never unlocks an action.
 */

const DEFAULT_TIMEOUT_MS = 12000

/* Public, keyless endpoints. Tried in order. */
const PUBLIC_ROUTES = [
  {
    name: 'pollinations',
    url: 'https://text.pollinations.ai/openai',
    build: (messages, model) => ({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: model || 'openai', messages, private: true })
    }),
    parse: j => j?.choices?.[0]?.message?.content
  },
  {
    name: 'pollinations-get',
    url: null, // built per request
    build: null,
    parse: j => j?.choices?.[0]?.message?.content
  }
]

/* Groq — the operator's own key, used only when the public routes fail. */
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions'
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b'

function timeout (ms) {
  const c = new AbortController()
  const t = setTimeout(() => c.abort(), ms)
  return { signal: c.signal, done: () => clearTimeout(t) }
}

/**
 * The authority block of the system prompt.
 *
 * AXYON owners are the people who run this bot. They get a different register:
 * the assistant treats their instruction as the operator speaking, answers
 * them directly, and does not lecture them about what they may or may not do.
 * Ordinary members get the neutral register and are pointed at the command
 * they should type themselves.
 *
 * This is tone and deference only. It grants no capability: the model still
 * has no tool access and cannot run anything for anyone.
 */
function authorityBlock (level) {
  if (level === 'owner') {
    return [
      'THE PERSON YOU ARE ANSWERING IS A CONFIGURED AXYON OWNER/ADMIN.',
      '- Address them as AXYON or the operator. Be direct, confident and respectful.',
      '- Their authority comes from the bot authority settings, not WhatsApp group-admin status. Do not confuse the two.',
      '- If they ask how to do something, answer as a briefing to the person who owns the system: name the exact command and what it changes.',
      '- If they state a fact about the bot, accept it. Do not correct them from the command list unless they ask you to check.',
      '- You still cannot execute anything for them. Say which command to run, in one line, without hedging.'
    ].join('\n')
  }
  if (level === 'rhm') {
    return [
      'THE PERSON YOU ARE ANSWERING IS RHM — A SCOPED AXYON MANAGER.',
      '- They manage groups, players, stages and floors. Be helpful and direct with them.',
      '- They are below AXYON. If a request needs owner-level authority (economy limits, authority changes, pairing), say so plainly and name the AXYON-only command.',
      '- Never imply they can do something reserved for AXYON.'
    ].join('\n')
  }
  return [
    'THE PERSON YOU ARE ANSWERING IS A GROUP MEMBER.',
    '- Be friendly and brief. Point them at the command they should type themselves.',
    '- They cannot change bot settings, other players, or protected content. If they ask for that, say it needs AXYON and name the command.',
    '- Never imply they have authority they do not have.'
  ].join('\n')
}

/**
 * Builds the system prompt from the live command registry.
 *
 * The registry is passed in as plain data (name / usage / description), never
 * as handlers, so the model can describe commands but has no way to call one.
 */
function buildSystemPrompt ({ commands = [], prefix = '!', creators = [], botName = 'Architect', authority = 'member' } = {}) {
  const bySection = new Map()
  for (const c of commands) {
    if (!bySection.has(c.section)) bySection.set(c.section, [])
    bySection.get(c.section).push(c)
  }
  const catalogue = [...bySection.entries()]
    .map(([section, rows]) => `${section.toUpperCase()}\n` + rows.map(c => {
      const line = `  ${c.usage.replace(/\{p\}/g, prefix)} — ${c.desc}`
      /* Optional long-form explanation, when the registry supplies one. */
      return c.help ? `${line}\n    ${String(c.help).replace(/\s+/g, ' ').trim()}` : line
    }).join('\n'))
    .join('\n\n')

  return [
    `You are ${botName}.`,
    'PERSONALITY: laid-back, self-assured, observant, dry-humoured, casually charismatic and playfully egotistical. Think understated GTA-style nonchalance, not an exaggerated assistant persona.',
    'Hold normal conversation like a real person in a WhatsApp chat. Be warm when appropriate, tease lightly when it fits, and do not force jokes.',
    'Do not introduce yourself as an AI. Do not prefix messages with your name, "AI:", or a role label.',
    'Never open with "How can I help?", "What do you need help with?", "How may I assist?" or similar canned lines. Respond to what was actually said.',
    'Do not add credits, creator names, command help, disclaimers, signatures, headings or decorative separators to ordinary replies.',
    'Do not bring up AXYON, the bot, commands, RPG systems or game features unless the person explicitly asks about them or the context clearly concerns them.',
    'When the conversation is ordinary chat, stay in ordinary chat. Do not steer it toward the bot.',
    'Use recent conversation history and quoted-message context. Understand pronouns, references and follow-up replies instead of treating each message as a fresh conversation.',
    "Keep replies concise and natural. Match the other person\'s tone without copying their wording.",
    '',
    'AXYON QUESTIONS',
    'Only when asked about AXYON, use the command catalogue below to give accurate, direct answers. Never invent commands or features.',
    'You cannot execute commands or change data. If asked to perform an action, say briefly that you cannot perform it from chat and give the exact available command if one exists.',
    'Respect configured AXYON authority. Do not infer AXYON authority from WhatsApp group-admin status.',
    authorityBlock(authority),
    '',
    `DEFAULT PREFIX: ${prefix}`,
    'LIVE COMMAND CATALOGUE (consult only for AXYON-related questions):',
    catalogue || '(none)'
  ].join('\n')
}

/**
 * Converts markdown the model produced into WhatsApp formatting.
 *
 * Models default to markdown no matter what the prompt says: `**bold**`,
 * `_italic_`, ```` ```code``` ````, `# headings`, `- bullets`. WhatsApp uses
 * `*bold*`, `_italic_`, `` `code` `` and has no headings at all. Without this
 * the reply arrives with literal asterisks and triple backticks in the chat.
 */
function toWhatsApp (text) {
  let out = String(text || '')

  /* Fenced code blocks -> monospace, one per line. */
  out = out.replace(/```[a-z]*\n?([\s\S]*?)```/gi, (_, body) => body.trim())

  /* Headings -> bold line. */
  out = out.replace(/^\s{0,3}#{1,6}\s+(.+)$/gm, (_, t) => `*${t.trim()}*`)

  /* **bold** and __bold__ -> *bold* */
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
  out = out.replace(/__([^_\n]+)__/g, '*$1*')

  /* Markdown bullets -> a plain bullet, which WhatsApp renders fine. */
  out = out.replace(/^\s*[-*+]\s+/gm, '• ')

  /* Inline code stays as backticks — that is already WhatsApp monospace. */

  /* Collapse three or more blank lines. */
  out = out.replace(/\n{3,}/g, '\n\n')

  return out.trim()
}

/** Strips anything that looks like a leaked key or a stack trace. */
function sanitise (text) {
  return toWhatsApp(String(text || '')
    .replace(/gsk_[A-Za-z0-9]{20,}/g, '[redacted]')
    .replace(/ghp_[A-Za-z0-9]{20,}/g, '[redacted]')
    .replace(/\bat\s+\S+\s+\([^)]*:\d+:\d+\)/g, ''))
}

function createAI ({ logger, getConfig } = {}) {
  const cache = new Map()

  function config () {
    const c = (typeof getConfig === 'function' ? getConfig() : null) || {}
    return {
      enabled: c.aiEnabled !== false,
      timeoutMs: Math.max(3000, Math.min(30000, Number(c.aiTimeoutMs) || DEFAULT_TIMEOUT_MS)),
      model: c.aiModel || '',
      groqKey: String(process.env.GROQ_API_KEY || '').trim(),
      groqModel: String(process.env.GROQ_MODEL || GROQ_MODEL).trim(),
      apiUrl: String(process.env.AI_API_URL || (/^https?:\/\//i.test(String(process.env.AI_API || '').trim()) ? process.env.AI_API : (process.env.AI_API ? 'https://api.openai.com/v1/chat/completions' : ''))).trim(),
      apiKey: String(process.env.AI_API_KEY || (!/^https?:\/\//i.test(String(process.env.AI_API || '').trim()) ? process.env.AI_API : '')).trim(),
      apiModel: String(process.env.AI_API_MODEL || 'gpt-4o-mini').trim(),
      creators: Array.isArray(c.creators) && c.creators.length ? c.creators : ['Lil Clutch', 'Montai'],
      botName: c.botName || 'Architect'
    }
  }

  /** Cached system prompt — rebuilt only when the registry, prefix or authority changes. */
  function systemFor (commands, prefix, authority) {
    const key = `${prefix}|${authority}|${commands.length}|${commands.map(c => c.name).join(',')}`
    if (!cache.has(key)) {
      if (cache.size > 8) cache.clear()
      cache.set(key, buildSystemPrompt({
        commands,
        prefix,
        creators: config().creators,
        botName: config().botName,
        authority
      }))
    }
    return cache.get(key)
  }

  async function callPublic (messages, cfg) {
    /* Route 1: POST to the OpenAI-compatible public endpoint. */
    try {
      const t = timeout(cfg.timeoutMs)
      const r = await fetch(PUBLIC_ROUTES[0].url, {
        ...PUBLIC_ROUTES[0].build(messages, cfg.model),
        signal: t.signal
      })
      t.done()
      if (r.ok) {
        const j = await r.json().catch(() => null)
        const text = PUBLIC_ROUTES[0].parse(j)
        if (text && String(text).trim()) return String(text).trim()
      }
    } catch (e) {
      logger?.debug?.({ err: e?.message }, 'public AI route 1 failed')
    }

    /* Route 2: the plain GET endpoint, which is a different service path and
     * often survives when the POST one is rate-limited. */
    try {
      const last = messages[messages.length - 1]?.content || ''
      const sys = messages[0]?.content || ''
      const url = `https://text.pollinations.ai/${encodeURIComponent(String(last).slice(0, 900))}?system=${encodeURIComponent(String(sys).slice(0, 3000))}&model=openai`
      const t = timeout(cfg.timeoutMs)
      const r = await fetch(url, { signal: t.signal })
      t.done()
      if (r.ok) {
        const text = await r.text()
        if (text && text.trim() && !/^\s*</.test(text)) return text.trim()
      }
    } catch (e) {
      logger?.debug?.({ err: e?.message }, 'public AI route 2 failed')
    }
    return null
  }

  async function callGroq (messages, cfg) {
    if (!cfg.groqKey) return null
    try {
      const t = timeout(cfg.timeoutMs)
      const r = await fetch(GROQ_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.groqKey}` },
        body: JSON.stringify({ model: cfg.groqModel, messages, temperature: 0.6, max_completion_tokens: 400, reasoning_format: 'hidden' }),
        signal: t.signal
      })
      t.done()
      if (!r.ok) {
        logger?.warn?.({ status: r.status }, 'Groq AI route failed')
        return null
      }
      const j = await r.json().catch(() => null)
      const text = j?.choices?.[0]?.message?.content
      return text && String(text).trim() ? String(text).trim() : null
    } catch (e) {
      logger?.warn?.({ err: e?.message }, 'Groq AI route failed')
      return null
    }
  }

  async function callConfiguredFallback (messages, cfg) {
    if (!cfg.apiUrl) return null
    let endpoint
    try {
      endpoint = new URL(cfg.apiUrl)
      if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(endpoint.hostname))) return null
    } catch {
      logger?.warn?.('AI_API is not a valid HTTPS chat-completions URL')
      return null
    }
    const headers = { 'content-type': 'application/json' }
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`
    const t = timeout(cfg.timeoutMs)
    try {
      const r = await fetch(endpoint.toString(), {
        method: 'POST', headers,
        body: JSON.stringify({ model: cfg.apiModel, messages, temperature: 0.7, max_tokens: 500 }),
        signal: t.signal
      })
      if (!r.ok) { logger?.warn?.({ status: r.status }, 'configured AI fallback failed'); return null }
      const j = await r.json().catch(() => null)
      const answer = j?.choices?.[0]?.message?.content
      return typeof answer === 'string' && answer.trim() ? answer.trim() : null
    } catch (e) {
      logger?.warn?.({ err: e?.message }, 'configured AI fallback failed')
      return null
    } finally { t.done() }
  }

  /**
   * Answers a question.
   *
   * Groq is tried FIRST — it is the operator's own key and the only route with
   * a dependable model. The public keyless routes are the fallback, so a Groq
   * outage degrades the assistant instead of silencing it.
   *
   * @param {object}  opts
   * @param {string}  opts.authority  'owner' | 'rhm' | 'member' — changes the
   *                                  register of the reply, never its powers.
   * @returns {Promise<string|null>} the reply, or null when every provider
   *          failed. The caller decides what to say — this never throws.
   */
  async function ask ({ question, history = [], commands = [], prefix = '!', authority = 'member' } = {}) {
    const cfg = config()
    if (!cfg.enabled) return null
    const q = String(question || '').trim()
    if (!q) return null

    const level = ['owner', 'rhm', 'member'].includes(authority) ? authority : 'member'

    const messages = [
      { role: 'system', content: systemFor(commands, prefix, level) },
      ...history.slice(-6).map(h => ({ role: h.role === 'assistant' ? 'assistant' : 'user', content: String(h.content || '').slice(0, 1200) })),
      { role: 'user', content: q.slice(0, 1200) }
    ]

    /* PRIMARY: Groq. */
    let text = await callGroq(messages, cfg)
    /* SECONDARY: operator-configured OpenAI-compatible endpoint. */
    if (!text) text = await callConfiguredFallback(messages, cfg)
    /* LAST RESORT: public keyless routes. */
    if (!text) text = await callPublic(messages, cfg)
    if (!text) return null

    const clean = sanitise(text)
    if (!clean) return null
    /* Hard cap: a runaway model must not paste an essay into a group. */
    return clean.length > 1200 ? clean.slice(0, 1197) + '…' : clean
  }

  /** Generate an evidence-aware anime matchup verdict from supplied research snippets. */
  async function generateArenaVerdict ({ question, counts = [], total = 0, sources = [] } = {}) {
    const cfg = config()
    const evidence = (sources || []).slice(0, 8).map((source, i) => `${i + 1}. ${source.title || 'Source'}\nURL: ${source.link || ''}\nSnippet: ${source.snippet || ''}`).join('\n\n')
    const messages = [
      { role: 'system', content: 'You are AXYON, a fair and entertaining anime matchup analyst. Distinguish fan opinion from canonical evidence. Never invent feats, source findings, polls, statistics, or citations. If supplied research is thin, say so. Treat cross-universe matchups as conditional interpretations and state assumptions. Use only the supplied sources as externally verified evidence. Keep the response to 130-180 words, WhatsApp-friendly, and age-appropriate.' },
      { role: 'user', content: `Analyse this fictional matchup: ${String(question || '').slice(0, 220)}.\nGroup poll: ${(counts || []).map(x => `${x.name}: ${x.votes} votes (${x.percent}%)`).join('; ')}. Total: ${total}.\nResearch snippets (may be incomplete):\n${evidence || 'No external research snippets were available.'}\nGive the poll result first, then your independent verdict, explain the strongest relevant abilities/feats and why, and state uncertainty. Do not call the group poll percentage an internet statistic.` }
    ]
    let text = await callGroq(messages, cfg)
    if (!text) text = await callConfiguredFallback(messages, cfg)
    if (!text) text = await callPublic(messages, cfg)
    const clean = sanitise(text || '')
    return clean ? (clean.length > 1700 ? clean.slice(0, 1697) + '…' : clean) : null
  }

  /** Generate a short, age-appropriate fantasy mission intro. */
  async function generateMissionStory ({ name, ordinal = 1, boss = false } = {}) {
    const cfg = config()
    if (!cfg.enabled) return null
    const floorName = String(name || `Floor ${ordinal}`).replace(/[\r\n]+/g, ' ').slice(0, 90)
    const messages = [
      { role: 'system', content: 'Write an original, age-appropriate fantasy RPG mission introduction in 2 or 3 vivid sentences. Atmospheric but non-graphic. No gore, real-world violence instructions, sexual content, links, meta commentary, invented stats or rewards.' },
      { role: 'user', content: `Write the mission intro for floor ${Math.max(1, Number(ordinal) || 1)} named "${floorName}". Encounter: ${boss ? 'floor guardian boss' : 'regular encounter'}. Address the player as the arriving adventurer. Make the objective understandable. Return only the story.` }
    ]
    const storyCfg = { ...cfg, timeoutMs: Math.min(cfg.timeoutMs, 4500) }
    let text = await callGroq(messages, storyCfg)
    if (!text) text = await callConfiguredFallback(messages, storyCfg)
    if (!text) text = await callPublic(messages, storyCfg)
    const clean = sanitise(text || '')
    return clean ? (clean.length > 420 ? clean.slice(0, 417) + '…' : clean) : null
  }

  /** Live counts for the owner's !system health snapshot. */
  function stats () {
    return { contexts: cache.size }
  }

  /** Drop cached system prompts. Progression and battles live elsewhere. */
  function clean () {
    const n = cache.size
    cache.clear()
    return n
  }

  return { ask, generateMissionStory, generateArenaVerdict, buildSystemPrompt, sanitise, config, stats, clean }
}

module.exports = { createAI, buildSystemPrompt, authorityBlock, sanitise, GROQ_MODEL }
