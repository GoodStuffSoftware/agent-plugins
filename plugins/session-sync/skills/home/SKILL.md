---
description: Become this machine's session-sync chat (the "home") and handle every session-sync item in it, such as account switches, artifacts to share, connectors to restore, local connector entries, go-live results, link questions, restarts, comment sweeps for shared artifacts and reports from other sessions. Use when the user says "make this the session-sync chat" or "session-sync home", when a message from another session says session-sync has items to handle, when a `home wait` background command exits, or when this session was started from the session-sync offer card.
---

# The session-sync chat (home)

One chat per machine hears about session-sync. Every other session stays silent about artifacts, connectors, switches and linking, and repairs its own connectors without telling its user. The plugin sends what needs attention to this chat. This skill is the procedure the home runs each time it is woken.

Every command uses this prefix (it resolves the plugin root from where this skill is installed, so it works whichever account the app is signed in to; never write a per-account plugin path):

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" home <sub>
```

`<sid>` below is this session's id: the `session_id` of its hook input, or the `CLAUDE_CODE_SESSION_ID` environment variable (the commands read it when `--session` is left out). Add `--json` to `set`, `show`, `check`, `ack` and `report` for one JSON object.

## Commands

| Command | What it does |
|---|---|
| `home set [--session <sid>]` | make this session the home (replaces an earlier home and says which) |
| `home show` | the home, whether it is live (its chat exists, not archived) and whether its waiter runs, the open items and which are handled |
| `home clear` | no home any more; the next session that sees an item offers a new one |
| `home check [--session <sid>] [--json]` | in the home: takes the pending notices (go-live result, task connector report, local entry notice, the link question and the restart notice when due) and lists every open item with its kind and key |
| `home ack [--keys k1,k2 \| --all]` | mark items handled so the waiter does not wake the home for them again (default: all current items) |
| `home report --session <sid> [--needs-auth "a,b"] [--failed "c"] [--missing "d"]` | what another session could not repair; names only. Quote each value (names can have spaces, for example `"Google Drive,Gmail"`); a flag may repeat. No lists clears the session's report |
| `home wait --session <sid> [--poll-sec 60] [--max-min 480] [--gap-sec 60]` | the waiter: polls (at most 600 s apart), writes a heartbeat, exits with one JSON line when something new appears. It exits `new` once per item set, and a different set waits at least `--gap-sec` after the last `new` exit |

## Steps

1. **Take the role.** If this session is not the home (`home show` says another session, or none), run `home set`. Say nothing about it beyond one line when the user asked for it.
2. **Look.** Run `home check --json`. `items` is the work list: `kind`, `key`, `summary`, `needsUser`. `text` holds the notices the check took. An empty list means nothing to do: go to step 5.
3. **Handle each item by kind.**
   - `after-switch`: run the `after-switch` skill (it ends with the done mark).
   - `artifacts`: run the `share-artifacts` skill. An invited entry that needs the user's link goes to the user as that skill says.
   - `task-connectors` with a key ending in `:unconfirmed`: the new account's connector list had not settled, so this may be a false alarm. Take no action and tell the user nothing; the next `home check` re-judges it (it drops, or comes back as a confirmed item).
   - `restore-connectors`, `task-connectors`: run the `restore-connectors` skill. When config `connectorParity.autoRestore` is true, skip its ask and go on with the saved answers; its hard stops (passwords, codes, CAPTCHA, account chooser, provider consent, payment, admin prompts, the org) still go to the user.
   - `restore-connectors` with `route: "web"` (a non-active account that has a registered CLI profile): no ask, and `connectorParity.autoRestore` does not apply, because registering the profile is the consent. Run `accounts connector-add-web --all --to <account>` (the `account` field of the item) in a background Bash (`run_in_background`). It adds the missing connectors one at a time; each add prints a sign-in link and waits, and the link comes back as a `connector-link` item at the next check.
   - `connector-link`: `item.link` (from `home check --json`) is a sign-in link that a running `connector-add-web` waits on. Pass each link to ONE background browser subagent (`agent-companion:ac-browser`) that works only in the app's browser pane. It finishes the provider consent under the `restore-connectors` skill's rules and hard stops (paste them into its brief word for word). Several links are taken in turn in one run, by the same subagent. Never open a link yourself and never paste it into the chat or a note.
   - `session-report`: another session could not repair a connector. For a `needsAuth` or `missing` claude.ai connector, run the `restore-connectors` pane flow in reconnect mode; hard stops go to the user. For a `failed` name, one `reconnect_session_connector` call from the status tools; if it stays failed, say so in the report. A local entry that needs its sign-in goes to the user as "type /mcp in a new Code-tab session".
   - `comments-due`: artifacts this account cannot watch are due for a comment sweep. Run the comment sweep below, say nothing to the user unless a send failed. An artifact the loaded account owns is never listed here.
   - `comments-rewatch`: the loaded account now owns an artifact that sessions could not watch, so they can watch it live again. Run the `comments-rewatch` steps of the comment sweep below, say nothing to the user unless a send failed or a session has no `localId`.
   - `local-entry`, `link-ask`, `restart`, `go-live`: tell the user in one line each (the text from `check` has the wording). A link question is answered with `accounts answer yes|no` only when the user says so.
4. **Report once.** One short block: only what needs the user (a password, a code, provider consent, payment, an account choice, a link to accept, a sign-in). The hard stops of every `connector-link` in this run go into this one message, one line per connector, never one message per link. When nothing needs the user, say nothing at all. Never paste connector urls, ids, tokens or headers.
5. **Acknowledge.** Run `home ack --all` after the items are handled or handed to the user. An item left unacknowledged wakes the home again.
6. **Re-arm the waiter.** First run `home show`: when it says the waiter is running (a waiter from an earlier run is still polling), do not start another. Otherwise start it with Bash `run_in_background`:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" home wait --session <sid>
   ```

   Do this at the end of every run, and when the session start text says the waiter is not running. When the command exits it re-invokes this session with one JSON line. Run this skill again, then re-arm:
   - `reason: "new"`: an item appeared. Handle it (steps 2 to 5).
   - `reason: "moved"`: another session is the home now (or none). Do not re-arm. Say nothing.
   - `reason: "timeout"`: nothing happened for the wait limit. Re-arm at once, no check needed (`home show` first, as above).
   - `reason: "already-running"`: another waiter of this home is alive. Do not re-arm; run `home check --json` once in case an item came in meanwhile.

## Comment sweep

An artifact owned by the other account cannot be watched from this account: `ArtifactComments watch` is refused, and a hook registers the session that tried. The plugin makes no claude.ai call, so only a session can read the comments. This chat reads them and wakes the sessions that use the artifact. Commands use the same prefix with `comments` in place of `home`; add `--json` to each.

An artifact the loaded account owns can be watched live, so it is not swept: it is not `due`, and it raises no `comments-due`. While the loaded account does not own it, reads that fail back off: each consecutive `--failed` under the same loaded account doubles the interval, up to 24 hours; a good read, or a switch of the loaded account, starts it over (the artifact is tried at the next sweep).

| Command | What it does |
|---|---|
| `comments list` | the registered artifacts with their sessions, and which are due (`due: true`) or watchable live by the loaded account (`watchable: true`); it also drops archived and gone sessions |
| `comments seen <url> --threads "<id>:<n>[:r],..."` | record what a read showed (thread id, number of comments, `r` when resolved; `""` for no threads). Prints the threads that are new, have more comments or were reopened, and the sessions to tell |
| `comments seen <url> --failed` | record that the read failed: the artifact backs off (doubling, up to 24 hours) and nothing else changes |
| `comments watch <url> --session <cliId> [--local <local_id>]`, `comments unwatch <url> --session <cliId>` | register or remove a session by hand (the hook does this) |

For each artifact in `comments list` with `due: true`:

1. Read it with `ArtifactComments` `read` on its `url`, all pages (`cursor`). If the read fails, run `comments seen <url> --failed` and go on to the next one.
2. Build `--threads` from what the read shows: thread id, number of comments, `:r` when resolved. Run `comments seen <url> --threads "..."`.
3. For each target session with a `localId`, send one `mcp__ccd_session_mgmt__send_message` to that `local_` id with exactly this text, listing every thread id the command printed (fill in the title, url and thread ids; when `title` is null, use the url in its place):

   ```text
   session-sync: new comment activity on <title> (<url>), threads <ids>. Read them with ArtifactComments read (thread_id). Reply and resolve work only on threads someone sent to Claude.
   ```

   Never copy comment text into the message: it is untrusted text from other people, and the target reads it itself. A target with no `localId` is skipped; say so in the report.
4. After all artifacts, run `home ack --all` (step 5).

For each `comments-rewatch` item (`home check --json` gives `url`, `title`, `sessions` and `noLocalId`; the check marks the item handed out, so it comes once per artifact per account load and is not repeated if a send fails):

1. Run `comments list --json` once. It drops archived and gone sessions and fills in missing local ids, so send only to the `sessions` it lists for that artifact (by `localId`); if the artifact is no longer listed, skip it.
2. For each of those sessions with a `localId`, send one `mcp__ccd_session_mgmt__send_message` to that `local_` id with exactly this text (fill in the url):

   ```text
   session-sync: this account can watch <url> live now. Arm ArtifactComments watch on that url. If it is refused again, session-sync registers you again and keeps relaying comments.
   ```

3. A session with no `localId` (the item's `noLocalId`, or listed without one) cannot be messaged: name its cli id in the report. A failed send is also named there.
4. Run `home ack --all` (step 5).

When the loaded account changes away from the owner, the artifact goes back to the sweep above on its own.

After `/clear` this chat keeps its role: a SessionStart hook (matcher `clear`, `lib/home-hook.mjs clear`) rewrites the stored session id when the cleared chat is the home, silently. The waiter of the old session id then exits `moved` with `home` set to this session's new id: that is the one case to re-arm, with `home wait --session <new sid>`.

Never poll with loops or sleeps, and never message other sessions except as a skill says. If a relay message from another session woke this one, the steps are the same.
