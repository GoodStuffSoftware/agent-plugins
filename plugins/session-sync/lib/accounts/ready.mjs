/**
 * ready.mjs - `accounts ready [--to <acct>] [--json]`: one command that says whether the machine is ready for a claude.ai account switch.
 *
 * 1. lists every installed copy of session-sync (the CLI cache, and each desktop-app rpm copy) with its version;
 * 2. an rpm copy older than the newest cache version is mirrored from the
 *    cache by pluginmirror.mjs (0.5.27: one mechanism; the old copy is kept in `accounts/plugin-backups`, one line in `accounts/plugin-mirror.log`;
 *    `.in_use`, the marker the app keeps in its copy, stays);
 * 3. a waiter older than the newest copy is replaced through the existing path (replaceOldWaiter, then ensureWaiter with the newest copy's cli;
 *    or, when this process is not the newest copy, a hidden child `node <newest>/lib/cli.mjs accounts rectify --json`);
 * 4. GO or NO-GO: behind session-record copies in the TARGET account (the source account's are repaired by its next quit: info only),
 *    sessions mid-turn (report.heldConversations, the "still running in" lines), the waiter running at the newest version, and no rpm copy
 *    of the target account older than the cache.
 * 5. 0.11.0: when `behind-target` is the only NO-GO reason (and not `--no-fix`, not during a switch), the hidden rectify child of step 3 runs once,
 *    the behind copies are counted again, and the reason is dropped when none are left (JSON `autoRectify`).
 *
 * Everything outside the pure decisions is passed in (`deps`), so the tests run it against a fixture home with no process started.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, hostname } from 'node:os';
import { spawnSync } from 'node:child_process';
import { pidAlive } from '../lock.mjs';
import { accPath, readJson, loadState, loadOwnLinks } from './state.mjs';
import { listFolders, groupOf, accountsOf, RECORD } from './folders.mjs';
import { appState, coolingEndsAt } from './appstate.mjs';
import { goLiveInProgress } from './golive.mjs';
import { desktopCopies } from './desktop.mjs';
import { compareVersions, PLUGIN_VERSION } from './version.mjs';
import { inventory, classify, makeSummarizer } from './rectify.mjs';
import { heldConversations } from './report.mjs';
import { hasStoredBlock } from './cliidentity-step.mjs';
import { liveCliProcs } from './proc.mjs';
import { waiterStatus, replaceOldWaiter, ensureWaiter } from './waiter.mjs';
import { launchViaHelper } from './launcher.mjs';
import { mirrorRpmCopy } from './pluginmirror.mjs';
import { rcNameStatus, formatRcNames } from './rcrepair.mjs';
import { ensureSets, readWaivers, diffSets, restoreInfo, STALE_CAPTURE_MS } from './connsets.mjs';
import { isRedactedUrl } from './lists.mjs';
import { loadConfig, connectorParitySettings } from '../config.mjs';
import { localEntriesStatus } from './localentries.mjs';
import { webForAccount, webLine } from './webadd.mjs';
import { emailOf, readShareState, QUEUE_DIR } from '../artifacts.mjs';
import { checkpointFacts, formatCheckpoint } from './checkpoint.mjs';
import { spawnDecision, liveSpawn, roundTrips } from './rcspawn.mjs';
import { makeForeign } from './rclinks.mjs';
import { findTranscript, defaultProjects } from './rcrestore.mjs';

const id8 = (s) => (s ? String(s).slice(0, 8) : null);
const SELF_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));

export class ReadyError extends Error {}

const subdirs = (d) => { try { return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };
const readPlugin = (root) => readJson(join(root, '.claude-plugin', 'plugin.json'), null);
const newer = (a, b) => (compareVersions(a, b) ?? -1) > 0;   // an unreadable version never wins

/* ------------------------------------------------------------------ copies */

/** The CLI cache's copies of session-sync: [{kind:'cache', path, version}], newest first. */
export function cacheCopies(home) {
  const cache = join(home, '.claude', 'plugins', 'cache');
  const out = [];
  for (const mp of subdirs(cache)) {
    for (const ver of subdirs(join(cache, mp, 'session-sync'))) {
      const root = join(cache, mp, 'session-sync', ver);
      const meta = readPlugin(root);
      if (meta?.name !== 'session-sync') continue;
      out.push({ kind: 'cache', path: root, version: String(meta.version ?? '') });
    }
  }
  return out.sort((a, b) => (newer(a.version, b.version) ? -1 : newer(b.version, a.version) ? 1 : 0));
}

/** The desktop-app copies, each with the account and org folder names it sits under: [{kind:'desktop', path, version, acct, org}]. */
export function rpmCopies(ctx) {
  const rpm = join(ctx.userData ?? '', 'rpm');
  return desktopCopies(ctx).map((c) => {
    const [acct, org] = relative(rpm, c.path).split(sep);
    return { kind: 'desktop', path: c.path, version: c.version, acct: acct ?? null, org: org ?? null };
  });
}

/** The newest copy this run can start code from: the cache's newest or this running copy, whichever has the higher version (a tie is this copy). */
export function newestCopy(cache, self) {
  let best = self;
  for (const c of cache) if (newer(c.version, best.version)) best = c;
  return best;
}

/* ------------------------------------------------------------------ the checks */

/** `--to`: a full account uuid or a unique prefix of one (case does not matter) among the accounts that have a folder; else the one account that is not loaded. */
export function resolveTarget(accts, to, loaded, groupAccts = accts) {
  if (to) {
    const q = String(to).toLowerCase();
    const hit = accts.filter((a) => a.toLowerCase() === q);
    const m = hit.length ? hit : accts.filter((a) => a.toLowerCase().startsWith(q));
    if (m.length === 1) return m[0];
    throw new ReadyError(m.length ? `--to ${to} matches ${m.length} accounts: ${m.map(id8).join(', ')}` : `--to ${to}: no such account (known: ${accts.map(id8).join(', ') || 'none'})`);
  }
  if (!loaded) throw new ReadyError('the loaded account is not known (Claude is not signed in or not running): pass --to <account>');
  const others = groupAccts.filter((a) => a !== loaded);
  if (others.length === 1) return others[0];
  throw new ReadyError(others.length ? `several accounts are not loaded (${others.map(id8).join(', ')}): pass --to <account>` : 'there is no second account to switch to');
}

const SAMPLE_CAP = 50;

/**
 * Session-record copies that are behind, per side (a record's copies differ by inode: the winner and its losers, as rectify judges them).
 * A loser is behind when its lastActivityAt is older than the winner's, or equal and it has fewer completedTurns, or equal and another cliSessionId.
 * A copy that cannot be parsed also counts. `missing`: a record that has no copy yet in a folder of that side (info).
 */
export function behindCounts(ctx, group, state, targetAcct) {
  const summarize = makeSummarizer();
  const inv = inventory(group);
  const plans = classify(inv, state, { groupKeys: group.map((f) => f.key), remoteList: readJson(accPath(ctx, 'remote-list.json'), null), summarize });
  const out = { target: 0, source: 0, targetIds: [], sourceIds: [], missing: { target: 0, source: 0 } };
  const side = (folderKey) => (String(folderKey).split('/')[0] === targetAcct ? 'target' : 'source');
  for (const p of plans) {
    if (!p.W || p.saving || p.unparseable) continue;
    const w = p.summary;
    for (const e of p.losers) {
      const s = summarize(e);
      const behind = !s.ok || s.la < w.la || (s.la === w.la && (s.turns < w.turns || (s.turns === w.turns && s.cli !== w.cli)));
      if (!behind) continue;
      const k = side(e.folder);
      out[k]++;
      if (out[`${k}Ids`].length < SAMPLE_CAP) out[`${k}Ids`].push(id8(p.uuid));
    }
    if (!p.delete) for (const f of p.add) out.missing[side(f)]++;
  }
  return out;
}

const claimOf = (ctx) => readJson(accPath(ctx, 'waiter.claim'), null);

/** The waiter now: {alive, pid, version} (version from the claim of that same pid, else null). */
export function waiterInfo(ctx) {
  const st = waiterStatus(ctx);
  const claim = claimOf(ctx);
  return { alive: !!st.alive, pid: st.pid ?? null, version: st.alive && claim && claim.pid === st.pid ? (claim.version ?? null) : null };
}

/** Cheap check for the SessionStart hook: one small file read (plus a pid check), no process probe. True when a live waiter is older than `selfVersion`. */
export function waiterOlderThanSelf(ctx, selfVersion = PLUGIN_VERSION, alive = pidAlive) {
  if (!selfVersion) return false;
  const claim = claimOf(ctx);
  if (!claim || !claim.pid || !alive(claim.pid)) return false;
  if (!claim.version) return true;
  return compareVersions(claim.version, selfVersion) === -1;
}

const waiterCurrent = (w, newestVersion) => w.alive && !!w.version && (compareVersions(w.version, newestVersion) ?? -1) >= 0;

/* Time budget: the whole command stays under 2 minutes. The child is capped at 60 s and runs without the remote check; the wait for the waiter
 * stops by 100 s after the start; what follows (reading the records) is local. */
const CHILD_CAP_MS = 60 * 1000;
const BUDGET_MS = 100 * 1000;
const BUSY_WAIT_MS = 45 * 1000;   // how long to wait for a busy waiter's lock before the NO-GO
const BUSY_POLL_MS = 2 * 1000;

const defaultSleep =(ms) => new Promise((r) => setTimeout(r, ms));

/** The rectify takeover as a hidden child. `--no-remote` skips the remote listing (the slow part, and not needed for the waiter); the cap is `timeoutMs`. */
function defaultChild(cli, timeoutMs = CHILD_CAP_MS) {
  const r = spawnSync(process.execPath, [cli, 'accounts', 'rectify', '--json', '--no-remote'], { windowsHide: true, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  return { ok: !r.error, status: r.status ?? null, error: r.error ? String(r.error.message ?? r.error) : null };
}

/** Replace a waiter older than the newest copy. Returns {mode, ok, ...}; never throws. */
async function takeover(ctx, newest, self, state, deps, deadline) {
  const cli = join(newest.path, 'lib', 'cli.mjs');
  try {
    if ((compareVersions(self.version, newest.version) ?? -1) >= 0) {
      // 0.5.19: a waiter that holds accounts.lock mid-pass is `busy`; wait for the lock to clear and retry, inside a bound
      let r = deps.replaceOld(ctx);
      let attempts = 1; let waitedMs = 0;
      const busyMax = deps.busyWaitMs ?? BUSY_WAIT_MS; const poll = deps.busyPollMs ?? BUSY_POLL_MS;
      while (r.reason === 'busy' && !r.replaced && waitedMs < busyMax && Date.now() < deadline - 10000) {
        const nap = Math.min(poll, busyMax - waitedMs);
        await deps.sleep(nap);
        waitedMs += nap; attempts++;
        r = deps.replaceOld(ctx);
      }
      if (!r.replaced && r.reason !== 'no-waiter') {
        return { mode: 'in-process', ok: false, reason: r.reason === 'busy' ? `busy (the old waiter held the lock for ${Math.round(waitedMs / 1000)} s; rerun accounts ready)` : r.reason, attempts, waitedMs };
      }
      const reason = state.fullPassOwed ? 'owed' : 'watch';
      const e = deps.ensure(ctx, reason, (rsn) => {
        const l = deps.launch(['accounts', 'wait', '--reason', rsn], { ctx, cli });
        if (!l.ok) throw new Error(l.error ?? 'could not start the waiter');
        return l.pid;
      });
      return { mode: 'in-process', ok: e.action !== 'failed', replaced: !!r.replaced, attempts, waitedMs, ensure: e.action, ...(e.error ? { reason: e.error } : {}) };
    }
    const c = deps.child(cli, Math.max(5000, Math.min(CHILD_CAP_MS, deadline - Date.now() - 10000)));
    return { mode: 'child', ok: c.ok, ...(c.error ? { reason: c.error } : {}) };
  } catch (e) {
    return { mode: 'error', ok: false, reason: String(e?.message ?? e) };
  }
}

/* ------------------------------------------------------------------ the run */

/**
 * @param {object} ctx
 * @param {object} o  { to, home, now, self:{path,version}, deps:{ app(ctx), replaceOld, ensure, launch, child, sleep, waitMs } }
 * @returns {Promise<object>} the facts; verdict 'GO' or 'NO-GO'. Throws ReadyError for an unusable `--to` or an unknown loaded account.
 */
export async function runReady(ctx, o = {}) {
  const t0 = Date.now();
  const home = o.home ?? homedir();
  const now = o.now ?? ctx.now();
  const self = o.self ?? { kind: 'self', path: SELF_ROOT, version: PLUGIN_VERSION ?? '' };
  const deps = {
    app: (c) => appState({ ctx: c, readOnly: true }), replaceOld: (c) => replaceOldWaiter(c), ensure: ensureWaiter, launch: launchViaHelper,
    child: defaultChild, sleep: defaultSleep, waitMs: 20 * 1000, rcNames: (c, x) => rcNameStatus(c, x), listProcs: () => liveCliProcs({ platform: ctx.platform }),
    sets: (c, x) => ensureSets(c, x), waivers: (c) => readWaivers(c), emails: () => loadConfig().artifactShare?.emails ?? {},
    config: () => connectorParitySettings(loadConfig()), localEntries: (c, x) => localEntriesStatus(c, x), web: (c, a) => webForAccount(c, a), goLive: (c) => goLiveInProgress(c), checkpoint: (c, a, x) => checkpointFacts(c, a, x), share: () => readShareState(QUEUE_DIR), identityStored: (c, a) => hasStoredBlock(c, a), host: () => hostname(), ...(o.deps ?? {}),
  };
  const reasons = [];
  const warnings = [];
  const why = (code, text) => reasons.push({ code, text });
  const warn = (code, text) => warnings.push({ code, text });

  const folders = listFolders(ctx.store);
  const state = loadState(ctx);
  const group = groupOf(state, folders);
  const app = deps.app(ctx);
  const loaded = app.signedIn ?? state.signed?.acct ?? null;
  const target = resolveTarget(accountsOf(folders), o.to ?? null, loaded, accountsOf(group));

  // 1 + 2: the copies, and the rpm copies brought up to the cache
  const cache = cacheCopies(home);
  const newest = newestCopy(cache, self);
  const cacheNewest = cache[0] ?? null;
  const copies = cache.map((c) => ({ kind: 'cache', path: c.path, version: c.version, action: c === cacheNewest ? 'source' : 'old' }));
  const known = accountsOf(folders);
  for (const r of rpmCopies(ctx)) {
    const row = { kind: 'desktop', path: r.path, acct: r.acct, org: r.org, version: r.version, action: 'current' };
    copies.push(row);
    if (!cacheNewest) { row.action = 'no-cache'; continue; }
    const order = compareVersions(r.version, cacheNewest.version);
    if (order !== null && order >= 0) { row.action = order > 0 ? 'newer' : 'current'; continue; }
    // 0.5.27: the one mirror mechanism (pluginmirror.mjs): built beside the old copy, verified, swapped by rename, the old copy kept in accounts/plugin-backups, one log line
    const m = mirrorRpmCopy(ctx, { name: 'session-sync', path: r.path, acct: r.acct, org: r.org, version: r.version }, cacheNewest.path, cacheNewest.version, { deps: o.deps?.mirror });
    if (m.action === 'mirrored') {
      row.action = 'mirrored';
      row.from = r.version;
      row.version = cacheNewest.version;
      if (m.backup) row.backup = m.backup;
    } else {
      row.action = m.action === 'busy' ? 'busy' : 'failed';   // busy: another run holds the mirror lock; not a failure, the next look decides
      row.error = m.action === 'locked' ? `in use: ${m.error}` : m.error;
    }
  }
  const ofTarget = (c) => !c.acct || !known.some((a) => a.toLowerCase().startsWith(String(c.acct).toLowerCase())) || String(target).toLowerCase().startsWith(String(c.acct).toLowerCase());
  for (const c of copies) {
    if (c.kind !== 'desktop' || !cacheNewest) continue;
    if (c.action === 'busy') {
      // another run is mirroring this copy: if it already reached the target version it is current, else it is shown as retry and the older-copy check still applies
      const now = readPlugin(c.path)?.version;
      if (now && (compareVersions(now, cacheNewest.version) ?? -1) >= 0) { c.action = 'current'; c.version = now; }
      if (c.action === 'current') continue;
      c.action = 'retry';   // shown as retry; never rpm-copy-failed, but still behind: the rpm-copy-older check below decides
    }
    if (c.action === 'failed') why('rpm-copy-failed', `the app's copy under ${c.acct}/${c.org} could not be updated`);
    else if (ofTarget(c) && (compareVersions(c.version, cacheNewest.version) ?? -1) < 0) why('rpm-copy-older', `the app's copy under ${c.acct}/${c.org} is ${c.version || 'unknown'}, the cache has ${cacheNewest.version}`);
  }

  // 3: the waiter
  const before = waiterInfo(ctx);
  let after = before;
  let take = null;
  const needs = before.alive ? !waiterCurrent(before, newest.version) : (app.running || !!state.fullPassOwed);
  if (needs && state.linked && group.length >= 2) {
    take = await takeover(ctx, newest, self, state, deps, t0 + BUDGET_MS);
    const end = Math.min(Date.now() + deps.waitMs, t0 + BUDGET_MS);
    for (;;) {
      after = waiterInfo(ctx);
      if (waiterCurrent(after, newest.version) || Date.now() >= end) break;
      await deps.sleep(250);
    }
  }
  if (!after.alive) why('waiter-not-running', `the background waiter is not running${app.running ? '' : ' and Claude is stopped; start Claude, then run accounts ready again'}`);
  else if (!waiterCurrent(after, newest.version)) why('waiter-old', `the waiter runs ${after.version ?? 'an unknown version'}, the newest copy is ${newest.version}${take && !take.ok ? ` (takeover: ${take.reason ?? take.mode} failed)` : ''}`);

  // 4: the session records (after the takeover: a pass it ran may have repaired some)
  let behind = { target: 0, source: 0, targetIds: [], sourceIds: [], missing: { target: 0, source: 0 } };
  let midTurn = [];
  const staleHolds = [];
  if (!state.linked || group.length < 2) why('not-linked', 'the accounts are not linked (accounts status)');
  else {
    if (!group.some((f) => f.acct === target)) why('target-not-linked', `account ${id8(target)} is not part of the linked group`);
    behind = behindCounts(ctx, group, state, target);
    if (behind.target) why('behind-target', `${behind.target} session copy(ies) in the target account are behind`);
    const held = heldConversations(group, state, deps.app(ctx), loadOwnLinks(ctx));
    // 0.9.2: a held name whose session has no running CLI (process list read cleanly) is a stale hold: told, never a NO-GO. Unknown stays a NO-GO.
    let procs = null;
    if (held.length) { try { procs = await deps.listProcs(); } catch { procs = null; } }
    for (const h of held) {
      const names = [h.cliSessionId, h.localId?.replace(/^local_/, '')].filter(Boolean).map((x) => String(x).toLowerCase());
      let stale = false;
      try {
        // fail safe: any odd shape of the list or a record without a CLI id keeps the NO-GO
        stale = Array.isArray(procs) && !!h.cliSessionId && !procs.some((p) => (p.ids ?? []).some((i) => names.includes(String(i).toLowerCase())));
      } catch { stale = false; }
      if (stale) staleHolds.push({ id: h.id, title: String(h.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || null, runningIn: h.runningIn });
      else midTurn.push({ id: h.id, runningIn: h.runningIn });
    }
    for (const s of staleHolds) warn('held-stale', `held copy of ${s.title || s.id} has no running CLI: stale hold, safe to switch`);
    if (midTurn.length) why('mid-turn', `${midTurn.length} session(s) still running: ${midTurn.map((m) => m.id).join(', ')}`);
  }

  // 5 (0.5.20): the Remote Control names after a switch: read only; a sign-in with no switch sweep within about 5 minutes needs attention
  let rc = null;
  try { rc = await deps.rcNames(ctx, { ...(o.rc ?? {}), appRunning: app.running, now }); } catch (e) { rc = { checked: false, error: String(e?.message ?? e).slice(0, 200) }; }
  if (rc?.sweepAttention ?? rc?.attention) why('rc-sweep-missing', `Remote Control names: ${rc.sweepWhy ?? rc.attentionWhy}`);
  if (rc?.titleSuspectCount > 0) warn('rc-title-suspect', `Remote Control title not from the session: ${rc.titleSuspect.slice(0, 5).map((t) => `"${t.title || t.id}"${t.queued ? ' (fix queued)' : ''}`).join(', ')}${rc.titleSuspectCount > 5 ? `, and ${rc.titleSuspectCount - 5} more` : ''} (link minted without history)`);   // 0.9.10: a warning, never a NO-GO
  if (rc?.suppressedCount > 0) warn('rc-names-suppressed', `Remote Control names: ${rc.attentionWhy}`);   // 0.9.3: "Chat on <host>" sessions: reported, never a NO-GO

  // 6 (0.5.21): the connectors the loaded account has and the target lacks (from the app's refresh log, not from copied records)
  let connectors = null;
  let restore = null;
  let enabled = true;
  try { enabled = deps.config()?.enabled !== false; } catch { enabled = true; }
  if (!enabled) warn('connectors-off', 'connector check is off (config connectorParity.enabled is false)');
  else {
    try {
      const cp = connectorParity(ctx, { loaded, target, now, deps, why, warn });
      if (cp) { restore = cp.restore ?? null; delete cp.restore; }
      connectors = cp;
    } catch (e) { warn('connectors-unknown', `connector check failed: ${String(e?.message ?? e).slice(0, 120)}`); }
  }

  // 6b (0.11.0): when the only NO-GO reason is `behind-target`, run the existing hidden rectify child once and look again. Never with --no-fix, never
  // with another reason (mid-turn, waiter, connectors, ...), never while a switch is in progress. Rectify keeps its own lock and its backups.
  const autoRectify = { ran: false, ok: null, before: behind.target, after: behind.target, reason: 'not-needed' };
  if (reasons.some((x) => x.code === 'behind-target')) {
    const switching = (() => {
      try {
        if (coolingEndsAt(state, now) > 0 || deps.goLive(ctx)) return true;
        return !!(app.signedIn && state.signed?.acct && app.signedIn !== state.signed.acct);   // the app is on an account the watcher has not noted yet
      } catch { return true; }   // fail safe: not judged means no automatic repair
    })();
    const deadline = t0 + BUDGET_MS;
    if (o.noFix) autoRectify.reason = 'no-fix';
    else if (reasons.length !== 1) autoRectify.reason = 'other-reasons';
    else if (switching) autoRectify.reason = 'switch-in-progress';
    else if (take?.mode === 'child' && take.ok) autoRectify.reason = 'rectified-by-takeover';   // the takeover's rectify child ran just before the count above
    else if (deadline - Date.now() < 15000) autoRectify.reason = 'time-budget';
    else {
      autoRectify.ran = true;
      autoRectify.reason = null;
      try {
        const c = deps.child(join(newest.path, 'lib', 'cli.mjs'), Math.max(5000, Math.min(CHILD_CAP_MS, deadline - Date.now() - 10000)));
        autoRectify.ok = !!c?.ok;
        if (c?.error) autoRectify.reason = String(c.error).slice(0, 160);
      } catch (e) { autoRectify.ok = false; autoRectify.reason = String(e?.message ?? e).slice(0, 160); }
      try {
        behind = behindCounts(ctx, group, state, target);
        autoRectify.after = behind.target;
      } catch (e) { autoRectify.ok = false; autoRectify.reason = autoRectify.reason ?? `recount failed: ${String(e?.message ?? e).slice(0, 120)}`; }
      const i = reasons.findIndex((x) => x.code === 'behind-target');
      if (autoRectify.after === 0) reasons.splice(i, 1);
      else reasons[i] = { code: 'behind-target', text: `${behind.target} session copy(ies) in the target account are behind (rectify ran, ${autoRectify.before} before)` };
    }
  }

  // 7 (0.5.22): the plugin-managed local connector entries; WARN only, never a NO-GO (a dry run: nothing is written, nothing is added)
  let localEntries = null;
  {   // not gated on connectorParity.enabled: the waiter applies local entries whatever that says
    try {
      const le = await deps.localEntries(ctx, { signedIn: loaded, now, live: !!o.live });
      if (le) { for (const w of le.warnings) warn(w.code, w.text); localEntries = { entries: le.entries.map((e) => ({ name: e.name, url: e.url, state: e.state, auth: e.auth ?? null })), lines: le.lines }; }
    } catch (e) { warn('local-entry-unknown', `local connectors not checked: ${String(e?.message ?? e).slice(0, 120)}`); }
  }

  // 8 (0.5.25): whether `claude mcp add --web` would land on the target account (info only: never a NO-GO)
  let web = null;
  try { web = await deps.web(ctx, target); } catch { web = null; }

  // 9 (0.5.28): the sessions of the loaded account that ended a turn in the last 60 minutes, their context size and checkpoint state; with
  // `--checkpoint` also the send plan. Info only: never a NO-GO, and it never waits on a checkpoint marker.
  let checkpoint = null;
  try { checkpoint = deps.checkpoint(ctx, loaded, { home, now, send: !!o.checkpoint, self: o.selfSessions ?? [], midTurnIds: midTurn.map((m) => m.id) }); } catch (e) { checkpoint = { windowMin: 60, checked: false, reason: String(e?.message ?? e).slice(0, 160), sessions: [], send: null }; }

  // 10 (0.9.0): which Remote Control sessions under the loaded account the target would load still live (read only; WARN, never a NO-GO)
  let rcSpawn = null;
  if (o.to) {
    try {
      rcSpawn = rcSpawnForecast(ctx, { folders, loaded, target, projects: o.projects });
      const n = rcSpawn.pending.length + rcSpawn.unknown.length;
      if (n > 0) {
        const total = rcSpawn.own + rcSpawn.unknown.length;
        const when = after.alive ? 'The waiter writes the detached copy within seconds while it runs.' : 'The waiter is not running, so the copy is written at the next live pass or at quit.';
        warn('rc-spawn-pending', `${total} session${total === 1 ? '' : 's'} on Remote Control under ${id8(loaded)}: ${rcSpawn.safe} ready for ${id8(target)}, ${n} not yet. Resuming ${n === 1 ? 'that one' : 'those'} under ${id8(target)} stops ${n === 1 ? 'it' : 'them'} ("policy") until the next quit. ${when}`);
      }
    } catch (e) { rcSpawn = null; warn('rc-spawn-unknown', `Remote Control sessions not checked: ${String(e?.message ?? e).slice(0, 120)}`); }
  }

  // 11 (0.9.4): the target has no stored CLI identity block, so a Remote Control link made after the switch is stamped by the wrong owner (WARN, never a NO-GO)
  if (o.to && target) {
    try {
      if (!deps.identityStored(ctx, target)) warn('cli-identity-missing', `Remote Control will connect as 'Chat on ${deps.host()}' with history hidden on ${id8(target)}; run accounts cli-identity capture first`);
    } catch { /* not judged */ }
  }

  return {
    ok: true, command: 'ready', verdict: reasons.length ? 'NO-GO' : 'GO', reasons, warnings, connectors, restore, localEntries, web, checkpoint, rcSpawn, autoRectify,
    target: id8(target), loaded: id8(loaded), newest: { version: newest.version, path: newest.path },
    copies, waiter: { before, after, takeover: take }, behind, midTurn, staleHolds, rc, elapsedMs: Date.now() - t0,
  };
}

/**
 * Step 10: the Remote Control sessions (a live `remoteControlSpawn`) in the LOADED account's folders, same record filters as spawnPlan, judged
 * against the loaded account. { own, safe, pending:[{id,name,title}], unknown:[{id,name,title,reason}] }: `own` counts the sessions the loaded
 * account owns; safe + pending.length === own; `unknown` (undated, or a record that does not round trip) is counted apart. Always an object when
 * --to is given, zeros when there is none. An owned session is safe when the target has no copy or its copy's spawn is not live (a projection), else pending.
 */
export function rcSpawnForecast(ctx, { folders, loaded, target, projects }) {
  const out = { own: 0, safe: 0, pending: [], unknown: [] };
  const lc = (s) => String(s ?? '').toLowerCase();
  const cur = lc(loaded);
  const tgt = lc(target);
  if (!cur || !tgt) return out;
  const cands = new Map();
  for (const f of folders) {
    if (lc(f.acct) !== cur) continue;
    let names; try { names = readdirSync(f.path); } catch { continue; }
    for (const name of names) {
      if (!RECORD.test(name) || cands.has(name)) continue;
      let text; try { text = readFileSync(join(f.path, name), 'utf8'); } catch { continue; }
      if (!text.includes('"remoteControlSpawn"')) continue;
      let rec; try { rec = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { continue; }
      if (!rec || typeof rec !== 'object' || rec.isArchived === true || rec.movedToCloud) continue;
      if (rec.backend && rec.backend.kind && rec.backend.kind !== 'local') continue;
      if (!liveSpawn(rec)) continue;
      cands.set(name, { name, rec, text });
    }
  }
  if (!cands.size) return out;
  const fc = makeForeign(ctx, cur, { projects });
  const proj = projects ?? defaultProjects();
  const item = (c) => ({ id: c.rec.sessionId ?? c.name.replace(/\.json$/, ''), name: c.name, title: c.rec.title ?? '' });
  const targetFolders = folders.filter((f) => lc(f.acct) === tgt);
  for (const c of cands.values()) {
    const d = spawnDecision(c.rec, fc, findTranscript(proj, c.rec), cur);
    if (!d || d.kind === 'foreign') continue;   // another account's: not this one's to forecast
    if (d.kind === 'undated' || !roundTrips(c.text)) { out.unknown.push({ ...item(c), reason: d.kind === 'undated' ? 'undated' : 'format' }); continue; }
    out.own++;
    let live = false;
    for (const f of targetFolders) {
      let tt; try { tt = readFileSync(join(f.path, c.name), 'utf8'); } catch { continue; }
      let tr; try { tr = JSON.parse(tt.replace(/^\uFEFF/, '')); } catch { live = true; continue; }   // unreadable copy: assume it would load live
      if (liveSpawn(tr)) live = true;
    }
    if (live) out.pending.push(item(c)); else out.safe++;
  }
  return out;
}

/** A connector as ready prints it: name and URL; a URL that was redacted for display (it held a secret) is never printed, only `urlHidden` says so. */
const shown = (c) => { const hidden = isRedactedUrl(c.url); return { name: c.name, url: c.url && !hidden ? c.url : null, ...(hidden ? { urlHidden: true } : {}) }; };
const cname = (c) => `${c.name}${c.url && !isRedactedUrl(c.url) ? ` ${c.url}` : ''}`;
const sideOf = (a, e) => (e ? { acct: id8(a), count: e.connectors.length, eventAt: e.eventAt, settled: e.settled, withheld: !!e.withheld } : { acct: id8(a), count: null, eventAt: null, settled: null, withheld: null });
const ageDays = (e, now) => Math.floor((now - (Date.parse(e.eventAt) || 0)) / 86400000);

/**
 * Step 6: compares the two accounts' captured connector sets. Adds NO-GO reasons and WARN lines; returns the facts for the JSON and the text.
 * Both sets are judged. A set that is unsettled (captured soon after a sign-in, may be short), withheld (the app hid some entries) or stale (over
 * 14 days) is no basis for a verdict that something is missing, so a TARGET like that gives a WARN naming what looks missing and no NO-GO (the
 * target may already have them). A SOURCE like that may under-report what the loaded account has, so a GO on it carries a WARN too.
 */
function connectorParity(ctx, { loaded, target, now, deps, why, warn }) {
  if (!loaded) { warn('connectors-unknown', 'connectors not compared: the loaded account is not known'); return null; }
  const { sets } = deps.sets(ctx, { signedIn: loaded, now, need: [loaded, target] });
  const src = sets.accounts[String(loaded).toLowerCase()] ?? null;
  const tgt = sets.accounts[String(target).toLowerCase()] ?? null;
  if (!src) warn('connectors-unknown', `no captured connector set for the loaded account ${id8(loaded)}; connectors not compared`);
  if (!tgt) warn('connectors-unknown', `no captured connector set for account ${id8(target)} (it is only visible while that account is signed in); the post-switch check will tell`);
  if (!src || !tgt) return { compared: false, source: sideOf(loaded, src), target: sideOf(target, tgt), missing: [], waived: [], extra: [] };
  const d = diffSets(src, tgt, deps.waivers(ctx), target);
  const email = emailOf(deps.emails(), target);
  const addWhere = { where: 'claude.ai Settings > Connectors', email: email ?? null, org: id8(tgt.org) };
  const tgtStale = now - (Date.parse(tgt.eventAt) || 0) > STALE_CAPTURE_MS;
  const srcStale = now - (Date.parse(src.eventAt) || 0) > STALE_CAPTURE_MS;
  // the target's list decides a NO-GO only when it is a full, settled, recent capture
  const tgtSolid = !!tgt.settled && !tgt.withheld && !tgtStale;
  const shownMissing = d.missing.map(shown);
  if (d.missing.length) {
    if (tgtSolid) why('connectors-missing', `account ${id8(target)} lacks ${d.missing.length} connector(s) the loaded account has: ${shownMissing.map(cname).join(', ')}`);
    else warn('connectors-missing-unconfirmed', `account ${id8(target)}'s connector set is not a settled, recent, full capture, so ${d.missing.length} connector(s) that look missing are not a NO-GO (check them in claude.ai Settings > Connectors): ${shownMissing.map(cname).join(', ')}`);
  }
  if (!tgt.settled) warn('connectors-unsettled', `account ${id8(target)}'s connector set was captured soon after a sign-in and may be short`);
  if (tgt.withheld) warn('connectors-withheld', `account ${id8(target)}'s connector set is shorter than the app's own count (the app withheld some entries), so it may be short`);
  if (tgtStale) warn('connectors-stale-capture', `account ${id8(target)}'s connector set is ${ageDays(tgt, now)} days old`);
  if (!src.settled) warn('connectors-source-unsettled', `the loaded account ${id8(loaded)}'s connector set was captured soon after a sign-in and may be short, so connectors may be missing that are not listed here`);
  if (src.withheld) warn('connectors-source-withheld', `the loaded account ${id8(loaded)}'s connector set is shorter than the app's own count (the app withheld some entries), so connectors may be missing that are not listed here`);
  if (srcStale) warn('connectors-source-stale-capture', `the loaded account ${id8(loaded)}'s connector set is ${ageDays(src, now)} days old, so it may lack connectors added since`);
  if (d.waived.length) warn('connectors-waived', `${d.waived.length} connector(s) waived for account ${id8(target)}: ${d.waived.map((w) => w.name).join(', ')}`);
  // 0.5.23: the loaded account's own gap (what the target has and it lacks): the wake reminds once per switch, this keeps it visible. WARN only, never a NO-GO.
  if (src.settled && !src.withheld) {
    const own = diffSets(tgt, src, deps.waivers(ctx), loaded).missing;
    if (own.length) warn('connectors-active-missing', `the loaded account ${id8(loaded)} lacks ${own.length} connector(s) its other account has: ${own.map((c) => cname(shown(c))).join(', ')}. After a switch to ${id8(target)} this does not apply to it; on the loaded account, run the session-sync restore-connectors skill (plan: accounts connectors --restore-plan) to add them. The session-sync reminder comes once per switch.`);
  }
  const missing = shownMissing.map((c) => ({ ...c, waived: false, add: addWhere }));
  let restore = null;
  if (missing.length && tgtSolid) {   // a restore plan only for a confirmed gap: it would send the person to add what is already there
    try { restore = restoreInfo({ target, email, org: tgt.org, missing: d.missing, shareState: deps.share(), ctx }); } catch { restore = null; }
  }
  return {
    compared: true, confirmed: tgtSolid, source: sideOf(loaded, src), target: sideOf(target, tgt), missing,
    waived: d.waived.map((w) => ({ ...shown(w), since: w.since })), extra: d.extra.map(shown), restore,
  };
}

/** Short plain lines: verdict, reasons, WARN lines, then ids, counts, connector names, the configured email and org; never a record, uuid or secret URL. */
export function formatReady(r) {
  const out = [r.verdict];
  for (const x of r.reasons) out.push(`  ${x.text}`);
  for (const x of r.warnings ?? []) out.push(`WARN ${x.text}`);
  out.push(`target ${r.target} (loaded ${r.loaded ?? 'unknown'}); newest copy ${r.newest.version}`);
  for (const c of r.copies) {
    const where = c.kind === 'desktop' ? `app ${c.acct}/${c.org}` : 'cache';
    out.push(`${where} ${c.from ? `${c.from} -> ` : ''}${c.version || 'unknown'}: ${c.action}${c.backup ? `, backup ${c.backup}` : ''}${c.error ? ` (${c.error})` : ''}`);
  }
  const w = r.waiter;
  out.push(`waiter ${w.before.alive ? (w.before.version ?? '?') : 'none'} -> ${w.after.alive ? (w.after.version ?? '?') : 'none'}`);
  out.push(`behind copies: target ${r.behind.target}, source ${r.behind.source}${r.behind.target ? ` (${r.behind.targetIds.slice(0, 10).join(', ')})` : ''}`);
  if (r.autoRectify?.ran) out.push(`auto rectify: ${r.autoRectify.ok ? 'ran' : 'failed'}, behind target copies ${r.autoRectify.before} -> ${r.autoRectify.after}${r.autoRectify.reason ? ` (${r.autoRectify.reason})` : ''}`);
  out.push(`mid-turn: ${r.midTurn.length ? r.midTurn.map((m) => m.id).join(', ') : 'none'}`);
  const cp = r.connectors;
  if (cp?.source?.count !== null && cp?.target?.count !== null && cp) {
    out.push(`connectors: target ${cp.target.acct} has ${cp.target.count}, loaded ${cp.source.acct} has ${cp.source.count} (missing ${cp.missing.length}, waived ${cp.waived.length})`);
    for (const m of cp.missing) out.push(`  add ${cname(m)}: ${m.add.where}, signed in as ${m.add.email ?? `the ${cp.target.acct} account's email`}${m.add.org ? `, org ${m.add.org}` : ''}`);
  }
  if (r.restore) out.push(r.web?.available && r.web.profile ? `restore: the CLI route will run through a CLI profile (next: accounts connector-add-web --all --to ${String(r.target).slice(0, 8)}) (${r.restore.reason})` : `restore: ${r.restore.possible ? (r.restore.browser ? 'the app browser pane can add them' : 'steps for a person') : 'not possible yet'} (${r.restore.reason})`);
  out.push(...formatRcNames(r.rc));
  for (const l of r.localEntries?.lines ?? []) out.push(l);
  if (r.web) out.push(webLine(r.web));
  out.push(...formatCheckpoint(r.checkpoint));
  if (r.rcSpawn && r.rcSpawn.own + r.rcSpawn.unknown.length > 0) out.push(`remote control sessions: ${r.rcSpawn.own} under ${r.loaded ?? 'the loaded account'}, ${r.rcSpawn.safe} ready for ${r.target}, ${r.rcSpawn.pending.length} not yet${r.rcSpawn.unknown.length ? `, ${r.rcSpawn.unknown.length} undated or unreadable` : ''}`);
  out.push(`${r.elapsedMs} ms`);
  return out;
}
