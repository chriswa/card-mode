# Card Mode: notes for agents working on this repo

High level only: the decisions and seams you would not guess from the code.
README.md covers install and use; SKILL.md covers how an agent works the board.

## Where things are

- `server.mjs`: the whole board server. Node builtins only, no npm deps at
  runtime (keep it that way: installed users get no `npm install`).
- `tools/board.mjs`: the CLI agents use (`board --help`). Also owns server
  lifecycle: `serve`, `restart`, `service install|uninstall` (launchd), `config`.
- `src/client.ts` → `public/app.js` (esbuild, minified, **committed**: installed
  users never build). Rebuild and commit `app.js` with every client change.
- `hooks/register.ts`: the terminal mute (a Claude Code plugin hooks module,
  formerly the separate `mute-tui` plugin). Tool name is
  `mcp__card-mode__mute_text_output`; state under `PluginState['card-mode']`
  (contract in `types/index.d.ts`). Commands `/mute-tui`, `/unmute-tui`.
- `skills/card-mode/SKILL.md`: the `/card-mode` skill (`disable-model-invocation`).
- `tools/smoke.mjs` (`npm test`): end-to-end on a private port (48299) and temp
  data dir. Never test against the live board on 48231.
- `decker/`: Decker, the voice receptionist (on unless the `deckerMuted` setting is; the server runs and restarts it as a
  child, which reports why it can't be heard over IPC, `{away: [...]}`, broadcast as `deckerAway` in the state), fed by the user-side feed (`/api/feed`, `board feed`: typed events diffed from every broadcast, in
  memory, `reset` after a restart; `decker/news.mjs` passes on a card only when it turns to wait on the user:
  finished, the most important news, or a question) and acting through `board user …`; speaks via Voice Operator's standard
  client interface, reached by "Operator, call Decker" (never takes the mic; away, news waiting, while any reason holds:
  Voice Operator gone, speaker off, or hands-free off everywhere, i.e. `/v1/status` `hands_free.sessions` empty, polled
  every 3s; muted from the bar's bullhorn or Settings → Voice), in one voice (`VOICE` in
  `decker/voice-operator.mjs`, af_bella; agents' parts open with "<Name> says:"; no per-agent voices). It can start agents (`start_agent`
  → `/api/user/spawn`; every spawn, form, fork or Decker, takes Settings → New agents → Permission mode,
  `spawnMode` in config.json, a `kind: 'choice'` setting, Bypass by default). The board names every agent it starts unnamed (Claude
  haiku, told all names in use, to sound like none of them; `BOARD_NAME_CMD` stubs it in tests), and
  `/api/agent/register` refuses (409) a connected agent's name to another Claude session. One card at a time, the
  user driving: the driver never lets another card's news into a card being talked about (the model only hears
  that one waits) and goes on to the next when the current one moves forward (reply, dismiss, skip, snooze).
  "More details" is a side question off the card: `/api/user/message/<agent>` to its inbox, answered with
  `board message decker` (accepted while something follows the feed), which arrives as a `decker-message` feed
  event. Finding and adding projects (`decker/project-tools.mjs`: each tool's name, help line, check and action in one
  place): `ask_helper` runs a throwaway headless Claude (`decker/helper.mjs`, sonnet, in Settings → Voice → Helpers folder,
  `helpersDir`, default `~/decker-helpers`) with the file tools and Bash, never asking (bypassPermissions): read-only only by
  its prompt, the owner's choice; it returns at once and the answer (or a time-out after 3 min, its process group killed)
  comes back as Decker's own news (`THE HELPER ANSWERS`); `DECKER_HELPER_CMD` stubs it. `add_project` posts
  `/api/user/addProject` with `strict`: the folder must look like a project and not be one already (the page's button
  doesn't check). Expired snoozes are cleared by a server timer so the wake shows in the feed. Settings → Voice has a "Decker transcript" accordion (closed whenever Settings opens; kept only over a reload) paging `decker/conversation.jsonl` 10 at a time through `GET /api/user/decker/transcript?before=&limit=`, newest page first, polling while on the newest. Every tool the model can call is
  one entry in `decker/tools.mjs` (fields, help, short line, aliases, check, run): the prompt's tool section, the
  post-compaction REMINDER, `help` and usage errors come from it, so add tools there. Stopping Decker is a handshake
  (`{prepareStop}` → it finishes its turn and speech, saves `decker/restart.json`, `{readyToStop}`; the next one replays
  it): **agents deploying Decker changes must run `board decker restart`, never kill its process** (`board restart`
  does the handshake too). **What Decker is doing** shows on the bullhorn: its `state()` (decker.mjs; the states, their
  exact conditions and precedence are the comment there) goes over IPC as `{state}` whenever it changes (sampled every
  100ms); the server's `deckerState()` puts its own muted/off/stopping/starting/away first and sends `deckerState` in the
  state; the page colours the bullhorn by it (`DECKER_STATES` in client.ts, `--ds-*` in index.html) with a held-news badge,
  a tooltip that spells it out and a legend in Settings → Voice; `?deckerstate=<state>[:held]` fakes one to check the
  look. Tests in `decker/test/`.
- Data: `~/.card-mode/` (`board.json`, `token`, `config.json`, `server.log`,
  `events.log` (the board's own hard-to-see decisions: bug button shown/hidden and why,
  agents forgotten, settings changed; local time from `date +%z`); `icons/` holds agent icons from before they were dropped, unused). `BOARD_DATA` / `BOARD_PORT` override.

## Architecture decisions

- **One board per computer**, port 48231, shared by every agent/session/project;
  agents are told apart by registered name (`?agent=` filters the page).
- **No central owner process by design**; whoever needs it starts it
  (`board serve`), or the optional macOS launchd service
  (`com.card-mode.board`, plist in `~/Library/LaunchAgents`, `KeepAlive`,
  `ThrottleInterval 1`, env `CARD_MODE_SERVICE=1`). A native/Electron app was
  considered and rejected; the page is an installable PWA instead.
- `board serve`/`restart` are **version-aware**: `/api/info` reports the code
  root the server runs from; a server or service pointing at another copy is
  restarted/repointed. Under launchd, "restart" = exit and let launchd respawn.
- **Token auth** on `/api/*` (header `x-card-mode-token` or
  `?t=`; the page stores it in localStorage and keeps it in the URL as `?t=`,
  because a phone's home-screen app has its own storage and starts at the manifest's start_url; when
  `/` or the manifest is requested with a valid `?t=`, the server bakes the keyed manifest link into
  the page / the key into start_url. `<meta name=referrer content=no-referrer>` keeps it out of Referers). Static
  files are public. **Listens on 127.0.0.1 only**, always (plain HTTP must never reach an untrusted Wi-Fi). Phones
  come in through Tailscale: `tailscale serve --bg --tcp 48231 tcp://127.0.0.1:48231` (tailnet only, kept by
  tailscaled), so tailnet requests arrive from loopback: **never trust loopback**, the token is the only gate. The
  `lan` setting only shows the QR code (tailnet address, never the LAN's; warns if the forward is missing).
- **Settings** live in `config.json`; the server's `SETTINGS` table is the list
  the page shows. `cardIcons` (off by default)
  draws a **stamp** per card: a monochrome pictogram of the title, via
  `claude-print-daemon` or `claude -p --model haiku`, sanitised (no
  script/on*/external href). The page draws it as a CSS mask in its own ink
  (so it's monochrome whatever the SVG says), at the title row's far right.
  `STAMP_VERSION` in server.mjs: bump it to redraw all stamps. Clicking a stamp
  redraws it (`/api/user/restamp/<card>`); `stamping` in the state lists cards
  being drawn, which show a spinning refresh arrow (a still one after a failure).
  `devWatch` (CLI only) runs the service under `node --watch`.
- **Hacking flow**: the plugin cache is a snapshot, so developers symlink a
  clone into `~/.claude/skills/card-mode` (Claude Code loads a plugin from a
  skills folder that has `.claude-plugin/`, and hot-reloads its hooks module).
  The owner's machine works this way.

## Board model (non-obvious rules)

- Agents never edit what the user reads directly: they **propose** (title/body
  edit with `--through` folding the thread, priority, dismiss). The page
  auto-accepts proposals on every card **except the focused one**.
- Every agent reply must carry a status: `--done`, `--needs-you`, `--working`.
- Per-agent inbox with `seenThrough`: a reply only answers messages the agent
  has actually read; unread ones keep the card "waiting".
- Priorities: 0–9, lower = first; P5 default, always shown. Agents pick P4–P9
  (P0–P3 only with --user-asked). The user clicks the P-badge and types a digit
  to set it (`/api/user/setPriority`, agent not told); the card re-sorts at once. That locks it (`priorityLocked`, drawn `P3!`): agents' priority proposals on it are refused; Backspace on the badge unlocks it (priority kept).
- Agents listen with `board next` as a background Bash process that exits on
  one event (not Monitor: 30-minute cap), then re-arm it.
- **Agent liveness** (server, in memory only): the inbox long-poll is the
  heartbeat. `disconnected` = no open poll or action for 60s, and no events
  handed over in the last 5 min (it may be working on them), or `board leave`;
  `unresponsive` = connected but a user message has sat unread in its inbox
  for 2 min (read-but-unanswered is just work, not a warning). Disconnected agents can't receive new cards; their
  cards get a red Delete (modal confirm; `/api/user/deleteCard`, the only hard
  delete). Gone agents with no open cards are forgotten after 10 min.
- **Forgotten working lines**: a card with `working` set that its agent hasn't touched (any
  `/api/agent/<action>/<card>`) for 5 min gets a `stale-working` event in the agent's inbox (not
  for disconnected agents), repeated every 5 min up to 10 times, then the board gives up; touching the
  card resets the clock and the count. In memory only (the
  clock starts at server start); `BOARD_STALE_WORKING_MS` overrides for testing. These events don't
  count toward `unresponsive`.
- **Context size per agent**: the hooks module reports `$.session.usage().context.tokens`
  after each main turn to `POST /api/agent/context` (board URL, token and agent key read from
  the link the skill gave the mute tool); in memory only; shown as "(125k)" on filter chips.
- **Waiting on a terminal prompt**: the hooks module posts `/api/agent/permission` `{asking, tool, summary}`
  when its session shows a prompt the user must answer in the terminal (`classic.PermissionRequest` nobody
  answered: it fires before the dialog and its `next` doesn't wait for the user, so the ask closes on the tool
  call returning, PermissionDenied, a new prompt or the turn ending; tools that ask themselves, like
  `mcp__*__request_access`, for their whole call; MCP elicitations). Repeated every 30s, lapses after 90s
  unheard. Status `asking` beats disconnected/unresponsive; the page draws a magenta hand by the agent and
  tints the phone's logo (the Agents button). Watched only: never answers or delays the prompt.
- **A turn an API error ended** (expired login, outage, rate limit) leaves an agent deaf: the `board next`
  that woke it exited and the failed turn never re-armed it. The hooks module (`recoverLater`), in an
  interactive session that is a board agent (its note, not `left`), submits a prompt telling it to listen
  again after 1, 2, 5, 10, then every 30 min, until a main-loop turn ends any other way (answered, or
  interrupted); gives up after a day. A login that stays expired just fails each try until someone runs `/login`.
- **Rename from the board** (⋯ → Rename…, `/api/user/renameAgent/<key>`, `board user rename`): moves everything as a self-rename does (`moveAgent`) and leaves the old key as an alias (`state.aliases`, `resolveAgent`) so the agent's session keeps working unaware, with a `renamed` event in its inbox; its session re-registering under the old name keeps the user's name.
- **Compact from the board**: the button at an agent chip's end (modal confirm) posts
  `/api/user/compact/<agent>`; the server queues it in memory (`compact: queued|compacting` on the
  agent, `compactError` for 2 min, gives up after 10). The hooks module polls `GET /api/agent/compact`
  every 3s on a `$.clock.every` timer (idle agents have no turn to hook; held off mid-turn, since
  `$.session.compact()` rejects then), compacts, and reports back with the new size. Agents never hear of it.
- **Per-agent settings**: one table, `AGENT_SETTINGS` in server.mjs (choice entries), drives both an agent's own
  Settings… (⋯ menu; `/api/user/agentSettings/<agent>`, kept on the agent in board.json as `settings`) and the
  defaults under Settings → New agents (config.json `agentDefaults`, posted to `/api/settings` as `agentDefault`).
  A new entry needs no second place. A first-time registration copies the defaults in; changing them never touches
  agents already there. First entry `autoCompactEarly`: the server decides on each `/api/agent/context` report,
  queuing the compact button's own request (the response says `compactQueued`, so the hooks module takes it at once);
  loop guards in memory: asked once until a report at or under the threshold, a failure backs off 10 min
  (`BOARD_AUTO_COMPACT_BACKOFF_MS`); noted in events.log.
- **Starting agents** (`/api/user/spawn`: a project's + in the filter list, forks, Decker; the New agent button is gone, projects come from Add project): on
  success the server lists the agent in `state.starting` (in memory, gone on register or after 3 min,
  `BOARD_STARTING_MS`; not kept over a restart) and the filter list shows it as a dashed, colourless, unclickable placeholder.
  An agent whose Claude session is in `spawned.json` was started by the board (`owned` on the agent): only those get a kill
  button (modal confirm; `/api/user/kill/<agent>` runs `spawn kill --session <id>`, which ends the session and drops it from
  the registry so it isn't revived, then the agent is gone at once as on `board leave`; 403 for others); agents started
  elsewhere wear a quiet mark in the filter list instead.
- **Auto-sleep** (owned agents, per-agent setting `autoSleep`, on by default, `ownedOnly`): idle for `BOARD_SLEEP_MS`
  (60 min) = no turn running (the hooks module posts `/api/agent/turn {active}` at main-turn start/end and every minute;
  never reported or lapsed 3 min: never sleeps), no working line, nothing in its inbox, not `asking`, not compacting; any
  of them resets the in-memory clock (`sleepCheck`, every `BOARD_SLEEP_CHECK_MS`). Sleep = `spawn sleep --session`
  (registry entry kept, `asleep: true`; revive skips it); the agent gets `asleep` in board.json, status `asleep` (never
  forgotten, not disconnected: cards and messages to it are accepted). Anything for it in `toAgent` (not dismissed,
  renamed, stale-working) or the user's Wake runs `spawn wake --session` (`claude --resume`), one at a time; register,
  resume or a turn report clears `asleep`; failures go to `wakeError` (page toasts). `board autosleep on|off`,
  `board user sleep|wake`. **Lifecycle log**: sleeps, wakes (trigger, transcript path), failures, idle past half the wait
  and resets after that, and per-agent working none→some / some→none go to events.log and, structured, one JSON object
  per line, to `~/.card-mode/agent-lifecycle.jsonl` (`lifecycle()` in server.mjs).

## Page behaviour the owner cares about

- **Nothing the user is looking at moves.** The focused card is the hovered
  one, the clicked/locked one, or the one with a focused form control. Within
  it, the *section* under the mouse (`data-sec`: head, ready, body, body-ui,
  ask, waiting, reply, `m:<msgId>`) is the scroll anchor; a spacer above the
  list absorbs upward shifts. Typing anchors the reply box's bottom.
- With nothing focused, the page still holds still: `midAnchor()` anchors whatever
  section/card is at the middle of the window (no teeth).
- **Sawtooth teeth** (dim) beside the anchored section: whole 12px
  teeth, min 1, centred on it. Hover = 4px gap; click-lock or typing =
  touching the card, with a short no-overshoot "bite" on every click. Click
  outside cards unlocks. The click-lock exists only while Settings → Show scroll-lock teeth is on. The gaps between cards belong to the nearer card.
- Folding: click the title or its badges (not the blank rest of the row, and
  not when the click is selecting text). No fold indicator (the small `.fold-mark` triangle was removed too, at the owner's ask). `.fold` is the class of the small text links in threads.
- Collapse all / Expand all is one VS Code-style icon (stacked boxes): − collapses
  all, + (shown once every visible card is folded) expands all;
  in the top bar (⌥F too), left of the Settings gear. **Desktop** (wider than 1110px, `WIDE`): no funnel; the filter is always
  shown in the sidebar under the buttons, as a list: "All projects", each project on its own line with its
  agents one per line indented below it, "No project" for the rest (`sideFilters()`; same data and clicks
  as the phone's Agents screen, from `filterModel()`). **Phone width**: no filter on the board; the same
  tree is the **Agents screen** (the logo at the bar's top left is its button, `agentsOpen`, `agentsScreen()` = `sideFilters(true)`, which also
  shows each agent's disconnected/no-response warning); picking keeps the screen open. A filter that's on
  replaces the board name, right of the logo (`filterTitle()`: project icon, agent badge, × to drop
  it; tapping it opens Agents too). Disconnected agents
  are dimmed but still pickable. Picking a project shows its cards; picking an agent shows only its cards (its
  project too) and fixes the new-card box's recipient to it (`onlyAgent`: the URL's `?agent=`, else this).
  Tapping the picked project or agent again goes back to all projects. The choice is kept per browser
  (localStorage `projectFilter` / `agentFilter`). Its order is the user's, shared by every browser: in reorder mode (the toggle at the "All projects" row's end; rows show only a ≡ grip, nothing filters) projects and, within each project, agents drag into place, kept on the board as `filterOrder` (`/api/user/filterOrder`; names not in it follow, in the default order). A project with one agent is one line (icon, name, the agent's badge; picking it picks the agent), and one with none a bare line; neither has a +, their ⋯ holds "New agent in …" and "Project colour…" (after the agent's items, past a divider), a second agent starting turns it into a group, and in reorder mode they drag as projects.
- Title row order: P-badge (not P5), project badge (hidden while a project or
  agent filter is on), agent badge (hidden under `?agent=` or an agent filter; its
  disconnected/no-response warning still shows), title … buttons; the stamp floats top right. Times
  are per message (and on the card body): a dim " (5m)" suffix, full time on hover.
- Project badges are icon-only (any colours), the name in the tooltip. The
  project is the card's `project`, else its agent's (`board register
  --project`); the icon is set only when the user asks (`board project <name>
  --icon f.svg|f.png`, kept in `state.projects`); without one, a folder.
- **Add project** (dashed button at the foot of the filter list, not in reorder mode): a modal directory explorer
  (`/api/dirs`, `listDirs`), a name, an optional icon description; `/api/user/addProject` (409 on a taken name). The
  server then runs a throwaway `claude -p --model haiku --restricted --safe-mode` in the project's dir with only
  Read/Glob/Grep (`drawProjectIcon`): it draws the description, else finds the project's own icon (`FILE:` path; ICO/ICNS
  via `sips`), else guesses an SVG; set through the same path as `board project --icon` (`projectIconData`). `projectIcons`
  in the state spins the badge meanwhile; failures go to events.log. `BOARD_ICON_CMD` stubs it in tests.
- **Standing rule: everything survives a reload.** Lasting UI choices go in
  localStorage as they change (folded cards, filters, the next card's agent, filter
  row and Recently dismissed open). The moment (drafts, scroll, focus + selection,
  click-lock) is saved on `pagehide` to sessionStorage and restored (`saveMoment` /
  `afterReload`). Any new piece of UI state must join one of the two.
- **Dismissed view** (trash button, kept across reloads): its own page of the last 50
  dismissed cards. Replying to one revives it: the other dismissed cards fly off right,
  the board's cards fly in from the left, and the revived card's reply box is held in
  place so you "follow it home" (`reviveFlow`). View switches render quietly (no grow or
  flash). Cards leave by flying right (`flyOff`, a clone; 100ms) and agent-raised ones
  arrive from the left; the gap then closes (`closeGhosts`).
- **Follow Decker** (`deckerFocus`, on unless setting `followOff`): Decker posts `/api/user/focus {card, intent}` for every card it
  speaks of, reads, acts on or creates (a reply/dismiss: focus first, then a beat, `DECKER_FOCUS_BEAT_MS`); the server
  keeps it in memory and sends ages (no clock skew). Every page opens it if folded (at once, kept) and draws closing-in bars
  beside it in the card's colour (5 min, `?focusms=` slows them); the walking-person button (left of the Decker bullhorn, always shown) is one shared setting: pages jump to the card
  instantly (centred, or top at top; a tall card for a reply: bottom at bottom). Every focus also holds the card
  (`focusHold`: its title row, or for a reply its reply box) until the user moves the mouse, touches, scrolls or types.
- **Bug button** (top bar): the page keeps a 3-second flight recorder (`rec()` in
  client.ts: pointer, clicks, named keys only, focus, scroll, renders, anchors,
  holds, animations, state updates). The button posts it with a snapshot to
  `/api/user/bug`; the server writes `$TMPDIR/card-mode-bugs/<card>-<ts>.json`,
  makes a waiting "Bug report filed" card for the agent in Settings → Send bug
  reports to (`bugAgent` in config.json, default none; 400 if none or it's
  disconnected), and sends it a `bug-report` event. The button (and ⌥B) exists
  only while that agent is registered and not disconnected. Add `rec()` calls
  when adding behaviour worth debugging.
- The headroom above the new-card box (half a window) lets a started card grow
  upward without leaving the screen; a fresh visit scrolls past it.
- **No page colours**: every colour comes from a project or an agent's explicit colour. Every project has one
  (`state.projects[name].color`, a new one gets the least-used); an agent has one only when the user set it
  (Colour… in its ⋯ menu, `/api/user/agentColor`; agents can't: register ignores `--color`), else it wears its
  project's (`effectiveColor`; `/api/state` sends that as the agent's `color`, its own as `ownColor`); no project and
  none of its own: neutral. The page's `--accent` is a neutral grey; `themeStyle` sets each card's `--accent` to its
  agent's colour. One deliberate exception, at the owner's ask: Decker's state
  colours on its bullhorn (`--ds-*`).
- **Card heights animate** (200ms) in our own rAF loop (`animateHeights`/`step`), not CSS,
  so `hold()` can re-correct the scroll lock every frame (your own scrolling mid-animation
  moves the hold point). The held card animates too; folding shrinks the card with its
  content still there, then folds, easing padding (12→4px) too. Heights are border-box.
  400ms, cubic ease-in-out for real use. Kill switch `ANIMATE_HEIGHTS`.
  **When testing animations, always slow them down and make them linear**:
  `?animms=2000&ease=linear` (or more); anim-test.mjs does this by default.
- **Animation tests**: `node tools/anim-test.mjs [ms]` starts a seeded private board and
  prints a `?selftest=anim` link; `src/selftest.ts` runs in the page (collapse/expand all,
  held title, a card above unfolding, scrolling mid-animation), checking every frame for
  bounces, snaps, wrong end heights and drift. Results in a panel and `window.__animTest`.
- **No browser tooltips**: use `data-tip`, never `title=`; the page draws its
  own (`setupTips`).
- **Markdown** in card bodies and thread messages (both sides; not titles): `src/markdown.ts`, the
  markdown-it + DOMPurify already bundled for A2UI, but our own instances: raw HTML off (escaped), images
  off, links only http(s)/mailto with `target=_blank rel="noopener noreferrer"`, a fixed tag list,
  `breaks: true` (a single newline still breaks, as the old pre-wrap did). `markdownHtml()` caches by text
  and marks the end of the last line, where `mdText()` writes the " (5m)" `<rel-time>`. Styles under `.md`;
  thread bubbles are `.thread > li` (a bare `.thread li` would hit list items inside messages).
- **Changed text flashes** (`flashTexts` in client.ts, `src/flash.ts`, `src/textdiff.ts`): a title, body or message
  rewritten in place lights only its new runs (word-wise LCS on the rendered text, narrowed to letters inside one
  changed word), as a bar in the text's own colour fading to clear over 1400ms (`?flashms=` slows it; reduced motion:
  a faint tint). CSS Custom Highlight API ranges, so no DOM or layout change. Fires when the new text renders (a
  folded card's on unfold); not on first render/reload, view switches, or newly added messages; deletions show nothing.
- **Settings is its own view** (cards hidden, button inverted, click again to
  close); the phone QR code lives there (no Phone button any more). Phone width: **Agents** is a second such
  screen (the logo at the bar's top left, `logoButton()`, drawn inverted as a solid silhouette while open; tap
  again for the cards); the two buttons never move and you can go straight from one to the other; while either
  is open every other bar button hides but the gear. Desktop has no Agents screen (the sidebar is it): the logo
  is just a logo there, and widening the window past `WIDE` closes it.
- **Phone pages** (`Page`, `page()`, `goPage`): Agents ← Cards → Dismissed, side by side. Swipe sideways
  (`setupSwipe`: touch pointers only, `.page { touch-action: pan-y }` so vertical scrolling stays the browser's;
  starts only once clearly sideways, not after a 500ms press, not from text boxes, the priority pad, menus,
  modals, sideways scrollers, A2UI, the bar, nor with text selected or Settings open), the page following the
  finger, snapping on release (30% of the width or a fling); the click a swipe would make is eaten. The page
  coming in is a `.peek` (fixed under the bar, `inert`, drawn at that page's own scroll, ids stripped in
  `updated`), so the swap after the snap is invisible. Each page keeps its scroll (`pageY`); Settings covers
  whichever page you're on (gear again goes back to it; any page button closes it). The bar follows: logo
  inverted on Agents, trash on Dismissed. The Dismissed page names itself in the bar and its cards get a 3px
  dashed border (Settings → Outline busy cards' outline, per browser, is thin and outside). Survives a reload (`saveMoment`: `pages`,
  `settings`; `dismissedView` in localStorage).
- A new build (`app.js` changed) or a restarted server reloads the page by itself
  (`reloadPage`), with a "Reloaded with the latest changes" toast at the top.
- **The live feed never goes stale silently** (`liveFeed` in client.ts): `/api/events` sends a `ping`
  every 15s (`BOARD_PING_MS`). Silence for 40s, waking up (visibilitychange/pageshow) after a missed
  ping, or a `/api/user/*` post the feed doesn't echo within 2.5s closes the EventSource and opens a
  fresh one (full state first). A connection that died quietly (laptop asleep, network change) never
  errors, so this is the only way out. Down for 3s+ (or a missed ping): a small "Reconnecting…" pill
  at the bottom. Same `boot` on reconnect = no reload; a new one still reloads.
  User actions (`post()`, `src/retry.ts`) that never reached the board (fetch threw, 502/503) retry for up to 60s ("Waiting for the
  board…" pill), then a toast says what wasn't done; anything the board answered is never resent.
- Top bar (phone width): one row, always shown (it can't be hidden any more): the logo (the Agents button) + "Card Mode" (in the app,
  the board's name; cut short with …), or the filter title in the name's place; then Follow (walking person: tap = `followOff`,
  slashed and inverted), Decker (our own filled bullhorn SVG, `bullhornIcon`: tap = `deckerMuted`, slashed and inverted; `slashed()`
  cuts a gap around the slash), both greyed out (still tappable, the tip says why) while Decker is on but can't be heard
  (`deckerAway`), Follow also while Decker is muted; collapse/expand-all, trash, bug, Settings gear (inverted while open). Hide working was removed. Teeth are off unless Settings → Show
  scroll-lock teeth. Its height is `--bar-h` and `topInset()` (the visible area starts below it).
- **Desktop: the top bar is a left sidebar** (the same `<header class="bar">`, restyled by the
  `@media (width > 1110px)` block, `WIDE` = sidebar + full cards column, so narrower windows get the phone
  layout rather than shrinking cards; JS twin `desktop()`): fixed, full height, scrolls on its own; logo +
  name, then the filter list; the buttons (`.bar-buttons`) float in the window's top-right corner. The cards column is centred in the room to its
  right (the sidebar's width goes into the host's left padding). The no-key strip moves to the top of the
  cards column (`.main-note`, sticky). A fresh visit scrolls the new-card box to 24px from the top (70px
  under the phone's top bar); `midAnchor()` probes the middle of `main`, not of the window.
- The owner checks visuals closely: verify UI changes zoomed in, in Chrome,
  whole cards (an earlier `.agent` class collision overlapped text unnoticed).

## A2UI gotchas

- v1.0 basic catalog; component ids are identifiers (underscores, not
  hyphens). Text is markdown without links: links are Buttons calling
  `openUrl`. Icons need the Material Symbols font (loaded in `index.html`).
- Lit components use `declare` fields (initialised in the constructor) so class
  fields don't shadow reactive accessors.

## Elsewhere

- Repo: `github.com/chriswa/card-mode` (public).
  Commit as you go; the owner pushes when they say so.
- Node's bundled time-zone data can be stale (a zone that changed its rules
  recently); `board snooze` and events.log format local time from the OS offset.
