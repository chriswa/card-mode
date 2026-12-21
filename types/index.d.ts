declare module 'claude-code' {
  interface PluginState {
    'card-mode': {
      // Plain-text replies are being discarded in this session.
      muted: boolean
      // A reply was discarded and Claude has not been told yet.
      pending: boolean
      // The board link this session's cards are at, shown in the status line while muted. Its `t` and
      // `agent` also say where to report the session's context usage after each turn, and where to poll for
      // compacts the user asks for on the board, and where to say a prompt is waiting in this terminal.
      url: string
      // The session is interactive (a person's terminal, not `-p`), as `session.start` said: only then may
      // this module start turns of its own (getting a board agent listening again after a failed turn).
      interactive: boolean
    }
  }
}
