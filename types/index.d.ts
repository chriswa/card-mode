declare module 'claude-code' {
  interface PluginState {
    'card-mode': {
      // Plain-text replies are being discarded in this session.
      muted: boolean
      // A reply was discarded and Claude has not been told yet.
      pending: boolean
      // The board link this session's cards are at, shown in the status line while muted. Its `t` and
      // `agent` also say where to report the session's context usage after each turn.
      url: string
    }
  }
}
