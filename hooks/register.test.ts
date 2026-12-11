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
