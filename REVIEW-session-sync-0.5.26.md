VERDICT: FIX

The brief did not ask for a raised RISK, and I leave it at mid. The change adds a per-prompt cost to every session, and that cost is cheap to fix.

Two things I could not do:
- `SELF-REVIEW.md` was denied by permissions, so I did not read it.
- The review file `REVIEW-session-sync-0.5.26.md` does not exist in the worktree, so there was nothing to read there.

The repo has no ADR or decisions directory and no CONTRIBUTING doc. The glob for the project `CLAUDE.md` found none, although it is said to be loaded. I checked against neighbouring code only.

I ran nothing. The targeted tests I would have run are `node --import ./test/sandbox-env.mjs --test test/accounts-after-switch.test.mjs`, `test/accounts-connector-reconnect.test.mjs` and `test/accounts-waiter.test.mjs`. The writer's raw output covers the same files, and the two failures it reports are in files this change doesn't touch.

I checked the hard constraints. There are no em dashes in the changed files. There is no `set_session_connector_enabled` call. The only new spawn is the test's `spawnSync`, and it has `windowsHide`. `switchHistory` returns a `dirty` flag and writes nothing, so the report never writes `switch-history.json`. No plugin-mirror files are touched.

## Should-fix

**1. The nudge path costs every session that can't claim, on every prompt, for 12 hours after a switch.** (`artifact-hook.mjs:79-91`, `restore-due.mjs:afterSwitchQuiet`)
- `afterSwitchQuiet` is quiet only when the told or done marker exists, the switch is older than 12 hours, or there is no switch.
- A session that can never claim stays "not quiet" on every prompt. Examples are a terminal or CLI session, a headless run, a scheduled task, or a session whose record isn't found.
- Each prompt then reaches `restoreDue || reconnectDue || nudgeDue` and does the following:
  - It dynamically imports `state.mjs` and the roughly 900-line `connrestore.mjs`.
  - It calls `activeAccount()`, which reads the app's signed-in state.
  - It calls `interactiveSessionFor()`, which goes to `recordForCliSession`. That function stats every record file in the account's folders and reads up to 400 of them looking for the session id (`rcrestore.mjs:571-590`).
- The surrounding code already guards against exactly this:
  - `restoreDecide` keeps a `restore-noint-*` memo for 5 minutes (`connrestore.mjs:228-238`).
  - `reconnectCheck` writes skip markers so level 0 goes quiet.
- The nudge has no equivalent negative memo. This breaks the hook's stated level-0 design (the header of `artifact-hook.mjs`, and `restore-due.mjs:1-13`). The "Level 0: switch-history.json and two stats" comment at line 78 is true only after a claim.
- Suggested fix: a per-session "not interactive" memo for the nudge, or reuse of the existing `restore-noint-*` memo. Do not let `nudgeDue` alone trigger the `connrestore.mjs` import.

**2. The nudged session loses the expected connector names, and the skill tells it to compare against a list the report does not contain.**
- The nudge replaces `reconnectInstruction`, which carried the expected names. This is the text R4 fixed. `text = nudge || ...` in `artifact-hook.mjs:99` drops it.
- `SKILL.md` step 2 says to compare "with the account's expected connectors in `report.steps.sets`".
- `buildReport` writes only `{acct, count, settled, withheld, eventAt}` per account (`afterswitch.mjs:57`). It has no connector names. `formatReport` prints only counts, and `sessionSteps` has no comparison step.
- `restore.missing` is a different thing: connectors the other account has that this one lacks.
- So in the usual case, where the first interactive session after the switch is also the stale one, R4's comparison cannot be done by name.
- Fix: put the active account's connector names in the live report. Names are allowed in state files. Alternatively, drop the comparison from the skill.

**3. The restore step of the report is wrong whenever an email is configured.** (`afterswitch.mjs:51`)
- `restorePlan(ctx, { now })` is called without `email` or `shareState`. The existing caller passes both from `cfg.artifactShare.emails` and `readShareState` (`cli.mjs:871-878`).
- In `restoreInfo`, a null email always produces `possible: false`, `browser: null` and `reason: "no email configured for account …"`.
- `parity` and `missing` stay correct.
- The report file and `formatReport` therefore say "(no browser, not possible yet)" and "no email configured" even when it is configured.
- The test only asserts `parity` and `'known' in restore` (`accounts-after-switch.test.mjs:57,61`), so it misses this.
- Fix: pass the same email and share state, or drop `possible`, `browser` and `reason` from the report.

**4. The claim is spent before the text is certain to print.** (`artifact-hook.mjs:86-100`)
- `claimAfterSwitchNudge` creates the told marker. After that, `await reconnectCheck(...)` runs with no try/catch (only `restoreWake` is wrapped).
- If `reconnectCheck` throws, the outer catch at line 114 exits with no output. The claim is gone, so no other session will ever be nudged for that switch.
- Fix: wrap `reconnectCheck` like `restoreWake`, or take the claim after those calls and just before the write.

**5. When the nudge replaces the restore and reconnect texts, their once-per-switch markers are spent anyway.** (`artifact-hook.mjs:92-99`)
- `restoreWake` takes its claim and stamps its wake. The restore skill says this reminder "does not come back".
- `reconnectCheck` writes its `asked` marker.
- The nudge text itself says "if the user is busy ... carry on with their request first". If the session never runs the skill, both the restore handoff and the connector check are lost for that switch. Only the `accounts ready` WARN remains.
- This matches the brief's "replaces". Consider at least a fallback: leave the restore marker unspent when the nudge is given, or accept the loss and say so in the README.
- A related oddity: a nudged session whose `reconnectCheck` wrote `nolist` is later sent `reconnectFollowUp`, which says "follow-up to the connector check". That session never saw the first text.

## Nits

- **Skill list not updated.** `skills/accounts/SKILL.md:174-175` lists `connector-stale` and `bus-failures` with their flags. The new `accounts after-switch` command is not listed there. The README and the new skill do cover it.
- **Header comment not updated.** The header of `artifact-hook.mjs` (lines 9-14) was not updated for the 0.5.26 nudge.
- **Retry overshoot past one hour.**
  - In the `nolist` branch of `reconnectCheck` (`connrestore.mjs:318-322`), the "asked again" path has no age check.
  - A marker written at `sw+59min` holds until `sw+64min`, so a list that appears at `sw+62min` is still delivered after the hour.
  - Two concurrent prompts of one session can both see `prior.nolist` and both get the follow-up, because the non-exclusive write has no guard. This is unlikely, since prompts are serial.
- **Session titles or ids in `post-switch.json`.**
  - `steps.stale.sessions` is `x.title ?? x.id` (`afterswitch.mjs:55`).
  - Titles are user conversation content, and the fallback writes a session id.
  - The brief says "names and counts only … no id".
  - The source marker already holds titles, so this copies existing data. Consider counts only.
- **Artifact count includes everything.**
  - `artifacts.pending` counts every queue entry regardless of owner account or whether a browser is reachable (`afterswitch.mjs:61-63`).
  - Entries owned by the other account, or stuck ones, make the skill hand off to `share-artifacts` on every run.
- **Test gaps.**
  - Nothing tests `afterSwitchLook` inside the waiter loop (the waiter test file has no mention of it).
  - Nothing tests a non-interactive session at the hook level (the case in finding 1).
  - Nothing tests the nudge together with a due restore.
  - Nothing tests `reconnectAfterSwitch: false` turning the nudge off, apart from the existing config-off tail of the hook test.
  - Nothing tests the new `nolist` hook flow end to end.

## Checked and found sound

- The `wx` claim in `claimAfterSwitchNudge` gives exactly one winner. Losers fall through to their own reconnect and restore texts.
- The R4 marker flow does not loop. `until` gates the next call through `reconnectQuiet`, and `until: null` is final. The list is now computed before the marker is written.
- `afterSwitchStep` is cheap per loop when nothing is owed. It does two small JSON reads, and the `w.afterSwitching` flag prevents overlap and is always reset.
- `post-switch.json` has no urls, tokens or connector ids. The Remote Control and bus steps run only in the live CLI path, never in the waiter's written file. (The "no email" claim holds only because finding 3's bug leaves `email` null.)
- `--done` is sensible. It marks the `sw` of the report it just built, it is idempotent, and it reports `doneBefore`.
- There is no SessionStart nudge.
- The `ready.mjs` wording change matches the updated tests.
- The `marketplace.json` and `plugin.json` versions match 0.5.26. The `package.json` version field is `0.1.0` and was never kept in step with the plugin version, so nothing was missed there.

(review path: API credits, sdk, claude-sonnet-5-5, 16 turns, $0.65, target primary)
