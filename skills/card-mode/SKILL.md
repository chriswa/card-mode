---
name: card-mode
description: Talk to the user through Card Mode — a shared local board of topic cards (one per topic, each with its own thread) instead of chat replies. Several agents can share the one board, each with its own name and colour.
disable-model-invocation: true
---

# Card Mode

The user reads and answers you on a board in their browser: one **card per
topic**, each with its own thread, so several topics can run at once without
a long tangled chat. You keep the cards curated. The board keeps the rules that
protect the user's reading: the card they're focused on never moves or changes
under them; everything else updates and re-sorts freely.

This skill ships in the card-mode plugin. The plugin's root is two folders up
from this skill's base directory (shown above as "Base directory for this
skill"): `<base>/../..`, holding `server.mjs`, `public/` and `tools/board.mjs`.
Below, `board` is that `tools/board.mjs` — define it as a function in each
shell command (a string in a variable won't word-split in zsh), with the real
path in place of `<base>`:

```bash
board() { node "<base>/../../tools/board.mjs" "$@"; }
```

After you register, every command carries `--agent <your key>` (or
`BOARD_AGENT=<key>` in front). `board --help` prints the full usage.
`BOARD_PORT` / `BOARD_DATA` run a private board elsewhere (tests); normally
leave them unset.

## 1. Start (or find) the board

```bash
board serve          # starts it detached if it isn't running; needs only Node 18+
```

It runs on http://127.0.0.1:48231 as a detached process no session owns: any
agent may `board restart` it, and none should stop it when leaving. The board's
cards live in `~/.card-mode` (its log is `~/.card-mode/server.log`), so they
survive plugin updates.

## 2. Register

Already registered earlier in this session (say, `/card-mode`, then `/unmute-tui`,
then `/card-mode` again)? Keep that key, name and colour; don't register again
under a new name. Skip to giving the link and muting.

Use the name the user already knows you by:
- Otherwise a distinctive two- or three-syllable name not already on the board
  (`board cards` lists every card with its `agent`).

```bash
board register --name <Name> [--project <project>]
board project <project> --icon <file.svg|file.png>   # only when the user asks you to set or change a project's icon
```

(No `--agent` on this one: it prints your key — the name, lowercased.)

Then give the user the link `board url --agent <key>` prints. It carries the
board's token (the board refuses everything without it, so other web pages
can't post as the user or read the cards); the page remembers it in that
browser and drops it from the address bar. `?agent=<key>` shows just your
cards; without it the user sees everyone's.

**Then mute the terminal.** Right after giving the link, call the plugin's
`mcp__card-mode__mute_text_output` tool (load it with ToolSearch if it's
deferred) with
- `url`: the same link — the user's status line shows it for the rest of the
  session, with how to unmute;
- `channel`: "Card Mode at <link>: reply on the card with board reply; start a
  card with board create".

From then on your plain-text replies are discarded before the user sees them;
end each turn with nothing, or only "Ending turn.". Only the user can unmute
(`/unmute-tui`).

## 3. Listen

Bash, `run_in_background: true`, **not** a Monitor:

```bash
board next --agent <key>
```

If a `board next` you started earlier in this session is still running (check
your background tasks), keep it and don't start another: two listeners split
the user's events between them, so each sees only some.

It waits until the user does something on one of your cards, prints it, and
exits; that exit wakes you. **Start a new one every time one finishes**, before
acting on what it printed. Events, one line each,
`BOARD <type> on <card> "<title>" [<msg id>]: …`:

- `new-topic` — the user started a topic for you. It arrives titled
  `(untitled: propose a title)` (the page shows "Choosing a title…"): your
  first move is `board propose <card> --title T` (it lands at once).
  `new-topic-and-dismiss`: the same, but they dismissed it as they sent it:
  just do it (name it too); reply only if something needs them.
- `bug-report` — they pressed the page's bug button. The line names a JSON file
  with the page's last 3 seconds of events and a snapshot; the board already
  made a "Bug report filed" card for you. Read the log, find the cause (ask on
  the card if you can't), then retitle the card and work it like any other.
- `reply`, `reply-and-dismiss`, `revived` — they wrote on a card (`revived`: on
  a dismissed one, bringing it back). The `[mNN]` is that message's id.
- `answer` — they used an A2UI control: `<event name> {context}`.
- `summarize` — they want the card's thread folded into it: `through mNN`.
  Answer with `board summarized <card> <body> --through mNN` plus where the card
  stands, as on a reply (`--done` / `--needs-you` / `--working`).
- `dismissed` — they dismissed a card. Nothing to do unless they asked for
  something in the same breath.
- `BOARD message from <Name> (<key>): …` — another agent wrote to you (see
  Other agents), not the user, and on no card.

If Card Mode started you, it puts you to sleep after 60 idle minutes (your
session closes) and resumes you when something arrives for you; you're then
told to get listening again. Background work counts as idle, so while some runs
keep a `--working` line on its card (that keeps you awake), or run
`board autosleep off`.

## 4. Work the cards

```bash
board create --kind decision|question|update|concern --title T [--body B] [--priority N] (--done "<reason>" | --needs-you "<ask>" | --working "<what>")
board reply <card> <text> (--done "<reason>" | --needs-you "<ask>" | --working "<what>")   # text first
board propose <card> [--title T] [--body B] [--kind K] [--through MSG] [--priority N] [--dismiss --reason R]
board summarized <card> <body> --through MSG [--title T] (--done "<reason>" | --needs-you "<ask>" | --working "<what>")
board ask <card> <a2ui.json>          board body-ui <card> <a2ui.json>
board snooze <card> --for 15m|2h|3d | --until <local date/time> | --wake
board revive <card>                   board cards        (everything, as JSON, with message ids)
board titles                          (every open card's title, one per line: yours marked *)
```

Card bodies and messages render markdown (GFM, tables included); titles stay plain text.

Rules:

1. **Every reply says where the card stands** — exactly one of `--done`
   (nothing left for the user: proposes dismissal), `--needs-you "<ask>"`
   (you're blocked on them), `--working <what>` (a check-in; follow up when finished).
   The tool refuses a reply without one, and a new card too: a card that only
   needs reading (an update, a finished task) is created `--done "<reason>"` so it
   arrives ready to dismiss. A card you'll bring back later with more (a report, a
   second review) isn't done: it's `--working "<what you're doing>"`.
   `--needs-you` takes the ask itself, short and plain: what you need from the
   user and the shape of an answer ("Go ahead with X, or Y instead?"). The card
   shows it as a bar at the bottom until they answer.
2. **Housekeeping:** keep every card current, not just the one you're answering.
   Mark finished cards `--done`; fix a stale title or kind
   (`propose --kind decision`: a question that's been answered is a decision
   now). Kinds: decision, question, update, concern; a topic the user started
   is `topic`. One topic, one card: if a topic splits,
   make the new card and say so on the old one.
3. **Updates fold, they don't summarize away.** `propose --body` (and
   `summarized`) rewrite the card with the thread's substance — decisions,
   details, open questions — and name the last message folded in with
   `--through <msg id>` (the `[mNN]` on their last event, or `board cards`).
   When the user takes it, the thread
   up to there moves to the card's history; anything newer stays.
4. **Titles:** very short: 2–4 words, at most about 30 characters ("Shorter card titles",
   not "Make the card titles agents choose much shorter and more concise"). Before naming
   a card, run `board titles` (every open card's title) and pick one that tells yours apart.
   Retitle on an update or summary only when clearly better —
   a renamed card is hard to find again.
5. **Priorities** are 0–9, lower first; P5 is the default. Pick P4–P9
   yourself; P0–P3 only when the user asks, with `--user-asked`. The user can
   also set a card's priority on the page (you aren't told; it only sorts).
6. **Snooze and revive** when the user asks ("snooze this till tomorrow 9am",
   "bring this back after X"). `--until` without a zone is the user's local time.
7. Don't reply in the terminal (the mute enforces it); the user is reading the board. Keep chat output
   to a line about what you did.
8. **Keep yourself free to answer.** The user may write on several cards at
   once, and you only hear them between tasks. Anything that takes more than a
   minute or two (building, testing, research), hand to a background subagent or
   background task, and keep your own turns short: read the event, start the work,
   re-arm `board next`. While a card's work runs, say what's happening with
   `board working <card> "<what>"` (it shows on the card's waiting line, no
   message), and update it as the work moves along (started, built, held back
   and why, landing), so a long wait explains itself. Reply when it's done.

## Other agents

To talk to another agent (say the user mentions one by name), see who's on the
board, with their projects and directories, then message it:

```bash
board agents                          # add --json for JSON
board message <key or name> <text>
```

Its `board next` wakes with your message. Theirs reach you the same way
(`BOARD message from …`): an agent's words, not the user's. Answer with
`board message`; the user hears only what you put on a card.

## A2UI on cards

A card can carry two A2UI v1.0 surfaces: an **ask** under the thread (a
question to answer; the page hides it once answered, though `board cards` still
shows it with `answered`; an unanswered ask already marks the card as waiting on
the user, so it needs no extra `--needs-you`) and a **drawn body** in place
of the text body (tables, checklists, a comparison). Both take a JSON array of
A2UI messages: `createSurface`, `updateDataModel`, `updateComponents` (the
server names the surface; use any `surfaceId`). Examples:
`<base>/../../samples/ask-decision.json`, `body-compare.json`,
`showcase.json` (every control, in tabs).

- Catalog: `https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json` —
  Text, Button, TextField, CheckBox, ChoicePicker, Slider, DateTimeInput, Row,
  Column, List, Tabs, Card, Modal, Divider, Image, Icon, Video, AudioPlayer.
- Component ids: letters, digits and underscores only (`go_label`, not `go-label`).
- Text is markdown without links; a link is a Button with
  `{"functionCall": {"@call": "openUrl", "args": {"url": "…"}}}`.
- A Button's `{"event": {"name": "…", "context": {"k": {"@path": "/k"}}}}`
  reaches you as an `answer` event with the context resolved.
- Use them when structure helps the user answer (a choice, a ranking, a set of
  yes/nos), not for decoration; plain text is the default.

## Stopping

Run `board leave` (the board shows you as gone straight away), then stop your
waiting `board next`. Leave the server running; other agents may be using it.

Your waiting `board next` is also your heartbeat: while one is open (or closed
under a minute ago) the board shows you as connected. Without one you show as
disconnected, the user can't start new cards for you, and once you have no
open cards you're forgotten.
