/**
 * waiter.mjs - the singleton background waiter and account-switch watcher (plan 5.12, account-switch design).
 *
 * A link, an unlink or a deferred full pass needs the desktop app stopped. The
 * waiter is a hidden, detached node process (spawned by cli.mjs through
 * spawnDetachedSelf, never from here) that watches for the app to exit, runs the
 * pass, writes `last-pass.json` and tells the user (a tray icon and balloons, S4). With `watch` (what `accounts wait`
 * passes) it then stays: while the app runs and the accounts are linked it follows
 * the app's account switches and saves and keeps every folder the app has not
 * loaded current (a targeted pass, see pass.mjs livePass); at the next app exit it
 * runs the owed full pass. Without `watch` it exits after the pass, as before.
 *
 *   ensureWaiter(ctx, reason, spawnWaiter)  join the live waiter or spawn one
 *   runWaiter(ctx, opts)                    the loop the detached process runs
 *   waiterStatus(ctx)                       {alive, pid, armedAt, heartbeatAt, reasons}
 *
 * Single instance: a claim file created with flag `wx` (stale when its pid is gone).
 * Liveness: the pid is alive and `heartbeatAt` is younger than 5 minutes.
 * Trigger: an fs.watch on USERDATA for the lock marker plus a poll timer
 * (SESSION_SYNC_TEST_POLL_MS shrinks every interval in tests). The pass runs only
 * after 2 consecutive "app stopped" readings at least `gapMs` (0.5 s) apart, so a
 * restart gap or a flapping lockfile never triggers it.
 */

import { openSync, writeSync, closeSync, unlinkSync, mkdirSync, existsSync, watch } from 'node:fs';
import { dirname } from 'node:path';
import { pidAlive } from '../lock.mjs';
import { accPath, readJson, writeJsonAtomic, loadState, saveState, withAccountsLock } from './state.mjs';
import { createStopWatch, coolingEndsAt, readSignedIn, appState, lockStartedAtMs } from './appstate.mjs';
import { listFolders } from './folders.mjs';
import { setOldWaiterGate } from './rectify.mjs';
import { fullPass, livePass, link, unlink, owedWork } from './pass.mjs';
import { PLUGIN_VERSION, codeHash, compareVersions } from './version.mjs';
import { verifyProcess, WAITER_MARKER } from './procid.mjs';
import { nullUi, progressInfo } from './progress.mjs';
import { spawnFixCore, spawnFixStep, spawnLine } from './rcspawn.mjs';
import { recentSwitch, readSweepDone, writeSweepDone, sweepRanFor, SWEEP_RECENT_MS, SWEEP_SECOND_MS, makeForeign } from './rclinks.mjs';
import { rcQuitStep, rcDoneText, RC_START_TEXT, readLaunchOutcome, defaultAppLog, MARKER_REFRESH_MS, liveRelinkPass, owedRecords, makeLastLink, eligible, wakeClaimFile, defaultProjects } from './rcrestore.mjs';
import { readOwed, writeOwed, recordSnapshot, snapshotChanged, noteWaiterChance } from './rcowed.mjs';
import { trimStep, trimAtQuit } from './rctrim.mjs';
import { queueBouncedRepairs, filterBusyRepairs, dueTurnEndRequests, serveTurnEndRequest, TURN_END_WAITER_GAP_MS, stopIdleCli } from './rcrepair.mjs';
import { RC_DEFAULTS } from '../config.mjs';
import { applyLocalEntries } from './localentries.mjs';
import { afterSwitchStep } from './afterswitch.mjs';
import { createMirrorWatch } from './pluginmirror.mjs';
import { identityPass, servePending, PENDING_EVERY_MS, MAX_ID_TRIES, readIdentityDone, writeIdentityDone, identityRanFor } from './transcript-identity.mjs';
import { pendingFile } from './identity-pending.mjs';
import { liveCliProcs, liveCliIds } from './proc.mjs';
import { identityStep, ALIGN_RETRY_STATUSES } from './cliidentity-step.mjs';

const asksOp = (rs) => rs.some((r) => r === 'link' || r === 'unlink');
/** How long the watcher looks for the app's own launch-restore lines after a start (they come within a minute or two). */
const LAUNCH_LOOK_MS = 10 * 60 * 1000;
/** The switch sweep's waits when the process list cannot be read: 3, 10, 30, 60 and 60 s, about 3 minutes in all (0.5.10). */
const SWEEP_BACKOFF_MS = [3000, 10000, 30000, 60000, 60000];
/** No per-pass cap for the switch sweep (rcRestore.liveMax stays the cap of the periodic pass). */
const SWEEP_MAX = 1000;
/** 0.5.20: the sweep windows (SWEEP_RECENT_MS, SWEEP_SECOND_MS) live in rclinks.mjs: the report asks the same questions. */
export { SWEEP_SECOND_MS };
/** 0.5.20: a failed sweep is not started again for this long (no hot loop on a broken pass). */
const SWEEP_FAIL_WAIT_MS = 60 * 1000;
/** 0.5.12: after a switch the sweep runs again every SWEEP_RETRY_MS until nothing is left to clear, for at most SWEEP_WINDOW_MS in all (RC reconnects about 3.5 minutes after a switch). */
export const SWEEP_RETRY_MS = 15 * 1000;
export const SWEEP_WINDOW_MS = 3 * 60 * 1000;
/** A candidate with one of these verdicts may be clearable on a later pass (a quiet window passes, a list reads, a CLI exits); cleared, changed and gone ones are done. */
const SWEEP_RETRY_VERDICTS = new Set(['quiet', 'unknown', 'mid-turn', 'failed', 'deferred', 'live']);

/** Is anything left for another sweep pass? The result of liveRelinkPass: a session still waiting, or a pass that found the accounts lock held. */
export const sweepLeft = (res) => !!res && (res.reason === 'locked' || res.reason === 'failed' || (res.sessions ?? []).some((x) => SWEEP_RETRY_VERDICTS.has(x.outcome)));

/**
 * The switch sweep with retries (0.5.12): run `pass()` (one liveRelinkPass result), and again every retryMs while sweepLeft, until the window
 * (windowMs from the start, back-off waits included) is used up or `stop()` says so (a newer switch starts a sweep of its own). The first pass always runs.
 * o: { retryMs, windowMs, sleep(ms), now(), stop() }
 * @returns {Promise<{passes:number, left:boolean}>}
 */
export async function sweepWithRetry(pass, o = {}) {
  const retryMs = o.retryMs ?? SWEEP_RETRY_MS;
  const windowMs = o.windowMs ?? SWEEP_WINDOW_MS;
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const t0 = now();
  let passes = 0; let left = false;
  for (;;) {
    const res = await pass();
    passes++;
    left = sweepLeft(res);
    if (!left || o.stop?.() === true || now() - t0 + retryMs > windowMs) break;
    await sleep(retryMs);
    if (o.stop?.() === true) break;
  }
  return { passes, left };
}
const RC_MAX_TRIES = 3;
export const QUIT_TRIM_RETRY_MS = 10 * 60 * 1000;   // trim at quit: how long after the app stopped a refused pass is asked again

export const HEARTBEAT_STALE_MS = 5 * 60 * 1000;
export const MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const POLL_MS = 30 * 1000;
// The pass starts when the app has stopped on two readings this far apart. Half a second is enough: the S1 guard aborts a pass
// the moment the app's lock marker comes back, and the waiter tries again at the next quit.
const GAP_MS = 500;
const IDENTITY_RETRY_MS = 20 * 1000;      // 0.9.4: first wait before a failed align is tried again; doubles per failure
const IDENTITY_RETRY_MAX_MS = 5 * 60 * 1000;   // 0.9.4: the backoff never grows past this
const IDENTITY_EVERY_MS = 20 * 1000;   // 0.9.4: how often the waiter looks at the CLI identity when the app account has not changed (the config file can be large)
/** While the app's lock marker is gone the waiter looks this often (the stop is being confirmed); otherwise it sleeps POLL_MS. */
const FAST_POLL_MS = 500;
const FAST_NULL_LIMIT = 20;   // a probe that stays unknown does not keep PowerShell running twice a second for days
const PROBE_EVERY_MS = 10 * 60 * 1000;

const waiterFile = (ctx) => accPath(ctx, 'waiter.json');
const claimFile = (ctx) => accPath(ctx, 'waiter.claim');

export function waiterStatus(ctx) {
  const w = readJson(waiterFile(ctx), null);
  const claim = readJson(claimFile(ctx), null);
  const now = ctx.now();
  const hb = Date.parse(w?.heartbeatAt ?? '') || 0;
  const alive = !!w && pidAlive(w.pid) && now - hb < HEARTBEAT_STALE_MS;
  // a freshly spawned waiter holds the claim before it has written waiter.json
  const starting = !alive && !!claim && pidAlive(claim.pid) && now - (claim.at || 0) < CLAIM_STARTING_MS;
  return { alive: alive || starting, pid: (alive ? w?.pid : claim?.pid) ?? null, armedAt: w?.armedAt ?? null, heartbeatAt: w?.heartbeatAt ?? null, reasons: w?.reasons ?? [] };
}

/**
 * Join the live waiter (append the reason) or spawn one. `spawnWaiter(reason)` is
 * cli.mjs's detached spawn; it returns a pid. Never throws.
 */
export function ensureWaiter(ctx, reason, spawnWaiter) {
  try {
    const st = waiterStatus(ctx);
    if (st.alive) {
      const w = readJson(waiterFile(ctx), null);
      if (w && !w.reasons?.includes(reason)) { w.reasons = [...(w.reasons ?? []), reason]; writeJsonAtomic(waiterFile(ctx), w); }
      return { action: 'joined', pid: st.pid };
    }
    const pid = spawnWaiter(reason);
    return { action: 'spawned', pid: pid ?? null };
  } catch (e) {
    return { action: 'failed', error: String(e?.message ?? e) };
  }
}

const CLAIM_STARTING_MS = 60 * 1000;

const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no wait */ } };

/**
 * A waiter left by an older copy of the plugin (a 0.5.0 waiter cannot see the app stop on Windows, and ensureWaiter only adds
 * reasons to it) is ended so the caller can start one from this copy. For the interactive commands (`accounts go-live`,
 * `accounts answer yes`) and the background passes (`accounts rectify`, push, pull) only: the check asks the OS about the process,
 * which the SessionStart hook must not wait for (it asks only when the claim already differs from this copy).
 *
 * Nothing is ended unless it is proven to be a waiter and is not working:
 *   - an older copy: the claim's version is older than this copy's by semver (no version is an older one), or the version is the
 *     same and the claim's code hash differs from this copy's (S5: a fix that shipped without a version bump). A claim with a
 *     version and no hash is taken to be current. A claim of a NEWER version is never ended (`reason: 'newer'`, silent: the caller
 *     joins that waiter): the Claude app's own copy of the plugin can lag behind the user's cache, and its older code must not
 *     take the waiter of the newer one. This copy must know its own version;
 *   - identity (procid.verifyProcess): its command line holds `accounts wait` and it started no later than the claim. A pid that
 *     fails this is not the waiter (pid reuse): the files are stale, they are dropped, nothing is ended. When the OS cannot be
 *     asked nothing is touched (`unverified`);
 *   - not mid-pass: accounts.lock is not held by it (checked again right before the kill). A waiter that waits holds no lock.
 * The new waiter is started by the caller (armWaiter), or by the next session start for an owed pass.
 * deps: { kill(pid), alive(pid), sleep(ms), verify(pid, want), version, hash } (tests; version and hash stand for this copy's own).
 * @returns {{replaced:boolean, reason?:string, stale?:boolean, pid?:number, version?:string|null, reasons?:string[]}}
 */
export function replaceOldWaiter(ctx, deps = {}) {
  const st = waiterStatus(ctx);
  if (!st.alive || !st.pid) return { replaced: false, reason: 'no-waiter' };
  if (st.pid === process.pid) return { replaced: false, reason: 'no-waiter' };
  const claim = readJson(claimFile(ctx), null);
  const mine = claim?.pid === st.pid ? claim : null;
  const version = mine?.version ?? null;
  const myVersion = deps.version !== undefined ? deps.version : PLUGIN_VERSION;
  if (!myVersion) return { replaced: false, reason: 'unknown-version' };
  const myHash = deps.hash !== undefined ? deps.hash : codeHash();
  if (version) {
    // Two copies of the plugin can run on one machine (the user's cache and the Claude app's own, which can lag behind): the older
    // copy must never end a newer waiter. Only a newer copy replaces an older one; an equal version is told apart by its code hash.
    const order = compareVersions(version, myVersion);
    if (order === null) return { replaced: false, reason: 'unknown-version', version };   // not a version we can order: end nothing
    if (order > 0) return { replaced: false, reason: 'newer', version };
    if (order === 0 && (!mine?.hash || !myHash || mine.hash === myHash)) return { replaced: false, reason: 'current', version };
  }
  const lockHeld = () => { const h = readJson(accPath(ctx, 'accounts.lock'), null); return !!h && h.pid === st.pid && pidAlive(h.pid); };
  if (lockHeld()) return { replaced: false, reason: 'busy', pid: st.pid };
  if (deps.dry) return { replaced: false, reason: 'would-replace', pid: st.pid, version };   // a dry run: nothing is ended
  const claimedAt = mine?.at ?? (Date.parse(st.armedAt ?? '') || NaN);
  const v = (deps.verify ?? ((pid, want) => verifyProcess(pid, want)))(st.pid, { marker: WAITER_MARKER, claimedAt });
  if (v.reason === 'unverified') return { replaced: false, reason: 'unverified', pid: st.pid };
  const drop = () => {
    const c = readJson(claimFile(ctx), null);
    if (!c || c.pid === st.pid) { try { unlinkSync(claimFile(ctx)); } catch { /* none */ } }
    const w = readJson(waiterFile(ctx), null);
    if (!w || w.pid === st.pid) { try { unlinkSync(waiterFile(ctx)); } catch { /* none */ } try { unlinkSync(`${waiterFile(ctx)}.bak`); } catch { /* none */ } }
  };
  if (!v.ok) { drop(); return { replaced: true, stale: true, pid: st.pid, version, hash: mine?.hash ?? null, reasons: st.reasons }; }   // pid reuse: end nothing
  if (lockHeld()) return { replaced: false, reason: 'busy', pid: st.pid };
  const alive = deps.alive ?? pidAlive;
  try { (deps.kill ?? ((pid) => process.kill(pid)))(st.pid); } catch { /* it may already be gone */ }
  const nap = deps.sleep ?? sleepSync;
  for (let i = 0; i < 50 && alive(st.pid); i++) nap(100);
  if (alive(st.pid)) return { replaced: false, reason: 'kill-failed', pid: st.pid };
  drop();
  return { replaced: true, pid: st.pid, version, hash: mine?.hash ?? null, reasons: st.reasons };
}

// 0.5.16: the one-time hold reset (rectify.mjs) waits until no older-version waiter is alive: replaceOldWaiter ended it or found none
// (a current or newer waiter is no older one). An older waiter that is unverified, busy or will not die defers the reset to a later pass.
setOldWaiterGate((ctx, o = {}) => {
  // a dry run (`accounts rectify --dry-run`) asks the same question and ends nothing: an older waiter it would replace is no obstacle
  const r = replaceOldWaiter(ctx, o.dry ? { dry: true } : {});
  return r.replaced === true || ['no-waiter', 'current', 'newer', 'would-replace'].includes(r.reason);
});

/**
 * Is this claim held by a waiter that is really running? A live pid is not enough: after a reboot or a kill the pid
 * can belong to an unrelated process (S4). Past the 60 s start-up window the claim must be backed by waiter.json for
 * the same pid with a fresh heartbeat, the rule waiterStatus uses.
 */
function claimHeld(ctx, cur) {
  const now = ctx.now();
  if (!pidAlive(cur.pid) || now - (cur.at || 0) >= MAX_LIFETIME_MS) return false;
  if (now - (cur.at || 0) < CLAIM_STARTING_MS) return true;
  const w = readJson(waiterFile(ctx), null);
  const hb = Date.parse(w?.heartbeatAt ?? '') || 0;
  return !!w && w.pid === cur.pid && now - hb < HEARTBEAT_STALE_MS;
}

/** Take the single-instance claim. False when a live waiter holds it. */
export function claimWaiter(ctx) {
  const file = claimFile(ctx);
  mkdirSync(dirname(file), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(file, 'wx');
      try { writeSync(fd, JSON.stringify({ pid: process.pid, at: ctx.now(), version: PLUGIN_VERSION, hash: codeHash() })); } finally { closeSync(fd); }
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const cur = readJson(file, null);
      if (cur && claimHeld(ctx, cur)) return false;
      const again = readJson(file, null);            // only remove the stale claim we actually read
      if (JSON.stringify(again) === JSON.stringify(cur)) { try { unlinkSync(file); } catch { /* raced */ } }
    }
  }
  return false;
}

function releaseWaiter(ctx) {
  const w = readJson(waiterFile(ctx), null);
  if (!w || w.pid === process.pid) { try { unlinkSync(waiterFile(ctx)); } catch { /* none */ } try { unlinkSync(`${waiterFile(ctx)}.bak`); } catch { /* none */ } }
  const c = readJson(claimFile(ctx), null);
  if (!c || c.pid === process.pid) { try { unlinkSync(claimFile(ctx)); } catch { /* none */ } }
}

/** Which pass the reasons ask for. */
function pickOp(reasons, state) {
  if (reasons.includes('unlink')) return { name: 'unlink', fn: unlink };
  if (reasons.includes('link') || !state.linked) return { name: 'link', fn: link };
  return { name: 'full', fn: fullPass };
}

const RETRY_REASONS = new Set(['app-running', 'locked', 'pull-active', 'app-started']);

const UI_MUTE_MS = 10 * 60 * 1000;
const PASS_START_TEXT = 'Syncing your Claude accounts while Claude is closed.';
const PASS_DONE_TEXT = {
  link: 'Your Claude accounts are linked.',
  unlink: 'Your Claude accounts are unlinked. Each conversation is back in its own account.',
  full: 'Your Claude accounts are in sync.',
};

/** The save-to-save delay of the switch watcher: a burst of saves is one pass, and a record is current in the other folders about this long after its save. */
export const DEBOUNCE_MS = 2 * 1000;
/** Names in a folder that say nothing: our own temp names and the app's `.tmp` (the rename that follows is the event that counts). */
const QUIET_NAME = /(^\.session-sync-link-|\.tmp$|\.bak)/;

/** A trimmed report for last-pass.json and the toast. */
function lastPassOf(op, res, ctx) {
  return {
    at: new Date(ctx.now()).toISOString(), op, ok: !!res.ok, reason: res.reason ?? null, aborted: !!res.aborted,
    backupId: res.backupId ?? null, ids: res.rectify?.counts?.ids ?? null, counts: res.rectify?.counts ?? null,
    owed: res.rectify?.owed?.length ?? 0,
  };
}

/**
 * Toast every conflict that points at another transcript (the one switch case worth interrupting for) once, and mark it.
 * The others only show in `accounts status`. Never throws.
 */
async function toastConflicts(ctx, notify) {
  try {
    const st = loadState(ctx);
    const todo = Object.entries(st.conflicts ?? {}).filter(([, c]) => c && c.cliChanged && !c.notified);
    if (!todo.length) return;
    const r = await withAccountsLock(ctx, () => {
      const cur = loadState(ctx);
      for (const [id, c] of Object.entries(cur.conflicts ?? {})) if (c?.cliChanged && !c.notified) c.notified = true;
      saveState(ctx, cur);
    });
    if (r.ok) notify?.('Claude conversation continued from an older copy', `${todo.length} conversation(s) were continued from a copy that was not up to date in this account. The newest version is kept in every account and the older one is saved in the session-sync backups (run: accounts status).`);
  } catch { /* a toast must never stop the watcher */ }
}

/**
 * The waiter loop. Returns `{exit, report?}`:
 *   already-running | nothing-owed | done | expired | gave-up (a pass that cannot succeed, e.g. no group)
 *
 * Two jobs. The first is the original one: wait for the app to stop, run the pass that is owed (link, unlink or a full pass), exit.
 * With `o.watch` (what `accounts wait` passes) it is also the account-switch WATCHER and does not exit after a pass: while the app
 * runs and the accounts are linked it follows the app's config (a switch) and the folders (a save) and runs a targeted pass about
 * `debounceMs` after the last event (`livePass`), so every folder the app has not loaded stays current; on an app exit it runs the
 * owed full pass and goes on waiting for the next start. Watch events are only hints: the poll timer runs the same pass, so a
 * dropped or null-named event costs at most `pollMs`.
 *
 * @param {object} ctx
 * @param {object} o  {reason, watch, pollMs, gapMs, debounceMs, probeEveryMs, maxLifetimeMs, watchLockfile, watchFn, passOpts, notify, ui, logFile, status, sleep, log}
 *   passOpts: () => extra options for fullPass/link/unlink/livePass (tests inject a guard)
 *   notify(title, body): the toast function (cli passes a config-aware one)
 *   ui: {start(info), end(result)} from progress.mjs createProgressUi (S4). Every pass that runs with the app closed (link, unlink, the
 *     quit-time full pass) is announced through it: start when the pass begins, end with the result. Without it (or with the null UI,
 *     config progressIcon off) the old behaviour stays: a toast after a link or unlink, nothing after a routine full pass.
 *   status(ctx, {probeProcesses}): replaces appState in the stop watch (tests count the probes)
 *   log(line): where the stop watch says what it sees (the marker going and coming, an unknown process probe, a restart)
 *   watchFn: fs.watch (tests deliver the events themselves)
 *   rcRestore: () => ({enabled, days}) or {enabled, days}: Remote Control restore (rcrestore.mjs). With it on, a watcher also does the
 *     quit-time relink and free restore after the account pass (or alone, when the accounts are not linked), keeps the marker young
 *     while Claude stays closed and logs what the app's launch restore did. The caller passes it only where it applies (Windows).
 *   rcOpts: extra options for rcrestore (projects dir, app log file, now; tests)
 */
export async function runWaiter(ctx, o = {}) {
  const testPoll = Number(process.env.SESSION_SYNC_TEST_POLL_MS) || 0;
  const pollMs = o.pollMs ?? (testPoll || POLL_MS);
  const gapMs = o.gapMs ?? (testPoll || GAP_MS);
  const probeEveryMs = o.probeEveryMs ?? (testPoll || PROBE_EVERY_MS);
  const debounceMs = o.debounceMs ?? (testPoll ? Math.min(testPoll, DEBOUNCE_MS) : DEBOUNCE_MS);
  const maxLife = o.maxLifetimeMs ?? MAX_LIFETIME_MS;
  const reason = o.reason ?? 'deferred';
  const watching = o.watch === true;
  const watchFn = o.watchFn ?? watch;
  const rcCfg = () => { try { const c = typeof o.rcRestore === 'function' ? o.rcRestore() : o.rcRestore; return c && c.enabled ? c : null; } catch { return null; } };
  /** The settings when the spawn fix (rcspawn.mjs) is on: not gated by `enabled`, only by `spawnFix`. */
  const spawnCfg = () => { try { const c = typeof o.rcRestore === 'function' ? o.rcRestore() : o.rcRestore; return c && c.spawnFix !== 'off' ? c : null; } catch { return null; } };

  if (!claimWaiter(ctx)) return { exit: 'already-running' };
  const armedAt = new Date(ctx.now()).toISOString();
  let base = new Set([reason]);
  const beat = (extra = {}) => {
    const w = readJson(waiterFile(ctx), null);
    const reasons = [...new Set([...(w?.pid === process.pid ? w.reasons : []), ...base, ...(extra.reasons ?? [])])];
    writeJsonAtomic(waiterFile(ctx), { pid: process.pid, armedAt, heartbeatAt: new Date(ctx.now()).toISOString(), reasons });
    return reasons;
  };
  /** A pass that was asked for (link, unlink, an owed full pass) is done: the waiter keeps only the reason "watch". */
  const dropAsked = () => {
    base = new Set(['watch']);
    writeJsonAtomic(waiterFile(ctx), { pid: process.pid, armedAt, heartbeatAt: new Date(ctx.now()).toISOString(), reasons: ['watch'] });
    return ['watch'];
  };

  // S4: the indicator for a pass that runs with Claude closed (lib/accounts/progress.mjs: the tray helper reads `waiter-pass-result.json`)
  const ui = o.ui ?? nullUi;
  const uiOn = ui !== nullUi;
  const passResultFile = accPath(ctx, 'waiter-pass-result.json');
  let uiRun = null; let uiRuns = 0;
  const passUiStart = (startText = PASS_START_TEXT) => {
    if (!uiOn) return;
    uiRun = `${process.pid}-${++uiRuns}`;
    try {
      writeJsonAtomic(passResultFile, { status: 'running', progress: progressInfo('pass', 'running', undefined, uiRun) });
      ui.start({ resultFile: passResultFile, logFile: o.logFile ?? '', runnerPid: process.pid, run: uiRun, startText });
    } catch (e) { o.log?.(`waiter: progress indicator: ${e?.message ?? e}`); }
  };
  /** status: ok | failed | retry (the app came back or the pass could not start: the icon goes away quietly, the next try shows it again). */
  const passUiEnd = async (status, headline) => {
    if (!uiRun) return;
    const run = uiRun; uiRun = null;
    const quiet = status === 'retry';
    try {
      const info = progressInfo('pass', quiet ? 'waiting' : status, undefined, quiet ? null : run);
      if (headline && !quiet) info.headline = headline;
      writeJsonAtomic(passResultFile, { status: quiet ? 'waiting' : status, progress: info });
      await ui.end({ status, headline: info.headline, quiet });
      w.uiEndedAt = Date.now();   // the next balloon (the Remote Control step) waits uiGapMs so this one shows first
    } catch (e) { o.log?.(`waiter: progress indicator: ${e?.message ?? e}`); }
  };

  const clock = o.clock ?? Date.now;           // loop timing; ctx.now() stays the stamp for files and state

  // ---- Remote Control restore (rcrestore.mjs): runs after the account pass, once per stop; the marker is kept young while Claude stays closed
  const rcOptions = () => ({ days: rcCfg()?.days, spawnFix: rcCfg()?.spawnFix, ...(o.rcOpts ?? {}), refreshMs: rcRefreshMs, log: (l) => o.log?.(l) });
  const readApp = (probeProcesses) => (o.status ? o.status(ctx, { probeProcesses }) : appState({ ctx, probeProcesses, now: ctx.now() }));
  /** One attempt. w.rcDone is set when it is settled for this stop (done, or nothing to do); a busy lock or a refusal leaves it for a retry. */
  const rcStep = async () => {
    w.rcTries++;
    let shown = false;
    if (uiOn && Date.now() - w.uiEndedAt < uiGapMs) await new Promise((r) => setTimeout(r, uiGapMs - (Date.now() - w.uiEndedAt)));   // the helper of the account pass shows its closing balloon first
    let r;
    try {
      r = await rcQuitStep(ctx, { ...rcOptions(), onStart: () => { shown = true; passUiStart(RC_START_TEXT); } });
    } catch (e) {
      o.log?.(`waiter: remote control step failed: ${e?.message ?? e}`);
      if (shown) { await passUiEnd('failed', 'Remote Control could not be prepared. Click to open the log.'); w.uiEndedAt = Date.now(); }
      return;
    }
    if (!r.ran) { if (r.reason !== 'locked') { w.rcDone = true; w.rcRefreshAt = clock(); } return; }
    const res = r.res;
    o.log?.(`waiter: remote control restore: ${res.relinked} relinked, ${res.marked} marked, ${res.refreshed} refreshed, status ${res.status}`);
    if (res.status === 'refused_app_running') { if (shown) { await passUiEnd('retry'); w.uiEndedAt = Date.now(); } return; }
    const ok = res.status === 'ok';
    if (shown) { await passUiEnd(ok ? 'ok' : 'failed', ok ? rcDoneText(res) : `Remote Control: only part of it was prepared (${res.relinked} links reset, ${res.marked} sessions). Click to open the log.`); w.uiEndedAt = Date.now(); }
    if (ok || w.rcTries >= RC_MAX_TRIES) {
      w.rcDone = true; w.rcRefreshAt = clock();
      if (res.marked || res.refreshed || res.relinked) w.rcLaunch = { since: (o.rcOpts?.now ?? ctx.now()), runSince: 0 };
    }
  };
  /** While Claude stays closed: keep the marker younger than the hour the app accepts. The app is read afresh (with the process probe) first. */
  const rcRefresh = async () => {
    w.rcRefreshAt = clock();
    let a; try { a = readApp(true); } catch { return; }
    if (!a?.fullAllowed) return;
    try { await rcQuitStep(ctx, rcOptions()); } catch (e) { o.log?.(`waiter: remote control refresh failed: ${e?.message ?? e}`); }
  };
  /**
   * The live relink (rcrestore.mjs liveRelinkPass), while the app runs: clear the stale link of a session whose CLI is not running.
   * `all` is the sweep at an account switch (every record, not only the recent ones). It logs its own line. Never throws.
   */
  const relinkStep = async (all) => {
    const c = rcCfg();
    if (!c || c.liveRelink !== 'idle-only') return;
    // the switch sweep (all) 0.5.10: right after a switch the app tears its CLIs down and the machine is busy, so the process list can come back
    // unreadable (2026-11-20: `unknown 43`, 0 cleared). Unknown never means "no CLI": nothing is written until the list reads, so the sweep
    // retries with a back-off for about 3 minutes (RC reconnected 3.5 minutes after that switch), logs each try, and has no per-pass cap (a
    // deferral would miss the window before RC reconnects).
    const sweep = all ? { liveBackoffMs: ctx.platform === 'win32' ? (o.sweepBackoffMs ?? SWEEP_BACKOFF_MS) : [], max: SWEEP_MAX, cimTimeoutMs: 25000, switchSweep: true } : {};   // off Windows the probe is never available: no back-off to wait out
    // final round (T1): the owed chats (accounts/rc-owed.json, the ones not given up) are looked at whatever their age: the hook gives a chat back when its file is
    // over the hook's size cap, and an owed chat older than `days` is otherwise never a candidate here. (The sweep has no age limit.)
    let alsoIds; if (!all) { try { const st = readOwed(accPath(ctx, 'rc-owed.json')); const ids = st ? Object.entries(st.owed).filter(([, e]) => !e.gaveUp).map(([id]) => id) : []; if (ids.length) alsoIds = ids; } catch { /* no list: the ordinary look */ } }
    try {
      const res = await (o.liveRelinkFn ?? liveRelinkPass)(ctx, { days: c.days, ...sweep, ...(alsoIds ? { alsoIds } : {}), ...(o.rcOpts ?? {}), settings: c, all, log: (l) => o.log?.(l) });
      // 0.5.12: a session that came back from a switch with a random name (idle, its CLI live): the repair is queued for the end of its own turn, never run mid-turn
      // 0.13.0 (A4): the same for a chat that shows the mark (`res.hidden`, idle, CLI live). Both routes go through the busy guard first: a chat with work in
      // the background (a shell, a helper, a waiting question), or one that cannot be told, is not queued now and is asked again on a later pass. One guard
      // per pass, so at most one process listing, and none when there is nothing to repair. The stop asks again by itself (rcRepair, fresh listing).
      const wanted = [...(res?.bounced ?? []), ...(res?.hidden ?? []).map((h) => ({ ...h, hidden: true }))];   // the tag only picks the wording of the queue's log line
      // 0.13.0: the chats this pass cleared, queued or wanted to repair: the trim step leaves them for a later pass
      for (const x of [...(res?.cleared ?? []), ...wanted]) if (x?.cliSessionId) w.touched.add(String(x.cliSessionId).toLowerCase());
      if (wanted.length) {
        const { ready, busy } = await filterBusyRepairs(ctx, wanted, { guard: o.busyGuard, listTree: o.listTree, acct: res.acct ?? undefined, projects: o.rcOpts?.projects, log: (l) => o.log?.(l) });
        if (busy.length) o.log?.(`waiter: ${busy.length} chat(s) with a hidden history or a random name left alone for now (work in the background or not known)`);
        if (ready.length) queueBouncedRepairs(ctx, ready, { log: (l) => o.log?.(l) });
      }
      return res;
    } catch (e) { o.log?.(`waiter: live relink failed: ${e?.message ?? e}`); return { ran: false, reason: 'failed' }; }
  };
  /**
   * 0.13.0 (rc-fixes-plan 3.2, A7): who is on Remote Control now, for the owed list. Under the accounts lock: roll the list over on a new app start or
   * account (rollOwed), drop what is back, record the chats that are eligible, have a live CLI and a non-empty last link (recordSnapshot), and write
   * accounts/rc-owed.json only when something besides the clock changed. Nothing is written (the last good snapshot stays) when the process list is
   * unknown, the lock is busy, the app's start is not known, the sign-in changed during the pass or while waiting for the lock, or the file is missing
   * while this run's claim exists (the prompt's own init creates it and takes the switch claim). The process list is the relink pass's (`res.live`);
   * one is read here only when the pass read none. Never throws.
   */
  const snapshotStep = async (res, signedIn0) => {
    try {
      if (!rcCfg()) return;
      const start = lockStartedAtMs(ctx);
      if (!start) return;
      const acct = readSignedIn(ctx.userData);
      if (!acct || (signedIn0 && String(signedIn0).toLowerCase() !== String(acct).toLowerCase())) return;
      if (res?.acct && String(res.acct).toLowerCase() !== String(acct).toLowerCase()) return;
      let live = res?.live ?? null;
      if (!live) {
        const f = o.rcOpts && 'liveCliIds' in o.rcOpts ? o.rcOpts.liveCliIds : (() => liveCliIds({ platform: ctx.platform, timeoutMs: o.rcOpts?.cimTimeoutMs }));
        const v = typeof f === 'function' ? await f() : f;
        live = v == null ? null : new Set([...v].map((x) => String(x).toLowerCase()));
      }
      if (!live) return;   // unknown never means "no chat is on Remote Control"
      const days = rcCfg()?.days;
      const lock = await withAccountsLock(ctx, async () => {
        const acct2 = readSignedIn(ctx.userData);
        if (!acct2 || String(acct2).toLowerCase() !== String(acct).toLowerCase()) return 'signin-changed';
        const file = accPath(ctx, 'rc-owed.json');
        const old = readOwed(file);
        const claimExists = existsSync(wakeClaimFile(ctx, start));
        if (!old && claimExists) return 'init-left-to-prompt';
        const now = o.rcOpts?.now ?? ctx.now();
        const recs = owedRecords(ctx, acct);
        const foreign = makeForeign(ctx, acct);
        const lastLink = makeLastLink(o.rcOpts?.projects ?? defaultProjects(), recs, { foreign });
        const r = recordSnapshot(old, { start, acct, now, recs, live, lastLink, eligible, days, claimExists });
        foreign.flush();   // 0.14.1: the owner of each link looked at is kept in rc-links.json
        if (!r.state) return 'nothing';
        if (!snapshotChanged(old, r.state)) return 'same';
        writeOwed(file, r.state);
        const owedNow = Object.keys(r.state.owed).length;
        if (r.rolled) o.log?.(`rc-owed: rolled over on a ${r.state.run.start !== old?.run?.start ? 'new app start' : 'new sign-in'}, ${owedNow} chat(s) owed, account ${String(acct).slice(0, 8)}`);
        if (r.dropped?.length) o.log?.(`rc-owed: ${r.dropped.length} chat(s) taken off the list (back, archived or gone), ${owedNow} owed`);
        return 'written';
      });
      if (!lock.ok) o.log?.('waiter: owed-list snapshot skipped, another pass holds the accounts lock');
    } catch (e) { o.log?.(`waiter: owed-list snapshot failed: ${e?.message ?? e}`); }
  };
  /**
   * Final round (T1): a chat the hook gave back for its size (`big` in rc-owed.json) has had the waiter's chance once an ordinary pass that ran (a readable process
   * list, the lock free) has looked at it and not left it for being too fresh, in the middle of a turn, deferred or unknown. From then on the hook's give-backs of it
   * count as tries, so it ends like any other failing chat. Under the accounts lock; read first so nothing is locked when there is nothing to note. Never throws.
   */
  const chanceStep = async (res) => {
    try {
      if (!res || res.ran !== true || res.reason) return;
      const file = accPath(ctx, 'rc-owed.json');
      const st0 = readOwed(file);
      if (!st0) return;
      const left = new Set((Array.isArray(res.sessions) ? res.sessions : []).filter((x) => ['quiet', 'mid-turn', 'deferred', 'unknown', 'live', 'would-clear'].includes(x.outcome)).map((x) => x.id));
      const ids = Object.entries(st0.owed).filter(([id, e]) => e.big && e.big.waiterAt == null && !left.has(id)).map(([id]) => id);
      if (!ids.length) return;
      const now = o.rcOpts?.now ?? ctx.now();
      await withAccountsLock(ctx, async () => { const next = noteWaiterChance(readOwed(file), ids, { now }); if (next) writeOwed(file, next); });
    } catch (e) { o.log?.(`waiter: owed-list chance note failed: ${e?.message ?? e}`); }
  };
  const trimCfg = () => { try { const c = typeof o.rcTrim === 'function' ? o.rcTrim() : o.rcTrim; return c && c.enabled === true ? c : null; } catch { return null; } };
  /**
   * 0.13.0 (rc-fixes-plan 4): one trim step (rctrim.mjs trimStep), off unless rcTrim.enabled. After the snapshot; the chats this pass repaired or
   * queued are left out; whether the app still runs is read right before the call (the module only checks the flag it is given). Never throws.
   */
  const trimLook = async (touched) => {
    try {
      const settings = trimCfg();
      if (!settings) return;
      const appRunning = !!readApp(false)?.running;
      const seams = { ...(o.rcOpts && 'liveCliIds' in o.rcOpts ? { liveCliIds: o.rcOpts.liveCliIds } : {}), ...(o.rcOpts?.projects ? { projects: o.rcOpts.projects } : {}), ...(o.trimOpts ?? {}) };
      const stopIdle = settings.idleStop ? (c) => (o.stopIdleFn ?? stopIdleCli)(ctx, { id: c.id, cli: c.cli, transcript: c.file, ...(o.stopIdleOpts ?? {}) }) : undefined;
      await (o.trimStepFn ?? trimStep)(ctx, { settings, stopIdle, appRunning, skipCli: touched, log: (l) => o.log?.(l), ...seams });
    } catch (e) { o.log?.(`waiter: trim step failed: ${e?.message ?? e}`); }
  };
  /**
   * 0.14.1 (rcTrim.trimAtQuit, off by default): the app is fully closed, so every chat still to be trimmed is, until it comes back. Never throws.
   * False = a process was still live or could not be listed, so ask again on a later tick; true = nothing more to try for this stop.
   */
  const quitTrim = async () => {
    try {
      const settings = trimCfg();
      if (!settings?.trimAtQuit) return true;
      const seams = { ...(o.rcOpts && 'liveCliIds' in o.rcOpts ? { liveCliIds: o.rcOpts.liveCliIds } : {}), ...(o.rcOpts?.projects ? { projects: o.rcOpts.projects } : {}), ...(o.trimOpts ?? {}) };
      const log = (l) => { if (l !== w.quitLog) { w.quitLog = l; o.log?.(l); } };   // a retry that is refused again says so once
      const r = await (o.trimAtQuitFn ?? trimAtQuit)(ctx, { settings, appRunning: () => !!readApp(false)?.running, between: () => beat(), log, ...seams });
      return !['claude-alive', 'claude-unknown', 'unknown-processes'].includes(r?.reason);
    } catch (e) { o.log?.(`waiter: trim at quit failed: ${e?.message ?? e}`); return true; }
  };
  /** The live relink, then (every ordinary pass, not the switch sweep) the owed-list snapshot and the trim step: a throw or a skip in one never stops the other. */
  const liveStep = async (all) => {
    w.touched = new Set();
    let signedIn0 = null; try { signedIn0 = readSignedIn(ctx.userData); } catch { /* unreadable: the snapshot re-reads it */ }
    const res = await relinkStep(all);
    if (!all) { await chanceStep(res); await snapshotStep(res, signedIn0); await trimLook(w.touched); }
    return res;
  };
  /**
   * The switch sweep, in the background (its back-off takes minutes; the watcher goes on serving the folders). One at a time, and one per
   * sign-in: a second trigger for the same switch (the switch event and a new waiter's start-up look) does nothing. `w.sweep` is the promise.
   */
  const sweepLook = () => {
    const c = rcCfg();
    if (!c || c.liveRelink !== 'idle-only') return;
    let acct = null; let at = null;
    try {
      acct = readSignedIn(ctx.userData);
      at = recentSwitch(ctx, acct, ctx.now(), o.sweepRecentMs ?? SWEEP_RECENT_MS, { rcLog: o.rcOpts?.rcLog });
    } catch (e) { o.log?.(`waiter: sweep look failed: ${e?.message ?? e}`); return; }
    if (at === null) return;
    if (w.sweeping) { if (at !== w.sweepAt) w.sweepAgain = true; return; }
    if (clock() < w.sweepFailUntil) return;
    const done = readSweepDone(ctx);
    const same = !!done && done.acct === String(acct).toLowerCase() && done.at === at;
    let kind = null;
    if (!sweepRanFor(done, acct, at)) kind = 'first';
    else if (same && done.secondDoneAt === null && ctx.now() - done.firstDoneAt >= (o.sweepSecondMs ?? SWEEP_SECOND_MS)) kind = 'second';
    if (kind) startSweep(acct, at, kind, same ? done : null);
  };
  /**
   * 0.5.22: the local connector entries follow the signed-in account. Started in the background (`claude mcp list` can take its 45 s timeout: the tick
   * must not wait for it); one at a time. The 30 minute retry gate lives in applyLocalEntries (per entry, success or not).
   */
  const entriesLook = (signedIn, force) => {
    if (w.entriesBusy) { if (force) w.entriesForce = true; return; }
    w.entriesBusy = true;
    const go = (f) => applyLocalEntries(ctx, { signedIn, force: f }).catch((e) => { o.log?.(`waiter: local entries failed: ${e?.message ?? e}`); }).then(() => { if (w.entriesForce) { w.entriesForce = false; return go(true); } w.entriesBusy = false; });
    try { go(!!force).catch(() => { w.entriesBusy = false; }); } catch (e) { w.entriesBusy = false; o.log?.(`waiter: local entries failed: ${e?.message ?? e}`); }
  };
  /** 0.5.26: the post-switch report (accounts/post-switch.json): early when the switch is first seen, final once the sign-in has settled. One at a time, in the background. */
  const afterSwitchLook = () => {
    if (w.afterSwitching) return;
    w.afterSwitching = true;
    afterSwitchStep(ctx).then((st) => { if (st) o.log?.(`waiter: post-switch report written (${st})`); }).catch(() => {}).then(() => { w.afterSwitching = false; });
  };
  /** 0.5.27: mirror a newer CLI plugin install over older app copies (at most once a minute, at once when installed_plugins.json changes). o.pluginMirror: false in tests, or a stand-in {tick()}. */
  const mirror = watching && o.pluginMirror !== false ? (o.pluginMirror ?? createMirrorWatch(ctx, { log: (l) => o.log?.(l) })) : null;
  /**
   * 0.9.4: the CLI's cached identity follows the app's account. Capture (store the config's block when it is a linked account's) on every look, throttled to
   * `identityEveryMs`; align (write the loaded account's stored block into ~/.claude.json) when the signed-in account is not the one last aligned, or when
   * `forceAlign` (a switch the livePass just reported). Capture runs first, so the block about to be replaced is kept. Always BEFORE the switch sweep.
   * A transient failure (no-config, write-failed, verify-failed, locked, raced, error) is tried again on a later pass after a bounded backoff (20 s, doubling, at most 5 min),
   * never in a busy loop; a settled result (aligned, already, no-block, mismatch, ...) is final until the account changes.
   * o.cliIdentity: false = off (tests); {step, alignEnabled, configPath, everyMs, retryMs} = stand-ins. Never throws.
   */
  const identityLook = (forceAlign) => {
    const ci = o.cliIdentity;
    if (ci === false) return;
    let acct = null;
    try { acct = readSignedIn(ctx.userData); } catch { acct = null; }
    if (acct !== w.idFailAcct) { w.idFailAcct = acct; w.idFails = 0; w.idRetryAt = 0; }   // another account: the backoff starts over
    const doAlign = !!forceAlign || (!!acct && acct !== w.idAligned && clock() >= w.idRetryAt);
    if (!doAlign && clock() - w.idAt < (ci?.everyMs ?? IDENTITY_EVERY_MS)) return;
    w.idAt = clock();
    try {
      const alignEnabled = typeof o.cliIdentityAlign === 'function' ? o.cliIdentityAlign() !== false : (ci?.alignEnabled ?? true);
      const r = (ci?.step ?? identityStep)(ctx, { align: doAlign, alignEnabled, configPath: ci?.configPath, loadedAccount: acct, log: (l) => o.log?.(l) });
      if (doAlign && r?.align) {
        if (ALIGN_RETRY_STATUSES.includes(r.align.status)) {
          w.idFails = Math.min((w.idFails ?? 0) + 1, 20);
          w.idRetryAt = clock() + Math.min((ci?.retryMs ?? IDENTITY_RETRY_MS) * 2 ** (w.idFails - 1), IDENTITY_RETRY_MAX_MS);
        } else { w.idAligned = acct ?? w.idAligned; w.idFails = 0; w.idRetryAt = 0; }
      }
    } catch (e) { o.log?.('cli-identity: step failed'); w.idFails = Math.min((w.idFails ?? 0) + 1, 20); w.idRetryAt = clock() + Math.min((ci?.retryMs ?? IDENTITY_RETRY_MS) * 2 ** (w.idFails - 1), IDENTITY_RETRY_MAX_MS); }
  };
  const startSweep = (acct, at, kind, prev) => {
    w.sweeping = true; w.sweepAt = at; w.sweepAgain = false;
    const rec = kind === 'first' ? { acct, at, startedAt: ctx.now(), firstDoneAt: null, secondDoneAt: null } : { ...prev };
    // claimed before the work; a record without firstDoneAt is an unfinished sweep, run again by the next look (this watcher's or a replaced one's).
    // A record that cannot be written must not turn every poll into a new sweep: wait SWEEP_FAIL_WAIT_MS (review 0.5.20).
    if (kind === 'first' && !writeSweepDone(ctx, rec)) w.sweepFailUntil = clock() + SWEEP_FAIL_WAIT_MS;
    o.log?.(`waiter: switch sweep (${kind}) for the sign-in that began ${new Date(at).toISOString()}`);
    w.sweep = (async () => {
      try {
        let last = null;
        await sweepWithRetry(async () => (last = await liveStep(true)), { retryMs: o.sweepRetryMs, windowMs: o.sweepWindowMs, sleep: o.sweepSleep, now: o.sweepNow, stop: () => w.sweepAgain });
        if (last?.reason === 'locked' || last?.reason === 'failed' || last?.unknown > 0) {
          // the lock stayed busy, the pass failed or the process list stayed unreadable for the whole window: nothing was cleared, so the sweep is not finished and
          // the report must not say it ran (review 0.5.20). The next look sweeps again, after SWEEP_FAIL_WAIT_MS, while the switch is recent (SWEEP_RECENT_MS).
          // Sessions that are merely busy (live, mid-turn) stay what they were: the sweep ran, their repair is the turn-end request's job.
          if (!w.sweepAgain) w.sweepFailUntil = clock() + SWEEP_FAIL_WAIT_MS;
          o.log?.(`waiter: switch sweep (${kind}) could not read or lock; it runs again`);
        } else if (!writeSweepDone(ctx, kind === 'first' ? { ...rec, firstDoneAt: ctx.now() } : { ...rec, secondDoneAt: ctx.now() })) w.sweepFailUntil = clock() + SWEEP_FAIL_WAIT_MS;
      } catch (e) { w.sweepFailUntil = clock() + SWEEP_FAIL_WAIT_MS; o.log?.(`waiter: switch sweep failed: ${e?.message ?? e}`); }
      finally { w.sweeping = false; }
    })();
  };
  /**
   * 0.5.20: kept turn-end requests (rc-turn-end/<cli>.json) whose session is idle. A request is kept when its helper was refused (the accounts
   * lock was busy) or when no turn of that session ended since it was queued; an idle session never has a next turn, so the waiter serves it
   * (the repair itself refuses a session that is mid-turn, and that session's own Stop hook serves it then). One at a time, in the background.
   * `w.turnEnd` is the promise.
   */
  const turnEndLook = () => {
    if (w.turnEnding || !rcCfg()) return;
    let id = null;
    try { id = dueTurnEndRequests(ctx).find((x) => !(clock() < (w.turnEndNext.get(x) ?? 0))) ?? null; } catch { return; }
    if (!id) return;
    w.turnEnding = true; w.turnEndNext.set(id, clock() + TURN_END_WAITER_GAP_MS);
    o.log?.(`waiter: kept turn-end request for ${id.slice(0, 8)}: serving it`);
    w.turnEnd = (async () => {
      try { await serveTurnEndRequest(ctx, id, { projects: o.rcOpts?.projects, rcLog: o.rcOpts?.rcLog, platform: ctx.platform, log: (l) => o.log?.(l), ...(o.turnEndOpts ?? {}) }); }
      catch (e) { o.log?.(`waiter: turn-end request failed: ${e?.message ?? e}`); }
      finally { w.turnEnding = false; }
    })();
  };
  /**
   * 0.9.5: after a completed switch, the transcripts modified in the last `days` days name the account just signed in (credential_org rows), so a
   * conversation resumed or started later mints its Remote Control link WITH history. Stopped conversations are rewritten; a running CLI is left alone and
   * listed (the rc-repair --stop-cli procedure fixes it). Once per sign-in (accounts/rc-identity-done.json); a pass that could not finish (process list
   * unreadable, a file changed meanwhile, the lock busy) is tried again after SWEEP_FAIL_WAIT_MS while the switch is recent. o.rcIdentity: undefined or
   * false = off (tests); {enabled, days} or a function returning it (the CLI passes the saved config); o.rcIdentityOpts = identityPass seams. Never throws.
   */
  const rcIdentityLook = () => {
    let cfg = null;
    try { const c = typeof o.rcIdentity === 'function' ? o.rcIdentity() : o.rcIdentity; cfg = c && c.enabled !== false ? c : null; } catch { cfg = null; }
    if (!cfg || w.idPassing || clock() < w.idPassFailUntil) return;
    let acct = null; let at = null;
    try {
      acct = readSignedIn(ctx.userData);
      at = acct ? recentSwitch(ctx, acct, ctx.now(), o.sweepRecentMs ?? SWEEP_RECENT_MS, { rcLog: o.rcOpts?.rcLog }) : null;
    } catch (e) { o.log?.(`waiter: identity look failed: ${e?.message ?? e}`); return; }
    if (at === null || identityRanFor(readIdentityDone(ctx), acct, at)) return;
    if (w.idFailsAt !== `${acct}@${at}`) { w.idFails = new Map(); w.idFailsAt = `${acct}@${at}`; }   // the per-file retry record lives for one sign-in
    w.idPassing = true;
    w.idPass = (async () => {
      try {
        const lk = await withAccountsLock(ctx, () => identityPass(ctx, { acct, days: cfg.days ?? 30, apply: true, projects: o.rcOpts?.projects, log: (l) => o.log?.(l), failures: w.idFails,
          listProcs: () => liveCliProcs({ platform: ctx.platform }), ...(o.rcIdentityOpts ?? {}) }));
        if (!lk.ok) { w.idPassFailUntil = clock() + SWEEP_FAIL_WAIT_MS; return; }
        const r = lk.value;
        if (!r.ok || r.unknown || r.failed > 0 || r.deferred > 0) {
          // a file that failed is tried again after a growing gap (identityPass), at most MAX_ID_TRIES times; the pass is not re-run before the earliest of them
          const gap = r.nextRetryAt !== null && r.nextRetryAt !== undefined ? Math.max(SWEEP_FAIL_WAIT_MS, r.nextRetryAt - ctx.now()) : SWEEP_FAIL_WAIT_MS;
          w.idPassFailUntil = clock() + gap;
          if (w.idLoggedKey !== `${r.reason ?? ''}|${r.deferred}|${r.failed}|${r.changedFiles}`) {
            w.idLoggedKey = `${r.reason ?? ''}|${r.deferred}|${r.failed}|${r.changedFiles}`;
            o.log?.(`waiter: identity pass incomplete (${r.reason ?? (r.unknown ? 'process list unreadable' : `${r.deferred + r.failed} file(s) not rewritten`)}); ${r.changedFiles} conversation(s) rewritten so far, tried again later`);
          }
          return;
        }
        const rec = { acct, at, doneAt: ctx.now(), changed: r.changed, hsRows: r.hsRows ?? 0, changedFiles: r.changedFiles, failed: r.failed + (r.gaveUp ?? 0), running: r.running.map((x) => ({ cli: x.cli, rows: x.rows })) };
        if (r.gaveUp) o.log?.(`waiter: identity pass gave up on ${r.gaveUp} file(s) after ${MAX_ID_TRIES} tries each; run accounts rc-identity --apply after fixing the cause`);
        if (!writeIdentityDone(ctx, rec)) w.idPassFailUntil = clock() + SWEEP_FAIL_WAIT_MS;
        o.log?.(`waiter: identity pass done for ${acct.slice(0, 8)}: ${r.changedFiles} conversation(s) rewritten (${r.changed} row(s)), ${r.running.length} running CLI(s) left`);
      } catch (e) { w.idPassFailUntil = clock() + SWEEP_FAIL_WAIT_MS; o.log?.(`waiter: identity pass failed: ${e?.message ?? e}`); }
      finally { w.idPassing = false; }
    })();
  };
  /**
   * 0.9.7: conversations the identity pass skipped because their CLI was running (accounts/rc-identity-pending.json) are fixed soon after that CLI exits. Runs
   * on the loop's own poll, whether or not the app runs (an app quit closes its CLIs; this waiter outlives the app), throttled to `pendingEveryMs` (the process
   * list is one PowerShell call); the first look after the waiter starts is immediate. Only listed files are looked at; a CLI is never stopped or signalled and
   * a session is never woken. Same gates as the pass (live list, quiet window, recheck before rename, backup). Background, one at a time, `w.pend` is the promise.
   * o.rcIdentity gates it like the switch-time pass; o.pendingOpts (else o.rcIdentityOpts) = servePending seams; o.pendingEveryMs. Never throws.
   */
  const pendingLook = (go) => {
    if (!go || !watching || w.pendBusy || w.idPassing || clock() - w.pendAt < (o.pendingEveryMs ?? PENDING_EVERY_MS)) return;
    let cfg = null;
    try { const c = typeof o.rcIdentity === 'function' ? o.rcIdentity() : o.rcIdentity; cfg = c && c.enabled !== false ? c : null; } catch { cfg = null; }
    if (!cfg) return;
    w.pendAt = clock();
    let acct = null;
    try { if (!existsSync(pendingFile(ctx))) return; acct = readSignedIn(ctx.userData); } catch { return; }
    if (!acct) return;
    w.pendBusy = true;
    w.pend = (async () => {
      try {
        const po = { ...(o.rcIdentityOpts ?? {}), ...(o.pendingOpts ?? {}) };
        const lk = await withAccountsLock(ctx, () => servePending(ctx, { acct, log: (l) => o.log?.(`waiter: ${l}`), listProcs: po.listProcs ?? (() => liveCliProcs({ platform: ctx.platform })), quietMs: po.quietMs, writeSeams: po.writeSeams }));
        if (!lk.ok) return;   // the accounts lock is busy: the next look tries again
        const r = lk.value;
        const key = `${r.reason ?? ''}|${r.unknown}|${r.entries}|${r.fixed}|${r.still}|${r.failed}`;
        if ((r.fixed || r.dropped || r.expired || r.failed || r.unknown || r.reason) && w.pendLoggedKey !== key) {
          w.pendLoggedKey = key;
          o.log?.(`waiter: identity pending: ${r.fixed} fixed, ${r.dropped + r.expired} dropped, ${r.still} still waiting${r.failed ? `, ${r.failed} failed` : ''}${r.unknown ? ' (process list unreadable, nothing written)' : ''}${r.reason ? ` (${r.reason})` : ''}`);
        }
      } catch (e) { o.log?.(`waiter: identity pending failed: ${e?.message ?? e}`); }
      finally { w.pendBusy = false; }
    })();
  };
  const switchSweep = sweepLook;   // the switch seen by this watcher's own pass is a hint: the record on disk decides
  /**
   * Sessions started from claude.ai under another account (rcspawn.mjs). While the app runs: detect and report only ("pending, fixed at the
   * next quit or switch"), once per change of the flagged set. At a stop with rcRestore off (rcQuitStep does it otherwise): repair.
   */
  const spawnLook = () => {
    const c = spawnCfg();
    if (!c) return;
    try {
      const r = spawnFixCore(ctx, { ...(o.rcOpts ?? {}), spawnFix: c.spawnFix, apply: false });
      const key = r.pending.map((x) => x.id).join(',');
      if (key && key !== w.spawnSeen) o.log?.(spawnLine(r));
      w.spawnSeen = key;
    } catch (e) { o.log?.(`waiter: rc-spawn look failed: ${e?.message ?? e}`); }
  };
  const spawnStop = async () => {
    w.spawnDone = true;
    const c = spawnCfg();
    if (!c) return;
    try { await spawnFixStep(ctx, { ...(o.rcOpts ?? {}), spawnFix: c.spawnFix, apply: true, log: (l) => o.log?.(l) }); }
    catch (e) { o.log?.(`waiter: rc-spawn step failed: ${e?.message ?? e}`); }
  };
  /** After the app started: say what its own launch restore did (the pass line with its outcome), so we learn whether the server flags allow it here. */
  const rcLaunchLook = () => {
    const L = w.rcLaunch;
    if (!L.runSince) L.runSince = clock();
    const out = readLaunchOutcome(o.rcOpts?.appLog ?? defaultAppLog(ctx.platform), L.since);
    const timedOut = clock() - L.runSince >= LAUNCH_LOOK_MS;
    if (out.outcome || timedOut) {
      if (out.found) { o.log?.(`waiter: the app's launch restore: outcome ${out.outcome ?? 'none logged'}`); for (const l of out.lines) o.log?.(`waiter:   ${l}`); }
      else o.log?.('waiter: the app logged nothing about a launch restore (no marker was consumed, or its log is elsewhere)');
      w.rcLaunch = null;
    }
  };
  // the watcher's own state: events only set flags (S6: an event is a hint, the poll does the same work)
  const w = { dirty: false, dirtyAt: 0, event: false, coolUntil: 0, fullDone: false, settledProbeAt: -Infinity, uiMuteUntil: 0,
    rcDone: false, quitTrimDone: false, quitStopAt: null, quitLog: null, rcTries: 0, rcRefreshAt: 0, rcLaunch: null, uiEndedAt: 0, liveAt: clock(), spawnDone: false, spawnSeen: '',
    idAligned: null, idAt: -Infinity, idFails: 0, idRetryAt: 0, idFailAcct: undefined,
    sweep: null, sweeping: false, sweepAgain: false, sweepAt: null, sweepFailUntil: 0, idPass: null, idPassing: false, idPassFailUntil: 0, pend: null, pendBusy: false, pendAt: -Infinity, pendLoggedKey: '',
    turnEnd: null, turnEnding: false, turnEndNext: new Map() };
  const rcRefreshMs = o.rcRefreshMs ?? MARKER_REFRESH_MS;
  const uiGapMs = o.uiGapMs ?? (testPoll ? 0 : 1500);
  /** The accounts are not linked and nothing asks for a link: this watcher only does the Remote Control restore. */
  const rcOnly = (rs) => watching && !!rcCfg() && !asksOp(rs);
  let wake = null;
  const sleep = o.sleep ?? ((ms) => new Promise((res) => {
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); wake = null; res(); }
    wake = done;
  }));
  const hint = (immediate) => { w.dirty = true; w.dirtyAt = immediate ? -Infinity : clock(); w.event = true; wake?.(); };
  const watchers = new Map();                  // path -> fs.FSWatcher
  const openWatch = (path, listener) => {
    if (watchers.has(path)) return;
    try {
      const wt = watchFn(path, { persistent: false }, listener);
      wt?.on?.('error', () => {});
      watchers.set(path, wt);
    } catch { /* the poll timer still works */ }
  };
  if (o.watchLockfile !== false && ctx.userData) {
    // the lock marker wakes the loop (the app started or quit); config.json is the app's account switch. The app rewrites config.json
    // for many other reasons (window state, settings): only a change of the signed-in account is urgent (N4), the rest waits for the poll.
    let lastSigned = readSignedIn(ctx.userData);
    openWatch(ctx.userData, (_ev, name) => {
      if (name === 'lockfile' || name === 'SingletonLock') wake?.();
      else if (watching && name === 'config.json') {
        const now = readSignedIn(ctx.userData);
        if (now !== lastSigned) { lastSigned = now; hint(true); }
      }
    });
  }
  /** One watch per account folder (not recursive: the app saves by rename, which a directory watch reports on every platform). */
  const syncFolderWatches = () => {
    if (!watching || o.watchLockfile === false || !ctx.store) return;
    const want = new Set([ctx.store, ...listFolders(ctx.store).map((f) => f.path)]);
    for (const [p, wt] of watchers) if (p !== ctx.userData && !want.has(p)) { try { wt?.close?.(); } catch { /* ignore */ } watchers.delete(p); }
    for (const p of want) openWatch(p, (_ev, name) => { if (!name || !QUIET_NAME.test(String(name))) hint(false); });
  };

  const startedAt = clock();
  try {
    let reasons = beat();
    const st0 = loadState(ctx);
    const wantsOp = asksOp(reasons) || (!st0.linked && !rcOnly(reasons));
    if (!wantsOp && !owedWork(ctx, {}).owed && !(watching && (st0.linked || rcCfg()))) return { exit: 'nothing-owed' };

    let negatives = 0; let firstNegAt = 0; let nullStreak = 0;
    const stopWatch = createStopWatch(ctx, { log: o.log ? (l) => o.log(`waiter: ${l}`) : undefined, clock, probeEveryMs, status: o.status });
    while (clock() - startedAt < maxLife) {
      // the claim is the single-instance proof: gone (the state folder was removed) or taken over, so this process has no business here
      // (N7: one failed read is not a lost claim, an antivirus scan or a sharing violation can fail it: look again before giving up)
      let held = readJson(claimFile(ctx), null);
      for (let i = 0; !held && i < 3; i++) { sleepSync(30); held = readJson(claimFile(ctx), null); }
      if (!held || held.pid !== process.pid) return { exit: 'lost-claim' };
      reasons = beat();
      mirror?.tick();
      const now = clock();
      // S4: settled = the pass for this stop is done (or none was owed) and nothing new is asked. The app is closed and the lock
      // marker is gone, so the stop watch would start a hidden PowerShell every poll just to learn the same thing again. While
      // settled it asks the OS only every probeEveryMs; the lock marker coming back wakes the loop and is read without a probe.
      const settled = watching && w.fullDone && !asksOp(reasons) && (() => { const s = loadState(ctx); return s.linked ? !s.fullPassOwed : rcOnly(reasons); })();
      const skipProbe = settled && now - w.settledProbeAt < probeEveryMs;
      if (settled && !skipProbe) w.settledProbeAt = now;
      const app = stopWatch.read({ now, ...(skipProbe ? { probeProcesses: false } : {}) });
      nullStreak = app.s2 === null && app.s1 === false ? nullStreak + 1 : 0;
      if (app.fullAllowed) { if (!negatives) firstNegAt = now; negatives++; } else { negatives = 0; }
      if (app.running) { w.fullDone = false; w.rcDone = false; w.quitTrimDone = false; w.quitStopAt = null; w.quitLog = null; w.rcTries = 0; w.spawnDone = false; }
      if (app.running && w.rcLaunch && rcCfg()) rcLaunchLook();
      else if (!app.running && w.rcDone && rcCfg() && clock() - w.rcRefreshAt >= rcRefreshMs) await rcRefresh();
      // the live relink, every liveEveryMs while the app runs (the first look after an app start is the wake hook's)
      if (app.running) { identityLook(false); rcIdentityLook(); sweepLook(); turnEndLook(); afterSwitchLook(); }   // 0.5.20: every loop, not only the first of a new watcher or the edge of the own pass
      // 0.9.7: the app may be down (its CLIs closed with it): the listed conversations are still fixed, but only once the stop's own work (the owed pass and the
      // Remote Control restore) is done: the look holds the accounts lock for as long as the rewrites take, and those steps must not find it held at the stop edge
      pendingLook(app.running || (settled && (w.rcDone || !rcCfg() || w.rcTries >= RC_MAX_TRIES)));
      if (!app.running) w.liveAt = clock();
      else if ((rcCfg() || spawnCfg()) && clock() - w.liveAt >= (o.liveEveryMs ?? rcCfg()?.liveEveryMs ?? RC_DEFAULTS.liveEveryMs)) { w.liveAt = clock(); if (rcCfg()) await liveStep(false); spawnLook(); }

      // ---- the app runs and the accounts are linked: keep the folders the app has not loaded current
      if (watching && app.running) {
        const state = loadState(ctx);
        if (state.linked) {
          syncFolderWatches();
          const byEvent = w.event; w.event = false;
          if (!byEvent) { w.dirty = true; w.dirtyAt = -Infinity; }                       // a poll tick: do the same check
          if (w.coolUntil && ctx.now() >= w.coolUntil) { w.dirty = true; w.dirtyAt = -Infinity; w.coolUntil = 0; }   // a cooling folder is free now
          if (w.dirty && now - w.dirtyAt < debounceMs) { await sleep(Math.max(1, debounceMs - (now - w.dirtyAt))); continue; }
          if (w.dirty) {
            w.dirty = false;
            let res = null;
            try { res = await livePass(ctx, { app, remoteList: readJson(accPath(ctx, 'remote-list.json'), null), ...(o.passOpts?.() ?? {}) }); } catch (e) { o.log?.(`waiter: targeted pass failed: ${e?.message ?? e}`); }
            if (res?.rectify?.conflicts?.length) o.log?.(`waiter: ${res.rectify.conflicts.length} conversation(s) continued from a stale copy`);
            if (res?.switched) {
              o.log?.(`waiter: the signed-in account changed; the previous account's folders cool for a few seconds`);
              identityLook(true);     // 0.9.4: capture, then align the CLI identity to the account just signed in: before the sweep and before any session resumes
              rcIdentityLook();       // 0.9.5: the transcripts of recent conversations name the account just signed in (a running CLI is only listed)
              switchSweep();          // the sessions of the account just signed in: clear every stale link while their CLIs are not running yet (background, with a back-off)
              spawnLook();            // and name the ones started from claude.ai under the account just left (detached at the next stop)
            }
            // 0.5.22: the local connector entries (bus, grocery-list) follow the signed-in account; here only, never from a hook
            if (app.signedIn) entriesLook(app.signedIn, !!res?.switched);
            await toastConflicts(ctx, o.notify);
            const end = coolingEndsAt(loadState(ctx), ctx.now());
            w.coolUntil = end;
            await sleep(end ? Math.max(50, Math.min(pollMs, end - ctx.now() + 100)) : pollMs);
            continue;
          }
        }
      }

      // ---- the stop is confirmed: the pass that is owed
      if (negatives >= 2 && now - firstNegAt >= gapMs) {
        const state = loadState(ctx);
        const asked = asksOp(reasons) || (!state.linked && !rcOnly(reasons));
        // a watcher runs a full pass once per stop, and only when one is owed (the old waiter ran one pass and exited)
        const needed = !watching || asked || state.fullPassOwed || (!w.fullDone && owedWork(ctx, { state, app }).owed);
        if (needed) {
          const op = pickOp(reasons, state);
          // S4: whatever runs while Claude is closed is announced (a tray icon and a balloon at the start and the end; a
          // notification on macOS and Linux). A pass that did nothing because something else held the lock does not announce
          // itself again for ten minutes, so a long interactive command cannot turn into a balloon every poll.
          const shown = clock() >= w.uiMuteUntil;
          if (shown) passUiStart();
          let res;
          try {
            res = await op.fn(ctx, { reasons, log: (l) => o.log?.(l), ...(o.passOpts?.() ?? {}) });
          } catch (e) {
            const report = { at: new Date(ctx.now()).toISOString(), op: op.name, ok: false, error: String(e?.message ?? e) };
            writeJsonAtomic(accPath(ctx, 'last-pass.json'), report);
            await passUiEnd('failed');
            return { exit: 'failed', report };
          }
          if (!res.ok && (res.aborted || RETRY_REASONS.has(res.reason))) {
            await passUiEnd('retry');
            if (!res.aborted) w.uiMuteUntil = clock() + UI_MUTE_MS;
            negatives = 0; await sleep(pollMs); continue;
          }
          const report = lastPassOf(op.name, res, ctx);
          writeJsonAtomic(accPath(ctx, 'last-pass.json'), report);
          if (res.ok) w.uiMuteUntil = 0;
          if (!uiOn) {   // no indicator (config progressIcon off): the old toast after a link or unlink, nothing after a routine full pass
            if (res.ok && op.name !== 'full') {
              const n = report.ids;
              o.notify?.(op.name === 'unlink' ? 'Claude accounts unlinked' : 'Claude accounts linked',
                op.name === 'unlink' ? 'Each conversation is back in its own account.' : `${n ?? 'All'} conversations in every account`);
            }
          } else {
            if (!uiRun) passUiStart();   // an earlier attempt that did nothing kept the start notice back: the user is told now
            await passUiEnd(res.ok ? 'ok' : 'failed', res.ok ? PASS_DONE_TEXT[op.name] : undefined);
          }
          if (watching && res.ok && op.name !== 'unlink') {   // linked, or a full pass done: go on watching for the next start
            w.fullDone = true; negatives = 0; reasons = dropAsked();
            await sleep(rcCfg() && !w.rcDone ? Math.min(pollMs, FAST_POLL_MS) : pollMs);   // the Remote Control step is next: not after 30 s
            continue;
          }
          return { exit: res.ok ? 'done' : 'gave-up', report };
        } else if (watching) {
          w.fullDone = true;   // nothing is owed at this stop: settled until the app runs again (the probe backs off)
        }
        // Remote Control restore: after the account pass (the records are one inode per conversation by now), once per stop
        if (watching && w.fullDone && !w.rcDone && rcCfg() && w.rcTries < RC_MAX_TRIES) { await rcStep(); if (!w.rcDone) { negatives = 0; await sleep(pollMs); continue; } }
        // the trim at quit: after the restore (the links are in place), done once per stop, asked again for QUIT_TRIM_RETRY_MS while a process is in the way; needs rcRestore like the trim step
        if (watching && w.rcDone && !w.quitTrimDone && rcCfg()) {
          w.quitStopAt ??= clock();
          if (clock() - w.quitStopAt <= QUIT_TRIM_RETRY_MS) w.quitTrimDone = await quitTrim();
          else { w.quitTrimDone = true; o.log?.('waiter: trim at quit given up for this stop, a process was still live or unknown'); }
        }
        // the spawn fix with rcRestore off (with it on, the step above did it): once per stop
        if (watching && w.fullDone && !w.spawnDone && !rcCfg()) await spawnStop();
      }
      // the lock marker is gone: the stop is being confirmed, so look again at once (not after 30 s)
      await sleep(app.s1 === false && !settled && nullStreak < FAST_NULL_LIMIT && (!watching || negatives < 2) ? Math.min(pollMs, FAST_POLL_MS) : pollMs);
    }
    return { exit: 'expired' };
  } finally {
    try { await w.idPass; } catch { /* logged inside */ }   // a pass in flight (it yields between files) finishes before the waiter returns
    try { await w.pend; } catch { /* logged inside */ }
    for (const wt of watchers.values()) { try { wt?.close?.(); } catch { /* ignore */ } }
    releaseWaiter(ctx);
  }
}
