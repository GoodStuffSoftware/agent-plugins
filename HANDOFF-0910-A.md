# HANDOFF 0910 stage A (session-sync RC title)

Branch: fix/session-sync-0910-rc-title (from origin/main 86461d6; the brief said 0.9.9 e15414db, the worktree origin/main resolved to 86461d6, 0.9.8, at the time of the switch. Rebase onto the real 0.9.9 head is stage B's call, no force-push needed if merged normally).

## Done
- Plan 4b.4: `appendTitleRows(file, cli, title)` in plugins/session-sync/lib/accounts/rcrestore.mjs (next to appendClearLine). Reads the last 64 KB; if no `custom-title` row equals the title, appends `{"type":"custom-title","customTitle","sessionId"}` and `{"type":"agent-name","agentName","sessionId"}`. Keeps CRLF, adds a missing final newline, never touches earlier bytes. Empty or missing title: no-op. Returns the lines appended.
- Called after every appendClearLine: applyPlan (also covers rcQuitStep), liveRelinkPass (rcSweep goes through it), rcRepair (also covers runTurnEnd and serveTurnEndRequest, since they call rcRepair --stop-cli). Title comes from the record (`a.title`, `c.title`, `rec.title`).
- Plan 4b.1: `servePending` in lib/accounts/transcript-identity.mjs, local helper `clearSuppressedLink(e)`: after a `changed` or `unchanged` rewrite (CLI not live, since live files never reach the rewrite), if the last bridge entry has `noHistoryBackfill: true` and a link: backup `<backup dir>/<cli>.jsonl` (same stamp dir as the identity backup), appendClearLine, appendTitleRows (title looked up from the loaded account's record by cliSessionId, once per call), log `rc-identity pending: <8>: cleared suppressed link <8>`. Result gets `cleared` count (only present when > 0). Never throws.
- Plan 4b.2: the turn-end path and `rcRepair --stop-cli` already ran rewriteTranscript BEFORE appendClearLine (rcRepair, the "backup, rewrite, appendClearLine" block). So the order was already right; stage A only adds the title rows as step 3. Deviation from the brief: no reorder was needed. writeTurnEndRequest, runTurnEnd and serveTurnEndRequest are unchanged because they delegate to rcRepair.

## Tests
- New: accounts-rcrestore T1-T4 (appendTitleRows add / no-op / CRLF / 64 KB window; applyPlan adds rows), accounts-rcrepair R12 (order rewrite, clear, title rows), accounts-rcidentity-pending P3c-P3g (clears after changed; after unchanged; healthy link untouched; no record title; live CLI untouched).
- Existing exact-content assertions after a clear line (rclive, rcrepair, rcsweep) now go through a `noTitle()` helper that strips the title rows; no assertion was loosened otherwise.
- Results: see the final report of the stage (run through the resource queue).

## Notes for stage B
- Not done: suppressedMint ledger (4b.3), switch-time queue (4c), detection and reporting (4a), version, CHANGELOG, README, PR.
- Title rows are appended even when the same title row exists older than 64 KB (by design, per plan).
- A record with an empty title gets a clear line and no title rows.
- servePending looks titles up with accountRecords(ctx, o.acct); an entry whose record is not found is cleared without title rows.
- liveRelinkPass writes title rows after the clear; its `raced` check is unchanged.
- Existing `bridge-session` readers ignore title rows, so lastBridgeEntry is unaffected.
