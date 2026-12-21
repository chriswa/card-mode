# Card Mode

<p align="center"><img src="docs/screenshots/01-busy-board.png" alt="A Card Mode board: three agents across three projects, cards waiting on you, cards being worked on, and a question with choices" width="640"></p>

| Start a topic | Reply | Dismiss |
| --- | --- | --- |
| <img src="docs/screenshots/03b-new-card-typed.png" alt="The New Card box with an agent picked and a topic typed" width="280"> | <img src="docs/screenshots/04b-reply-sent-agent-working.png" alt="A card after replying: the agent is working on it" width="280"> | <img src="docs/screenshots/05-dismiss-mid-flight.png" alt="A finished card flying off to the right as it's dismissed" width="280"> |

More in [`docs/screenshots`](docs/screenshots).

Talk to Claude Code through a board of **topic cards** in your browser instead
of the terminal. Each topic gets its own card with its own thread, so several
things can be in flight at once without one long, tangled chat:

- Reply on any card, whenever you like; "Send & dismiss" when you're done with it.
- Claude keeps the cards curated: it names them, folds long threads into the
  card ("Update", "Summarize"), marks finished ones ready to dismiss, sets
  priorities, and can draw structured questions with [A2UI](https://a2ui.org).
- What you're looking at never moves or changes under you: the part of a card
  under your mouse (a message, the body, the reply box), the part you clicked
  (held until you click outside the cards), or the reply box you're typing in.
  Everything else updates, re-sorts and animates around it.
- Several Claude sessions can share one board, each with its own name, and
  optionally a project (with its own icon and colour). An agent wears its
  project's colour unless you give it one of its own (Colour… in its ⋯ menu in
  the agent list; a project's ⋯ sets the project's). There is one board per
  computer: sessions from every project show up on it, and you can filter by
  project or agent.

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

**Recommended: clone it and link it in.** Card Mode is meant to be changed:
run from your own clone, you can ask Claude (in Card Mode, even) to change how
the board looks or works, and see the change right away.

```bash
git clone https://github.com/chriswa/card-mode ~/code/card-mode
ln -s ~/code/card-mode ~/.claude/skills/card-mode   # Claude Code loads the plugin from here
```

Start a new Claude Code session and type `/card-mode`. (More in
[Hacking on it](#hacking-on-it).)

**Or install the plugin** if you just want to use it as is. At the prompt of
a Claude Code session:

```
/plugin install card-mode --marketplace chriswa/card-mode
```

Answer `y` to add the marketplace, then pick a scope (user scope makes it
available everywhere). An installed plugin runs from a snapshot, so changes
to it go nowhere; use one way or the other, not both.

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
  post as you. Your browser remembers it after the first visit, and the address
  keeps it so a phone's **Add to Home Screen** copy can open the board too. It lives in
  `~/.card-mode/token`; delete that file and restart the board to change it.
- `/unmute-tui` brings Claude's replies back to the terminal. The mute is
  remembered with the session, so a session you resume later is still muted;
  the status line says so, with the board's link.
- The board's cards are kept in `~/.card-mode`.
- The board server runs in the background on port 48231. The first Card Mode
  session starts it if it isn't running; on macOS you can instead have it run
  at login (Settings → **Run at login**, which installs a launchd service;
  **Uninstall login service** removes it again). After updating the plugin, the
  next `/card-mode` restarts an older board on the new code by itself.
- In its own window: in Chrome, ⋮ → Cast, save and share → **Install page as
  app** gives Card Mode a window, a Dock icon and a ⌘-Tab entry.

### The board

On a computer the controls live in a sidebar on the left: the logo, the
buttons below, and under them the filter, always shown. On a phone they're a
single row across the top, and the filter has a screen of its own: tap the
logo at the top left to open **Agents**, and tap it again to go back to the
board.

- **Filter**: show one project's cards or one agent's: "All projects", then
  each project with its agents under it. With an agent picked, new cards go to
  that agent. Tap the picked one again for all projects. On a phone, the
  filter that's on shows at the top left in place of the board's name, with
  an × to drop it. An agent's chip shows how full its session's context is
  ("(125k)"); the button at its end (on hover in the sidebar; always on a
  touch screen) **compacts** that session, as if you typed `/compact` there.
- **Fold all / unfold all** (⌥F): folds every card you can see to its title
  row, or opens them all. Click a card's title to fold just that one.
- **Trash**: the Dismissed view, a page of your recently dismissed cards. Reply
  to one there and it comes back to your board, and the board takes you with it.
  On a phone, Agents, your cards and Dismissed are pages side by side: swipe
  right from your cards for Agents, left for Dismissed.
- **Bug** (⌥B): something on the page looked wrong? Press it right away. It
  files the page's last 3 seconds (pointer, scrolling, every card's position)
  with the board and hands it to the agent you chose in Settings → **Send bug
  reports to**, on a "Bug report filed" card. The button is there only while
  that agent is connected (so not at all until you pick one).
- **Gear**: Settings.

On the cards:

- **Priority**: every card shows one (P5 by default; lower comes first). Click
  it and type a digit, 0 to 9, to change it; the card re-sorts at once. Agents
  pick P4–P9 themselves and only go higher when you ask.
- **Summarize** folds a long thread into the card; **Dismiss** puts a card away
  (it flies off to the right). A card the agent thinks is finished shows a
  striped "Ready to dismiss" bar.
- **New Card** at the top starts a topic with the agent you pick; **Send &
  dismiss** hands it over without keeping a card.
- **Snooze**: ask the agent ("snooze this until tomorrow 9am"). A snoozed card
  moves to a Snoozed section with a white bar saying until when, and comes back
  by itself.
- Drafts, folded cards, filters, the scroll position and what you're typing in
  all survive a reload.

Agents: an agent's listener is its heartbeat. If it stops (the session ended or
crashed), the agent's cards say **disconnected**, you can't start new cards for
it, and each of its cards gets a red **Delete** (it asks first). An agent that
hasn't even read your message after 2 minutes shows **no response**. Agents
that are gone and have no cards left are forgotten after 10 minutes (or at once,
if they said `board leave`).

### On your phone

The board only ever listens on this computer (127.0.0.1), never on the Wi-Fi:
it speaks plain HTTP, and the token travelling in it would be readable on a
café's network. A phone reaches it through [Tailscale](https://tailscale.com),
which forwards the board's port on your tailnet to it. Run this once on the
computer (tailscaled keeps it across restarts; tailnet only, not Funnel):

```
tailscale serve --bg --tcp 48231 tcp://127.0.0.1:48231
```

(`tailscale serve --tcp=48231 off` undoes it.) Then tick **Settings → Reachable
from my phone** and scan the QR code that appears under it: it holds the
board's Tailscale address and the token, so treat it like a password (whoever
has it can also start agents on your computer, below). Settings says so if the
forward is missing or Tailscale isn't running.

There's also an iPhone app, [Card Mode Mobile](https://github.com/chriswa/card-mode-mobile):
the board full screen, reachable from anywhere over its own Tailscale connection
(scan the Tailscale code and sign in), with a compose sheet and dictation for
replies.

### Starting agents from the board

**Add project** (at the foot of the projects and agents, in the sidebar or on the
phone's Agents screen) adds a project: browse to its directory (type to filter,
Enter or / to go in, Backspace to go up, Tab completes), name it, and optionally
describe its icon. A quick headless Claude then draws that icon, or finds the
project's own app icon or favicon, or guesses one from the name. A project's
**+** starts a Claude Code session there that joins the board by itself. Each agent also has a **fork** button (beside Compact): a new agent that
starts from a copy of that agent's conversation, in the same project and
directory; it asks only for a name. The board needs the agent's Claude session
id for that (agents send it when they register) and its directory (the plugin
reports it after each turn).

Projects remember a directory: the first agent seen in one fills it in, or set
it yourself with `board project <name> --dir <path>`. Hover a project in the
list to see it.

How the session starts is up to a **spawner**: `~/.card-mode/spawn` if you've
put an executable there, otherwise the built-in one, which uses tmux. The
contract is small, so you can write your own for Spaceterm, Amp or whatever you
use; [`spawn/README.md`](spawn/README.md) has it:

```
spawn --dir <dir> [--project <name>] [--name <agent>] [--fork <claude-session-id>] [--permission-mode <mode>]
```

exit 0 when started (what it prints is shown on the page), anything else is a
failure with the reason on stderr. The new session's first prompt is
`/card-mode Register as <name>, project <project>.`, so the agent registers
itself.

The built-in spawner runs each agent in a detached tmux session named
`cm-<name>`. Reach its terminal (for a permission prompt, or the "do you trust
this folder" question the first time Claude Code opens a directory) with

```
tmux attach -t cm-<name>        # ctrl-b d to leave it running
```

(the agent's list entry has a button that copies this, on a computer). After a
reboot, the board brings these sessions back when it starts
(`claude --resume`), and they reconnect by themselves. Needs tmux
(`brew install tmux`).

Spawning runs programs on your computer, so it's behind the board's token like
everything else. Anyone on your tailnet who has the QR code (or the link) can
start agents on your computer, in any directory you can reach.

### Settings

**Settings** (the gear at the top of the board), kept in `~/.card-mode/config.json`
(agents use `board config`):

- **Reachable from my phone** (`lan`): above.
- **Stamp each card** (`cardIcons`): Claude draws a small one-colour
  pictogram of each card's title, shown at the card's top right (click it for a new one), using
  `claude-print-daemon` if you have it, else `claude -p` with Haiku. Off by
  default; each stamp costs a short model call.
- **Theme**: System (follows your computer's light or dark mode; the default),
  Light or Dark. Kept per browser.
- **Show scroll-lock teeth** (`teeth`): the small sawtooth marks beside whatever
  the board is holding still for you. Off by default.
- **Send bug reports to** (`bugAgent`): Nobody (the default: no bug button) or
  one of your agents, which then gets what the Bug button files.
- **Run at login** (macOS): the launchd service above.
- `devWatch` (`board config devWatch true`, then `board service install`): the
  login service runs the server with `node --watch`, so it restarts on every
  save. For hacking on it, below.

## Licence

MIT: use it, change it, remix it. See `LICENSE`.

## What's in here

| Path | What it is |
| --- | --- |
| `skills/card-mode/SKILL.md` | The `/card-mode` skill: how an agent works the board |
| `hooks/register.ts` | Mutes the terminal while Card Mode is on, with the board link in the status line; reports the session's context size to the board and compacts it when you ask from the board |
| `server.mjs` | The board server (Node, no dependencies) |
| `tools/board.mjs` | The agent's command-line tool (`board --help`) |
| `spawn/` | The built-in spawner (tmux) a project's + and the fork buttons use, and the contract for writing your own |
| `public/` | The page; `public/app.js` is built from `src/client.ts` |
| `samples/` | Example A2UI questions and card bodies |
| `tools/smoke.mjs` | The end-to-end test (`npm test`) |
| `tools/anim-test.mjs`, `src/selftest.ts` | In-browser checks of the animations and the scroll lock |

## Hacking on it

An installed plugin runs from a snapshot in Claude Code's plugin cache, so edits
there go nowhere. To change Card Mode and see it right away, run it from a
clone instead of installing it:

```bash
git clone https://github.com/chriswa/card-mode ~/code/card-mode
cd ~/code/card-mode && npm install
ln -s ~/code/card-mode ~/.claude/skills/card-mode   # Claude Code loads the plugin from here
alias board="node ~/code/card-mode/tools/board.mjs"  # the CLI the agents use, for you too
```

(Uninstall the plugin first if you installed it: `/plugin uninstall card-mode`.
Two copies collide.) Claude Code loads a plugin it finds in `~/.claude/skills`
and reloads its hooks module when you save. Then:

- **The page** (`src/client.ts`): `npx esbuild src/client.ts --bundle --minify
  --format=esm --outfile=public/app.js --watch=forever` rebuilds on save, and the
  open board reloads itself (your drafts, scroll and focus are kept) and says so at the top.
- **The server** (`server.mjs`): `board restart`. Or once,
  `board config devWatch true` and `board service install`: the login service
  then restarts the server on every save.
- **The skill** (`skills/card-mode/SKILL.md`): read fresh each time `/card-mode`
  runs.

Checks:

```bash
npm test                  # end-to-end checks on a private board (its own port and data)
node tools/anim-test.mjs  # prints a link: open it in Chrome to run the animation checks (slow, linear)
claude plugin test .      # the terminal mute's tests
claude plugin validate .  # the plugin manifest and hooks module
```

Commit the rebuilt `public/app.js` with any change to `src/client.ts`
(`npm run build`): people who install the plugin run it as-is, without a build
step.
