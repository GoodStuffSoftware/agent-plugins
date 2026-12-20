---
description: Run the whole post-switch check after the desktop app switched accounts, once, without the user having to ask. Use when the user says "switched", "just switched", "after the switch" or "post-switch check", or when a session-sync notice tells this session to run the after-switch skill
---

# After an account switch

The plugin's waiter already looked at everything that needs no session tool and no browser when the app switched accounts, and wrote the result to `accounts/post-switch.json` (a short early report at the switch and a final one once the sign-in settled). This skill reads that report live, does the few steps only a session can do, and ends with one short report and a "done" mark so no other session is nudged for the same switch.

**Home chat (0.6.0).** With the home chat on (config `home.routing`, default true) this skill runs in the session-sync chat: only that session is nudged to run it, and the `home` skill calls it. Any other session runs just the silent connector check of the plugin's notice and tells its user nothing; leftovers go to the home through `home report`. With `home.routing` false, every session is nudged as before.

Every command uses this prefix (it resolves the plugin root from where this skill is installed, so it works whichever account the app is signed in to; never write a per-account plugin path):

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts after-switch --apply --session <this session's id>
```

The session id is the one the nudge gave, or the `session_id` of this session's own hook input; the command also reads the `CLAUDE_CODE_SESSION_ID` environment variable. `--apply` builds the live report, mirrors lagging plugin copies when mirroring is on, judges this session's connector evidence and prints the result. `--json` adds `digest`, `next`, `evidence`, `markedDone` and `fixerHold`. When the run marks the switch done, the digest ends with a `fixer hold:` line (`cleared`, `left (set by <who>)` or `none`); the hold is the auto-fixer pause that `accounts ready` set.

**Clean case (0.11.0): this one command is the whole skill.** Print `digest` as it is and stop. When `next` is empty the switch is already marked done. Steps 2 to 7 run only for the items in `next` (kinds `connector-check`, `restore-connectors`, `share-artifacts`, `rc-names`, `plugin-gap`); skip every step with no item. `report: null` means no switch is recorded: tell the user so in one line and stop.

## Steps

1. Run the command above and print `digest` as it is. `next` lists what is left, in order; `report` (with `--json`) is the plugin's part: restore plan, connector sets per account, stale sessions, local connector entries, switch sweep, artifact queue, scheduled-task connector check, Plugins across accounts, Remote Control names and bus failures.
2. **Connector check of this session** (only with a `connector-check` item). The item names the suspects and the reason codes; leave alone the servers it lists as failing since before the switch (chronic, for example a plugin server that fails at every app start). Load the tools with ToolSearch `select:mcp__ccd_connectors__session_connectors_status,mcp__ccd_connectors__reconnect_session_connector`, call `session_connectors_status`, and call `reconnect_session_connector` with the name of each row with status `failed` and kind `connector` or `plugin`, once, silently. For a failed row of kind `user` whose name is in `report.steps.localEntries.entries`, run one ToolSearch whose query contains that name (the session harness connects it again). Ignore every other failed row. Never call `set_session_connector_enabled`. Name needs_auth rows and say "type /mcp to sign in". Name a missing or needs_auth connector to the user only when it is in `usedConnectors.names` (this session's own work uses it); say nothing about every other connector, however stale or missing. Compare those names with the account's expected connectors in `report.steps.sets` (a row with the name, or tools named `mcp__<name>__*`, counts as present); a set that is "not settled" may be short. When `usedConnectors.known` is false, name no missing connector at all (rows you reconnect silently are still fine).
3. **Connectors still missing on the account** (a `restore-connectors` item, parity false), hand off to the `restore-connectors` skill (it asks the user once). When it is true or unknown, say nothing about it.
4. **Remote Control** (an `rc-names` item). When `report.steps.rcNames` reports random-named or queued sessions, or an attention flag, tell the user in one line which. Chats that were on Remote Control are reconnected in batches from a list the plugin keeps, and idle chats whose link would hide their history are repaired at the end of their turn (`accounts ready` and `accounts status` show the line `Remote Control reconnects: ...`, information only); do not rename anything by hand, and do not stop a chat to repair it.
5. **Plugins across accounts** (`plugin-gap` items). When `report.steps.plugins.gaps` is not empty, tell the user in one line per gap which plugin one account lacks and the fix text (`claude plugin install ...` is printed for the user, never run; "add it on claude.ai" is an account change that needs the owner's yes). When `report.steps.plugins.behind` is not empty and mirroring is on, the waiter fixes it within a minute (`accounts plugins mirror` does it now); say nothing when both are empty.
6. **Artifacts** (a `share-artifacts` item), hand off to the `share-artifacts` skill.
7. Mark the switch done (the apply run already did when `next` had no `connector-check`, `restore-connectors` or `share-artifacts` item): `node "${CLAUDE_PLUGIN_ROOT}/lib/cli.mjs" accounts after-switch --done`. Do this last, also when a step handed something to the user.

## Final report (one block, at most six lines)

- Switch: `<from> -> <to>`, when.
- Connectors: this session's check result for the connectors it uses (nothing for the others), and `restore parity` (level, or N to add).
- Needs the user: sign-ins (`/mcp`), a browser step, flagged scheduled tasks, held local entries. Say "nothing" when there is none.
- Plugins: one line when a plugin is missing from an account or a copy lags; nothing otherwise.
- Remote Control and artifacts: one line each, only when not clean.

No connector urls, ids, tokens or headers in the report. The command prints names and counts only.
