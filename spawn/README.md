# Spawning agents from the board

The board's **New agent** button and each agent's **fork** button start a new
Claude Code session that joins the board by itself. The board doesn't know how
you run your sessions (tmux, Spaceterm, Amp, a terminal tab…): it hands the job
to a **spawner**, a program that takes a few arguments and starts the session.

This folder is that piece, kept apart so you can read just it and replace it
(or ask your agent to write you one for your setup).

## Which spawner runs

1. `~/.card-mode/spawn`, if it exists and is executable (any language; with
   `BOARD_DATA` set, `$BOARD_DATA/spawn`).
2. Otherwise the built-in one here, `spawn/spawn.mjs`, which uses tmux.

## The contract

```
spawn --dir <dir> [--project <name>] [--name <agent>] [--fork <claude-session-id>] [--permission-mode <mode>]
```

- `--dir`: the directory the session runs in (absolute; the board has checked
  it exists).
- `--project`: the board project the agent should register under.
- `--name`: the agent's name: the user's, or one the board picked (with Claude, to
  sound like no name in use) when they left it blank. The board always passes it; a
  spawner should still cope without it (the agent then picks its own).
- `--fork`: start from a copy of this Claude session's conversation
  (`claude --resume <id> --fork-session`) instead of a fresh one.
- `--permission-mode`: Claude Code's permission mode for the session
  (`acceptEdits`, `auto`, `bypassPermissions`, …; `claude --permission-mode`). Absent: Claude
  Code's default. The board passes the one set in Settings → New agents → Permission mode
  (`spawnMode` in config.json; Bypass by default, Ask means no flag).

Exit 0 once the session has started: anything you print on stdout is shown on
the page (the built-in prints how to attach). Exit non-zero on failure, with the
reason on stderr: the page shows it. The board waits up to 60 seconds, then
calls it a failure. It runs with the board's environment, in `--dir`.

It's fire and forget: the board doesn't track the session. The new session
registers itself, because its **first prompt** is the `/card-mode` skill with
who to be:

```
/card-mode Register as <name>, project <project>.
/card-mode Register under a name of your own, project <project>.
```

and for a fork (the new session carries its parent's conversation, so it is
told it is someone new, and not to rename its parent):

```
/card-mode You are a fork: the conversation above is another board agent's, copied into this new
session. You are a new agent, not that one. Register as <name>, project <project> (a name no agent
on the board has; run board register without --agent and without BOARD_AGENT, or you would rename
the agent you were forked from), leave the other agent's cards and listener to it, then give the
user your link and listen for them on the board.
```

`firstPrompt()` in `spawn.mjs` has the exact wording. Start Claude Code
interactively with that as its prompt argument (`claude "<prompt>"`), not
headless (`-p`): an agent waits on the board between turns, so its session must
stay open. If you start it from inside another Claude Code session, drop the
`CLAUDE*` / `ANTHROPIC*` / `AI_AGENT` variables first
(`CLAUDE_CODE_CHILD_SESSION` stops a nested interactive session from working).

### Killing a session

```
spawn kill --session <claude-session-id>
```

The board's **kill** button (offered only for agents in `spawned.json`, below: the ones the
board started) runs this. End the session holding that Claude session and forget it, so it
doesn't come back after a reboot; exit 0 once it's gone (already gone counts), non-zero with the
reason on stderr otherwise. A spawner that doesn't support it should fail (any non-zero exit): the
page shows the error. The board then treats the agent as gone at once, like `board leave`.

### Sleeping and waking a session

```
spawn sleep --session <claude-session-id>
spawn wake --session <claude-session-id>
```

The board puts an agent it started to sleep after 60 idle minutes (its `autoSleep` setting, on by default; or
**Sleep now** in its ⋯ menu), and wakes it when something arrives for it (a card or reply from the user, another
agent's message, a side question through Decker, or **Wake**). `sleep` ends the session like `kill` but keeps it
in the registry marked `"asleep": true` (exit 0 once it's gone; already gone counts). `wake` brings it back with
`claude --resume <id>` in its directory, as after a reboot, and clears the mark; exit 0 once it has started. The
resumed session gets listening again by itself (the plugin's reconnect). Never revive an asleep entry after a
reboot: it wakes on demand. A spawner that doesn't support them should fail (any non-zero exit, reason on
stderr): the board notes it and doesn't try that agent again for another idle hour, so it effectively never
sleeps; a failed wake is shown on the page.

Optional extras the board picks up if you provide them:

- **The attach button.** Write `$BOARD_DATA/spawned.json` (default
  `~/.card-mode/spawned.json`): a JSON array of `{ "session": "<claude session
  id>", "attach": "<command>" }`. An agent whose Claude session id matches gets
  a button (desktop) that copies `attach`, is marked as started by Card Mode, and can be
  killed from the board (above; `attach` is optional for that). Passing `claude --session-id
  <uuid>` lets you know the id from the start.
- **Coming back after a reboot** is the spawner's job; the board only revives
  for the built-in one (below).

## The built-in tmux spawner

`spawn.mjs` starts `claude --session-id <new uuid> "<first prompt>"` (plus
`--resume <id> --fork-session` for a fork) in a detached tmux session named
`cm-<name>` (`cm-agent-xxxx` without a name; `-2`, `-3`… if taken), in your
login shell so `claude` and your PATH are as in a terminal. It checks the
session is still up two seconds later and reports claude's last words if not.

To reach its terminal (a permission prompt, the workspace trust question on a
directory Claude Code hasn't opened before, or just to watch):

```
tmux attach -t cm-<name>        # detach again with ctrl-b d
tmux ls                         # every session
```

The board's agent list has a button that copies that command (desktop).

It keeps a registry in `~/.card-mode/spawned.json` (tmux name, directory,
project, agent name, Claude session id, boot time). When the board starts (at
login, under its launchd service, or `board serve`), it runs
`spawn.mjs revive`: every entry whose tmux session is gone **and** whose
computer has rebooted since comes back with `claude --resume <session id>` in
its directory (or starts afresh under the same id if it never got as far as a
transcript), and the plugin's reconnect gets it listening again. An entry
whose session is gone without a reboot was closed on purpose (you quit Claude,
or killed the tmux session) and is forgotten. An entry marked `asleep` (the board put it to
sleep) is left as it is: it comes back only through `spawn.mjs wake`. `spawn.mjs kill --session <id>` (the
board's kill button) kills the tmux session and drops its entry at once; `spawn.mjs sleep --session <id>` kills
it but keeps the entry, asleep; `spawn.mjs wake --session <id>` resumes it in a new tmux session of the same
name.

Needs tmux (`brew install tmux`).
