#!/usr/bin/env node
/**
 * cli.mjs — entry point for hooks and manual runs.
 *
 *   node lib/cli.mjs status         what would sync, and is the machine ready
 *   node lib/cli.mjs push           local -> remote
 *   node lib/cli.mjs pull           remote -> local
 *   node lib/cli.mjs auto-pull      pull ONLY if another machine pushed since ours
 *                                   (from the hook: one shared, background check per remoteCheckMinutes)
 *   node lib/cli.mjs config          print settings
 *   node lib/cli.mjs config remote <remote:path>   change where backups go
 *
 * Remote resolves as: CLAUDE_SESSION_SYNC_REMOTE > config.json > "gdrive:Claude/live".
 *
 * Hooks call this. Exit code 0 always for hook-invoked paths unless --strict:
 * a sync problem should surface as a notification, never as a blocked session.
 *
 * Flags:
 *   --from-hook   Set by hooks.json, never by a human or the skills. Applies
 *                 the debounce window (config.debounceMinutes) and hands the
 *                 real work off to a detached background process instead of
 *                 running it synchronously — see spawnDetachedSelf() below.
 *                 A manual `push`/`pull`/`auto-pull` always runs synchronously
 *                 and immediately, with no debounce, so the sync skill's
 *                 "push before switching machines" promise still holds.
 *   --strict      Non-zero exit on a real sync failure (still exit 0 for
 *                 "paused"/"not configured", which are not failures).
 *   --quiet       Suppress ALL notifications for this run, hook or not.
 */

import { push, pull, preflight, remoteNewer, remoteCheck, remoteRecordList, readDeferredFiles } from './sync.mjs';
import { gate, recordOwner, adoptClaim, releaseClaim, markDone, READ_MAX_MS } from './remote-check.mjs';
import { notify, ensureSender, configureNotify } from './notify.mjs';
import { loadConfig, saveConfig, validateRemote, describeConfig, CONFIG_FILE, remoteCheckMinutes, ACCOUNT_LINK_MODES, LIVE_RELINK_MODES, SPAWN_FIX_MODES, rcIdentitySettings } from './config.mjs';
import { acquireLock } from './lock.mjs';
import { requestDeferred, refreshDeferred, settleDeferred, readDeferred } from './defer.mjs';
import { makeCtx, loadState, withAccountsLock, saveState, accPath, readJson, writeJsonAtomic, rollbackActive, rollbackMarkerFile } from './accounts/state.mjs';
import { listFolders, groupOf, accountsOf, pendingPairs, answerPairs } from './accounts/folders.mjs';
import { appState, lockfilePresent, lockStartedAtMs, signedInNow } from './accounts/appstate.mjs';
import { identityPass, identityTarget } from './accounts/transcript-identity.mjs';
import { liveCliProcs } from './accounts/proc.mjs';
import { fullPass, livePass, link, unlink, dryRectify } from './accounts/pass.mjs';
import { ensureWaiter, runWaiter, replaceOldWaiter } from './accounts/waiter.mjs';
import { isReconnectPrompt, reconnectDecision, blockOutput, previousAppStartMs } from './accounts/rcquiet.mjs';
import { trimStep, trimOne, trimCandidates, trimFindOne, trimLine, countRows } from './accounts/rctrim.mjs';
import { rcProgress, rcProgressLine } from './accounts/rcprogress.mjs';
import { readSignedIn as trimSignedIn } from './accounts/appstate.mjs';
import { accountRecords, findTranscript, defaultProjects, rcSettings, wakeWithRelink, rcLogonStep, liveRelinkPass, rcSweep } from './accounts/rcrestore.mjs';
import { rcRepair, turnEndHook, runTurnEnd, rcNameStatus } from './accounts/rcrepair.mjs';
import { recentSwitch, readSweepDone, writeSweepDone } from './accounts/rclinks.mjs';
import { spawnPlan, spawnFixStep, spawnLook, spawnLine } from './accounts/rcspawn.mjs';
import { installLogonTask, uninstallLogonTask, ensureLogonTask } from './accounts/logontask.mjs';
import { createProgressUi } from './accounts/progress.mjs';
import { launchDetached, launchViaHelper } from './accounts/launcher.mjs';
import { connectorCheck, backgroundConnectorCheck, connectorHookStep, takeConnectorReport, HOOK_THROTTLE_MS } from './accounts/connectors.mjs';
import { planGoLive, beginGoLive, runGoLive, goLiveInProgress, resumeIfDead, replaceWaitingRunner, PLUGIN_VERSION, copyWords, takeGoLiveReport, runnerAlive, goLiveLogFile, goLiveResultFile } from './accounts/golive.mjs';
import { quitSupport } from './accounts/appquit.mjs';
import { staleSessions, viewStale, formatStale, restorePlan, formatRestorePlan, takeStaleReport, readSets, connectorIndex } from './accounts/connsets.mjs';
import { usedToolIds, usedNames } from './accounts/connuse.mjs';

import { applyLocalEntries, undoLocalEntries, takeLocalEntryNotice, localEntriesStatus, rememberClaude, readRecord as readLocalRecord } from './accounts/localentries.mjs';
import { localEntryProblem } from './config.mjs';
import { identityStep, identityReport, formatCliIdentity } from './accounts/cliidentity-step.mjs';
import { captureProfile } from './accounts/cliidentity.mjs';
import { newestSwitchMs, reconnectAskedCount, reconnectSkippedCount, markAfterSwitchDone, afterSwitchDoneAt } from './accounts/restore-due.mjs';
import { buildReport, formatReport, postSwitchFile, digestLines, nextSteps, applyAfterSwitch, sessionEvidence, reportHasError, OPEN_KINDS } from './accounts/afterswitch.mjs';
import { approveRestore, removeRestoreAnswers, listRestoreAnswers, parseProvider, pluginCli } from './accounts/connrestore.mjs';
import { pluginsCommand } from './accounts/pluginmirror.mjs';
import { busFailures, formatBusFailures } from './accounts/busfail.mjs';
import { askDue, askPairHash, askDayStamp, restartPending, collectItems } from './home/items.mjs';
import { routeFor, homeRunning } from './home/route.mjs';
import { readAck } from './home/state.mjs';
import { homeCommand } from './home/cmd.mjs';
import { commentsCommand } from './home/comments-cmd.mjs';
import { readHookInput } from './home/hook.mjs';
import { webRoute, webForAccount, webLine, pickItem, addWeb, cliAccount } from './accounts/webadd.mjs';
import { readProfiles, addProfile, removeProfile, checkProfiles, recordWebAdd, claimProfileRun } from './accounts/cliprofiles.mjs';
import { connectorsReport, formatConnectors, addWaiver, removeWaiver, readWaivers, resolveWaiverAccount, waiverKeyOf, ownOrgOf } from './accounts/connsets.mjs';
import { setFixerHold, holdReadyLine, holdClearLine, clearHoldAfterDone } from './accounts/fixerhold.mjs';
import { runReady, formatReady, waiterOlderThanSelf, ReadyError } from './accounts/ready.mjs';
import { collectStatus, summarizePass, formatPass, formatStatus, RESTART_LEAD, RESTART_LEAD_WAITER, WAIT_NOTE } from './accounts/report.mjs';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync, openSync, closeSync, writeSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const CFG = loadConfig();
configureNotify({ senderName: CFG.senderName });
const REMOTE = CFG.remote;
const STATE_DIR = join(homedir(), '.claude', 'session-sync');
const LOG = join(STATE_DIR, 'sync.log');
const LAST_PULL = join(STATE_DIR, 'last-pull.txt');
const LAST_PUSH = join(STATE_DIR, 'last-push.txt');
const SETUP_NAGGED = join(STATE_DIR, 'setup-reminded.txt');
const SENDER_REGISTERED = join(STATE_DIR, 'sender-registered.txt');
const LOCK_FILE = join(STATE_DIR, 'sync.lock');
const DEFER_FILE = join(STATE_DIR, 'deferred-push.json');
const DEBOUNCE_MS = Math.max(0, Number(CFG.debounceMinutes) || 0) * 60000;
const REMOTE_CLAIM = join(STATE_DIR, 'remote-check.claim');
const REMOTE_DONE = join(STATE_DIR, 'remote-check-done.txt');
const REMOTE_CHECK_MS = remoteCheckMinutes(CFG.remoteCheckMinutes) * 60000;

// How long a deferred worker waits before re-attempting a push that could not
// take the sync lock, or that failed. Env-overridable so tests can exercise
// the retry path in seconds instead of minutes; never set in production.
const DEFER_RETRY_MS = Math.max(50, Number(process.env.CLAUDE_SESSION_SYNC_DEFER_RETRY_MS) || 30000);
const DEFER_FOLLOWUPS = 3;   // extra passes after a push that deferred still-changing files
const DEFER_MAX_ATTEMPTS = Math.max(1, Number(process.env.CLAUDE_SESSION_SYNC_DEFER_MAX_ATTEMPTS) || 40);

// A hook invocation carries this; a manual run (the sync/status skills, or a
// user typing the command themselves) never does. It gates two things that
// must NEVER apply to an explicit "push now, I'm switching machines" request:
// the debounce window, and running detached in the background (see
// spawnDetachedSelf below) instead of returning a real result synchronously.
const fromHook = process.argv.includes('--from-hook');

// Set ONLY by spawnDetachedSelf() when cli.mjs re-invokes itself as the
// background worker that owns a deferred push. Never by a hook, never by a
// human. See deferredPushWorker().
const isDeferredWorker = process.argv.includes('--deferred');

// Set ONLY by the hook's own spawn: the detached background half of `auto-pull --from-hook`,
// the one place the shared remote check (lib/remote-check.mjs) actually reads the remote.
const sharedCheck = process.argv.includes('--shared-check');

function ensureState() { try { mkdirSync(STATE_DIR, { recursive: true }); } catch {} }
function log(line) {
  ensureState();
  const s = `${new Date().toISOString()}  ${line}\n`;
  try { appendFileSync(LOG, s); } catch {}
  if (process.env.CLAUDE_SESSION_SYNC_VERBOSE) process.stderr.write(s);
}

/**
 * Has less than `debounceMs` elapsed since the timestamp in `markerFile`?
 * The sync LOCK only stops two syncs running AT ONCE — a hook firing a few
 * seconds after the last one finished gets a fresh lock instantly and syncs
 * again. This is the actual throttle for "N conversations in an hour = N
 * syncs," and it only ever applies to hook-triggered runs (see `fromHook`).
 *
 * NOTE: only the hook-started `auto-pull` pull still uses this as a plain skip, and deliberately —
 * a skipped pull costs freshness, never data (the remote keeps everything, and
 * the next SessionStart pulls it). A skipped PUSH costs the conversation, so
 * push goes through the coalescing deferral in defer.mjs instead.
 */
function tooSoonSince(markerFile, debounceMs) {
  if (debounceMs <= 0) return false;
  const last = readStamp(markerFile);
  if (last === null) return false;
  return Date.now() - last < debounceMs;
}

/** An ISO timestamp file as epoch ms, or null when absent/unparseable. */
function readStamp(file) {
  try {
    const t = new Date(readFileSync(file, 'utf8').trim()).getTime();
    return Number.isNaN(t) ? null : t;
  } catch { return null; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * THE DEFERRED PUSH WORKER — a detached background process that owns one
 * outstanding "a push is owed" record and does not exit until it has either
 * pushed successfully or exhausted its attempts (leaving the record behind for
 * the next session to pick up). It is the reason a debounced or lock-blocked
 * push is DEFERRED rather than DROPPED. See defer.mjs for the record's rules.
 */
async function deferredPushWorker() {
  const start = readDeferred(DEFER_FILE);
  const runAt = Number.isFinite(start?.runAt) ? start.runAt : Date.now();
  const waitMs = runAt - Date.now();
  if (waitMs > 0) log(`deferred push: waiting ${Math.round(waitMs / 1000)}s for the debounce window to lapse`);
  await sleep(waitMs);

  let followUps = 0;
  for (let attempt = 1; attempt <= DEFER_MAX_ATTEMPTS; attempt++) {
    if (!readDeferred(DEFER_FILE)) {
      log('deferred push: nothing owed any more (another push already covered it)');
      return;
    }

    // Captured BEFORE push() scans the tree, so a request arriving mid-push is
    // correctly judged NOT covered by this run. See settleDeferred().
    const claimedAt = Date.now();
    const lock = acquireLock(LOCK_FILE);
    if (!lock.acquired) {
      // The old behaviour here was to exit — which silently discarded the
      // request. Keep it, re-stamp so later requests coalesce onto us, retry.
      log(`deferred push: ${lock.reason} — retrying in ${Math.round(DEFER_RETRY_MS / 1000)}s (request kept)`);
      refreshDeferred(DEFER_FILE, { runAt: Date.now() + DEFER_RETRY_MS, pid: process.pid });
      await sleep(DEFER_RETRY_MS);
      continue;
    }

    log(`deferred push -> ${REMOTE} (attempt ${attempt})`);
    let r;
    try {
      await accountsSync('push');
      r = await push(REMOTE, { quiet, onLog: log, notifyMode: CFG.notifyMode, backupAlertAfterHours: CFG.backupAlertHours });
    } finally {
      lock.release();
    }

    if (r.ok) {
      ensureState();
      writeFileSync(LAST_PUSH, new Date().toISOString());
      await accountsDailyRemoteCheck();
      if (r.deferred?.length && followUps < DEFER_FOLLOWUPS) {
        // Files were still changing: keep the request and run once more shortly (bounded), so their tails do not wait for the next session.
        followUps++;
        log(`deferred push ok (${r.mins} min), ${r.deferred.length} file(s) still changing — one more pass in ${Math.round(DEFER_RETRY_MS / 1000)}s (${followUps}/${DEFER_FOLLOWUPS})`);
        refreshDeferred(DEFER_FILE, { runAt: Date.now() + DEFER_RETRY_MS, pid: process.pid });
        await sleep(DEFER_RETRY_MS);
        continue;
      }
      const settled = settleDeferred(DEFER_FILE, claimedAt);
      log(`deferred push ok (${r.mins} min)${r.deferred?.length ? `, ${r.deferred.length} file(s) still changing were left for the next pass (see deferred-files.json)` : ''}${settled ? '' : ' — a newer request arrived mid-push, running again for it'}`);
      if (settled) return;
      continue;
    }

    log(`deferred push FAILED (${r.mins} min) — retrying in ${Math.round(DEFER_RETRY_MS / 1000)}s (request kept)`);
    refreshDeferred(DEFER_FILE, { runAt: Date.now() + DEFER_RETRY_MS, pid: process.pid });
    await sleep(DEFER_RETRY_MS);
  }

  // Deliberately leaves the record on disk: still owed, just not by us. The
  // next hook-triggered push sees a dead worker pid and schedules a fresh one.
  log(`deferred push: gave up after ${DEFER_MAX_ATTEMPTS} attempts — the request is still recorded and will be retried by the next session`);
}

/**
 * Re-invoke this same CLI as a fully background process and return
 * immediately, so a long push/pull cannot be killed by the hook's own
 * timeout (SessionEnd's 600s) or by the hook's process tree tearing down
 * when the conversation that spawned it exits — a real push was measured
 * at 262 minutes. `detached: true` + `.unref()` is Node's own documented
 * mechanism for exactly this; `windowsHide` keeps it from flashing a console
 * the way a detached powershell.exe does (see notify.mjs's `detach()` — that
 * finding was specifically about powershell.exe, not a plain node.exe child,
 * which does not allocate its own console the same way).
 *
 * CAVEAT, stated rather than hidden: if Claude Code's hook runner wraps the
 * hook process in a Windows Job Object with kill-on-close and no breakaway
 * allowed, the OS can still tear this child down with the job — that would
 * be a Claude Code platform behaviour outside this plugin's control, and it
 * is not something that can be verified from inside the plugin's own source.
 * `detached` is the correct, standard fix on session-sync's side regardless.
 */
function spawnDetachedSelf(args) {
  const child = spawn(process.execPath, [process.argv[1], ...args], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();
  return child.pid;
}

/**
 * "Claude Session Sync" toasts instead of "Windows PowerShell": a real-registry write via winalert.mjs,
 * no admin, idempotent (checked-and-skipped after the first successful run).
 * Best-effort: a failure here must never block or fail a sync.
 */
function ensureWindowsSenderRegistered() {
  if (platform() !== 'win32') return;
  try {
    const r = ensureSender({
      stateDir: STATE_DIR, markerFile: SENDER_REGISTERED, name: CFG.senderName,
      iconSetting: CFG.senderIcon, defaultIcon: join(dirname(process.argv[1]), '..', 'assets', 'icon.ico'),
    });
    // The marker records what was registered (id, name, icon) and whether it read back from the REAL registry (notify.mjs).
    if (r.action === 'registered') log(`alerts: registered "${CFG.senderName}" in the real registry${r.reason ? ' ' + r.reason : ''}`);
    else if (r.action === 'failed') log(`alerts: registering the sender failed (${r.reason}); alerts go out as PowerShell with the name in front`);
  } catch { /* alerts still work, just under PowerShell's name - never worth failing a sync over */ }
}

const cmd = process.argv[2] || 'status';
const strict = process.argv.includes('--strict');
const quiet = process.argv.includes('--quiet') || CFG.notifications === false;

/**
 * An unconfigured plugin is INERT, and silence is how it stays that way: the
 * hook runs, finds no rclone, logs, exits 0, and the user never learns their
 * conversations aren't syncing. Tell them — once. Nagging every session for a
 * setup step they may have deliberately deferred is its own failure.
 */
function remindSetupOnce(reason, missing) {
  log(`not configured: ${reason}`);
  if (quiet || existsSync(SETUP_NAGGED)) return;
  try {
    ensureState();
    writeFileSync(SETUP_NAGGED, new Date().toISOString());
    // A toast is ~2 lines. Put the ACTUAL commands somewhere they persist and
    // can be copy-pasted, and point the toast at it. "Run the setup skill" is
    // not instructions if the user is not in a Claude session when they see it.
    const instructionsPath = join(STATE_DIR, 'SETUP-REQUIRED.md');
    writeFileSync(instructionsPath, setupInstructions(reason, missing));
    notify(
      'Claude conversations are NOT syncing',
      `${reason} Steps to fix: ${instructionsPath} — or run /session-sync:setup in Claude.`,
      { persist: true, urgent: true, tag: 'session-sync-setup' },
    );
    log(`wrote setup instructions to ${instructionsPath}`);
  } catch {}
}

function setupInstructions(reason, missing) {
  const p = platform();
  const install = p === 'win32' ? 'winget install Rclone.Rclone'
    : p === 'darwin' ? 'brew install rclone'
    : 'sudo apt install rclone      # or: curl https://rclone.org/install.sh | sudo bash';
  const home = p === 'win32' ? '%USERPROFILE%' : '~';

  return `# session-sync needs setup

**${reason}**
Until this is fixed your Claude conversations are **not** being backed up or synced.

The fastest route is to ask Claude: \`/session-sync:setup\` — it will walk these
same steps and check the result. Otherwise, by hand:

${missing === 'rclone' ? `## 1. Install rclone

    ${install}

Then open a NEW terminal so it is on your PATH.

## 2. Configure a remote` : `## Configure a remote`}

    rclone config

- \`n\` for a new remote
- **Name it exactly \`gdrive\`** (or set CLAUDE_SESSION_SYNC_REMOTE to point elsewhere)
- Choose your storage type — Google Drive, S3, R2, Dropbox, WebDAV and 40+ others work
- Leave client_id / client_secret blank unless you have your own
- A browser opens: sign in and approve

Verify it worked:

    rclone lsd gdrive:

## 3. First sync

    node "${join(process.env.CLAUDE_PLUGIN_ROOT || '<plugin dir>', 'lib', 'cli.mjs')}" push

Check three folders arrived — \`dot-claude/\`, \`claude-code-sessions/\`,
\`local-agent-mode-sessions/\`. Without the last two, conversations restore for
\`claude --resume\` but will **not** appear in the Claude Desktop sidebar.

## Notes

- Nothing syncs until the above is done; the plugin stays inert and will not
  interfere with Claude in the meantime.
- Credentials are never synced — you sign in normally on each machine.
- Using Google Drive? rclone's built-in client_id is shared and rate-limited.
  If you see \`rateLimitExceeded\`, make your own (10 min, one time):
  https://rclone.org/drive/#making-your-own-client-id

Log: ${join(STATE_DIR, 'sync.log')}
State: ${home}${p === 'win32' ? '\\.claude\\session-sync' : '/.claude/session-sync'}
`;
}

// ---- several claude.ai accounts: hook step, passes and commands ------------
// The engine lives in lib/accounts/*; this is only the wiring (plan sections 5.12, 6).
// Account commands never depend on rclone or `enabled`. Hook-path functions never
// throw and never write to stdout except the one SessionStart context object.

const jsonOut = process.argv.includes('--json');
const HOOK_DEBOUNCE_MS = 30 * 1000;

/** Synchronous stdout write (a process.exit right after must not drop it). */
function writeStdout(text) {
  try { writeSync(1, text); } catch { try { process.stdout.write(text); } catch { /* no stdout */ } }
}

// The waiter must outlive the app quit AND an archive or account switch of the launching session: the one launcher (accounts/launcher.mjs).
// The hook step calls this, and the hook must stay fast and free of PowerShell: launchViaHelper only spawns a tiny
// detached node (`accounts launch-detached`) that makes the real launch (CIM on Windows) and exits.
const spawnWaiter = (reason) => {
  const r = launchViaHelper(['accounts', 'wait', '--reason', reason], { ctx: makeCtx() });
  if (!r.ok) throw new Error(r.error ?? 'could not start the waiter');
  return r.pid;
};
let waiterArmedHere = false;   // this process already armed (or joined) the waiter: a second arm right behind it would race the first one's start
const armWaiter = (ctx, reason) => { waiterArmedHere = true; return ensureWaiter(ctx, reason, spawnWaiter); };

/** The Remote Control restore settings (config rcRestore.*), read afresh. Windows only: elsewhere the whole feature is off. */
/** 0.13.0: the information-only reconnect/trim line of `accounts status` and `accounts ready` (never throws, never decides anything): { progress, line } */
function rcProgressNow(ctx) {
  try {
    const progress = rcProgress(ctx, { trimEnabled: platform() === 'win32' && loadConfig().rcTrim?.enabled === true });
    return { progress, line: rcProgressLine(progress, ctx.now()) };
  } catch { return { progress: null, line: null }; }
}
const rcRestoreNow = () => (platform() === 'win32' ? rcSettings(loadConfig()) : { enabled: false, days: 3, wake: false, quietReconnect: false, wakeMax: 4, liveRelink: 'off' });

/** The watcher also prepares Remote Control at the quit, with one account or several: a session start with the app running makes sure it is there. */
function rcHookArm() {
  if (waiterArmedHere || !rcRestoreNow().enabled) return;
  const ctx = makeCtx();
  if (ctx.store && lockfilePresent(ctx)) armWaiter(ctx, 'watch');
}

/**
 * The setup of the "session-sync RC restore" logon task, next to the waiter's setup (a session start): installed while rcRestore is enabled and
 * rcRestore.logonTask is on, removed when either is off. Windows only. A stamp keeps the usual run free of any process start.
 * A sandboxed test run (the app-state seam) skips it unless the scheduler seam (SESSION_SYNC_TEST_SCHTASKS) stands in for schtasks.
 */
function rcLogonTaskSetup() {
  if (platform() !== 'win32') return;
  if (process.env.SESSION_SYNC_TEST_APP_STATE && !process.env.SESSION_SYNC_TEST_SCHTASKS) return;
  if (!makeCtx().store) return;
  const r = ensureLogonTask({ settings: rcRestoreNow() });
  if (r.action === 'installed' || r.action === 'removed') log(`rc-restore: logon task ${r.action} ("session-sync RC restore")`);
  else if (r.ok === false) log(`rc-restore: logon task setup failed: ${r.error}`);
}

/**
 * For the interactive commands (go-live, answer yes), never the hook: end a waiter left by an older copy of the plugin, so the
 * next one (armWaiter, or the runner) comes from this copy. Never throws.
 */
function replaceStaleWaiter(ctx) {
  try {
    const r = replaceOldWaiter(ctx);
    if (r.replaced) log(`accounts: waiter (pid ${r.pid}, version ${r.version ?? 'older'}${r.version === PLUGIN_VERSION ? `, code ${r.hash}` : ''}) ${r.stale ? 'was stale and was dropped' : 'ended'} for the version ${PLUGIN_VERSION}`);
    else if (r.reason === 'unverified' || r.reason === 'busy') log(`accounts: an older waiter (pid ${r.pid}) was left alone (${r.reason})`);
    return r;
  } catch (e) { log(`accounts: replacing the old waiter failed: ${e?.message ?? e}`); return { replaced: false, reason: 'error' }; }
}

/** A "done" toast, honouring `notifications` and `notifyMode: failures`. */
function accountsToast(title, body, { needsUser = false } = {}) {
  // needsUser: the user must act (restart Claude). 'needs-you' lets only those through; 'failures' keeps its old rule.
  if (CFG.notifications === false || CFG.notifyMode === 'failures' || (CFG.notifyMode === 'needs-you' && !needsUser)) return;
  notify(title, body, { tag: 'accounts' });
}

/** The connector alert toast: honours `notifications` (not `notifyMode`: a failure alert is never a "done" toast). */
function connectorToast(title, body) {
  if (CFG.notifications === false) return;
  notify(title, body, { persist: true, urgent: true, tag: 'connectors' });
}

function stampRecent(file, ms, now = Date.now()) {
  const t = Number(readFileSyncSafe(file));
  return Number.isFinite(t) && t > 0 && now - t < ms;
}
function readFileSyncSafe(file) { try { return readFileSync(file, 'utf8').trim(); } catch { return ''; } }
function writeStamp(file, now = Date.now()) { try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, String(now)); } catch { /* best effort */ } }

/** One `accounts` run's output: `--json` prints the facts object, otherwise the text lines. */
function emit(facts, lines) {
  if (jsonOut) console.log(JSON.stringify(facts, null, 2));
  else console.log(lines.join('\n'));
}

/**
 * Check the remote once for a record under more than one folder (reported, never
 * deleted) and save the listing to remote-list.json (it also feeds `homeOf`).
 */
async function accountsRemoteCheck(ctx) {
  const p = preflight(REMOTE);
  if (!p.rclone || !p.remoteConfigured) return { checked: false, notConfigured: true, reason: 'rclone or the remote is not configured' };
  const r = await remoteRecordList(REMOTE);
  if (!r.ok) return { checked: false, reason: 'the remote could not be listed' };
  const at = new Date().toISOString();
  writeJsonAtomic(accPath(ctx, 'remote-list.json'), { at, ids: r.ids });
  const state = loadState(ctx);
  state.lastRemoteCheck = at;
  saveState(ctx, state);
  return { checked: true, at, ids: r.count, duplicates: Object.keys(r.duplicates).length, ...(r.neverPushed ? { neverPushed: true } : {}) };
}

/**
 * Rectify and merge for a linked group, by app state: a full pass when the app is
 * stopped, else a live pass. Arms the waiter when work is owed. Never throws.
 * `sync()` below is what push and pull call.
 */
async function accountsPass(ctx, reason) {
  const state = loadState(ctx);
  if (!state.linked) return { ok: false, kind: 'pass', skipped: 'not-linked' };
  // S5: a watcher still running the code of an older copy (another version, or the same version with other code) is ended and
  // replaced below by armWaiter. Never from the SessionStart hook (the hook only arms): this runs in the detached rectify and in
  // push and pull, and the OS is asked only when the claim already differs from this copy.
  replaceStaleWaiter(ctx);
  const app = appState({ ctx, probeProcesses: true });
  const remoteList = readJson(accPath(ctx, 'remote-list.json'), null);
  const res = app.fullAllowed
    ? await fullPass(ctx, { app, remoteList, reasons: [reason], log })
    : await livePass(ctx, { app, remoteList });
  if (res.armWaiter || res.aborted || loadState(ctx).fullPassOwed) armWaiter(ctx, 'deferred');
  // the singleton watcher follows account switches while the app runs (go-live's last pass, every push and pull)
  else if (app.running) armWaiter(ctx, 'watch');
  return res;
}

async function accountsSync(reason) {
  try {
    const ctx = makeCtx();
    if (!ctx.store) return;
    if (!loadState(ctx).linked) return;
    const res = await accountsPass(ctx, reason);
    const s = summarizePass(res);
    log(`accounts ${reason}: ${s.ok ? 'ok' : (s.skipped ?? s.reason ?? 'not run')} (linked ${s.linked}, re-linked ${s.relinked}, deleted ${s.deleted}, owed ${s.owed})`);
  } catch (e) { log(`accounts ${reason} failed: ${e?.message || e}`); }
}

/** After a push: the remote duplicate check, at most daily. */
async function accountsDailyRemoteCheck() {
  try {
    const ctx = makeCtx();
    if (!ctx.store) return;
    const state = loadState(ctx);
    if (!state.linked) return;
    if (state.lastRemoteCheck && Date.now() - Date.parse(state.lastRemoteCheck) < 24 * 3600 * 1000) return;
    const r = await accountsRemoteCheck(ctx);
    log(`accounts remote check: ${r.checked ? `${r.ids} record(s), ${r.duplicates} duplicate(s)` : r.reason}`);
  } catch (e) { log(`accounts remote check failed: ${e?.message || e}`); }
}

// The restart line comes AFTER the question: a restart without a yes does nothing, so it is not the first thing the user reads.
const askText = (n, ids) => 'session-sync: '
  + `The Claude desktop app on this machine has been signed into ${n} claude.ai accounts (${ids.join(', ')}). `
  + 'session-sync can show every Code-tab conversation, local scheduled task and app setting in all of them. '
  + 'If you are talking with the user, ask them once whether to share these across the accounts, and point them to /session-sync:accounts for details. '
  + `Record the answer with: node "${resolve(process.argv[1])}" accounts answer yes   (or: no). `
  + `Only after a yes, tell them: ${RESTART_LEAD_WAITER} `
  + 'If this session runs unattended (no user to ask), do nothing.';

/** `ask-claim-<pairhash>-<YYYYMMDD>`: created with `wx`, so two sessions starting together ask once. */
function claimAsk(ctx, pend) {
  const file = accPath(ctx, `ask-claim-${askPairHash(pend)}-${askDayStamp(ctx.now())}`);
  try { mkdirSync(dirname(file), { recursive: true }); closeSync(openSync(file, 'wx')); return true; } catch { return false; }
}

/**
 * The one-time "Restart Claude to sync your accounts" for an account that joins a group that is already linked while the app runs
 * (its folder is loaded, so it gets its conversations only at the next load; the full pass at the quit links it). One notice per
 * account: the marker is created with `wx`. Returns the account ids that have not been told yet.
 */
function claimRestartNotice(ctx, state, group) {
  const out = [];
  // a new org of an account that is already linked needs no notice (restartPending, shared with the home peek)
  for (const a of restartPending(ctx, state, group)) {
    const file = accPath(ctx, `restart-notice-${a.slice(0, 8)}`);
    try { mkdirSync(dirname(file), { recursive: true }); closeSync(openSync(file, 'wx')); out.push(a); } catch { /* told already */ }
  }
  return out;
}

/**
 * The SessionStart step (plan 6). Runs first on `auto-pull --from-hook`, before the
 * `enabled` and rclone checks, and must stay fast: no PowerShell, no store walk
 * beyond one directory listing. It writes at most ONE JSON object to stdout.
 */
/** The session id of a hook payload on stdin (0.6.0: the SessionStart step needs it to know whether this is the session-sync chat); '' when unknown. Never throws. */
async function hookSessionId() { const j = await readHookInput(); return typeof j.session_id === 'string' ? j.session_id : ''; }

/** 0.6.0: the opening lines of the session-sync chat: what is open, and how to start the waiter that wakes it. null when there is nothing to say. */
function homeBanner(ctx, route, sid) {
  let its = [];
  try {
    const active = (() => { try { const a = signedInNow(ctx); return typeof a === 'string' ? a.toLowerCase() : null; } catch { return null; } })();
    const acked = new Set(readAck(ctx).keys);
    its = collectItems(ctx, { cfg: CFG, active }).filter((i) => !acked.has(i.key));
  } catch { /* items unknown: say what is certain */ }
  const running = homeRunning(ctx, route.home);
  if (!its.length && running) return null;
  const kinds = [...new Set(its.map((i) => i.kind))].join(', ');
  return [
    `You are this machine's session-sync chat.${its.length ? ` Open items: ${its.length} (${kinds}). Run the session-sync \`home\` skill to handle them.` : ' Nothing is open now.'}`,
    running ? 'The waiter is running.' : `The waiter is not running. Start it now with Bash run_in_background: \`node "${pluginCli()}" home wait --session ${sid}\`. When it exits, run the session-sync \`home\` skill.`,
  ].join(' ');
}

async function accountsHookStep() {
  const parts = [];
  try {
    // 0.6.0: which role does this session play (home.routing false: legacy, today's text everywhere). A session whose id is unknown counts as `other`.
    const sid = await hookSessionId();
    let route = { mode: 'legacy', home: null };
    try { route = routeFor(makeCtx(), sid, { cfg: CFG }); } catch { /* unknown: the old behaviour */ }
    const say = route.mode !== 'other';   // `other` keeps every side effect but takes no claim and says nothing
    if (route.mode === 'home') { try { const ctx = makeCtx(); const b = homeBanner(ctx, route, sid); if (b) parts.push(b); } catch { /* never block a session */ } }
    // a go-live result no session has been told about yet (once), or a mid-run notice
    try { const ctx = makeCtx(); if (say && ctx.store) { const t = takeGoLiveReport(ctx); if (t) parts.push(t); } } catch { /* never block a session */ }
    // 0.5.14: after an account switch, scheduled tasks whose connector is not connected on the new account (once per switch and task)
    try { const ctx = makeCtx(); if (ctx.store) { connectorHookStep(ctx, { log, throttleMs: HOOK_THROTTLE_MS }); const t = say ? takeConnectorReport(ctx) : null; if (t) parts.push(t); } } catch { /* never block a session */ }
    // 0.5.21: after a switch, once the account's connector set has settled: what it lacks and which sessions still hold the old account's connector ids (once per switch).
    // 0.6.0: only in legacy mode; the line is gone otherwise (it is inferred from stored ids and often wrong; `accounts connector-stale` stays as a pull command)
    try { if (route.mode === 'legacy' && CFG.connectorParity?.enabled !== false) { const ctx = makeCtx(); if (ctx.store) { const t = takeStaleReport(ctx, { days: CFG.connectorParity?.staleDays }); if (t) parts.push(t); } } } catch { /* never block a session */ }
    // 0.5.22 leg B: once per machine and entry, what a plugin-added local connector needs (sign-in, permissions); a claim file, no spawn
    try { if (say && CFG.connectorParity?.localEntries?.length) { const ctx = makeCtx(); if (ctx.store) { const t = takeLocalEntryNotice(ctx); if (t) parts.push(t); } } } catch { /* never block a session */ }
    // 0.9.4: keep the CLI's cached identity in step with the app's account: capture, then align. Silent, bounded (a short lock wait, two tries), never blocks.
    try { const ctx = makeCtx(); if (ctx.store) identityStep(ctx, { align: true, alignEnabled: CFG.cliIdentity?.align !== false, log, alignOpts: { tries: 2, lockWaitMs: 300, raceWaitMs: 50 } }); } catch { /* never block a session */ }
    await accountsHookStepInner(parts, say);
    try { rcHookArm(); } catch { /* never block a session */ }   // after the account step: that one may have armed the waiter with a reason of its own
    try { rcLogonTaskSetup(); } catch { /* never block a session */ }
  } finally {
    if (parts.length) writeStdout(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: parts.join('\n\n') } })}\n`);
  }
}

/**
 * The link question, taken: the day's claim, the ask counters and the text (null when it is not due or another session took it). Shared by the home's
 * SessionStart (accountsHookStepInner) and `home check` (homeTakeLinkAsk), so a running home asks it too.
 */
function takeLinkAskText(ctx, state, accts, pend) {
  const now = ctx.now();
  if (!askDue(state, pend, now) || !claimAsk(ctx, pend)) return null;
  state.pairs ||= {};
  for (const k of pend) { const p = (state.pairs[k] ||= {}); p.askedAt = new Date(now).toISOString(); p.askCount = (p.askCount ?? 0) + 1; }
  saveState(ctx, state);
  log(`accounts: asked about ${pend.length} pending pair(s)`);
  return askText(accts.length, accts.map((a) => a.slice(0, 8)));
}

/** The restart notice, taken: one claim per new account, the Restart Claude toast, the text (null when nothing is pending). Shared like takeLinkAskText. */
function takeRestartText(ctx, state, group) {
  const told = claimRestartNotice(ctx, state, group);
  if (!told.length) return null;
  accountsToast('Restart Claude to sync your accounts', 'A newly signed-in account gets its conversations after one restart of Claude.', { needsUser: true });
  log(`accounts: restart notice for ${told.length} new account(s)`);
  return `session-sync: ${told.length === 1 ? 'A Claude account' : 'Some Claude accounts'} (${told.map((a) => a.slice(0, 8)).join(', ')}) joined the linked accounts. ${RESTART_LEAD_WAITER}`;
}

/** `home check` take path for the link question (only when the session-sync chat runs it): null unless a question is due and unclaimed. */
function homeTakeLinkAsk(ctx) {
  if (CFG.accountLink === 'off' || CFG.accountLink === 'auto' || !ctx.store) return null;
  const accts = accountsOf(listFolders(ctx.store));
  if (accts.length < 2) return null;
  const state = loadState(ctx);
  const pend = pendingPairs(state, accts);
  return pend.length ? takeLinkAskText(ctx, state, accts, pend) : null;
}

/** `home check` take path for the restart notice. */
function homeTakeRestart(ctx) {
  if (CFG.accountLink === 'off' || !ctx.store) return null;
  const folders = listFolders(ctx.store);
  if (accountsOf(folders).length < 2) return null;
  const state = loadState(ctx);
  if (!state.linked || !lockfilePresent(ctx)) return null;
  const group = groupOf(state, folders);
  return group.length < 2 ? null : takeRestartText(ctx, state, group);
}

async function accountsHookStepInner(parts, say = true) {
  if (CFG.accountLink === 'off') return;
  const ctx = makeCtx();
  if (!ctx.store) return;
  const folders = listFolders(ctx.store);
  const accts = accountsOf(folders);
  if (accts.length < 2) return;
  const state = loadState(ctx);
  // an unfinished go-live whose runner died (reboot, kill) is picked up again here
  try { resumeIfDead(ctx, (a) => launchViaHelper(a, { ctx })); } catch { /* never block a session */ }
  const pend = pendingPairs(state, accts);
  if (pend.length) {
    if (CFG.accountLink === 'auto') {
      answerPairs(state, pend, 'yes', 'auto', ctx.now());
      saveState(ctx, state);
      log(`accounts: accountLink=auto, ${pend.length} pair(s) answered yes`);
    } else if (say) {   // 0.6.0: the link question is the session-sync chat's to ask; another session leaves it (no claim, no count)
      const t = takeLinkAskText(ctx, state, accts, pend);
      if (t) { parts.push(t); return; }
    }
  }
  const group = groupOf(state, folders);
  if (group.length < 2) return;
  const stamp = accPath(ctx, state.linked ? 'hook-rectify.stamp' : 'hook-link.stamp');
  // 0.5.17: a waiter older than this copy (an install does not end it) is taken over in the background, through the launcher. The common case
  // (no waiter, or a current one) costs one small file read. The rectify it starts replaces the waiter; its stamp keeps the rectify below from running twice.
  if (state.linked) {
    try {
      const takeStamp = accPath(ctx, 'hook-takeover.stamp');
      if (waiterOlderThanSelf(ctx) && !stampRecent(takeStamp, HOOK_DEBOUNCE_MS)) {
        writeStamp(takeStamp);
        const r = launchViaHelper(['accounts', 'rectify', '--from-hook'], { ctx });
        if (r.ok) writeStamp(stamp);
        log(`accounts: waiter older than ${PLUGIN_VERSION}, takeover ${r.ok ? 'started in the background' : `not started (${r.error ?? r.method})`}`);
      }
    } catch { /* never block a session */ }
  }
  if (state.linked && lockfilePresent(ctx)) {
    armWaiter(ctx, 'watch');
    if (say) {   // 0.6.0: not claimed by another session: the notice stays for the session-sync chat (and its toast with it)
      const t = takeRestartText(ctx, state, group);
      if (t) parts.push(t);
    }
  }
  if (!state.linked) {
    if (lockfilePresent(ctx)) { armWaiter(ctx, 'link'); log('accounts: app running, waiter armed for the link'); }
    else if (!stampRecent(stamp, HOOK_DEBOUNCE_MS)) { writeStamp(stamp); spawnDetachedSelf(['accounts', 'link', '--from-hook']); log('accounts: link started in the background'); }
    return;
  }
  if (!stampRecent(stamp, HOOK_DEBOUNCE_MS)) { writeStamp(stamp); spawnDetachedSelf(['accounts', 'rectify', '--from-hook']); }
  if (state.fullPassOwed) armWaiter(ctx, 'owed');
}

/** The go-live runner's side effects that live in this file (config, passes, the remote check). */
const goLiveDeps = () => ({
  getPush: () => loadConfig().enabled !== false,
  setPush: (on) => { saveConfig({ enabled: !!on }); log(`config: enabled -> ${!!on} (go-live)`); },
  rectify: async (ctx) => summarizePass(await accountsPass(ctx, 'go-live')),
  remoteCheck: accountsRemoteCheck,
  ui: createProgressUi({ enabled: loadConfig().progressIcon !== false, routineQuiet: loadConfig().notifyMode === 'needs-you' }),   // config progressIcon (default on): the tray icon, or notifications on macOS and Linux
});

/** y/n on a terminal; null when there is no terminal to ask on. */
async function confirmYes(question) {
  if (!process.stdin.isTTY) return null;
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^(y|yes)$/i.test((await rl.question(`${question} [y/N] `)).trim()); } finally { rl.close(); }
}

/** `accounts go-live [--yes] [--no-relaunch] [--quit-app] [--json]`: confirm, record consent, start the detached runner. */
async function goLiveCommand(ctx, args) {
  const has = (f) => args.includes(f);
  const yes = has('--yes');
  const opts = { noRelaunch: has('--no-relaunch'), quitApp: has('--quit-app') };
  const deps = goLiveDeps();
  const refuse = (reason, text, code = 3) => { emit({ ok: false, command: 'go-live', reason }, [text]); return code; };
  const launchRunner = () => launchDetached(['accounts', 'golive-run'], { ctx });
  const weak = (r) => (r.method === 'spawn-fallback' ? [`Warning: the runner could not be started outside Claude (${r.note ?? 'the Windows launch failed'}). It stops if this session is archived or the account is switched; if that happens, run: accounts go-live`] : []);
  const tail = ['The rest runs by itself, with no window. Follow it with: accounts status', `Log: ${goLiveLogFile(ctx)}`, `Result: ${goLiveResultFile(ctx)}`];

  replaceStaleWaiter(ctx);   // a waiter of an older copy cannot be trusted with the stop; this copy's runner (or waiter) takes over
  const prog = goLiveInProgress(ctx);
  if (prog) {
    const where = `phase ${prog.result.phase}, ${prog.result.status}`;
    if (runnerAlive(ctx)) {
      // a runner waiting for the app to stop (no lock, no change made) is swapped for one from this copy of the plugin
      const rep = replaceWaitingRunner(ctx);
      if (!rep.replaced) {
        emit({ ok: true, command: 'go-live', alreadyRunning: true, phase: prog.result.phase, reason: rep.reason }, [`A go-live is already running (${where}).`, ...(prog.result.phase === 'wait-stop' ? [WAIT_NOTE] : []), ...(rep.reason === 'unverified' ? ['The running process could not be checked, so it was left alone. Run this again in a moment.'] : []), ...tail]);
        return 0;
      }
      const r = launchRunner();
      if (!r.ok) return refuse('launch-failed', `The old runner was ended but the new one could not start: ${r.error}. Run: accounts go-live again (the go-live state is kept).`, 1);
      emit({ ok: true, command: 'go-live', replaced: true, stale: !!rep.stale, fromVersion: rep.version, toVersion: PLUGIN_VERSION, runner: { pid: r.pid, method: r.method } },
        [WAIT_NOTE, rep.stale ? 'The earlier runner was not running any more (its record was stale), so a new one was started. It is the same go-live; nothing was changed.' : `Replaced the waiting runner (${rep.version ?? 'older version'}) with one from version ${PLUGIN_VERSION}. It is the same go-live; nothing was changed.`, ...weak(r), ...tail]);
      return 0;
    }
    if (!yes) {
      const a = await confirmYes(`A go-live is in progress (${where}). Resume it?`);
      if (a === null) return refuse('needs-yes', 'Run again with --yes to resume.', 2);
      if (!a) return refuse('declined', 'Nothing was changed.', 0);
    }
    const r = launchRunner();
    if (!r.ok) return refuse('launch-failed', `Could not start the background runner: ${r.error}. Run: accounts go-live again.`, 1);
    emit({ ok: true, command: 'go-live', resumed: true, runner: { pid: r.pid, method: r.method } }, ['Resumed the go-live.', ...weak(r), ...tail]);
    return 0;
  }

  const plan = planGoLive(ctx, deps);
  if (!plan.ok) return refuse(plan.reason, plan.text);
  const app = appState({ ctx, probeProcesses: true });
  const lead = opts.noRelaunch ? RESTART_LEAD_WAITER : RESTART_LEAD;
  const waitNote = `${lead} There is no time limit and nothing needs to be run again. Closing the window only hides it.`;
  const lines = [
    ...(app.fullAllowed ? [] : [waitNote]),
    `Accounts: ${plan.accounts}; folders: ${plan.folders}; conversations: ${plan.conversations}.`,
    `After the link every folder holds all ${plan.expected} conversations (plus any that arrive before you quit Claude).`,
    plan.copies.length
      ? (plan.stale.length ? `${copyWords(plan.stale)} of session-sync cannot filter mirrored records (${plan.copies.length} copy(ies) found). Push will be paused until every copy can.` : `All ${plan.copies.length} copy(ies) of session-sync (desktop and terminal) can link.`)
      : 'No copy of session-sync was found to check.',
    `What happens: a backup is taken and checked, the accounts are linked and every folder is verified, Claude starts again${opts.noRelaunch ? ' (not with --no-relaunch: you start it)' : ''}, then a pass and the remote duplicate check run. A failed check rolls back by itself.`,
    app.fullAllowed ? 'Claude does not look like it is running, so the link starts at once.' : 'Claude is running: finish or stop running sessions first. The link starts as soon as it is fully stopped.',
  ];
  if (!jsonOut) console.log(lines.join('\n'));
  if (!yes) {
    const a = await confirmYes('Link the accounts now?');
    if (a === null) return refuse('needs-yes', 'Run again with --yes to confirm.', 2);
    if (!a) return refuse('declined', 'Nothing was changed.', 0);
  }
  beginGoLive(ctx, plan, opts, deps);
  const r = launchRunner();
  if (!r.ok) return refuse('launch-failed', `Your answer is recorded, but the background runner could not start: ${r.error}. Run: accounts go-live again.`, 1);
  let quitNote = app.fullAllowed ? null : waitNote;
  if (opts.quitApp && !app.fullAllowed) {
    const q = quitSupport();
    quitNote = q.supported
      ? 'The background runner asks Claude to quit in a few seconds. This session ends when it does. If Claude asks about running sessions, answer it in the app.'
      : `Claude cannot be quit from here (${q.reason}).`;
  }
  emit({ ok: true, command: 'go-live', started: true, expected: plan.expected, runner: { pid: r.pid, method: r.method }, paused: plan.stale.length > 0, quit: quitNote },
    [...(jsonOut ? [] : [`Recorded: sharing. The background runner is started${r.method === 'spawn-fallback' ? '.' : ' and survives the app quit.'}`]), ...weak(r), ...(quitNote && quitNote !== waitNote ? [quitNote] : []), ...tail]);
  return 0;
}

/**
 * `accounts rc-restore --live [--all] [--dry-run] [--json]`: one live relink pass by hand (rcrestore.mjs liveRelinkPass). Without --all the window
 * is rcRestore.days; with it every non-archived session. --dry-run changes nothing (and runs even when the feature is off); a real run
 * honours rcRestore.enabled and rcRestore.liveRelink like the hooks do.
 */
async function liveRelinkCommand(ctx, args) {
  const dry = args.includes('--dry-run');
  const settings = dry ? rcSettings(loadConfig()) : rcRestoreNow();
  const r = await liveRelinkPass(ctx, { settings, dryRun: dry, all: args.includes('--all'), log });
  const facts = {
    ok: r.ran || r.reason === 'disabled', command: 'rc-restore', mode: 'live', dryRun: dry, all: args.includes('--all'), ran: r.ran, reason: r.reason ?? null, acct: r.acct,
    candidates: r.candidates, cleared: r.cleared.length, skippedLive: r.skippedLive, quiet: r.quiet, running: r.running, unknown: r.unknown, deferred: r.deferred, raced: r.raced, failed: r.failed, undated: r.undated,
    sessions: (dry ? r.wouldClear : r.cleared).map((c) => ({ id: c.id, title: c.title, why: c.why })),
  };
  const lines = [];
  if (!r.ran) lines.push(r.reason === 'disabled' ? 'The live relink is off (rcRestore.enabled or rcRestore.liveRelink). Nothing was changed. A --dry-run still shows what it would do.' : `Nothing done: ${r.reason}.`);
  else {
    for (const c of dry ? r.wouldClear : r.cleared) lines.push(`${dry ? 'would clear' : 'cleared'} ${c.id.replace(/^local_/, '').slice(0, 8)} "${c.title}" (${c.why === 'foreign' ? 'link minted under another account' : c.why === 'stale' ? 'link minted before this sign-in' : 'noHistoryBackfill link'})`);
    lines.push(`${dry ? 'Dry run: ' : ''}${dry ? r.wouldClear.length : r.cleared.length} ${dry ? 'would be cleared' : 'cleared'} of ${r.candidates} stale; skipped live ${r.skippedLive}, quiet ${r.quiet}, mid-turn ${r.running}, unknown ${r.unknown}${r.undated ? `, undated (left alone) ${r.undated}` : ''}${r.deferred ? `, ${dry ? 'beyond the limit of one pass' : 'over the limit'} ${r.deferred}` : ''}${dry ? '' : `, raced ${r.raced}`}.`);
  }
  emit(facts, lines);
  return 0;
}

/**
 * `accounts rc-sweep [--before <iso>] [--dry-run] [--json]` (0.5.10): the live relink by hand for every session of the signed-in account whose
 * last link was minted before the cutoff (default: the start of the current sign-in), whatever account minted it, plus the noHistoryBackfill and
 * foreign links. Skips a session whose CLI runs (or when the process list cannot be read), backs each transcript up first (as rc-restore does),
 * prints one line per candidate and a summary. Works whatever rcRestore.enabled is.
 */
async function rcSweepCommand(ctx, args) {
  const dry = args.includes('--dry-run');
  const bi = args.indexOf('--before');
  let before;
  if (bi >= 0) {
    before = Date.parse(args[bi + 1] ?? '');
    if (!Number.isFinite(before)) { console.error('Usage: accounts rc-sweep [--before <iso date-time>] [--dry-run] [--json]  (--before needs a date-time such as 2026-11-20T18:09:00Z)'); return 2; }
  }
  const r = await rcSweep(ctx, { before, dryRun: dry, log });
  // 0.5.20: a sweep by hand that finished (nothing unknown, nothing failed) is the switch sweep of the current sign-in too: `ready` and `status` name this
  // command as the remedy for "needs attention", so it must clear that flag. The waiter's second pass still runs (the record keeps secondDoneAt empty).
  if (!dry && r.ran && r.failed === 0 && !r.unknown && r.acct && before === undefined) {
    try {
      const sw = recentSwitch(ctx, r.acct, ctx.now(), Infinity, {});
      if (sw !== null) {
        const prev = readSweepDone(ctx);
        const same = !!prev && prev.acct === String(r.acct).toLowerCase() && prev.at === sw;
        writeSweepDone(ctx, same ? { ...prev, firstDoneAt: prev.firstDoneAt ?? ctx.now() } : { acct: r.acct, at: sw, startedAt: ctx.now(), firstDoneAt: ctx.now(), secondDoneAt: null });
      }
    } catch { /* the report flag is a courtesy, never a failure of the sweep */ }
  }
  const sessions = r.sessions ?? [];
  const facts = {
    ok: r.ran, command: 'rc-sweep', dryRun: dry, ran: r.ran, reason: r.reason ?? null, acct: r.acct,
    cutoff: Number.isFinite(r.cutoff) ? new Date(r.cutoff).toISOString() : null, records: r.records ?? 0, candidates: r.candidates,
    cleared: r.cleared.length, wouldClear: r.wouldClear.length, skippedLive: r.skippedLive, quiet: r.quiet, running: r.running, unknown: r.unknown, raced: r.raced, failed: r.failed,
    undated: r.undated, undatedStale: r.undatedStale ?? 0,
    sessions: sessions.map((s) => ({ id: s.id, title: s.title, why: s.why, outcome: s.outcome })),
  };
  const lines = [];
  if (!r.ran) lines.push(`Nothing done: ${r.reason}.`);
  else {
    const why = (w) => (w === 'foreign' ? 'link minted under another account' : w === 'stale' ? 'link minted before this sign-in' : 'noHistoryBackfill link');
    for (const s of sessions) lines.push(`${s.outcome} ${s.id.replace(/^local_/, '').slice(0, 8)} "${s.title}" (${why(s.why)})`);
    lines.push(`${dry ? 'Dry run: ' : ''}cutoff ${facts.cutoff ?? 'none known (only noHistoryBackfill and foreign links count)'}; ${dry ? r.wouldClear.length + ' would be cleared' : r.cleared.length + ' cleared'} of ${r.candidates} stale; skipped live ${r.skippedLive}, quiet ${r.quiet}, mid-turn ${r.running}, unknown ${r.unknown}${r.unknown ? ' (the process list could not be read: nothing was written for those)' : ''}, raced ${r.raced}, failed ${r.failed}${r.undatedStale ? `; ${r.undatedStale} undated link(s) judged by the transcript's modified time` : ''}.`);
    if (!dry && r.cleared.length) lines.push('Backups are under the accounts folder, rc-restore/backup/<stamp>/. Each cleared session mints a fresh link, named after its title, on its next connect.');
  }
  emit(facts, lines);
  return r.ran && r.failed === 0 && !r.unknown ? 0 : 1;   // unknown: the process list could not be read, so nothing was written
}

/**
 * `accounts rc-trim [--dry-run] [--id <id>] [--json]` (0.13.0): the trim of superseded bookkeeping rows in very long chats, by hand (rctrim.mjs).
 * Without --id: the biggest chat at or over rcTrim.rows rows (same gates as the waiter's step, applied also when rcTrim.enabled is off).
 * With --id (a record id, a CLI session id or an 8-character prefix): that chat, whatever its size. --dry-run reads, writes a temp file, checks it
 * and deletes it: the chat itself is never touched. A chat with a running process, an unknown process list, low disk or a changed file is not written.
 */
async function rcTrimCommand(ctx, args) {
  const dry = args.includes('--dry-run');
  const ii = args.indexOf('--id');
  const idArg = ii >= 0 ? args[ii + 1] : null;
  if (ii >= 0 && (!idArg || idArg.startsWith('--'))) { console.error('Usage: accounts rc-trim [--dry-run] [--id <id>] [--json]'); return 2; }
  const acct = trimSignedIn(ctx.userData);
  let result;
  if (!acct) result = { status: 'skipped', reason: 'no-account' };
  else if (idArg) {
    const one = trimFindOne(ctx, acct, idArg);
    if (!one) result = { status: 'skipped', reason: 'not-found' };
    else if (one.ambiguous) result = { status: 'skipped', reason: `ambiguous (${one.ambiguous} chats)` };
    else result = await trimOne(ctx, one, { dryRun: dry, log });
  } else if (dry) {
    const cfg = loadConfig().rcTrim;
    let pick = null;
    for (const c of trimCandidates(ctx, acct)) { if (await countRows(c.file, c.size) >= cfg.rows) { pick = c; break; } }
    result = pick ? await trimOne(ctx, pick, { dryRun: true, log }) : { status: 'skipped', reason: 'none-due' };
  } else {
    const r = await trimStep(ctx, { settings: { ...loadConfig().rcTrim, enabled: true }, force: true, log });
    result = r.ran ? r.result : { status: 'skipped', reason: r.reason };
  }
  const good = ['trimmed', 'over-limit', 'nothing-to-trim', 'would-trim'].includes(result.status);
  const line = result.cli ? trimLine(result) : `rc-trim: ${result.status} (${result.reason})`;
  emit({ ok: good, command: 'rc-trim', dryRun: dry, ...result }, [dry ? `Dry run: ${line}` : line, ...(result.backup ? ['A full backup is under the accounts folder, rc-restore/backup/<stamp>/.'] : [])]);
  return good ? 0 : 1;
}

/**
 * `accounts rc-spawn-fix [--dry-run] [--json]`: the sessions started from claude.ai or the phone under another account, by hand (rcspawn.mjs).
 * --dry-run only reads (and runs while Claude does); a real run needs Claude stopped, takes a backup of every record first, and runs
 * even when rcRestore.spawnFix is 'off' (that setting only turns the automatic runs off).
 */
async function spawnFixCommand(ctx, args) {
  const dry = args.includes('--dry-run');
  const base = { spawnFix: 'auto', log };
  if (dry) {
    const plan = spawnPlan(ctx, {});
    const sessions = plan.flagged.map((s) => ({ id: s.id, title: s.title, spawn: s.spawn, foreignIds: s.ids.length }));
    const lines = plan.flagged.map((s) => `would fix ${s.id.replace(/^local_/, '').slice(0, 8)} "${s.title}" (${[s.spawn ? 'spawn detached' : '', s.ids.length ? `${s.ids.length} foreign bridge id(s) removed` : ''].filter(Boolean).join(', ')})`);
    lines.push(plan.flagged.length ? `Dry run: ${plan.flagged.length} session(s) would be fixed; quit Claude and run: accounts rc-spawn-fix` : 'Nothing to fix: no session of the signed-in account carries a Remote Control spawn from another account.');
    const undated = plan.skipped.filter((s) => s.reason === 'undated').length;
    const format = plan.skipped.filter((s) => s.reason === 'format').length;
    if (undated) lines.push(`Left alone (cannot tell which account they were started under): ${undated}.`);
    if (format) lines.push(`Left alone (the record's formatting would change if it were rewritten): ${format}.`);
    emit({ ok: true, command: 'rc-spawn-fix', dryRun: true, acct: plan.acct, scanned: plan.scanned, found: plan.flagged.length, skipped: plan.skipped.length, sessions }, lines);
    return 0;
  }
  const app = appState({ ctx, probeProcesses: true });
  if (!app.fullAllowed) {
    emit({ ok: false, command: 'rc-spawn-fix', reason: app.running ? 'app-running' : 'app-unknown' }, [app.running
      ? 'Claude is running: its own saves would overwrite the edit. Quit it from the tray icon, then run: accounts rc-spawn-fix (a --dry-run works while it runs).'
      : 'The state of Claude could not be read, so nothing was changed. Try again.']);
    return 3;
  }
  const r = await spawnFixStep(ctx, { ...base, apply: true });
  if (r.reason === 'locked') { emit({ ok: false, command: 'rc-spawn-fix', reason: 'locked' }, ['Another account pass holds the accounts lock; try again in a minute.']); return 3; }
  const lines = r.fixed.map((f) => `fixed ${f.id.replace(/^local_/, '').slice(0, 8)} "${f.title}"`);
  for (const f of r.failed) lines.push(`FAILED ${f.id.replace(/^local_/, '').slice(0, 8)} "${f.title}": ${f.detail}`);
  lines.push(r.status === 'failed' ? 'The check failed; nothing was changed (see sync.log).' : r.found ? `${spawnLine(r)}${r.backupDir ? `. Backup: ${r.backupDir}` : ''}` : 'Nothing to fix: no session of the signed-in account carries a Remote Control spawn from another account.');
  emit({ ok: r.status === 'ok', command: 'rc-spawn-fix', dryRun: false, acct: r.acct, scanned: r.scanned, found: r.found, fixed: r.fixed, failed: r.failed, pending: r.pending, skipped: r.skipped.length, status: r.status, backupDir: r.backupDir }, lines);
  return r.status === 'ok' ? 0 : 3;
}

/**
 * `accounts connector-check [--since <iso>] [--json] [--dry-run]`: compares each enabled scheduled task's last run before the switch with its
 * first run after it (connectors.mjs). Without --since it checks the pending marker the account pass left. --dry-run writes no state and sends no toast.
 */
function connectorCheckCommand(ctx, args) {
  const dry = args.includes('--dry-run');
  const si = args.indexOf('--since');
  let since;
  if (si >= 0) {
    since = Date.parse(args[si + 1] ?? '');
    if (!Number.isFinite(since)) { console.error('Usage: accounts connector-check [--since <iso date-time>] [--json] [--dry-run]  (--since needs a date-time such as 2026-11-25T04:42:00Z)'); return 2; }
  }
  if (args.includes('--background')) {   // started by the SessionStart hook, hidden and detached: the full check, one at a time, reported through the toast and notice file
    const b = backgroundConnectorCheck(ctx, { toast: connectorToast, log, throttleMs: HOOK_THROTTLE_MS });
    emit({ ok: b.reason !== 'error', command: 'connector-check', background: true, ran: !!b.ran, reason: b.reason ?? null, flagged: b.flagged ?? [], unconfirmed: b.unconfirmed ?? [], pending: b.pending ?? [], retired: b.retired ?? null }, [b.ran ? `Background check done: ${b.flagged.length} flagged, ${b.unconfirmed?.length ?? 0} unconfirmed, ${b.pending.length} pending${b.dropped ? ' (dropped: a newer switch was recorded)' : ''}.` : `Background check did not run: ${b.reason}.`]);
    return 0;
  }
  const r = connectorCheck(ctx, { since, dryRun: dry, toast: connectorToast, log });
  if (!r.ran) {
    emit({ ok: r.reason === 'no-marker', command: 'connector-check', ran: false, reason: r.reason }, [r.reason === 'no-marker' ? 'No connector check is pending (no account switch since the last check). Use --since <iso> to check against a switch time.' : `The check did not run: ${r.reason}.`]);
    return r.reason === 'no-marker' ? 0 : 1;
  }
  const lines = [`${dry ? 'Dry run: ' : ''}switch at ${r.switchAt}${r.to ? ` to account ${r.to.slice(0, 8)}` : ''}.`];
  for (const t of r.tasks) {
    if (t.status === 'pending') { lines.push(`pending  ${t.taskId} (no run since the switch yet)`); continue; }
    if (t.status === 'ok') { lines.push(`ok       ${t.taskId}${t.findings.length ? ' (a connector moved to another id; the prompt does not hardcode it)' : ''}`); continue; }
    if (t.status === 'unconfirmed') {   // 0.9.1: the account's connector list has not settled since the switch, so this is a suspect, not a fact
      for (const f of t.findings.filter((x) => x.kind !== 'moved')) lines.push(`UNCONFIRMED  ${t.taskId}: ${f.name} (${f.uuid}) was not seen on the new account yet; its connector list has not settled since the switch`);
      continue;
    }
    for (const f of t.findings.filter((x) => x.kind !== 'moved')) {
      lines.push(f.kind === 'different-id' ? `FLAGGED  ${t.taskId}: ${f.name} is available under a different id (${f.alt}); the prompt hardcodes ${f.uuid}` : `FLAGGED  ${t.taskId}: ${f.name} (${f.uuid}) is not connected on the new account`);
    }
  }
  lines.push(`${r.flagged.length} flagged, ${r.unconfirmed?.length ?? 0} unconfirmed, ${r.pending.length} pending${r.retired ? `; marker retired (${r.retired})` : ''}.`);
  emit({ ok: true, command: 'connector-check', dryRun: dry, switchAt: r.switchAt, from: r.from, to: r.to, flagged: r.flagged, unconfirmed: r.unconfirmed ?? [], pending: r.pending, retired: r.retired, tasks: r.tasks }, lines);
  return 0;
}

/**
 * 0.5.21: `accounts connectors [--json] [--backfill]` (each account's captured connector set, the waivers and the diff against the loaded account)
 * and `accounts connector-waive <name|url> [--account <a>] [--reason <text>] | --remove <name|url> [--account <a>] | --list`. Names and display URLs only.
 */
async function connectorsCommand(ctx, args) {
  if (args.includes('--restore-plan')) return restorePlanCommand(ctx, args);
  const r = connectorsReport(ctx, { backfill: args.includes('--backfill') });
  emit({ ok: true, command: 'connectors', ...r }, formatConnectors(r));
  return 0;
}

/**
 * `accounts connectors --restore-plan [--to <acct>] [--json]`: the ordered steps that bring the signed-in account's connector set (or the `--to` account's)
 * level with the other accounts', and where they stop (hard stops). Read only: it adds nothing. Names, display URLs, the configured email and the org id.
 */
async function restorePlanCommand(ctx, args) {
  const i = args.indexOf('--to');
  let target;
  try { if (i >= 0) target = resolveWaiverAccount(ctx, args[i + 1]); } catch (e) { console.error(String(e?.message ?? e)); return 2; }
  const { r, web } = await planWithWeb(ctx, target);
  emit({ ok: true, command: 'connectors-restore-plan', ...r, web }, [...formatRestorePlan(r), webLine(web)]);
  return 0;
}

/** The restore plan plus the `web` object (0.5.25): whether `claude mcp add --web` would land on the target account. Reads only email, orgId, authMethod. */
async function planWithWeb(ctx, target) {
  const A = await import('./artifacts.mjs');
  let email = null; let shareState = null;
  const cfg = loadConfig();
  const active = target ?? signedInNow(ctx);
  try { email = active ? A.emailOf(cfg.artifactShare?.emails ?? {}, active) : null; } catch { email = null; }
  try { shareState = A.readShareState(A.QUEUE_DIR); } catch { shareState = null; }
  const r = restorePlan(ctx, { target, email, shareState });
  let profiles = []; try { profiles = readProfiles(ctx).profiles; } catch { profiles = []; }
  const web = await webRoute({ org: r.org, email: r.email, acct: r.target }, { claudePath: readLocalRecord(ctx).claudePath, profiles });
  return { r, web };
}

/**
 * 0.5.25: `accounts connector-add-web <name> [--json]`: `claude mcp add --web <name> <url>` for one item of the current restore plan, only when the
 * CLI's login is the target account. Prints the first https link as soon as the child prints it (the user opens it; this never does), then waits for
 * the child's own poll and says connected or timed out. With --json: one line {"link"} when it appears, then the result.
 * 0.8.0: `--to <acct>` plans for that account instead of the signed-in one (the route is the default CLI when it is that account, else a registered CLI
 * profile that is); `--all` adds every missing item with a usable url one after the other. Each add records its state in accounts/web-adds.json (the link while
 * it waits for a person, cleared when it ends).
 */
async function connectorAddWebCommand(ctx, args) {
  const toI = args.indexOf('--to');
  const all = args.includes('--all');
  const name = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--to');
  const usage = 'Usage: accounts connector-add-web <name> [--to <acct>] [--json]  |  accounts connector-add-web --all [--to <acct>] [--json]';
  const fail = (msg) => { emit({ ok: false, command: 'connector-add-web', error: msg }, [`accounts connector-add-web: ${msg}`]); return 2; };
  if (all === !!name) return fail(usage);
  let target;
  if (toI >= 0) {
    if (args[toI + 1] === undefined || args[toI + 1].startsWith('--')) return fail('--to needs an account id (or the start of one)');
    try { target = resolveWaiverAccount(ctx, args[toI + 1]); } catch (e) { return fail(String(e?.message ?? e)); }
    if (target === '*') target = undefined;
  }
  const { r, web } = await planWithWeb(ctx, target);
  const acct = r.target ?? null;
  const configDir = web.profile ?? undefined;
  const claudePath = readLocalRecord(ctx).claudePath;
  if (all && !web.available) return fail(`link adds are not available: ${web.reason}`);
  const names = all ? r.items.map((x) => x.name) : [name];
  // 0.8.0: one claude child per config folder at a time (also across processes); the items of one run are added one after the other
  let claim = null;
  if (names.length && web.available) {
    claim = claimProfileRun(ctx, configDir ?? '(default CLI login)');
    if (!claim.ok) return fail(claim.error);
  }
  const results = [];
  try {
    for (const n of names) {
      claim?.touch?.();   // a long run keeps its claim fresh: the TTL only takes over a claim whose owner stopped
      const pick = pickItem(r, web, n);
      if (!pick.ok) { if (!all) return fail(pick.error); results.push({ name: n, outcome: 'skipped', link: null, status: null, error: pick.error }); continue; }
      // while the add waits for a person's sign-in, the link is recorded (accounts/web-adds.json) so `home check` can hand it to the browser worker; a finished add clears it
      const rec = (status, link = null) => { try { if (acct) recordWebAdd(ctx, { acct, name: pick.name, status, link }); } catch { /* a state file problem never stops the add */ } };
      let res;
      try {
        res = await addWeb(pick, { claudePath, configDir,
          onLink: (link) => { rec('link', link); console.log(jsonOut ? JSON.stringify({ command: 'connector-add-web', name: pick.name, link }) : `Open this link in a browser signed in as ${r.email ?? 'the target account'}: ${link}`); } });
      } catch (e) { res = { outcome: 'failed', link: null, status: null, error: `the add threw: ${String(e?.message ?? e).slice(0, 120)}` }; }
      if (res.outcome === 'exited-after-link') rec('link', res.link); else rec(res.outcome, null);   // the CLI ended at the link: a person still has to finish it there, so it stays waiting
      results.push({ name: pick.name, outcome: res.outcome, link: res.link, status: res.status, error: res.error });
    }
  } finally { claim?.release(); }
  const said = (x) => ({ connected: `${x.name}: connected. Reload plugins or start a new session to use it.`, 'exited-after-link': `${x.name}: the command ended after printing the link; finish connecting at the link, then reload.`, 'timed-out': `${x.name}: timed out before it was connected.`, failed: `${x.name}: failed (${x.error}).`, skipped: `${x.name}: skipped (${x.error}).` }[x.outcome]);
  const good = (x) => x.outcome === 'connected' || x.outcome === 'exited-after-link';
  if (!all) {
    const x = results[0];
    emit({ ok: good(x), command: 'connector-add-web', name: x.name, outcome: x.outcome, link: x.link, status: x.status, error: x.error, route: configDir ? 'profile' : 'default' }, [said(x)]);
    return good(x) ? 0 : 1;
  }
  const ran = results.filter((x) => x.outcome !== 'skipped');
  const ok = results.length === 0 || (ran.length > 0 && ran.every(good));   // every item skipped is not a success
  emit({ ok, command: 'connector-add-web', all: true, account: acct, route: configDir ? 'profile' : 'default', results },
    results.length ? results.map(said) : [`Nothing to add for account ${acct ?? '?'}: no connector is missing.`]);
  return ok ? 0 : 1;
}

/**
 * 0.8.0: `accounts cli-profile add <folder> | remove <folder> | list | check  [--json]`: the claude CLI config folders signed in as another account
 * (CLAUDE_CONFIG_DIR). `add` and `check` probe a folder with `claude auth status --json` run with CLAUDE_CONFIG_DIR set and keep only email, orgId and
 * authMethod; no file inside the folder is ever opened. The account is found by the login's org (the captured connector sets, the app's own folders) or by a
 * configured email (config artifactShare.email). `list` reads the registry only and starts nothing.
 */
/**
 * 0.9.4: `accounts cli-identity status | capture [--profile <folder>] | align [--dry-run]` (each with --json). Codes and 8-character prefixes only: the
 * `oauthAccount` block is never printed. `align` obeys config cliIdentity.align (false: nothing is written, by hand included); capture always runs.
 */
async function cliIdentityCommand(ctx, args) {
  const sub = args[0];
  const usage = 'Usage: accounts cli-identity status | capture [--profile <folder>] | align [--dry-run]  [--json]';
  const say = (facts, lines) => emit({ command: 'cli-identity', ...facts }, lines);
  if (sub === 'status') {
    const r = identityReport(ctx);
    say({ ok: true, action: 'status', ...r }, [formatCliIdentity(r)]);
    return 0;
  }
  if (sub === 'capture') {
    const pi = args.indexOf('--profile');
    if (pi >= 0) {
      const dir = args[pi + 1];
      if (!dir || dir.startsWith('--')) { console.error(usage); return 2; }
      const r = captureProfile(ctx, dir);
      log(`cli-identity: capture --profile ${r.status}${r.acct ? ` acct ${r.acct}` : ''}`);
      const ok = ['stored', 'updated', 'unchanged'].includes(r.status);
      say({ ok, action: 'capture', profile: true, status: r.status, acct: r.acct ?? null, ...(r.found ? { found: r.found } : {}) }, [ok ? `CLI identity of the profile folder: ${r.status} for account ${r.acct}.` : `CLI identity of the profile folder not stored: ${r.status}${r.acct ? ` (account ${r.acct}${r.found ? `, the folder holds ${r.found}` : ''})` : ''}.`]);
      return ok ? 0 : 1;
    }
    const r = identityStep(ctx, { align: false, log }).capture;
    const ok = ['stored', 'updated', 'unchanged'].includes(r.status);
    say({ ok, action: 'capture', profile: false, status: r.status, acct: r.acct ?? null }, [ok ? `CLI identity: ${r.status} for account ${r.acct}.` : `CLI identity not stored: ${r.status}${r.acct ? ` (config holds account ${r.acct})` : ''}.`]);
    return ok ? 0 : 1;
  }
  if (sub === 'align') {
    const dryRun = args.includes('--dry-run');
    const alignEnabled = loadConfig().cliIdentity?.align !== false;
    const r = identityStep(ctx, { align: true, alignEnabled, dryRun, log });
    const a = r.align ?? { status: 'error', acct: null, wrote: false };
    const ok = ['aligned', 'already', 'would-align'].includes(a.status);
    const words = { aligned: 'aligned to', already: 'already matches', 'would-align': 'would align to', disabled: 'skipped: config cliIdentity.align is false', 'no-block': 'no stored block for', 'no-loaded-account': 'skipped: the app account is not known' };
    say({ ok, action: 'align', dryRun, status: a.status, acct: a.acct ?? null, wrote: !!a.wrote, capture: { status: r.capture.status, acct: r.capture.acct ?? null } },
      [`CLI identity: ${words[a.status] ?? `not aligned (${a.status}) for`}${a.acct && !['disabled', 'no-loaded-account'].includes(a.status) ? ` ${a.acct}` : ''}${a.status === 'no-block' ? '; run accounts cli-identity capture while signed in to it' : ''}.`]);
    return ok ? 0 : 1;
  }
  console.error(usage);
  return 2;
}

/**
 * 0.9.5: `accounts rc-identity [--to <account id or 8-char prefix>] [--apply] [--json] [--days N]`. Rewrites the credential_org rows of recent conversation
 * transcripts so they name the target account (default: the signed-in one); without --apply it only lists what would change. A conversation with a running
 * CLI is never rewritten here (accounts rc-repair <id> --stop-cli does that one). Ids are 8-character prefixes; the title comes from the app's record.
 */
async function rcIdentityCommand(ctx, args) {
  const usage = 'Usage: accounts rc-identity [--to <account>] [--apply] [--json] [--days N]   (dry run unless --apply)';
  const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
  const apply = args.includes('--apply');
  const daysArg = val('--days');
  const days = daysArg === undefined ? rcIdentitySettings(loadConfig()).days : Number(daysArg);
  if (!Number.isFinite(days) || days < 1 || days > 365) { console.error(usage); return 2; }
  const toArg = val('--to');
  if (args.includes('--to') && (!toArg || toArg.startsWith('--'))) { console.error(usage); return 2; }
  const all = [...new Set(listFolders(ctx.store).map((f) => String(f.acct).toLowerCase()))];
  let acct = null;
  if (toArg) {
    const hits = all.filter((a) => a === toArg.toLowerCase() || (toArg.length >= 6 && a.startsWith(toArg.toLowerCase())));
    if (hits.length !== 1) { emit({ ok: false, command: 'rc-identity', reason: hits.length ? 'ambiguous-account' : 'unknown-account' }, [hits.length ? 'That prefix matches more than one account.' : 'No account with that id has a folder in the app store.']); return 3; }
    acct = hits[0];
  } else { try { const a = signedInNow(ctx); acct = typeof a === 'string' ? a.toLowerCase() : null; } catch { acct = null; } }
  if (!acct || !identityTarget(ctx, acct)) { emit({ ok: false, command: 'rc-identity', reason: 'no-target' }, ['No target account: sign in, or pass --to <account>.']); return 3; }
  const known = new Map();   // cliSessionId -> {local, title}
  for (const a of all) for (const r of accountRecords(ctx, a)) { const c = String(r.rec.cliSessionId ?? '').toLowerCase(); if (c && !known.has(c)) known.set(c, { local: String(r.rec.sessionId ?? ''), title: String(r.rec.title ?? '') }); }
  const pass = () => identityPass(ctx, { acct, days, apply, listProcs: () => (process.env.SESSION_SYNC_TEST_CLI_PROCS ? Promise.resolve(JSON.parse(process.env.SESSION_SYNC_TEST_CLI_PROCS)) : liveCliProcs({ platform: platform() })), log });
  let r;
  if (apply) {
    const lk = await withAccountsLock(ctx, pass);   // the same lock as the waiter pass and rc-repair
    if (!lk.ok) { emit({ ok: false, command: 'rc-identity', reason: 'locked' }, ['Another accounts operation is running (the lock is held). Try again shortly.']); return 3; }
    r = lk.value;
  } else r = await pass();
  if (!r.ok) { emit({ ok: false, command: 'rc-identity', reason: r.reason }, [`Nothing done: ${r.reason}.`]); return 3; }
  const files = r.files.map((f) => { const k = known.get(f.cliFull); return { cli: f.cli, local: k?.local ? `local_${k.local.replace(/^local_/i, '').slice(0, 8)}` : null, title: k?.title || null, status: f.status, rows: f.rows, historySuppression: f.hs ?? 0, writePath: f.writePath ?? null }; });
  const lines = [`${apply ? 'Rewrote' : 'Dry run: would rewrite'} credential_org rows (and delete history-suppression rows) of conversations touched in the last ${days} day(s) to account ${r.target.acct} (org ${r.target.org}).`];
  for (const f of files) lines.push(`  ${f.cli}${f.local ? ` ${f.local}` : ''}${f.title ? ` "${f.title.slice(0, 50)}"` : ''}: ${f.rows} row(s)${f.historySuppression ? `, ${f.historySuppression} history-suppression row(s)` : ''}, ${f.status}${f.writePath ? ` (${f.writePath})` : ''}`);
  if (!files.length) lines.push('  Every recent conversation already names that account.');
  if (r.unknown) lines.push('The process list could not be read, so nothing was rewritten (a running CLI cannot be ruled out). Run it again.');
  if (r.gaveUp) lines.push(`${r.gaveUp} file(s) failed to rewrite on earlier tries and were skipped.`);
  if (r.running.length) lines.push(`${r.running.length} conversation(s) have a running CLI (or were written to in the last seconds) and were left alone: fix each with accounts rc-repair <id> --stop-cli.`);
  if (apply && r.pending) lines.push(`${r.pendingAdded} added to the pending list (${r.pending} waiting in all): the waiter fixes each soon after its CLI closes.`);
  if (!apply && files.length) lines.push('Add --apply to write the changes (a backup goes to accounts/rc-restore/backup first).');
  emit({ ok: r.failed + r.deferred === 0 && !r.unknown, command: 'rc-identity', apply, days, target: r.target, rewritten: r.changedFiles, rows: r.changed, historySuppression: r.hsRows ?? 0, running: r.running.length, pendingAdded: r.pendingAdded ?? 0, pending: r.pending ?? 0, failed: r.failed + r.deferred, unknown: r.unknown, files }, lines);
  return r.failed + r.deferred === 0 && !r.unknown ? 0 : 1;
}

async function cliProfileCommand(ctx, args) {
  const sub = args[0];
  const usage = 'Usage: accounts cli-profile add <absolute folder> | remove <absolute folder> | list | check  [--json]   (sign a folder in first: set CLAUDE_CONFIG_DIR to it, run `claude auth login`)';
  const say = (facts, lines) => emit({ command: 'cli-profile', ...facts }, lines);
  const short = (p) => ({ dir: p.dir, email: p.email, org: p.org8, account: p.acct ? p.acct.slice(0, 8) : null, checkedAt: p.checkedAt ? new Date(p.checkedAt).toISOString() : null });
  const row = (p) => `${p.dir}: ${p.email ?? 'no email'}, org ${p.org8 ?? '?'}, account ${p.acct ? p.acct.slice(0, 8) : '?'}`;
  const depsNow = () => {
    const cfg = loadConfig();
    let sets = { accounts: {} }; try { sets = readSets(ctx); } catch { /* none captured yet */ }
    const stored = (() => { try { return ctx.store ? accountsOf(listFolders(ctx.store)).map((a) => a.toLowerCase()) : []; } catch { return []; } })();
    return { cliAccount, known: [...new Set([...stored, ...Object.keys(sets.accounts)])], orgOf: (a) => { try { return ownOrgOf(ctx, a) ?? sets.accounts[a]?.org ?? null; } catch { return sets.accounts[a]?.org ?? null; } }, emails: cfg.artifactShare?.emails ?? {}, claudePath: readLocalRecord(ctx).claudePath };
  };
  if (sub === 'list') {
    const ps = readProfiles(ctx).profiles;
    say({ ok: true, action: 'list', profiles: ps.map(short) }, ps.length ? ps.map(row) : ['No CLI profile is registered. Sign a folder in as the other account, then: accounts cli-profile add <folder>']);
    return 0;
  }
  if (sub === 'check') {
    const rows = await checkProfiles(ctx, depsNow());
    say({ ok: rows.every((x) => x.ok), action: 'check', profiles: rows.map((x) => ({ ...short(x.profile), ok: x.ok, error: x.error })) },
      rows.length ? rows.map((x) => (x.ok ? `ok   ${row(x.profile)}` : `FAIL ${x.dir}: ${x.error}`)) : ['No CLI profile is registered.']);
    return rows.every((x) => x.ok) ? 0 : 1;
  }
  const dir = args[1] && !args[1].startsWith('--') ? args[1] : null;
  if (sub === 'add' && dir) {
    const r = await addProfile(ctx, dir, depsNow());
    if (!r.ok) { say({ ok: false, action: 'add', error: r.error }, [`accounts cli-profile add: ${r.error}`]); return 1; }
    say({ ok: true, action: 'add', profile: short(r.profile) }, [`Registered ${row(r.profile)}. Missing connectors of that account are now added over this folder's login (accounts connector-add-web --all --to ${r.profile.acct.slice(0, 8)}).`]);
    return 0;
  }
  if (sub === 'remove' && dir) {
    const r = removeProfile(ctx, dir);
    say({ ok: true, action: 'remove', removed: r.removed }, [r.removed ? `Removed ${dir}. The folder and its login are untouched.` : `${dir} was not registered.`]);
    return 0;
  }
  console.error(usage);
  return 2;
}

/** 0.11.0: the cli session id from `--session <id>` or the CLAUDE_CODE_SESSION_ID / CLAUDE_SESSION_ID environment variable (lower case; "" when there is none). */
function sessionIdOf(args, env = process.env) {
  const i = args.indexOf('--session');
  return String((i >= 0 ? args[i + 1] : env.CLAUDE_CODE_SESSION_ID ?? env.CLAUDE_SESSION_ID) ?? '').toLowerCase();
}
/**
 * 0.5.30: the connectors the calling session USES (its own transcript's tool_use names, connuse.mjs), by the names the sets know them by. The session id comes
 * from `--session <cliSessionId>` (the nudge passes it) or the CLAUDE_CODE_SESSION_ID / CLAUDE_SESSION_ID environment variable; no id or no transcript: known false.
 */
function sessionUsedConnectors(ctx, args, env = process.env) {
  const sid = sessionIdOf(args, env);
  const none = { known: false, session: null, names: [] };
  try {
    if (!/^[0-9a-f-]{36}$/.test(sid)) return none;
    const tp = findTranscript(defaultProjects(), { cliSessionId: sid });
    const ids = tp ? usedToolIds(tp, { cacheDir: accPath(ctx, 'connector-use') }) : null;
    if (!ids) return { ...none, session: sid.slice(0, 8) };
    const idx = connectorIndex(readSets(ctx));
    return { known: true, session: sid.slice(0, 8), names: usedNames(ids, [...idx.values()].map((c) => ({ name: c.name, ids: [...c.ids] }))) };
  } catch { return none; }
}

/**
 * 0.12.0: the one helper behind every write of the after-switch "done" mark (`--done`, and an `--apply` that marks done): write the mark, then lift the fixer
 * hold this plugin set. A hold someone else set is left alone. Never throws; returns the clear result ({state: cleared|left|none|error}).
 */
function markDoneAndReleaseHold(ctx, sw) {
  markAfterSwitchDone(ctx.acc, sw);
  return clearHoldAfterDone({ ctx });
}

/**
 * 0.5.26: `accounts after-switch [--json] [--done]`: the post-switch report built live (the waiter's accounts/post-switch.json holds the early and final
 * ones; this adds the Remote Control name check and the bus failure count) and the steps only a session can do (sessionSteps, for the after-switch skill).
 * --done marks the switch done: no more nudges for it. `--apply` (0.11.0): afterSwitchApply below.
 */
async function afterSwitchCommand(ctx, args) {
  const usedConnectors = sessionUsedConnectors(ctx, args);
  const rep = await buildReport(ctx, { live: true, busUrls: loadConfig().connectorParity.busUrls });
  const sw = rep?.sw ?? 0;
  const doneBefore = sw ? afterSwitchDoneAt(ctx.acc, sw) : null;
  const mark = !!rep && args.includes('--done');
  const hold = mark ? markDoneAndReleaseHold(ctx, sw) : null;   // 0.12.0: the one place the done mark and the fixer hold's release meet
  const s = rep?.steps ?? {};
  const done = !!doneBefore || mark;   // a switch marked done has no session steps left
  const sessionSteps = !rep || done ? [] : [
    'Connector check of this session (name a missing or needs_auth connector only when it is in usedConnectors.names; say nothing about the others): ToolSearch select:mcp__ccd_connectors__session_connectors_status,mcp__ccd_connectors__reconnect_session_connector; call session_connectors_status; reconnect_session_connector for each failed row of kind connector or plugin; for a failed user row named in localEntries, one ToolSearch whose query holds the name; never set_session_connector_enabled.',
    ...(s.restore?.known && s.restore.parity === false ? ['The connector restore plan is not level: hand off to the restore-connectors skill (accounts connectors --restore-plan).'] : []),
    ...(s.rcNames?.checked && (s.rcNames.randomNamed > 0 || s.rcNames.queued > 0 || s.rcNames.attention) ? ['Remote Control: names need attention; follow `accounts ready` guidance for interactive sessions active in the last 7 days.'] : []),
    ...(s.artifacts?.pending > 0 ? ['The artifact queue has pending entries: hand off to the share-artifacts skill.'] : []),
    'When done, run `accounts after-switch --done` to mark this switch done.',
  ];
  if (args.includes('--apply')) return afterSwitchApply(ctx, args, { rep, usedConnectors, doneBefore, mark, sessionSteps, fixerHold: hold });
  const lines = [...formatReport(rep)];
  lines.push(usedConnectors.known ? `this session uses: ${usedConnectors.names.length ? usedConnectors.names.join(', ') : 'no connector'}` : 'this session\'s used connectors are not known (no session id or transcript): name no missing connector');
  if (doneBefore) lines.push(`already marked done at ${new Date(doneBefore).toISOString()}`);
  if (mark) lines.push('marked done: no more nudges for this switch');
  if (hold) lines.push(holdClearLine(hold));
  sessionSteps.forEach((x, i) => lines.push(`${i + 1}. ${x}`));
  emit({ ok: true, command: 'after-switch', report: rep, reportFile: postSwitchFile(ctx), done, doneAt: doneBefore, sessionSteps, usedConnectors, digest: digestLines(rep, { used: usedConnectors, hold }), fixerHold: hold }, lines);
  return 0;
}

/**
 * 0.11.0: `accounts after-switch --apply [--session <cliId>] [--json]`. The live report, then the one unattended step (the plugin mirror the waiter already runs:
 * same lock, backup and verify; no rc-sweep), the reconnect evidence for the session, the `next` list and the digest. The switch is marked done only when `next`
 * holds no connector-check, restore-connectors or share-artifacts entry, no step returned an error, the report is final with a known restore parity, and the
 * session's own check was evaluated (a session id was given). The digest is digestLines (one source for text, JSON, home item).
 */
async function afterSwitchApply(ctx, args, { rep, usedConnectors, doneBefore, mark = false, sessionSteps = [], fixerHold = null }) {
  const cfg = loadConfig();
  const sid = sessionIdOf(args);
  const apply = rep ? await applyAfterSwitch(ctx, rep, { cfg }) : { mirror: { ran: false, ok: true, plugins: [], after: [] } };
  const evidence = rep ? await sessionEvidence(ctx, { sid, cfg }) : null;
  let local = []; try { local = Object.keys(readLocalRecord(ctx).entries); } catch { /* none known */ }
  const next = nextSteps(rep, { used: usedConnectors, evidence, sid, local });
  // an early report (the connector sets may not have settled) or an unknown restore parity (no captured set to compare) is not a finished check: never auto-marked done
  // no (valid) session id: evidence is null, this session's connector check was not evaluated, and marking the switch done would suppress the hook's own check for it
  const hold = !rep ? null : rep.stage !== 'final' ? 'early' : rep.steps?.restore?.known !== true ? 'restore-unknown' : !evidence ? 'no-session' : null;
  const open = next.some((n) => OPEN_KINDS.includes(n.kind)) || reportHasError(rep) || !!hold;
  const markedDone = !!rep && !open && !doneBefore && !mark;
  const hold2 = markedDone ? markDoneAndReleaseHold(ctx, rep.sw) : fixerHold;   // 0.12.0: released when the done mark is written (--done was written, and released, by the caller)
  const digest = digestLines(rep, { used: usedConnectors, evidence, apply, hold: hold2 });
  const done = !!doneBefore || mark || markedDone;   // `--done` (the caller's own word) was written before this ran
  const lines = [...digest];
  next.forEach((n, i) => lines.push(`${i + 1}. [${n.kind}] ${n.why}${n.how ? `\n   ${n.how.split('\n').join('\n   ')}` : ''}`));
  if (doneBefore) lines.push(`already marked done at ${new Date(doneBefore).toISOString()}`);
  else if (mark) lines.push('marked done: no more nudges for this switch');
  else if (markedDone) lines.push('marked done: no more nudges for this switch');
  else if (hold && rep) lines.push(hold === 'early' ? 'not marked done: the report is still early (the connector sets may not have settled); run accounts after-switch --apply again in a few minutes' : hold === 'no-session' ? 'not marked done: no session id was given (--session <cliId>, or run it from a Claude Code session), so this session\'s connector check was not evaluated; run accounts after-switch --apply --session <id>, or --done when handled' : 'not marked done: the restore parity is not known yet (no captured connector set to compare); run accounts after-switch --apply again later, or --done when handled');
  else if (rep) lines.push('run accounts after-switch --done when these are handled');
  emit({ ok: true, command: 'after-switch', report: rep, reportFile: postSwitchFile(ctx), done, doneAt: doneBefore, sessionSteps, usedConnectors, apply, hold, evidence: evidence ? { reasons: evidence.reasons, suspects: evidence.suspects, chronic: evidence.chronic } : { reasons: [], suspects: [], chronic: [] }, next, digest, fixerHold: hold2, markedDone: markedDone || mark }, lines);
  return 0;
}

/** `accounts connector-stale [--days n] [--all] [--json]`: sessions whose stored connector ids are out of step with the signed-in account's set and that use a connector that is stale for them (--all: every one). */
function connectorStaleCommand(ctx, args) {
  const i = args.indexOf('--days');
  const days = i >= 0 ? Number(args[i + 1]) : loadConfig().connectorParity.staleDays;
  if (!Number.isFinite(days) || days < 1 || days > 90) { console.error('Usage: accounts connector-stale [--days <1-90>] [--all] [--json]'); return 2; }
  const r = viewStale(staleSessions(ctx, { days }), { all: args.includes('--all') });
  emit({ ok: true, command: 'connector-stale', ...r }, formatStale(r));
  return 0;
}

/** 0.5.22 leg B: `accounts local-entry add <name> <https url> | remove <name> | list | apply [--dry-run] | off` [--json]: plugin-managed user-scope MCP entries (accounts/localentries.mjs). */
async function localEntryCommand(ctx, args) {
  rememberClaude(ctx);   // the user's PATH is here: record where `claude` is for the waiter (it starts without a PATH)
  const usage = 'Usage: accounts local-entry add <name> <https url> | remove <name> | list | apply [--dry-run] | off  [--json]';
  const [op, ...rest] = args.filter((a) => a !== '--json' && a !== '--dry-run');
  const dryRun = args.includes('--dry-run');
  const cur = loadConfig().connectorParity.localEntries ?? [];
  const fail = (msg) => { emit({ ok: false, command: 'local-entry', error: msg }, [`accounts local-entry: ${msg}`]); return 2; };
  const put = (list) => saveConfig({ connectorParity: { localEntries: list } });
  const undoLines = (u) => [...u.removedEntries.map((n) => `removed the entry ${n} (its sign-in went with it)`), ...u.keptAdopted.map((n) => `kept ${n} (it was there before session-sync managed it)`), ...u.releasedDenies.map((n) => `released the hold on ${n}`), ...u.errors];
  if (op === 'add') {
    const [name, url] = rest;
    if (!name || !url) return fail(usage);
    const bad = localEntryProblem(name, url);
    if (bad) return fail(bad);
    const ex = cur.find((e) => e.name === name);
    if (ex && ex.url !== url) return fail(`"${name}" is already configured with another URL; remove it first`);
    if (!ex) put([...cur, { name, url }]);
    emit({ ok: true, command: 'local-entry', action: 'add', name, url }, [`${ex ? 'Already configured' : 'Configured'}: ${name} ${url}. Next: accounts local-entry apply (it also runs after each account switch).`]);
    return 0;
  }
  if (op === 'remove') {
    const [name] = rest;
    if (!name) return fail(usage);
    const had = cur.some((e) => e.name === name);
    put(cur.filter((e) => e.name !== name));
    const u = await undoLocalEntries(ctx, { names: [name] });
    emit({ ok: true, command: 'local-entry', action: 'remove', name, wasConfigured: had, ...u }, [had ? `Removed ${name} from the configuration.` : `${name} was not configured.`, ...undoLines(u)]);
    return u.errors.length ? 3 : 0;
  }
  if (op === 'off') {
    const u = await undoLocalEntries(ctx, {});
    put([]);
    emit({ ok: !u.errors.length, command: 'local-entry', action: 'off', ...u }, ['Local entries are off: the configuration list is empty.', ...undoLines(u)]);
    return u.errors.length ? 3 : 0;
  }
  if (op === 'list') {
    const rec = readLocalRecord(ctx);
    const rows = cur.map((e) => ({ ...e, origin: rec.entries[e.name]?.origin ?? null, held: !!rec.entries[e.name]?.held, auth: rec.entries[e.name]?.auth ?? null }));
    emit({ ok: true, command: 'local-entry', action: 'list', entries: rows }, rows.length ? rows.map((r) => `${r.name} ${r.url} (${r.origin ?? 'not applied yet'}${r.held ? ', held off' : ''}${r.auth === 'needs-auth' ? ', needs sign-in' : ''})`) : ['No local entries configured.']);
    return 0;
  }
  if (op === 'apply') {
    const r = await applyLocalEntries(ctx, { signedIn: signedInNow(ctx), force: true, dryRun });
    emit({ command: 'local-entry', action: 'apply', dryRun, ...r }, [dryRun ? 'Dry run, nothing was changed.' : 'Applied.', ...r.entries.map((e) => `${e.name}: ${e.action}, ${e.state}${e.auth === 'needs-auth' ? ', needs sign-in (type /mcp in a new Code-tab session)' : ''}${e.note ? ` (${e.note})` : ''}`), ...r.notes, ...(r.error ? [`problem: ${r.error}`] : [])]);
    return r.ok ? 0 : 3;
  }
  console.error(usage);
  return 2;
}

/** `accounts bus-failures [--since <iso>] [--json]`: sessions with failed Deckhand bus calls since the last switch (or --since). Counts and status numbers only. */
function busFailuresCommand(ctx, args) {
  const i = args.indexOf('--since');
  let since;
  if (i >= 0) {
    since = Date.parse(args[i + 1] ?? '');
    if (!Number.isFinite(since)) { console.error('Usage: accounts bus-failures [--since <iso date-time>] [--json]  (--since needs a date-time such as 2026-12-01T13:18:00Z)'); return 2; }
  }
  const r = busFailures(ctx, { since, busUrls: loadConfig().connectorParity.busUrls });
  emit({ ok: true, command: 'bus-failures', ...r }, formatBusFailures(r));
  return 0;
}

function connectorWaiveCommand(ctx, args) {
  const valueFlags = new Set(['--account', '--reason', '--remove']);
  const eq = (f) => { const a = args.find((x) => x.startsWith(`${f}=`)); return a === undefined ? null : a.slice(f.length + 1); };
  const val = (f) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : null; };
  const get = (f) => eq(f) ?? val(f);
  const positional = args.filter((a, i) => !a.startsWith('--') && !valueFlags.has(args[i - 1]));
  const usage = 'Usage: accounts connector-waive <connector name|url> [--account <acct>] [--reason <text>] | --remove <name|url> [--account <acct>] | --list  [--json]';
  const shortW = (w) => ({ account: w.account === '*' ? '*' : w.account.slice(0, 8), name: w.name ?? w.key, key: w.key, since: w.since, reason: w.reason });
  try {
    if (args.includes('--list')) {
      const ws = readWaivers(ctx).map(shortW);
      emit({ ok: true, command: 'connector-waive', action: 'list', waivers: ws }, ws.length ? ws.map((w) => `${w.name} for ${w.account === '*' ? 'any account' : w.account}, since ${w.since ?? 'unknown'}${w.reason ? `: ${w.reason}` : ''}`) : ['No connector waivers.']);
      return 0;
    }
    const acctArg = get('--account');
    if ((args.includes('--account') || eq('--account') !== null) && !acctArg) throw new Error('--account needs an account id (or the start of one)');
    const account = acctArg === null ? undefined : resolveWaiverAccount(ctx, acctArg);
    if (args.includes('--remove') || eq('--remove') !== null) {
      const target = get('--remove');
      if (!target || !waiverKeyOf(target)) { console.error(usage); return 2; }
      const r = removeWaiver(ctx, target, { account });
      emit({ ok: true, command: 'connector-waive', action: 'remove', removed: r.removed }, [r.removed ? `Removed ${r.removed} waiver(s) for ${target}.` : `No waiver found for ${target}.`]);
      return 0;
    }
    const target = positional[0];
    if (!target || !waiverKeyOf(target)) { console.error(usage); return 2; }
    const r = addWaiver(ctx, target, { account: account ?? '*', reason: get('--reason') ?? '' });
    emit({ ok: true, command: 'connector-waive', action: 'add', added: r.added, waiver: shortW(r.waiver) },
      [`${r.added ? 'Waived' : 'Updated the waiver for'} ${r.waiver.name ?? r.waiver.key} for ${r.waiver.account === '*' ? 'any account' : r.waiver.account.slice(0, 8)}. Undo: accounts connector-waive --remove ${JSON.stringify(target)}`]);
    return 0;
  } catch (e) {
    emit({ ok: false, command: 'connector-waive', error: String(e?.message ?? e) }, [`accounts connector-waive: ${e?.message ?? e}`]);
    return 2;
  }
}

/**
 * 0.5.22: `accounts connector-approve [--account <id>] [--standing] [--org-name <name>] [--provider <name>=<email>]... | --list | --remove [--provider <name>]`.
 * Saves the answers the restore-connectors skill asks for once (accounts.<acct>.restore in connector-sets.json). A standing approval only skips the
 * question: the provider's own consent page and every hard stop stay. No default provider account is ever applied: only what is typed here is saved.
 */
function connectorApproveCommand(ctx, args) {
  const valueFlags = new Set(['--account', '--org-name', '--provider']);
  const known = new Set(['--account', '--org-name', '--provider', '--standing', '--list', '--remove', '--json', '--no-standing']);
  const usage = 'Usage: accounts connector-approve [--account <acct>] [--standing | --no-standing] [--org-name <name|single>] [--provider <name>=<email>]... | --list | --remove [--provider <name>]  [--json]';
  const values = (f) => { const out = []; args.forEach((a, i) => { if (a === f) out.push(args[i + 1]); else if (a.startsWith(`${f}=`)) out.push(a.slice(f.length + 1)); }); return out; };
  const fail = (msg) => { emit({ ok: false, command: 'connector-approve', error: msg }, [`accounts connector-approve: ${msg}`]); return 2; };
  try {
    const stray = args.filter((a, i) => !(a.startsWith('--') ? known.has(a.split('=')[0]) : valueFlags.has(args[i - 1])));
    if (stray.length) { console.error(usage); return 2; }
    for (const f of valueFlags) { const bare = args.map((a, i) => [a, i]).filter(([a]) => a === f); for (const [, i] of bare) if (args[i + 1] === undefined || args[i + 1].startsWith('--')) return fail(`${f} needs a value`); }
    const accountArg = values('--account')[0];
    const signedIn = accountArg === undefined ? signedInNow(ctx) : null;
    if (args.includes('--list')) {
      const list = listRestoreAnswers(ctx);
      emit({ ok: true, command: 'connector-approve', action: 'list', approvals: list }, list.length ? list.map((r) => `${r.account}: ${r.standing ? 'standing' : 'approved ' + (r.approvedAt ?? 'never')}${r.orgName ? `, org ${r.orgName}` : ''}${Object.entries(r.providers).map(([k, v]) => `, ${k} ${v}`).join('')}`) : ['No saved restore approvals.']);
      return 0;
    }
    if (args.includes('--remove')) {
      const p = values('--provider')[0];
      const r = removeRestoreAnswers(ctx, { account: accountArg, signedIn, provider: p });
      emit({ ok: true, command: 'connector-approve', action: 'remove', account: r.account.slice(0, 8), removed: r.removed }, [r.removed ? `Removed the saved ${p ? `${p} account` : 'restore answers'} for ${r.account.slice(0, 8)}.` : `Nothing saved to remove for ${r.account.slice(0, 8)}.`]);
      return 0;
    }
    if (args.includes('--standing') && args.includes('--no-standing')) return fail('--standing and --no-standing together');
    const orgs = values('--org-name');
    if (orgs.length > 1) return fail('--org-name given more than once');
    const r = approveRestore(ctx, {
      account: accountArg, signedIn, standing: args.includes('--standing') ? true : args.includes('--no-standing') ? false : undefined,
      orgName: orgs[0], providers: values('--provider').map(parseProvider),
    });
    const v = r.restore;
    emit({ ok: true, command: 'connector-approve', action: 'approve', account: r.account.slice(0, 8), saved: v },
      [`Saved for ${r.account.slice(0, 8)}: ${v.standing ? 'standing approval' : 'approved for this switch'}${v.orgName ? `, org ${v.orgName}` : ''}${Object.entries(v.providers).map(([k, e]) => `, ${k} ${e}`).join('')}. Undo: accounts connector-approve --remove`]);
    return 0;
  } catch (e) {
    return fail(String(e?.message ?? e));
  }
}

/** `accounts <sub> ...` (plan 6). Returns the exit code. */
async function accountsCommand(sub, args) {
  const ctx = makeCtx();
  const hook = args.includes('--from-hook');
  const has = (f) => args.includes(f);
  if (!ctx.store && sub !== 'wait' && sub !== 'launch-detached' && sub !== 'rc-restore') {
    emit({ ok: false, reason: 'no-store', ...(sub === 'ready' ? { command: 'ready', error: 'the Claude desktop session store was not found on this machine' } : {}) }, ['The Claude desktop session store was not found on this machine.']);
    return sub === 'ready' ? 2 : 3; // `ready` exits 0 GO, 1 NO-GO, 2 error
  }
  const printPass = (res, kind) => {
    const sum = summarizePass(res, kind);
    if (!hook) emit({ command: sub, ...sum }, formatPass(sum));
    return sum;
  };
  const refused = (code, text, facts = {}) => { if (!hook) emit({ ok: false, command: sub, reason: code, ...facts }, [text]); return 3; };

  if (sub === 'ready') {
    // 0.5.17: one command before an account switch: copies, waiter, behind copies, mid-turn sessions; exit 0 GO, 1 NO-GO, 2 error
    const ti = args.indexOf('--to');
    const eq = args.find((a) => a.startsWith('--to='));
    try {
      let to = null;
      if (eq !== undefined) to = eq.slice('--to='.length);
      else if (ti >= 0) to = args[ti + 1] ?? '';
      if (to !== null && (!to || to.startsWith('--'))) throw new ReadyError('--to needs an account id (or the start of one)');
      const rcs = rcRestoreNow();
      const selfSessions = [process.env.CLAUDE_CODE_SESSION_ID, process.env.CLAUDE_CODE_HOST_SESSION_ID];   // 0.5.28: the session running this command is never sent a checkpoint
      const r = await runReady(ctx, { to, live: has('--live'), checkpoint: has('--checkpoint'), noFix: has('--no-fix'), selfSessions, rc: { sweepExpected: !!rcs.enabled && rcs.liveRelink === 'idle-only' } });
      const cfgHold = loadConfig().fixerHold;
      // 0.12.0: only this command sets the hold (never runReady, a hook or the waiter); set once the prep ran without a usage error; --no-hold for any automated caller
      const hold = has('--no-hold') ? { state: 'skipped', why: '--no-hold' } : setFixerHold({ ctx, enabled: cfgHold.enabled, minutes: cfgHold.minutes });
      r.fixerHold = { state: hold.state, ...(hold.until ? { until: hold.until } : {}), ...(hold.why ? { why: hold.why } : {}) };
      const text = formatReady(r);
      const hl = holdReadyLine(hold);
      if (hl) text.splice(1 + r.reasons.length + (r.warnings?.length ?? 0), 0, hl);
      const rp = rcProgressNow(ctx);   // 0.13.0: information only, set after the verdict
      r.rcProgress = rp.progress;
      if (rp.line) text.push(rp.line);
      emit(r, text);
      return r.verdict === 'GO' ? 0 : 1;
    } catch (e) {
      emit({ ok: false, command: 'ready', error: String(e?.message ?? e) }, [`accounts ready: ${e?.message ?? e}`]);
      return 2;
    }
  }

  if (sub === 'status') {
    let remote = null;
    if (has('--remote')) remote = await accountsRemoteCheck(ctx);
    const st = collectStatus(ctx, { probe: true });
    const rcs = rcRestoreNow();
    st.rcNames = await rcNameStatus(ctx, { appRunning: st.app.running, sweepExpected: !!rcs.enabled && rcs.liveRelink === 'idle-only' });   // 0.5.20: read only
    try { const le = await localEntriesStatus(ctx, { signedIn: st.app.signedIn ?? null, live: has('--live') }); if (le) st.localEntries = { entries: le.entries.map((e) => ({ name: e.name, url: e.url, state: e.state, auth: e.auth ?? null })), lines: le.lines, warnings: le.warnings }; } catch { /* a status line, never a failure */ }   // 0.5.22: a dry run, WARN only
    try { st.cliIdentity = identityReport(ctx); } catch { /* a status line, never a failure */ }   // 0.9.4: prefixes and codes only
    const lines = formatStatus(st, { all: has('--all') });
    { const rp = rcProgressNow(ctx); st.rcProgress = rp.progress; if (rp.line) lines.push(rp.line); }   // 0.13.0: information only
    try {   // 0.5.24: sessions asked to check their connectors after the latest switch
      const sw = newestSwitchMs(ctx.acc);
      if (sw) {
        st.connectorCheck = { switchAt: new Date(sw).toISOString(), sessionsAsked: reconnectAskedCount(ctx.acc, sw), sessionsSkipped: reconnectSkippedCount(ctx.acc, sw, 'no-evidence') };   // 0.11.0: a sudden all-skip shows here (ADR 0002)
        lines.push(`Connector check after the latest switch: ${st.connectorCheck.sessionsAsked} session(s) asked.`);
        lines.push(`connector check: ${st.connectorCheck.sessionsAsked} asked, ${st.connectorCheck.sessionsSkipped} skipped (no evidence)`);
      }
    } catch { /* a status line, never a failure */ }
    try {   // 0.5.25: would a link add (claude mcp add --web) land on the signed-in account?
      if (st.app.signedIn) { st.web = await webForAccount(ctx, st.app.signedIn, { claudePath: readLocalRecord(ctx).claudePath }); lines.push(webLine(st.web)); }
    } catch { /* a status line, never a failure */ }
    if (remote) lines.push(remote.checked ? `Remote check: ${remote.ids} record(s), ${remote.duplicates} duplicate(s)${remote.neverPushed ? ' (nothing has been pushed yet)' : ''}.` : `Remote check not run: ${remote.reason}.`);
    emit({ command: 'status', ...st, ...(remote ? { remoteCheck: remote } : {}) }, lines);
    return 0;
  }

  if (sub === 'answer') {
    const answer = args.find((a) => a === 'yes' || a === 'no');
    if (!answer) { console.error('Usage: accounts answer yes|no'); return 2; }
    const state = loadState(ctx);
    // An explicit `yes` also re-answers pairs set to "no" (after an unlink or a rollback). The SessionStart step
    // keeps asking only about undecided pairs, so a "no" is never re-asked automatically.
    const pend = pendingPairs(state, accountsOf(listFolders(ctx.store)), { includeNo: answer === 'yes' });
    // A waiter left by an older copy of the plugin is replaced even when there is nothing left to answer (a re-run of `answer yes`):
    // this copy then arms its own waiter for the link, or for what is owed.
    const rep = answer === 'yes' ? replaceStaleWaiter(ctx) : null;
    if (!pend.length) {
      if (!(rep?.replaced && !state.linked && groupOf(state, listFolders(ctx.store)).length >= 2)) {
        if (rep?.replaced && state.fullPassOwed) armWaiter(ctx, 'owed');
        emit({ ok: true, command: 'answer', answered: 0, ...(rep?.replaced ? { waiterReplaced: true } : {}) }, ['No pending account pairs.', ...(rep?.replaced ? ['A waiter left by an older version of session-sync was replaced.'] : [])]);
        return 0;
      }
    } else {
      answerPairs(state, pend, answer, 'cli', ctx.now());
      saveState(ctx, state);
    }
    if (answer === 'no') { emit({ ok: true, command: 'answer', answered: pend.length, answer }, [`Recorded: not sharing (${pend.length} pair(s)). Change your mind with: accounts answer yes, or config accountLink.`]); return 0; }
    const app = appState({ ctx, probeProcesses: true });
    if (app.fullAllowed) {
      const res = await link(ctx, { log });
      const sum = summarizePass(res, 'link');
      emit({ command: 'answer', answered: pend.length, answer, ...sum }, formatPass(sum));
      return res.ok ? 0 : 3;
    }
    const w = armWaiter(ctx, 'link');
    if (state.linked) claimRestartNotice(ctx, state, groupOf(state, listFolders(ctx.store)));   // told here, so the next session start does not say it again
    emit({ ok: true, command: 'answer', answered: pend.length, answer, waiter: w.action },
      [RESTART_LEAD_WAITER, `Recorded: sharing (${pend.length} pair(s)). Claude is running. The first link takes a backup, then links, and a notice says when it is done.`]);
    return 0;
  }

  if (sub === 'link') {
    const state = loadState(ctx);
    if (groupOf(state, listFolders(ctx.store)).length < 2) return refused('no-group', REASON('no-group'));
    const app = appState({ ctx, probeProcesses: true });
    if (!app.fullAllowed) {
      if (has('--now')) return refused('app-running', 'Quit Claude from the tray icon first (closing the window only hides it).');
      const w = armWaiter(ctx, 'link');
      // already linked: the waiter finishes what is owed after the next normal quit, and nothing asks for one
      if (!hook) emit({ ok: true, command: 'link', waiter: w.action }, state.linked ? ['The accounts are already linked. Anything still owed runs by itself after your next normal quit of Claude.'] : [RESTART_LEAD_WAITER, 'Claude is running; closing the window only hides it.']);
      return 0;
    }
    const res = await link(ctx, { app, log });
    printPass(res, 'link');
    return res.ok ? 0 : 3;
  }

  if (sub === 'rectify') {
    if (hook) {
      // a stamp written by the SessionStart step already debounces; a second guard for direct runs
      if (stampRecent(accPath(ctx, 'hook-rectify-run.stamp'), HOOK_DEBOUNCE_MS)) return 0;
      writeStamp(accPath(ctx, 'hook-rectify-run.stamp'));
    }
    if (has('--dry-run')) {
      // 0.5.16: the rectify pass on a clone of the state, no lock and no writes; prints what it would change
      const state = loadState(ctx);
      if (!state.linked) return refused('not-linked', REASON('not-linked'));
      const rec = dryRectify(ctx, { state });
      const dry = rec.dry ?? [];
      const ops = (op) => dry.filter((d) => d.op === op);
      const facts = {
        ok: !rec.skipped, command: 'rectify', dryRun: true, skipped: rec.skipped ?? null,
        wouldUpdate: ops('relink').map((d) => ({ id: d.id, folder: d.folder, from: d.from })),
        wouldAdd: ops('add').map((d) => ({ id: d.id, folder: d.folder })),
        wouldDelete: ops('delete').map((d) => d.id),
        wouldResurrect: ops('resurrect').map((d) => d.id),
        wouldBackup: ops('relink').filter((d) => d.backup).map((d) => ({ id: d.id, folder: d.folder })),
        wouldRewriteNewer: ops('relink').filter((d) => d.newerThanWinner).map((d) => ({ id: d.id, folder: d.folder })),
        conflicts: (rec.conflicts ?? []).map((c) => ({ id: c.id, winner: c.winner, losers: c.losers })),
        holdsReset: rec.holdsReset ?? 0, holdsResetDeferred: rec.holdsResetDeferred ?? null,
      };
      emit(facts, [
        `Dry run, nothing was written: ${facts.wouldUpdate.length} frozen copy(ies) would be updated, ${facts.wouldBackup.length} backup(s) made, ${facts.wouldAdd.length} added, ${facts.wouldDelete.length} deleted, ${facts.wouldResurrect.length} resurrected.`,
        `${facts.wouldRewriteNewer.length} copy(ies) newer than the winner would be rewritten; ${facts.conflicts.length} conflict(s); ${facts.holdsReset} hold(s) reset.`,
      ]);
      return facts.ok ? 0 : 3;
    }
    const res = await accountsPass(ctx, 'rectify');
    if (res.skipped === 'not-linked') return refused('not-linked', REASON('not-linked'));
    const sum = summarizePass(res, res.kind === 'live' ? 'live' : 'full');
    if (hook) return 0;
    // a manual run includes the remote check
    // (`--no-remote` skips it: `accounts ready` runs the takeover child this way to stay inside its 2-minute budget)
    const remote = has('--no-remote') ? { checked: false, reason: 'skipped (--no-remote)' } : await accountsRemoteCheck(ctx);
    emit({ command: 'rectify', ...sum, remoteCheck: remote },
      [...formatPass(sum), remote.checked ? `Remote: ${remote.ids} record(s), ${remote.duplicates} duplicate(s)${remote.neverPushed ? ' (nothing has been pushed yet)' : ''}.` : `Remote check not run: ${remote.reason}.`]);
    return sum.ok || sum.skipped ? 0 : 3;
  }

  if (sub === 'unlink') {
    const state = loadState(ctx);
    if (!state.linked) return refused('not-linked', REASON('not-linked'));
    const app = appState({ ctx, probeProcesses: true });
    if (!app.fullAllowed) {
      if (!has('--when-app-exits')) return refused('app-running', 'Quit Claude from the tray icon first, or run: accounts unlink --when-app-exits');
      const w = armWaiter(ctx, 'unlink');
      emit({ ok: true, command: 'unlink', waiter: w.action }, ['Claude is running. The unlink runs as soon as you quit it from the tray icon or app menu; closing the window only hides it.']);
      return 0;
    }
    const res = await unlink(ctx, { app });
    printPass(res, 'unlink');
    return res.ok ? 0 : 3;
  }

  if (sub === 'rollback') {
    const state = loadState(ctx);
    // state.backupId is always the pre-link backup (a 'gained' safety copy never replaces it, see pass.mjs)
    const script = state.backupId ? accPath(ctx, 'backup', state.backupId, 'rollback.mjs') : null;
    if (!script || !existsSync(script)) {
      // a marker with no backup: the rollback had already written its state and only the marker was left behind
      if (rollbackActive(ctx)) { try { unlinkSync(rollbackMarkerFile(ctx)); } catch { /* none */ } }
    }
    if (!script || !existsSync(script)) return refused('no-backup', 'There is no backup to roll back to (none was taken, or it was already rolled back).');
    const pass = args.filter((a) => a === '--exact' || a === '--dry-run' || a === '--json');
    const r = spawnSync(process.execPath, [script, ...pass], { windowsHide: true, stdio: 'inherit' });
    return r.status ?? 1;
  }

  if (sub === 'go-live') return goLiveCommand(ctx, args);

  // the file-side steps of the random-Remote-Control-name repair for one session (the skill drives the app-side steps)
  if (sub === 'rc-repair') {
    const idArg = args.find((a) => !a.startsWith('--'));
    if (!idArg) { console.error('Usage: accounts rc-repair <localSessionId|cliSessionId> [--stop-cli | --at-turn-end] [--dry-run] [--force] [--verify] [--json]'); return 2; }
    const r = await rcRepair(ctx, { id: idArg, stopCli: has('--stop-cli'), dryRun: has('--dry-run'), force: has('--force'), verify: has('--verify'), atTurnEnd: has('--at-turn-end') && !has('--dry-run') && !has('--verify'), platform: platform(), log });
    const { text, ...facts } = r;
    emit({ command: 'rc-repair', ...facts, text }, [text]);
    return r.ok ? 0 : (r.status === 'verify-failed' ? 1 : 3);
  }

  // 0.5.10: the live relink by hand for every stale link of the signed-in account (accounts rc-sweep [--before <iso>] [--dry-run] [--json])
  if (sub === 'rc-sweep') return rcSweepCommand(ctx, args);

  // 0.13.0: the trim of bookkeeping rows in very long chats (accounts rc-trim [--dry-run] [--id <id>] [--json])
  if (sub === 'rc-trim') return rcTrimCommand(ctx, args);

  // 0.5.14: scheduled tasks whose connector is not connected on the account the app switched to (accounts connector-check [--since <iso>] [--json] [--dry-run])
  if (sub === 'connector-check') return connectorCheckCommand(ctx, args);

  // 0.5.21: the captured connector set of each account, and the waivers that let a switch go with a connector missing
  if (sub === 'connectors') return connectorsCommand(ctx, args);
  if (sub === 'connector-add-web') return connectorAddWebCommand(ctx, args);
  if (sub === 'cli-profile') return cliProfileCommand(ctx, args);
  if (sub === 'cli-identity') return await cliIdentityCommand(ctx, args.slice(0));
  if (sub === 'rc-identity') return await rcIdentityCommand(ctx, args);
  if (sub === 'connector-waive') return connectorWaiveCommand(ctx, args);
  if (sub === 'connector-approve') return connectorApproveCommand(ctx, args);
  if (sub === 'connector-stale') return connectorStaleCommand(ctx, args);
  if (sub === 'after-switch') return await afterSwitchCommand(ctx, args);
  if (sub === 'bus-failures') return busFailuresCommand(ctx, args);
  if (sub === 'plugins') { const r = await pluginsCommand(ctx, args, {}); emit(r.json, r.lines); return r.code; }   // 0.5.27: plugin mirror (accounts plugins [mirror [--dry-run] | restore <plugin> [--account <id>]])
  if (sub === 'local-entry') return await localEntryCommand(ctx, args);

  // 0.5.10: the helper the Stop hook starts (rc-turn-end): waits about 2 s, stops that session's CLI, clears its stale link, deletes the request.
  if (sub === 'rc-turn-end-run') {
    const r = await runTurnEnd(ctx, { cliSessionId: args[0], platform: platform(), log });
    return r.ran ? 0 : 1;
  }

  // sessions started from claude.ai under another account: detach their spawn record (the app must be stopped), or --dry-run to look
  if (sub === 'rc-spawn-fix') return spawnFixCommand(ctx, args);

  // Remote Control relink at Windows logon: the command the "session-sync RC restore" task runs, and its install and removal.
  if (sub === 'rc-restore') {
    const what = args.find((a) => !a.startsWith('--'));
    if (what === 'install-logon-task' || what === 'uninstall-logon-task') {
      const install = what === 'install-logon-task';
      // an explicit install or removal is the user's choice: it is kept in rcRestore.logonTask, or the next session start would undo a removal
      try { saveConfig({ rcRestore: { logonTask: install } }); } catch { /* the task itself matters more */ }
      const r = install ? installLogonTask() : uninstallLogonTask();
      log(`rc-restore: ${what}: ${r.action}${r.ok ? '' : ` FAILED ${r.error}`}`);
      emit({ command: 'rc-restore', ...r }, [r.ok ? (r.action === 'skipped' ? 'Nothing to do: the logon task is Windows only.' : `Logon task "session-sync RC restore": ${r.action}${install ? '' : ' (rcRestore.logonTask is now false, so a session start does not put it back)'}.`) : `Logon task failed: ${r.error}`]);
      return r.ok ? 0 : 1;
    }
    // a manual sweep of the live relink: every non-archived session of the signed-in account whose CLI is not running and whose link is stale
    if (!what && has('--live')) return liveRelinkCommand(ctx, args);
    if (what || !has('--if-app-stopped')) {
      console.error('Usage: accounts rc-restore --if-app-stopped | install-logon-task | uninstall-logon-task | --live [--all] [--dry-run] [--json]');
      return 2;
    }
    const r = await rcLogonStep(ctx, { settings: rcRestoreNow(), platform: platform(), log });
    if (r.ran && r.res) emit({ ok: true, command: 'rc-restore', ran: true, relinked: r.res.relinked, status: r.res.status, ...(r.spawn?.fixed?.length ? { spawnFixed: r.spawn.fixed.length } : {}) }, [`Remote Control relink: ${r.res.relinked} relinked (${r.res.status}).`]);
    else if (r.ran && r.spawn) emit({ ok: true, command: 'rc-restore', ran: true, spawnFixed: r.spawn.fixed.length }, [`Remote Control: ${r.spawn.fixed.length} session(s) started from claude.ai under another account fixed.`]);
    return 0;   // nothing owed, the app running, or an unknown state all end quietly: the task retries at the next logon
  }

  // hidden: the helper the SessionStart hook starts (detached, hidden). Only the two long-lived entries may be launched.
  if (sub === 'launch-detached') {
    const ok = args[0] === 'accounts' && (args[1] === 'wait' || args[1] === 'golive-run' || (args[1] === 'rectify' && args.length === 3 && args[2] === '--from-hook') || (args[1] === 'rc-turn-end-run' && /^[0-9a-f-]{36}$/i.test(args[2] ?? '')));
    const r = ok ? launchDetached(args, { ctx }) : { ok: false, method: 'none', error: 'not a launchable command' };
    log(`accounts launch-detached ${args.slice(1, 2).join('')}: ${r.method}${r.ok ? ` pid ${r.pid ?? '?'}` : ` failed (${r.error})`}`);
    return r.ok ? 0 : 1;
  }

  if (sub === 'golive-run') {
    const out = await runGoLive(ctx, goLiveDeps());
    log(`accounts go-live runner: ${out.exit}${out.status ? ` (${out.status})` : ''}`);
    return 0;
  }

  if (sub === 'wait') {
    const i = args.indexOf('--reason');
    // ui (S4): every pass that runs with Claude closed shows a tray icon and balloons (a notification on macOS and Linux); config progressIcon turns it off
    const ui = createProgressUi({ enabled: loadConfig().progressIcon !== false, routineQuiet: loadConfig().notifyMode === 'needs-you' });
    const out = await runWaiter(ctx, { reason: i >= 0 ? args[i + 1] : 'deferred', watch: true, notify: accountsToast, log, ui, logFile: LOG, rcRestore: rcRestoreNow, rcTrim: () => (platform() === 'win32' ? loadConfig().rcTrim : { enabled: false }), cliIdentityAlign: () => loadConfig().cliIdentity?.align !== false, rcIdentity: () => (platform() === 'win32' ? rcIdentitySettings(loadConfig()) : { enabled: false }) });
    log(`accounts waiter: ${out.exit}${out.report ? ` (${out.report.op} ${out.report.ok ? 'ok' : out.report.error ?? out.report.reason ?? 'not ok'})` : ''}`);
    return 0;
  }

  console.error('Usage: accounts status [--all] [--remote] [--live] [--json] | answer yes|no | go-live [--yes] [--no-relaunch] [--quit-app] [--json] | ready [--to <acct>] [--live] [--checkpoint] [--no-fix] [--no-hold] [--json] | link [--now] | rectify [--no-remote] | unlink [--when-app-exits] | rollback [--exact] [--dry-run] | rc-restore --if-app-stopped|install-logon-task|uninstall-logon-task | rc-sweep [--before <iso>] [--dry-run] [--json] | rc-trim [--dry-run] [--id <id>] [--json] | rc-repair <id> [--stop-cli | --at-turn-end] | rc-identity [--to <acct>] [--apply] [--days <n>] [--json] | rc-spawn-fix [--dry-run] [--json] | connector-check [--since <iso>] [--dry-run] [--json] [--background] | connectors [--json] [--backfill] | connectors --restore-plan [--to <acct>] [--json] | connector-add-web <name> [--to <acct>] [--json] | connector-add-web --all [--to <acct>] [--json] | cli-profile add <folder> | remove <folder> | list | check [--json] | cli-identity status | capture [--profile <folder>] | align [--dry-run] [--json] | after-switch [--apply] [--session <cliId>] [--done] [--json] | connector-stale [--days <n>] [--all] [--json] | bus-failures [--since <iso>] [--json] | plugins [--json] | plugins mirror [--dry-run] [--json] | plugins restore <plugin> [--account <id>] [--json] | local-entry add <name> <https url> | remove <name> | list | apply [--dry-run] | off | connector-waive <name|url> [--account <acct>] [--reason <text>] | --remove <name|url> [--account <acct>] | --list [--json] | connector-approve [--account <acct>] [--standing] [--org-name <name>] [--provider <name>=<email>] | --list | --remove [--provider <name>]');
  return 2;
}

function REASON(code) {
  return { 'no-group': 'No account pair has been answered yes. Run: accounts answer yes', 'not-linked': 'The accounts are not linked.' }[code] ?? code;
}

// ---- config: read, or set a key ------------------------------------------
// `config`                      -> print current settings as JSON
// `config remote gdrive:X/Y`    -> set where backups go
// `config enabled false`        -> pause syncing on this machine
if (cmd === 'config') {
  const key = process.argv[3];
  const value = process.argv.slice(4).join(' ');
  if (!key) { console.log(JSON.stringify(describeConfig(), null, 2)); process.exit(0); }

  if (key === 'remote') {
    const v = validateRemote(value);
    if (!v.ok) { console.error(v.error); process.exit(2); }
    saveConfig({ remote: v.value });
    log(`config: remote -> ${v.value}`);
    console.log(JSON.stringify({ ok: true, remote: v.value, warning: v.warning || null, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'enabled' || key === 'notifications' || key === 'progressIcon') {
    const on = /^(true|1|yes|on)$/i.test(value);
    saveConfig({ [key]: on });
    log(`config: ${key} -> ${on}`);
    console.log(JSON.stringify({ ok: true, [key]: on, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'notifyMode') {
    if (!['all', 'first-run', 'failures', 'needs-you'].includes(value)) {
      console.error(`"${value}" is not a valid notifyMode. Use: all, first-run, failures, needs-you.`);
      process.exit(2);
    }
    saveConfig({ notifyMode: value });
    log(`config: notifyMode -> ${value}`);
    console.log(JSON.stringify({ ok: true, notifyMode: value, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'senderName') {
    const v = String(value).trim();
    if (!v || v.length > 100) { console.error('senderName must be 1 to 100 characters: the name Windows alerts show.'); process.exit(2); }
    saveConfig({ senderName: v });
    log(`config: senderName -> ${v}`);
    console.log(JSON.stringify({ ok: true, senderName: v, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'senderIcon') {
    const v = String(value).trim();   // blank = the plugin's own icon
    if (v && !existsSync(v)) { console.error(`senderIcon: no file at "${v}". Give the path of an .ico or .png file, or "" for the plugin's own icon.`); process.exit(2); }
    saveConfig({ senderIcon: v });
    log(`config: senderIcon -> ${v || '(plugin icon)'}`);
    console.log(JSON.stringify({ ok: true, senderIcon: v, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'backupAlertHours') {
    const n = Number(value);
    if (value === '' || !Number.isFinite(n) || n < 1 || n > 720) { console.error(`"${value}" is not a valid backupAlertHours: use hours from 1 to 720.`); process.exit(2); }
    saveConfig({ backupAlertHours: n });
    log(`config: backupAlertHours -> ${n}`);
    console.log(JSON.stringify({ ok: true, backupAlertHours: n, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'remoteCheckMinutes') {
    const n = Number(value);
    if (value === '' || !Number.isFinite(n) || n < 0 || n > 1440) {
      console.error(`"${value}" is not a valid remoteCheckMinutes — use a number of minutes from 0 to 1440 (0 = every chat start checks on its own).`);
      process.exit(2);
    }
    saveConfig({ remoteCheckMinutes: n });
    log(`config: remoteCheckMinutes -> ${n}`);
    console.log(JSON.stringify({ ok: true, remoteCheckMinutes: n, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'debounceMinutes') {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) {
      console.error(`"${value}" is not a valid debounceMinutes — use a number of minutes >= 0 (0 disables it).`);
      process.exit(2);
    }
    saveConfig({ debounceMinutes: n });
    log(`config: debounceMinutes -> ${n}`);
    console.log(JSON.stringify({ ok: true, debounceMinutes: n, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'accountLink') {
    if (!ACCOUNT_LINK_MODES.includes(value)) {
      console.error(`"${value}" is not a valid accountLink. Use: ${ACCOUNT_LINK_MODES.join(', ')}.`);
      process.exit(2);
    }
    saveConfig({ accountLink: value });
    log(`config: accountLink -> ${value}`);
    console.log(JSON.stringify({ ok: true, accountLink: value, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'rcRestore.enabled' || key === 'rcRestore.wake' || key === 'rcRestore.quietReconnect' || key === 'rcRestore.logonTask') {
    const sub = key.split('.')[1];
    const on = /^(true|1|yes|on)$/i.test(value);
    saveConfig({ rcRestore: { [sub]: on } });
    log(`config: ${key} -> ${on}`);
    const facts = { ok: true, [key]: on, configFile: CONFIG_FILE };
    if (sub !== 'wake' && sub !== 'quietReconnect') {   // the logon task follows rcRestore.enabled and rcRestore.logonTask at once (Windows only; a no-op elsewhere)
      try {
        const t = ensureLogonTask({ settings: rcRestoreNow(), force: true });
        if (t.action !== 'skipped' && t.action !== 'none') { facts.logonTask = t.ok ? t.action : `failed: ${t.error}`; log(`config: logon task ${facts.logonTask}`); }
      } catch (e) { facts.logonTask = `failed: ${e?.message ?? e}`; }
    }
    console.log(JSON.stringify(facts, null, 2));
    process.exit(0);
  }
  if (key === 'artifactShare.enabled') {
    const on = /^(true|1|yes|on)$/i.test(value);
    saveConfig({ artifactShare: { enabled: on } });
    log(`config: ${key} -> ${on}`);
    console.log(JSON.stringify({ ok: true, [key]: on, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'artifactShare.email') {   // config artifactShare.email <account id or its first 8+ characters> <email>
    const [acct, mail] = value.split(/\s+/);
    if (!/^[0-9a-f-]{8,36}$/i.test(acct ?? '') || !/^[^\s@]+@[^\s@]+$/.test(mail ?? '')) {
      console.error('usage: config artifactShare.email <account id, or its first 8 or more characters> <email>');
      process.exit(2);
    }
    saveConfig({ artifactShare: { emails: { [acct.toLowerCase()]: mail } } });
    log(`config: artifactShare.email ${acct.slice(0, 8)} set`);
    console.log(JSON.stringify({ ok: true, 'artifactShare.email': { [acct.toLowerCase()]: mail }, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'crossOrg.prompt') {
    const v = String(value ?? '').trim().toLowerCase();
    if (!['warn', 'block', 'off'].includes(v)) { console.error('usage: config crossOrg.prompt <warn|block|off>'); process.exit(2); }
    saveConfig({ crossOrg: { prompt: v } });
    log(`config: crossOrg.prompt -> ${v}`);
    console.log(JSON.stringify({ ok: true, 'crossOrg.prompt': v, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'cliIdentity.align') {
    if (!/^(true|1|yes|on|false|0|no|off)$/i.test(String(value ?? ''))) { console.error('usage: config cliIdentity.align <true|false>   (a value is required)'); process.exit(2); }
    const on = /^(true|1|yes|on)$/i.test(value);
    saveConfig({ cliIdentity: { align: on } });
    log(`config: cliIdentity.align -> ${on}`);
    console.log(JSON.stringify({ ok: true, 'cliIdentity.align': on, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'rcIdentity.enabled') {
    if (!/^(true|1|yes|on|false|0|no|off)$/i.test(String(value ?? ''))) { console.error('usage: config rcIdentity.enabled <true|false>   (a value is required)'); process.exit(2); }
    const on = /^(true|1|yes|on)$/i.test(value);
    saveConfig({ rcIdentity: { enabled: on } });
    log(`config: rcIdentity.enabled -> ${on}`);
    console.log(JSON.stringify({ ok: true, 'rcIdentity.enabled': on, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'rcIdentity.days') {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 365) { console.error('usage: config rcIdentity.days <1-365>'); process.exit(2); }
    saveConfig({ rcIdentity: { days: n } });
    log(`config: rcIdentity.days -> ${n}`);
    console.log(JSON.stringify({ ok: true, 'rcIdentity.days': n, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'pluginMirror.enabled' || key === 'pluginMirror.catalog') {
    if (!/^(true|1|yes|on|false|0|no|off)$/i.test(String(value ?? ''))) { console.error(`usage: config ${key} <true|false>   (a value is required)`); process.exit(2); }
    const on = /^(true|1|yes|on)$/i.test(value);
    saveConfig({ pluginMirror: { [key.split('.')[1]]: on } });
    log(`config: ${key} -> ${on}`);
    console.log(JSON.stringify({ ok: true, [key]: on, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'connectorParity.enabled') {
    if (!/^(true|1|yes|on|false|0|no|off)$/i.test(String(value ?? ''))) { console.error('usage: config connectorParity.enabled <true|false>   (a value is required: leaving it out would turn the check off)'); process.exit(2); }
    const on = /^(true|1|yes|on)$/i.test(value);
    saveConfig({ connectorParity: { enabled: on } });
    log(`config: ${key} -> ${on}`);
    console.log(JSON.stringify({ ok: true, [key]: on, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'connectorParity.reconnectAfterSwitch') {
    if (!/^(true|1|yes|on|false|0|no|off)$/i.test(String(value ?? ''))) { console.error('usage: config connectorParity.reconnectAfterSwitch <true|false>'); process.exit(2); }
    const on = /^(true|1|yes|on)$/i.test(value);
    saveConfig({ connectorParity: { reconnectAfterSwitch: on } });
    log(`config: ${key} -> ${on}`);
    console.log(JSON.stringify({ ok: true, [key]: on, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'connectorParity.reconnectGate') {   // 0.11.0 (ADR 0002): evidence = tell a session only when the plugin sees a reason; always = the 0.10.2 behaviour
    const v = String(value ?? '').trim().toLowerCase();
    if (!['evidence', 'always'].includes(v)) { console.error('usage: config connectorParity.reconnectGate <evidence|always>'); process.exit(2); }
    saveConfig({ connectorParity: { reconnectGate: v } });
    log(`config: ${key} -> ${v}`);
    console.log(JSON.stringify({ ok: true, [key]: v, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'comments.quietMaxPollMin' || key === 'comments.batchAheadMin') {   // 0.11.0: the back-off ceiling of a never-commented artifact; how far ahead due sweeps are batched (0 = off)
    const lo = key === 'comments.batchAheadMin' ? 0 : 1;
    const max = key === 'comments.batchAheadMin' ? 240 : 1440;
    const n = Number(value);
    if (String(value).trim() === '' || !Number.isInteger(n) || n < lo || n > max) { console.error(`"${value}" is not a valid ${key}: use a whole number from ${lo} to ${max}.`); process.exit(2); }
    saveConfig({ comments: { [key.slice(9)]: n } });
    log(`config: ${key} -> ${n}`);
    console.log(JSON.stringify({ ok: true, [key]: n, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'connectorParity.staleDays') {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 90) { console.error(`"${value}" is not a valid connectorParity.staleDays: use a whole number of days from 1 to 90.`); process.exit(2); }
    saveConfig({ connectorParity: { staleDays: n } });
    log(`config: ${key} -> ${n}`);
    console.log(JSON.stringify({ ok: true, [key]: n, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'connectorParity.autoRestore') {   // 0.6.0: restore-connectors skips its ask once per switch (hard stops unchanged)
    if (!/^(true|1|yes|on|false|0|no|off)$/i.test(String(value ?? ''))) { console.error('usage: config connectorParity.autoRestore <true|false>'); process.exit(2); }
    const on = /^(true|1|yes|on)$/i.test(value);
    saveConfig({ connectorParity: { autoRestore: on } });
    log(`config: ${key} -> ${on}`);
    console.log(JSON.stringify({ ok: true, [key]: on, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'home.routing') {   // 0.6.0: false = legacy, every session is told what is waiting as before
    if (!/^(true|1|yes|on|false|0|no|off)$/i.test(String(value ?? ''))) { console.error('usage: config home.routing <true|false>'); process.exit(2); }
    const on = /^(true|1|yes|on)$/i.test(value);
    saveConfig({ home: { routing: on } });
    log(`config: ${key} -> ${on}`);
    console.log(JSON.stringify({ ok: true, [key]: on, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'home.pollSec' || key === 'home.waitMaxMin') {
    const max = key === 'home.pollSec' ? 600 : 1440;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > max) { console.error(`"${value}" is not a valid ${key}: use a whole number from 1 to ${max}.`); process.exit(2); }
    saveConfig({ home: { [key.slice(5)]: n } });
    log(`config: ${key} -> ${n}`);
    console.log(JSON.stringify({ ok: true, [key]: n, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'comments.relay') {   // 0.7.0: false = no registration of watch-refused artifacts, no comments-due item
    if (!/^(true|1|yes|on|false|0|no|off)$/i.test(String(value ?? ''))) { console.error('usage: config comments.relay <true|false>'); process.exit(2); }
    const on = /^(true|1|yes|on)$/i.test(value);
    saveConfig({ comments: { relay: on } });
    log(`config: ${key} -> ${on}`);
    console.log(JSON.stringify({ ok: true, [key]: on, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'comments.pollMin' || key === 'comments.maxPollMin') {
    const max = key === 'comments.pollMin' ? 240 : 1440;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > max) { console.error(`"${value}" is not a valid ${key}: use a whole number from 1 to ${max}.`); process.exit(2); }
    saveConfig({ comments: { [key.slice(9)]: n } });
    log(`config: ${key} -> ${n}`);
    console.log(JSON.stringify({ ok: true, [key]: n, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'fixerHold.enabled') {   // 0.12.0: false = accounts ready sets no hold on the auto-fixer
    if (!/^(true|1|yes|on|false|0|no|off)$/i.test(String(value ?? ''))) { console.error('usage: config fixerHold.enabled <true|false>'); process.exit(2); }
    const on = /^(true|1|yes|on)$/i.test(value);
    saveConfig({ fixerHold: { enabled: on } });
    log(`config: ${key} -> ${on}`);
    console.log(JSON.stringify({ ok: true, [key]: on, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'fixerHold.minutes') {
    const n = Number(value);
    if (!String(value ?? '').trim() || !Number.isInteger(n) || n < 1 || n > 1440) { console.error(`"${value}" is not a valid fixerHold.minutes: use a whole number from 1 to 1440.`); process.exit(2); }
    saveConfig({ fixerHold: { minutes: n } });
    log(`config: ${key} -> ${n}`);
    console.log(JSON.stringify({ ok: true, [key]: n, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'rcTrim.enabled') {   // 0.13.0: true = the waiter trims bookkeeping rows of very long chats (off by default)
    if (!/^(true|1|yes|on|false|0|no|off)$/i.test(String(value ?? ''))) { console.error('usage: config rcTrim.enabled <true|false>'); process.exit(2); }
    const on = /^(true|1|yes|on)$/i.test(value);
    saveConfig({ rcTrim: { enabled: on } });
    log(`config: ${key} -> ${on}`);
    console.log(JSON.stringify({ ok: true, [key]: on, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'rcTrim.rows') {
    const n = Number(value);
    if (!String(value ?? '').trim() || !Number.isInteger(n) || n < 50000 || n > 99000) { console.error(`"${value}" is not a valid rcTrim.rows: use a whole number from 50000 to 99000.`); process.exit(2); }
    saveConfig({ rcTrim: { rows: n } });
    log(`config: ${key} -> ${n}`);
    console.log(JSON.stringify({ ok: true, [key]: n, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'connectorParity.busUrls') {   // config connectorParity.busUrls <https url> [<https url> ...]
    const urls = value.split(/[\s,]+/).filter(Boolean);
    if (!urls.length || !urls.every((u) => /^https:\/\/\S+$/i.test(u))) { console.error('usage: config connectorParity.busUrls <https URL> [<https URL> ...]'); process.exit(2); }
    saveConfig({ connectorParity: { busUrls: urls } });
    log(`config: ${key} set (${urls.length})`);
    console.log(JSON.stringify({ ok: true, [key]: urls, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'rcRestore.liveRelink') {
    if (!LIVE_RELINK_MODES.includes(value)) {
      console.error(`"${value}" is not a valid rcRestore.liveRelink: use ${LIVE_RELINK_MODES.join(' or ')}.`);
      process.exit(2);
    }
    saveConfig({ rcRestore: { liveRelink: value } });
    log(`config: rcRestore.liveRelink -> ${value}`);
    console.log(JSON.stringify({ ok: true, 'rcRestore.liveRelink': value, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'rcRestore.spawnFix') {
    if (!SPAWN_FIX_MODES.includes(value)) {
      console.error(`"${value}" is not a valid rcRestore.spawnFix: use ${SPAWN_FIX_MODES.join(' or ')}.`);
      process.exit(2);
    }
    saveConfig({ rcRestore: { spawnFix: value } });
    log(`config: rcRestore.spawnFix -> ${value}`);
    console.log(JSON.stringify({ ok: true, 'rcRestore.spawnFix': value, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'rcRestore.wakeMax') {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 60) {
      console.error(`"${value}" is not a valid rcRestore.wakeMax: use a whole number of sessions from 1 to 60.`);
      process.exit(2);
    }
    saveConfig({ rcRestore: { wakeMax: n } });
    log(`config: rcRestore.wakeMax -> ${n}`);
    console.log(JSON.stringify({ ok: true, 'rcRestore.wakeMax': n, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  if (key === 'rcRestore.days') {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 90) {
      console.error(`"${value}" is not a valid rcRestore.days: use a whole number of days from 1 to 90.`);
      process.exit(2);
    }
    saveConfig({ rcRestore: { days: n } });
    log(`config: rcRestore.days -> ${n}`);
    console.log(JSON.stringify({ ok: true, 'rcRestore.days': n, configFile: CONFIG_FILE }, null, 2));
    process.exit(0);
  }
  console.error('unknown setting "' + key + '". Valid: remote, enabled, notifications, notifyMode, senderName, senderIcon, backupAlertHours, debounceMinutes, remoteCheckMinutes, accountLink, progressIcon, rcRestore.enabled, rcRestore.days, rcRestore.wake, rcRestore.quietReconnect, rcRestore.wakeMax, rcRestore.liveRelink, rcRestore.spawnFix, rcRestore.logonTask, artifactShare.enabled, artifactShare.email, connectorParity.enabled, connectorParity.reconnectAfterSwitch, connectorParity.reconnectGate, connectorParity.staleDays, connectorParity.busUrls, connectorParity.autoRestore, home.routing, home.pollSec, home.waitMaxMin, comments.relay, comments.pollMin, comments.maxPollMin, comments.quietMaxPollMin, comments.batchAheadMin, fixerHold.enabled, fixerHold.minutes, rcTrim.enabled, rcTrim.rows, pluginMirror.enabled, pluginMirror.catalog, crossOrg.prompt, cliIdentity.align, rcIdentity.enabled, rcIdentity.days');
  process.exit(2);
}

// `artifacts ...`: the queue of new artifacts to invite to the other linked account (artifacts.mjs). Used by the share-artifacts skill.
// Needs neither rclone nor `enabled`; prints plain lines, or one JSON object with --json.
if (cmd === 'artifacts') {
  const withInvited = process.argv.includes('--with-invited');
  const byUser = process.argv.includes('--by-user');
  const args = process.argv.slice(3).filter((a) => a !== '--json' && a !== '--with-invited' && a !== '--by-user');
  const sub = args[0] || 'list';
  const flag = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
  const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
  const out = (obj, text) => { console.log(jsonOut ? JSON.stringify(obj, null, 2) : text); };
  const idOf = (s) => { const m = /artifact\/([A-Za-z0-9_-]{6,64})/.exec(String(s ?? '')); return m ? m[1] : String(s ?? ''); };
  const line = (e) => `${e.id}  ${e.status}${e.reason ? `(${e.reason})` : ''}${e.needsUser ? ' [needs your word: no more reminders]' : ''}  owner ${e.ownerAccount ? e.ownerAccount.slice(0, 8) : 'unknown'}  ${e.title ?? '(untitled)'}  ${e.url}${e.inviteLink ? `  invite ${e.inviteLink}` : ''}`;
  try {
    const A = await import('./artifacts.mjs');
    const cfg = loadConfig();
    const emails = cfg.artifactShare.emails;
    if (sub === 'pending' || sub === 'list') {
      const entries = A.readEntries(A.QUEUE_DIR);
      const share = A.readShareState(A.QUEUE_DIR);
      const shown = (sub === 'pending' ? (withInvited ? entries.filter((e) => e.status === 'pending' || e.status === 'invited') : entries.filter((e) => e.status === 'pending' || (e.status === 'invited' && A.isParked(e)))) : entries).map((e) => ({
        ...e, needsUser: (e.status === 'pending' || e.status === 'invited') && A.isParked(e), ownerEmail: A.emailOf(emails, e.ownerAccount), receiverEmail: A.receiverEmail(emails, e.ownerAccount),
        driveable: A.driveableOwner(e.ownerAccount, emails, share),
      }));
      const active = sub === 'pending' ? await A.activeAccount() : null;
      // From a session running as the app's account: `reachable` is the account half only (null when the account cannot be read: unknown, probe it); `backoff` lists browsers a run reported unavailable less than 30 minutes ago, which gates the automatic trigger, not a run the user asked for.
      const reachable = active ? Object.fromEntries(Object.entries(share.browsers).map(([k, b]) => [k, A.browserReachableFrom(b, active)])) : null;
      const backoff = Object.fromEntries(Object.entries(share.browsers).filter(([, b]) => Date.now() - Date.parse(b.unavailableAt ?? '') < A.BACKOFF_MS).map(([k, b]) => [k, b.unavailableAt]));
      const head = { enabled: cfg.artifactShare.enabled, linked: A.featureOn({ artifactShare: { enabled: true } }), browsers: share.browsers, reachable, backoff, emails, activeAccount: active, activeEmail: A.emailOf(emails, active) };
      out({ ok: true, ...head, entries: shown }, shown.length ? shown.map(line).join('\n') : (sub === 'pending' ? 'nothing pending' : 'the queue is empty'));
      process.exit(0);
    }
    if (sub === 'mark') {
      const [, rawId, status] = positional;
      if (!rawId || !A.STATUSES.includes(status)) { console.error(`usage: artifacts mark <id> ${A.STATUSES.join('|')} [--link <invitation link>] [--reason <text>]`); process.exit(2); }
      if (byUser && status !== 'done') { console.error('--by-user goes with done: artifacts mark <id> done --by-user (the user said they accepted it)'); process.exit(2); }
      const r = A.markEntry(A.QUEUE_DIR, idOf(rawId), status, { link: flag('link'), reason: byUser ? 'accepted by user' : flag('reason') });
      if (!r.ok) { console.error(r.reason); process.exit(1); }
      log(`artifacts: ${r.entry.id} -> ${status}`);
      out({ ok: true, entry: r.entry }, line(r.entry));
      process.exit(0);
    }
    if (sub === 'forget') {
      if (!positional[1]) { console.error('usage: artifacts forget <id>'); process.exit(2); }
      const ok = A.forgetEntry(A.QUEUE_DIR, idOf(positional[1]));
      out({ ok }, ok ? 'forgotten' : 'not in the queue');
      process.exit(ok ? 0 : 1);
    }
    if (sub === 'pane') {   // record the account a driveable browser is signed in to: artifacts pane <email> [--browser <name>] [--account <id>]
      if (!positional[1]) { console.error('usage: artifacts pane <email> [--browser <name>] [--account <account id>]'); process.exit(2); }
      const name = flag('browser') ?? 'pane';
      // Claude in Chrome (any browser but the pane) is reachable only from sessions of the account its extension is connected to; unless
      // told, that is taken to be the configured account whose email this browser is signed in as. The pane is reachable from any account.
      const account = flag('account') ?? (name === 'pane' || A.readShareState(A.QUEUE_DIR).browsers[name]?.account ? undefined : A.accountOfEmail(emails, positional[1]) ?? undefined);
      const s = A.recordBrowser(A.QUEUE_DIR, name, positional[1], { account });
      out({ ok: true, browsers: s.browsers }, `recorded ${name}: ${positional[1]}${s.browsers[name].account ? ` (reachable from sessions of account ${s.browsers[name].account.slice(0, 8)})` : ''}`);
      process.exit(0);
    }
    if (sub === 'chrome-unavailable') {   // a run found Chrome not connected: the wake leaves its work alone for 30 minutes (--browser <name> for another browser)
      const name = flag('browser') ?? 'chrome';
      // A session of the other account cannot see that Chrome at all, so an empty list there says nothing: refuse to record it.
      const reg = A.readShareState(A.QUEUE_DIR).browsers[name];
      const active = reg?.account ? await A.activeAccount() : null;
      if (reg?.account && active && !A.browserReachableFrom(reg, active)) {
        console.error(`not recorded: ${name} is reachable only from sessions of account ${reg.account.slice(0, 8)}, this session runs as ${active.slice(0, 8)}`);
        process.exit(1);
      }
      const r = A.markBrowserUnavailable(A.QUEUE_DIR, name);
      if (!r.ok) { console.error(r.reason); process.exit(1); }
      out({ ok: true, browsers: r.browsers }, `recorded: ${name} unavailable, no new trigger for its work for 30 minutes`);
      process.exit(0);
    }
    console.error('usage: artifacts pending|list [--json] [--with-invited] | mark <id> <status> [--link L] [--reason R] | mark <id> done --by-user | forget <id> | pane <email> [--browser name] [--account id] | chrome-unavailable [--browser name]');
    process.exit(2);
  } catch (e) {
    log(`artifacts ${sub} failed: ${e?.message || e}`);
    console.error(`artifacts ${sub} failed: ${e?.message || e}`);
    process.exit(1);
  }
}

// The UserPromptSubmit hook (0.5.4): the first real prompt of an interactive session after a restart of the Claude app gets a one-time
// instruction to wake the other sessions (Remote Control). Independent of rclone and `enabled`; never throws, never blocks the prompt.
if (cmd === 'rc-wake') {
  try {
    let input = {};
    try { if (!process.stdin.isTTY) input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { /* no input */ }
    const settings = rcRestoreNow();
    const prompt = String(input.prompt ?? '').trim();
    let woke = false;
    // 0.10.0: a Remote Control reconnect message neither claims the restart nor starts the look; it is blocked when the chat has nothing to resume
    if (isReconnectPrompt(prompt)) {
      const qc = makeCtx();
      const appStart = lockStartedAtMs(qc);
      const q = reconnectDecision({ prompt, transcript: typeof input.transcript_path === 'string' ? input.transcript_path : '', enabled: settings.enabled && settings.quietReconnect !== false, sinceMs: previousAppStartMs(qc.acc, appStart) });
      const who = String(input.session_id ?? '').slice(0, 8);
      if (q.block) { log(`rc-quiet: reconnect message blocked in session ${who}`); writeStdout(`${JSON.stringify(blockOutput())}\n`); }
      else log(`rc-quiet: reconnect message let through (${q.why}) in session ${who}`);
      process.exit(0);
    }
    if (settings.enabled && settings.wake && input.session_id && prompt && !prompt.startsWith('/')) {
      // the prompt that claims the restart also clears the stale links of the sessions that have no CLI yet (liveRelink), before the instruction goes out
      const d = await wakeWithRelink(makeCtx(), { settings, sessionId: String(input.session_id), log, cimTimeoutMs: 6000, rcIdentity: rcIdentitySettings(loadConfig()) });
      if (d.act) {
        woke = true;
        log(`rc-wake: instruction given to session ${String(input.session_id).slice(0, 8)}${d.relinkOwed ? `; relink owed for ${d.relinkOwed} session(s), the user is asked to quit Claude once from the tray icon` : ''}`);
        writeStdout(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: d.text } })}\n`);
      }
    }
    // 0.5.9: a session started from claude.ai or the phone under the other account is only reported here (the app runs; the repair waits
    // for a quit or a switch). Throttled to one pass per 10 minutes, independent of `rcRestore.enabled`, never writes a record. Not on the prompt
    // that gave the wake instruction (that one already spends most of the hook's time on the process listings).
    if (!woke && input.session_id && prompt && !prompt.startsWith('/')) spawnLook(makeCtx(), { log, settings });
  } catch (e) { log(`rc-wake failed: ${e?.message || e}`); }
  process.exit(0);
}

// The Stop hook (0.5.10): when the session that just finished its turn has a queued `accounts rc-repair <id> --at-turn-end`, start the
// helper that stops its CLI and clears the stale link (rcrepair.mjs). With no request (every turn) it is one stat and an exit. Independent of
// rclone and `enabled`; never throws, never blocks or fails a turn, prints nothing.
if (cmd === 'rc-turn-end') {
  try {
    let input = {};
    try { if (!process.stdin.isTTY) input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { /* no input */ }
    const ctx = makeCtx();
    if (ctx.store) turnEndHook(ctx, input, { log });
  } catch (e) { try { log(`rc-turn-end failed: ${e?.message || e}`); } catch { /* ignore */ } }
  process.exit(0);
}

// The UserPromptSubmit relay of the home chat (0.6.0) is lib/home-hook.mjs, its own small entry point (not this file: it runs on every prompt of every session).

// `home <set|show|clear|check|ack|report|wait>` (0.6.0): the one session-sync chat of this machine. Needs neither rclone nor `enabled`;
// `wait` runs for minutes, the rest returns at once. Usage: see HOME_USAGE in home/cmd.mjs (printed on an unknown subcommand).
if (cmd === 'home') {
  let code = 0;
  try {
    code = await homeCommand(process.argv[3] || 'show', process.argv.slice(4), { ctx: makeCtx(), cfg: loadConfig(), log, deps: { takeLinkAsk: homeTakeLinkAsk, takeRestart: homeTakeRestart } });
  } catch (e) {
    log(`home ${process.argv[3]} failed: ${e?.stack || e}`);
    console.error(`home ${process.argv[3]} failed: ${e?.message || e}`);
    code = 1;
  }
  process.exit(code);
}

// `comments <watch|unwatch|list|seen>` (0.7.0): the cross-org comment relay registry. Needs neither rclone nor `enabled`. Usage: COMMENTS_USAGE in home/comments-cmd.mjs.
if (cmd === 'comments') {
  let code = 0;
  try {
    code = await commentsCommand(process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : 'list', process.argv.slice(process.argv[3] && !process.argv[3].startsWith('--') ? 4 : 3), { ctx: makeCtx(), cfg: loadConfig(), log });
  } catch (e) {
    log(`comments ${process.argv[3]} failed: ${e?.stack || e}`);
    console.error(`comments ${process.argv[3]} failed: ${e?.message || e}`);
    code = 1;
  }
  process.exit(code);
}

// `accounts ...` never needs rclone or `enabled`, so it is dispatched before those checks.
if (cmd === 'accounts') {
  const sub = process.argv[3] || 'status';
  let code = 0;
  try {
    code = await accountsCommand(sub, process.argv.slice(4));
  } catch (e) {
    log(`accounts ${sub} failed: ${e?.stack || e}`);
    if (!fromHook) console.error(`accounts ${sub} failed: ${e?.message || e}`);
    code = fromHook ? 0 : 1;
  }
  process.exit(fromHook ? 0 : code);
}

// The SessionStart hook runs the account step first, before the `enabled` and rclone
// checks below (a machine can link accounts with no remote). It never throws.
if (cmd === 'auto-pull' && fromHook) {
  try { await accountsHookStep(); } catch (e) { log(`accounts hook step failed: ${e?.message || e}`); }
}

// Paused on this machine? Do nothing, quietly — this is a deliberate choice,
// not a fault, so it must not notify or warn.
if (CFG.enabled === false && (cmd === 'push' || cmd === 'pull' || cmd === 'auto-pull')) {
  log(`${cmd}: skipped — syncing is disabled on this machine (config.enabled=false)`);
  process.exit(0);
}

// Sync commands are pointless without a working rclone + remote. Check once,
// up front, so the failure is a clear message rather than a stack trace.
if (cmd === 'push' || cmd === 'pull' || cmd === 'auto-pull') {
  const p = preflight(REMOTE);
  if (!p.rclone) { remindSetupOnce('rclone is not installed.', 'rclone'); process.exit(0); }
  if (!p.remoteConfigured) { remindSetupOnce(`No rclone remote matching "${REMOTE}".`, 'remote'); process.exit(0); }
  // Configured again after a lapse — allow a future reminder.
  try { if (existsSync(SETUP_NAGGED)) unlinkSync(SETUP_NAGGED); } catch {}
  ensureWindowsSenderRegistered();
}

try {
  if (cmd === 'status') {
    const p = preflight(REMOTE);
    // Files the last push left for the next pass because they were being written (names capped).
    const d = readDeferredFiles(join(STATE_DIR, 'deferred-files.json'));
    if (d?.count) p.deferredFiles = { at: d.at, count: d.count, byReason: d.byReason, names: (Array.isArray(d.files) ? d.files : []).slice(0, 20).map((f) => `${f.label}/${f.path}`) };
    console.log(JSON.stringify(p, null, 2));
    process.exit(p.ready ? 0 : 1);
  }

  if (cmd === 'push') {
    // The background worker for an already-recorded request. Runs the real
    // push after the debounce window lapses, retrying on lock contention.
    if (isDeferredWorker) {
      await deferredPushWorker();
      process.exit(0);
    }

    // A hook-triggered push RECORDS a request and hands off to a detached
    // background worker, so it survives the hook's own timeout and the
    // conversation process tree tearing down (see spawnDetachedSelf's doc
    // comment). The debounce shifts WHEN that worker runs; it never cancels
    // the request. Rapid repeat requests coalesce onto the one live worker,
    // so N conversations ending together still cost exactly one push — and
    // the last of them is still the one that gets pushed. See defer.mjs.
    //
    // A manual run keeps running synchronously so its caller gets a real
    // result — the sync skill and `--strict` both depend on that.
    if (fromHook) {
      const last = readStamp(LAST_PUSH);
      const runAt = Math.max(Date.now(), (last ?? 0) + DEBOUNCE_MS);
      const r = requestDeferred(DEFER_FILE, {
        runAt,
        spawnWorker: () => spawnDetachedSelf(['push', '--deferred']),
      });
      const inS = Math.max(0, Math.round((r.runAt - Date.now()) / 1000));
      log(`push -> ${REMOTE} (${r.action}: deferred worker pid ${r.pid} runs in ~${inS}s${
        inS > 0 ? ` — debounce ${CFG.debounceMinutes} min` : ''})`);
      process.exit(0);
    }
    // Hooks fire per conversation; several ending together would otherwise race.
    const lock = acquireLock(LOCK_FILE);
    if (!lock.acquired) { log(`push skipped — ${lock.reason}`); process.exit(0); }
    // NOT try/finally: process.exit() does not run finally blocks, which leaked
    // the lock file on every run. 'exit' fires on explicit exit too.
    process.on('exit', () => lock.release());
    log(`push -> ${REMOTE}`);
    await accountsSync('push');
    const r = await push(REMOTE, { quiet, onLog: log, notifyMode: CFG.notifyMode, backupAlertAfterHours: CFG.backupAlertHours });
    if (r.ok) { ensureState(); writeFileSync(LAST_PUSH, new Date().toISOString()); await accountsDailyRemoteCheck(); }
    log(`push ${r.ok ? 'ok' : 'FAILED'} (${r.mins} min)${r.deferred?.length ? `, ${r.deferred.length} file(s) still changing were left for the next pass` : ''}`);
    process.exit(r.ok || !strict ? 0 : 1);
  }

  if (cmd === 'pull') {
    const lock = acquireLock(LOCK_FILE);
    if (!lock.acquired) { log(`pull skipped — ${lock.reason}`); process.exit(0); }
    process.on('exit', () => lock.release());
    log(`pull <- ${REMOTE}`);
    const r = await pull(REMOTE, { quiet, onLog: log, notifyMode: CFG.notifyMode, backupAlertAfterHours: CFG.backupAlertHours });
    if (r.ok) { ensureState(); writeFileSync(LAST_PULL, new Date().toISOString()); await accountsSync('pull'); }
    log(`pull ${r.ok ? 'ok' : 'FAILED'} (${r.secs}s)`);
    process.exit(r.ok || !strict ? 0 : 1);
  }

  if (cmd === 'auto-pull') {
    if (fromHook) {
      // 0.10.1: the hook NEVER waits for the remote. The marker read (a Google Drive
      // read, 35 s cold) runs in a detached `auto-pull --shared-check` child, and all
      // chats that start within remoteCheckMinutes share ONE such child (see
      // lib/remote-check.mjs). Here: a few local file reads, one spawn, exit.
      const g = gate({ claimFile: REMOTE_CLAIM, doneFile: REMOTE_DONE, windowMs: REMOTE_CHECK_MS });
      if (!g.run) {
        const ago = g.agoMs !== undefined ? ` (last check ${Math.round(g.agoMs / 1000)}s ago)` : '';
        log(`auto-pull: shared check — skipped, ${g.why === 'fresh' ? 'already checked in this window' : 'a check is already running'}${ago}`);
        process.exit(0);
      }
      const pid = spawnDetachedSelf(['auto-pull', '--shared-check', ...(g.shared ? [] : ['--no-window']), ...(g.id ? [`--claim-id=${g.id}`] : [])]);
      if (g.shared) {
        // Both act only on the claim this start made (by its id): a late call cannot touch a later owner's claim.
        if (pid) recordOwner(REMOTE_CLAIM, g.id, pid);
        else releaseClaim(REMOTE_CLAIM, g.id);   // could not start it: let the next start try
      }
      process.exit(0);
    }
    if (sharedCheck) {
      // The background half of the hook. Logs ONE result line. A check that gets no answer
      // (unreadable remote, sync lock busy, failed pull) never calls markDone, so the next
      // chat start checks again; the claim is always released on the way out.
      const windowed = !process.argv.includes('--no-window');
      const claimId = (process.argv.find((a) => a.startsWith('--claim-id=')) || '').slice('--claim-id='.length) || null;
      if (windowed) {
        if (!adoptClaim(REMOTE_CLAIM, claimId)) { log('auto-pull: shared check — skipped, a check is already running'); process.exit(0); }
        process.on('exit', () => releaseClaim(REMOTE_CLAIM, claimId));
      }
      const done = () => { if (windowed) markDone(REMOTE_DONE); };
      const since = existsSync(LAST_PULL) ? readFileSync(LAST_PULL, 'utf8').trim() : null;
      const chk = await remoteCheck(REMOTE, since, { timeoutMs: READ_MAX_MS });   // a hung read is cut off here, so hung checks do not pile up
      if (chk.state === 'unreadable') { log(`auto-pull: remote could not be read${chk.timedOut ? ' (the read timed out)' : ''} — will check again at the next start`); process.exit(0); }
      if (chk.state === 'nothing') { done(); log('auto-pull: nothing newer'); process.exit(0); }
      const hit = chk.hit;
      if (tooSoonSince(LAST_PULL, DEBOUNCE_MS)) {
        done();   // answered; the debounce only holds the pull back
        log(`auto-pull: ${hit.machine} pushed at ${hit.ts} — deferred, pulled within the last ${CFG.debounceMinutes} min (debounce)`);
        process.exit(0);
      }
      const lock = acquireLock(LOCK_FILE);
      if (!lock.acquired) { log(`auto-pull: ${hit.machine} pushed at ${hit.ts} — sync busy (${lock.reason}), will check again at the next start`); process.exit(0); }
      process.on('exit', () => lock.release());
      if (windowed) recordOwner(REMOTE_CLAIM, claimId, process.pid, 'pull');
      log(`auto-pull: ${hit.machine} pushed at ${hit.ts} — pulling`);
      const r = await pull(REMOTE, { quiet, onLog: log, notifyMode: CFG.notifyMode, backupAlertAfterHours: CFG.backupAlertHours });
      if (r.ok) { ensureState(); writeFileSync(LAST_PULL, new Date().toISOString()); await accountsSync('pull'); done(); }
      else log('auto-pull: pull failed — will check again at the next start');
      process.exit(0);
    }
    const lock = acquireLock(LOCK_FILE);
    if (!lock.acquired) { log(`auto-pull skipped — ${lock.reason}`); process.exit(0); }
    process.on('exit', () => lock.release());
    // Cheap: reads one tiny marker file. Safe to call often. A manual run of
    // `auto-pull` ignores the shared window and always reads the remote itself.
    const since = existsSync(LAST_PULL) ? readFileSync(LAST_PULL, 'utf8').trim() : null;
    const hit = await remoteNewer(REMOTE, since);
    if (!hit) { log('auto-pull: nothing newer'); process.exit(0); }
    log(`auto-pull: ${hit.machine} pushed at ${hit.ts} — pulling`);
    const r = await pull(REMOTE, { quiet, onLog: log, notifyMode: CFG.notifyMode, backupAlertAfterHours: CFG.backupAlertHours });
    if (r.ok) { ensureState(); writeFileSync(LAST_PULL, new Date().toISOString()); await accountsSync('pull'); }
    process.exit(0);
  }

  console.error(`unknown command: ${cmd}`);
  process.exit(2);
} catch (err) {
  log(`fatal: ${err?.message || err}`);
  // Never block a Claude session because a backup had a bad day.
  process.exit(strict ? 1 : 0);
}
