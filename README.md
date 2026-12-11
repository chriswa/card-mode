# Card Mode

Talk to Claude Code through a board of **topic cards** in your browser instead
of the terminal. Each topic gets its own card with its own thread, so several
things can be in flight at once without one long, tangled chat:

- Reply on any card, whenever you like; "Send & dismiss" when you're done with it.
- Claude keeps the cards curated: it names them, folds long threads into the
  card ("Update", "Summarize"), marks finished ones ready to dismiss, sets
  priorities, and can draw structured questions with [A2UI](https://a2ui.org).
- The card under your mouse, or the one you're typing in, never moves or
  changes under you; everything else updates and re-sorts around it.
- Several Claude sessions can share one board, each with its own name, colour
  and icon. `?agent=<name>` in the URL shows just one of them.

While Card Mode is on, the session's plain-text replies are muted in the
terminal, so Claude talks to you only on the board. The status line shows the
board's link and how to unmute (`/unmute-tui`).

## Install

You need [Claude Code](https://claude.com/claude-code) and Node.js 18 or newer.
At the prompt of a Claude Code session:

```
/plugin install card-mode --marketplace chriswa/card-mode
```

Answer `y` to add the marketplace, then pick a scope (user scope makes it
available everywhere). The repository is private: you need to have accepted an
invitation to it and have GitHub access set up on your machine (for example
`gh auth login`).

## Use

In any Claude Code session, type:

```
/card-mode
```

Claude starts the board if it isn't running, registers itself, gives you a link
like `http://127.0.0.1:48231/?agent=juniper`, and mutes its terminal output.
Open the link and talk to it there. Start new topics from the box at the top
of the board (pick which agent it's for).

- `/unmute-tui` brings Claude's replies back to the terminal.
- The board's cards are kept in `~/.card-mode`.
- The board server runs on its own in the background (port 48231); any session
  can restart it with `node <plugin>/tools/board.mjs restart`.

## What's in here

| Path | What it is |
| --- | --- |
| `skills/card-mode/SKILL.md` | The `/card-mode` skill: how an agent works the board |
| `hooks/register.ts` | Mutes the terminal while Card Mode is on, with the board link in the status line |
| `server.mjs` | The board server (Node, no dependencies) |
| `tools/board.mjs` | The agent's command-line tool (`board --help`) |
| `public/` | The page; `public/app.js` is built from `src/client.ts` |
| `samples/` | Example A2UI questions and card bodies |

## Developing

```bash
npm install
npm run dev               # rebuilds the page on change and restarts the server
node tools/smoke.mjs      # end-to-end checks on a private board (its own port and data)
claude plugin validate .  # checks the plugin and its hooks module
```

Commit the rebuilt `public/app.js` along with any change to `src/client.ts`:
people who install the plugin run it as-is, without a build step.
