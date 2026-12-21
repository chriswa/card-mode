import { expect, mock, test } from 'claude-code/testing'

// Everything beneath the plugin is stubbed: these hooks stand for the engine.
const engine = (on: any, statuses: (string | undefined)[]) => {
  on('command.register', (_: unknown, e: any) => ({ value: { command: e.name } }))
  on('tool.register', (_: unknown, e: any) => ({ value: { tool: e.name } }))
  on('ui.status', (_: unknown, e: any) => { statuses.push(e.text); return { value: undefined } })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: 'ran' }))
}

test('muting puts the board link and how to unmute in the status line', async ($, on) => {
  const statuses: (string | undefined)[] = []
  engine(on, statuses)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const r = await $.tool.call({
    tool: 'mcp__card-mode__mute_text_output',
    channel: 'Card Mode',
    url: 'http://127.0.0.1:48231/?agent=juniper',
  } as any)
  expect(String((r as any).result)).toContain('discarded')
  expect(statuses.at(-1)).toBe('Claude replies on its cards: http://127.0.0.1:48231/?agent=juniper · /unmute-tui to see them here')
})

test('without a link the status line still says how to unmute', async ($, on) => {
  const statuses: (string | undefined)[] = []
  engine(on, statuses)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__card-mode__mute_text_output', channel: 'Card Mode' } as any)
  expect(statuses.at(-1)).toBe("Claude's text replies are hidden · /unmute-tui to see them here")
})

test('a no-op shell command is refused while muted', async ($, on) => {
  const statuses: (string | undefined)[] = []
  engine(on, statuses)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__card-mode__mute_text_output', url: 'http://x' } as any)
  const r = await $.tool.call({ tool: 'Bash', command: 'true' } as any)
  expect((r as any).deny).toBeTruthy()
})

test('AskUserQuestion is refused while muted (ask on a card), and allowed when not', async ($, on) => {
  engine(on, [])
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const before = await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as any)
  expect((before as any).deny).toBeUndefined()
  await $.tool.call({ tool: 'mcp__card-mode__mute_text_output', url: 'http://x' } as any)
  const r = await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as any)
  expect(String((r as any).deny)).toContain('--needs-you')
})

// The context report: usage and the network stubbed, every request the hook makes recorded.
const reporting = (on: any, sent: any[]) => {
  engine(on, [])
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 125432, window: 200000, percent: 63 }, rateLimits: [] } }))
  on('http.fetch', (_: unknown, e: any) => { sent.push(e); return { value: { status: 200, ok: true, headers: {}, text: '{}' } } })
  on('turn.complete', (_: unknown, e: any) => ({ text: e.answer }))
}
const turn = { answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'completed' } as any
const settle = () => new Promise(r => setTimeout(r, 50))

test('after a turn the board hears the context usage, as the agent the mute link names', async ($, on) => {
  const sent: any[] = []
  reporting(on, sent)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__card-mode__mute_text_output', url: 'http://127.0.0.1:48231/?t=tok&agent=juniper' } as any)
  await settle()
  expect(sent.length).toBe(1) // muting reports at once
  sent.length = 0
  await $.turn.complete(turn)
  await settle()
  const reports = sent.filter(e => String(e.url).endsWith('/api/agent/context'))
  expect(reports.length).toBe(1)
  expect(reports[0]?.url).toBe('http://127.0.0.1:48231/api/agent/context')
  expect(reports[0]?.init.method).toBe('POST')
  expect(reports[0]?.init.headers['x-card-mode-token']).toBe('tok')
  expect(JSON.parse(reports[0]?.init.body)).toEqual({ agent: 'juniper', tokens: 125432 })
})

test('the board hears when a main turn starts and ends (auto-sleep goes by it)', async ($, on) => {
  const sent: any[] = []
  reporting(on, sent)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__card-mode__mute_text_output', url: 'http://127.0.0.1:48231/?t=tok&agent=juniper' } as any)
  await settle()
  sent.length = 0
  await $.turn.start({} as any).catch(() => {})
  await settle()
  await $.turn.complete(turn)
  await settle()
  const turns = sent.filter(e => String(e.url).endsWith('/api/agent/turn')).map(e => JSON.parse(e.init.body))
  expect(turns).toEqual([{ agent: 'juniper', active: true }, { agent: 'juniper', active: false }])
})

test("the report carries the session's directory, for the board's forks and projects", async ($, on) => {
  const sent: any[] = []
  reporting(on, sent)
  on('session.cwd', () => ({ value: '/Users/me/proj' }))
  await $.session.start({ cwd: '/Users/me/proj', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__card-mode__mute_text_output', url: 'http://127.0.0.1:48231/?t=tok&agent=juniper' } as any)
  await settle()
  sent.length = 0
  await $.turn.complete(turn)
  await settle()
  expect(JSON.parse(sent.find(e => String(e.url).endsWith('/api/agent/context'))?.init.body)).toEqual({ agent: 'juniper', tokens: 125432, cwd: '/Users/me/proj' })
})

test('with no context figure yet, the directory is still reported', async ($, on) => {
  const sent: any[] = []
  engine(on, [])
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200000 }, rateLimits: [] } }))
  on('session.cwd', () => ({ value: '/Users/me/proj' }))
  on('http.fetch', (_: unknown, e: any) => { sent.push(e); return { value: { status: 200, ok: true, headers: {}, text: '{}' } } })
  on('turn.complete', (_: unknown, e: any) => ({ text: e.answer }))
  await $.session.start({ cwd: '/Users/me/proj', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__card-mode__mute_text_output', url: 'http://127.0.0.1:48231/?t=tok&agent=juniper' } as any)
  await settle()
  const reports = sent.filter(e => String(e.url).endsWith('/api/agent/context'))
  expect(reports.length).toBe(1)
  expect(JSON.parse(reports[0]?.init.body)).toEqual({ agent: 'juniper', cwd: '/Users/me/proj' })
})

test("a subagent's turn reports nothing, nor does a link without the token", async ($, on) => {
  const sent: any[] = []
  reporting(on, sent)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__card-mode__mute_text_output', url: 'http://127.0.0.1:48231/?t=tok&agent=juniper' } as any)
  await settle()
  sent.length = 0
  await $.turn.complete({ ...turn, agentId: 'a1' })
  await settle()
  expect(sent.length).toBe(0)
  await $.tool.call({ tool: 'mcp__card-mode__mute_text_output', url: 'http://127.0.0.1:48231/?agent=juniper' } as any)
  await $.turn.complete(turn)
  await settle()
  expect(sent.length).toBe(0)
})

// Compacting from the board: a mocked clock drives the poll; the board's answers and the compaction are stubbed.
const compacting = (on: any, board: { queued: string[]; sent: any[]; context?: (b: any) => object }, compact: () => any) => {
  engine(on, [])
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 125432, window: 200000, percent: 63 }, rateLimits: [] } }))
  on('turn.complete', (_: unknown, e: any) => ({ text: e.answer }))
  const clock = mock.clock(on)
  const calls = { compacts: 0 }
  on('http.fetch', (_: unknown, e: any) => {
    if (String(e.url).endsWith('/api/agent/context') && board.context) return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(board.context(JSON.parse(e.init.body))) } }
    if (!String(e.url).includes('/api/agent/compact')) return { value: { status: 200, ok: true, headers: {}, text: '{}' } }
    if (e.init?.method === 'GET') {
      const id = board.queued[0]
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ request: id ? { id } : null }) } }
    }
    const b = JSON.parse(e.init.body)
    board.sent.push(b)
    if (b.done || b.error) board.queued.shift()
    return { value: { status: 200, ok: true, headers: {}, text: '{}' } }
  })
  on('session.compact', () => { calls.compacts++; return compact() })
  on('turn.start', () => ({ turnId: 't1' }))
  return { clock, calls }
}
const linked = async ($: any) => {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__card-mode__mute_text_output', url: 'http://127.0.0.1:48231/?t=tok&agent=juniper' } as any)
}

test('a compact the user asked for on the board is run while idle, and the board hears the new size', async ($, on) => {
  const board = { queued: ['x1'], sent: [] as any[] }
  const { clock, calls } = compacting(on, board, () => ({ messages: [{ role: 'user', text: 'the summary', toolUses: [], toolResults: [] }], tokensBefore: 150000, tokensAfter: 30000 }))
  await linked($)
  await clock.advance(3000)
  await settle()
  expect(calls.compacts).toBe(1)
  expect(board.sent).toEqual([
    { agent: 'juniper', id: 'x1', phase: 'started' },
    { agent: 'juniper', id: 'x1', done: true, tokens: 30000 },
  ])
  await clock.advance(6000)
  await settle()
  expect(calls.compacts).toBe(1) // taken once
})

test('no compact mid-turn: it waits for the turn to end', async ($, on) => {
  const board = { queued: ['x2'], sent: [] as any[] }
  const { clock, calls } = compacting(on, board, () => ({ messages: [{ role: 'user', text: 'the summary', toolUses: [], toolResults: [] }], tokensAfter: 1000 }))
  await linked($)
  await $.turn.start({ text: 'hi', turnId: 't1' } as any)
  await clock.advance(9000)
  await settle()
  expect(calls.compacts).toBe(0)
  await $.turn.complete(turn)
  await clock.advance(500)
  await settle()
  expect(calls.compacts).toBe(1)
  expect(board.sent.at(-1)).toEqual({ agent: 'juniper', id: 'x2', done: true, tokens: 1000 })
})

// Auto-compact early: the board decides on the context report after a turn, and says a compact is queued.
test('a compact the context report says is queued (auto-compact early) is taken at once, not at the next poll', async ($, on) => {
  const board = { queued: [] as string[], sent: [] as any[], context: (b: any) => {
    if (b.tokens > 100000 && board.queued.length === 0) board.queued.push('a1')
    return { autoCompactEarly: 100000, compactQueued: board.queued.length > 0 }
  } }
  const { calls } = compacting(on, board, () => ({ messages: [{ role: 'user', text: 'the summary', toolUses: [], toolResults: [] }], tokensAfter: 20000 }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'hi', turnId: 't1' } as any)
  await $.tool.call({ tool: 'mcp__card-mode__mute_text_output', url: 'http://127.0.0.1:48231/?t=tok&agent=juniper' } as any)
  await settle()
  expect(calls.compacts).toBe(0) // queued by the mute's report, but mid-turn: held off
  await $.turn.complete(turn)
  await settle() // no clock advance: neither the poll nor the after-turn look has run
  expect(calls.compacts).toBe(1)
  expect(board.sent.at(-1)).toEqual({ agent: 'juniper', id: 'a1', done: true, tokens: 20000 })
})

test('a compaction a hook skips is reported as a failure', async ($, on) => {
  const board = { queued: ['x3'], sent: [] as any[] }
  const { clock } = compacting(on, board, () => ({ skip: 'not now' }))
  await linked($)
  await clock.advance(3000)
  await settle()
  expect(board.sent.at(-1)).toEqual({ agent: 'juniper', id: 'x3', error: 'skipped: not now' })
})

test('a compaction that keeps failing is tried three times, then reported', async ($, on) => {
  const board = { queued: ['x4'], sent: [] as any[] }
  const { clock, calls } = compacting(on, board, () => { throw new Error('boom') })
  await linked($)
  for (let i = 0; i < 4; i++) { await clock.advance(3000); await settle() }
  expect(calls.compacts).toBe(3)
  expect(board.sent[0]).toEqual({ agent: 'juniper', id: 'x4', phase: 'started' })
  expect(board.sent.length).toBe(2)
  expect(board.sent[1]?.id).toBe('x4')
  expect(typeof board.sent[1]?.error).toBe('string')
})

test('without a board link the poll asks the board nothing', async ($, on) => {
  const sent: any[] = []
  reporting(on, sent)
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(9000)
  await settle()
  expect(sent.length).toBe(0)
})

// Prompts waiting in the terminal: the board hears when one is up and when it's gone; the prompt itself is untouched.
const asking = (on: any, sent: any[], opts: { failBoard?: boolean; answer?: any } = {}) => {
  engine(on, [])
  // Beneath the plugin, the classic events: no settings hook answers (unless the test says one does).
  on('classic.PermissionRequest', () => (opts.answer ? { decision: opts.answer } : {}))
  for (const ev of ['PermissionDenied', 'Elicitation', 'ElicitationResult']) on(`classic.${ev}`, () => ({}))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 1, window: 200000, percent: 0 }, rateLimits: [] } }))
  on('turn.complete', (_: unknown, e: any) => ({ text: e.answer }))
  on('http.fetch', (_: unknown, e: any) => {
    if (String(e.url).endsWith('/api/agent/permission')) sent.push(JSON.parse(e.init.body))
    if (opts.failBoard) throw new Error('board down')
    return { value: { status: 200, ok: true, headers: {}, text: '{}' } }
  })
}

test('a permission dialog about to show tells the board, and the tool returning clears it', async ($, on) => {
  const sent: any[] = []
  asking(on, sent)
  await linked($)
  const r = await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'rm -rf build' } } as any)
  expect((r as any).decision).toBeUndefined() // the dialog is left to the user
  await settle()
  expect(sent).toEqual([{ agent: 'juniper', asking: true, tool: 'Bash', summary: 'rm -rf build' }])
  await $.tool.call({ tool: 'Bash', command: 'rm -rf build' } as any) // answered: the call returns
  await settle()
  expect(sent.at(-1)).toEqual({ agent: 'juniper', asking: false })
  expect(sent.length).toBe(2)
})

// A yes on the dialog: the call then runs, and the run-in-background pill drawn under it is the first sign.
const PILL = { type: 'Text', props: {}, children: ['(ctrl+b to run in background)'] }
const pill = (id: string) => ({ surface: 'terminal', component: 'ToolProgress', requestId: id, props: { tool_use_id: id, kind: 'background_hint', hint: '(ctrl+b to run in background)' } }) as any

test('approving the dialog clears the ask once the running call draws its progress pill, before it returns', async ($, on) => {
  const sent: any[] = []
  const seen: any[] = []
  let drawn: any
  // Beneath the plugin, the engine's own run of a long Bash call: the check raises PermissionRequest (the
  // dialog), then the call runs and the pill is drawn under it; `seen` is what the board heard at each step.
  on('tool.call', { tool: 'Bash' }, async (_: unknown, e: any) => {
    await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: e.command } } as any)
    await settle()
    seen.push(sent.at(-1))
    drawn = await $.ui.render(pill(e.tool_use_id))
    await settle()
    seen.push(sent.at(-1))
    return { result: 'built' }
  })
  on('ui.render', () => PILL)
  asking(on, sent)
  await linked($)
  const r = await $.tool.call({ tool: 'Bash', command: 'make all' } as any)
  expect((r as any).result).toBe('built')
  expect(drawn?.children).toEqual(PILL.children) // drawn as the engine draws it
  expect(seen).toEqual([
    { agent: 'juniper', asking: true, tool: 'Bash', summary: 'make all' }, // dialog up
    { agent: 'juniper', asking: false }, // answered yes: the call is running
  ])
  await settle()
  expect(sent.length).toBe(2) // the call's return had nothing left to close
})

test("another call's pill leaves an ask about a different call open", async ($, on) => {
  const sent: any[] = []
  const ids: Record<string, string> = {}
  let release!: () => void
  const held = new Promise<void>(r => { release = r })
  on('tool.call', { tool: 'Bash' }, async (_: unknown, e: any) => {
    ids[e.command] = e.tool_use_id
    if (e.command !== 'sleep 60') await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: e.command } } as any)
    await held // both stay in flight: one running (approved earlier), one at its dialog
    return { result: 'ran' }
  })
  on('ui.render', () => PILL)
  asking(on, sent)
  await linked($)
  const long = $.tool.call({ tool: 'Bash', command: 'sleep 60' } as any)
  await settle()
  const asked = $.tool.call({ tool: 'Bash', command: 'rm -rf build' } as any)
  await settle()
  const up = { agent: 'juniper', asking: true, tool: 'Bash', summary: 'rm -rf build' }
  expect(sent.at(-1)).toEqual(up)
  expect(ids['sleep 60']).not.toBe(ids['rm -rf build'])
  await $.ui.render(pill(ids['sleep 60']!)) // the running call's pill: not the one being asked about
  await settle()
  expect(sent.at(-1)).toEqual(up)
  await $.ui.render(pill(ids['rm -rf build']!)) // now the asked-about call runs
  await settle()
  expect(sent.at(-1)).toEqual({ agent: 'juniper', asking: false })
  release()
  await Promise.all([long, asked])
})


test('a permission request a hook answers shows no dialog, so the board hears nothing', async ($, on) => {
  const sent: any[] = []
  asking(on, sent, { answer: { behavior: 'allow' } })
  await linked($)
  const r = await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls' } } as any)
  expect((r as any).decision).toEqual({ behavior: 'allow' }) // passed up unchanged
  await settle()
  expect(sent.length).toBe(0)
})

test('PermissionDenied and the end of the main turn close an open ask', async ($, on) => {
  const sent: any[] = []
  asking(on, sent)
  await linked($)
  await $.classic.PermissionRequest({ tool_name: 'Write', tool_input: { file_path: '/etc/hosts' } } as any)
  await $.classic.PermissionDenied({ tool_name: 'Write', tool_input: {}, tool_use_id: 'u1', reason: 'no' } as any)
  await settle()
  expect(sent).toEqual([{ agent: 'juniper', asking: true, tool: 'Write', summary: '/etc/hosts' }, { agent: 'juniper', asking: false }])
  await $.classic.PermissionRequest({ tool_name: 'Edit', tool_input: { file_path: 'a.ts' } } as any)
  await $.turn.complete(turn)
  await settle()
  expect(sent.at(-1)).toEqual({ agent: 'juniper', asking: false })
})

test('a tool that asks for approval itself (request_access) is an ask for as long as its call runs', async ($, on) => {
  const sent: any[] = []
  let during: any
  on('tool.call', { tool: 'mcp__computer-use__request_access' }, async () => { await settle(); during = sent.at(-1); return { result: 'granted' } })
  asking(on, sent)
  await linked($)
  const r = await $.tool.call({ tool: 'mcp__computer-use__request_access', apps: ['System Settings'] } as any)
  expect((r as any).result).toBe('granted')
  expect(during).toEqual({ agent: 'juniper', asking: true, tool: 'mcp__computer-use__request_access', summary: 'System Settings' })
  await settle()
  expect(sent.at(-1)).toEqual({ agent: 'juniper', asking: false })
})

test('an open ask is repeated to the board every 30s, so it does not lapse', async ($, on) => {
  const sent: any[] = []
  asking(on, sent)
  const clock = mock.clock(on)
  await linked($)
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'make' } } as any)
  await settle()
  expect(sent.length).toBe(1)
  await clock.advance(33000)
  await settle()
  expect(sent.length).toBe(2)
  expect(sent[1]).toEqual(sent[0])
})

test('a board that is down changes nothing about the prompt or the tool', async ($, on) => {
  const sent: any[] = []
  asking(on, sent, { failBoard: true })
  await linked($)
  const r = await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls' } } as any)
  expect((r as any).decision).toBeUndefined()
  const ran = await $.tool.call({ tool: 'Bash', command: 'ls' } as any)
  expect((ran as any).result).toBe('ran')
})

// Coming back after a quit (`claude --resume`): the store, the session's id and transcript, the board, and the
// prompt a plugin submits are all stubbed; the board records every request and answers as the server would.
const NOTE = {
  agent: 'juniper', name: 'Juniper', color: 'teal', url: 'http://127.0.0.1:48231/?t=tok&agent=juniper',
  channel: 'Card Mode at the link', muted: true, at: Date.now(),
}
const resuming = (on: any, opts: { store?: Record<string, unknown>; turns?: number; known?: any; forgotten?: boolean; session?: string } = {}) => {
  const statuses: (string | undefined)[] = []
  engine(on, statuses)
  const clock = mock.clock(on, { now: Date.now() }) // holds the board's time limit, so the stubbed board always answers first
  // the plugin's store, in memory, where the test can read it
  const store = new Map<string, unknown>(Object.entries(opts.store ?? {}))
  on('store.get', (_: unknown, e: any) => ({ value: store.get(e.key) }))
  on('store.set', (_: unknown, e: any) => { store.set(e.key, JSON.parse(JSON.stringify(e.value))); return { value: undefined } })
  on('store.delete', (_: unknown, e: any) => { store.delete(e.key); return { value: undefined } })
  on('store.keys', () => ({ value: [...store.keys()] }))
  mock.env(on, { HOME: '/home/u' })
  const sent: any[] = [], prompts: any[] = [], reads: string[] = []
  on('session.id', () => ({ value: opts.session ?? 's1' }))
  on('session.turns', () => ({ value: opts.turns ?? 12 }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 1, window: 200000, percent: 0 }, rateLimits: [] } }))
  on('fs.read', (_: unknown, e: any) => { reads.push(e.path); return { value: 'tok\n' } })
  on('prompt.submit', (_: unknown, e: any) => { prompts.push(e); return { text: e.text } })
  on('http.fetch', (_: unknown, e: any) => {
    sent.push(e)
    const u = new URL(e.url)
    const known = opts.known ?? { key: 'juniper', name: 'Juniper', color: 'teal', status: 'disconnected' }
    let out: any = {}
    if (u.pathname === '/api/agent/whois') out = { agent: u.searchParams.get('session') === 's1' || u.searchParams.get('agent') === known.key ? known : null }
    if (u.pathname === '/api/agent/resume') {
      const b = JSON.parse(e.init.body)
      out = { agent: opts.forgotten ? { key: b.agent, name: b.name, color: b.color } : known, recreated: !!opts.forgotten }
    }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(out) } }
  })
  return { statuses, sent, prompts, reads, store, clock }
}
const start = { cwd: '/', surface: 'terminal', isInteractive: true } as any
const paths = (sent: any[]) => sent.map(r => new URL(r.url).pathname)

test('muting notes, per session, which board agent this session is (with its name and colour)', async ($, on) => {
  const { sent, store } = resuming(on, { turns: 0 })
  await $.session.start(start)
  await $.tool.call({ tool: 'mcp__card-mode__mute_text_output', channel: 'Card Mode at the link', url: NOTE.url } as any)
  await settle()
  expect(paths(sent)).toContain('/api/agent/whois')
  const note: any = store.get('agent:s1')
  expect(note).toMatchObject({ agent: 'juniper', name: 'Juniper', color: 'teal', url: NOTE.url, channel: 'Card Mode at the link', muted: true, left: false })
  await $.command.run({ command: 'unmute-tui', args: '' } as any)
  await settle()
  expect((store.get('agent:s1') as any).muted).toBe(false)
})

test('a resumed agent session takes its mute back and starts a turn telling the agent to listen again', async ($, on) => {
  const { statuses, sent, prompts } = resuming(on, { store: { 'agent:s1': NOTE } })
  await $.session.start(start)
  await settle()
  expect(statuses.at(-1)).toBe(`Claude replies on its cards: ${NOTE.url} · /unmute-tui to see them here`)
  const resume = sent.find(r => r.url === 'http://127.0.0.1:48231/api/agent/resume')
  expect(resume?.init.headers['x-card-mode-token']).toBe('tok')
  expect(JSON.parse(resume?.init.body)).toMatchObject({ session: 's1', agent: 'juniper', name: 'Juniper', color: 'teal' })
  expect(prompts.length).toBe(1)
  const text = String(prompts[0].text)
  expect(text).toContain("You're resuming as Card Mode agent Juniper (juniper)")
  expect(text).toContain('/tools/board.mjs" next --agent juniper')
  expect(text).toContain('run_in_background: true')
  expect(text).toContain('board cards')
  expect(text).toContain('still muted')
  // the mute is real again: a no-op command is refused, as only a muted session does
  const r = await $.tool.call({ tool: 'Bash', command: 'true' } as any)
  expect((r as any).deny).toBeTruthy()
})

test('a resumed session that the user had unmuted reconnects but stays unmuted', async ($, on) => {
  const { statuses, prompts } = resuming(on, { store: { 'agent:s1': { ...NOTE, muted: false } } })
  await $.session.start(start)
  await settle()
  expect(statuses.length).toBe(0)
  expect(prompts.length).toBe(1)
  expect(String(prompts[0].text)).not.toContain('muted')
})

test('a fresh session (no note, no transcript) asks the board nothing and starts no turn', async ($, on) => {
  const { sent, prompts, reads } = resuming(on, { turns: 0 })
  await $.session.start(start)
  await settle()
  expect(sent.length).toBe(0)
  expect(reads.length).toBe(0)
  expect(prompts.length).toBe(0)
})

test('a resumed session with no note (registered before notes) is found on the board by its session id', async ($, on) => {
  const { sent, prompts, reads, statuses, store } = resuming(on, {})
  await $.session.start(start)
  await settle()
  expect(reads).toEqual(['/home/u/.card-mode/token'])
  expect(sent[0]?.url).toBe('http://127.0.0.1:48231/api/agent/whois?session=s1')
  expect(paths(sent)).toContain('/api/agent/resume')
  expect(statuses.at(-1)).toContain('http://127.0.0.1:48231/?t=tok&agent=juniper')
  expect(String(prompts[0]?.text)).toContain('Card Mode agent Juniper (juniper)')
  expect((store.get('agent:s1') as any).agent).toBe('juniper')
})

test('a resumed session the board does not know as an agent is left alone', async ($, on) => {
  const { prompts, statuses } = resuming(on, { session: 's2', known: { key: 'other', name: 'Other', color: 'blue' } })
  await $.session.start(start)
  await settle()
  expect(prompts.length).toBe(0)
  expect(statuses.length).toBe(0)
})

test('an agent that ran board leave does not come back on resume', async ($, on) => {
  const { prompts, store } = resuming(on, { turns: 0 })
  await $.session.start(start)
  await $.tool.call({ tool: 'mcp__card-mode__mute_text_output', channel: 'c', url: NOTE.url } as any)
  await settle()
  await $.tool.call({ tool: 'Bash', command: 'board() { node "/x/tools/board.mjs" "$@"; }; board leave --agent juniper' } as any)
  await settle()
  expect((store.get('agent:s1') as any).left).toBe(true)
  await $.session.start(start)
  await settle()
  expect(prompts.length).toBe(0)
})

test('an agent renamed since the note: the link follows the key the board knows the session by', async ($, on) => {
  const { prompts, store } = resuming(on, { store: { 'agent:s1': NOTE }, known: { key: 'basil', name: 'Basil', color: 'teal' } })
  await $.session.start(start)
  await settle()
  expect((store.get('agent:s1') as any).url).toBe('http://127.0.0.1:48231/?t=tok&agent=basil')
  expect(String(prompts[0]?.text)).toContain('Card Mode agent Basil (basil)')
})

test('a forgotten agent is brought back under its noted name and colour, and told so', async ($, on) => {
  const { prompts } = resuming(on, { store: { 'agent:s1': NOTE }, forgotten: true })
  await $.session.start(start)
  await settle()
  expect(String(prompts[0]?.text)).toContain('taken you back under the same name and colour')
})

test('a headless resume (-p) takes the mute back but starts no turn', async ($, on) => {
  const { prompts, statuses } = resuming(on, { store: { 'agent:s1': NOTE } })
  await $.session.start({ ...start, surface: null, isInteractive: false })
  await settle()
  expect(statuses.at(-1)).toContain('Claude replies on its cards')
  expect(prompts.length).toBe(0)
})

// A turn an API error ended (an expired login): the `board next` that woke the agent has exited, so the module
// starts a turn of its own to get it listening again, retrying with growing waits until a turn ends normally.
const failed = { ...turn, reason: 'error' }
const failing = (on: any, opts: Parameters<typeof resuming>[1] = { store: { 'agent:s1': NOTE } }) => {
  const r = resuming(on, opts)
  on('turn.complete', (_: unknown, e: any) => ({ text: e.answer }))
  on('classic.StopFailure', () => ({}))
  return r
}
const later = async (clock: any, ms: number) => { await clock.advance(ms); await settle() }

test('after a turn an API error ended, the agent is told to listen again, with waits that grow until a turn succeeds', async ($, on) => {
  const { prompts, clock } = failing(on)
  await $.session.start(start)
  await settle()
  prompts.length = 0 // the resume prompt
  await $.classic.StopFailure({ hook_event_name: 'StopFailure', error: 'authentication_failed', session_id: 's1', transcript_path: '', cwd: '/' } as any)
  await $.turn.complete(failed)
  await later(clock, 59_000)
  expect(prompts.length).toBe(0)
  await later(clock, 1_000)
  expect(prompts.length).toBe(1)
  const text = String(prompts[0].text)
  expect(text).toContain('Card Mode agent Juniper (juniper) ended on an API error (authentication_failed)')
  expect(text).toContain('/tools/board.mjs" next --agent juniper')
  expect(text).toContain('run_in_background: true')
  expect(text).toContain('still muted')
  await $.turn.complete(failed) // the try failed too: the next wait is longer
  await later(clock, 60_000)
  expect(prompts.length).toBe(1)
  await later(clock, 60_000)
  expect(prompts.length).toBe(2)
  await $.turn.complete(turn) // that one worked
  await later(clock, 3_600_000)
  expect(prompts.length).toBe(2)
})

test('a turn the user interrupts while a retry waits calls it off', async ($, on) => {
  const { prompts, clock } = failing(on)
  await $.session.start(start)
  await settle()
  prompts.length = 0
  await $.turn.complete(failed)
  await $.turn.complete({ ...turn, reason: 'aborted', isAborted: true })
  await later(clock, 3_600_000)
  expect(prompts.length).toBe(0)
})

test('no retry for a session that is not a board agent, one that ran board leave, or a headless one', async ($, on) => {
  const { prompts, clock, store } = failing(on, { turns: 0 })
  await $.session.start(start)
  await settle()
  await $.turn.complete(failed)
  await later(clock, 3_600_000)
  expect(prompts.length).toBe(0) // no note: not a board agent
  store.set('agent:s1', { ...NOTE, left: true })
  await $.turn.complete(failed)
  await later(clock, 3_600_000)
  expect(prompts.length).toBe(0)
  store.set('agent:s1', NOTE)
  await $.session.start({ ...start, surface: null, isInteractive: false })
  await settle()
  await $.turn.complete(failed)
  await later(clock, 3_600_000)
  expect(prompts.length).toBe(0)
})
