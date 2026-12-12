import { expect, test } from 'claude-code/testing'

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
