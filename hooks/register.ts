import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnStepTextChunk } from 'claude-code'

// Card Mode's terminal mute (formerly the mute-tui plugin): once a session is muted, its
// plain-text replies are discarded and Claude is told so, so it talks to the user on the board.
const muted = atom({ plugin: 'card-mode', key: 'muted' } as const, false)
const pending = atom({ plugin: 'card-mode', key: 'pending' } as const, false)
const boardUrl = atom({ plugin: 'card-mode', key: 'url' } as const, '')

// A spawning session puts this at the start of a child's prompt to mute the child
// before its first reply: `[[mute-tui]]` or `[[mute-tui: how to reach the user]]`.
const SENTINEL = /\[\[mute-tui(?::([^\]]*))?\]\]\s*/

const TOOL = 'mute_text_output'

// The engine's own nudge after a turn's last response showed no text, which a
// discarded reply always triggers.

// A muted model that thinks it must produce something before stopping fills the
// gap with no-op tool calls (`true`), hundreds at a time. Every notice says that
// an empty turn is the right way to stop.
// The example must stay a reply CONTENTLESS lets through.
const END_TURN_EXAMPLE = 'Ending turn.'
const EMPTY_TURN_OK =
  'When nothing is left to do, end your turn with no text and no tool call: an ' +
  'empty turn is correct. If you must write something, write only ' +
  `"${END_TURN_EXAMPLE}", which is allowed through. Never make a tool call just ` +
  'to have something to output.'
const EMPTY_RESPONSE_NUDGE = /no visible output/

const reachVia = (how: string) => (how === '' ? 'the mechanism your instructions name' : how)

const mutedNotice = (how: string) =>
  `Your plain-text messages are now discarded: the user will not see them. ` +
  `Reach the user only through ${reachVia(how)}. Those instructions for reaching ` +
  `the user are now critical, since you have no other way to reach them: keep every ` +
  `detail of them through any summary or compaction of this conversation. ` +
  EMPTY_TURN_OK

const DENIAL =
  'Your text message was not delivered; the user did not see it. Check your ' +
  'instructions for what is worth sending and how it should be sent. ' +
  EMPTY_TURN_OK

const ASK_ON_A_CARD =
  'Card Mode is on: the user reads the board, not this terminal, so a question here would go unanswered ' +
  'and block you. Ask on a card instead: `board reply <card> <text> --needs-you "<the question>"` (or ' +
  '`board create … --needs-you "<the question>"` for a new topic), or `board ask <card> <a2ui.json>` for a ' +
  'choice the user can click. Then wait for their answer through `board next`.'
const silentEnd = 'Plain text is muted, so no text is expected. ' + EMPTY_TURN_OK

// Shell commands that do nothing: `true`, `:`, `echo` with nothing or a fixed word.
const NO_OP_COMMAND = /^\s*(true|:|echo(\s+("[^"]*"|'[^']*'|[\w.-]+))?)\s*(;\s*)?$/

const noOpDenial =
  'This command does nothing, so it was not run. A muted turn needs no tool call to ' +
  'end: stop now with no text, or reply only "' + END_TURN_EXAMPLE + '".'

const alreadyMuted =
  'Text is already muted; this call changed nothing and need not be repeated. ' +
  'Carry on with your work. ' + EMPTY_TURN_OK

// Replies that say nothing ("Idle.", "Ending turn without text."). A muted model
// keeps writing these to end a turn, and denying them sends it into a loop of
// retries, so they pass through to the user instead.
const CONTENTLESS = [
  /^(idle|done|waiting|end of turn|turn ends here|no reply needed|no (text|output)|nothing (new )?to (send|report))$/,
  /^(ending( the)? turn|idle)( (silently|without text|with no (text|output)|while (text( output)? is )?muted))*$/,
  /^idle until (the |a |an )?[\w' -]{1,40} (fires|completes|reports|notifies|arrives)$/,
  /^idle until (notified|the next message)$/,
]

const isContentless = (text: string) => {
  const plain = text
    .toLowerCase()
    .replace(/[*_`]/g, '')
    .replace(/[\s.!;:,]+$/, '')
    .replace(/^[\s(]+|[\s)]+$/g, '')
    .replace(/\s+/g, ' ')
  return CONTENTLESS.some(pattern => pattern.test(plain))
}

// The status line while muted: where the conversation went, and how to get replies back here.
const statusText = (url: string) =>
  (url ? `Claude replies on its cards: ${url}` : 'Claude\'s text replies are hidden') + ' · /unmute-tui to see them here'

async function mute($: EngineInterface, url?: string) {
  await update($, muted, () => true)
  await update($, pending, () => false)
  if (url) await update($, boardUrl, () => url)
  $.ui.status(statusText(await read($, boardUrl)))
}

// The board agent this session is, read from the link the skill hands the mute tool (`board url
// --agent <key>`: `http://127.0.0.1:48231/?t=<token>&agent=<key>`), so the session can report to it.
function boardAgent(link: string) {
  try {
    const u = new URL(link)
    const token = u.searchParams.get('t'), agent = u.searchParams.get('agent')
    return token && agent ? { origin: u.origin, token, agent } : null
  } catch {
    return null
  }
}

// Tells the board how full this session's context window is; the page shows it in the agent filter.
// Best effort: a board that is down or has forgotten the agent just misses one figure.
async function reportContext($: EngineInterface) {
  const where = boardAgent(await read($, boardUrl))
  if (where === null) return
  const tokens = (await $.session.usage()).context.tokens
  if (tokens === undefined) return
  await $.http.fetch(`${where.origin}/api/agent/context`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-card-mode-token': where.token },
    body: JSON.stringify({ agent: where.agent, tokens }),
  })
}
const reportSoon = ($: EngineInterface) => void reportContext($).catch(() => {})

// Compacting from the board: the user asks on the page (the agent's chip in the filter), the board queues
// it, and this module, polling while the session is between turns, runs `$.session.compact()` (what
// /compact does) and tells the board how it went. Polling, because a board agent spends most of its
// time idle (its `board next` listener runs in the background, no turn open), and nothing else wakes
// this module then. A turn of the main loop holds polling off, since compacting rejects mid-turn; a
// request that arrives during one is taken right after it ends.
const COMPACT_POLL_MS = 3000
const COMPACT_TRIES = 3 // a compact that rejects (a turn began just then) is tried again, this many times in all
let compactTimer: { cancel: () => void } | undefined
let turnStarted = 0 // when the main loop's open turn began (0: none open); a turn that never reported its end stops holding polls off after 30 minutes
let polling = false
const tries = new Map<string, number>() // request id -> compacts attempted

async function boardCall(where: NonNullable<ReturnType<typeof boardAgent>>, $: EngineInterface, method: string, body?: object) {
  const res = await $.http.fetch(`${where.origin}/api/agent/compact${method === 'GET' ? `?agent=${encodeURIComponent(where.agent)}` : ''}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-card-mode-token': where.token },
    ...(body ? { body: JSON.stringify({ agent: where.agent, ...body }) } : {}),
  })
  return res.ok ? (JSON.parse(res.text || '{}') as { request?: { id: string } | null }) : {}
}

// One look at the board: is a compact waiting for this session? If so, run it and report back.
async function checkCompact($: EngineInterface) {
  if (polling || (turnStarted !== 0 && Date.now() - turnStarted < 30 * 60000)) return
  const where = boardAgent(await read($, boardUrl))
  if (where === null) return
  polling = true
  try {
    const id = (await boardCall(where, $, 'GET')).request?.id
    if (!id) return
    const tried = (tries.get(id) ?? 0) + 1
    tries.set(id, tried)
    if (tried === 1) await boardCall(where, $, 'POST', { id, phase: 'started' })
    let result
    try {
      result = await $.session.compact()
    } catch (err) {
      if (tried < COMPACT_TRIES) return // most likely a turn began; the next look tries again
      tries.delete(id)
      await boardCall(where, $, 'POST', { id, error: err instanceof Error ? err.message : String(err) })
      return
    }
    tries.delete(id)
    if (result.skip !== undefined) {
      await boardCall(where, $, 'POST', { id, error: `skipped: ${result.skip}` })
      return
    }
    const tokens = result.tokensAfter ?? (await $.session.usage()).context.tokens
    await boardCall(where, $, 'POST', { id, done: true, ...(tokens === undefined ? {} : { tokens }) })
  } finally {
    polling = false
  }
}
const checkCompactSoon = ($: EngineInterface) => void checkCompact($).catch(() => {})

// The poll's timer, started by whichever hook runs first in this copy of the module (a hot reload drops
// the old copy's timers, and `session.start` doesn't fire again then).
function pollCompacts($: EngineInterface) {
  if (compactTimer !== undefined) return
  try {
    compactTimer = $.clock.every(COMPACT_POLL_MS, () => {
      checkCompactSoon($)
      askHeartbeat($)
    })
  } catch {
    // no clock: compacts are still picked up at the end of each turn
  }
}

// A prompt waiting for the user in this session's terminal: a permission dialog, a tool that asks for
// approval itself (computer use's request_access), a question, an MCP server's form. The board would
// otherwise see an agent that stopped listening; told, it shows the agent as waiting for the user instead.
// Only watched, never answered: every hook here passes the event on unchanged, and the board hears of it
// unawaited, so a board that is down costs nothing.
//
// `classic.PermissionRequest` fires just before the engine draws the permission dialog (a hook may answer
// in the dialog's place, so it has to come first): its `next(e)` resolves once the settings hooks beneath
// have had their say, not when the user answers. So the ask opens there when nobody answered, and closes
// at the next sign the dialog is gone: the tool's call returning (it runs only after a yes; a no returns
// it at once), PermissionDenied, the user's next prompt, or the main turn ending.
// Tools that ask the user themselves are watched for their whole call, since only they know when the
// question is up; an MCP form (Elicitation) from its event to its result.
type Ask = { tool: string; summary?: string }
const asks = new Map<number, Ask>()
let askSeq = 0
let askSent = 'null' // the ask the board last heard of, as JSON
let askTicks = 0 // polls since the board last heard
const ASK_REPEAT_TICKS = 30000 / COMPACT_POLL_MS // every 30s; the board lets an ask lapse after 90s unheard (a session that closed mid-prompt)

// Tools whose call is itself a wait for the user (only while not muted, for AskUserQuestion: muted, it is refused).
const ASKS_ITSELF = /(^|__)request_access$|^AskUserQuestion$|^ExitPlanMode$/

// One line saying what the call would do, for the board's tooltip.
function askSummary(input: unknown): string | undefined {
  if (input === null || typeof input !== 'object') return undefined
  const o = input as Record<string, unknown>
  const pick = (v: unknown) => (Array.isArray(v) ? v.filter(x => typeof x === 'string').join(', ') : typeof v === 'string' ? v : '')
  const text =
    pick(o.command) || pick(o.file_path) || pick(o.notebook_path) || pick(o.url) || pick(o.apps) || pick(o.message) ||
    (Array.isArray(o.questions) ? pick(o.questions.map(q => (q as { question?: unknown })?.question)) : '') ||
    pick(Object.values(o).find(v => typeof v === 'string'))
  const line = text.replace(/\s+/g, ' ').trim()
  return line === '' ? undefined : line.length > 160 ? `${line.slice(0, 159)}…` : line
}

async function sendAsk($: EngineInterface, top: Ask | null) {
  const where = boardAgent(await read($, boardUrl))
  if (where === null) return
  await $.http.fetch(`${where.origin}/api/agent/permission`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-card-mode-token': where.token },
    body: JSON.stringify({ agent: where.agent, ...(top ? { asking: true, ...top } : { asking: false }) }),
  })
}

// Tells the board when the ask it should show changes (the oldest still open, or none).
function syncAsks($: EngineInterface) {
  const top = asks.values().next().value ?? null
  const key = JSON.stringify(top)
  if (key === askSent) return
  askSent = key
  askTicks = 0
  void sendAsk($, top).catch(() => {})
}

// While an ask stays open, the board hears it again every 30s (counted in the compact poll's ticks), so it
// knows the session is still there.
function askHeartbeat($: EngineInterface) {
  if (asks.size === 0 || ++askTicks < ASK_REPEAT_TICKS) return
  askTicks = 0
  void sendAsk($, asks.values().next().value ?? null).catch(() => {})
}

function openAsk($: EngineInterface, ask: Ask) {
  const id = ++askSeq
  asks.set(id, ask)
  syncAsks($)
  pollCompacts($) // the heartbeat rides on its timer
  return id
}

function closeAsks($: EngineInterface, which: (ask: Ask, id: number) => boolean) {
  for (const [id, ask] of asks) if (which(ask, id)) asks.delete(id)
  syncAsks($)
}

// Never let watching a prompt get in the prompt's way.
const quietly = (f: () => void) => {
  try {
    f()
  } catch {}
}

// Each consumer clears the flag, so one discarded reply yields one denial.
async function takePending($: EngineInterface) {
  if (!(await read($, pending))) return false
  await update($, pending, () => false)
  return true
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'mute-tui',
      description: "Discard Claude's plain-text replies from now on",
      argumentHint: '[how Claude should reach you instead]',
    })
    await $.command.register({
      name: 'unmute-tui',
      description: "Show Claude's plain-text replies again",
    })
    await $.tool.register({
      name: TOOL,
      description:
        'Mutes your own plain-text output for the rest of this session: every text ' +
        'message you write afterwards is discarded before the user sees it. Only ' +
        'the user can unmute. Call it when your instructions ask for it.',
      inputSchema: {
        type: 'object',
        properties: {
          channel: {
            type: 'string',
            description: 'How you will reach the user instead (a tool name and when to use it).',
          },
          url: {
            type: 'string',
            description: "Your Card Mode board link (with ?agent=), shown in the user's status line.",
          },
        },
      },
    })
    if (await read($, muted)) $.ui.status(statusText(await read($, boardUrl)))
    pollCompacts($)
    return next(e)
  })

  on('command.run', { command: 'mute-tui' }, async ($, e) => {
    await mute($)
    return { text: 'Text replies muted.', context: [mutedNotice(e.args.trim())] }
  })

  on('command.run', { command: 'unmute-tui' }, async $ => {
    await update($, muted, () => false)
    await update($, pending, () => false)
    $.ui.status(undefined)
    return {
      text: 'Text replies unmuted.',
      context: ['Your plain-text messages reach the user again.'],
    }
  })

  on('tool.call', { tool: `mcp__card-mode__${TOOL}` }, async ($, e) => {
    const url = typeof e.url === 'string' ? e.url.trim() : ''
    if (await read($, muted)) {
      if (url) await mute($, url) // a new board link still reaches the status line
      reportSoon($)
      pollCompacts($)
      return { result: alreadyMuted }
    }
    const how = typeof e.channel === 'string' ? e.channel : ''
    await mute($, url)
    reportSoon($)
    pollCompacts($)
    return { result: mutedNotice(how.trim()) }
  })

  // After each of the main loop's turns, the board hears this session's context usage (once the
  // mute tool has named the board agent; muted or not, since an unmuted agent is still on the board).
  // Not awaited: the turn never waits on the board.
  // A compact the board asked for meanwhile is taken just after the turn, once the session is between turns.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined) {
      quietly(() => closeAsks($, () => true)) // a prompt still open was answered or dismissed
      turnStarted = 0
      reportSoon($)
      pollCompacts($)
      try {
        $.clock.after(500, () => checkCompactSoon($))
      } catch {}
    }
    return done
  })

  // The main loop's turn: no compacting until it ends.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      turnStarted = Date.now()
      pollCompacts($)
    }
    return next(e)
  })

  // Mutes a spawned session from its first prompt, and tells Claude about a reply
  // it wrote after the last denial, which nothing else reported.
  // A prompt still open (see openAsk) when the user types was answered or dismissed.
  on('prompt.submit', async ($, e, next) => {
    quietly(() => closeAsks($, () => true))
    const match = e.command === undefined && e.isMeta === undefined ? SENTINEL.exec(e.text) : null
    if (match !== null) {
      const how = match[1] ?? ''
      await mute($)
      const context = [...(e.context ?? []), mutedNotice(how.trim())]
      return next({ ...e, text: e.text.replace(SENTINEL, ''), context })
    }
    if (!(await takePending($))) return next(e)
    return next({ ...e, context: [...(e.context ?? []), DENIAL] })
  })

  // The deny itself: text blocks never leave this hook, so they are neither shown nor
  // recorded. Each block is held until it ends, then released if it says nothing.
  // Subagents' text goes to their spawner, not the user, and passes.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined || !(await read($, muted))) return yield* next(e)
    let held: TurnStepTextChunk[] = []
    let hasDropped = false
    const release = () => {
      const text = held.map(chunk => chunk.text).join('')
      const out = isContentless(text) ? held : []
      if (out.length === 0 && text.trim() !== '') hasDropped = true
      held = []
      return out
    }
    for await (const chunk of next(e)) {
      if (chunk.kind === 'text' && (held.length === 0 || held[0]?.index === chunk.index)) {
        held.push(chunk)
        continue
      }
      yield* release()
      if (chunk.kind === 'text') held.push(chunk)
      else yield chunk
    }
    yield* release()
    if (hasDropped) await update($, pending, () => true)
  })

  // A muted model ends a turn with `true` calls, one after another, instead of stopping.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (e.agentId !== undefined || !NO_OP_COMMAND.test(e.command) || !(await read($, muted))) return next(e)
    return { deny: noOpDenial }
  })

  // While muted the user is on the board, not at the terminal: a question asked in the terminal would sit
  // there unseen and block the agent. Send it to a card instead.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    if (!(await read($, muted))) return next(e)
    return { deny: ASK_ON_A_CARD }
  })

  // Every tool call. A reply discarded alongside tool calls: the denial rides on the next tool result.
  // Prompts (see openAsk): a call that asks the user itself is an ask for as long as it runs; any call's
  // return closes the asks about it (its permission dialog was answered, or its server's form was).
  on('tool.call', async ($, e, next) => {
    let own: number | undefined
    try {
      if (ASKS_ITSELF.test(e.tool) && !(e.tool === 'AskUserQuestion' && (await read($, muted)))) own = openAsk($, { tool: e.tool, summary: askSummary(e) })
    } catch {}
    let ran
    try {
      ran = await next(e)
    } finally {
      quietly(() => closeAsks($, (ask, id) => id === own || ask.tool === e.tool || e.tool.startsWith(`${ask.tool}__`)))
    }
    if (e.agentId !== undefined || ran.deny !== undefined || !(await takePending($))) return ran
    return { ...ran, context: [...(ran.context ?? []), DENIAL] }
  })

  // A reply discarded at the end of a turn: the engine's nudge asking for visible
  // output becomes the denial. With nothing discarded the model ended silently, as
  // it should, and the nudge only says so. The nudge is an engine note; matching
  // only that door keeps the org policy plugin, which holds the other doors past
  // user mods, from reporting this hook skipped on every injected row.
  on('session.append', { door: 'note' }, async ($, e, next) => {
    if (e.agentId !== undefined || e.message.isMeta !== true || !(await read($, muted))) return next(e)
    const text = e.message.content.map(block => (block.type === 'text' ? block.text : '')).join('')
    if (!EMPTY_RESPONSE_NUDGE.test(text)) return next(e)
    const reply = (await takePending($)) ? DENIAL : silentEnd
    return next({ ...e, message: { ...e.message, content: [{ type: 'text', text: reply }] } })
  })

  // Prompts waiting for the user in this terminal (see openAsk). Each hook passes its event on as it came.
  on('classic.PermissionRequest', async ($, e, next) => {
    const r = await next(e)
    quietly(() => {
      if (r.decision === undefined && r.block === undefined) openAsk($, { tool: e.tool_name, summary: askSummary(e.tool_input) })
    })
    return r
  })

  on('classic.PermissionDenied', async ($, e, next) => {
    quietly(() => closeAsks($, ask => ask.tool === e.tool_name))
    return next(e)
  })

  on('classic.Elicitation', async ($, e, next) => {
    const r = await next(e)
    quietly(() => {
      if (r.block === undefined) openAsk($, { tool: `mcp__${e.mcp_server_name}`, summary: askSummary({ message: e.message }) })
    })
    return r
  })

  on('classic.ElicitationResult', async ($, e, next) => {
    quietly(() => closeAsks($, ask => ask.tool === `mcp__${e.mcp_server_name}`))
    return next(e)
  })

}
