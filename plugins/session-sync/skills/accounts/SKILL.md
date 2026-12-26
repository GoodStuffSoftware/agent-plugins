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

## Before a switch

Run one command: `node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts ready [--to <account>] [--checkpoint] [--json]`. `--to` is an account id or the start of one; without it the target is the account that is not loaded now. It lists every installed copy of the plugin (the CLI cache and each copy the desktop app runs), backs up and mirrors an app copy that is older than the cache (an install changes the cache only, so the app keeps running old code until this is done), replaces a waiter that runs older code than the newest copy, and then prints GO or NO-GO with the reasons. It stays under two minutes (the waiter takeover child runs without the remote check and is capped at 60 s) and needs no hand-reading of counts. `--to=<account>` works as well as `--to <account>`.

`ready` also sets a fixer hold (the auto-fixer stops claiming work until the switch is marked done; `--no-hold` or `config fixerHold.enabled false` skips it; it also ends at its `until` time, so use `--no-hold` for a `ready` run after the switch is done).

* **GO** (exit 0): the target account's session copies are current, no conversation in the account being parked looks still running (a turn running in the loaded account is not seen by this check), the waiter runs the newest version, and no app copy of the target account is older than the cache. Switch.
* **NO-GO** (exit 1): the reasons say what is missing: copies in the target account that are behind (a pass or the waiter repairs them; run `accounts rectify`, then ask again), a conversation in the parked account that still looks running and whose Claude CLI is running or could not be checked (finish or stop it), a waiter that is not running or not the newest version, or an app copy that could not be updated. Fix the reason and run it again.
* Exit 2 is an error (an unknown `--to`, or the loaded account is not known: pass `--to`). The source account's behind copies are repaired by the next normal quit; they are counted as information and never block.

For the checkpoint, stale hold, Remote Control name check, CLI identity, connectors, plugins, post-switch check and config details of `ready`, read `references/before-a-switch.md`.

## Switching accounts once linked

Never tell the user to restart or quit Claude because of an account switch. After the link, a watcher (the waiter process, started with the first Code session) keeps every folder the app has not loaded current within about 2 seconds of a save and adds new names to the loaded one, so signing out, signing in to the other account, switching back or signing out with sessions running all show every conversation at once. The only restart prompt left is the one-time "Restart Claude to sync your accounts" for an account that was never linked (it joined later); say it once, with the quit-from-the-tray instruction, and not again. Whatever the watcher had to hold back (a copy the app has loaded, a conversation still running in the account that was left) finishes by itself after the user's next normal quit.

**The home chat (0.6.0).** The after-switch check, connector restore, artifact sharing and the stale-connector line described below are handled in one chat per machine, the session-sync chat (`session-sync:home` skill, `home set|show|clear`), not in whichever session the user happens to be in. Other sessions stay silent and repair their own connectors. The SessionStart stale-sessions line is gone in this mode: nobody needs to click sessions; `accounts connector-stale` stays as a pull command. `config home.routing false` brings back the older behavior, where every session is told.

**Artifact watches after a switch.** The two accounts are in different claude.ai organizations. For an artifact owned by the other account, Editor access lets you open and edit it but gives no live comment watch (the watch fails with "the control plane minted no live-channel credential for this artifact", and replies are not available on artifacts shared from another organization). The only way to restore the watch is to switch back to the owning account. Re-sharing does not fix it. Whether sharing inside one organization gives a watch is unverified. So after a switch, watches on the other account's artifacts stay off until the app switches back, and the right report is "watches can't run on this account". agent-companion (0.31.69 and later) does the checking, not session-sync: when a session resumes it lists its watches once and, for a newly failed one, sends one local notification. Optionally, to see which sessions still need to resume, run `node <agent-companion root>/scripts/artifact-watch.mjs scan --since <switch time as an ISO time>` (add `--json` for JSON). It is read-only, makes no network call, and lists sessions whose latest transcript lines show a failed watch that has not been alerted yet (default window: the last 24 hours). Find the root with `ls -d "$HOME"/.claude/plugins/marketplaces/*/plugins/agent-companion`, or use the newest folder under `$HOME/.claude/plugins/cache/*/agent-companion/`. Wake each listed session with the one-word wake procedure above so it lists its watches.

**Connectors after a switch (0.5.21).** The SessionStart hook says once per switch (a claim file `accounts/connector-stale-told-<switch time>`) how the new account's connector set compares: `session-sync: after the account switch at <iso>, K session(s) use connectors that still hold old ids: [title](#local_id) (uses A, B), ... Open each once in the app sidebar (nothing is lost, no restart).` (0.5.30: only sessions whose own transcript calls a stale connector; silent when there are none) The marker is `accounts/connector-stale.json`, written on a switch, deleted after 3 days. The hook waits (says nothing, claim not taken) until the new account's set is captured after the switch; it never scans the log or starts a process. Relay the line: if connectors are missing, offer the `session-sync:restore-connectors` skill; ask the user to click each listed session once in the sidebar (you cannot open other sessions); then run `accounts bus-failures --json` and message each listed session to redo its bus updates. Report one line each: "Connectors: X of Y on <a8>; N sessions still on old ids" and "Agent bus: N sessions had failed bus calls; asked N to redo".

## Sharing new artifacts across accounts

Artifacts belong to the account whose session published them; linking does not move them. Once the accounts are linked, session-sync queues each new artifact and, once a browser the session's account can reach can make progress (no account switch needed; entries 2+ minutes old, once per 30 minutes per account), one session gets a notice to run the `session-sync:share-artifacts` skill: a background browser subagent sends an Editor invite from the owner's browser and clicks Accept in the receiver's browser when it is reachable. Two agent-driven browsers exist: the Claude desktop browser pane (any account's session) and, if the operator set it up, Claude in Chrome (only sessions of the account its extension is connected to, and only while Chrome runs; never launched by an agent). Anything no browser could accept comes back as an invitation link for the user to open and Accept. Follow that notice; do not do it by hand, and never open a browser window, launch Chrome or call claude.ai APIs. Public artifacts are skipped, artifacts whose owner no reachable browser holds stay pending, and `Artifact` `read` showing "(writer)" confirms an accepted invite. Needs the two account emails once: `node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" config artifactShare.email <account id> <email>` for each account. Chrome setup: a separate Chrome profile signed in as the other account with the Claude extension connected to it, left running, then `artifacts pane <email> --browser chrome --account <account id>` once. `config artifactShare.enabled false` turns it off; `artifacts list` shows the queue.

## Linking, unlinking and rollback

To see, explain, link, go live, unlink, roll back or run the claude.ai-only checklist, read `references/link-and-undo.md` and follow it step by step.

## Remote Control

For Remote Control after a restart, a random Remote Control name, or history hidden after a switch, read `references/remote-control.md`.

## Don't overstate

Report what `accounts status` actually shows. "Linked" is true only when it says `Linked: yes` and the last pass is ok; a waiter armed for a quit that has not happened is not a link. If a pass says it is owed, say it will finish when the app next stops, not that it is done.
