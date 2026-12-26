# 0003: keep the home re-arm a background wait, and make wakes rarer and cheaper

Status: accepted (session-sync 0.11.0)

## Context

The home chat is woken by the completion notice of its own background Bash job. A wake costs about 123k weighted tokens (5.5 messages, 979k cache read). The home chat was woken about once an hour by one artifact that never had a thread, because the sweep interval stopped at `comments.maxPollMin` (60). Each wake also took about five round trips: the exit line, `home check`, work, `home ack`, a new `home wait`.

## Decision

- The re-arm stays a background `home wait`. A timeout loops inside it and exits only after a 7-day life cap or when a newer plugin copy is installed (`why: "plugin-updated"`). `--max-min <n>` keeps the old timeout exit, and so does a `home.waitMaxMin` other than the default 480 (the default now means no timeout).
- The `plugin-updated` exit fires at most once per newer copy and names it: `{"reason":"timeout","why":"plugin-updated","version":"<newer>","cli":"<its cli.mjs>"}`. The home re-arms from that `cli`; `home run` picks the newest installed copy itself (or takes `--cli <path>`). The pair path and version is remembered in `accounts/home-update.json`, so a re-arm from the old root keeps waiting instead of exiting every 30 minutes, and a copy of another account's app that is legitimately ahead does not loop either.
- A copy other than the waiter's own counts only after the waiter has run 30 minutes, so the re-arm from an old copy does not end at once. A change of the waiter's own files ends it at once.
- The waiter re-reads `config.json` when its modified time or size changes (a stat per poll), because it now lives up to 7 days. `home.pollSec` and `home.waitMaxMin` apply at the next start.
- `--ack` runs only when the session is the home, and `home run` names the home it replaces when that chat is live or has a waiter running (it does not refuse: the cold start after a crash needs the take-over).
- `home wait --ack <keys|all>` and `--check` fold the ack and the check into the wait, so a wake is two round trips: handle the exit line, start the next wait. The exit line keeps its shape; `check` is an extra field.
- `home run --session <sid>` is the cold-start entry (first run, after `/clear`, after a crash). It prints the items, one exact command per kind from `ITEM_ACTIONS`, and the re-arm line.
- A comment watch that never had a thread keeps doubling its interval past `maxPollMin` up to `comments.quietMaxPollMin` (default 240). The first thread resets it. Entries due within `comments.batchAheadMin` (default 15) are swept together with a due one.

## Rejected options

- **`home run` starting a detached waiter.** Only the exit of the home chat's own background job wakes it, so a detached waiter would wake nobody.
- **A scheduled task or daemon.** Local automation goes through the machine's own local service manager only, and a task cannot start a chat turn either.
- **A fixed one-hour cadence.** It was the measured cost driver.

The waiter follows long-poll loops that re-arm in process. No outside code is adopted.

## Consequences

The first comment on a never-commented artifact can wait up to 4 hours (was 1). An old waiter keeps running its old code until its next exit, then the `plugin-updated` exit replaces it. A waiter that was re-armed from a stale root keeps running that old code (it announced the newer copy once); the next real wake re-arms from the `cli` it names.

## Reversing

- `config comments.quietMaxPollMin 60` restores the 0.10.2 cadence; `comments.batchAheadMin 0` turns batching off.
- `home wait --max-min <n>` restores the timeout exit. Deleting `accounts/home-update.json` makes a waiter announce a newer copy again.
