import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnStepTextChunk } from 'claude-code'

// Card Mode's terminal mute (formerly the mute-tui plugin): once a session is muted, its
// plain-text replies are discarded and Claude is told so, so it talks to the user on the board.
const muted = atom({ plugin: 'card-mode', key: 'muted' } as const, false)
const pending = atom({ plugin: 'card-mode', key: 'pending' } as const, false)
const boardUrl = atom({ plugin: 'card-mode', key: 'url' } as const, '')
const interactive = atom({ plugin: 'card-mode', key: 'interactive' } as const, false)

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

// Tells the board how full this session's context window is (the page shows it in the agent filter) and
// the directory the session runs in (forks from the board start there; a project without one takes it).
// Best effort: a board that is down or has forgotten the agent just misses one figure.
async function reportContext($: EngineInterface) {
  const where = boardAgent(await read($, boardUrl))
  if (where === null) return
  const tokens = (await $.session.usage()).context.tokens
  let cwd: string | undefined
  try {
    cwd = await $.session.cwd()
  } catch {}
  if (tokens === undefined && !cwd) return
  const res = await $.http.fetch(`${where.origin}/api/agent/context`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-card-mode-token': where.token },
    body: JSON.stringify({ agent: where.agent, ...(tokens === undefined ? {} : { tokens }), ...(cwd ? { cwd } : {}) }),
  })
  // Auto-compact early (the agent's setting on the board, `autoCompactEarly`: its threshold, 0 when off): the board
  // decides on this very report, queuing the compact its button would, loop guards and all (server.mjs, autoCompact).
  // Said queued: taken now (checkCompact holds off mid-turn) rather than at the next poll.
  if (res.ok && (JSON.parse(res.text || '{}') as { compactQueued?: boolean }).compactQueued === true) checkCompactSoon($)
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

// Turns, for the board's auto-sleep (server.mjs): the board puts an agent it started to sleep only after an idle
// hour with no turn running, and only knows that from here. Said at the main loop's turn start and end, and again
// every minute (counted in the compact poll's ticks) so a restarted board learns it without waiting for a turn.
const TURN_REPEAT_TICKS = 20 // × COMPACT_POLL_MS: once a minute
let turnTicks = 0
async function reportTurn($: EngineInterface, active: boolean) {
  const where = boardAgent(await read($, boardUrl))
  if (where === null) return
  await $.http.fetch(`${where.origin}/api/agent/turn`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-card-mode-token': where.token },
    body: JSON.stringify({ agent: where.agent, active }),
  })
}
const reportTurnSoon = ($: EngineInterface, active: boolean) => {
  turnTicks = 0
  void reportTurn($, active).catch(() => {})
}
function turnHeartbeat($: EngineInterface) {
  if (++turnTicks < TURN_REPEAT_TICKS) return
  reportTurnSoon($, turnStarted !== 0)
}

// The poll's timer, started by whichever hook runs first in this copy of the module (a hot reload drops
// the old copy's timers, and `session.start` doesn't fire again then).
function pollCompacts($: EngineInterface) {
  if (compactTimer !== undefined) return
  try {
    compactTimer = $.clock.every(COMPACT_POLL_MS, () => {
      checkCompactSoon($)
      askHeartbeat($)
      turnHeartbeat($)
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
// A yes is followed by the tool running, maybe for minutes, and no event marks the answer itself (the dialog
// is the engine's alone). The one sign of it is the run-in-background pill (`ToolProgress`), which the
// terminal draws only under a call that is running, so after its dialog was answered: Bash and the like
// show it a moment into their run, and its first drawing closes the ask about that call. The pill names the
// call by tool_use_id, which PermissionRequest lacks, so each ask is tied to the call it is about: the call
// of that tool in flight in `tool.call` (whose `next` holds the check, the dialog and the run) that has no ask.
// Tools that ask the user themselves are watched for their whole call, since only they know when the
// question is up; an MCP form (Elicitation) from its event to its result.
type Ask = { tool: string; summary?: string }
const asks = new Map<number, Ask>()
const askCalls = new Map<number, string>() // ask -> the tool_use_id it is about, where known (not sent to the board)
type Call = { tool: string; agentId?: string; summary?: string }
const inFlight = new Map<string, Call>() // tool_use_id -> calls between their tool.call and its return

// The call a permission request is about: the one in flight of that tool and loop with no ask yet, the one
// whose input reads the same where several are.
function callFor(tool: string, agentId: string | undefined, summary: string | undefined) {
  const taken = new Set(askCalls.values())
  const free = [...inFlight].filter(([id, c]) => c.tool === tool && c.agentId === agentId && !taken.has(id))
  const same = free.filter(([, c]) => c.summary === summary)
  return (same.length === 1 ? same[0] : free.length === 1 ? free[0] : undefined)?.[0]
}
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

function openAsk($: EngineInterface, ask: Ask, call?: string) {
  const id = ++askSeq
  asks.set(id, ask)
  if (call !== undefined) askCalls.set(id, call)
  syncAsks($)
  pollCompacts($) // the heartbeat rides on its timer
  return id
}

function closeAsks($: EngineInterface, which: (ask: Ask, id: number) => boolean) {
  for (const [id, ask] of asks) {
    if (!which(ask, id)) continue
    asks.delete(id)
    askCalls.delete(id)
  }
  syncAsks($)
}

// The call is running, so its dialog was answered yes: the asks about it close. An ask tied to no call (the
// request matched none in flight) closes on its tool's running call alike.
function callRunning($: EngineInterface, callId: string) {
  const call = inFlight.get(callId)
  closeAsks($, (ask, id) => {
    const about = askCalls.get(id)
    return about === callId || (about === undefined && call !== undefined && ask.tool === call.tool)
  })
}

// Never let watching a prompt get in the prompt's way.
const quietly = (f: () => void) => {
  try {
    f()
  } catch {}
}

// Coming back after a quit (`claude --resume`): the session's `board next` listener died with the old process,
// and the mute (held by the host for the process, not in the transcript) is gone, so a resumed agent sat
// disconnected until the user typed in its terminal. So the module keeps a note per session (in `$.store`, which
// outlives the process) of which board agent it is; when a session with a note starts again, it restores the mute
// and starts a turn of its own (`$.prompt.submit`) telling the agent to listen again. A session that registered
// before the module kept notes is found by asking the board which agent has this session id (`board register`
// sends it). A new session has a new id, so a fresh start or a fork (`--fork-session`) finds no note: only the
// session that was the agent takes it back.
type AgentNote = {
  agent: string // the board key
  name?: string
  color?: string
  project?: string
  url: string // the board link the mute tool was given (`?t=<token>&agent=<key>`)
  channel: string // how the agent said it would reach the user
  muted: boolean
  left?: boolean // it ran `board leave`: it said goodbye, so it doesn't come back
  at: number // last written (ms), for pruning
}
const NOTE_PREFIX = 'agent:'
const NOTE_KEEP_MS = 60 * 24 * 3600000 // notes untouched for 60 days are dropped

async function readNote($: EngineInterface, sid?: string): Promise<AgentNote | undefined> {
  const v = await $.store.get(NOTE_PREFIX + (sid ?? (await $.session.id())))
  return v !== null && typeof v === 'object' && typeof (v as AgentNote).agent === 'string' ? (v as AgentNote) : undefined
}

async function writeNote($: EngineInterface, patch: Partial<AgentNote>, sid?: string) {
  sid ??= await $.session.id()
  const prev = await readNote($, sid)
  if (prev === undefined && (patch.agent === undefined || patch.url === undefined)) return
  const now = Date.now()
  await $.store.set(NOTE_PREFIX + sid, { channel: '', muted: false, ...prev, ...patch, at: now })
  for (const key of await $.store.keys()) {
    if (!key.startsWith(NOTE_PREFIX) || key === NOTE_PREFIX + sid) continue
    const at = ((await $.store.get(key)) as { at?: unknown } | undefined)?.at
    if (typeof at !== 'number' || now - at > NOTE_KEEP_MS) await $.store.delete(key)
  }
}
const noteSoon = ($: EngineInterface, patch: Partial<AgentNote>) => void writeNote($, patch).catch(() => {})

type BoardAgent = { key: string; name?: string; color?: string; project?: string }

async function boardJson($: EngineInterface, origin: string, token: string, path: string, body?: object) {
  const res = await $.http.fetch(`${origin}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-card-mode-token': token },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  if (!res.ok) return null
  return (JSON.parse(res.text || '{}') as { agent?: BoardAgent | null; recreated?: boolean }) ?? null
}

// A board that hangs must not hold the session's start: give up after a few seconds.
async function soon<T>($: EngineInterface, p: Promise<T>, ms = 2000): Promise<T | null> {
  let timer: Promise<null>
  try {
    timer = $.clock.sleep(ms).then(() => null, () => new Promise<null>(() => {}))
  } catch {
    timer = new Promise<null>(() => {})
  }
  return Promise.race([p.catch(() => null), timer])
}

// After the mute tool named the agent: its name, colour and project, so a board that forgot it can bring it back.
async function learnAgent($: EngineInterface, link: string) {
  const where = boardAgent(link)
  if (where === null) return
  const found = (await boardJson($, where.origin, where.token, `/api/agent/whois?agent=${encodeURIComponent(where.agent)}`))?.agent
  if (found && found.key === where.agent) {
    await writeNote($, { name: found.name, color: found.color, ...(found.project ? { project: found.project } : {}) })
  }
}

// The machine's board, read the way `board` reads it, for a session that has no note.
async function localBoard($: EngineInterface) {
  const home = await $.env.get('HOME')
  const data = (await $.env.get('BOARD_DATA')) || (home ? `${home}/.card-mode` : '')
  if (!data) return null
  const token = (await $.fs.read(`${data}/token`)).trim()
  const port = Number((await $.env.get('BOARD_PORT')) || 48231)
  return token ? { origin: `http://127.0.0.1:${port}`, token } : null
}

const defaultChannel = (link: string) =>
  `Card Mode at ${link}: reply on the card with board reply; start a card with board create`

const resumePrompt = (root: string, a: { name: string; key: string; muted: boolean; recreated: boolean; reached: boolean }) =>
  `You're resuming as Card Mode agent ${a.name} (${a.key}): this session was quit and resumed, and your ` +
  'background `board next` listener died with the old process, so the board cannot reach you. Get listening again now: ' +
  `run \`node "${root}/tools/board.mjs" next --agent ${a.key}\` with Bash, run_in_background: true, and re-arm it ` +
  `each time it exits, as before. Then check \`board cards\` for anything on your cards (agent "${a.key}") still ` +
  'pending (messages you have not answered, cards waiting on you, working lines that went stale) and carry on.' +
  (a.reached ? '' : ` The board did not answer just now: if \`board next\` cannot connect, start it with \`node "${root}/tools/board.mjs" serve\` first.`) +
  (a.recreated ? ' The board had forgotten you while you were away; it has taken you back under the same name and colour.' : '') +
  (a.muted ? ' Your plain-text replies are still muted: talk to the user only on the board.' : '')

// At `session.start`: was this session a board agent? If so, take the mute back and get the agent listening.
async function rejoin($: EngineInterface, interactive: boolean) {
  const sid = await $.session.id()
  let note = await readNote($, sid)
  if (note?.left) return
  let where = note ? boardAgent(note.url) : null
  if (note === undefined) {
    // No note: only a session with a transcript (a resumed one) is worth asking the board about.
    if ((await $.session.turns()) === 0) return
    const local = await soon($, localBoard($))
    if (!local) return
    const found = (await soon($, boardJson($, local.origin, local.token, `/api/agent/whois?session=${encodeURIComponent(sid)}`)))?.agent
    if (!found) return
    const url = `${local.origin}/?t=${local.token}&agent=${found.key}`
    note = { agent: found.key, name: found.name, color: found.color, ...(found.project ? { project: found.project } : {}), url, channel: defaultChannel(url), muted: true, at: Date.now() }
    where = { origin: local.origin, token: local.token, agent: found.key }
  }
  if (where === null) return
  const back = await soon($, boardJson($, where.origin, where.token, '/api/agent/resume', {
    session: sid, agent: note.agent, name: note.name, color: note.color, project: note.project,
  }))
  const agent = back?.agent
  if (agent && agent.key !== note.agent) {
    // It renamed itself since the note (the board knows it by session): the link follows the new key.
    const u = new URL(note.url)
    u.searchParams.set('agent', agent.key)
    note = { ...note, agent: agent.key, url: u.toString() }
  }
  if (agent) note = { ...note, name: agent.name ?? note.name, color: agent.color ?? note.color }
  await writeNote($, note, sid)
  if (note.muted) await mute($, note.url)
  if (!interactive) return // a `-p --resume` run ends with its own prompt; a listener would die with it
  void $.prompt
    .submit({
      text: resumePrompt($.plugin.root, {
        name: note.name ?? note.agent, key: note.agent, muted: note.muted, recreated: back?.recreated === true, reached: !!agent,
      }),
    })
    .catch(() => {})
}

// A turn an API error ended (a login that expired, the API down, a rate limit) leaves a board agent deaf: the
// `board next` that woke it has exited, the failed turn never re-armed it, so the board marks it disconnected and
// nothing wakes it again. So in an interactive session that is a board agent, this module starts a turn of its own
// telling the agent to listen again, after a wait that grows (a login stays expired until someone runs /login,
// and each try that fails is one more failed turn), until a turn ends any other way (answered, or interrupted:
// the user is at the terminal). Gives up after a day, or once the agent ran `board leave`.
const RECOVER_DELAYS_MS = [60_000, 120_000, 300_000, 600_000, 1_800_000] // then every 30 minutes
const RECOVER_GIVE_UP_MS = 24 * 3600_000
let recoverTimer: { cancel: () => void } | undefined
let recoverTries = 0 // tries started since the first failed turn
let recoverSince = 0 // when the first failed turn ended (0: not recovering)
let recoverGen = 0 // bumped by stopRecovery, so a recoverLater still reading the note calls itself off
let apiError = '' // the kind of the last API error (StopFailure's), for the prompt

const recoverPrompt = (root: string, a: { name: string; key: string; muted: boolean; error: string }) =>
  `Your last turn as Card Mode agent ${a.name} (${a.key}) ended on an API error${a.error ? ` (${a.error})` : ''}, so ` +
  'the board could not reach you meanwhile: the `board next` listener that woke you for that turn has exited and ' +
  'was never re-armed. If no `board next` of yours is running in the background, start it again now: run ' +
  `\`node "${root}/tools/board.mjs" next --agent ${a.key}\` with Bash, run_in_background: true, and re-arm it each ` +
  `time it exits, as before. Then check \`board cards\` for anything on your cards (agent "${a.key}") still pending ` +
  '(the event that woke you was never handled, messages you have not answered, cards waiting on you, working lines ' +
  'that went stale) and carry on.' +
  (a.muted ? ' Your plain-text replies are still muted: talk to the user only on the board.' : '')

function stopRecovery() {
  recoverTimer?.cancel()
  recoverTimer = undefined
  recoverTries = 0
  recoverSince = 0
  recoverGen++
}

async function recoverLater($: EngineInterface) {
  const gen = recoverGen
  if (!(await read($, interactive))) return
  const note = await readNote($)
  if (gen !== recoverGen) return
  if (note === undefined || note.left) return stopRecovery()
  const now = Date.now()
  if (recoverSince === 0) recoverSince = now
  if (now - recoverSince > RECOVER_GIVE_UP_MS) return stopRecovery()
  recoverTimer?.cancel()
  const ms = RECOVER_DELAYS_MS[Math.min(recoverTries, RECOVER_DELAYS_MS.length - 1)]!
  recoverTimer = $.clock.after(ms, () => {
    recoverTimer = undefined
    recoverTries++
    void (async () => {
      const fresh = (await readNote($)) ?? note
      if (fresh.left) return stopRecovery()
      const text = recoverPrompt($.plugin.root, { name: fresh.name ?? fresh.agent, key: fresh.agent, muted: await read($, muted), error: apiError })
      await $.prompt.submit({ text })
    })().catch(() => recoverLaterSoon($)) // no turn started, so no failed turn will ask again
  })
}
const recoverLaterSoon = ($: EngineInterface) => void recoverLater($).catch(() => {})

// `board leave` in a Bash call (the agent said goodbye): the session won't come back as that agent.
const LEAVES = /\bboard(\.mjs"?)?\s+leave\b/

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
    await update($, interactive, () => e.isInteractive === true)
    try {
      await rejoin($, e.isInteractive)
    } catch {}
    if (await read($, muted)) $.ui.status(statusText(await read($, boardUrl)))
    pollCompacts($)
    return next(e)
  })

  on('command.run', { command: 'mute-tui' }, async ($, e) => {
    await mute($)
    noteSoon($, { muted: true })
    return { text: 'Text replies muted.', context: [mutedNotice(e.args.trim())] }
  })

  on('command.run', { command: 'unmute-tui' }, async $ => {
    await update($, muted, () => false)
    await update($, pending, () => false)
    $.ui.status(undefined)
    noteSoon($, { muted: false })
    return {
      text: 'Text replies unmuted.',
      context: ['Your plain-text messages reach the user again.'],
    }
  })

  on('tool.call', { tool: `mcp__card-mode__${TOOL}` }, async ($, e) => {
    const url = typeof e.url === 'string' ? e.url.trim() : ''
    const how = typeof e.channel === 'string' ? e.channel.trim() : ''
    const agent = boardAgent(url)?.agent
    if (agent !== undefined) {
      // This session is that board agent: noted, so a resumed session can take it back (see rejoin).
      void (async () => {
        await writeNote($, { agent, url, muted: true, left: false, ...(how ? { channel: how } : { channel: defaultChannel(url) }) })
        await learnAgent($, url)
      })().catch(() => {})
    }
    if (await read($, muted)) {
      if (url) await mute($, url) // a new board link still reaches the status line
      reportSoon($)
      pollCompacts($)
      return { result: alreadyMuted }
    }
    await mute($, url)
    reportSoon($)
    pollCompacts($)
    return { result: mutedNotice(how) }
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
      reportTurnSoon($, false)
      if (e.reason === 'error') recoverLaterSoon($) // see recoverLater
      else stopRecovery()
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
      reportTurnSoon($, true)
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
    const callId = e.tool_use_id
    try {
      if (callId) {
        const { tool: _tool, tool_use_id: _id, agentId: _agent, ...input } = e as Record<string, unknown>
        inFlight.set(callId, { tool: e.tool, agentId: e.agentId, summary: askSummary(input) })
      }
      if (ASKS_ITSELF.test(e.tool) && !(e.tool === 'AskUserQuestion' && (await read($, muted)))) own = openAsk($, { tool: e.tool, summary: askSummary(e) })
    } catch {}
    let ran
    try {
      ran = await next(e)
    } finally {
      if (callId) inFlight.delete(callId)
      quietly(() => closeAsks($, (ask, id) => id === own || ask.tool === e.tool || e.tool.startsWith(`${ask.tool}__`)))
    }
    if (e.agentId === undefined && ran.deny === undefined && e.tool === 'Bash' && LEAVES.test(String((e as { command?: unknown }).command ?? ''))) noteSoon($, { left: true })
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
      if (r.decision !== undefined || r.block !== undefined) return
      const summary = askSummary(e.tool_input)
      openAsk($, { tool: e.tool_name, summary }, callFor(e.tool_name, e.agent_id, summary))
    })
    return r
  })

  // A yes on the dialog (see openAsk): the run-in-background pill is drawn only under a running call. Drawn
  // as the engine draws it; this only looks.
  on('ui.render', { component: 'ToolProgress' }, ($, e, next) => {
    quietly(() => callRunning($, e.props.tool_use_id))
    return next(e)
  })

  // What kind of API error ended the turn, for the prompt that gets the agent listening again (see recoverLater).
  on('classic.StopFailure', async ($, e, next) => {
    if (e.agent_id === undefined) apiError = String(e.error ?? '')
    return next(e)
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
