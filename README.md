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
  and icon. `?agent=<name>` in the URL shows just one of them. There is one
  board per computer: sessions from every project show up on it, told apart by
  agent name.

While Card Mode is on, the session's plain-text replies are muted in the
terminal, so Claude talks to you only on the board. The status line shows the
board's link and how to unmute (`/unmute-tui`).

## Install

You need:
- [Claude Code](https://claude.com/claude-code) **2.1.287 or newer** (the
  terminal mute is a plugin hooks module, an early-access feature; the
  `--marketplace` install form below needs 2.1.275+). `claude --version` says
  which you have; `claude update` updates it.
- Node.js 18 or newer.
- macOS or Linux. Windows isn't supported yet.

At the prompt of a Claude Code session:

```
/plugin install card-mode --marketplace chriswa/card-mode
```

Answer `y` to add the marketplace, then pick a scope (user scope makes it
available everywhere).

The repository is private, so first accept your invitation to it on GitHub,
then make sure `git` on your machine can read it: either an SSH key GitHub
knows (loaded in `ssh-agent`), or the GitHub CLI with
`gh auth login` **and** `gh auth setup-git` (the second lets `git` use the
login over HTTPS). Without that, the install fails with little explanation;
`git ls-remote https://github.com/chriswa/card-mode` should list branches.

## Use

In any Claude Code session, type:

```
/card-mode
```

Claude starts the board if it isn't running, registers itself, gives you a link
like `http://127.0.0.1:48231/?t=…&agent=juniper`, and mutes its terminal output.
Open the link and talk to it there. Start new topics from the box at the top
of the board (pick which agent it's for).

- The `t=…` in the link is the board's **token**. The board refuses every
  request without it, so other web pages you visit can't read your cards or
  post as you. Your browser remembers it after the first visit. It lives in
  `~/.card-mode/token`; delete that file and restart the board to change it.
- `/unmute-tui` brings Claude's replies back to the terminal. The mute is
  remembered with the session, so a session you resume later is still muted;
  the status line says so, with the board's link.
- The board's cards are kept in `~/.card-mode`.
- The board server runs on its own in the background (port 48231). If it needs
  a restart (say, after updating the plugin), ask any Card Mode session to run
  `board restart`.

### On your phone

The board can also listen on your local network (same Wi-Fi, or Tailscale):
ask a Card Mode session to run `board config lan true` and `board restart`.
Then press **Phone** at the top of the board and scan the QR code. The code
holds the token, so treat it like a password; on a network you don't trust,
leave this off (the board speaks plain HTTP).

### Settings

`board config` lists the settings in `~/.card-mode/config.json`, and
`board config <name> <value>` sets one (then `board restart`). So far there is
one: `lan` (above).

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
