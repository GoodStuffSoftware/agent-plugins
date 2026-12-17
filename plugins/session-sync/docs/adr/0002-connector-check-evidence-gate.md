# 0002: tell a session to check its connectors only when there is evidence

Status: accepted (session-sync 0.11.0)

## Context

After a switch the plugin told every interactive session that used a connector to run a connector check: load two tools, read `session_connectors_status`, reconnect each failed row. That costs 2 to 3 round trips in each of 9 to 40 sessions per switch.

The checks fixed almost nothing:

- 229 status results from 11-25 to 12-16 held no failed row of kind `connector`.
- 86 of 88 `reconnect_session_connector` calls since 12-04 went to `plugin:discord:discord` and every one failed. Discord also fails at every app start (97 log lines in 12 days), so it is a chronic failure and not a switch effect.
- The partial-set case (`ensureAllConfiguredConnected failed`) showed up 3 times in 12 days. It is real but rare, and it is visible in the log.

The plugin cannot read live status rows, which only the app tools return. It can read the session's record snapshot, its transcript tool names, the account's captured connector set and `main.log`.

## Decision

`reconnectCheck` keeps its filters. A last step, `reconnectEvidence`, tells the session only when it returns at least one reason:

| Reason | Fires when |
|---|---|
| `stale-snapshot` | the session's record holds an old uuid of a connector it uses, or lacks a used connector the active set has |
| `partial-set` | the active set is not settled, or `main.log` has `ensureAllConfiguredConnected failed` at or after the switch |
| `server-failed` | `main.log` has a connect failure after the switch for a plugin or local server the transcript uses, and it did not also fail in the 24 hours before |
| `local-entry` | a plugin-managed local entry the session uses was added or adopted at the switch (the entry's own `addedAt`) |
| `unknown` | the log cannot be read, has no `[CCD]` line since the switch, the transcript is not found, or a step throws (fail open) |

With no reason the session gets no message and a skip marker `no-evidence`.

Servers that failed both before and after the switch are the chronic list (at most 10 names). A session that is told also gets "leave these alone, they were failing before the switch", so Discord no longer costs a round trip. "The switch" is the waiter's detection time minus 3 minutes (`GAP_MS`): the waiter notices a sign-in after it happens, so a failure logged in that gap counts as after the switch. The 24 hour look-back moves with it and starts 10 minutes after the previous switch, so a server that fails only at each sign-in is not chronic. The log scan runs once per switch and is cached in `accounts/reconnect-evidence.json` for 5 minutes (30 minutes once the switch is over an hour old).

## Rejected options

- **Gate on stored ids only.** 0.6.0 dropped the stale line because ids inferred from stored records were often wrong. It would also miss partial sets and plugin failures.
- **Drop the check.** The partial-set and stale-id cases are real, if rare.
- **One shorter instruction for every session.** Still 2 round trips in each of 9 to 40 sessions.
- **Reconnect from the plugin.** The reconnect tools exist only inside the app.

The gate follows the evidence-before-alert pattern of health checkers (act on observed failure, ignore chronic flapping). No outside code is adopted.

## Consequences

False negatives, where a session that needs a reconnect is not told:

1. A remote connector with current ids whose failure leaves no `main.log` line (claude.ai side auth expiry, an org admin change). Seen 0 times in 229 results. The session sees a tool error on first use, and the global rule (reconnect before giving up) covers it.
2. A connector the session has not called yet. Excluded since 0.5.30; unchanged.
3. A failure line format change in a new app build. `unknown` covers only the case with no `[CCD]` line at all; partial drift goes unseen. `accounts status` prints `connector check: N asked, M skipped (no evidence)` per switch, so a sudden all-skip shows.
4. A session whose record copy the plugin cannot find. Skipped as not interactive, as before.

## Reversing

Run `config connectorParity.reconnectGate always` to get the 0.10.2 behaviour back (the chronic list still applies). `config connectorParity.reconnectAfterSwitch false` turns the check off.
