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
  expect(sent.length).toBe(1)
  expect(sent[0]?.url).toBe('http://127.0.0.1:48231/api/agent/context')
  expect(sent[0]?.init.method).toBe('POST')
  expect(sent[0]?.init.headers['x-card-mode-token']).toBe('tok')
  expect(JSON.parse(sent[0]?.init.body)).toEqual({ agent: 'juniper', tokens: 125432 })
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
const compacting = (on: any, board: { queued: string[]; sent: any[] }, compact: () => any) => {
  engine(on, [])
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 125432, window: 200000, percent: 63 }, rateLimits: [] } }))
  on('turn.complete', (_: unknown, e: any) => ({ text: e.answer }))
  const clock = mock.clock(on)
  const calls = { compacts: 0 }
  on('http.fetch', (_: unknown, e: any) => {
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
