# HANDOFF 0910 stage B (session-sync RC title)

Branch fix/session-sync-0910-rc-title. Merged origin/main (no rebase).

## Done
- Stage A green: one failure after the merge, accounts-rcrestore R4 (exact content after a clear line); fixed with a `noTitle` strip in the test. No lib change.
- Plan 4b.3 (rcrestore.mjs, rclinks.mjs):
  - `suppressedClearable(ctx, acct, file, cliSessionId)` (rcrestore.mjs): true when the session has no ledger entry yet, an identity target exists, and a dry `rewriteTranscript` returns `unchanged` (0 foreign identity rows, no history-suppression row).
  - `liveRelinkCandidates`: a link that is `suppressedMint` and clearable becomes a candidate with `why: 'suppressedMint'` (otherwise it stays `guarded`, still listed in `suppressed`). `liveRelinkPass`: the in-lock recheck uses `suppressedClearable` for that kind; after the clear and title rows it calls `markSuppressedCleared`. The live gates (no live CLI, quiet window, not mid-turn, backup) are unchanged, so a live CLI's suppressed link is still only reported.
  - `rclinks.mjs`: `suppressedClearedEntry`, `markSuppressedCleared`; ledger key `rc-links.json` -> `suppressedCleared[<cliSessionId>] = {link, at}`.
- Plan 4c (transcript-identity.mjs `identityPass`): a `refused-live` file (apply only) whose record is `eligible` (RC on) also gets `writeTurnEndRequest(... force: true)`; result `turnEndQueued` count, log line `rc-identity: <8>: Remote Control is on, turn-end repair queued`. `o.turnEnd === false` switches it off. The afterswitch caller is the waiter's identity look (waiter.mjs, calls identityPass), so no change there.

## Deviations
- Ledger is keyed by SESSION (cliSessionId), not by link id. The plan says "per-link", but the next mint is a different link id, so a per-link key could not stop a loop. Effect: one suppressed-link clear per session, ever (until the ledger is cleared).
- 4c uses `force: true` because rcRepair refuses `not-stale` for a healthy link, and the transcript with foreign rows is the reason to repair.
- `rcrestore.mjs` <-> `transcript-identity.mjs` and `transcript-identity.mjs` <-> `rcrepair.mjs` are now import cycles (functions only used at call time; tests pass).
- Existing U1/U3 (accounts-rcsuppressed) changed: they asserted "never a candidate / never cleared"; the new rule makes clean suppressed mints candidates.

## Tests
- accounts-rcsuppressed: 16 pass (U10 foreign rows report-only + clear once + title rows + live untouched; U11 ledger guard; U12 history-suppression row).
- accounts-rcidentity-switch: 9 pass (W9 queue only for live + RC on).
- Stage A files after fix: 144 tests, all pass. Full suite (once, via the queue): 1341 tests, 1334 pass, 5 fail, all old exact-content assertions (logontask L1/L4b/L24, rcwake O6, rcsweep S12), fixed in the tests only (title-row strip; S12 now expects the clean suppressed mints cleared as suppressedMint). Those 3 files re-run: 81 pass. sync-plugins --check: in sync.

## Notes for stage C
- Not done: 4a (rcTitleStatus, formatRcNames line), version bump (0.9.10 is used in comments), CHANGELOG, README/SKILL text (the 0.9.3 "reported, never cleared" wording in docs and in the `suppressedText` output is now partly stale), PR.
- Working copies are CRLF (autocrlf); edit with LF-normalising scripts or the Edit tool.
- Consider a ledger reset or expiry if one-clear-per-session is too strict.
