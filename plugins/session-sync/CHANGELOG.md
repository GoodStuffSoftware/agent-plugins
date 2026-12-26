# Changelog

## 0.14.2 - 2026-12-26

### Fixed

* **session-sync:** the trim judges every candidate chat in each pass (was 4 counted per pass), and `accounts rc-trim --dry-run` applies the same live-process check as a real run and lists the chats it passes over.

* **session-sync:** `accounts <command> --help` prints the usage line and does nothing else, and an unknown flag is refused (exit 2). Before, `accounts rc-trim --help` or a mistyped flag ran a real trim.
* **session-sync:** after an account switch, a running chat whose Remote Control link still belongs to the other account stays on the reconnect list. It was dropped as already back. A link whose account cannot be told counts as before.
* **session-sync:** `accounts` commands also refuse a stray word (exit 2). Before, `accounts rc-trim help` ran a real trim.
* **session-sync:** `accounts` commands refuse `--flag=value` where the flag takes no value, or reads it only as a separate word (exit 2). Before, `accounts rollback --dry-run=true` ran a real rollback.

### Added

These three settings belong to `rcTrim` and do nothing unless `rcTrim.enabled` is true (it is still off by default).

* **session-sync:** `rcTrim.holdReconnect` (default true): a chat waiting to be trimmed is left out of the reconnect batches until it is trimmed, for 60 minutes at most. A chat whose trim failed is not held.
* **session-sync:** `rcTrim.trimAtQuit` (default false): once the desktop app has fully quit, every chat due for a trim is trimmed, biggest first. It stops between chats if the app is started again.
* **session-sync:** `rcTrim.idleStop` (default false): when no due chat is free, the CLI of one chat idle for 30 minutes or more and not in the middle of a turn is stopped and the chat is trimmed, at most one every 30 minutes. It has no Remote Control until its next message.
* **session-sync:** an `accounts` command now refuses a flag or an extra word it would not use, such as `local-entry off --dry-run` or `plugins mirror dry-run`, and prints its usage. Before, it ignored the extra and ran for real.

## 0.14.1 - 2026-12-26

### Fixed

* **Secret files stay on this machine.** Sign-in, connector and bus token files, their backups and renamed copies, per-session keys and files that connectors download are no longer uploaded or downloaded; copies already on the remote are left as they are.

* **A malformed `extraExcludes` pattern no longer stops every backup.** It is skipped with a warning, so the files it was meant to cover are not excluded, and the backup counts as failing until the pattern is fixed.

* **Works with desktop app 20.** Remote Control restore reads the app's new log wording, notices the app's own update relaunch again, keeps the app's own quit markers and picks the app by its id.

## 0.14.0 - 2026-12-20

### Fixed

* **session-sync:** Windows alerts now go through the one shared alert sender script (setting `alertSender`, default `.claude/tools/tell-me-when-alert.ps1` in your home folder), called as `powershell.exe -NoProfile -NonInteractive -File <script> "<text>" -App "<name>" -Title "<title>"` with a 15 second limit and a hidden window. Session-sync no longer registers a sender name, copies an icon or builds a toast: the shared tools own the name and how an alert looks. A missing script sends nothing and the log says "shared sender not installed".
* **session-sync:** every Windows alert leaves one line in `alerts.log` in the state folder: shown as which name, or not shown and why.
* **session-sync:** a failed backup no longer alerts on every failed attempt. It alerts when no push has succeeded for `backupAlertHours` (default 24), then at most once a day until one does.

### Added

* **session-sync:** `notifyMode` value `needs-you`: only alerts you must act on are shown, with no routine toast and no "please wait" one.
* **session-sync:** settings `alertSender`, `alertApp` and `backupAlertHours`.
* **session-sync:** `assets/icon-512.png`, the app icon for Windows alerts (with its SVG source).

## 0.13.0 - 2026-12-20

### Changed

* **session-sync:** Remote Control comes back after an account switch without an app restart. The plugin keeps a list of the chats that had Remote Control on (`accounts/rc-owed.json`) and names them in the reconnect instruction, so the sending chat no longer lists and chooses. Chats with their Remote Control switch on come first. A batch holds at most `rcRestore.wakeMax` chats, fewer when free memory is short (nothing is sent below 6 GB free), and the next batch follows 10 minutes later. A chat gets up to 3 tries, then is given up until the next restart or switch. A chat that is archived, scheduled, in the cloud, switched off by hand or gone leaves the list. Windows only.
* **session-sync:** `rcRestore.wakeMax` now counts chats per batch, not per restart, and accepts 1 to 60 (default still 4).
* **session-sync:** a link that would start with the history hidden is cleared before the chat starts again. This covers a last link with the no-history mark, another account as owner, or no owner. Every link row of the chat becomes the CLI's own clearing row (before, one was added at the end, which the CLI skips), after a backup and only when the chat's CLI is not running. Message rows are not touched. The idle clear runs once per chat per sign-in. A chat of more than 100,000 rows is not cleared, because Claude hides the history of a file that long anyway; it is skipped until its file gets smaller.
* **session-sync:** an idle chat whose running CLI holds a marked link is repaired at the end of its turn. A busy chat is never stopped: not one with any background shell (also one that runs `home wait`), an MCP server started through bash or PowerShell, a helper that wrote in the last 5 minutes, a question or tool call still waiting, or a state that cannot be told.
* **session-sync:** the reconnect instruction waits until the identity pass of a switch has run, or 10 minutes.
* **session-sync:** in the hook (30 seconds), a chat file over 64 MB is left to the watcher, files to be rewritten count against the 200 MB, and no new rewrite starts after about 15 seconds. What is left over goes back on the list without a counted try, after the chats the hook can do; once the watcher has looked at it and the hook still cannot, it counts like any failed try (three, then given up).
* **session-sync:** `home wait` takes its lock and writes its heartbeat before it looks for its Claude process, and ends with `cli-gone` when that process is gone.

### Added

* **session-sync:** `accounts status` and `accounts ready` print `Remote Control reconnects: ...` with the chats waiting, the number given up, the next try and the trim state. `--json` carries it as `rcProgress`. It is information only and never a NO-GO.
* **session-sync:** the trim of long chats, off by default and Windows only. `config rcTrim.enabled true` lets the watcher remove the bookkeeping rows a later row replaces from chats of at least `rcTrim.rows` rows (default 85000, 50000 to 99000), one chat every 30 minutes. Messages are never touched, the copy is checked against the original before it replaces it, and a full backup is kept for 14 days. It needs `rcRestore.enabled`. A very long chat can stay over the limit after a trim. A copy that does not match the original is remembered and not tried again; a read or write error is tried again after 1 hour, then 4 hours, then every 24 hours, and the next chats are trimmed meanwhile.
* **session-sync:** `accounts rc-trim [--dry-run] [--id <id>] [--json]` runs the trim by hand. `--dry-run` leaves the chat, the state and the backups alone; it writes one temporary copy next to the chat, checks it and deletes it again.
* **session-sync:** `rcTrim.enabled` and `rcTrim.rows` settings.

### Fixed

* **session-sync:** `accounts rc-repair` turns every link row into a clearing row, so a repaired chat no longer comes back with its history hidden.
* **session-sync:** a trim's temporary file is left out of syncs.
* **session-sync:** a chat that is idle at the prompt is no longer taken for one with a tool call still waiting. The chat file also holds `api-request-blob` rows, copies of API request messages, written after the real rows; a copy of a call that follows its result looked like an open call. Only the chat's own rows count now, a result closes its call for good, and a finished turn closes the calls before it.

## 0.12.0 - 2026-12-17

### Added

* **session-sync:** `accounts ready` now asks a separate auto-fixer to stop claiming work while you switch accounts. It prints `Fixer hold: set until HH:MM <zone>` (or why it was skipped), and `--json` carries a `fixerHold` field. The hold ends when the post-switch check passes: `accounts after-switch --apply` or `--done` marks the switch done and lifts it, and the digest says `fixer hold: cleared`. A hold someone else set is left alone. Nothing happens when the fixer is not installed.
* **session-sync:** the settings `fixerHold.enabled` (default on; `config fixerHold.enabled false` turns it off) and `fixerHold.minutes` (default 60, 1 to 1440), and `accounts ready --no-hold` for scripts and hooks that should not set a hold.

## 0.11.0 - 2026-12-16

### Changed

* **session-sync:** the connector check after an account switch now asks a chat only when the plugin can see a reason. A chat is told when its saved connector ids are old, the account's connector list is incomplete, a server it uses failed to connect after the switch, or a local entry it uses changed. Otherwise the chat is left alone and the skip is recorded. Connectors that were already failing before the switch are named as "leave alone", so the chat no longer spends a round trip on them. Set `connectorParity.reconnectGate always` to ask every chat as in 0.10.2.
* **session-sync:** the home chat waits in one background command instead of five round trips. `home wait` no longer exits on a plain timeout (it runs for up to 7 days, or until `--max-min`), exits when a newer copy of the plugin is installed so an old waiter does not linger, and can acknowledge items (`--ack`) and return the check (`--check`) in the same call. The update exit happens once per newer copy and names the copy to re-arm from, so an old root cannot end the waiter every 30 minutes, and the waiter follows changes to `config.json` without a restart.
* **session-sync:** quiet comment watches back off further and are swept together. An artifact that never had a comment is now checked every 4 hours at most (was 1 hour), and watches due within 15 minutes of each other are swept in one wake. The first comment on a never-commented artifact can wait up to 4 hours; `config comments.quietMaxPollMin 60` restores the old pace.
* **session-sync:** `accounts ready` fixes the one blocker it can fix itself. When the only reason for NO-GO is that a session is behind, it runs the rectify step and re-checks. `--no-fix` turns this off.
* **session-sync:** the accounts skill loads faster. The link, undo and Remote Control steps moved to reference files that load only when needed.

### Added

* **session-sync:** the plugin mirror takes a lock, so the waiter and `accounts after-switch --apply` never build the same plugin copy at once. The second one skips that copy and says `busy`. `--apply` also no longer marks a switch done when no session id was given, and its digest no longer says "ok" for a chat the hook skips or whose evidence could not be read.
* **session-sync:** `accounts after-switch --apply` does the unattended part of a switch and prints a short digest. It mirrors plugins when needed, lists what is left as numbered steps, and marks the switch done only when nothing needing a session is left. It respects `connectorParity.reconnectAfterSwitch false`.
* **session-sync:** `home run` starts the home chat from cold (first run, after `/clear`, after a crash) and prints the open items, one command per kind and the exact line to re-arm the waiter.
* **session-sync:** `accounts ready --checkpoint` returns the send calls ready to issue, one per planned chat, so the sender copies them instead of building them. The message text is unchanged.
* **session-sync:** the settings `connectorParity.reconnectGate` (`evidence` or `always`), `comments.quietMaxPollMin` (default 240) and `comments.batchAheadMin` (default 15, `0` turns batching off).

## 0.10.2 - 2026-12-16

### Fixed

* **session-sync:** a comment watch no longer expires while its chat is alive. An entry was dropped 7 days after it was added unless a sweep found a new comment, so a quiet artifact stopped being reported as due. Now every good read of the comments renews the 7 days. A failed read still does not, so an artifact that can never be read expires after 7 days.

## 0.10.1 - 2026-12-13

### Fixed

* **session-sync:** starting a chat no longer waits for Google Drive. The start hook used to read the remote's marker file and wait for it before it returned: 35 seconds on a cold start (1.7 seconds warm), 2372 reads in the log for 4 real pulls, and 60 of them in the 17 minutes after one app restart. Now the hook decides from local files, starts a hidden background process for the read, and returns at once, also for the chat that owns the read. All chats that start within `remoteCheckMinutes` (default 5) share one read. A read that failed, could not read the remote, was cut off, or found newer data while another sync held the lock does not count as done, so the next chat start reads again. A crashed read blocks the others for at most 60 seconds, a read that hangs is stopped after 2 minutes and taken over after 3, and a time stamp in the future after a clock change blocks nothing. Two chats whose clocks differ by a few milliseconds still share one read, and a late chat can no longer remove or overwrite the claim of the chat that took over. No state of the claim files can stop reads for good: a leftover takeover token (three of them, or one dated in the future after the clock was set back) or a claim that cannot be deleted blocks the other chats for at most 31 minutes, then the next chat start reads without a claim, and leftover tokens are cleaned up. A read that has timed out is now cut off at once, also when rclone runs through a wrapper that keeps its output open (it used to wait for that wrapper to finish). Known limits, each costing at most one extra read: if another program has taken the process number of a crashed read, that read looks alive until its bound runs out (3 minutes, or 30 while it pulls); and a chat that stalls for more than 30 seconds in the middle of taking over a claim can end up with two chats reading. When a read finds newer data inside the `debounceMinutes` limit, the read counts as done and the pull is held back, so that data can wait up to one more window (5 minutes by default) than before. Newer data from another computer is still pulled, and the `debounceMinutes` limit on hook-started pulls is unchanged. A manual `auto-pull`, `pull` or `push` works as before and ignores the window.

### Added

* **session-sync:** the setting `remoteCheckMinutes` (default `5`; `0` makes every start do its own read, still in the background). Set it with `config remoteCheckMinutes <minutes>`.

## 0.10.0 - 2026-12-12

### Changed

* **session-sync:** Remote Control comes back after an app restart without a model turn in the chats that have nothing to resume. One chat still sends the reconnect message to the other recent chats (there is no route that starts another chat's Remote Control without a message to it), so that one chat spends a model turn per restart. Each receiving chat is started by the app, Remote Control comes up before the first model request, and a hook of this plugin blocks the message, so nothing is sent to the model and the idle chat costs nothing. The chat may show as unread afterwards. A chat whose work the restart cut off still gets the message as a real turn and resumes it: a turn that was running, a background agent, task or Monitor with no completion recorded (including an agent that runs in the background by default, a finished agent resumed by a message, a command moved to the background later and a workflow, all recognised from their tool result), a "stopped" or failed task notice or a queued prompt that was never handled, or a timer that died with the app (a `ScheduleWakeup`, or a session-only `CronCreate` job that was not deleted and had not fired, also when its result cannot be read; a timer is compared with the last record before the reconnect message, so one that fell due while the app was closed counts). When the hook cannot tell, the message goes through; it reads the transcript for at most 4 seconds, and only for this exact message, so an ordinary prompt is never slowed. Only a message whose whole body is the reconnect text, with at most the app's own delivery wrapper and its known artifact notice, is blocked; a message that quotes the text is not, and text in a prompt, a tool result or an assistant reply that looks like an interrupt marker or a task notice decides nothing, nor does a `timestamp` key inside a tool input (a record's time is its own). The chat shows "The reconnect message was not sent to the model: this chat had no unfinished work. Remote Control is reconnected." The reconnect message from 0.9.9 and earlier senders is recognised too.
* **session-sync:** the instruction the sending chat receives is shorter and cheaper: it lists the sessions once, sends all the messages together in one step, and does not wait, list again or read anything back.

### Added

* **session-sync:** the setting `rcRestore.quietReconnect` (default `true`). `false` restores the old behaviour, where every woken chat takes a model turn.

### Fixed

* **session-sync:** the exclusive-create lock files no longer let a write through unlocked at the moment another process deletes its lock. On Windows a lock file whose delete is pending answers EPERM, EACCES or EBUSY instead of "exists", and every lock took that for "this folder cannot hold a lock" and went ahead without one. That lost one of 24 writes in the two-process test on a Windows CI run. `connector-sets.lock`, the profile lock, `comment-watch.lock` and the home waiter's lock now treat those three answers as a held lock and wait up to their own limit (2 s in 25 ms steps; 300 ms for the waiter), then go ahead unlocked as before. A folder that cannot hold a lock at all (a read-only disk) still runs at once. A delete of a lock that answers busy is tried again, a stale lock that cannot be removed no longer spins past the wait limit, and `connector-sets.json` is read again on a busy answer instead of being read as empty.
* **session-sync:** a reconnect message no longer uses up the cross-org first-prompt notice, the restart claim or the other first-prompt notices of the chat it reached.
* **session-sync:** the README no longer says that every woken session costs one model turn.

## 0.9.10 - 2026-12-10

### Fixed

* **session-sync:** after an account switch a Remote Control link minted with `noHistoryBackfill: true` gave the phone a message-derived title instead of the desktop title. Every clear of a link now also appends the record's title rows to the transcript, the pending identity pass clears such a link after its rewrite, the live relink clears a suppressed link once per session when the transcript no longer names another sign-in (the 0.9.3 "reported, never cleared" rule is lifted for that case), and the switch-time identity pass queues a forced turn-end repair for a live session with Remote Control on. `accounts status`, `accounts ready` and the after-switch report print `Remote Control title not from the session: "<title>" (link minted without history; fix queued)` with its cause; `accounts ready` shows the warning `rc-title-suspect` (not a NO-GO) and `--json` adds `rc.titleSuspect`. The phone may keep one old, wrongly titled entry to archive on claude.ai.
* **session-sync:** the title warning only names sessions a repair pass can still clear. A session whose suppressed link already used its one clear, or whose link the guard leaves alone, is counted on its own line (no promise of a fix), and a session already reported as random-named or "Chat on <host>" is not warned twice. A Remote Control CLI that is idle after a switch and whose transcript still names the old sign-in has its CLI stopped once for the repair (one at a time, never mid-turn); the request is written only when none exists. The rows written after a link clear keep a newer title from the transcript, and the pending list re-checks the process list just before each write.

## 0.9.9 - 2026-12-10

### Fixed

* **session-sync:** the restart wake no longer tells a session not to resume work. The old message ended "Do not run any tools or resume any work", so sessions whose turn or background agents the restart stopped replied "ok" and stayed parked. The message now reads "Remote Control reconnect after the Claude app restart: reply ok. If the restart interrupted your work (a turn, background agents or tasks), continue it now; otherwise do nothing more." A woken session resumes interrupted work, so the turn can cost more than one word. The relink-check message used by rc-repair is unchanged.

## 0.9.8 - 2026-12-10

### Fixed

* **session-sync:** comments on an artifact the loaded account owns are relayed again. 0.9.7 assumed a desktop session could watch such an artifact live and skipped it in the comment sweep, but a local session that arms `ArtifactComments watch` there is refused too (wake state `not_armed`, reason `no_address`; only a cloud session can be woken), so those comments were never relayed. Every registered artifact is swept again, owned or not. The failure backoff (doubling to 24 hours, reset by a good read or a switch of the loaded account) and "no `comments-due` item when nothing is due" stay.
* **session-sync:** the hook that registers a session for the relay also treats a `no_address` refusal as a refusal, so a local session on an owned artifact is registered.
* **session-sync:** an entry 0.9.7 had marked as handed out (`rewatch` in `accounts/comment-watch.json`) is due again at the first sweep after the upgrade, with its failure backoff cleared; nothing to edit by hand. The mark is no longer written.

### Removed

* **session-sync:** the `comments-rewatch` home item and its steps in the `home` skill (sessions are no longer asked to re-arm the watch), and the `watchable` field of `comments list`.

### Tests

* **session-sync:** `comments` cases for an owned entry that stays due after a `no_address` refusal, owned entries in the sweep for either loaded account, and the upgrade from a 0.9.7 file.

## 0.9.7 - 2026-12-10

### Changed

* **session-sync:** the home chat is no longer woken every hour for a comment sweep that cannot find anything. An artifact owned by the loaded account is not due for a sweep (that account can watch it live), and no `comments-due` item, or waiter `new` exit for one, appears while nothing is due.
* **session-sync:** failed comment reads back off. Each consecutive `comments seen <url> --failed` under the same loaded account doubles the interval, up to 24 hours (before, it stayed at `comments.maxPollMin`, 60 minutes by default). A good read, or a change of the loaded account, starts the count over, so after a switch the artifact is tried at the next sweep. `comments list` and `comments seen` report `failures`, and `list` marks the entries the loaded account can watch (`watchable`).

### Added

* **session-sync:** a conversation the identity pass skipped because its CLI was running is fixed by the waiter soon after that CLI exits, not only at the next account switch. The switch-time pass and `accounts rc-identity --apply` record each skipped conversation in `accounts/rc-identity-pending.json`; the waiter checks only that list on its own poll (at most every 5 minutes, with no process listing while the list is empty; also while the app is down, after the stop's own pass and Remote Control restore; only while `rcIdentity.enabled` is on, Windows only), and for each entry whose CLI has closed and whose transcript has been quiet for 15 seconds runs the same rewrite with the same checks and backup, logging the outcome in `sync.log`. It never stops a CLI or touches a running file. A different loaded account is used as the target, an entry with nothing to change is dropped, entries expire after the pass day window, and a failing rewrite is given up after 3 tries. `accounts rc-repair <id> --stop-cli` drops the entry of the conversation it fixed.
* **session-sync:** the `Remote Control names:` line of `accounts ready` and `accounts status` (and their `--json`) shows how many conversations wait to be fixed when their CLI closes; `accounts rc-identity --json` reports `pendingAdded` and `pending`.
* **session-sync:** a `comments-rewatch` home item. The first `home check` after the loaded account becomes the owner of a registered artifact lists it, once per artifact per account load, with the sessions to ask (`sessions` with a `localId`, `noLocalId` for the rest). The `home` skill sends each session one message to arm `ArtifactComments watch` on that url and names the sessions without a `localId` in its report. When the loaded account changes away from the owner, the artifact goes back to the sweep.

### Tests

* **session-sync:** `accounts-rcidentity-pending` (24 cases).
* **session-sync:** cases in `comments` for owned entries, the rewatch item (once per load, back to sweep after a switch), backoff to the cap, resets, and no `comments-due` item when none is due.

## 0.9.6 - 2026-12-10

### Fixed

* **session-sync:** a Remote Control link still came back without history when the transcript held `history-suppression` rows, the third thing the CLI checks after `credential_org` rows and `preCompactOrganizations`. The CLI writes one with cause `restored_owner_mismatch` and adds a `migration` row at every load, so they never clear. The switch-time pass, `accounts rc-identity --apply` and `accounts rc-repair <id> --stop-cli` now delete those lines (same gates, same single backup). A dry run and `--json` count them per file.
* **session-sync:** on Windows the final rename of a rewritten transcript can fail with EPERM or EBUSY when another process briefly holds the file. It is retried a few times with short waits; if it still fails and the file is unchanged since it was read, the bytes are written in place (the backup exists) and the temp file is removed. The output says which path was used (`rename` or `in-place`; rc-repair text mentions it only for in-place). If the in-place write itself fails, the finished copy is kept next to the transcript and the output says the transcript may be truncated and names the backup.

### Tests

* **session-sync:** `accounts-rchistsupp`, plus cases in the three `accounts-rcidentity-*` tests.

## 0.9.5 - 2026-12-10

### Added

* **session-sync:** history no longer disappears from a Remote Control link after a switch. After a switch, conversations touched in the last 30 days that name the other account are rewritten to the loaded account (backup first); a conversation with a running CLI is listed and left.
* **session-sync:** `accounts rc-identity [--to <account>] [--apply] [--json] [--days N]`, a dry run unless `--apply`.
* **session-sync:** `accounts rc-repair <id> --stop-cli` also rewrites the identity rows (`--dry-run` shows the count).
* **session-sync:** the settings `rcIdentity.enabled` (default `true`) and `rcIdentity.days` (default 30).
* **session-sync:** `accounts status` and the after-switch report show how many conversations were rewritten and how many running CLIs were left.
* **session-sync:** the identity rewrite is safe to repeat: a file that fails is retried at most 3 times with growing gaps then left, the backup is `<id>.identity.jsonl`, the temp file is unique, size-checked and excluded from sync, the file time is kept, files written in the last 15 s are treated as running, `rc-identity --apply` takes the accounts lock, and the target org is the loaded org folder (else the newest) of the account.

### Tests

* **session-sync:** `accounts-transcript-identity`, `accounts-rcidentity-repair`, `accounts-rcidentity-switch` and `accounts-rcidentity-cli`.

## 0.9.4 - 2026-12-10

### Added

* **session-sync:** the CLI's cached identity now follows the app's account. After a switch the CLI kept the previous account's owner in `~/.claude.json`, so it minted Remote Control links as "Chat on <host>" with history hidden. session-sync stores each linked account's `oauthAccount` block in its own file, captures it before anything overwrites it, and writes the app account's block back at a switch, at session start and on `accounts cli-identity align`. Only that one key of `~/.claude.json` is touched and it is never printed.
* **session-sync:** `accounts cli-identity status`, `capture [--profile <folder>]` and `align [--dry-run]`, a `CLI identity:` line in `accounts status`, and the `accounts ready` warning `cli-identity-missing`.
* **session-sync:** the setting `cliIdentity.align` (default `true`). `false` stops every align and keeps capturing.
* **session-sync:** the align write is guarded against a concurrent CLI write: mtime, size and a hash of the bytes are re-checked before every rename attempt, the EPERM/EBUSY retries included. A symlinked config is written through to its real file. The CLI's own `.claude.json.lock` is waited for, not taken (its format is not documented). Our own leftover temp copies (older than 5 minutes) are swept from the config's folder.
* **session-sync:** a failed align (`no-config`, `write-failed`, `verify-failed`, `locked`, `raced`) is retried by the waiter on later passes with a bounded backoff (20 s, doubling, at most 5 minutes). The state file and the `CLI identity:` line carry a reason code.

### Tests

* **session-sync:** `accounts-cliidentity` (store, capture, guarded align) and `accounts-cliidentity-wiring` (waiter order, hook, commands, setting, status line, ready warning, no block data in output).

## 0.9.3 - 2026-12-10

### Fixed

* **session-sync:** sessions that claude.ai shows as "Chat on <host>" are now reported. After the 2026-12-10 switch the app's CLI (2.1.341) minted every resumed session's link with history hidden, right after the sweep's clear line, and the report still said 0 random names because it counted only gone-bounces. `accounts status`, `accounts ready` and the after-switch report now print the count, the link owner, the loaded account and the CLI version. `accounts ready` shows it as a warning (`rc-names-suppressed`), not a NO-GO. These sessions are reported only: clearing the link does not help, so no repair is queued.
* **session-sync:** the wake notice no longer says "quit Claude once from the tray icon" for links minted after the sign-in, which a quit never clears. After the app's own update relaunch it also drops "not a Windows restart".

### Tests

* **session-sync:** `accounts-rcsuppressed` (detection, the status line and attention, the ready warning, the wake notice).

## 0.9.2 - 2026-12-10

### Fixed

* **session-sync:** `accounts ready` no longer reports `mid-turn` for a held conversation whose Claude CLI stopped. On 2026-12-09 and 10 a parked session with no live process and no activity for hours kept the NO-GO until the desktop app quit, because the hold check never looked at the process list. Now `ready` reads it (the process helper rc-repair uses, which matches `--resume` and `--session-id`). With no CLI for the session and a clean read, the hold is a stale hold: a `held-stale` warning ("held copy of <title> has no running CLI: stale hold, safe to switch"), `staleHolds` in `--json`, no NO-GO. A running CLI, an unreadable process list or a record without a CLI session id keeps the `mid-turn` NO-GO. Holds are not released or rewritten, and `state.json` is unchanged. A stale hold no longer excludes the session from the checkpoint plan. `accounts status` still lists the held name.

### Tests

* **session-sync:** `accounts-ready` covers held with no CLI (GO plus the warning), held with a live CLI (NO-GO) and held with an unreadable process list, a record without a CLI session id and a clean empty list.

## 0.9.1 - 2026-12-09

### Fixed

* **session-sync:** the task-connectors warning no longer claims a task "will fail silently" on a connector that is in fact connected. After the 2026-12-09 switch, `home check` raised "grocery-list-daily-check uses a connector missing on the new account (Grocery List, Gmail, workspace-bridge)" although Grocery List and workspace-bridge were connected there and Gmail was waived on purpose. The check compared the task's connectors with the tool list of the first run after the switch, which is taken before the account's connectors have all arrived, and it never read the connector sets or the waivers. Now a suspect connector is dropped when the account's waivers cover it, or when the account's settled connector set captured after the switch lists it (by uuid, URL or name). A suspect that is still missing from a settled set is flagged as before.
* **session-sync:** with no settled set for the account yet (not captured, not settled, withheld, or captured before the switch), the finding is worded "unconfirmed" in `CONNECTORS-MISSING.md`, in the next session's context line and in the home item (key `taskconn:<switchMs>:<taskId>:unconfirmed`), and there is no toast. The next `home check` re-judges it once the set settles: it is dropped if the set lists the connector, and told again as confirmed (context line and home item, no toast) if the set lacks it. `accounts connector-check` and the after-switch report list unconfirmed tasks apart from flagged ones.
* **session-sync:** a flagged task no longer stays flagged. The stored flags are re-judged at every `home check` and every context take; an item whose connectors are now in the settled set, or waived, disappears, and the notice and flags files go with the last one. The peek (`home show`, `home check` listing, the waiter poll) judges in memory and writes nothing. A task that was told as unconfirmed and later turns out to be missing is told again as confirmed.

### Tests

* **session-sync:** `accounts-connectors-settled` (the live case, confirmed and unconfirmed states, waivers of another account, the peek writing nothing, flags clearing on read, the matching rules). `accounts-connectors` and `home-items` fixtures now give the account a settled set.

### Not changed

* **session-sync:** watches that fail to arm at resume time (a harness re-arm) are not added to the comment sweep. The transcript that was to show the failure alert holds no such alert: its only record of the lost watches is the generic "Artifact watches may have dropped on resume" note, and every artifact-comment-monitor record in it is `armed`. There is nothing to match yet; see the PR notes.

## 0.9.0 - 2026-12-08

### Added

* **session-sync:** a switch no longer needs a quit for a session started from claude.ai or the phone under the other account. The waiter keeps a detached copy of that session in each other account's folder, so it is already detached when that account loads, and the app no longer stops it with "policy". The owner's own copy is never edited. If a session that is already projected cannot be planned at some pass (its newest copy is unreadable or half written, say), its copies are left exactly as they are and the pass owes the session, so it is never relinked into one file by mistake.
* **session-sync:** `accounts ready --to <account>` forecasts it. It counts the Remote Control sessions that are ready for the target and the ones that are not yet, lists the pending ones in the `rcSpawn` JSON key, and raises the `rc-spawn-pending` warning (not a NO-GO) only when some are pending.
* **session-sync:** decision record `docs/adr/0001-foreign-spawn-projection.md`.
* **session-sync:** test `accounts-rcproject`.

### Changed

* **session-sync:** a full pass keeps the owner's Remote Control spawn live instead of detaching it for everyone.
* **session-sync:** rectify syncs a projected session by content, so its two copies (owner and projection) are two inodes and do not count as a conflict.

### Fixed

* **session-sync:** a full pass honours `rcRestore.spawnFix: off`.
* **session-sync:** a copy (and the copy the app loaded at a switch) counts as ours only when its inode, mtime and size all match what a pass recorded; a reused inode number no longer hides a parked session.

## 0.8.2 - 2026-12-08

### Fixed

* **session-sync:** the push and the pull skip `plugins/marketplaces/**`, `plugins/cache/**` and `plugins/repos/**` under `~/.claude`. They rebuild from the marketplace git repos, and an open rclone handle there made `claude plugin marketplace update` and `claude plugin update` fail with EPERM on Windows until the push exited. A pull no longer writes stale plugin caches from the remote and never deletes local plugin folders. `installed_plugins.json` and `known_marketplaces.json` still sync.
* **session-sync:** test `plugin-folder-excludes` (push and pull argument lists carry the excludes; the incremental scan skips the folders). `pull` takes a `runner` option like `push`.

## 0.8.1 - 2026-12-08

### Fixed

* **session-sync:** `accounts connector-add-web` (and every other `claude` call through the npm `claude.cmd` shim on Windows) no longer refuses a connector whose name has a space or whose url has a query string ("Grocery List: refused: the claude shim path or an argument holds a character that is not safe for cmd.exe"). The shim is now resolved to what it runs (the native `claude.exe`, or node plus `cli.js`) and spawned with no shell, so any argument passes intact. Only when it cannot be resolved does it run through `cmd.exe` with every argument double-quoted; there a quote, a percent sign, a trailing backslash or a control character is refused (so a url with `%20` needs the resolved route, which is the normal case), and the error names the connector, never the url. One shared helper (`spawnPlan`) serves `localentries` and `webadd`.
* **session-sync:** test `accounts-cmdsafe` (name with a space, query-string url, `&`, `|`, `^`, quote and percent refusals).

## 0.8.0 - 2026-12-08

### Added

* **session-sync:** CLI profiles. A claude CLI config folder signed in as your other account (`CLAUDE_CONFIG_DIR`) can be registered with `accounts cli-profile add <folder>` (also `remove`, `list` and `check`). The login is yours; session-sync probes a folder only with `claude auth status --json` and never reads a file inside it. Only `claude.ai` logins of a known account are accepted.
* **session-sync:** `accounts connector-add-web` gains `--to <account>` and `--all`. The route is the default CLI when it is the target account, otherwise a registered profile that is. `--all` adds the missing connectors one at a time. `accounts ready` and `accounts status` name the profile when the CLI route will run.
* **session-sync:** home items for the other account. A `restore-connectors` item with `route: "web"` is raised for a non-active account that has a profile and missing connectors; the home runs `connector-add-web --all --to <account>` with no question, since registering a profile is the consent. A new `connector-link` item carries the sign-in link of an add that waits, and the home hands it to one background browser worker in the app's browser pane. Hard stops go to you in one message per run.
* **session-sync:** `accounts/web-adds.json` records each waiting add (account, name, status, link) and clears the link when the add ends.
* **session-sync:** README section on setting up a CLI profile, its limits (provider consent per connector, the claude.ai session a link may need) and how a local MCP entry and a claude.ai connector with the same url differ. Skills `home` and `restore-connectors` describe the new route.
* **session-sync:** a profile route needs the profile registered for the target account and its live login to be the registered email (case-insensitive); an org-only match is refused. A multi-item run refreshes its per-folder claim before each item, and `connector-add-web --all` exits 1 when every item is skipped.
* **session-sync:** test `accounts-cliprofiles`.

## 0.7.0 - 2026-12-08

### Added

* **session-sync:** comment relay for artifacts the app's account cannot watch. When `ArtifactComments watch` is refused (the artifact belongs to the other account), a PostToolUse hook (and a PostToolUseFailure hook, for a refusal the tool reports as an error) registers the session, and the home chat reads the artifact's comments on a schedule and wakes that session when threads are new, have more comments or were reopened. The message names the artifact and thread ids and never copies comment text. A watch with `on: false` unregisters the session.
* **session-sync:** new `comments` command (`watch`, `unwatch`, `list`, `seen`, `seen --failed`) and a `comments-due` home item, with the matching steps in the `session-sync:home` skill.
* **session-sync:** config `comments.relay` (default true), `comments.pollMin` (10) and `comments.maxPollMin` (60), each settable with `config <key> <value>`. A sweep backs off up to `maxPollMin` while nothing changes and resets on any change.
* **session-sync:** the first sweep of an artifact reports open threads that already exist once and takes resolved threads as the baseline.
* **session-sync:** a failed read before the first good one no longer spends the first-sweep baseline; a thread id that names an `Object.prototype` member reports like any other.
* **session-sync:** test `comments`.

## 0.6.0 - 2026-12-08

### Added

* **session-sync:** one home chat for every notice. One session per machine is the session-sync chat (`home set`); only it is told about artifacts, connectors, after-switch checks, go-live results, local entries, link questions and restarts. Every other session is silent about them. New `home` command (`set`, `show`, `clear`, `check`, `ack`, `report`, `wait`) and new `session-sync:home` skill. `home wait` is a background waiter that exits when an unacknowledged item appears and writes a heartbeat. State under `accounts/`: `home.json`, `home-alive.json`, `home-ack.json`, `session-reports/`, `home-relay-*` and `home-offer-*` claims.
* **session-sync:** a new UserPromptSubmit command `lib/home-hook.mjs`, its own small entry point (like `artifact-hook.mjs`; the heavy modules load only after the cheap early exits, cold start about 93 ms against about 130 to 160 ms through `cli.mjs`). In a session that is not the home it tells the session to wake a home whose waiter is not running (silent `send_message`), or, with no live home, to offer one `start_session` card (once per item set, at most once per 24 hours). At most one evaluation per session per 5 minutes; interactive sessions only.
* **session-sync:** the SessionStart text of the home carries a banner (open items, how to start the waiter).
* **session-sync:** config `home.routing` (default true), `home.pollSec` (60), `home.waitMaxMin` (480) and `connectorParity.autoRestore` (default false), each settable with `config <key> <value>`; `config` shows the `home` block. With `connectorParity.autoRestore` true the `restore-connectors` skill skips its ask; its hard stops are unchanged.
* **session-sync:** tests `home-route`, `home-items`, `home-cli`, `home-hook` and `home-hooks` (the real hook entry points, with stdin JSON).

### Fixed (0.6.0 fix round)

* **session-sync:** `home wait` exits `new` once per item set (`home-wait.json`); a different set waits at least `--gap-sec` (default 60) after the last `new` exit; the guard clears when no fresh item is left. A second waiter exits `already-running` at once and leaves the first one's heartbeat alone. The heartbeat is written atomically and carries `pollSec`; it counts as fresh for 3 polls (never under 3 minutes); the poll interval is capped at 600 s.
* **session-sync:** relay claims. `home wait` (on a `new` exit) and `home check` take the `home-relay-<fp>` claim of the open item set, so no other session relays what the home is already handling. `home check` also takes the link question and the restart notice. Relay and offer claims and session reports older than 7 days are pruned.
* **session-sync:** `home report` takes repeated flags and names with spaces (`--needs-auth "Google Drive,Gmail"`); the silent reconnect text tells the session to quote each value. The start_session offer card carries a prompt and a background.
* **session-sync:** SessionStart with matcher `clear` runs `lib/home-hook.mjs clear`: when the record of the new session id carries the home's app local id, `home.json` follows the new id (silent, any other case does nothing). The `home` skill documents `already-running`, `home show` before re-arming, `--gap-sec` and the `clear` re-adopt.
* **session-sync:** last fix round. `home check` also claims the relay for the items left after its takes; the `/clear` re-adopt also runs at the first prompt (UserPromptSubmit) when the record already names the home's local id; the relay text names `session_id` and `message`; `home-hook.mjs` imports dynamically inside its try (an import error exits 0 silently); `home wait` takes an exclusive lock so two waiters started at once cannot both run (stale after the heartbeat window); the `--gap-sec` gap holds after the item set empties; a re-reported session report refreshes its time (no 7-day prune of a still-true report).

### Changed

* **session-sync:** a session that is not the home still checks its connectors after a switch, but the instruction is silent (no connector talk to the user) and ends with `home report` for anything still broken. It gets no after-switch nudge, no restore handoff and no artifact notice.
* **session-sync:** the SessionStart stale-sessions line is removed unless `home.routing` is false. It was inferred from stored ids and was often wrong. `accounts connector-stale` stays.
* **session-sync:** the `after-switch`, `accounts` and `restore-connectors` skills describe the home. `home.routing false` restores the 0.5.30 behavior exactly.

## 0.5.30 - 2026-12-08

### Changed

* **session-sync:** per-session connector notices are filtered by the session's own tool use. The reconnect notice, the after-switch session step (`accounts after-switch --session <id>` now returns `usedConnectors`) and the SessionStart stale line name only connectors the session's transcript actually calls (by any id the connector has had, or its `claude_ai_` name); a session that uses none gets nothing. `accounts connector-stale` lists only such sessions by default and counts the rest as hidden; `--all` lists every stale session. The SessionStart stale line no longer gives the account-level "has N of M". The account-level restore plan still requires full parity. The tool-use scan resumes at the last complete transcript line, matches `claude_ai_` names after Claude Code's name sanitising (also names holding `__`) and plugin-style `plugin_<plugin>_<server>` names, includes the session's subagent transcripts, resets its cache when the file shrinks or its mtime goes backwards, writes it atomically (no fsync, no `.bak`), and the reconnect check also uses the session record's own old ids. The first ask with no connector list known names a needs_auth row only when the session used that connector. Known limits: the first scan reads at most 24 MB from the end, a skipped session is not re-checked after the permanent skip marker, and the transcript is found without its cwd on the CLI path.

## 0.5.29 - 2026-12-06

### Fixed

* **session-sync:** `accounts ready --checkpoint` no longer skips a session whose only checkpoint marker has reason `pre-compact` (written by agent-companion at every compaction, not an offload by the session). Such a session is still sent the checkpoint message. The marker's `reason` is read, shown in the `accounts ready` text ("pre-compact, not an offload") and carried in the JSON checkpoint object. Markers with another reason, or none, behave as before.

## 0.5.28 - 2026-12-06

### Added

* **session-sync:** `accounts ready` lists the loaded account's sessions active in the last 60 minutes, each with its context size and whether a checkpoint marker is newer than its last turn. `accounts ready --checkpoint` builds a send plan for the line "CHECKPOINT: account switch (session-sync)" that the calling agent sends to those sessions (the command sends nothing itself). Only transcript tails are read, for type, timestamp, token counts and compact markers; no message text.
* **session-sync:** first-prompt notice after an account switch (UserPromptSubmit hook, `artifact-hook.mjs crossorg`). A session whose last assistant turn before the newest switch ran under the other account, with no compaction since, gets one warning with its next prompt: its earlier thinking is not carried over and the turn re-reads its whole context uncached. Once per session per switch (exclusive-create marker), so block mode blocks a prompt at most once and the second try passes. Config `crossOrg.prompt warn|block|off` (default warn; `off` exits before the switch history and the transcript are read; block applies only to a session the app lists as interactive, any other is warned instead). A prompt that is not due costs one small history read and one stat. Markers under `accounts/` (`crossorg-<hash>.json`) older than 30 days are removed whenever a new one is made.

### Changed

* **session-sync:** `accounts plugins` gap advice is more exact. A plugin that needs a config option names it ("needs config: <key>") instead of a bare install line, and an http-only plugin the account already has as a connector says "the account already has this as connector <name>: no install needed".
* **session-sync:** the `test` script includes `accounts-checkpoint` and `crossorg`.

## 0.5.27 - 2026-12-06

### Changed

* **session-sync:** one mirror mechanism. `accounts ready` used its own in-place copy and its own backup under `~/.claude/backups/rpm-session-sync-<version>-<date>`; it now calls the plugin mirror (`mirrorRpmCopy`): the same build, verify and swap by rename, the old copy kept in `accounts/plugin-backups/<account>/session-sync` (so `accounts plugins restore session-sync` undoes it), one line in `accounts/plugin-mirror.log` (`"via":"ready"`). It is not gated by `pluginMirror.enabled`. An app copy the running process itself sits in can be locked by the swap: `accounts ready` then reports it failed (run it from the CLI install). Backups made by older versions stay where they are.

* **session-sync:** `accounts after-switch` prints no session steps once the switch is marked done (with or without `--done`); a local entry held because the account has a connector at the same url shows as "held (account connector in use)" and is never listed as needing sign-in.

### Added

* **session-sync:** plugin mirroring across desktop accounts. The desktop app keeps its own copy of each claude.ai plugin per account and loads it in place of the CLI install, re-syncing it only about hourly, so an account lagged a `claude plugin update` by up to an hour. When a plugin's CLI install is newer than a matching app copy in any account folder, the copy is replaced by the CLI install. Copies match by plugin name (the app's marketplace name for ours is `agent-plugins`, the CLI's is `goodstuff`). Never a downgrade, never an equal or newer copy, never `manifest.json` or any app config; the app's own markers (`.in_use`) stay. The new copy is built beside the old one, verified file by file, then swapped by rename; a copy a running process holds is left whole and retried after 5 minutes.
* **session-sync:** `accounts plugins [--json]` (per account: app version, CLI version, state; plus the plugins one account has and another lacks, each with the command or step that closes it), `accounts plugins mirror [--dry-run] [--json]`, `accounts plugins restore <plugin> [--account <id>]` (puts the replaced copy back and holds that plugin until the CLI install moves on). The replaced copy is kept, the last one per plugin per account, under `accounts/plugin-backups/`; each mirror, restore, lock and failure is one line in the new `accounts/plugin-mirror.log` (`state.json` and `switch-history.json` are not touched).
* **session-sync:** the background waiter re-mirrors at most once a minute, and at once when `installed_plugins.json` changes, so an hourly re-sync that brought an older copy back is undone within a minute. Its own app copy is left to `accounts plugins mirror`, which then replaces the old waiter.
* **session-sync:** config `pluginMirror.enabled` (default true) and `pluginMirror.catalog` (default false: `anthropic_catalog` plugins are left alone unless you opt in).
* **session-sync:** the after-switch report has a `plugins` step: plugins missing from an account, and app copies behind the CLI install.

## 0.5.26 - 2026-12-06

### Added

* **session-sync:** `after-switch` skill and `accounts after-switch [--json] [--done]`: the whole post-switch check in one go. The waiter writes `accounts/post-switch.json` (an `early` report at the switch, a `final` one after the sign-in settles; names and counts only); the command builds the same report live and adds the Remote Control name check and bus failure count; the skill does the session-only steps and marks the switch done.
* **session-sync:** one nudge per switch: the first interactive session to submit a prompt takes it (exclusive-create claim), is told to run the skill, and no other session is asked. No nudge for a switch older than 12 hours or one already marked done; no SessionStart nudge. The nudged session gets only the nudge on that prompt; its reconnect and restore texts stay unspent until the skill marks the switch done. A session that is not interactive is remembered for the switch so its prompts stay at level 0.

### Fixed

* **session-sync:** the post-switch connector check no longer loses its comparison list: the list is computed before the "asked" marker is written, a set still loading is compared as partial, and a session told "the list is not known yet" is asked once more when it is (up to an hour after the switch). `accounts ready` words the line to match.
* **session-sync:** the `test` script includes `accounts-after-switch`.

## 0.5.25 - 2026-12-03

### Added

* **session-sync:** `accounts connector-add-web <name>`: adds one missing restore-plan item with `claude mcp add --web <name> <url>` (stdio piped, `BROWSER=none`, `windowsHide`; the CLI docs say it usually opens a browser, so whether this stops that is not verified against the real CLI, check on first use). It prints the first https link as soon as it appears, never opens it, then waits for the CLI's own poll and reports connected or timed out. `SESSION_SYNC_CLAUDE` overrides the binary (tests). Refuses an item that is not in the current plan, has no usable https url, or when the route is not available.
* **session-sync:** `accounts connectors --restore-plan --json` carries a `web` object (`available`, `cliEmail`, `cliOrg` 8-character prefix, `reason`), and `accounts ready` and `accounts status` print a web line. The route is available only when `claude auth status --json` reports the same org and (when both are known) the same email as the target account, signed in with claude.ai; only `email`, `orgId` and `authMethod` are read and nothing else is kept. A mismatch would add the connector to the wrong account, and changing the CLI login is yours to do.
* **session-sync:** `restore-connectors` skill: a link route ahead of the pane route when `web.available` is true (links given to the user, one click each in a browser signed in as the target email).

### Changed

* **session-sync:** the post-switch connector check also re-dials a failed row of kind `user` whose name is one of the plugin-managed local entries (live names from `local-entry`, today `bus` and `grocery-list`), silently, with one ToolSearch whose query contains the server name (the app's `reconnect_session_connector` refuses user-scope rows). Other failed user rows stay ignored; `needs_auth` handling is unchanged.
* **session-sync:** the check counts an expected connector as present when it has a row or the session already has tools named `mcp__<name>__*` (for example `visualize`, which has no row), so it is no longer called missing.
* **session-sync:** the `test` script now includes `accounts-stale-copy`, `accounts-connector-reconnect` and `accounts-webadd`.

## 0.5.24 - 2026-12-03

### Added

* **session-sync:** post-switch connector check. After an account switch the `UserPromptSubmit` hook (`artifact-hook.mjs restore`) asks each interactive desktop session, once per switch, to load the app's `session_connectors_status` and `reconnect_session_connector` tools, silently reconnect every `failed` connector or plugin row (failed rows of other kinds are ignored, none is mentioned), compare the names with the active account's captured connector set, and tell the user one line only for rows that need sign-in (`/mcp`) or connectors missing from the session; otherwise nothing is said about the check. Due when the session started before the latest recorded switch to the active account (old connector ids) or within 10 minutes after it (the app's partial-set window). One marker per session and switch time; never when no switch is recorded; combined with the restore wake into one instruction when both are due. With nothing due it costs two small reads (the switch history and the session's marker), no imports.
* **session-sync:** `config connectorParity.reconnectAfterSwitch <true|false>` (default true). `connectorParity.enabled false` also turns it off. `accounts status` shows how many sessions were asked after the latest switch.

## 0.5.23 - 2026-12-02

### Changed

* **session-sync:** the connector restore reminder fires once per account per switch. 0.5.22 copied the artifact ladder (up to 4 wakes, 30 min, 1 h, 2 h, counters reset when the captured set changed), and on 2026-12-02 it woke three sessions for one switch although the work left is a sign-in only you can do. Now one wake stamps the items it names and the account is done for that switch; only a newer switch to the account (`switch-history.json`, read only) makes it eligible again, and a change in the captured connector set does not. With no switch recorded it wakes at most once. State written by 0.5.22 (`wakes` 1 to 4 for the current switch) counts as done, so installing 0.5.23 stops further wakes for the current switch. The 30-minute claim file and the interactive-only rule stay; the artifact reminder ladder is unchanged.
* **session-sync:** the reminder text says it is the only one for this switch and that `accounts ready` keeps listing what is missing. `accounts ready` now carries a WARN (never a NO-GO) when the loaded account lacks connectors its other account has, and `accounts status` marks its "Connectors missing" hint as a WARN with the restore command.

## 0.5.22 - 2026-12-01

### Added

* **session-sync:** automatic connector restore wake. A `UserPromptSubmit` hook (`artifact-hook.mjs restore`) tells an interactive session to run `session-sync:restore-connectors` when the signed-in account has a restore plan the session can act on. One session per account per 30 minutes (exclusive claim); per connector wake budget 30 minutes, 1 hour, 2 hours, parked after 4, revived when the account's captured set changes or a newer switch is recorded. Cheap when nothing is due; every error exits 0.
* **session-sync:** `accounts connector-approve [--account] [--standing] [--org-name] [--provider <name>=<email>]`, `--list`, `--remove`: saved restore answers in `accounts/connector-sets.json`. `--restore-plan --json` carries them as `saved`. No provider account is applied unless the user named it.

* **session-sync:** plugin-managed local connector entries for servers with their own OAuth sign-in (`bus`, `grocery-list`): `accounts local-entry add|remove|list|apply|off`, configured per machine in `connectorParity.localEntries`. `apply` adopts an existing entry with the same name and URL, reports a same-name different-URL entry as a conflict, and otherwise runs `claude mcp add --transport http --scope user`. The toggle is `deniedMcpServers: [{serverName}]` in `~/.claude/settings.json`: held off while the signed-in account's set has the URL (the app would otherwise load both), released when it lacks it, loading when the account or set is unknown. Docs checked 2026-12-01: the settings reference lists `deniedMcpServers` (any settings file, `serverName` matches wherever a server is defined), and the MCP page says `claude mcp remove` on a remote server also deletes its stored OAuth tokens and client registration, so remove is not the toggle (it would force a new sign-in at every switch). Only that key is written, only for marks session-sync recorded, atomically with a `.bak`; `permissions` is never touched. Run by the waiter after a targeted pass, never a hook; `accounts ready` and `accounts status` add WARN lines only; one SessionStart notice per entry. `LOCALAPPDATA` is now passed to the hidden CIM launch.

### Changed

* **session-sync:** the `restore-connectors` skill rule "Only Connect or Add" also allows **Continue** inside the Add custom connector dialog (step 3 already told the subagent to press it), and the skill has a short local-entries section.
* **session-sync:** `session-sync:restore-connectors` skips the question when an approval is standing or was given since the last switch, and otherwise asks once and saves the answers. UI labels now match the app's pane (Settings > Connectors opens the Plugins page; search the directory and press Add; Add dropdown, Add custom connector with Name and MCP server URL, Continue, Add). The restore plan steps use the same labels.

### Fixed

* **session-sync:** local entries on a machine where `claude` is an npm shim (`claude.cmd`): the absolute path is resolved when a `local-entry` command runs and recorded (`claudePath` in `accounts/local-entries.json`) for the waiter, which has no PATH; a `.cmd` is run through `cmd.exe /d /s /c` with a strict argument check (unsafe characters are refused). `SESSION_SYNC_CLAUDE` still overrides. Entry names must start with a letter or digit.
* **session-sync:** the 30-minute retry gate of local entries now covers failed, conflicting and timed-out attempts (it was defeated for any entry that was never recorded), and `claude mcp list` runs asynchronously with a timeout so the waiter's tick never blocks. `accounts ready` and `accounts status` read the waiter's last recorded result with its time (`--live` runs it now); a missing or stale result is a WARN, never a NO-GO. The local-entries check no longer depends on `connectorParity.enabled`.
* **session-sync:** `~/.claude/settings.json` is re-read just before the rename (redone once on the new content, else given up and retried at the next check); the `.bak` is written only once, so it holds the original.
* **session-sync:** the connector restore wake no longer loads its modules on a prompt with nothing to do: a small marker (`accounts/restore-due.json`, the stat signature of `connector-sets.json`, `connector-waivers.json`, `switch-history.json` plus the end of a backoff) lets the hook exit before any import for level, parked and backoff accounts. Errors still exit 0 with no output.
* **session-sync:** read-modify-writes of `connector-sets.json` (wake counters, `connector-approve`, log capture) take a short exclusive lock (`accounts/connector-sets.lock`, stale after 30 s), so two writers no longer drop each other's change.
* **session-sync:** the restore plan said "no org known" for an account whose captured set sat in several orgs (copied records). The org now falls back to the app's own `skills-plugin/<org>/<account>` folder.

## 0.5.21 - 2026-12-01

### Added

* **session-sync:** connector parity at an account switch. The plugin records each account's connector set (name, url, uuid only) from the app's own refresh log into `accounts/connector-sets.json` on every live pass. `accounts ready` gets a `connectors-missing` NO-GO for connectors the target lacks, WARN lines (`connectors-unknown`, `connectors-unsettled`, `connectors-stale-capture`, `connectors-waived`, `connectors-off`), a `connectors` block and a `restore` key in the JSON.
* **session-sync:** a connector gap that cannot be confirmed (unsettled, withheld or stale data on either account) gives a WARN in `accounts ready`, never a NO-GO and never a false GO.
* **session-sync:** `accounts connectors [--json] [--backfill]` prints the sets and the diff; `--restore-plan [--to <acct>]` prints the read-only work list, ordered manual steps and hard stops. `accounts connector-waive <name|url> [--account] [--reason]` (`--list`, `--remove`) accepts a gap (`accounts/connector-waivers.json`). `accounts connector-stale [--days n]` lists sessions still holding the old account's connector ids. `accounts bus-failures [--since iso]` lists sessions with failed agent bus calls since the switch (status codes only, no result text).
* **session-sync:** the SessionStart hook tells once per switch how the new account's connectors compare and which sessions need one click (`accounts/connector-stale.json` marker, `connector-stale-told-*` claim). It reads only small state files.
* **session-sync:** new skill `session-sync:restore-connectors`: asks once per switch, then a background browser subagent adds the missing connectors in the desktop app's browser pane as the target account, stopping at any password, code, account chooser or unreadable consent screen, and ends with a copyable manual fallback.
* **session-sync:** config keys `connectorParity.enabled`, `connectorParity.staleDays`, `connectorParity.busUrls`. `accounts status` reads "Connectors missing" from the captured sets and tags the old estimate "(estimate from session records)".

## 0.5.20 - 2026-12-01

### Fixed

* **session-sync:** after an account switch the plugin itself puts every Code session back under its own Remote Control name. The switch sweep is level-triggered: a persisted record (`accounts/rc-sweep-done.json`, its own file; `state.json` and `switch-history.json` keep their shape) says which sign-in was swept, so a switch another process recorded first is still swept once, a restarted waiter does not sweep it twice, a second pass runs 4 minutes after the first (it catches CLIs that reconnected and minted a random-named link meanwhile), and a switch up to 24 h old is swept. The sweep clears links older than `rcRestore.days`. A sweep that could not take the lock or read the process list is not recorded as finished and runs again after a minute (while the switch is recent); a record that cannot be written does not turn every poll into a new sweep; a finished `accounts rc-sweep` by hand counts as the sweep of the current sign-in.
* **session-sync:** the turn-end repair helper retries a busy accounts lock with backoff and jitter for up to about 90 s before it keeps the request (three helpers ending at once used to leave two sessions on a random name). The waiter also serves kept requests of idle sessions itself (at most 5 tries; mid-turn looks do not count, and a session whose transcript was written within 2 minutes is treated as mid-turn), so they no longer wait for a next turn that an idle session never has.
* **session-sync:** the waiter's per-poll look at the switch history no longer re-reads up to 16 MB of the app's `remote-control.log` when the history lags; the parse is cached by the log's size and mtime.

### Added

* **session-sync:** `accounts ready` (text and `--json`, key `rc`) and `accounts status` report the Remote Control names: sessions with a random name now and whether their repair is queued, stale links left, spawn fix pending, and whether the switch sweep has run for the current sign-in. No sweep within about 5 minutes of the switch is flagged "needs attention" (and is a NO-GO reason `rc-sweep-missing` in `ready`). Read only.

## 0.5.19 - 2026-11-30

### Fixed

* **session-sync:** `accounts ready` no longer gives an instant NO-GO when the old waiter holds `accounts.lock` mid-pass. It waits for the lock to clear and retries the takeover for up to 45 s; `waiter.takeover` reports `attempts` and `waitedMs`. Still busy at the bound: NO-GO, with a reason that says to rerun.
* **session-sync:** `agent-companion/state/**` and `agent-companion/ci-budget/**` (directly under `~/.claude`) are left out of the sync. They are working files that change mid-copy and caused most sync.log errors.
* **session-sync:** the live pass now brings the loaded account's `scheduled-tasks.json` up to date in its run state (`lastRunAt`, `lastScheduledFor`, `missedRunScanFloor`), so a catch-up another folder already recorded is not run twice after a switch. Only those fields are raised; no task is added, dropped or reordered and no definition changes (an added or edited task still waits for the full pass). The file is re-read just before the write, compared once more right before the rename (an app save in between starts over on the app's copy, three tries; only the instant between that compare and the rename stays open, where an app save would be lost, with the backup of the earlier copy as the way back), backed up first (one backup per run-state write, kept 14 days like other merge backups), written by tmp + rename with the file's own mtime, and left untouched when nothing changes. A backup or rename failure (the app holds the file) leaves the write owed to the full pass and the rest of the live pass runs.

### Added

* **session-sync:** `accounts status` lists tasks skipped at the usage limit (`recordedSkips`, reason `global_limit`) with no run after the skip: "made up once when the app next loads" (the app's own missed-run scan still sees the slot; a skip leaves the run state as it was and the merge only raises it to runs that happened, so a recurring task gets one make-up however many runs were skipped and a one-shot is kept) and "will not be made up" (run state already past the skip with no run recorded). Detection only: no run state is rewound, because the newest-wins merge would undo it.

## 0.5.18 - 2026-11-29

### Fixed

* **session-sync:** the artifact share notice no longer repeats forever for an invite the user already accepted. Every notice is counted per entry (`wakes`, `lastWakeAt`, stamped when it is given, so a woken session that does nothing still counts); the next one waits 30 min, 1 h, 2 h, and after 4 the entry is parked: no more notices, shown as `needsUser` in `artifacts pending` and `list`. A status or link change through `artifacts mark` gives the budget back. A browser record only makes an `invited` entry due when it is under 24 hours old and either bound to an account or recorded after the invite went out (a days-old pane email no longer counts as the receiver's browser).

### Added

* **session-sync:** `artifacts mark <id> done --by-user` records that the user accepted a link themselves. The notice names it (and `mark <id> skipped --reason user-handles`) and carries each entry's id; the share-artifacts skill tells a session to use them.

## 0.5.17 - 2026-11-27

### Added

* **session-sync:** `accounts ready [--to <acct>] [--json]`, one command before an account switch. It lists the CLI cache's and the desktop app's copies of the plugin, backs up (`~/.claude/backups/rpm-session-sync-<ver>-<date>`) and mirrors an app copy older than the cache with Node fs (`.in_use` is never copied over or deleted), replaces a waiter older than the newest copy (in-process through `replaceOldWaiter` and the launcher when this copy is the newest, else a hidden `accounts rectify --json --no-remote` child from the newest copy, capped at 60 s; the whole command is bounded to about 100 s), and prints GO or NO-GO: behind session copies in the target account, conversations still running, the waiter's version, an app copy of the target older than the cache. Exit 0 GO, 1 NO-GO, 2 error (also a missing desktop store). The mirror writes the version label last, only after every copy and delete succeeded and the re-listed copy matches the cache; a folder of the cache that cannot be listed aborts it. `accounts rectify --no-remote` skips the remote check. `--to=<acct>` is accepted. App-owned `rpm/<acct>/<org>/manifest.json` lies outside the copy and is untouched; a failed mirror leaves its backup folder.
* **session-sync:** the SessionStart hook starts the waiter takeover in the background (`accounts rectify --from-hook` through the launcher, now allowed by `launch-detached`) when the live waiter is older than the running copy; the common case costs one small file read.

## 0.5.16 - 2026-11-27

### Fixed

* **session-sync:** a stale copy is no longer kept as the winner or reported as a conflict when it is only an older save. A conflict is now recorded only when another copy holds work the winner was continued from lacks (a later record time, or the same time and more completed turns, than the copy the app loaded) and its content differs. The base is read when the app loads the folder, once per episode.
* **session-sync:** a session the app has parked (saved in a folder it no longer has loaded) is held by the inode of the links the plugin itself made (`accounts/own-links.json`, a side file kept apart from `state.json`, with the folder of the winner each link came from). A copy of a link from that folder is superseded by a later save there; a copy that is not ours is held.
* **session-sync:** the one-time reset of holds made by an older version runs once (done-marker `accounts/holds-reset.json`, written before any hold is dropped), and not while an older-version waiter is alive.

* **session-sync:** ordinary saves after an account switch are never conflicts and make no backups, however many follow: a copy the other folder holds is superseded (relinked, no backup) when it is the inode the app loaded at the switch, or a link the plugin made from the winner's folder. A real stale continuation is reported once per episode (a switch or a new app run starts a new one), so a later one on the same conversation is reported again; the copy it displaces is always backed up first.
* **session-sync:** retention deletes only a backup file whose content sha256 matches its index line, and only for conversation-copy backups. Index lines written before 0.5.16 have no recorded path: their file is found among `name`, `name.1`, `name.2` ... by sha256, so a delete backup that shares the base name is never pruned and the old split-loser backlog becomes prunable after 14 days.
* **session-sync:** a pass that read the signed-in account before an account switch no longer links the old account's newest copy into the folder the app just loaded: the account is read again right before each re-link or delete, and a changed account defers the act to the next pass. A delete, memory, tasks or settings backup is no longer skipped because a prunable backup with the same content exists, so retention cannot remove its only copy.
* **session-sync:** `accounts rectify --dry-run` with the app running now runs the same targeted pass the waiter does (loaded and cooling folders, the snapshot a switch would retake), so its conflicts, hold reset and deferral are real predictions; it still writes nothing. `wouldRewriteNewer` flags a replaced copy that holds work the winner's base lacks, not a newer file time.

### Changed

* **session-sync:** a rectify pass backs up a copy before it replaces one that really differs (and a copy newer than the winner), in `accounts/rectify-backups/`. Backups of replaced conversation copies older than 14 days are pruned (index rewritten first, then the files, then empty folders). Delete, memory, tasks and settings backups are never erased.

### Added

* **session-sync:** `accounts rectify --dry-run [--json]` runs the rectify pass on a copy of the state and writes nothing (not the store, `state.json`, `own-links.json`, `holds-reset.json` or any backup folder). It lists the frozen copies it would update, the backups, additions, deletions, copies newer than the winner it would rewrite, conflicts and holds it would reset.

## 0.5.15 - 2026-11-26

### Fixed

* **session-sync:** the SessionStart connector check no longer scans at all, so a session start is never held by it (0.5.14 ran it in the hook, and its time budget did not hold: the first scans and the first task ran in full). The hook now only reads the marker, applies the 15 minute throttle and, when due, starts `accounts connector-check --background` as a hidden, detached node process (`windowsHide`, stdio ignored, unref) and returns at once. A claim file (`accounts/connector-check.claim`, stale after 30 minutes) lets only one background check run at a time. The background run does the full, unbudgeted check, records `lastCheckAt` and reports through the existing toast, `CONNECTORS-MISSING.md` and the once-only next-start context line. Only a task with a decided result (flagged or ok) counts as checked; a task with no run since the switch stays pending.
* **session-sync:** a check that started before a newer switch was recorded no longer writes flags, the notice or a toast for the old switch (the marker is re-read before each write, and the result is dropped when the switch time changed).
* **session-sync:** a `lastCheckAt` in the future (clock set back) no longer throttles the hook; the check is due.

## 0.5.14 - 2026-11-26

### Added

* **session-sync:** a connector check after an account switch. Scheduled tasks that use a connector not connected on the new account (on 11-25: demo-app-review-watch, grocery-list-daily-check, grocery-list-price-check, friends-example-suggestions) used to fail silently. The live pass now leaves a "check pending" marker at each recorded switch (`accounts/connector-check.json`; `state.json` and `switch-history.json` are unchanged). The SessionStart hook compares each enabled task's last run before the switch with its first run after it, from the run transcripts (tool names only). A connector the earlier run called, or the prompt file names by id, that has no tool in the later run is flagged; the same tools under another id are reported as "available under a different id; the prompt hardcodes <id>" only when the prompt hardcodes the old id. Tasks with no run yet stay pending; the marker retires when every enabled task is checked or after 8 days.
* **session-sync:** the alert is local: a toast (tag `connectors`, respects `notifications`), `CONNECTORS-MISSING.md` in the session-sync folder, and one SessionStart context line, each once per switch and task. No Discord, nothing sent outward.
* **session-sync:** `accounts connector-check [--since <iso>] [--json] [--dry-run]`; `--dry-run` writes no state and sends no notification.

### Changed

* **session-sync:** the SessionStart connector check runs at most once per 15 minutes per switch (last check time kept in the marker) and stops after about 1 second, leaving the rest pending. `accounts connector-check` is not throttled.
* **session-sync:** a new switch deletes the `CONNECTORS-MISSING.md` notice and flags of the older switch, so the notice never describes a past switch.

## 0.5.13 - 2026-11-25

Docs only. No code change.

### Docs

* **session-sync:** the accounts skill, the share-artifacts skill and the README now say that Editor access does not give the other account live Artifact comment watches (the accounts are in different claude.ai organizations), so after an account switch those watches stay off until the app switches back to the owner. Re-sharing does not fix it. Detection is agent-companion's (0.31.69 and later); the accounts skill points to its `artifact-watch.mjs scan` command for sessions that still need to resume.

## 0.5.12 - 2026-11-25

### Fixed

* **session-sync:** after an account switch, no Remote Control session comes back with a random name (`<project>-<adjective>-<noun>`) or a link without history. The cause: the switch sweep skipped sessions as "quiet" (transcript written in the last 120 s) because the app's own CLI teardown at the switch touches every transcript, and the next pass came only after those sessions had resumed with a link minted under the previous account. The switch sweep now clears a link minted before the switch (another account, or before the current sign-in began) even inside the quiet window, as long as no CLI process runs for that session (that check is unchanged and is the real safety condition). A link minted after the switch keeps the quiet gate.
* **session-sync:** the switch sweep now retries every 15 s for up to 3 minutes and stops early when nothing is left to clear, so a session skipped on the first pass (quiet, process list unreadable, a CLI still exiting, accounts lock held) is cleared before it can resume. A newer switch starts a sweep of its own and ends the older retry loop.

### Added

* **session-sync:** a session that still came back with a random name (idle, its CLI live, newest link minted after the switch with `noHistoryBackfill`, also when the CLI's own clear line already follows it) gets the same repair `accounts rc-repair <id> --at-turn-end` records. The Stop hook of that session runs it at the end of its own turn, so a CLI that is mid-turn is never stopped.

### Known limits

* A link that went A to B to A, whose transcript was touched after the switch, may not be a candidate at all.
* A session with a live CLI is retried by the sweep but never cleared by it; the bounce repair above covers the idle ones.

## 0.5.11 - 2026-11-22

### Fixed

* **session-sync:** a push now succeeds while Claude sessions are running. A file that changes or vanishes while rclone copies it (a live transcript, a `.claude.json`, a Windows file held open) used to fail the whole run with "source file is being updated" or "sizes differ", and the whole-run retries then repeated a 30-minute copy that could never settle. The main pass now runs with a single rclone retry and a JSON log, each volatile file is classified from the log, and only real failures (network, quota, auth, a missing remote) return `ok: false` and retry. Each volatile file is then copied to a private snapshot and uploaded once. A transcript (`.jsonl`) sent from a snapshot is cut at its last complete line and uploaded with an mtime 5 s older than the local file; a transcript that grew while it was copied counts as not yet current and is sent again next pass. A file that still cannot be settled (changing again, locked, gone) is deferred to the next pass and the manifest never advances past it, so the next push picks it up.
* **session-sync:** the older mtime on a trimmed transcript snapshot (5 s less than the local file) keeps a pull's `--update` from treating the shorter remote prefix as equal to the longer local file, so a prefix never overwrites a longer local file. The deferred push worker also runs up to 3 follow-up passes (30 s apart) while files stay deferred.

### Added

* **session-sync:** deferred files are reported three ways: `~/.claude/session-sync/deferred-files.json` (written after a pass that deferred something, removed after a clean one), a `deferred N file(s) ...` line in `sync.log` (and in the manual `push` output), and a `deferredFiles { at, count, byReason, names }` field in `status` (names capped at 20).

## 0.5.10 - 2026-11-20

### Added

* **session-sync:** `accounts rc-sweep [--before <iso>] [--dry-run] [--json]`, a one-shot relink of every session of the signed-in account whose last Remote Control link was minted before the current sign-in began (or before `--before`), whatever account minted it, plus the `noHistoryBackfill` links that are gone-bounces. It skips a session whose CLI runs, writes nothing while the process list cannot be read (it tries three times), has no cap, backs each transcript up first (as `rc-restore` does) and prints one line per session and a summary. `--dry-run` reads only. It works whatever `rcRestore.enabled` and `rcRestore.liveRelink` are.
* **session-sync:** `accounts rc-repair <id> --at-turn-end` for the session you are talking in (its CLI holds the link, so it cannot clear its own). It only records a request. A new `Stop` hook of that session sees the request when its turn ends and starts one hidden, detached helper that waits about 2 seconds, runs the `--stop-cli` repair for that session and deletes the request. The hook returns at once and never blocks or fails a turn. The session comes back on your next message, and Remote Control reconnects then with a fresh link named after the session title. No scheduled task or daemon is involved.

### Fixed

* **session-sync:** after an A to B to A account round trip, a session whose last link was minted under A before the round trip got a default `<hostname>-<adjective>-<noun>` name when Remote Control reconnected: the app retires an account's Remote Control instance at every switch, the CLI reattached to the dead link, then minted a neutral-named one. The relink (the switch sweep, the quit and logon relink, the live pass) now clears any link that was minted before the current sign-in began, whatever account minted it. A link counts as stale only when its upper time bound (the next timestamp after it in the transcript, else the transcript's modified time) is older than the sign-in start, using the ledger and the switch history, never `ownerAccountUuid`; a link whose neighbouring timestamps straddle the sign-in start is left alone.
* **session-sync:** the switch sweep no longer gives up when the process list cannot be read. At the 2026-11-20 switch the app was tearing down its CLIs, the list read as unknown and 43 stale links were left. It now retries with back-off for about 3 minutes (never writing while liveness is unknown), has a very high cap (1000 links) instead of 10, and a waiter that starts within 15 minutes of a switch (or the first time the app is seen running) sweeps at once instead of waiting for the next periodic pass.
* **session-sync:** the automatic passes clear a `noHistoryBackfill` link only when it is a gone-bounce: the entry before it is a different non-empty link. A link that follows a clear line, a transcript's first link, and any link of a transcript with a `history-suppression` line (every resume mints a `noHistoryBackfill` link there) are left alone, so the relink no longer loops and orphans a remote session each time. An explicit `rc-repair` still clears whatever you name.

## 0.5.9 - 2026-11-18

### Added

* **session-sync:** foreign Remote Control spawn records are detected and repaired at an account switch. A session started from claude.ai or the phone under the account that was signed in before a switch keeps a live `remoteControlSpawn` and `cse_` bridge ids of the old account, so every resume attaches to the old account's org and the app stops the session. With Claude stopped, the account pass, the quit step, the logon step and the watcher's stop step now back the record up (byte for byte, under `accounts/rc-restore/backup/<stamp>/`), then edit it in place (one inode, so every hard link shows the change): the spawn gets `detachedAt` exactly as the app writes it, and the foreign ids leave `bridgeSessionIds`. Own-account, already-detached and undated records are never touched; nothing is written while the app runs (the wake hook and the watcher only report, "pending, fixed at the next quit or switch"). A record whose unedited round trip is not byte-identical is left alone and reported.
* **session-sync:** `accounts rc-spawn-fix [--dry-run] [--json]` runs it by hand (a real run needs Claude stopped; `--dry-run` reads only and works while it runs). Setting `rcRestore.spawnFix` (`auto` default, or `off` for no automatic repair; also `config rcRestore.spawnFix`), independent of `rcRestore.enabled`.
* **session-sync:** `accounts status` lists the sessions flagged now and the ones fixed earlier, and `sync.log` gets one `rc-spawn: found N, fixed M, pending P, skipped S` line per pass that found something.

## 0.5.8 - 2026-11-18

### Added

* **session-sync:** `accounts rc-repair <localSessionId|cliSessionId> [--stop-cli] [--dry-run] [--force] [--verify] [--json]`, the file-side steps of the standing fix for a Remote Control session that shows a random name while its Claude process runs. It refuses a mid-turn session, a link already cleared or healthy (without `--force`), a live CLI without `--stop-cli`, and an unreadable process list. With `--stop-cli` it stops only the `claude.exe` whose command line holds that exact `--resume <id>` (hidden), confirms it is gone, backs the transcript up, and appends the CLI's own clear line. `--verify` prints the last link id, whether it has `noHistoryBackfill`, and PASS or FAIL. Works whatever `rcRestore.enabled` is; never prints a command line.
* **session-sync:** the accounts skill has a new section, "Random Remote Control name on a running session", with the seven-step procedure (app tool `set_remote_control` off, `rc-repair`, wake, `set_remote_control` on, `--verify`, archive the old entry on claude.ai), and its description now loads it for "random Remote Control name" and "RC name wrong".

## 0.5.7 - 2026-11-18

### Added

* **session-sync:** the live relink. While Claude runs, a stale Remote Control link (a `noHistoryBackfill` random-name link, or one minted while another account was signed in) is cleared in place for a session whose CLI is not running, so its next connect makes a titled link. Gates: no live `claude.exe` for that conversation (an unreadable process list clears nothing), transcript quiet for 120 s, not mid-turn, never the hook's own session, everything re-checked right before the write, a backup first, the CLI's own clearing line, a second process check afterwards (logged as `raced`), at most `rcRestore.liveMax` per pass, no process is ever stopped. It runs in the wake hook before the first prompt after a restart gets its instruction, in the background watcher every `rcRestore.liveEveryMs` while the app runs, and as a sweep of every session at an account switch. One `sync.log` line per pass that found candidates.
* **session-sync:** `accounts rc-restore --live [--all] [--dry-run] [--json]` for one pass by hand; `--dry-run` lists what it would clear with the reason and the skipped counts. Settings `rcRestore.liveRelink` (`idle-only` default, or `off`; also `config rcRestore.liveRelink`), `rcRestore.liveMax` (10) and `rcRestore.liveEveryMs` (600000).
* **session-sync:** a link ledger (`accounts/rc-links.json`) and an account switch history (`accounts/switch-history.json`, seeded from the app's `remote-control.log`) record which account a link was first seen under.

### Fixed

* **session-sync:** the relink no longer treats a link as foreign because its `ownerAccountUuid` differs from the signed-in account. That stamp is the CLI's cached identity and was the same on healthy links, so 0.5.6 would have relinked 29 sessions where 3 needed it. Foreign now means first seen before the last account switch (per the ledger and the switch history); a link that cannot be dated is left alone.

### Changed

* **session-sync:** the `rc-wake` hook timeout is 30 s (was 10): the prompt that claims the restart runs the live relink, which may list processes up to three times.

## 0.5.6 (2026-11-17)

### Added

* **session-sync:** the Remote Control relink now also runs when you shut Windows down or restart it instead of quitting Claude from the tray. On a Windows power-off the app dies with the session and the waiter cannot start a process, so the relink stayed owed. A hidden per-user "At log on" task, "session-sync RC restore", now runs the new `accounts rc-restore --if-app-stopped` before Claude starts (it starts about 85 s after logon). If the app is stopped and a relink is owed it runs the same relink as the quit step (after a backup, each write checked against the app's lock marker); if the app is running, or starts mid-way, it writes nothing more and the relink stays owed; with nothing owed it exits quietly. It logs one line to `sync.log`.
* **session-sync:** `accounts rc-restore install-logon-task` and `uninstall-logon-task` (both idempotent; Windows only, a no-op elsewhere) and a setting `rcRestore.logonTask` (default true; false opts out and removes the task; the two commands save it too, so a removal is not undone at the next session start). The task is installed automatically at a session start while `rcRestore.enabled` is on. It runs `wscript.exe //B` on a small shim in `~/.claude/session-sync/` that starts node with window style 0 (no console flash); a launcher next to it resolves the newest installed session-sync copy (the plugin cache, then the marketplace clone), so the task survives plugin updates.
* **session-sync:** artifact sharing works both ways with Claude in Chrome as a second agent-driven browser. Register it once (`artifacts pane <email> --browser chrome --account <id>`; a separate Chrome profile signed in as the other account, the Claude extension connected to it, Chrome left running). An overflow-account session then sends its own artifacts from Chrome and the other account's from the pane, and the subagent clicks Accept in the receiver's browser, so no link needs tapping when both browsers are reachable. Chrome is reachable only from sessions of the account its extension is connected to and is never launched by an agent: when it is not connected the work waits. New `artifacts chrome-unavailable` and `pending --with-invited`, an `accepted` status, and `reachable` in `artifacts pending`.

### Fixed

* **session-sync:** an older plugin copy no longer replaces a newer running waiter (versions are compared as semver; the same version is replaced only when the code hash differs), so a lagging app copy cannot kill the waiter that runs the quit step.
* **session-sync:** after a Windows restart that left the Remote Control relink owed, the first prompt of the next app run records `accounts/rc-relink-owed.json` and tells you once to quit Claude from the tray and reopen it.

### Changed

* **session-sync:** the artifact-share trigger no longer waits for an account switch. A session is asked to share when a browser its account can reach can send a pending entry or accept an invited one, for entries older than about 2 minutes, at most once per 30 minutes per account (the claim is time-based, which also fixes a claim that stayed stuck when entries of both accounts stayed pending across A to B to A to B), and with a 30-minute back-off after a run reports Chrome unavailable.

## 0.5.5 (2026-11-17)

### Added

* **session-sync:** a custom tray icon: an original sync glyph (two circular arrows on a blue disc with a navy edge), 16 to 256 px, generated by `scripts/make-icon.mjs`. One icon for all tray states.
* **session-sync:** new artifacts are invited to the other linked claude.ai account when you switch accounts. A `PostToolUse` hook on the `Artifact` tool queues every newly published artifact (a publish with no `url`, including a create from a `type_url`) with the account the app runs as; after you switch to the other account, a `UserPromptSubmit` hook tells one session (exclusive claim, nothing otherwise) to run the new `share-artifacts` skill in one background browser subagent. The subagent sends an Editor invite from the desktop app's browser pane (signed in as the owner) and records the invitation links; the session gives you the links to Accept, then checks `Artifact` `read` for "(writer)". Public artifacts are skipped, artifacts owned by an account no driveable browser holds stay pending. Drive the UI only: no browser window is opened by a script and claude.ai's APIs are never called.
* **session-sync:** `artifacts pending|list|mark|forget|pane` commands for the queue, and settings `artifactShare.enabled` (default on once accounts are linked) and `artifactShare.email <account id> <email>` (the two account emails, set once: the plugin never reads the app's account fields).

## 0.5.4 (2026-11-17)

### Added

* **session-sync:** Remote Control comes back by itself after you restart the Claude desktop app (Windows; macOS and Linux do nothing). After any restart, Remote Control is off for every Code session, and after an account switch the CLI can reattach to links that were minted in a cross-account fallback (random names, and renames never reach them). Three steps now run on their own:
  * **Relink** (Claude closed): for the current account's conversations active in the last 3 days, a saved link whose last `bridge-session` entry is a fallback link (`noHistoryBackfill`) or belongs to another account is cleared with the CLI's own clearing line, after a backup, once. The next connect makes a fresh link named after the session. Only `bridge-session` lines of a transcript are read.
  * **Free restore** (Claude closed): up to 4 of the most recent distinct conversations that had Remote Control on (a conversation that a linked account keeps in several org folders counts once; sessions with the Remote Control switch on come before ones that only have an old link in their history; one the user switched off is never touched) get the markers the app's own launch pass reads (`remoteControlLiveAtUpdateQuit` and `remoteControlAutoEligible`), so the app reconnects them when it starts, with no model turn. The marker is kept fresh while Claude stays closed (it must be younger than an hour when the app starts). `interruptedByQuitAt` is never written. Records are edited in place, so linked-account hard links survive. After the next start the watcher logs what the app did (its `outcome`: ran, gate_off, flags_not_fetched), because the server decides whether the launch restore runs.
  * **Wake the rest** (Claude running): the first real prompt of an interactive session after a restart (a `UserPromptSubmit` hook, claimed once per restart so exactly one session acts) tells that session's agent to list the sessions and send each active one that is still off (at most 4, the most recently active first) a one-line no-op message, then report "Remote Control: N sessions reconnected, M still off". Scheduled and unattended sessions never take that role.
* **session-sync:** you are told: a tray balloon at the start and at the end of the quit-time relink and restore, with counts.
* **session-sync:** new settings `rcRestore.enabled` (default on), `rcRestore.days` (default 3, 1 to 90), `rcRestore.wake` (default on; off keeps relink and the free restore and drops the wake step) and `rcRestore.wakeMax` (default 4, 1 to 50: the most sessions one restart wakes). Cost, stated plainly: every wake-up is one model turn in the session that is woken. The reply is one word, but the turn re-reads that conversation, and after a restart the prompt cache is usually cold, so a long conversation costs more than a short one. The relink and the free restore cost nothing.
* **session-sync:** the watcher now also runs for a single, never-linked account when `rcRestore.enabled` is on, so the restore works without linking accounts.

## 0.5.3 (2026-11-17)

### Added

* **session-sync:** switching accounts in the Claude desktop app after the link is seamless. Sign out, sign in to the other account, switch back, sign out with conversations running, or sign in with a never-linked account: the account you just signed in to shows every conversation, current and resumable, with no restart and no quit prompt. The waiter process is now also a watcher (`accounts wait`, started by the session hooks with Claude's first Code session through the hidden launcher): it follows the app's config (which account is signed in) and the folders, and about 2 seconds after a save every folder the app has not loaded is current. The folder the app has loaded only gains new names; the account you just left is left alone for 15 seconds after a switch; a conversation a parked session still writes in the account you left is never re-linked or deleted there. Events are only hints: a 30-second poll does the same work.
* **session-sync:** a conversation saved at the very moment of a switch and then continued from the older copy is resolved without a prompt: the newest version wins everywhere, the displaced one is copied to `rectify-backups`, and `accounts status` lists the case. A notification appears only when the older copy pointed at a different transcript. A conversation still running in the account that was left is listed in `accounts status` (an idle copy in the signed-in account is reported, not prompted).
* **session-sync:** the loaded folder is never rewritten, and every re-link or delete re-checks its target right before acting (changed inode or modified time, or a `.tmp` sibling, leaves it for the next pass).
* **session-sync:** test coverage for the switch cases (fixtures, a seeded random sweep of switch/save/delete/quit sequences, the watcher loop with injected events, and the session-start hook), and a rehearsal in `scripts/verify-accounts-scratch.mjs` that runs every switch case over a scratch copy of a store.

### Fixed (review round)

* **session-sync:** a write the app made after the last time a folder was unloaded is only "held" (kept, never overwritten) when the unload time is known. With no known unload (an upgrade from 0.5.2, a switch before the first Code session, a watcher that was not running) the copies that drifted apart in the live store now converge on the newest write, and the quit pass no longer overwrites it. A held name is recorded when it is seen, so a later link to it from another folder does not release it.
* **session-sync:** a conversation that saves every turn no longer fills `rectify-backups`: the previous version of the same lineage, which the app itself replaced, is not backed up each time. A version from another history, and every displaced copy of a conflict, is still backed up.
* **session-sync:** a pass reads and parses only the records that changed since the last one (a cache keyed by file, inode, modified time and size); an idle pass parses none.
* **session-sync:** whatever the waiter runs while Claude is closing or closed (the link, an unlink, the full pass at the quit) is announced with the progress icon and balloons (a notification on macOS and Linux; `config progressIcon false` turns it off), and a settled, closed watcher asks the system about Claude only every 10 minutes instead of every 30 seconds.
* **session-sync:** a waiter left by another build is replaced: the waiter claim records a hash of the plugin code, and `accounts rectify`, push and pull end (never mid-pass, only when proven to be a waiter) a watcher whose version or code differs. The SessionStart hook still only joins a waiter.
* **session-sync:** a rewrite of `config.json` that does not change the signed-in account no longer triggers an immediate pass, and a watcher that cannot read its claim once (an antivirus scan) looks again before it gives up.

### Changed

* **session-sync:** once the accounts are linked nothing asks you to restart or quit Claude, including `accounts status` (its first line no longer reads "Restart Claude to sync your accounts"). The only such prompt is the one-time notice for an account that is not linked yet; it is shown once per account.
* **session-sync:** the waiter no longer exits after the link or a full pass while Claude runs: it stays as the watcher and runs one full pass per quit, only when one is owed.

## 0.5.2 (2026-11-16)

### Fixed

* **session-sync:** `accounts go-live` (and the waiter) now notice that you quit Claude on Windows. The process probe used to exit with code 1 when no `claude` process existed, which was read as "unknown", so the link never started after a real quit. The probe now prints an end marker and exits 0; an empty list means "not running", and only a missing marker means "unknown". The link starts about 1 to 1.5 seconds after the last Claude process ends, with the lock-file check held as before.
* **session-sync:** a restart of Claude is noticed by the lock file's creation time (a latch), so a quit followed by a quick reopen is logged and does not corrupt anything: a reopen after the link has begun is caught by the existing guard, which aborts safely and lets the runner retry.
* **session-sync:** when the process probe stays unknown for 10 seconds while the lock marker is gone, the go-live log and the waiter log say so, with the probe's exit status and error text.

* **session-sync:** replacing a waiting runner (running `accounts go-live` again) now ends a process only when it is proven to be that runner: its command line holds `golive-run` and it started no later than the claim. A claim whose pid belongs to some other program (a pid reused after a crash or reboot) is dropped as stale and the other program is left alone. If the operating system cannot be asked, nothing is ended. The phase is read again right before the end, so a runner that has already begun the link is never ended.
* **session-sync:** a runner that lost its claim to another runner ends by itself instead of carrying on beside it, and a claim file that vanished is taken back.
* **session-sync:** `accounts go-live` and `accounts answer yes` replace a waiter left by an older version of session-sync (same identity check, never while it holds the accounts lock), so the old waiter's blind spot for a quit on Windows cannot keep a link waiting. The SessionStart hook still only joins a waiter and never asks the system about it.
* **session-sync:** a rollback that did not finish, or whose files do not match the backup, no longer starts Claude again: the first saves of the app could rewrite the files you are told to look at. The message says so.
* **session-sync:** while the process check cannot answer, the runner looks every 30 seconds instead of twice a second (after 20 quick tries) and says why in `accounts status`.
* **session-sync:** the progress icon is started outside the runner, so it outlives it and the closing balloon is shown. If Claude is reopened while the link is under way the icon is taken away and a new one is shown for the next link. The question the agent asks about a restart now starts with the question.

### Added

* **session-sync:** a progress indicator while the go-live runs with Claude closed. On Windows a tray icon (a hidden PowerShell helper, no console window, no focus steal) shows the step ("Syncing accounts: backing up and linking", "checking", "reopening Claude", "finishing"), a balloon when the sync starts and one with the result (done, rolled back, needs attention) when it ends, then removes itself. Double-clicking the icon opens the go-live log. The helper reads the result file and exits by itself if the runner dies. macOS shows a notification at the start and at the end, Linux does the same with `notify-send` when it is installed. `config progressIcon false` turns it off; the go-live itself is unchanged.


## 0.5.1 (2026-11-16)

### Fixed

* **session-sync:** `accounts go-live` no longer gives up after 30 minutes. The wait for you to quit Claude has no time limit (the later check and rollback waits have none either, so a linked but unchecked store is never left for you to sort out). The link starts as soon as the app stops: the runner looks twice a second and calls the app stopped on two readings half a second apart, so it begins about 2 seconds after the quit instead of up to 40.
* **session-sync:** the runner survives a reboot or a crash while it waits. A session start restarts the runner of a go-live that is waiting (dead process or stale heartbeat), once, through the hidden launcher, never beside a live runner, never for a failed or finished go-live, and never more than five times without a runner coming up.
* **session-sync:** running `accounts go-live` again while a runner waits for the app to stop replaces it with one from the current plugin version and keeps the go-live id and state (the wait holds no lock and changes nothing). In any other phase it leaves the runner alone.
* **session-sync:** Claude is started again in every end state reached after it was quit: right after the verified link, right after a rollback, and also when the go-live fails or the runner stops on an error. `--no-relaunch` still opts out.

### Changed

* **session-sync:** the link prompt leads with one line: "Restart Claude to sync your accounts: quit Claude from the tray icon or app menu, the sync starts right away and Claude reopens by itself when it is done." It is shown only for an account that is not linked yet (the SessionStart question, `go-live`, `accounts status`), once per new account. After the link nothing asks you to restart or quit: owed work waits for your next normal quit and finishes silently, and a routine full pass sends no notification. A notice is only for a real problem.

## 0.5.0 (2026-11-16)

### Features

* **session-sync:** `accounts go-live` does the whole link in one command. It records your yes and starts one hidden background runner that survives quitting Claude. The runner waits for the app to stop, takes the backup, links, verifies that every folder holds every conversation, starts Claude again, waits for every copy of session-sync (the app's and the terminal install) to be able to link, runs a rectify pass and checks the remote for duplicates. A failed link or check rolls back by itself. Running the command again resumes an unfinished go-live.
* **session-sync:** `--quit-app` has the runner ask Claude to quit a few seconds after it starts (macOS). On Windows and Linux the command says to quit from the tray icon or the app menu, and the runner waits. A synthetic Windows session-end message was tested on a throwaway Electron app: it ends the process about 100 ms after the event, before the app's own asynchronous shutdown can finish, so it is not used.
* **session-sync:** the next SessionStart reports a finished go-live once (status, counts, anything that needs you, the log path), and says so while the runner is still working after the restart.
* **session-sync:** `/session-sync:accounts` has the go-live steps for an agent and an after-go-live checklist (connectors, custom connector URLs, artifact shares, what to copy by hand, reading the other account from the terminal).

### Fixed

* go-live checks the link only with the app stopped and after one full pass, so a good link is never rolled back because the app was reopened. The automatic rollback is exact when the app has not run since the link, is not retried once a finished rollback reports files that do not match, and then names those files and the snapshot.
* go-live also judges the copy of session-sync that terminal sessions run (the install in ~/.claude/plugins). A stale one pauses push, and the report says how to update it.
* The runner keeps its claim fresh with a timer, so a long step no longer lets a second runner start. A go-live that failed with push paused says so in the session report and in accounts status.
* The SessionStart hook starts the waiter and a resumed runner through a small detached helper, so the hook itself never runs PowerShell.
* The remote duplicate check treats a remote that was never pushed as 0 records and 0 duplicates, with a note. Only a real rclone error is reported as needing attention.

## 0.4.0 (2026-11-16)

### Features

* **session-sync:** link conversations across claude.ai accounts. Every Code-tab conversation appears in each linked account's folder as a hard link to one file; a rectify pass repairs what the app's atomic save breaks (newest copy wins, the older one is backed up first) and propagates new conversations and deletes.
* **session-sync:** scheduled tasks, the backlog, per-account settings and Cowork memory are kept in step across the linked accounts by three-way merges against the last full pass. Task run times merge by newest, so a switch never double-fires a catch-up.
* **session-sync:** `/session-sync:accounts`, a guided setup: what is shared, link, unlink, rollback, and the claude.ai-only checklist.
* **session-sync:** `accounts` commands (`status`, `answer`, `link`, `rectify`, `unlink`, `rollback`) and the `accountLink` setting (`ask`, `auto`, `off`; env `CLAUDE_PLUGIN_OPTION_ACCOUNTLINK`).
* **session-sync:** `accounts status` lists connectors, published artifacts and plugins the signed-in account lacks, and the local tasks that will catch up once on the next load.

### Changed

* Push uploads each conversation once, from its home folder; mirrored names never upload. Push and pull run a rectify pass first and after.
* The SessionStart hook asks once per account pair before anything is linked. Nothing runs until the user answers yes or sets `accountLink` to `auto`.

### Safety

* A verified backup and a standalone `rollback.mjs` (Node only) come before the first link. Displaced and deleted files are copied to a backup folder, never erased.
* The full pass needs the desktop app stopped; while it runs only a live pass adds new names. A hidden waiter finishes the work after the app exits.
* Do not downgrade to 0.3.0 while linked: it has no push filter. Run `accounts unlink` or `accounts rollback` first.

## [0.3.0](https://github.com/GoodStuffSoftware/agent-plugins/compare/session-sync@v0.2.1...session-sync@v0.3.0) (2026-09-24)


### Features

* session-sync plugin — roam Claude conversations, sidebar included ([bf1560f](https://github.com/GoodStuffSoftware/agent-plugins/commit/bf1560f2620bc7f5e655c125eead2c8d891217b6))
* **session-sync:** configurable backup location, not an env var ([655db2d](https://github.com/GoodStuffSoftware/agent-plugins/commit/655db2de9f26e6ce342b4dce7f5d9bb2ec87a886))
* **session-sync:** incremental push from a local manifest, and real setup instructions ([d3f94b7](https://github.com/GoodStuffSoftware/agent-plugins/commit/d3f94b79fd89259764baa64217d923993b675fdc))
* **session-sync:** never silently lose a conversation on pull ([c74da51](https://github.com/GoodStuffSoftware/agent-plugins/commit/c74da5124e301987f2bd1d6ace83a6cfa556b055))
* **session-sync:** support a local remote, and stop pacing it like a cloud one ([8730912](https://github.com/GoodStuffSoftware/agent-plugins/commit/8730912bd82081edc33cf2e425af3f4a24c6a39d))


### Bug Fixes

* **session-sync:** --files-from cannot be combined with --exclude ([f5a86a3](https://github.com/GoodStuffSoftware/agent-plugins/commit/f5a86a3a0436c3b547b0301f06ee6ad0ae094d1d))
* **session-sync:** anchor the session-sync exclusion to the sync root ([68c867f](https://github.com/GoodStuffSoftware/agent-plugins/commit/68c867f4099d74e5b42ad52a9cbdeec9861d9fde))
* **session-sync:** bound the toast-registration PowerShell call; v0.2.1 ([8787dd3](https://github.com/GoodStuffSoftware/agent-plugins/commit/8787dd35222dedd875f282c956b860615e5cbf2c))
* **session-sync:** hooks fire per conversation — scope them, and lock the sync ([2349fd7](https://github.com/GoodStuffSoftware/agent-plugins/commit/2349fd77e0c964802c348fb46f5ad3ce249b3211))
* **session-sync:** restore resume on SessionEnd; debounce now coalesces, never drops ([f1fa342](https://github.com/GoodStuffSoftware/agent-plugins/commit/f1fa3429a632f3a1abe942de427ab3e087efc72f))
* **session-sync:** run SessionStart/SessionEnd hooks in exec form ([b36a767](https://github.com/GoodStuffSoftware/agent-plugins/commit/b36a767e284f2fd17c339a51ef652760747981c8))
* **session-sync:** run SessionStart/SessionEnd hooks in exec form ([#2](https://github.com/GoodStuffSoftware/agent-plugins/issues/2)) ([35813b1](https://github.com/GoodStuffSoftware/agent-plugins/commit/35813b12298c654a9581cf3dda61817ab41a2b2a))
* **session-sync:** stop the self-sustaining sync loop, survive long pushes, and cut notification noise ([67da58b](https://github.com/GoodStuffSoftware/agent-plugins/commit/67da58be07746183adfdf0da584ea8e5858029e5))
* **session-sync:** tell the user once when sync is not configured ([1b1286a](https://github.com/GoodStuffSoftware/agent-plugins/commit/1b1286a303e4fb8ceaa7d43c11efd6e0a0dfb886))
* **session-sync:** toasts no longer flash a console window on Windows ([c663ba1](https://github.com/GoodStuffSoftware/agent-plugins/commit/c663ba1ffbfeed23211de25ae157b7ef792db2f8))
