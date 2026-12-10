---
description: Share Code-tab conversations, local scheduled tasks and app settings between several claude.ai accounts signed into the Claude desktop app on one machine. Use when the user wants to share conversations between accounts, has a second claude.ai account, switched accounts and lost their sessions, or asks what link, unlink, rollback or the accountLink setting do. Also use it for a random Remote Control name (for example old-guy-2-lovely-thimble) on a session whose Claude process is running, or when the user says RC name wrong.
---

# Link conversations across claude.ai accounts

The desktop app keeps Code-tab conversations **per account**. After you switch to a second claude.ai account the sidebar shows only that account's conversations, and the old ones are still on disk, invisible. This skill links the accounts on this machine so every conversation shows in all of them.

Work through the steps in order. **Stop and tell the user** at the first command that fails or is refused. Never print credentials, tokens or `rclone.conf`, and never edit the plugin's `state.json` or the app's folders by hand.

All commands below use this prefix; `--json` on any of them prints the same facts as an object:

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts <command>
```

Exit codes: `0` ok, `1` failed, `2` bad arguments, `3` refused (the app is running, nothing is linked, nothing to roll back).

## 1. See what is on this machine

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts status
```

Read it back to the user in plain words:

- **Accounts** - the 8-character ids, `*` marks the one signed in now. Fewer than two accounts means there is nothing to link; say so and stop.
- **Pairs** - `pending` means nobody has answered yet.
- **Linked / Conversations** - how many conversations, how many are `split` (two accounts saved different copies since the last pass; the next pass fixes it) or `missing` a name.
- **App** - `running` or `stopped`. The first link needs it stopped.
- **Owed / Waiter** - work waiting for the app to stop, and whether a background waiter is armed for it.
- **Account switch / conversations** - once linked, a switch between accounts needs nothing from the user. `Account switch` says who is signed in and, for a few seconds after a switch, which folder is being left alone. A line `Conversation <id> was continued from an older copy` is a case the plugin already resolved (the newest version is kept everywhere, the older one is in `rectify-backups`); report it, do not ask the user to do anything. A line `Conversation <id> is still running in <account>` means a direct switch with a conversation open: it keeps working in the account it started in and shows as an idle copy in the other; suggest finishing it before switching straight between accounts, nothing more.
- **Tasks due a catch-up** - local scheduled tasks that will run once when the app next loads. Warn the user before the first link: linking can make tasks the other account had missed run once.
- **Skipped at the usage limit** - tasks the app skipped because an account hit its limit and that have not run since. "Made up once when the app next loads" needs nothing (the app's own missed-run scan fires the latest slot once, however many runs were skipped; a one-shot is kept). "Will not be made up" means the run state is already past the skipped slot: tell the user, who can run that task by hand. Detection only; session-sync never rewinds run times.
- **Connectors, artifacts, plugins missing** - the claude.ai-only list for step 6.

## 2. Explain what is shared and what is not

Say this before asking for a yes:

**Shared across the linked accounts** (each account keeps working from its own folder; the plugin keeps the folders in step):
- every Code-tab conversation, so any of them can be continued from either account;
- local scheduled tasks, with run history kept in step so nothing runs twice (the loaded account's file gets only the newer run times, by a re-read, atomic write that leaves it untouched when nothing changes; its task definitions wait for the full pass);
- per-account settings: the task backlog, presets, UI and permission preferences, tool toggles, Remote Control folder preferences;
- Cowork memory.

**Stays with each account** (the plugin cannot move it):
- the app's sign-in and this device's identity;
- cloud sessions, cloud routines, projects, chats, artifacts and connectors: claude.ai keeps these with the account that made them;
- server-side bridge and Remote Control state, and plugins installed from the server.

Two honest limits: a conversation continued from the second account exists as two copies until the next pass (every SessionStart, before every push, after every pull), then the newest wins and the older copy is kept in a backup folder. Nothing is ever erased; displaced files are copied aside first. Delete, memory, tasks and settings backups are never erased; only the backups of replaced conversation copies are pruned, after 14 days. While Claude runs, a copy saved by a parked session is held and not overwritten; the plugin records the inode of its own links (`accounts/own-links.json`) so they are not taken for a parked session's. A conflict is reported only when another copy holds work the winner was continued from lacks, not for an older save. To see what a pass would change without writing anything, run `accounts rectify --dry-run --json`.

## 3. Link

Ask the user plainly whether to share conversations between these accounts. On yes:

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts answer yes
```

- **Claude is stopped**: the link runs now (a verified backup first, then the link).
- **Claude is running**: the link is armed and runs when the app exits. Lead with this one line: **Restart Claude to sync your accounts: quit Claude from the tray icon or app menu and the sync starts right away; open Claude again when the notice says it is done.** (Windows: tray icon; macOS: Cmd+Q.) Then the details: closing the window only hides it; the app keeps running. The link starts about 10 to 40 seconds after the last Claude process ends (a full quit can take over a minute) and a notification says when it is done, unless notifications are turned off.

Then, once the user has relaunched Claude:

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts rectify
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts status
```

Expect `Linked: yes`, `0 split`, `0 missing`, and a last pass of `link ok`. The old conversations should now be in the sidebar; suggest the user open one and send a message to confirm.

Related commands: `accounts link` arms the same waiter without answering again; `accounts link --now` runs immediately and is refused (exit 3) while Claude is running.

`accounts answer no` records that the user does not want this; nothing is touched. To stop the question and all automatic action, use the setting:

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" config accountLink off    # ask (default), auto, or off
```

`ask` asks once per account pair, `auto` links without asking, `off` never asks and never touches the per-account folders. The environment variable `CLAUDE_PLUGIN_OPTION_ACCOUNTLINK` overrides the file.

### The whole go-live in one command

This is the route when the user wants the link done end to end. Run it yourself, in this order:

1. Run `accounts status` and tell the user in plain words what will be linked. Ask for a clear yes. Do not run the next command without it.
2. Run:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts go-live --yes --quit-app
   ```

   Add `--no-relaunch` only if the user wants to start Claude themselves. The command records the answer, starts ONE hidden background runner that survives the quit, and returns at once.
3. Tell the user, leading with this one line: **Restart Claude to sync your accounts: quit Claude from the tray icon or app menu, the sync starts right away and Claude reopens by itself when it is done.** Then the details: a small tray icon (Windows; a notification on macOS and Linux) shows the step while it works and says when it is done, and `config progressIcon false` turns that off; there is no time limit and nothing needs to be run again, **this session stops when Claude closes**, and the result is shown at the start of their next session. Mention the log path the command printed.

What the runner does after you are gone: a few seconds later it asks Claude to quit (macOS), waits for it to stop with no time limit (a runner that dies, for example at a reboot, is started again by the next session start; running the command again swaps a waiting runner of an older plugin version for the current one), takes the backup, links, verifies that every folder holds every conversation (0 split, 0 missing), starts Claude again (right after the link is verified or rolled back, and also when the go-live ends in failure after Claude was quit; not with `--no-relaunch`), waits for every copy of session-sync (the app's own and the one terminal sessions run) to be able to link, runs a rectify pass and checks the remote for duplicates. A link or verify failure rolls back by itself. If a copy cannot filter mirrored records yet, push is paused and switched back on once every copy can. The app refreshes its own copies when it starts; a terminal copy needs `claude plugin update session-sync@<marketplace> --scope user`.

Asking Claude to quit works on macOS. On Windows and Linux it is not available (on Windows an outside quit ends the app before its own shutdown has saved everything, so it is not offered). The command then says so: ask the user to quit Claude from the tray icon (Windows) or the app menu. Closing the window only hides it. The runner waits for that.

When the user's next session starts, the plugin adds the result to your context once (status, counts, anything that needs them, the log path). If the runner is still busy it says so. Tell the user the result in one or two plain lines. To follow it yourself: `accounts status` (the `Go-live:` line), or `go-live-result.json` and `go-live.log` in the accounts folder. Running the command again resumes an unfinished go-live.

### After the go-live: the checklist

The link moves what is on this machine. Work through this yourself where you can, and give the user only what needs their hands. Start from `accounts status --all`.

1. **Connectors the other account had.** If the mcp-registry search and suggest tools are available, use them for each connector listed under "Connectors missing" so the user gets Connect buttons. Otherwise name each one and say where to add it (claude.ai, Settings, Connectors).
2. **Custom connectors.** The registry cannot offer these. List each URL for the user to add themselves.
3. **Artifact shares.** List the artifacts under "Artifacts from other accounts" so the user can share them with this account or republish them.
4. **Chat memory, profile and custom instructions.** The user copies these by hand from the other account's settings. Say so once, briefly.
5. **The other account from the terminal.** Run `claude auth status`. If the terminal CLI is signed in as the other account, you can read that account's sessions and routines without switching anything: `claude -p --resume <session id> --allowedTools "Read,Grep,Glob" "<question>"`. Keep the allow-list read-only: never let it edit files or run commands.

Step 6 below covers the rest of the claude.ai-only list.

## 4. Undo: unlink

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts unlink                    # Claude stopped
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts unlink --when-app-exits   # Claude running: quit it from the tray
```

Unlink keeps the newest content of every conversation, leaves each one in the account that first had it, removes the mirrored copies and splits tasks and backlog back by origin. The accounts stop being linked and the pair answers reset to "no". It is the gentle undo.

To link again later after an unlink or a rollback, run `accounts answer yes`: an explicit yes also re-answers pairs set to "no" and links with a fresh backup. The SessionStart hook never asks about a "no" again by itself. Do not edit `state.json`.

## 5. Undo: rollback

Use this when something looks wrong and the user wants the folders as they were before the first link. The app must be stopped.

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts rollback --dry-run   # what it would do
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts rollback
```

It restores the backup taken before the link, keeping task run times at their newest so nothing fires twice (add `--exact` to restore the task files byte for byte instead), puts any conversation created since the backup back in its home folder as a single file, and resets the pairs to "no". It always uses the backup taken before the first link (a safety copy taken when another account joins later is never the target). It holds `accounts.lock` while it runs: exit 3 can also mean a pass is running right now, so wait a minute and run it again. If it stops part way (exit 1), no pass or unlink runs until a rollback has finished: fix the cause and run it again. Exit 3 also means there is no backup to roll back to.

Rollback also brings back what was deleted after the link: a conversation or scheduled task that existed when the backup was taken and was deleted since returns (the tombstones that came later are removed), and a restored task keeps the backup's last run time, so its catch-up can run once. Edits made after the link are reverted too; the newer copies stay in a `pre-rollback-<stamp>` folder in `~/.claude/session-sync/accounts/`.

**If the plugin itself is broken**, the backup folder carries its own copy of the rollback that needs no plugin, only Node. The folder is `~/.claude/session-sync/accounts/backup/<stamp>/` (on Windows `%USERPROFILE%\.claude\session-sync\accounts\backup\<stamp>\`); `accounts status --json` shows the stamp as `backupId`.

```bash
node "<backup folder>/rollback.mjs" --dry-run
node "<backup folder>/rollback.mjs"
```

Before downgrading the plugin to 0.3.0, always unlink or roll back first. 0.3.0 has no push filter and would upload every mirrored copy.

## 6. The claude.ai-only checklist

A link moves what is on this machine. What claude.ai holds server-side needs hand work, and the user is the only one who can do it. Rerun `accounts status --all` and go through the lists it prints (it never shows credentials, ids or query strings):

1. **Connectors** - each one listed under "Connectors missing": add it at claude.ai, Settings, Connectors, while signed into the new account.
2. **Artifacts** - each one listed under "Artifacts from other accounts": share it with this account on claude.ai, or republish it from this account. Do this too for the artifacts that scheduled tasks and routines write to.
3. **Shared data stores** that routines write to (an artifact or data store used as a log or inbox): share them with the second account, or point the routines at one both can reach.
4. **Cloud routines** - they stay with the account that made them; recreate the ones wanted under the new account.
5. **Chat memory** - copy it by hand (claude.ai Settings, memory) from the old account to the new one.
6. **Profile and custom instructions** - copy them by hand.
7. **Project knowledge** - re-upload what the new account needs.
8. **Plugins** - install the ones listed under "Plugins missing".

Mention that the artifact list is capped at the newest 20 unless `--all` is given.

## Before a switch

Run one command: `node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts ready [--to <account>] [--checkpoint] [--json]`. `--to` is an account id or the start of one; without it the target is the account that is not loaded now. It lists every installed copy of the plugin (the CLI cache and each copy the desktop app runs), backs up and mirrors an app copy that is older than the cache (an install changes the cache only, so the app keeps running old code until this is done), replaces a waiter that runs older code than the newest copy, and then prints GO or NO-GO with the reasons. It stays under two minutes (the waiter takeover child runs without the remote check and is capped at 60 s) and needs no hand-reading of counts. `--to=<account>` works as well as `--to <account>`.

* **Checkpoint before a switch (0.5.28).** `ready` also lists the sessions of the loaded account that ended a turn in the last 60 minutes (title, context size in k tokens, checkpoint state; over 120k: run /compact after the checkpoint), and `accounts ready --checkpoint` plans a save-state message for them. The CLI only builds that plan: the agent running it must send the plan's exact message (first line `CHECKPOINT: account switch (session-sync)`) to each planned session with the app's send_message tool (ToolSearch `select:mcp__ccd_session_mgmt__send_message`), once each. Mid-turn and skipped sessions (this one, already checkpointed, beyond the cap of 8) get nothing. Never wait for checkpoint markers before reporting GO or NO-GO: the list and the sends do not change the verdict, and a refused send is only reported. Each planned session is logged in `accounts/checkpoint-sends.log`.

* **GO** (exit 0): the target account's session copies are current, no conversation in the account being parked looks still running (a turn running in the loaded account is not seen by this check), the waiter runs the newest version, and no app copy of the target account is older than the cache. Switch.
* **NO-GO** (exit 1): the reasons say what is missing: copies in the target account that are behind (a pass or the waiter repairs them; run `accounts rectify`, then ask again), a conversation in the parked account that still looks running and whose Claude CLI is running or could not be checked (finish or stop it), a waiter that is not running or not the newest version, or an app copy that could not be updated. Fix the reason and run it again.
* **Stale hold (0.9.2).** The line `WARN held copy of <title> has no running CLI: stale hold, safe to switch` (warning code `held-stale`, `staleHolds` in `--json`) means a conversation in the parked account looked running, but no `claude.exe` runs for it (the process list was read cleanly and none names its CLI session id with `--resume` or `--session-id`). It is information only: it does not change GO or NO-GO, and `ready` releases nothing. If the process list cannot be read, or the record has no CLI session id, the conversation stays a `mid-turn` NO-GO.
* A waiter that is mid-pass holds `accounts.lock`, so the takeover can find it busy. `ready` waits for the lock to clear and retries for up to 45 s (`waiter.takeover` in the JSON reports `attempts` and `waitedMs`). If it is still busy after that, the NO-GO says to rerun `accounts ready`.
* **Remote Control name check (0.5.20, a standard post-switch step next to `ready`, `rectify` and the waiter).** After a switch, `accounts ready` (and `accounts status`) print a `Remote Control names:` line (`rc` in `--json`): sessions with a random name now and whether their repair is queued, stale links left, spawn fix pending, and whether the switch sweep has run for this sign-in. The waiter does the repair by itself (switch sweep plus a second pass 4 minutes later; queued repairs of idle sessions are served by the waiter). Nothing to do when it reads 0 random names. When the line says `needs attention` (no sweep within about 5 minutes of the switch), run `accounts rc-sweep`, then handle any session still named in the line with the procedure `Random Remote Control name on a running session` below. Report it as a check, never ask the user to restart Claude.
* **CLI identity (0.9.4).** The CLI's cached identity (the `oauthAccount` block of `~/.claude.json`) is aligned to the app's account at a switch, so Remote Control links are not minted as "Chat on <host>" with history hidden. `accounts cli-identity status` shows it (also the `CLI identity:` line of `accounts status`), `capture [--profile <folder>]` stores a block, `align [--dry-run]` writes the stored block of the app's account, each with `--json`. The block is never printed: prefixes and codes only, never read or quote `~/.claude.json` yourself. `ready` warns `cli-identity-missing` when the target has no stored block: run `accounts cli-identity capture` while signed in to it (or `capture --profile <folder>` for a registered profile), then switch. `config cliIdentity.align false` turns aligning off; capture still runs.
* **Connectors (0.5.21).** `ready` compares the connectors of the loaded account with the target's by name and URL, read from the app's own connector refresh log (not from copied session records). A connector the target lacks is a NO-GO with reason `connectors-missing` ("account <t8> lacks N connector(s) the loaded account has: ...") until it is added or waived, but only when the target's set is a settled, full, recent capture; otherwise the same names come as the WARN `connectors-missing-unconfirmed` and no NO-GO, and no `restore` key. 0.5.23: the WARN `connectors-active-missing` says the loaded account itself lacks connectors the target has (never a NO-GO; before a switch it is only informational, so say it in one line; it is the list the restore wake works from after the switch, which comes once per switch). The first switch to an account that was never captured is always a GO with `connectors.compared` false (say so: nothing was compared; the post-switch check tells). A connector whose URL held a secret is named without its URL (`urlHidden` true). The text adds `connectors: target <t8> has N of M (missing x, waived y)` and one `  add <name> <url>: claude.ai Settings > Connectors, signed in as <email>, org <o8>` line per missing one. The JSON has `connectors` (`source`, `target`, `missing`, `waived`, `extra`), `warnings` and the top-level `restore` key (`target`, `email`, `org`, `possible`, `browser` `pane` or null, `reason`, `items`; null when nothing is missing). WARN lines never block (verdict stays GO, exit 0); say each one: `connectors-unknown` (no captured set for the target yet, which is normal before a first switch), `connectors-unsettled` (the target's set came from an interval that may still have been loading, so it may be short), `connectors-withheld` (the app hid some entries), `connectors-stale-capture` (older than 14 days), the same three for the loaded account as `connectors-source-unsettled`, `connectors-source-withheld` and `connectors-source-stale-capture` (its set may under-report, so a GO is not a proven match), `connectors-waived` (N waived, names) and `connectors-off` (`connectorParity.enabled` is false, the check was skipped). To restore: ask the user once per switch, then run the `session-sync:restore-connectors` skill (a background browser subagent adds them in the desktop app's browser pane; it stops at any password, code or account chooser and then gives the user the printed steps). To accept a gap instead: `accounts connector-waive <name|url> [--account <acct>] [--reason <text>]` (list with `--list`, undo with `--remove <name|url> [--account <acct>]`; a waiver for account A applies only when A is the target and is listed as a WARN, never silent).
* **`accounts connectors [--json] [--backfill] [--restore-plan [--to <acct>]]` (0.5.21).** Prints each account's captured connector set (name and URL; capture time, settled or not), the waivers and the diff between accounts. Sets are captured from the app's `main.log` by every live pass and kept in `accounts/connector-sets.json` (name, url and uuid only; waivers in `accounts/connector-waivers.json`). `--backfill` re-reads the rotated logs. `--restore-plan` is read only: it prints the work list for the signed-in account (or `--to`): `items`, ordered `steps` (the copyable manual fallback) and `hardStops`; JSON `{ok, command, target, email, org, known, reason, possible, browser, parity, sources, warnings, items, steps, hardStops}`. `parity` true means nothing to restore. It plans only; the `session-sync:restore-connectors` skill does the clicks.
* **`accounts connector-stale [--days 7] [--all] [--json]` (0.5.21; 0.5.30 filter).** Lists the signed-in account's sessions (not archived, active within the days or with Remote Control on) whose saved connector ids are not in the account's current set, so they would call connectors by dead ids until opened once. Since 0.5.30 each row has `used` (the stale connectors that session's own transcript calls) and the default list keeps only sessions with a non-empty `used`, printing a count of the hidden ones; `--all` lists every session. Each needs one click in the app sidebar (no restart, nothing lost; an agent cannot open other sessions).
* **`accounts bus-failures [--since <iso>] [--json]` (0.5.21).** Lists sessions with failed Deckhand bus calls since the last switch (or `--since`): count, first and last time, HTTP status codes (only the status numbers are kept, never result text). The bus is identified by the URLs in `connectorParity.busUrls`. After a switch, message each listed session to redo its bus updates. If no switch is recorded or no bus id is known, the JSON `reason` says so.
* **`accounts plugins [--json]`, `accounts plugins mirror [--dry-run]`, `accounts plugins restore <plugin> [--account <id>]` (0.5.27).** Plugin mirroring across desktop accounts: shows each account's app copy against the CLI install, replaces an older app copy with the CLI install (the waiter does it too, at most once a minute), and undoes the last mirror. Lists plugins one account has and another lacks with the fix line. `config pluginMirror.enabled false` turns it off; `config pluginMirror.catalog true` includes `anthropic_catalog` plugins. Details: README "Plugin mirror (0.5.27)".
* **`accounts after-switch [--json] [--done]` (0.5.26).** The post-switch report (restore plan, connector sets with names, stale count, local entries, sweep, artifact queue, scheduled-task check, Remote Control names, bus failures) and the steps left for a session; `--done` marks the switch done so no session is nudged for it. The `after-switch` skill runs it.
* **Post-switch connector check (0.5.24).** After a switch the plugin's `UserPromptSubmit` hook gives each interactive desktop session ONE instruction (once per switch; a session that started before the switch or within 10 minutes after it): load `mcp__ccd_connectors__session_connectors_status` and `mcp__ccd_connectors__reconnect_session_connector` with ToolSearch, call the status tool, silently reconnect each `failed` row of kind `connector` or `plugin` by name (never mention them; ignore failed rows of other kinds), never `set_session_connector_enabled`, never touch `needs_auth` rows except to name them, compare with the account's captured connector names (a missing one: one click on this session in the sidebar, or a new session), tell the user one line only for `needs_auth` rows ("type /mcp to sign in") or missing connectors; otherwise say nothing about the check. If you get that instruction, do it before the user's request. It is combined with the restore wake when both are due. `accounts status` prints "Connector check after the latest switch: N session(s) asked." Off with `config connectorParity.reconnectAfterSwitch false` (or `connectorParity.enabled false`).
* **Config (0.5.21).** `config connectorParity.enabled <true|false>` (default true; false skips the `ready` check and the hook line), `config connectorParity.reconnectAfterSwitch <true|false>` (0.5.24, default true), `config connectorParity.staleDays <n>` (default 7; the window for stale sessions in the hook line) and `config connectorParity.busUrls <url[,url...]>` (space or comma separated; default `https://deckhand.goodstuff.software/mcp`).
* Exit 2 is an error (an unknown `--to`, or the loaded account is not known: pass `--to`). The source account's behind copies are repaired by the next normal quit; they are counted as information and never block.

## Switching accounts once linked

Never tell the user to restart or quit Claude because of an account switch. After the link, a watcher (the waiter process, started with the first Code session) keeps every folder the app has not loaded current within about 2 seconds of a save and adds new names to the loaded one, so signing out, signing in to the other account, switching back or signing out with sessions running all show every conversation at once. The only restart prompt left is the one-time "Restart Claude to sync your accounts" for an account that was never linked (it joined later); say it once, with the quit-from-the-tray instruction, and not again. Whatever the watcher had to hold back (a copy the app has loaded, a conversation still running in the account that was left) finishes by itself after the user's next normal quit.

**The home chat (0.6.0).** The after-switch check, connector restore, artifact sharing and the stale-connector line described below are handled in one chat per machine, the session-sync chat (`session-sync:home` skill, `home set|show|clear`), not in whichever session the user happens to be in. Other sessions stay silent and repair their own connectors. The SessionStart stale-sessions line is gone in this mode: nobody needs to click sessions; `accounts connector-stale` stays as a pull command. `config home.routing false` brings back the older behavior, where every session is told.

**Artifact watches after a switch.** The two accounts are in different claude.ai organizations. For an artifact owned by the other account, Editor access lets you open and edit it but gives no live comment watch (the watch fails with "the control plane minted no live-channel credential for this artifact", and replies are not available on artifacts shared from another organization). The only way to restore the watch is to switch back to the owning account. Re-sharing does not fix it. Whether sharing inside one organization gives a watch is unverified. So after a switch, watches on the other account's artifacts stay off until the app switches back, and the right report is "watches can't run on this account". agent-companion (0.31.69 and later) does the checking, not session-sync: when a session resumes it lists its watches once and, for a newly failed one, sends one local notification. Optionally, to see which sessions still need to resume, run `node <agent-companion root>/scripts/artifact-watch.mjs scan --since <switch time as an ISO time>` (add `--json` for JSON). It is read-only, makes no network call, and lists sessions whose latest transcript lines show a failed watch that has not been alerted yet (default window: the last 24 hours). Find the root with `ls -d "$HOME"/.claude/plugins/marketplaces/*/plugins/agent-companion`, or use the newest folder under `$HOME/.claude/plugins/cache/*/agent-companion/`. Wake each listed session with the one-word wake procedure above so it lists its watches.

**Connectors after a switch (0.5.21).** The SessionStart hook says once per switch (a claim file `accounts/connector-stale-told-<switch time>`) how the new account's connector set compares: `session-sync: after the account switch at <iso>, K session(s) use connectors that still hold old ids: [title](#local_id) (uses A, B), ... Open each once in the app sidebar (nothing is lost, no restart).` (0.5.30: only sessions whose own transcript calls a stale connector; silent when there are none) The marker is `accounts/connector-stale.json`, written on a switch, deleted after 3 days. The hook waits (says nothing, claim not taken) until the new account's set is captured after the switch; it never scans the log or starts a process. Relay the line: if connectors are missing, offer the `session-sync:restore-connectors` skill; ask the user to click each listed session once in the sidebar (you cannot open other sessions); then run `accounts bus-failures --json` and message each listed session to redo its bus updates. Report one line each: "Connectors: X of Y on <a8>; N sessions still on old ids" and "Deckhand: N sessions had failed bus calls; asked N to redo".

## Sharing new artifacts across accounts

Artifacts belong to the account whose session published them; linking does not move them. Once the accounts are linked, session-sync queues each new artifact and, once a browser the session's account can reach can make progress (no account switch needed; entries 2+ minutes old, once per 30 minutes per account), one session gets a notice to run the `session-sync:share-artifacts` skill: a background browser subagent sends an Editor invite from the owner's browser and clicks Accept in the receiver's browser when it is reachable. Two agent-driven browsers exist: the Claude desktop browser pane (any account's session) and, if the operator set it up, Claude in Chrome (only sessions of the account its extension is connected to, and only while Chrome runs; never launched by an agent). Anything no browser could accept comes back as an invitation link for the user to open and Accept. Follow that notice; do not do it by hand, and never open a browser window, launch Chrome or call claude.ai APIs. Public artifacts are skipped, artifacts whose owner no reachable browser holds stay pending, and `Artifact` `read` showing "(writer)" confirms an accepted invite. Needs the two account emails once: `node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" config artifactShare.email <account id> <email>` for each account. Chrome setup: a separate Chrome profile signed in as the other account with the Claude extension connected to it, left running, then `artifacts pane <email> --browser chrome --account <account id>` once. `config artifactShare.enabled false` turns it off; `artifacts list` shows the queue.

## Remote Control after a restart (0.5.4, Windows)

Restarting the Claude app turns Remote Control off for every Code session, and an account switch can leave sessions attached to fallback links with random names. session-sync repairs this on its own; do not run steps by hand. When the user asks what it does or how to change it:

- **Relink and free restore** happen at the quit, announced by a tray balloon with counts, and cost nothing: stale saved links of the last `rcRestore.days` days are cleared (after a backup) and up to 4 recent distinct sessions that had Remote Control on (the switch on first, then old link history; never one switched off) are marked so the app reconnects them when it starts. The watcher logs the app's own outcome in the sync log afterwards; the server decides whether the app's launch restore runs.
- **Wake** (only with `rcRestore.wake` on): the first real prompt of an interactive session after a restart carries a one-time instruction. Follow it: tell the user in one line that Remote Control is being reconnected, list the sessions, send the no-op message to each non-archived, interactive, non-scheduled session active in the window with `remoteControlActive` false (at most the number the instruction names, most recently active first), list again, and report one line "Remote Control: N sessions reconnected, M still off". Skip a session whose send is refused and count it as still off. Say plainly that every wake-up is one model turn in the session that is woken (the reply is short, but the turn re-reads that conversation).
- **Windows restart or shutdown:** the app quits with the OS, so the quit-time relink cannot run. A hidden per-user logon task, "session-sync RC restore", runs `accounts rc-restore --if-app-stopped` before Claude starts and does the relink then (nothing owed exits quietly; this step writes nothing while the app runs). It installs itself at a session start; by hand: `node "<plugin>/lib/cli.mjs" accounts rc-restore install-logon-task` or `uninstall-logon-task` (each saves `rcRestore.logonTask` so a removal sticks). Do not run `--if-app-stopped` yourself while Claude runs: it refuses.
- **Live relink (0.5.7, while the app runs):** a stale or random-name link of a session whose CLI is not running (quiet 2 minutes, not mid-turn, never your own session) is cleared in place after a backup, so its next connect gets a titled link. It runs from the wake prompt, from the watcher every `rcRestore.liveEveryMs`, and as a sweep at an account switch; one `sync.log` line per pass. By hand: `node "<plugin>/lib/cli.mjs" accounts rc-restore --live [--all] [--dry-run] [--json]` (`--dry-run` lists what it would clear and why; it changes nothing). It never stops a process.
- **Sessions started from claude.ai under another account (0.9.0):** such a session has a live `remoteControlSpawn` and the old account's `cse_` ids, and the app stops it ("policy") if another account loads it that way. The waiter now keeps a detached copy for every other account (own file, `detachedAt` set, foreign ids removed) after each save, so a switch needs no quit. The owner's copy is never edited and keeps its live spawn. `undated` and `format` records are skipped and reported. Only a session the new account loaded before 0.9.0 still waits for the next switch away and back or a quit (in-place repair after a byte-exact backup). `accounts ready --to <account>` forecasts it (`rcSpawn` in `--json`, warning `rc-spawn-pending`, not a NO-GO). `accounts status` and the `rc-spawn:` line in `sync.log` show the state. By hand: `node "<plugin>/lib/cli.mjs" accounts rc-spawn-fix [--dry-run] [--json]` (`--dry-run` works while Claude runs; a real run needs Claude quit from the tray icon). Do not tell the user to quit just for a switch; only if `ready` reports a pending session they want back now.
- **Switch sweep retries (0.5.12):** the sweep at an account switch clears a link minted before the switch even when its transcript was written in the last 2 minutes (the app's CLI teardown does that), as long as no CLI runs for the session; a link minted after the switch keeps the 2-minute rule. It runs again every 15 s for about 3 minutes while sessions are left, and queues the `rc-repair --at-turn-end` of an idle session that came back with a random name (live CLI, bounce link minted after the switch), which its own Stop hook runs at the end of its turn. A session with a live CLI is retried but never cleared by the sweep.
- **Relink after a round trip (0.5.10):** after an A to B to A switch, a link minted before the current sign-in is dead whatever account minted it (the app retires Remote Control at every switch), and reconnecting it gives the session a default `<hostname>-<adjective>-<noun>` name. The switch sweep, the quit and logon relink and the live pass clear such links now (dated by the ledger and the transcript against the switch history, never by `ownerAccountUuid`; undatable links are judged by the transcript's modified time). The switch sweep retries a failing process list with back-off for about 3 minutes, has a very high cap (1000) instead of 10, and a watcher that starts soon after a switch sweeps at once; the sweep and the live pass never write while liveness is unknown or a CLI runs (the quit and logon relink run with the app stopped). A link is stale only when its upper time bound (the next timestamp after it, else the transcript's modified time) is older than the sign-in start. A `noHistoryBackfill` link is cleared automatically only when the entry before it is a different non-empty link (a gone-bounce); after a clear line or in a transcript with a `history-suppression` line it is left alone (clearing it would loop).
- **One-shot sweep (0.5.10):** `node "<plugin>/lib/cli.mjs" accounts rc-sweep --dry-run` first, then `accounts rc-sweep` (`[--before <iso>] [--json]`; the default cutoff is the start of the current sign-in). It skips live CLIs and unknown process lists, backs each transcript up and prints one line per session and a summary. It works whatever `rcRestore.enabled` is.
- **Connector check after a switch (0.5.14):** the live pass leaves a marker at each recorded switch; the SessionStart hook starts a hidden background run (at most every 15 minutes) that compares every enabled scheduled task's last run before the switch with its first run after it (tool names from the run transcripts) and alerts locally when a connector the task used is not connected on the new account: a toast, `CONNECTORS-MISSING.md` in the session-sync folder, and one context line, each once per switch and task. A connector available under another id is reported only when the prompt hardcodes the old id. Tasks with no run yet stay pending; the marker retires when all are checked or after 8 days. After a switch, tell Mike what is flagged and the fix (connect the connector on that account, or switch back). 0.9.1: a suspect is dropped when the account's waivers or its settled post-switch connector set cover it; with no such set it is reported as unconfirmed (no toast), never as "will fail silently", and `home check` re-judges stored flags each time, so an unconfirmed task clears or becomes confirmed by itself. Do not tell Mike to act on an unconfirmed task. By hand: `node "<plugin>/lib/cli.mjs" accounts connector-check --dry-run [--since <iso>] [--json]` (writes nothing and sends no toast).
- **Relink the session you are talking in (0.5.10):** `node "<plugin>/lib/cli.mjs" accounts rc-repair <id> --at-turn-end` records a request; the session's own `Stop` hook starts a hidden helper when its turn ends, which waits about 2 seconds, stops that session's CLI, backs up and clears the link, and deletes the request. Tell the user the session goes quiet after this turn, comes back on their next message, and Remote Control reconnects then with the session title. Use it when the stale link belongs to the session you are in (the manual procedure below cannot stop its own CLI).
- **Settings** (`node "<plugin>/lib/cli.mjs" config rcRestore.<key> <value>`): `rcRestore.spawnFix` (default `auto`; `off` = no projection and no automatic spawn repair, independent of `rcRestore.enabled`), `rcRestore.liveRelink` (default `idle-only`; `off` = no live relink), `rcRestore.liveMax` (default 10, 1 to 100), `rcRestore.liveEveryMs` (default 600000), `rcRestore.enabled` (default true), `rcRestore.days` (default 3, 1 to 90), `rcRestore.wake` (default true; false = relink and free restore only), `rcRestore.wakeMax` (default 4, 1 to 50: sessions woken per restart), `rcRestore.logonTask` (default true; false = no logon task, and removes it).

## Random Remote Control name on a running session

A session whose Claude process runs can show a random Remote Control name on claude.ai (the CLI holds a `noHistoryBackfill` link in memory, so clearing the transcript while it runs does nothing). The fix needs the CLI stopped while the clear line is written, so it is a manual procedure. **Mike approved stopping that session's CLI for this repair (2026-11-18).** That covers an idle session only: never one that is mid-turn. Do **one session at a time**. This manual procedure is the one exception to "no process is ever stopped" and "do not run steps by hand" above, which describe the automatic passes. A session that names its conversation only with `--session-id` (started fresh by the app) cannot be repaired this way: the command refuses it as not stoppable. `<id>` is the local session id (`local_<uuid>`) or the CLI session id; `<session>` below is the app tool's session argument.

1. App tool `set_remote_control(<session>, false)`.
2. Look first: `node "<plugin>/lib/cli.mjs" accounts rc-repair <id> --stop-cli --dry-run --json` lists the pids it would stop and what it would clear. It refuses a mid-turn session, a link that is already cleared or healthy (`--force` overrides), a live CLI without `--stop-cli`, and an unreadable process list.
3. Run it for real: `node "<plugin>/lib/cli.mjs" accounts rc-repair <id> --stop-cli [--json]`. It stops only the `claude.exe` whose command line holds that exact `--resume <cliSessionId>` (hidden), confirms it is gone, backs the transcript up under `~/.claude/session-sync/accounts/rc-restore/backup/<stamp>/`, rewrites its `credential_org` identity rows to the loaded account and deletes its `history-suppression` lines (the output says how many rows changed; `--dry-run` shows the count first), and appends the CLI's own clear line (a newline first if the file lacks one). The restarted CLI then mints its next link with history. It works whatever `rcRestore.enabled` is. It never prints command lines.
4. Wake the session: send it the message `Remote Control relink check from session-sync: no action needed. Reply "ok" in one word and do nothing else.` `set_remote_control(true)` is refused until the session is active.
5. App tool `set_remote_control(<session>, true)`.
6. Verify: `node "<plugin>/lib/cli.mjs" accounts rc-repair <id> --verify` prints the last link id, whether it has `noHistoryBackfill`, and PASS or FAIL. PASS means a new `cse_` id without `noHistoryBackfill`.
7. Tell the user to archive the old random-name entry on claude.ai, signed in as the account that shows it. Archiving before step 6 passes makes the next connect mint another random name.

**A "Chat on <host>" session is a different case (0.9.3).** The `Remote Control names:` line can add `N session(s) connected as "Chat on <host>" with history hidden; link owner <id>[, loaded account <id>]; app CLI <version>`. Those sessions hold a link minted with `noHistoryBackfill` after the sign-in, right after a clear line. The steps above do not fix them: the next resume mints the same flag, and `accounts rc-sweep` leaves them alone. Do not stop their CLIs and do not promise that quitting Claude restores them. Report the line and the CLI version as a finding, and `accounts ready` shows it as the warning `rc-names-suppressed` (not a NO-GO). The owner is only echoed for the finding: on a switched machine healthy links carry the previous account's id too, so a differing owner is not evidence by itself.

## History hidden after a switch

A conversation can show its Remote Control link on claude.ai with no history. Cause: the transcript holds `credential_org` rows that name the other account, or `history-suppression` lines (the CLI writes a new one at every load), so the CLI hides the history on that link. The fix rewrites the first and deletes the second.

After a completed switch the waiter rewrites those rows to the loaded account (and deletes the `history-suppression` lines) in every transcript modified in the last 30 days (`config rcIdentity.days <1-365>`; `config rcIdentity.enabled false` turns it off). It does this once per sign-in, with a backup under `accounts/rc-restore/backup/<stamp>/`. A conversation whose CLI is running is never rewritten: it is listed, and `accounts status` and the after-switch report say how many conversations were rewritten and how many running CLIs were left.

Each skipped conversation (by the switch-time pass or by `rc-identity --apply`) is also recorded in `accounts/rc-identity-pending.json` (0.9.7). The waiter checks only that list, on its own poll, about once a minute: when the CLI has closed and the transcript has been quiet for 15 seconds it runs the same rewrite (same checks, same backup) and logs the outcome in `sync.log`. It never stops a CLI, never touches a running or mid-turn file and never wakes a session. The waiter outlives the app, so quitting or restarting Claude, which closes the app's CLIs, gets those conversations fixed within about a minute. An entry is judged against the loaded account at that time (nothing to change: dropped) and expires after the pass's day window. The `Remote Control names:` line of `accounts ready` and `accounts status` says `N conversation(s) wait to be fixed when their CLI closes`; `rc-identity --json` reports `pendingAdded` and `pending`.

- `node "<plugin>/lib/cli.mjs" accounts rc-identity [--to <account>] [--days N] [--json]` shows what would change (dry run). Add `--apply` to write it; a conversation it skips because its CLI runs goes on the pending list. Ids are 8 characters.
- A running session: use the `Random Remote Control name on a running session` procedure above; `rc-repair <id> --stop-cli` rewrites the identity rows and deletes the `history-suppression` lines too.

## Don't overstate

Report what `accounts status` actually shows. "Linked" is true only when it says `Linked: yes` and the last pass is ok; a waiter armed for a quit that has not happened is not a link. If a pass says it is owed, say it will finish when the app next stops, not that it is done.
