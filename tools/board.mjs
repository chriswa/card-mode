#!/usr/bin/env node
// The agent's side of Card Mode (the topic board).
//
//   board create --kind decision|question|update|concern --title T [--body B] [--priority N] [--project P] (--done R | --needs-you ASK | --working W)   → prints the card id
//        (where it stands, required as on a reply: --done R an FYI with nothing to do, arrives ready to dismiss;
//         --needs-you ASK what you need from the user, shown as a bar on the card; --working W you're on it)
//        (--project overrides your registered project for this card)
//        Priority: 0–9, lower first (P0 most urgent). Pick P4–P9 yourself (default P5); P0–P3 only when the user
//        asks for it, with --user-asked. (The user can also set it on the page.)
//   board reply <card> <text> (--done [R] | --needs-you ASK | --working W) [--body B]
//        Every reply says where the card stands, and you must pick one:
//        --done [R]    you've done what was asked and nothing needs the user: proposes dismissal (R: why)
//        --needs-you ASK   you're blocked on the user — ASK says plainly what you need (a question, a choice, a review)
//        --working W   a check-in: you're still on it (W: what you're doing); follow up when finished
//        --resurface | --stay-dismissed   required on a dismissed card (the user used Send & dismiss, say): is this update
//                      worth their attention (a surprise, a question, something they asked to hear)? --resurface brings
//                      the card back (with --done it comes back marked done); --stay-dismissed leaves it gone.
//        --body B      required while a summary is pending (the user pressed Summarize while you were working):
//                      B is the card rewritten with the whole thread, this reply included; the thread before it folds
//                      away. It stays required until you reply without --working.
//   board snooze <card> (--for 15m|2h|3d | --until <date/time> | --wake)
//        when the user asks you to snooze a card: --for counts down on the badge, --until names the time
//        (anything Date can parse, e.g. 2026-12-07T09:00 — work out 'tomorrow 9am' in the user's local time)
//   board revive <card>                              bring back a dismissed card the user asked you to raise again later
//   board working <card> [W]                          mark the card as being worked on (W), or clear it (no W)
//   board propose <card> [--priority N [--user-asked]] [--dismiss [--reason R]] [--undismiss] [--title T] [--body B] [--kind K] [--through MSG]
//        An update (title/body/kind) waits behind the card's Update button. Fold the thread into the body —
//        decisions, details, open questions — and pass --through <last message id you folded in>: when the
//        user takes it, that much of the thread moves to the card's history; anything newer stays.
//   board ask <card> <a2ui-messages.json | ->        A2UI v1.0 messages for the card's structured ask
//   board body-ui <card> <a2ui-messages.json | ->    draw the card's body with A2UI v1.0 (a table, a checklist…);
//        an update like any other (held while the user has the card focused). Component ids: letters,
//        digits and underscores only.
//        Titles: a new topic the user starts is untitled — your first move is `propose --title` (it lands at
//        once). On every update or summarize, consider a better title, but change it only when it is clearly
//        better: a card that changes its name is hard to find again.
//   board summarized <card> <body> [--through MSG] [--title T] (--done [R] | --needs-you ASK | --working W)   answer to a "summarize" request (its event names `through`):
//        collapse the thread into the body without losing details; the thread up to MSG folds away.
//   board cards                                      every card, as JSON
//   board titles                                     the titles of every open card on the board, one per line (yours marked *):
//        pick a short title that tells yours apart
//   board agents [--json]                            every agent on the board: name, key, colour, status, project,
//        directory, Claude session, open cards (yours marked "(you)")
//   board message <agent> <text>                     message another agent (its key or name): its board next prints
//        BOARD message from <your name> (<your key>): <text>. Refused if it's disconnected (not listening).
//   board inbox [--wait S]                           the user's events since last read (long-polls)
//   board autosleep on|off                           your own auto-sleep (agents Card Mode started are put to sleep after
//        60 idle minutes and resumed when something arrives; a --working line on a card also keeps you awake)
//   board register --name N [--project P]   → prints your key (colours are the user's: projects have them);
//        --project (optional) badges your cards with the project you're working in; --project "" clears it.
//        Renaming yourself: run it again with the new --name (from the same Claude session, or with your current
//        --agent); your cards and status move to the new name (prints the new key; use it from then on) and
//        the old name is gone. One Claude session is one agent.
//   board project <name> [--icon <file.svg|file.png>] [--dir <path>] [--color <c>] | --clear   → the project's badge icon (any
//        colours; only when the user asks: badges are icon-only, the name shows on hover) and its directory (where
//        the board's New agent form starts agents for it; an agent's own directory fills it in when unset), and its
//        colour (blue|green|purple|orange|pink|teal|red|amber|lime|cyan|indigo|brown;
//        its agents wear it), again only when the user asks
//        set BOARD_AGENT to it (or pass --agent) for everything else
//   board serve | restart                             start the board server detached if it isn't running / restart it
//        (restart lets Decker finish what it is saying or doing and save the rest first: the stop handshake)
//   board decker restart                             restart Decker alone, with the same handshake, on the code on disk:
//        how to deploy Decker changes (never kill its process)
//   board service [install|uninstall]               macOS: run the board at login under launchd (status without an argument)
//   board url [--agent K]                            the link to give the user (it carries the board's token)
//   board config [key [value]]                       list or set settings (lan true: phone QR code, via Tailscale)
//   board next                                       wait for the user's next events, print them, exit
//        one line each: BOARD <type> on <card> "<title>" [<msg id>]: …   Types: new-topic, new-topic-and-dismiss,
//        reply, reply-and-dismiss, revived, answer, summarize, dismissed, bug-report; another agent's
//        BOARD message from <Name> (<key>): <text> (from an agent, not the user); BOARD renamed: <text> (the
//        user renamed you: use the new key it gives from then on); and the board's own
//        stale-working (a card still says --working but you haven't touched it for 5 minutes: reply, or
//        refresh the line with board working; repeated every 5 minutes, up to 10 times)
//   board watch                                      the same, forever (for a Monitor)
//   board feed / board user …                        the user's side, for Decker (the voice receptionist), never for
//        agents: see board user --help
const PORT = Number(process.env.BOARD_PORT || 48231);
const base = `http://127.0.0.1:${PORT}`;
// The board's data folder, and the token every API call carries (the server makes it on first start).
import os from 'node:os';
import fsSync from 'node:fs';
import pathMod from 'node:path';
import { fileURLToPath } from 'node:url';
const DATA_DIR = process.env.BOARD_DATA || pathMod.join(os.homedir(), '.card-mode');
const token = () => { try { return fsSync.readFileSync(pathMod.join(DATA_DIR, 'token'), 'utf8').trim(); } catch { return ''; } };
const api = (p, init = {}) => fetch(base + p, { ...init, headers: { ...(init.headers || {}), 'x-card-mode-token': token() } });
const [cmd, ...args] = process.argv.slice(2);
// Which agent you are: --agent or $BOARD_AGENT (the key 'board register' printed).
const me = () => { const [o] = opts(args); return o.agent ?? process.env.BOARD_AGENT; };

function opts(list) {
  const o = {}, rest = [];
  for (let i = 0; i < list.length; i++) {
    if (list[i].startsWith('--')) {
      const k = list[i].slice(2);
      const v = list[i + 1] !== undefined && !list[i + 1].startsWith('--') ? list[++i] : true;
      o[k] = v;
    } else rest.push(list[i]);
  }
  return [o, rest];
}
const post = async (p, b) => {
  const r = await api(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const j = await r.json();
  if (!r.ok) throw new Error(JSON.stringify(j));
  return j;
};
// Priorities: integers, lower first (P1 most urgent). On your own judgment, P4–P10 only; any other
// value needs --user-asked (the user asked for it in a reply).
function priority(o) {
  if (o.priority === undefined) return undefined;
  const n = Number(o.priority);
  if (!Number.isInteger(n)) { console.error('board: --priority must be an integer'); process.exit(2); }
  if (n < 0 || n > 9) { console.error('board: --priority is 0–9'); process.exit(2); }
  if (n < 4 && !o['user-asked']) {
    console.error('board: agents set P4–P9 on their own; P' + n + ' needs --user-asked (the user asked for it)');
    process.exit(2);
  }
  return n;
}
const readStdin = async () => { let s = ''; for await (const c of process.stdin) s += c; return s; };


// ---------- the login service (macOS launchd) ----------
const LABEL = 'com.card-mode.board';
const PLIST = pathMod.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const xml = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;');
function serviceState() {
  if (!fsSync.existsSync(PLIST)) return { installed: false };
  const text = fsSync.readFileSync(PLIST, 'utf8');
  const strings = [...text.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1].replace(/&lt;/g, '<').replace(/&amp;/g, '&'));
  return { installed: true, plist: PLIST, serverPath: strings.find((x) => x.endsWith('server.mjs')) };
}
async function serviceInstall(root) {
  const { execSync } = await import('node:child_process');
  const uid = process.getuid();
  const settings = (() => { try { return JSON.parse(fsSync.readFileSync(pathMod.join(DATA_DIR, 'config.json'), 'utf8')); } catch { return {}; } })();
  // devWatch: the service runs `node --watch`, restarting the server on every save (for hacking on it).
  const args = [process.execPath, ...(settings.devWatch ? ['--watch'] : []), pathMod.join(root, 'server.mjs')];
  const env = { CARD_MODE_SERVICE: '1', HOME: os.homedir(), SHELL: process.env.SHELL || '/bin/zsh', PATH: process.env.PATH || '/usr/bin:/bin',
    ...(process.env.BOARD_DATA && { BOARD_DATA: process.env.BOARD_DATA }), ...(process.env.BOARD_PORT && { BOARD_PORT: process.env.BOARD_PORT }) };
  const log = pathMod.join(DATA_DIR, 'server.log');
  fsSync.mkdirSync(pathMod.dirname(PLIST), { recursive: true });
  fsSync.mkdirSync(DATA_DIR, { recursive: true });
  fsSync.writeFileSync(PLIST, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
 <key>Label</key><string>${LABEL}</string>
 <key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join('')}</array>
 <key>WorkingDirectory</key><string>${xml(root)}</string>
 <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join('')}</dict>
 <key>RunAtLoad</key><true/>
 <key>KeepAlive</key><true/>
 <key>ThrottleInterval</key><integer>1</integer>
 <key>StandardOutPath</key><string>${xml(log)}</string>
 <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`);
  try { execSync(`launchctl bootout gui/${uid}/${LABEL}`, { stdio: 'ignore' }); } catch {}
  // A board running detached gives way to the service.
  try { execSync(`lsof -ti tcp:${PORT} -sTCP:LISTEN | xargs kill`, { stdio: 'ignore' }); } catch {}
  await new Promise((r) => setTimeout(r, 500));
  execSync(`launchctl bootstrap gui/${uid} ${JSON.stringify(PLIST)}`);
}
async function serviceUninstall(root) {
  const { execSync, spawn } = await import('node:child_process');
  try { execSync(`launchctl bootout gui/${process.getuid()}/${LABEL}`, { stdio: 'ignore' }); } catch {}
  fsSync.rmSync(PLIST, { force: true });
  await new Promise((r) => setTimeout(r, 500));
  // Keep the board up, detached, so open pages and agents carry on.
  const log = fsSync.openSync(pathMod.join(DATA_DIR, 'server.log'), 'a');
  spawn(process.execPath, [pathMod.join(root, 'server.mjs')], { cwd: root, detached: true, stdio: ['ignore', log, log], env: { ...process.env, CARD_MODE_SERVICE: '' } }).unref();
}


// ---------- the user's side ----------
// For Decker, the voice receptionist: it acts as the user, through the same routes as the page. Not for agents.
const USER_HELP = `The user's side of Card Mode, for Decker (the voice receptionist). These act as the user, exactly as the
page does: agents must never use them.

  board feed [--since N --boot B]       the board's changes, one JSON object per line, forever. The first line is
       {"type":"sync","boot","seq"}: where the feed is (pass both back to resume after a restart without missing
       anything). Then events, each with seq and at: card-new, message (by agent or user), card-changed
       (changes: the fields that changed, with their new values), dismissed, revived, deleted, agent-new,
       agent-renamed, agent-status (connected, disconnected, unresponsive, asking: waiting on a terminal prompt,
       asleep: the board put it to sleep, and anything sent to it wakes it),
       agent-forgotten, decker-message (an agent's answer to a side question). Card events carry status: needs-you, waiting-on-agent, working, done or null.
       {"type":"reset",…}: events were missed (the board restarted): read the board afresh.
       {"type":"unreachable"}: the board is down; it keeps trying.
  board user cards                      the open cards in reading order (new ones last, marked new), as JSON
  board user read <card> [--since MSG]  one card as JSON: where it stands, its body (with any update waiting
       behind its Update button applied), and its thread (after MSG with --since)
  board user reply <card> <text> [--dismiss]   reply on a card (--dismiss: and dismiss it)
  board user new <agent> <text> [--dismiss]    start a topic with an agent (its key or name); prints the card id
  board user dismiss <card>
  board user accept <card>              take the card's waiting update and proposed priority
  board user priority <card> <0-9>
  board user summarize <card>           ask the agent to fold the thread into the card
  board user snooze <card> (--for 15m|2h|3d | --until <date/time> | --wake)   snooze a card (the agent isn't told);
       it wakes by itself (card-changed, snooze null)
  board user message <agent> <text> [--card C]   a side question to an agent, off the card: it answers with
       board message decker, which the feed shows as decker-message
  board user rename <agent> <name>      rename an agent (its key or name); it's told, and its old key keeps working
       for its session; prints the new key
  board user color <agent> <color|none> give an agent its own colour, or none: it wears its
       project's (colours: blue|green|purple|orange|pink|teal|red|amber|lime|cyan|indigo|brown)
  board user sleep <agent>              put an agent Card Mode started to sleep now (its session closes; it wakes
       when something arrives for it)
  board user wake <agent>               wake an asleep agent (claude --resume)`;
const cardStatus = (c) => c.needs ? 'needs-you' : c.waiting ? 'waiting-on-agent' : c.working ? 'working' : c.dismissProposal ? 'done' : null;
const fail = (msg) => { console.error(`board: ${msg}`); process.exit(1); };
const errorOf = (e) => { try { return JSON.parse(e.message).error ?? e.message; } catch { return e.message; } };
// --for / --until / --wake as { until (ISO) | undefined, relative }: `board snooze` and `board user snooze`.
async function snoozeTime(o, cmd) {
    let until, relative = false;
    if (o.for) {
      const m = String(o.for).match(/^(\d+)\s*(m|h|d)$/);
      if (!m) { console.error(`${cmd}: --for like 15m, 2h or 3d`); process.exit(2); }
      until = new Date(Date.now() + Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3 }[m[2]]).toISOString();
      relative = true;
    } else if (o.until) {
      // A time without a zone is the user's local time. Node's own zone data can be stale (it still
      // thinks Vancouver is UTC-8), so take the offset from the OS instead.
      let text = String(o.until);
      if (!/[zZ]|[+-]\d\d:?\d\d$/.test(text)) {
        const off = (await import('node:child_process')).execSync('date +%z').toString().trim();
        if (!text.includes('T')) text = text.replace(' ', 'T');
        text += `${off.slice(0, 3)}:${off.slice(3)}`;
      }
      const t = new Date(text);
      if (isNaN(t)) { console.error(`${cmd}: --until must be a date/time`); process.exit(2); }
      until = t.toISOString();
    } else if (!o.wake) { console.error(`${cmd}: --for, --until or --wake`); process.exit(2); }
  return { until, relative };
}
async function userCommand(sub, rest, o) {
  const st = async () => (await api('/api/state')).json();
  const agentOf = (s, k) => (k && s.agents[k] ? { agent: k, agentName: s.agents[k].name, agentStatus: s.agents[k].status } : { agent: k ?? null });
  switch (sub) {
    case 'cards': {
      const s = await st();
      const ids = [...s.order.filter((x) => s.cards.some((c) => c.id === x)), ...s.cards.filter((c) => !s.order.includes(c.id)).map((c) => c.id)];
      console.log(JSON.stringify(ids.map((x) => {
        const c = s.cards.find((y) => y.id === x), last = c.thread.at(-1);
        return { card: c.id, title: c.title, ...agentOf(s, c.agent), project: c.project ?? s.agents[c.agent]?.project ?? null, kind: c.kind, priority: c.priority,
          status: cardStatus(c), needs: c.needs, working: c.working ?? null, ...(s.order.includes(c.id) ? {} : { new: true }),
          ...(c.pendingEdit ? { update: true } : {}), ...(c.snooze ? { snoozedUntil: c.snooze.until } : {}),
          ...(last ? { last: { by: last.role, text: last.text.length > 300 ? last.text.slice(0, 300) + '…' : last.text, at: last.at } } : {}) };
      }), null, 1));
      return;
    }
    case 'read': {
      const [s, cards] = await Promise.all([st(), (await api('/api/agent/cards')).json()]);
      const c = cards.find((x) => x.id === rest[0]);
      if (!c) fail(`no card ${rest[0]}`);
      const p = c.pendingEdit;
      let thread = c.thread;
      if (o.since) { const i = thread.findIndex((m) => m.id === o.since); thread = i < 0 ? thread : thread.slice(i + 1); }
      console.log(JSON.stringify({ card: c.id, title: p?.title ?? c.title, ...agentOf(s, c.agent), project: c.project ?? s.agents[c.agent]?.project ?? null,
        kind: p?.kind ?? c.kind, priority: c.priority, ...(c.proposedPriority !== null ? { proposedPriority: c.proposedPriority } : {}),
        status: cardStatus(c), needs: c.needs, working: c.working ?? null, ...(c.dismissProposal ? { done: c.dismissProposal.reason || true } : {}),
        dismissed: !!c.dismissed, ...(c.snooze ? { snoozedUntil: c.snooze.until } : {}),
        body: p?.body ?? c.body, ...(p ? { update: { ...(p.title !== undefined && { title: p.title }), ...(p.body !== undefined && { body: true }), ...(p.bodyUi && { bodyUi: true }) } } : {}),
        ...(c.bodyUi || p?.bodyUi ? { bodyUi: 'the body is drawn as a table or form on the page' } : {}),
        ...(c.ask && !c.ask.answered ? { ask: 'a form to answer on the page' } : {}),
        earlier: c.history.length, thread: thread.map((m) => ({ msg: m.id, by: m.role, text: m.text, at: m.at })) }, null, 1));
      return;
    }
    case 'reply': {
      const text = rest.slice(1).join(' ');
      if (!rest[0] || (!text.trim() && !o.dismiss)) fail('board user reply <card> <text> [--dismiss]');
      await post(`/api/user/reply/${rest[0]}`, { text, dismiss: !!o.dismiss });
      return;
    }
    case 'new': {
      const text = rest.slice(1).join(' ');
      if (!rest[0] || !text.trim()) fail('board user new <agent> <text> [--dismiss]');
      const s = await st(), want = rest[0].toLowerCase();
      const k = s.agents[want] ? want : Object.keys(s.agents).find((x) => s.agents[x].name.toLowerCase() === want);
      if (!k) fail(`no agent "${rest[0]}" on the board`);
      console.log((await post('/api/user/new', { agent: k, text, dismiss: !!o.dismiss })).id);
      return;
    }
    case 'dismiss': await post(`/api/user/dismiss/${rest[0]}`, {}); return;
    case 'snooze': { const { until, relative } = await snoozeTime(o, 'board user snooze'); await post(`/api/user/snooze/${rest[0]}`, { until, relative }); return; }
    case 'message': { // a side question to an agent, as through Decker; it answers with board message decker
      const text = rest.slice(1).join(' ');
      if (!rest[0] || !text.trim()) fail('board user message <agent> <text> [--card C]');
      await post(`/api/user/message/${rest[0]}`, { text, ...(o.card ? { card: o.card } : {}) });
      return;
    }
    case 'rename': {
      const name = rest.slice(1).join(' ').trim();
      if (!rest[0] || !name) fail('board user rename <agent> <name>');
      const s = await st(), want = rest[0].toLowerCase();
      const k = s.agents[want] ? want : Object.keys(s.agents).find((x) => s.agents[x].name.toLowerCase() === want);
      if (!k) fail(`no agent "${rest[0]}" on the board`);
      console.log((await post(`/api/user/renameAgent/${k}`, { name })).key);
      return;
    }
    case 'color': case 'colour': {
      const c = rest[1];
      if (!rest[0] || !c) fail('board user color <agent> <blue|green|purple|orange|pink|teal|red|amber|lime|cyan|indigo|brown|none>');
      const s = await st(), want = rest[0].toLowerCase();
      const k = s.agents[want] ? want : Object.keys(s.agents).find((x) => s.agents[x].name.toLowerCase() === want);
      if (!k) fail(`no agent "${rest[0]}" on the board`);
      console.log((await post(`/api/user/agentColor/${k}`, { color: c === 'none' ? null : c })).color ?? 'none');
      return;
    }
    case 'sleep': case 'wake': {
      if (!rest[0]) fail(`board user ${sub} <agent>`);
      const s = await st(), want = rest[0].toLowerCase();
      const k = s.agents[want] ? want : Object.keys(s.agents).find((x) => s.agents[x].name.toLowerCase() === want);
      if (!k) fail(`no agent "${rest[0]}" on the board`);
      const r = await post(`/api/user/${sub}/${k}`, {});
      console.log(r.already ? (sub === 'wake' ? 'not asleep' : 'already asleep') : sub === 'wake' ? (r.pending ? 'already waking' : 'waking') : 'asleep');
      return;
    }
    case 'summarize': await post(`/api/user/summarize/${rest[0]}`, {}); return;
    case 'accept': await post(`/api/user/takeEdit/${rest[0]}`, {}); await post(`/api/user/takePriority/${rest[0]}`, {}); return;
    case 'priority': {
      const n = Number(rest[1]);
      if (!Number.isInteger(n) || n < 0 || n > 9) fail('board user priority <card> <0-9>');
      await post(`/api/user/setPriority/${rest[0]}`, { priority: n });
      return;
    }
    default: console.log(USER_HELP); process.exit(sub && sub !== '--help' ? 1 : 0);
  }
}

const [o, rest] = opts(args);
switch (cmd) {
  case 'user': {
    try { await userCommand(rest[0], rest.slice(1), o); } catch (e) { fail(errorOf(e)); }
    break;
  }
  // The board's changes as JSON lines, forever (see board user --help).
  case 'feed': {
    let boot = o.boot ? String(o.boot) : null, seq = o.since !== undefined ? Number(o.since) : null, down = false;
    const say = (x) => console.log(JSON.stringify(x));
    for (;;) {
      try {
        const q = seq === null ? '' : `?since=${seq}&wait=50${boot ? `&boot=${boot}` : ''}`;
        const r = await (await api('/api/feed' + q)).json();
        if (r.error) throw new Error(r.error);
        if (down) down = false;
        if (seq === null) say({ type: 'sync', boot: r.boot, seq: r.seq });
        else if (r.reset) say({ type: 'reset', boot: r.boot, seq: r.seq });
        for (const e of r.events) say(e);
        boot = r.boot; seq = r.seq;
      } catch (e) {
        if (!down) say({ type: 'unreachable', error: e.message });
        down = true;
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }
  case 'create': {
    if (!me()) { console.error('board create: say which agent you are (--agent or $BOARD_AGENT)'); process.exit(2); }
    // Like a reply, a new card says where it stands.
    if (['done', 'needs-you', 'working'].filter((k) => o[k] !== undefined).length !== 1 || o['needs-you'] === true) {
      console.error('board create: say where the card stands — exactly one of --done <reason> (just to read), --needs-you "<what you need from the user>", --working <what> (you are on it)');
      process.exit(2);
    }
    const r = await post('/api/agent/create', { kind: o.kind, title: o.title, body: o.body ?? '', priority: priority(o) ?? 5, agent: me(), project: o.project, needs: o['needs-you'] });
    // --done <reason>: nothing for the user to do but read it (an FYI): it arrives ready to dismiss.
    if (o.done !== undefined) await post(`/api/agent/propose/${r.id}`, { dismiss: true, reason: o.done === true ? '' : o.done });
    if (o.working !== undefined) await post(`/api/agent/working/${r.id}`, { text: o.working === true ? 'Working' : o.working });
    console.log(r.id);
    break;
  }
  case 'reply': {
    const picked = ['done', 'needs-you', 'working'].filter((k) => o[k] !== undefined);
    if (picked.length !== 1 || o['needs-you'] === true) {
      console.error('board reply: say where the card stands — exactly one of --done [reason], --needs-you "<what you need from the user>", --working <what>');
      process.exit(2);
    }
    await post(`/api/agent/reply/${rest[0]}`, { text: rest.slice(1).join(' '), working: o.working, needs: o['needs-you'], ...(o.body !== undefined && { body: String(o.body) }),
      ...(o.resurface !== undefined && { resurface: true }), ...(o['stay-dismissed'] !== undefined && { resurface: false }) });
    if (o.done !== undefined) await post(`/api/agent/propose/${rest[0]}`, { dismiss: true, reason: o.done === true ? 'Done.' : o.done });
    break;
  }
  case 'snooze': {
    const { until, relative } = await snoozeTime(o, 'board snooze');
    await post(`/api/agent/snooze/${rest[0]}`, { until, relative });
    // In the user's local time, using the OS's UTC offset (Node's own zone data can be stale);
    // `date +%z` works on macOS and Linux alike.
    let local = '';
    if (until) {
      const off = (await import('node:child_process')).execSync('date +%z').toString().trim(); // e.g. -0700
      const mins = (off[0] === '-' ? -1 : 1) * (Number(off.slice(1, 3)) * 60 + Number(off.slice(3, 5)));
      const t = new Date(Date.parse(until) + mins * 60e3); // read with getUTC* below: local wall time
      const day = t.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
      const h = t.getUTCHours(), m = t.getUTCMinutes();
      local = `${day}, ${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
    }
    console.log(until ? `snoozed until ${local}` : 'awake');
    break;
  }
  // The link to give the user: opens the board (and saves the token in that browser).
  case 'url': {
    if (!token()) { console.error('board url: no token yet — run board serve first'); process.exit(2); }
    console.log(`${base}/?t=${token()}${o.agent || me() ? `&agent=${o.agent ?? me()}` : ''}`);
    break;
  }
  // Settings, in <data>/config.json: `board config` lists them, `board config lan true` sets one.
  // lan: show the phone QR code (the board's Tailscale address; the board itself only listens on 127.0.0.1).
  case 'config': {
    const file = pathMod.join(DATA_DIR, 'config.json');
    const cfg = (() => { try { return JSON.parse(fsSync.readFileSync(file, 'utf8')); } catch { return {}; } })();
    if (rest[0] === undefined) { console.log(JSON.stringify(cfg, null, 1)); break; }
    const value = rest[1] === 'true' ? true : rest[1] === 'false' ? false : rest[1];
    if (value === undefined) delete cfg[rest[0]]; else cfg[rest[0]] = value;
    fsSync.mkdirSync(DATA_DIR, { recursive: true });
    fsSync.writeFileSync(file, JSON.stringify(cfg, null, 1) + '\n');
    console.log(`${rest[0]} = ${JSON.stringify(cfg[rest[0]])} (run board restart for the server to pick it up)`);
    break;
  }
  case 'revive': await post(`/api/agent/revive/${rest[0]}`, {}); break;
  case 'working': await post(`/api/agent/working/${rest[0]}`, { text: rest.slice(1).join(' ') }); break;
  case 'propose': {
    const b = {};
    if (o.priority !== undefined) b.priority = priority(o);
    if (o.dismiss) { b.dismiss = true; if (o.reason) b.reason = o.reason; }
    if (o.undismiss) b.dismiss = false;
    for (const k of ['title', 'body', 'kind', 'through']) if (o[k] !== undefined) b[k] = o[k];
    await post(`/api/agent/propose/${rest[0]}`, b);
    break;
  }
  case 'ask': {
    const src = rest[1] === '-' ? await readStdin() : (await import('node:fs')).readFileSync(rest[1], 'utf8');
    await post(`/api/agent/ask/${rest[0]}`, { messages: JSON.parse(src) });
    break;
  }
  case 'body-ui': {
    const src = rest[1] === '-' ? await readStdin() : (await import('node:fs')).readFileSync(rest[1], 'utf8');
    await post(`/api/agent/propose/${rest[0]}`, { bodyUi: JSON.parse(src) });
    break;
  }
  case 'summarized': {
    // Like a reply, a summary says where the card stands, so the user sees what to do with it (the card's foot).
    const picked = ['done', 'needs-you', 'working'].filter((k) => o[k] !== undefined);
    if (picked.length !== 1 || o['needs-you'] === true) {
      console.error('board summarized: say where the card stands — exactly one of --done [reason], --needs-you "<what you need from the user>", --working <what>');
      process.exit(2);
    }
    await post(`/api/agent/summarized/${rest[0]}`, { body: rest.slice(1).join(' '), through: o.through, title: o.title,
      working: o.working === true ? 'Working' : (o.working ?? null), needs: o['needs-you'] ?? null });
    if (o.done !== undefined) await post(`/api/agent/propose/${rest[0]}`, { dismiss: true, reason: o.done === true ? 'Done.' : o.done });
    break;
  }
  case 'cards': console.log(JSON.stringify(await (await api('/api/agent/cards')).json(), null, 1)); break;
  // Every open card's title, one line each, to pick a title that tells a new card apart from the rest.
  case 'titles': {
    const j = await (await api('/api/agent/cards')).json();
    for (const c of (Array.isArray(j) ? j : j.cards ?? []).filter((c) => !c.dismissed))
      console.log(`${c.agent === me() ? '*' : ' '} ${c.id}  ${c.title || '(untitled)'}${c.agent && c.agent !== me() ? `  (${c.agent})` : ''}`);
    break;
  }
  // Who else is on the board, and where they work: to find an agent to message.
  case 'agents': {
    const { agents } = await (await api('/api/agent/agents')).json();
    const you = me();
    const list = agents.map((a) => ({ ...a, ...(a.key === you ? { you: true } : {}) }));
    if (o.json) { console.log(JSON.stringify(list, null, 1)); break; }
    if (!list.length) { console.log('no agents on the board'); break; }
    const home = os.homedir();
    const tilde = (d) => (d === home || d.startsWith(home + '/') ? '~' + d.slice(home.length) : d);
    for (const a of list) {
      console.log(`${a.name} (${a.key})${a.you ? ' (you)' : ''}: ${a.color ?? 'no colour'}, ${a.status}, ${a.openCards} open card${a.openCards === 1 ? '' : 's'}`);
      console.log(`  project ${a.project ?? '(none)'} · dir ${a.dir ? tilde(a.dir) : '(unknown)'} · session ${a.session ?? '(unknown)'}`);
    }
    break;
  }
  case 'message': {
    if (!me()) { console.error('board message: say which agent you are (--agent or $BOARD_AGENT)'); process.exit(2); }
    const text = rest.slice(1).join(' ');
    if (!rest[0] || !text.trim()) { console.error('board message <agent key or name> <text>'); process.exit(2); }
    try {
      const r = await post('/api/agent/message', { agent: me(), to: rest[0], text });
      console.log(`sent to ${r.name} (${r.to})`);
    } catch (e) {
      let msg = e.message; try { msg = JSON.parse(msg).error ?? msg; } catch {}
      console.error(`board message: ${msg}`); process.exit(1);
    }
    break;
  }
  case 'autosleep': {
    if (!me()) { console.error('board autosleep: say which agent you are (--agent or $BOARD_AGENT)'); process.exit(2); }
    if (rest[0] !== 'on' && rest[0] !== 'off') { console.error('board autosleep on|off'); process.exit(2); }
    const r = await post('/api/agent/autosleep', { agent: me(), on: rest[0] === 'on' }).catch((e) => fail(errorOf(e)));
    console.log(`auto-sleep ${r.autoSleep ? 'on' : 'off'}${r.owned ? '' : ' (it only applies to agents Card Mode started; you were started elsewhere)'}`);
    break;
  }
  case 'inbox': console.log(JSON.stringify(await (await api(`/api/agent/inbox?wait=${o.wait ?? 0}${me() ? `&agent=${me()}` : ''}`)).json(), null, 1)); break;
  // A project's badge icon (coloured is fine): only when the user asks for one.
  case 'project': {
    const fs = await import('node:fs');
    if (!rest[0] || !(o.icon || o.dir || o.color || o.clear)) { console.error('board project <name> [--icon <file.svg|file.png>] [--dir <path>] [--color <c>] | --clear'); process.exit(2); }
    const f = o.icon && fs.readFileSync(o.icon);
    const dir = typeof o.dir === 'string' ? pathMod.resolve(o.dir.replace(/^~(?=\/|$)/, os.homedir())) : undefined;
    if (dir && !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) { console.error(`board project: no such directory: ${dir}`); process.exit(2); }
    await post('/api/agent/project', { name: rest[0], clear: !!o.clear, ...(dir ? { dir } : {}), ...(typeof o.color === 'string' ? { color: o.color } : {}),
      ...(f ? (/\.svg$/i.test(o.icon) ? { svg: f.toString('utf8') } : { png: f.toString('base64') }) : {}) });
    break;
  }
  // Say goodbye: the board shows you as disconnected at once and forgets you once your cards are gone.
  case 'leave': {
    if (!me()) { console.error('board leave: say which agent you are (--agent or $BOARD_AGENT)'); process.exit(2); }
    await post('/api/agent/leave', { agent: me() });
    break;
  }
  case 'register': {
    if (o.icon) console.error('board: --icon is ignored (agents have only names now; projects keep icons: board project --icon)');
    if (o.color) console.error('board: --color is ignored (you wear your project\'s colour; only the user gives an agent its own)');
    // With --agent (or BOARD_AGENT) naming who you were, a new --name is a rename: your cards come along.
    // Refused (409) when another connected agent already has the name: the board's message says what to do.
    const r = await post('/api/agent/register', { name: o.name, project: o.project, from: me() || undefined, session: process.env.CLAUDE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || undefined }).catch((e) => fail(errorOf(e)));
    console.log(r.key);
    if (r.note) console.error(`board: ${r.note}`); // the user renamed you: registering under your old name keeps their name
    break;
  }
  // The board server runs detached, owned by no session; any agent can (re)start it.
  // The board server. With the login service installed (macOS, `board service install`) launchd owns
  // it; otherwise it runs detached, owned by no session. Either way `serve` makes sure the one running
  // is this code (after a plugin update it restarts the old one), and `restart` restarts it.
  case 'serve':
  case 'restart': {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { spawn, execSync } = await import('node:child_process');
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const up = async () => { try { await fetch(base + '/'); return true; } catch { return false; } };
    const info = async () => { try { return await (await api('/api/info')).json(); } catch { return null; } };
    const service = serviceState();
    // Before the board goes: Decker finishes its sentence, its turn and the user's words, and saves the rest (up to
    // ~35s). An older board without the route answers 404: it simply gets killed, as before.
    const goingDown = cmd === 'restart' || (service.installed ? service.serverPath !== path.join(root, 'server.mjs') : (await info())?.root !== root);
    if (goingDown && (await up())) {
      const r = await api('/api/decker/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hold: true }) }).then((x) => x.json()).catch(() => null);
      if (r?.stopped) console.log('Decker saved what it was in the middle of and stopped');
    }
    if (service.installed && service.serverPath !== path.join(root, 'server.mjs')) {
      console.log(`the login service ran ${service.serverPath}; pointing it at this copy`);
      await serviceInstall(root);
    } else if (service.installed) {
      if (cmd === 'restart' || !(await up())) execSync(`launchctl kickstart -k gui/${process.getuid()}/${LABEL}`);
    } else {
      const running = await info();
      const stale = running && running.root !== root;
      if (stale) console.log(`the running board is from ${running.root}; restarting it from this copy`);
      if (cmd === 'restart' || stale) {
        try { execSync(`lsof -ti tcp:${PORT} -sTCP:LISTEN | xargs kill`); } catch {}
        for (let i = 0; i < 20 && (await up()); i++) await new Promise((r) => setTimeout(r, 100));
      }
      if (!(await up())) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        const log = fs.openSync(path.join(DATA_DIR, 'server.log'), 'a');
        spawn(process.execPath, [path.join(root, 'server.mjs')], { cwd: root, detached: true, stdio: ['ignore', log, log] }).unref();
      }
    }
    for (let i = 0; i < 50 && !(await up()); i++) await new Promise((r) => setTimeout(r, 100));
    console.log((await up()) ? `running: ${base}/${serviceState().installed ? ' (login service)' : ''}` : `failed to start: see ${path.join(DATA_DIR, 'server.log')}`);
    break;
  }
  // Decker alone: `board decker restart` stops it with the handshake (it finishes its sentence and turn, saves the rest)
  // and the board starts it again from the code on disk, which picks up where it left off.
  case 'decker': {
    if (rest[0] !== 'restart') { console.error('usage: board decker restart'); process.exit(2); }
    const r = await api('/api/decker/restart', { method: 'POST' }).catch((e) => fail(`the board isn't running (${e.message})`));
    const j = await r.json().catch(() => ({}));
    if (!r.ok) fail(j.error || `${r.status}`);
    console.log(j.stopped ? `Decker restarted (pid ${j.stopped} → ${j.pid ?? 'starting'})` : `Decker started (pid ${j.pid ?? 'starting'})`);
    break;
  }
  // The login service (macOS): launchd starts the board at login and keeps it running, so no Claude
  // session has to. `install` points it at this copy of the code; `uninstall` removes it and leaves the
  // board running detached; `status` says whether it's installed.
  case 'service': {
    const root = pathMod.join(pathMod.dirname(fileURLToPath(import.meta.url)), '..');
    if (process.platform !== 'darwin') { console.error('board service: macOS only (elsewhere, board serve)'); process.exit(2); }
    if (rest[0] === 'install') { await serviceInstall(root); console.log(`installed: ${PLIST} (the board starts at login)`); }
    else if (rest[0] === 'uninstall') { await serviceUninstall(root); console.log('removed the login service; the board keeps running until you log out'); }
    else console.log(JSON.stringify(serviceState(), null, 1));
    break;
  }
  // Wait for the user's next events, print them, exit: run in the background, its exit wakes the agent.
  case 'next':
  case 'watch':
    for (;;) {
      try {
        const { events } = await (await api(`/api/agent/inbox?wait=50${me() ? `&agent=${me()}` : ''}`)).json();
        for (const e of events) {
          // Another agent's message: not the user's, and on no card.
          if (e.type === 'message') { console.log(`BOARD message from ${e.fromName ?? e.from} (${e.from}): ${e.text}`); continue; }
          // The user renamed you (on no card).
          if (e.type === 'renamed') { console.log(`BOARD renamed: ${e.text}`); continue; }
          const what = e.type === 'answer' ? `${e.action?.name ?? 'action'} ${JSON.stringify(e.action?.context ?? {})}`
            : e.type === 'summarize' ? `through ${e.through}${e.whileWorking ? ` (you're still working on it: until you reply without --working, every reply needs --body with the card rewritten)` : ''}` : e.text ?? '';
          // [mNN]: the message's id, for --through when you fold the thread.
          console.log(`BOARD ${e.type} on ${e.card} "${e.title || '(untitled: propose a title)'}"${e.msg ? ` [${e.msg}]` : ''}${what ? `: ${what}` : ''}`);
        }
        if (cmd === 'next' && events.length) process.exit(0);
      } catch (e) {
        console.log(`BOARD unreachable (${e.message}); retrying`);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  default: {
    // Usage: this file's header comment.
    const src = (await import('node:fs')).readFileSync(new URL(import.meta.url), 'utf8').split('\n');
    const end = src.findIndex((l, i) => i > 0 && !l.startsWith('//'));
    console.log(src.slice(1, end).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    process.exit(cmd ? 1 : 0);
  }
}
