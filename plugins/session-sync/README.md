# session-sync

**Your Claude Code conversations sync to another machine — and the sidebar is still empty.**

If you've moved `~/.claude` to a new computer and found your chat history nowhere in the Claude Desktop app, this plugin explains why and fixes it.

---

## The problem

Claude Code keeps conversation data in **two** places:

| # | Location | What it does |
|---|---|---|
| 1 | `~/.claude/projects/<encoded-cwd>/<uuid>.jsonl` | The transcript — the actual conversation |
| 2 | `<desktop-app-data>/claude-code-sessions/<user>/<workspace>/local_<uuid>.json` | The desktop app's **session index** — what puts a chat in the sidebar |

Every session-sync tool we could find copies **only #1**. That's enough for `claude --resume` in a terminal, which is why they all tell you to use it.

It is *not* enough for the desktop app. The app builds its session index on first run and **does not rebuild it** when it finds an already-populated `~/.claude` — so a machine restored from transcripts alone shows an empty sidebar while every conversation sits intact on disk. That's [anthropics/claude-code#69585](https://github.com/anthropics/claude-code/issues/69585), and it's the difference between "my history is technically recoverable" and "my history is *there*".

**session-sync copies both.** Open Claude on the other machine and your conversations are in the sidebar, where you expect them.

## Install

```
/plugin marketplace add GoodStuffSoftware/agent-plugins
/plugin install session-sync@goodstuff
/session-sync:setup
```

The setup skill checks for [rclone](https://rclone.org), helps you point it at a remote, and verifies the desktop session store was actually found.

## How it works

```
SessionStart ──▶ auto-pull   (only if another machine pushed — reads one small marker)
SessionEnd   ──▶ push
```

No timers, no daemon. Storage is any of rclone's 40+ backends — Google Drive, S3, R2, Dropbox, WebDAV, a NAS over SFTP. Default remote is `gdrive:Claude/live`; override with `CLAUDE_SESSION_SYNC_REMOTE`.

A hook-triggered sync hands off to a detached background process and returns immediately —
a real push has taken over four hours on a large, rarely-synced `~/.claude`, which is well past
both hook timeouts and the lifetime of the conversation that triggered it. A manual
`push`/`pull`/`auto-pull` (typed by hand, or run by the `sync` skill) always runs synchronously
instead, so its result is real when the command returns.

```bash
# manual, any time
node lib/cli.mjs status      # what's configured, what would sync
node lib/cli.mjs push        # local  -> remote
node lib/cli.mjs pull        # remote -> local
node lib/cli.mjs auto-pull   # pull only if another machine is ahead
node lib/cli.mjs config      # current settings
```

**Pushing while Claude runs.** A push never needs Claude closed. A file that changes or vanishes while rclone copies it (a live transcript, `.claude.json`, a file Windows holds open) does not fail the push and does not trigger a whole-run retry. Each such file is copied to a private snapshot and uploaded once; a transcript sent that way is cut at its last complete line and its remote mtime is 5 seconds older than the local file, so a later pull never overwrites a longer local transcript with the shorter prefix. A file that still cannot be settled is deferred to the next push (the manifest does not advance past it). Deferred files are listed in `~/.claude/session-sync/deferred-files.json`, in `status` (`deferredFiles`), in `sync.log` (`deferred N file(s) ...`) and in the manual `push` output; the file is removed after a push that deferred nothing. Real failures (network, quota, auth) still fail the push and retry.

### Choosing where backups go

The default is `gdrive:Claude/live` — a `Claude/live` folder on an rclone remote named
`gdrive`. It is only a default. Any rclone backend, any path:

```bash
node lib/cli.mjs config remote s3:my-bucket/claude
node lib/cli.mjs config remote gdrive:Backups/ClaudeHistory
node lib/cli.mjs config remote nas:/volume1/backups/claude
```

Or just ask Claude — `/session-sync:setup` walks it. Settings live in
`~/.claude/session-sync/config.json`, so they persist for hooks and scheduled runs; no
environment variables to keep in sync across shells. Malformed values are refused rather than
saved, and pointing at a remote root warns instead of quietly mixing the backup in with
everything else.

| Setting | Effect |
|---|---|
| `remote` | where backups are stored |
| `enabled false` | pause syncing on this machine without uninstalling |
| `notifications false` | silence EVERYTHING, including failures — a full opt-out |
| `notifyMode` | how chatty routine (non-failure) toasts are: `first-run` (default — one toast ever, to confirm it's alive, then quiet), `all` (a toast every time), `failures` (never, only failures/conflicts show) |
| `debounceMinutes` | hook-triggered pushes only: **defer** (never discard) if the last one succeeded within this many minutes (default `5`; `0` disables the wait). Several conversations ending together coalesce into one background push that runs when the window lapses — the request is recorded on disk, so even a machine shut down mid-wait retries it next session. Never applies to a manual `push`/`pull` — the sync skill's "push before switching machines" always runs immediately. |
| `crossOrg.prompt` | the first-prompt notice after an account switch (0.5.28): `warn` (default), `block` or `off`. See "First prompt after a switch" below |
| `home.routing` | the home chat (0.6.0): `true` (default) sends every session-sync notice to one chat; `false` tells every session, as before 0.6.0. See "Home chat" below |
| `home.pollSec` | how often the home chat's waiter (`home wait`) looks for new items, in seconds (default `60`, 1 to 3600) |
| `home.waitMaxMin` | how long one `home wait` runs before it exits and the home starts it again, in minutes (default `480`, 1 to 1440) |
| `connectorParity.autoRestore` | the `restore-connectors` skill skips its once-per-switch ask and goes on with the saved answers (default `false`; the hard stops stay: passwords, codes, provider consent, payment, org and account choices) |
| `rcRestore.enabled` | Remote Control restore after a restart of Claude (Windows; default `true`): relinks stale links and marks recent sessions so the app reconnects them at its next start. See "Remote Control after a restart" below |
| `rcRestore.days` | only conversations active within this many days are looked at (default `3`, 1 to 90) |
| `rcRestore.wake` | after the restart, the first prompt of one session sends the other recent sessions a reconnect message (default `true`; `false` keeps the relink and the free restore only). The sending session spends one model turn; see "Remote Control after a restart" for what each receiving session costs |
| `rcRestore.quietReconnect` | a reconnect message to a session with nothing to resume is blocked by a hook, so it reconnects Remote Control and costs no model turn (default `true`; `false` gives every woken session a model turn, as before 0.10.0) |
| `rcRestore.wakeMax` | the most sessions one restart wakes, most recently active first (default `4`, 1 to 50) |
| `rcRestore.liveRelink` | Windows: clear a stale Remote Control link in place for sessions whose CLI is not running, while Claude runs: `idle-only` (default) or `off`. See "Live relink" below |
| `rcRestore.liveMax` | the most sessions one live relink pass clears (default `10`, 1 to 100) |
| `rcRestore.liveEveryMs` | how often the watcher runs the live relink while Claude runs, in milliseconds (default `600000`, 60000 to 86400000) |
| `rcRestore.spawnFix` | keep a session that was started from claude.ai under another account detached for the account you switch to, so the switch needs no quit (a detached copy per account, plus the in-place repair at a quit for sessions loaded before 0.9.0): `auto` (default) or `off`. Independent of `rcRestore.enabled`. See "Sessions started from claude.ai under another account" below |
| `rcRestore.logonTask` | Windows: a hidden "At log on" task runs the relink after a Windows restart (default `true`; `false` opts out and removes the task). See "When Windows restarts or shuts down" below |
| `progressIcon false` | no progress indicator during the account go-live (default on: a tray icon with the current step plus a start and an end balloon on Windows, a start and an end notification on macOS and Linux). The go-live itself is unchanged |

`CLAUDE_SESSION_SYNC_REMOTE` overrides the file when set — handy for CI, and `config` reports
`source: "env"` so an edit that appears to do nothing is explainable.

### Only what changed gets sent

After the first sync, a local manifest (`path → size:mtime`) is compared on disk — about a
second for ~9,600 files — and only changed paths go to rclone via `--files-from`. An idle
session transfers nothing at all rather than paying for a full remote comparison to discover
that. The manifest is a cache: delete it, or point at a different remote, and the next sync is
simply a full one.

Deletions are reported, never propagated. Push only ever copies — a stale remote file costs
storage, a wrongly-deleted one costs the data.

### Switching machines without closing Claude

A start hook never fires if the app never restarts. `auto-pull` reads a `MACHINE|timestamp` marker on the remote, so a machine that stays open still notices when another one pushed. Run it on a timer if you like — it exits in well under a second when nothing changed.

## What syncs, and what deliberately doesn't

**Synced** — `~/.claude` (transcripts, memory, `CLAUDE.md`, agents, skills, settings), `claude-code-sessions/`, `local-agent-mode-sessions/`.

**Never synced** — `.credentials.json`, `.claude.json`, `mcp.json`, machine-bound tokens, caches, shell snapshots. A copied auth token fails on the far side rather than helping, and live tokens don't belong in cloud storage. Sign in normally on each machine.

## The one rule

**Use Claude on one machine at a time.** This is single-writer roaming: newest file wins per file, there is no merge.

In practice this matters less than it sounds — transcripts and session records are keyed by session UUID, so two machines write disjoint files and don't collide. The genuinely shared files are small: `CLAUDE.md`, `memory/*.md`, `settings.json`. Edit those on two machines between syncs and one edit can be lost. Nothing corrupts; an edit goes missing.

## Multiple accounts on one machine

The desktop app keeps Code-tab conversations per account and organization, in `claude-code-sessions/<account>/<org>/`. Sign into a second claude.ai account and the sidebar shows only that account's conversations; the others are still on disk, out of sight. session-sync can link the accounts on one machine so every conversation, local scheduled task and per-account setting shows in all of them.

**What is shared:** Code-tab conversations (continue any of them from either account), local scheduled tasks (run history stays in step, so nothing runs twice, including in the folder the app has loaded, where only the newer run times are written, from a fresh re-read and by atomic rename, and `accounts status` lists runs skipped at a usage limit and whether the app will make them up), per-account settings (backlog, presets, UI and permission preferences, tool toggles, Remote Control folder preferences) and Cowork memory.

**What stays with each account:** the app's sign-in, and everything claude.ai keeps server-side: cloud sessions, cloud routines, projects, chats, artifacts and connectors. `/session-sync:accounts` walks the checklist for those (connectors to add, artifacts to share or republish, chat memory to copy by hand).

**How it works.** Each conversation appears in every linked folder as a hard link to one file, so the app in either account reads the same bytes. The app's own save replaces a file, which breaks that link; a rectify pass then keeps the newest copy, copies the older one to a backup folder and links the name again. Tasks, backlog and settings are kept in step by a three-way merge against the state at the last full pass.

**Switching accounts.** Once the accounts are linked you can sign out, sign in to the other account, switch back, sign out with conversations running, or sign in with an account for the first time, and the account you just signed in to shows every conversation, current and resumable, with no restart and no quit. The app reads an account's folder only at sign-in and then keeps it in memory, so a watcher (the waiter process the session hooks start with Claude's first Code session, through the same hidden launcher) keeps every folder the app has not loaded current, about 2 seconds after each save, and only adds new names to the folder the app has loaded. The account you just left is left alone for 15 seconds, because the app may still flush a last save into it. If a conversation was saved at the very moment of a switch and then continued from the older copy, the newest version is kept everywhere, the displaced one goes to `rectify-backups`, and `accounts status` lists the case (a notification only when the older copy pointed at a different transcript). A conversation that is still running in the account you left (a direct switch with a conversation open) is never re-linked or deleted there; `accounts status` says so, and `accounts ready` treats it as a `mid-turn` NO-GO only while a Claude CLI runs for it or that cannot be told (0.9.2: with a clean process list and no `claude.exe` naming that session by `--resume` or `--session-id`, the hold is stale: a `held-stale` warning, `staleHolds` in `--json`, no NO-GO; `accounts status` still lists the name, and no hold is released or rewritten). Anything the watcher had to hold back is finished by the full pass after your next normal quit. Push stays home-folder only, so nothing uploads twice.

**Restart Claude to sync your accounts.** (Only for an account that is not linked yet.) Quit Claude from the tray icon or app menu (macOS: Cmd+Q; closing the window only hides it). The sync starts right away. With `go-live` Claude reopens by itself when it is done; a plain `answer yes` or `link` waits for you to quit, tells you when it is done, and you open Claude again.

**How it triggers.** Nothing runs until you say so. When a SessionStart finds two or more accounts it asks once per pair (at most three times, a week apart). Answer yes and, if Claude is running, the link waits for you to quit it from the tray icon (Windows) or Cmd+Q (macOS), because closing the window only hides it. The `accountLink` setting controls the question:

| `accountLink` | Effect |
|---|---|
| `ask` (default) | ask once per account pair |
| `auto` | link without asking |
| `off` | never ask, never touch the per-account folders |

```bash
node lib/cli.mjs config accountLink off     # ask | auto | off
```

`CLAUDE_PLUGIN_OPTION_ACCOUNTLINK` overrides the file when set to a valid value.

### Commands

`node lib/cli.mjs accounts <command>`; every command takes `--json`.

| Command | What it does |
|---|---|
| `status [--all] [--remote]` | accounts, pairs, link health, app state, tasks due a catch-up, and the claude.ai-only lists; `--remote` checks Drive for duplicates, `--all` lifts the list caps |
| `answer yes\|no` | answer every pending pair (`yes` also re-answers pairs set to "no", so it links again after an unlink or rollback); yes links now when Claude is stopped, otherwise arms the link for when it exits |
| `go-live [--yes] [--no-relaunch] [--quit-app]` | the whole go-live in one command: records your yes, then a hidden background runner waits for Claude to stop (no time limit: it starts as soon as you quit Claude, and a reboot or a dead runner is picked up again at the next session start), backs up, links, verifies every folder, starts Claude again (right after the link or the rollback, and after a failure too; `--no-relaunch` opts out), runs a pass and checks the remote for duplicates. A failed check rolls back by itself. `--quit-app` has the runner ask Claude to quit a few seconds in (macOS only; on Windows and Linux you quit from the tray icon or the app menu and the runner waits). While it works, a tray icon on Windows (a notification on macOS and Linux) shows the step and says when it is done; `config progressIcon false` turns that off. The next session start reports the result once. Running it again resumes an unfinished go-live, and replaces a runner that is still waiting for Claude to stop with one from the current plugin version |
| `link [--now]` | link; `--now` is refused while Claude is running |
| `ready [--to <acct>] [--live] [--checkpoint] [--json]` | before an account switch: (0.5.20: also prints the Remote Control names line, `rc` in the JSON; a switch with no sweep after about 5 minutes is a NO-GO reason) lists every installed copy of the plugin, backs up and mirrors an app copy older than the CLI cache (`.in_use` untouched), replaces a waiter older than the newest copy (a waiter busy mid-pass is retried for up to 45 s, then NO-GO with a rerun note), and prints GO or NO-GO (exit 0, 1; 2 for an error) from the target account's behind copies, conversations still running, the waiter's version and any app copy of the target still older than the cache. The SessionStart hook starts the same waiter takeover in the background when the waiter is older than the running copy |
| `rectify` | one pass by app state (a live pass while Claude runs, a full pass when stopped) plus the remote check |
| `rectify --dry-run [--json]` | the pass the waiter would run (the full pass, or the live pass while Claude runs) on a copy of the state, writing nothing: lists the frozen copies it would update, backups, additions, deletions, replaced copies that hold work the winner lacks, conflicts and holds it would reset |
| `unlink [--when-app-exits]` | keep the newest content, remove the mirrored copies, end the link |
| `rollback [--exact] [--dry-run]` | restore the backup taken before the link |

Exit codes: `0` ok, `1` failed, `2` bad arguments, `3` refused (the app is running, nothing linked, no backup).

### Safety

- **The app must be closed for the full pass.** While Claude runs, only the targeted pass happens: folders the app has not loaded are kept fully current, the loaded folder only gains new names, and anything else waits. A background waiter finishes the work after your next normal quit, and it tells you when it does: whatever runs while Claude is closing or closed shows the same tray icon and balloons as the go-live (a balloon when the pass starts and one when it ends; a notification on macOS and Linux). `config progressIcon false` turns that off. While Claude is closed and nothing is owed the waiter is idle: it does not keep asking the system about Claude (the lock file waking it is enough). Once the accounts are linked nothing asks you to restart or quit Claude again; the only "Restart Claude to sync your accounts" prompt is for an account that is not linked yet (a new account that signs in later gets it once). Beyond the quit-time balloons, a notice is only for a real problem (a failed link or rollback, remote duplicates).
- **A verified backup comes first.** Before the first link (and again before linking after an unlink or rollback) the plugin copies the affected files to `~/.claude/session-sync/accounts/backup/<stamp>/` and checks them. If verification fails, the link does not start.
- **Nothing is erased.** A displaced or deleted conversation, task or memory file is copied to `accounts/rectify-backups/` first. Delete, memory, tasks and settings backups are never erased. Only the backups of replaced conversation copies are pruned, once they are older than 14 days.
- **Holds, conflicts and own links.** While Claude runs, a copy the app saved in a folder it has since unloaded (a parked session) is held, not overwritten, until the app loads it again. The plugin records the inode of every link it makes (`accounts/own-links.json`), so its own links are never mistaken for a parked session's. A conflict is reported (`accounts status`) only when another copy holds work that the winner was continued from lacks; an older save is not one. The newest copy still wins and the other is backed up first. `accounts rectify --dry-run` shows all of this without writing anything.
- **Rollback** (`accounts rollback`) restores that backup. The backup folder also holds a standalone `rollback.mjs` that needs only Node, so it works even if the plugin is broken: `node "<backup folder>/rollback.mjs"`. Rollback also brings back conversations and scheduled tasks deleted after the link (a restored task keeps the backup's last run time, so its catch-up can run once) and reverts edits made after the link; the newer copies stay in a `pre-rollback-<stamp>` folder in `~/.claude/session-sync/accounts/`.
- **Drive uploads each conversation once.** Push sends only the copy in the folder where a conversation first appeared; mirrored names never upload, so the remote has no duplicates. `status --remote` checks that.
- **Never downgrade to 0.3.0 while linked.** 0.3.0 has no push filter and would upload every mirrored copy. Run `accounts unlink` (or `accounts rollback`) first.

Windows needs no administrator rights and the plugin opens no windows. The macOS and Linux paths follow the app's standard data folders and are untested.

## Sharing new artifacts across accounts

Artifacts live on claude.ai, not on disk, so linking accounts does not share them: an artifact belongs to the account whose session published it. The other account gets access only through a share invite with Editor access, which has to be sent from a browser signed in as the owner and accepted as the receiver. session-sync automates the part an agent can do. It needs linked accounts; `config artifactShare.enabled false` turns it off.

Editor access lets the other account open and edit an artifact, but gives it no live comment watch. The two accounts are in different claude.ai organizations, so after an account switch, watches on the other account's artifacts stay off until the app switches back to the owner. Re-sharing does not fix it. agent-companion (0.31.69 and later) detects and reports this; see `/session-sync:accounts`.

1. **Capture.** A `PostToolUse` hook on the `Artifact` tool queues every newly published artifact (a publish with no `url`, including one made from a `type_url`; updates, uploads, reads, lists and deletes are ignored) in `~/.claude/session-sync/artifact-queue/`, with the account the app runs as at that moment as its owner. It prints nothing.
2. **Trigger.** A `UserPromptSubmit` hook (its own small command, so a prompt with nothing to do costs a directory listing and a few small reads) tells one interactive session to run the `share-artifacts` skill in a single background browser subagent when a browser that session's account can reach can make progress: the owner's browser for a queued artifact, or the receiver's browser for a sent invite. It does not wait for an account switch. It acts only on entries older than about 2 minutes, at most once per 30 minutes per account (an exclusive file create; a terminal, headless or scheduled session never takes it) and, per entry, at most 4 times with gaps of 30 min, 1 h, 2 h (then it is parked and shows as needing the user in `artifacts pending|list`; a status or link change gives the budget back). A browser record counts as the receiver's for an invite when it is bound to an account, or when it is under a day old and was made after the invite went out. The wake leaves Chrome work alone for 30 minutes after a run reports Chrome unavailable. It stays silent until the emails of both accounts are set (below). Any error exits 0 with no output.
3. **Share.** The skill drives agent-driven browsers: the Claude desktop app's browser pane (reachable from a session of either account) and, when set up, Claude in Chrome (reachable only from sessions of the account its extension is connected to, and only while Chrome runs). It sends an Editor invite from a browser signed in as the owner, then clicks Accept in a browser signed in as the receiver. When the receiver's browser is not reachable it records the invitation link and the session hands it to you to open and Accept, as before. Nothing opens a browser window by itself (Chrome is never launched), and nothing calls claude.ai's APIs. Public ("Anyone with the link") artifacts are skipped and left as they are. Artifacts owned by an account no reachable browser holds stay pending. Where it can, the session then checks with the `Artifact` tool's `read` (the header says "(writer)") and marks them done.

**Claude in Chrome setup (optional, for fully automatic sharing).** The pane is signed in as one account; a second browser signed in as the other account lets one session do both halves. Once, on the machine: use a separate Chrome profile signed in to claude.ai as the other account, install the Claude extension in it and connect the extension to that account, then register it (the account id is the one the extension is connected to):

```bash
node lib/cli.mjs artifacts pane <that account's email> --browser chrome --account <that account's id>
```

Chrome has to be running for sharing to happen: agents never start it, and when it is closed the work waits. Because the extension is listed only to sessions of its own account, everything an agent can do happens from a session of that account: the other account's artifacts are sent from the pane and accepted in Chrome, its own artifacts are sent from Chrome and accepted in the pane. A session of the other account can still send its own artifacts from the pane, but cannot reach Chrome to accept them.

One setting is needed once, because the plugin never reads the app's account fields: the email of each linked account.

```bash
node lib/cli.mjs config artifactShare.email <account id or its first 8 characters> <email>   # once per account
node lib/cli.mjs config artifactShare.enabled true                                            # default; false turns it off
node lib/cli.mjs artifacts pending|list [--json] [--with-invited]                              # the queue (pending also lists sent-not-accepted with the flag)
node lib/cli.mjs artifacts mark <id> pending|invited|accepted|done|failed|skipped [--link L] [--reason R]
node lib/cli.mjs artifacts mark <id> done --by-user                                              # the user said they accepted it
node lib/cli.mjs artifacts pane <email> [--browser chrome] [--account <id>]                   # record a browser and the account that can reach it
node lib/cli.mjs artifacts chrome-unavailable                                                  # a run found Chrome not connected: back off 30 minutes
node lib/cli.mjs artifacts forget <id>
```

## Home chat (0.6.0)

Before 0.6.0 every session was told about missing artifacts, connectors and switches, so the same notice came up in chat after chat. Now one chat per machine, the session-sync chat ("home"), hears about all of it and handles it with the `session-sync:home` skill. Every other session says nothing about session-sync.

**What the home handles.** After-switch checks, artifacts to share, connectors to restore, task connector reports, local connector entries, go-live results, link questions, restarts and reports from other sessions. It tells you only what needs you: a password, a code, provider consent, payment, an account choice, a link to accept.

**What other sessions do.** A session that used a connector before a switch still reconnects its failed connectors after the switch, silently. Anything it cannot fix (a sign-in, a missing connector) it passes on with `home report`, and the plugin puts it in the home's list. The old "open these sessions in the sidebar" line is gone; a stale session repairs itself the next time it is used. `accounts connector-stale` still lists them on request.

**How a session picks its mode.** From its session id and the home record: the home itself gets the notices and a short banner at start (open items, and how to start its waiter); any other session is silent; with `home.routing false` every session behaves as in 0.5.x.

**Set or clear the home.** In the chat you want, say "make this the session-sync chat" (the `home` skill runs `home set`). To move it, do the same in another chat; the old waiter exits. `session-sync home show` prints the home, whether it is live and running, and the open items; `home clear` removes it.

**Waking the home.** The home runs `home wait` in the background; it exits when a new item appears, which wakes the chat, and the chat starts it again. If the home is set but its waiter is not running (the app restarted), the next interactive session you use after a new item appears wakes it silently with a message, once per item set. If no home exists (none set, or its chat is archived or gone), that session offers one card to start a session-sync chat, once per item set and at most once per 24 hours. Without those app tools (the terminal), it says in one line where the home chat is, or how to make one.

**Comments on artifacts a session cannot watch live.** `ArtifactComments watch` is refused for an artifact the loaded account does not own (shared with you as Editor), and also for a local desktop session on an artifact its own account owns (wake state `not_armed`, reason `no_address`: only a cloud session can be woken). Either way comments never wake the session that uses it. When a session's watch is refused, a hook registers that session (`accounts/comment-watch.json`) and tells it, in context only, that session-sync relays new comments to it. The home chat then reads each due artifact with `ArtifactComments read`, records the threads with `comments seen`, and sends the registered sessions a short message that names the artifact and thread ids, never the comment text. The first sweep reports open threads that already exist once and treats resolved threads as the baseline. A sweep is due every `comments.pollMin` minutes (default 10), backing off to `comments.maxPollMin` (default 60) while nothing changes; `config comments.relay false` turns it off. Every registered entry is swept, whoever owns the artifact. (0.9.7 skipped owned artifacts and asked sessions to re-arm the watch; a local session cannot, so 0.9.8 removed both. An entry 0.9.7 had marked as handed out is due again after the upgrade.) A failed read (`comments seen --failed`, for example a 403 from another organization) doubles the interval up to 24 hours; a good read, or a change of the loaded account, starts it over, so the artifact is tried at the next sweep. While nothing is due there is no `comments-due` item and the home is not woken. `comments list` shows what is registered and which entries are due. The `home` skill has the steps.

Limits of the relay:

- Latency is one sweep interval: 10 minutes, backing off to 60 when quiet.
- Each sweep is one home-chat turn. With no home, or a dead one, nothing is swept (the offer card covers it).
- Only artifacts this account can read are swept (shared with Editor access). An artifact the other account owns and never shared cannot be read at all.
- Reply and resolve work only on threads a writer has sent to Claude; plain comments can only be read.
- A cloud session can be woken by a live watch; a local desktop session cannot, even on an artifact its own account owns. The relay covers the local case, and a duplicate wake is harmless: the target re-reads and finds nothing new.

## Remote Control after a restart

After any restart of the Claude desktop app, Remote Control is off for every Code session, and after an account switch the CLI can reattach to a link that was made in a cross-account fallback (a random name that a rename never reaches). From 0.5.4 (Windows; macOS and Linux do nothing) the plugin repairs both, with the same background watcher that follows account switches. It also runs with one account that was never linked, and the relink and the restore in steps 1 and 2 never write while Claude runs (the live relink below writes only to a transcript whose CLI is not running).

1. **Relink, when you quit Claude.** For the current account's conversations active in the last `rcRestore.days` days, a saved link whose last `bridge-session` entry is a fallback link (`noHistoryBackfill`) or was minted while another account was signed in is cleared with the CLI's own clearing line, after a backup under `accounts/rc-restore/backup/`. The next connect makes a fresh link named after the session. Idempotent. "Minted under another account" comes from a ledger (`accounts/rc-links.json`: the account that was signed in when a link was first seen) and the account switch history (`accounts/switch-history.json`, seeded from the app's `remote-control.log`), never from the `ownerAccountUuid` stamp in the link: that stamp is the CLI's cached identity, not the signed-in account, and carried the same value on healthy links. A link that cannot be dated is left alone. To date a link the plugin reads the `bridge-session` lines of a transcript and the `"timestamp"` value of the nearest line before the first one that names the link (a bridge-session line has no timestamp of its own); with none, the transcript's last-write time stands in.
2. **Free restore, while Claude is closed.** Up to 4 of the most recent distinct local, non-archived, non-scheduled conversations that had Remote Control on get the two markers the app's own launch pass reads (`remoteControlLiveAtUpdateQuit` and `remoteControlAutoEligible`). "Had Remote Control on" means the session still has its Remote Control switch on, or has an old Remote Control link in its history; sessions with the switch on come first, and a session whose switch was turned off is never touched. With linked accounts a conversation lives in each org folder of the group, and it counts once. When Claude starts, the app reconnects them with no model turn and no cost. The marker is refreshed every 20 minutes while Claude stays closed (the app ignores one older than an hour), records are edited in place so linked-account hard links survive, and `interruptedByQuitAt` is never set. Whether the app's launch restore runs is decided by flags on Anthropic's servers; after the next start the watcher logs the app's own outcome (`ran`, `gate_off`, `flags_not_fetched`) in `sync.log`.
3. **Wake the rest, once Claude runs.** The first real prompt of an interactive session after a restart (a `UserPromptSubmit` hook; one session per restart, claimed with an exclusive file create; scheduled and unattended sessions never take it) gets a one-time instruction: say one line to you, list the sessions once, send each non-archived interactive session active in the last `rcRestore.days` days that is still off (at most `rcRestore.wakeMax`, default 4, the most recently active first) the message "Remote Control reconnect after the Claude app restart: reply ok. If the restart interrupted your work (a turn, background agents or tasks), continue it now; otherwise do nothing more.", all the sends together in one assistant message, then say "Remote Control: reconnect sent to N sessions." It does not wait for replies or list the sessions again. A send the session tool refuses is skipped. `config rcRestore.wake false` drops this step and keeps the first two.

   **What it costs.** One session still sends the messages after a restart: no route exists to start another chat's Remote Control without a message to that chat, so the sending session spends one model turn per restart. The receiving sessions cost nothing when they have nothing to resume. The app starts a chat's CLI to deliver the message and brings Remote Control up before the first model request, and a `UserPromptSubmit` hook of this plugin then blocks the message ("Remote Control is reconnected. This chat had no unfinished work, so it was not sent to the model."), so no model call is made and the prompt cache is not read. A chat whose work the restart cut off still gets the message as a real turn and resumes: the hook lets it through when the last record of its transcript is a turn that was running, when a background agent or task started since the previous app start has no completion recorded (matched by tool-use id), when a task notification (such as the "stopped" notice for a task the restart killed) or a queued prompt was never handled, or when a timer that lives in the session and dies with the app was still ahead at the restart (a `ScheduleWakeup`, or a session-only `CronCreate` job that no `CronDelete` removed). A durable cron job is not lost and does not count. A chat the user stopped himself is not resumed. When the hook cannot tell (an unreadable transcript, a read that takes longer than 450 ms, any error) the message goes through, so a message is never lost. Only a message whose whole body is the reconnect text is blocked; a message that quotes it is not, and the other session-sync prompt hooks leave their own state alone for it (the first-prompt notices of a chat are not used up by it). A blocked chat can show as unread on your phone afterwards. `config rcRestore.quietReconnect false` restores the old behaviour: every woken session takes a model turn, and a long conversation costs more than a short one because its cache is usually cold after a restart.

**When Windows restarts or shuts down.** The app then quits with the OS and there is no time for step 1 (new processes cannot start while the session ends), so a relink stays owed and the session reconnects on its old random-name link. The first wake prompt after that restart checks, once per app run, whether sessions are still owed a relink and no restore pass ran for the last stop; if so it records that in `accounts/rc-relink-owed.json` (dropped when the next quit-time relink settles it) and the agent says one more line: "Your Remote Control session names were not restored after that restart: quit Claude once from the tray icon (not a Windows restart) and reopen it to get them back." It rides on the wake instruction, so `rcRestore.wake false` silences it too.

**The logon task (relink after a Windows restart).** So that a Windows restart or shutdown does not leave the relink owed, session-sync installs a hidden per-user scheduled task, **"session-sync RC restore"**, trigger "At log on". It runs `accounts rc-restore --if-app-stopped` before Claude starts (on the machine this was measured on, the app starts about 85 s after logon): if the app is stopped and a relink is owed, it runs the same relink as the quit step, after a backup, checking the app's lock marker before every write; if the app is running or starts mid-way it writes nothing more and the relink stays owed; with nothing owed it exits quietly. One line goes to `sync.log` when it did something. No window appears: the task runs `wscript.exe //B` on a shim in `~/.claude/session-sync/` that starts node with window style 0, and a launcher beside it picks the newest installed session-sync copy (plugin cache, then the marketplace clone), so plugin updates do not break the task. It is installed by itself at a session start while `rcRestore.enabled` and `rcRestore.logonTask` are on (Windows only; elsewhere nothing happens). By hand: `node lib/cli.mjs accounts rc-restore install-logon-task` and `... uninstall-logon-task` (both safe to repeat; each also saves `rcRestore.logonTask`, so a removal is not undone at the next session start). Uninstall the task before you remove the plugin, or its launcher logs "no installed session-sync copy" at every logon. Check it with `schtasks /Query /TN "session-sync RC restore" /V /FO LIST` (Task To Run is `wscript.exe //B //Nologo ...rc-restore-logon.vbs`). `config rcRestore.logonTask false` removes it too. The task is visible in Task Scheduler; "hidden" here means it never opens a window.

Two copies of the plugin can run on one machine (your plugin cache, and the Claude app's own copy, which can lag behind). The singleton watcher is only ever replaced by a newer version (compared as semver) or by the same version with different code; an older copy leaves a newer watcher running.

**Live relink (0.5.7, while Claude runs).** A random-name link no longer has to wait for a restart. For a session whose Claude Code CLI is not running, the plugin clears the stale link in place (the same clearing line, after the same backup), so the next time that session connects, the app makes a fresh titled link. It never stops a process and it never touches a session that is, or might be, in use. A session is cleared only when all of these hold, checked again right before the write:

* its CLI is not running (a hidden PowerShell process listing; if the listing fails or any command line cannot be read, nothing is cleared);
* its transcript has not been written to for 120 seconds and the session is not in the middle of a turn (0.5.12: the sweep at an account switch does not ask this of a link minted before the switch, because the app's own CLI teardown at the switch touches every transcript; the live-CLI check still applies, and a transcript written after the pass first saw it is left for the next pass);
* it is not the session the hook itself runs in;
* its link is a `noHistoryBackfill` gone-bounce, was minted under another account (see above), or was minted before the current sign-in began, whatever account minted it (0.5.10, see "Relink after a round trip" below).

After the write it lists the processes once more; a CLI that appeared in between is logged as `raced`. At most `rcRestore.liveMax` sessions (default 10, most recently active first) are cleared per pass. It runs from three places: the wake hook, before the first prompt after a restart gets its instruction (so the hook's timeout is now 30 seconds, not 10; every other prompt still exits at once); the background watcher, every `rcRestore.liveEveryMs` (default 10 minutes) while Claude runs; and a sweep of every non-archived session at the moment you switch accounts. A pass that finds candidates logs one line to `sync.log`, such as `rc-live: cleared 2 (ab12cd34, ...), skipped live 5, quiet 1, raced 0`. With `rcRestore.wake false` the wake hook does no relink; the watcher still does. If the accounts lock is busy when the wake prompt arrives (the watcher is mid-pass), the hook skips its relink, logs it, and the watcher's next pass does it. A link that cannot be dated from the ledger, the switch history or a timestamp near it is judged by the transcript's modified time: stale when nothing was written to the transcript since the sign-in began, otherwise left alone.

`accounts rc-restore --live [--all] [--dry-run] [--json]` runs one pass by hand. `--all` covers every non-archived session instead of the last `rcRestore.days` days. `--dry-run` writes nothing, prints one line per session it would clear with the reason (`noHistoryBackfill` or `link minted under another account`) and the counts of sessions skipped because their CLI is live, because they were written to a moment ago, or because the process list is unknown; it runs even when the live relink is off. A real run honours `rcRestore.enabled` and `rcRestore.liveRelink`. `config rcRestore.liveRelink off` (or `idle-only`, the default) switches only this part; `rcRestore.enabled false` switches everything.

`accounts rc-repair <localSessionId|cliSessionId> [--stop-cli | --at-turn-end] [--dry-run] [--force] [--verify] [--json]` is the file-side half of the standing fix for a session that shows a random Remote Control name while its Claude process runs (the app-side steps are in the accounts skill, section "Random Remote Control name on a running session"). It refuses a mid-turn session, a link that is already cleared or healthy (without `--force`), a live CLI without `--stop-cli`, and an unreadable process list. With `--stop-cli` it stops only the `claude.exe` whose command line holds that exact `--resume <id>` (hidden), re-checks that it is gone, backs the transcript up under `~/.claude/session-sync/accounts/rc-restore/backup/<stamp>/`, and appends the CLI's own clear line. `--verify` prints the last link id, whether it has `noHistoryBackfill`, and PASS or FAIL. It works whatever `rcRestore.enabled` is and never prints a command line.

**Sessions started from claude.ai under another account (0.9.0).** A session you started from claude.ai or the phone while another account was signed in has a live `remoteControlSpawn`, and its `bridgeSessionIds` hold that account's `cse_` ids. If the other account loads it that way, the app attaches every resume to the old org and stops it ("stopping session (policy)" in `remote-control.log`). A switch no longer needs a quit for this. The waiter keeps a detached copy for each other account: its own file (not a hard link), `detachedAt` set, the foreign `cse_` ids removed, nothing else changed. It rewrites that copy after every save, so it is already detached when the account loads. The owner's copy is never edited and keeps its live spawn. A session whose owner cannot be dated is skipped (`undated`) and a record whose text does not round-trip is skipped (`format`); both are reported. What still needs a quit or a second switch: a session the new account already loaded, with the live spawn, before 0.9.0. It is fixed at the next switch away and back, or at the next quit of Claude from the tray, as in 0.5.9 (backup first under `accounts/rc-restore/backup/<stamp>/`, then an in-place edit). `accounts ready --to <account>` forecasts it: how many Remote Control sessions are ready for the target and which are not yet, with the `rc-spawn-pending` warning (and an `rcSpawn` key in `--json`). `accounts status` lists the sessions flagged now and fixed earlier, and `sync.log` gets one `rc-spawn:` line. `config rcRestore.spawnFix off` turns it all off, projection and repair, and the full pass respects it. `accounts rc-spawn-fix [--dry-run] [--json]` runs the in-place repair by hand: `--dry-run` writes nothing and works while Claude runs; a real run needs Claude stopped. Why this route: [ADR 0001](docs/adr/0001-foreign-spawn-projection.md).

**Relink after a round trip (0.5.10).** The app retires an account's Remote Control instance at every switch. After an A to B to A round trip, a session whose last link was minted under A before the round trip points at a dead instance: when Remote Control reconnects, the CLI reattaches to it, fails, and mints a fresh link with a default `<hostname>-<adjective>-<noun>` name instead of the session title. So a link counts as stale when it was minted before the current sign-in began, whatever account minted it and whatever its `ownerAccountUuid` says (that stamp is the CLI's cached identity and unreliable). A link is dated by the ledger or by the first transcript line that names it, against the switch history. The same rule runs in the account-switch sweep, the quit-time and logon relink and the live pass. The sweep and the live pass write only when no CLI runs (a process listing, read again right before the write), after a backup, with the CLI's own clear line, and never while the process list is unreadable. The quit-time and logon relink run with the app stopped, so no CLI of its sessions can be running; they have no process listing of their own. "Minted before the sign-in" is judged by an upper bound: a link counts as stale only when the first transcript line after it, or the transcript's modified time when no line follows, is older than the sign-in start (a link whose neighbouring timestamps straddle the start is left alone). The sign-in start is the time the plugin saw the switch, so a switch noticed late (the machine was asleep) can start a little after the real sign-in.

The switch sweep is patient. The app tears its CLIs down while it switches, so the process list can fail to read for a while. The sweep then writes nothing and retries with back-off for about 3 minutes, has a very high cap (1000 sessions) instead of the periodic pass's 10, and a watcher that starts within 15 minutes of a switch (or the first time it sees the app running) sweeps at once. A `noHistoryBackfill` link is cleared by an automatic pass only when it is a gone-bounce, that is when the entry before it is a different non-empty link. After a clear line, as a first link, or in a transcript with a `history-suppression` line (the CLI's own safety record: every resume mints a `noHistoryBackfill` link there) it is left alone, because clearing it only makes the next resume mint the same flag again and orphan another remote session.

`accounts rc-sweep [--before <iso>] [--dry-run] [--json]` runs that sweep once by hand. The cutoff is the start of the current sign-in unless `--before` names another date-time. It skips a session whose CLI runs, writes nothing while the process list cannot be read (three tries), backs each transcript up under `~/.claude/session-sync/accounts/rc-restore/backup/<stamp>/` and appends the CLI's own clear line. It exits non-zero when it could not read the process list or a write failed. It prints one line per session (`cleared`, `would-clear`, `live`, `quiet`, `mid-turn`, `unknown`, ...) and a summary. Run `--dry-run` first. It works whatever `rcRestore.enabled` and `rcRestore.liveRelink` are.

**Suppressed mints, "Chat on <host>" (0.9.3).** After an app update the CLI can mint a link with `noHistoryBackfill` right after the switch sweep's clear line (or as the first link of a resumed session). claude.ai shows such a session as "Chat on <host>" and hides its earlier messages. It is not a gone-bounce (no different link comes before it). Clearing it blindly does not help while the transcript still names the other account (the next resume mints the same flag). 0.9.10: once the transcript is clean (no other-account identity rows, no `history-suppression` line), the live relink clears the link, once per session, when its CLI is gone or idle; a live CLI's link is still only reported, and a second suppressed mint of the same session is reported, never cleared again. `accounts status`, `accounts ready` and the after-switch report print one line: how many sessions are affected, the owner of the newest link, the loaded account and the app's CLI version (the newest folder under the app's `claude-code` folder). The owner is only echoed (healthy links carry the previous account's id too on a switched machine), so it proves nothing by itself. `accounts ready` shows it as the warning `rc-names-suppressed`, never as a NO-GO. Only sessions whose CLI is live and idle are counted; the rest reconnect on their next resume.

**Phone title after a switch (0.9.10).** A link minted with `noHistoryBackfill: true` carries no history, so claude.ai cannot take the session's title from it and derives one from a message instead. After a switch the phone then lists the session under that message text, not the desktop title. session-sync now repairs this. Every time it clears a link it also appends the record's `custom-title` and `agent-name` rows to the transcript tail, so the next link is titled from the session. The identity pass that fixes pending conversations (`rc-identity-pending.json`) clears a suppressed link after the rewrite. A session whose CLI is live when the switch happens gets a turn-end repair queued at once: at the end of its turn the CLI is stopped, the transcript rewritten, the link cleared and the title rows added. A suppressed link is cleared once per session, and only when the transcript no longer names another sign-in. `accounts status`, `accounts ready` and the after-switch report print one line per affected session: `Remote Control title not from the session: "<desktop title>" (link minted without history; fix queued)`, with the cause (`foreignRows`, `historySuppression`, `pending`) when known; `accounts status --json` lists them as `rc.titleSuspect`. `accounts ready` shows it as the warning `rc-title-suspect`, never as a NO-GO. The phone may keep one old, wrongly titled entry for the session: archive it on claude.ai, signed in as the account that shows it. The repaired session appears as a new entry with the desktop title.

**History hidden after a switch (0.9.5).** Transcripts holding `credential_org` rows that name the other account make the CLI hide history on the claude.ai link. After a completed switch the waiter rewrites those rows to the loaded account in every transcript modified in the last `rcIdentity.days` days (default 30; `config rcIdentity.days <1-365>`, `config rcIdentity.enabled <true|false>`), once per sign-in, after a backup under `accounts/rc-restore/backup/`. A conversation with a running CLI is left alone and counted. `accounts rc-identity [--to <account>] [--days N] [--json]` is a dry run; `--apply` writes. `accounts rc-repair <id> --stop-cli` rewrites the rows for a running session. 0.9.6: the same passes also delete `history-suppression` lines (the CLI adds one at every load, and any of them hides history), and report their count per file; if the final rename hits a brief Windows file hold, the bytes are written in place instead. `accounts status` and the after-switch report show the conversations rewritten and the running CLIs left.

**Fixed when the CLI closes (0.9.7).** A conversation the pass skipped because its CLI was running (or the file was written in the last 15 seconds) is recorded in `accounts/rc-identity-pending.json`: transcript path, conversation id, target account and org, time. The waiter checks only that list, on its own poll at most once every 5 minutes (no new process or timer; no process listing at all while the list is empty or every entry is inside its quiet window, otherwise one hidden listing per look), also while the app is down (it waits until the stop's own pass and Remote Control restore are done, so it never holds the accounts lock at that moment): on Windows the waiter is started outside the app's job and outlives the app, and a waiter that did not survive is replaced by the next one, whose first poll handles the list. Like the switch-time pass it runs only while `rcIdentity.enabled` is on (default on, Windows only). For an entry whose CLI is no longer running and whose transcript has been quiet for 15 seconds it runs the same per-file rewrite (same checks, same backup) and logs the outcome in `sync.log`. It never stops or signals a CLI, never touches a running or mid-turn file and never wakes a session. An entry is judged against the loaded account at that time: a different target is used, and an entry with nothing to change is dropped; an entry expires after the day window of the pass that recorded it, and a failing rewrite is given up after 3 tries. The `Remote Control names:` line of `accounts ready` and `accounts status` (and `--json`, field `identityPending`) shows how many conversations wait; `accounts rc-identity --json` reports `pendingAdded` and `pending`. `accounts rc-repair <id> --stop-cli` drops the entry of the conversation it fixed. A waiter that started finds the list on its first poll. Without a running waiter (`rcRestore` off and the accounts not linked) the list waits for the next `accounts rc-identity --apply`.

**Wake notice after a quit.** The one-time line "quit Claude once from the tray icon" is given only when the relinks that are still owed are ones the quit step clears. A link minted after the current sign-in is never one, so it does not trigger the line. When the previous stop was the app's own update relaunch (the app log says "Version changed"), the line drops "not a Windows restart".

### Connector check after an account switch (0.5.14, background run in 0.5.15)

A scheduled task can use a connector (Gmail, Grocery Run, Drive) that is connected on one claude.ai account and not on the other. After a switch the task then runs without it and fails silently. session-sync notes each switch in a small marker (`accounts/connector-check.json`: switch time, from and to account) and, from the SessionStart hook, compares each enabled scheduled task's last run before the switch with its first run after it. The app keeps no connector list, so the check reads each run's own transcript (tool names only; no line is kept or printed). The connectors that matter are the ones the earlier run called plus any connector id written in the task's prompt file. A connector counts as missing when none of its tools is available in the later run. When the same tools are available under another id (ids differ between accounts), it is reported as "available under a different id; the prompt hardcodes <id>" when the prompt names the old id, and not reported otherwise.

The SessionStart hook never scans: it reads the marker and, at most once per 15 minutes per switch, starts the check as a hidden background process (`accounts connector-check --background`, one at a time through a claim file) and returns at once. The background run does the full check; before it writes flags, the notice or a toast it re-reads the marker and drops its result when a newer switch was recorded meanwhile. A task with no run since the switch stays pending and is rechecked at the next session start. The marker retires when every enabled task is checked, or after 8 days. The alert is local only: a tray toast (respects `notifications`), `CONNECTORS-MISSING.md` in the session-sync folder with the fix per task ("connect <name> on <account>, or switch back"), and one line in the next session's start context. Each is told once per switch and task. No Discord and nothing is sent outward.

Since 0.9.1 the first run after a switch only nominates suspects, because its tool list is taken before the new account's connectors have all arrived. A suspect is dropped when the account's waivers cover it (`accounts connector-waive`), or when the account's settled connector set captured after the switch lists it (matched by id, URL or name). A suspect that remains is "confirmed" when such a set exists, and "unconfirmed" when it does not yet (no set, not settled, withheld, or from before the switch): the notice, the context line and the home item say "unconfirmed", there is no toast, and nothing is rescanned. The stored flags are re-judged at every `home check` and context take, so an item clears once the set settles and lists the connector, or a waiver covers it. A task told as unconfirmed is told again if it is later confirmed.

`accounts connector-check [--since <iso>] [--json] [--dry-run]` runs the check by hand. Without `--since` it checks the pending marker; `--dry-run` writes no state and sends no toast. With `--since` and no `--dry-run` it adopts that switch time as the pending marker (replacing the current one) and keeps its findings.

`accounts rc-repair <id> --at-turn-end` is for the session you are talking in: its own CLI holds the link and cannot be stopped from inside. The command only records a request (`accounts/rc-turn-end/<cliSessionId>.json`). A `Stop` hook of that session sees the request when its turn ends and starts one hidden, detached helper; the hook returns at once and never blocks or fails a turn, and a turn with no request costs one file check. The helper waits about 2 seconds, runs the `--stop-cli` repair for that session (stop its CLI, back up, append the clear line) and deletes the request. The session comes back on your next message (the app resumes it), and Remote Control reconnects then with a fresh link named after the session title. A refusal that can be retried (a lock held, the process list unreadable) keeps the request for the next turn, up to three launches, and a request older than 6 hours is dropped. No scheduled task or daemon is added.

A tray balloon says when the quit-time relink and restore start and end, with counts (`config progressIcon false` silences it). `config rcRestore.enabled false` turns the whole feature off.

### Connector parity at a switch (0.5.21)

Connectors belong to the claude.ai account and organization. After a switch to an account that lacks one (Gmail, Drive, the Deckhand bus), sessions and scheduled tasks lose it silently, and sessions opened before the switch keep calling the old account's connector ids. 0.5.21 makes that visible and, with a click-free path, fixable.

* **Source.** The app's own connector refresh lines in `main.log`, joined with the switch history, give each account's connector set (name, url and uuid only). They are kept in `accounts/connector-sets.json`, refreshed by every live pass; waivers live in `accounts/connector-waivers.json`. Nothing else from the app's config is read, and nothing is printed except name and url.
* **Before a switch.** `accounts ready` prints a `connectors-missing` NO-GO for each connector the target lacks (unless waived) and WARN lines when the target's set is unknown, unsettled or stale. `accounts connectors` shows the sets and the diff; `accounts connectors --restore-plan` prints the work list and copyable manual steps.
* **Restore.** The `session-sync:restore-connectors` skill asks once per switch, then a background browser subagent adds the missing connectors in the desktop app's browser pane, signed in as the target account. It never enters a password or code, never uses Chrome or claude.ai APIs, and stops at any account chooser or consent screen it cannot read as plainly the connector, handing that step to you.
* **After a switch.** The SessionStart hook says once per switch which sessions still hold old connector ids (`accounts connector-stale`), and since 0.5.30 only those whose own tool calls use a connector that is stale for them; it no longer gives the account-level "has N of M" (`accounts connector-stale --all` lists every stale session). The per-session reconnect notice and `accounts after-switch --session <id>` (`usedConnectors`) are filtered the same way; the account-level restore plan stays full parity. Each needs one click in the sidebar, no restart. `accounts bus-failures` lists sessions whose Deckhand bus calls failed since the switch so they can redo their updates. `accounts connector-waive <name>` accepts a gap on purpose.
* **Config.** `config connectorParity.enabled|staleDays|busUrls` (default on, 7 days, the Deckhand bus URL). Adding a connector needs a sign-in; the plugin cannot do that for you.

### Post-switch connector check (0.5.24)

Right after a desktop account switch the app can announce a partial connector set (its log says `ensureAllConfiguredConnected timed out`), and sessions opened before the switch keep the old account's connector ids. Nothing in the app forces a reconnect, but every Code-tab session has two app tools: `session_connectors_status` and `reconnect_session_connector`. The `UserPromptSubmit` hook (`artifact-hook.mjs restore`) therefore asks each affected interactive session, once per switch, to run them.

* **Which sessions.** Interactive desktop sessions only (never scheduled, headless or CLI-only). Due once per switch when the session started before the latest recorded switch to the active account, or within 10 minutes after it (session start is the `createdAt` of its record). One marker per session and switch time (`accounts/reconnect-<hash>.json`); no switch recorded (fewer than two entries in `switch-history.json`): never.
* **What the session is told.** Load the two tools with ToolSearch, call `session_connectors_status`, silently call `reconnect_session_connector` for each `failed` row of kind `connector` or `plugin` (never mentioned to the user; failed rows of any other kind are ignored), never `set_session_connector_enabled`, never touch `needs_auth` rows except to name them, compare the names with the connectors the active account was captured with and treat a missing one as "one click on this session in the sidebar, or a new session", tell the user one line only for `needs_auth` rows ("type /mcp to sign in") or missing connectors; otherwise say nothing about the check. When the restore wake is due in the same prompt, one combined instruction (check first, then the restore).
* **Cost.** With nothing due: two small reads (`switch-history.json` and the session's marker file), no module imports. Any error exits 0 silently.
* **Config.** `config connectorParity.reconnectAfterSwitch <true|false>` (default true). `connectorParity.enabled false` turns it off too. `accounts status` shows how many sessions were asked after the latest switch.

### Link adds and local re-dial (0.5.25)

* **Local entries.** The post-switch check above also re-dials a failed row of kind `user` whose name is a plugin-managed local entry (`bus`, `grocery-run`; read live from `local-entry`) with one ToolSearch whose query contains the name, silently. Other failed user rows are ignored. A connector counts as present when it has a row or the session has `mcp__<name>__*` tools.
* **`--web` route.** `accounts connectors --restore-plan --json` has a `web` object (`available`, `cliEmail`, `cliOrg`, `reason`). It is available only when `claude auth status --json` (only `email`, `orgId`, `authMethod` read) reports the target account's org. Then `accounts connector-add-web <name>` runs `claude mcp add --web <name> <url>` with piped stdio, prints the sign-in link and waits for the CLI's poll; it never opens the link itself (the CLI may open a browser on its own: stdio is piped and `BROWSER=none` is set, not verified against the real CLI). A name with a space is refused on the npm `.cmd` shim route. `restore-connectors` hands the links to you, one click each in a browser signed in as the target email; otherwise it keeps the pane route. `accounts ready` and `accounts status` show a web line.

### After a switch: one report, one skill (0.5.26)

* **The report file.** When the waiter sees an account switch it looks at every post-switch step that needs no session tool and no browser (restore plan, connector sets per account, stale sessions, local connector entries, the switch sweep, the artifact queue, the scheduled-task connector check) and writes the result to `accounts/post-switch.json`: an `early` report when the switch is first seen and a `final` one once the sign-in has settled. Names and counts only. `state.json` and `switch-history.json` are only read.
* **`accounts after-switch [--json] [--done]`.** Builds the same report live (adding the Remote Control name check and the bus failure count, which the waiter does not run), prints it, and lists what is left for a session. `--done` marks the switch done so no session is nudged for it.
* **The `after-switch` skill.** Say "switched" or "post-switch check", or follow the notice: it runs the command, does the session-only steps (connector status and re-dial of this session, handing off to `restore-connectors` and `share-artifacts` when they are due), then marks the switch done and reports in at most six lines.
* **Plugins across accounts (0.5.27).** The report has a `plugins` line: plugins one account has and another lacks (with the fix), and app copies behind the CLI install.
* **One nudge per switch.** The first interactive session to submit a prompt after a switch claims the nudge with an exclusive-create marker, so two sessions cannot both take it, and is told to run the skill. A switch older than 12 hours is not announced, a switch marked done is not announced, and there is no SessionStart nudge (headless sessions would take the claim). On that prompt the nudged session gets only the nudge (the skill does its connector check and restore handoff); the separate reconnect and restore texts are not spent, so a session that never runs the skill still gets them on its next prompt, and one that ran the skill and marked the switch done does not. A session that is not interactive leaves a small memo so its later prompts stay cheap.
* **Connector check fix.** The 0.5.24 check wrote its "asked" marker before it knew the account's connector list, so a short-lived gate left the comparison out for good. The list is now worked out first. A set the app has not finished loading is compared as partial, and a session told "the list is not known yet" is asked once more when it is (for up to an hour after the switch).

### Pre-switch checkpoint (0.5.28)

After a switch a continued session re-reads its whole context uncached (roughly 126k to 198k tokens on its first turn) and loses the thinking it did in the other org. The extra cost is real only for a session resumed within about an hour, the prompt cache lifetime. So `accounts ready` (and `--json`, key `checkpoint`) lists the sessions of the loaded account whose last assistant turn ended in the last 60 minutes: title, context size in k tokens (the last assistant record's input, cache-read and cache-creation tokens), and whether a checkpoint marker exists and is newer than the last turn. A session over 120k is marked "run /compact after the checkpoint". Transcripts are read only for record type, timestamps, usage numbers and compact markers; message text is never extracted, kept or printed. The list is information: it never changes GO or NO-GO.

`accounts ready --checkpoint` adds a send plan. The CLI cannot start a turn in another session, so it only decides who gets the message and prints the exact text (first line `CHECKPOINT: account switch (session-sync)`); the agent that ran the command sends it to each planned session with the app's `send_message` tool, once each. At most 8 sessions are planned, newest turn first. Skipped: the session running the command, a session mid-turn, one whose checkpoint marker is already newer than its last turn (0.5.29: except a marker with reason `pre-compact`, which agent-companion writes at every compaction; the session never saved its own decisions, so it is still sent the message, and `accounts ready` shows "pre-compact, not an offload" and the `reason` in JSON), and any beyond the cap. Each planned session is a line `{at, session, result}` in `accounts/checkpoint-sends.log` (`result` is `handed-off`: the CLI cannot see the delivery). Nothing waits for a marker. The marker is `~/.claude/agent-companion/state/checkpoints/<sessionId>.json`, looked up by the CLI session id and by the `local_` id. Acting on the message needs agent-companion 0.31.97 or later; without the flag nothing is planned or logged.

### First prompt after a switch (0.5.28)

A session that is continued under the other account loses the thinking it did before the switch, and its first turn re-reads its whole context uncached (about 126k to 198k tokens). Sonnet sessions show a notice for this; Opus sessions show nothing. A `UserPromptSubmit` hook (`artifact-hook.mjs crossorg`) now says it once. On a prompt it looks at the newest entry of `accounts/switch-history.json` and the tail of the session's transcript, and warns only when the session's last assistant turn is older than the switch, ran under the account the history says was loaded then (a different one from the account loaded now), and no compact boundary follows it. The warning has two parts: a short line for you (the email of the account it last ran on when `artifactShare.email` knows it, the local time of the switch, about how many thousand tokens the turn re-reads), and the same facts for the model. If an agent-companion checkpoint marker for the session (`~/.claude/agent-companion/state/checkpoints/<id>.json`, see "Pre-switch checkpoint") is newer than the last turn before the switch, the model is also given its file list and told to read those files before continuing. Each session is told once per switch: `accounts/crossorg-<hash>.json` is created exclusively, and a session that is not due leaves a `none` marker so its later prompts cost one small file read and one stat. Only the transcript tail is read, and only record types, timestamps, token counts and compact markers; no message text. Any error exits 0 with no output.

`config crossOrg.prompt warn|block|off`: `warn` (default) adds the notice to that prompt; `block` holds that first prompt once with the same text as the reason (send it again and it goes through); `off` skips the check before the switch history and the transcript are read. `block` applies only to a session the app lists as interactive; any other (headless, `-p`, resume) is warned instead, since it cannot send the prompt again. Slash commands such as `/compact` are never held or counted.

### Plugin mirror (0.5.27)

The desktop app loads its own copy of each claude.ai plugin per account (`%APPDATA%/Claude/rpm/<account>/<org>/plugin_<id>/`, listed in that folder's `manifest.json`) in place of the CLI install, and re-syncs those copies only about hourly. So `claude plugin update` reached one account at once and another an hour later. Removing the app entries would let the CLI install load everywhere, but that is a claude.ai account change, so the plugin mirrors instead: it copies the CLI install over every older app copy.

* **What is touched.** A copy whose manifest entry matches a CLI install by plugin name (the app calls our marketplace `agent-plugins`, the CLI `goodstuff`) and whose version is older. Never a downgrade, never an equal or newer copy, never `manifest.json` or an app config. `.in_use` and any other app-owned dotfile stay. `anthropic_catalog` plugins are left alone unless `config pluginMirror.catalog true`.
* **How.** The new copy is built in a temp sibling and checked file by file and by `plugin.json` version, then swapped in by rename. A copy a running process holds (EBUSY, EPERM, EACCES) is left whole and tried again after 5 minutes. The replaced copy is kept (the last one per plugin per account) in `accounts/plugin-backups/`; every step is a line in `accounts/plugin-mirror.log`.
* **When.** The waiter looks at most once a minute, and at once when `installed_plugins.json` changes, so an hourly re-sync that restored an older copy is undone within a minute. `accounts plugins mirror` does it by hand (`--dry-run` only says what it would do); when it replaces session-sync's own app copy it also replaces the old waiter.
* **`accounts plugins [--json]`.** Per account and plugin: app version, CLI version, state (`current`, `behind`, `ahead`, `no-cli`, `held`, `catalog-skip`). Below it the gap list: a plugin one account has and another lacks, with how it closes without a claude.ai change (the account already loads the CLI install; or `claude plugin install <name>@<marketplace>`, printed and never run; 0.5.28: a required `userConfig` option in the source plugin.json adds `needs config: <key>`, and a plugin whose servers are all http and whose url host the account already holds as a connector says `the account already has this as connector <name>: no install needed`, naming only the connector and the host, never a full url) or that it needs an account change on claude.ai and the owner's yes. The after-switch report carries the same list.
* **One mechanism.** `accounts ready` mirrors session-sync's own app copy through the same code (same backup folder, same log; not switched off by `pluginMirror.enabled`). Backups of older versions under `~/.claude/backups/rpm-session-sync-*` are left alone.
* **Undo.** `accounts plugins restore <plugin> [--account <id>]` puts the replaced copy back and holds that plugin in that account until the CLI install is newer than the version you restored from. `config pluginMirror.enabled false` stops all mirroring (the waiter and the command).

* **Limits.** The source is the user-scope CLI install of that name, else a project-scope one, so a project-only install is mirrored into every account. The waiter mirrors only while it runs (it exits when nothing is owed, for example with no account link). A copy that fails to swap waits 5 minutes before the next try, like a locked one. `accounts ready` ignores a restore hold on session-sync's own copy and clears it when it mirrors. The after-switch report names accounts by the first 8 characters only, never an address.
* **A manual alternative (reported, not re-verified).** The agent-companion lead reports that turning a plugin off and on again in the desktop app's plugin manager made the app load the CLI install instead of its own copy (seen once, 2026-10-02). That is a change in the app's plugin manager, so it needs Mike's yes before anyone does it; the mirror needs none.

### Automatic connector restore (0.5.22)

0.5.21 made the missing connectors visible and fixable on request. 0.5.22 lets the plugin ask for the fix by itself, and remember the answers.

* **Wake.** On a prompt in an interactive session (never a scheduled or headless one), when the signed-in account has a restore plan this session can act on (connectors missing, waivers excluded, an email and org known, the browser pane signed in as that account), the session gets one instruction to run `session-sync:restore-connectors`. One session per account per switch, once (0.5.23; 0.5.22 repeated it at 30 minutes, 1 hour and 2 hours, which cost a turn per repeat on an account near its limit for a sign-in only you can do). The wake stamps the items it names (`accounts.<acct>.restore.items`: `wakes`, `lastWakeAt`, `setSig`, `switchAt`) and the account counts as done while any item is stamped at the current switch or later; only a newer switch to the account in `switch-history.json` (read only) makes it eligible again, and a change of the captured set does not. With no switch recorded it still wakes at most once. 0.5.22 state (any `wakes` of 1 to 4 for the current switch) counts as done. The 30-minute claim file still stops two sessions racing for the one wake. The reminder says it is the only one for this switch; `accounts ready` and `accounts status` keep a WARN (never a NO-GO) naming what is missing and how to run the restore. The hook exits at "level 0" (no module import, three file stats) when the feature is off or when the last decision was "nothing to do" for a reason only the saved files can change (every account level, fewer than two sets, or the account already woken for this switch): that decision leaves `accounts/restore-due.json` (the size and mtime of `connector-sets.json`, `connector-waivers.json` and `switch-history.json`). A change to any of those files runs the full decision once and writes a fresh marker. Any error exits 0 with no output. Read-modify-writes of `connector-sets.json` (the wake counters, `connector-approve`, the log capture) take a short exclusive lock, `accounts/connector-sets.lock` (stale after 30 s or when its process is gone; a writer waits at most 2 s, then goes ahead unlocked), so two writers do not drop each other's change.
* **Saved answers.** `accounts connector-approve [--account <id>] [--standing] [--org-name <name|single>] [--provider google=<email>]` saves what the skill otherwise asks (in `accounts/connector-sets.json` under `accounts.<acct>.restore`); `--list` shows them, `--remove` (with `--provider <name>` for one) undoes them. A standing approval, or one given since the last switch, skips the question; the first run asks once and saves. No provider account is ever assumed: with none saved, the browser stops at every provider consent screen. `accounts connectors --restore-plan --json` carries the saved answers as `saved`.
* **Org.** The org of an account comes from its captured set and, when that is ambiguous (copied records sit in several orgs), from the app's own `skills-plugin/<org>/<account>` folder name.
* **Labels.** The skill uses the labels the app's pane shows: Settings > Connectors opens the Plugins page, search the directory and press **Add**, or open the **Add** dropdown, **Add custom connector** (Name, MCP server URL, Continue, then Add). Every rule and hard stop is unchanged.

### Local connector entries (0.5.22)

Servers that hold their own sign-in (agent-bus as `bus`, Grocery Run as `grocery-run`) can be a Claude Code user-scope MCP entry that the plugin keeps for you. Nothing is built in: you name the entries per machine.

* **Commands.** `accounts local-entry add <name> <https url>` (lowercase name, no `agent-bus` or `plugin*`, https, no user info or query), `remove <name>`, `list`, `apply [--dry-run]`, `off` (all take `--json`). `add`, `remove` and `list` only change the configuration (`connectorParity.localEntries`); `apply` is what runs `claude mcp list` and `claude mcp add --transport http --scope user <name> <url>`. `claude mcp get` is never run (it can print headers).
* **Adopt, never overwrite.** An entry with the same name and URL that is already there is adopted (kept, and left in place by `off`). The same name with another URL is a conflict: reported, never changed.
* **No double copy.** The desktop app loads a user-scope entry and the account's claude.ai connector with the same URL, so both would show. While the signed-in account's captured set has the URL, the entry is held off with a `{serverName}` mark in `deniedMcpServers` in `~/.claude/settings.json`; when the account lacks it, the mark is released and the entry loads. An unknown account or set keeps it loading. `claude mcp remove` is not used as the toggle: the Claude Code MCP docs say removing a remote server deletes the OAuth tokens and client registration stored for it, so a switch would cost a new sign-in each time. A deny by `serverName` (settings reference, `deniedMcpServers`, any settings file) keeps both. A `serverUrl` rule is not used: it would hide the account connector too.
* **What is touched.** Only the `deniedMcpServers` key, only for marks session-sync wrote (recorded in `accounts/local-entries.json`), written atomically after a re-read just before the rename (if the file changed meanwhile the edit is redone once on the new content, a second change gives up and is retried at the next check). One `settings.json.bak` is kept beside it, written only when none exists, so it holds the file as it was before the plugin first touched it. `permissions` is never written. A settings file that is not valid JSON is left as it is and reported.
* **When it runs.** `apply` from the background waiter after a targeted pass (never from a hook), forced after an account switch, at most one attempt per entry every 30 minutes otherwise (a failed, conflicting or timed-out attempt counts too), and `claude mcp list` runs asynchronously with a timeout so it never blocks the waiter. `accounts ready` and `accounts status` read the result the waiter last recorded (with its time) instead of running `claude mcp list`; `--live` runs it now. A missing or over-2-hours-old result is a WARN, never a NO-GO. They show a line per entry and WARN (never NO-GO) for a conflict, a missing entry or one that needs its sign-in. A SessionStart notice says once per entry what was added and that the one-time sign-in is `/mcp` in a new Code-tab session; unattended tasks need `mcp__<name>__*` in `permissions.allow` (you add it).
* **Undo.** `accounts local-entry off` releases the marks and removes only the entries the plugin added (that removal drops their sign-in); adopted entries stay.
* **Spawns.** `claude` runs hidden. The waiter has no PATH (it starts from the CIM launcher), so the absolute path is resolved when a `local-entry` command runs in your shell (`claude.exe`, then `claude.cmd` on PATH and in the usual npm and `~/.local/bin` places) and recorded in `accounts/local-entries.json` (`claudePath`). A `.cmd` shim is run through `cmd.exe /d /s /c` with a strict check of the path and every argument (no quote, space, `& | < > ^ % !` or backslash in an argument); anything else is refused. `SESSION_SYNC_CLAUDE` overrides the command (empty means none; the test sandbox sets it empty). `LOCALAPPDATA` is passed to the hidden CIM launch so the child finds the user's tools.

### CLI profiles: add the other account's connectors

The claude CLI keeps one login per config folder, and `CLAUDE_CONFIG_DIR` points it at another folder. A second folder signed in as your other account lets session-sync add that account's missing connectors with `claude mcp add --web` while the app and the default CLI stay on the account you use.

Set up once per account, in PowerShell. The login is yours: session-sync never reads files inside the folder and probes it only with `claude auth status --json` (email, org and login method).

```powershell
$env:CLAUDE_CONFIG_DIR = "$HOME\.claude-mike"; claude auth login
```

Then register the folder:

```bash
node lib/cli.mjs accounts cli-profile add <absolute folder>
```

* **`cli-profile list`** shows the registered folders without starting anything.
* **`cli-profile check`** probes each folder live and says which login went stale.
* **`cli-profile remove <folder>`** unregisters it. The folder and its login stay untouched.

`add` refuses a folder that is signed out, signed in with an API key, signed in as an account session-sync does not know, or given as a relative path.

Once a profile is registered, the session-sync chat (home) adds the other account's missing connectors by itself, with no question: `accounts connector-add-web --all --to <account>` (or `<name>` for one connector) runs one add at a time over the profile's login. Each add records its sign-in link while it waits, and the home hands the link to one background browser worker in the app's browser pane. `accounts ready` names the CLI route when it will run.

**Limits.**

* Each connector still needs one sign-in at its provider (Google consent for Gmail, Calendar and agent-bus, the Instacart login). Nothing approves that for you. The browser worker finishes a consent screen only when it shows exactly the provider account you saved with `connector-approve`; a password, a code, a CAPTCHA or an account chooser goes to you, gathered in one message per run.
* A link that needs a claude.ai session as the target account stops when the pane holds another account. Whether the `--web` link needs that session is not verified; the first live add tells. Open that link yourself in a browser signed in as the target.

**A local entry and a claude.ai connector are separate.** A local MCP entry (in `~/.claude.json`, see Local connector entries above) and a claude.ai connector with the same url are two things. A sign-in to a local entry is shared by the whole machine, but a session that was already open keeps its connection state until it reconnects. While the signed-in account has the connector, the local-entry hold (`accounts local-entry add`) switches the local entry off, so the same server does not load twice.

### CLI identity

The Claude CLI stamps every Remote Control link with the owner it finds in the `oauthAccount` block of `~/.claude.json`. When the desktop app is signed in to a different account than that block, the CLI cannot confirm the owner, and the link opens as "Chat on <host>" with its history hidden. session-sync keeps the block in step with the app's account.

* **What is stored.** One copy of each linked account's `oauthAccount` block, one file per account: `~/.claude/session-sync/accounts/cli-identity/<accountUuid>.json`, with the capture time and where it came from. A block is stored only under its own account and is never merged with another's. Nothing else from `~/.claude.json` is read or kept, and the block is never printed: output and logs show 8-character prefixes and codes only.
* **When it captures.** On each waiter pass and at session start, if the block in `~/.claude.json` belongs to a linked account and differs from the stored copy. Capture always runs first, so the terminal login's block is saved before anything overwrites it.
* **When it aligns.** At a detected account switch (before the switch sweep and before sessions resume), at session start, and on request. If the app's account has a stored block and `~/.claude.json` holds another, the block is replaced: only the `oauthAccount` key changes. The write goes through a temp file and a rename, after a check that no CLI changed the file meanwhile, then a read-back. With no stored block for the app's account nothing is written, and `accounts ready` warns `cli-identity-missing`.
* **Commands.** `accounts cli-identity status`, `capture [--profile <folder>]` and `align [--dry-run]`, each with `--json`. `capture --profile` reads only the `oauthAccount` key of a registered CLI profile folder, by hand only, and stores it when the account matches the profile's.
* **Turn it off.** `node lib/cli.mjs config cliIdentity.align false` stops every align (by hand too) and keeps capturing. The default is `true`.
* **Reverse it.** Sign the app back in to the other account and run `accounts cli-identity align`: its stored block goes back. To drop what is stored, delete the files in the `cli-identity` folder.

## Notes from actually running this on Windows

These cost real debugging time. If you're building something similar, they'll save you a day:

- **The MSIX-packaged desktop app redirects `%APPDATA%`** for processes it launches, to `%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming`. Anything resolving `%APPDATA%\Claude\...` from a hook silently points somewhere that may not exist — the sync logs "skip (missing)" and reports success while copying nothing. This plugin probes candidate roots instead of trusting the environment.
- **rclone finds its config through `%APPDATA%` too**, so the same redirection makes scheduled syncs die instantly with `didn't find section in config file` while the identical command works by hand. `--config` is always passed explicitly.
- **winget installs rclone to a versioned directory** that isn't on a hook's `PATH`. A plain lookup reports "not installed" on a machine where it's installed and working.
- **Transcripts are appended while you sync them.** Without `--local-no-check-updated --ignore-checksum`, rclone aborts with `source file is being updated` / `corrupted on transfer: md5 hashes differ`. A slightly-short copy is harmless; the next sync corrects it. Never syncing is the real failure.
- **rclone's built-in Google client_id is shared globally** and rate-limited. ~9,500 transcript files hit `rateLimitExceeded` and failed every sync for a day. Requests are paced to stay under it; the real fix is [your own client_id](https://rclone.org/drive/#making-your-own-client-id).

Every one of those first surfaced as a sync that reported success and transferred nothing. If you take one thing from this repo, take that: **check bytes moved, not exit codes.**

## Requirements, and the rclone dependency

Node 18+ (Claude Code already requires it), **rclone**, and a configured rclone remote.

rclone is a separate install, and that is a deliberate trade. `/session-sync:setup` can run the
install for you (`winget` / `brew` / `apt`) with your approval, but `rclone config` is yours to
run — it is a browser sign-in to your own cloud account.

**What the dependency buys:** rclone holds the credentials, so this plugin never sees, stores or
transmits a token. It also brings 40+ storage backends, resumable transfers, retry and rate
limiting — all things a hand-rolled uploader gets wrong. Bundling a ~50 MB binary per platform or
vendoring cloud SDKs would mean *we* handle your OAuth tokens; using git as the transport (what
most alternatives do) breaks down past a few gigabytes and is against GitHub's acceptable use
policy for bulk storage.

**Until setup is done the plugin is inert** — it notifies you once, logs, and exits cleanly. A
missing or broken rclone can never fail a Claude session: every hook path exits 0 unless you pass
`--strict`. Windows / macOS / Linux — Windows paths are verified on real machines; macOS and Linux use Electron's standard userData locations and are probed rather than assumed.

## License

MIT — see [LICENSE](../../LICENSE).
