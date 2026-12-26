/**
 * rcrestore.mjs - Remote Control (RC) restore after a restart of the Claude desktop app (0.5.4).
 *
 * After any app restart RC is off for every Code session, and after an account switch the CLI reattaches to links minted in a
 * cross-account fallback (random names, renames never reach them). Three steps, all driven by the singleton watcher (waiter.mjs) or a hook:
 *
 *   1. RELINK (app closed)       a transcript whose LAST `bridge-session` entry carries `noHistoryBackfill:true` or was minted under another
 *                                account (rclinks.mjs: the ledger and the switch history; never the `ownerAccountUuid` stamp, which is the
 *                                CLI's cached identity) gets the CLI's own clearing line appended (after a backup). The next connect then
 *                                mints a fresh link named with the session title. Of a transcript only bridge-session lines are read, plus
 *                                (to date a link) the `timestamp` token of the lines next to the first one that names it, and its mtime.
 *   2. FREE RESTORE (app closed) up to 4 of the most recent eligible records get `remoteControlLiveAtUpdateQuit {at, accountId}` and
 *                                `remoteControlAutoEligible: true`, the two fields the app's own launch pass reads (the one it uses after
 *                                a quit-for-update): it warms those sessions and reconnects RC with no model turn. `at` must be younger than
 *                                an hour when the app starts, so the watcher refreshes it while Claude stays closed. `interruptedByQuitAt`
 *                                is never written (it would resume interrupted turns). A marker the app wrote itself
 *                                (`byApp`) for this account is left as it is. The edit is in place, so hard links survive.
 *   3. WAKE (app running)        the first real prompt of an interactive session after a restart gets a one-time instruction (UserPromptSubmit
 *                                hook) that tells its agent to send a no-op message to every other session that is still off.
 *   4. LIVE RELINK (app running) step 1 for one session at a time, while the app runs: only a session whose CLI is not running, quiet for
 *                                2 minutes and not mid-turn (liveRelinkPass). Run by the wake hook, the watcher and an account switch.
 *
 * Everything here is plain file work with injected paths; the callers decide when the app is stopped.
 */

import {
  readFileSync, readdirSync, existsSync, mkdirSync, copyFileSync, appendFileSync, openSync, readSync, closeSync,
  fstatSync, writeSync, ftruncateSync, fsyncSync, statSync, unlinkSync, rmSync,
} from 'node:fs';
import { homedir, freemem } from 'node:os';
import { join, basename } from 'node:path';
import { RC_DEFAULTS, rcSettings } from '../config.mjs';
import { accPath, readJson, writeJsonAtomic, detectFormat, serializeJson, withAccountsLock, refreshRecordedIdentity, takeIdentity } from './state.mjs';
import { listFolders, RECORD } from './folders.mjs';
import { lockfilePresent, lockStartedAtMs, readSignedIn, appState } from './appstate.mjs';
import { makeForeign, classifyAll, suppressedClearedEntry, markSuppressedCleared, noLinkKnown, noLinkRemember, overLimitKnown, overLimitRemember, overLimitForget, rowsOverLimit, linksForgottenAllows, markLinksForgotten, recentSwitch, switchHistory } from './rclinks.mjs';
import { identityTarget, rewriteTranscript, forgetLinks, settleTitle, readIdentityDone, identityRanFor, LINK_ROW_LIMIT } from './transcript-identity.mjs';   // a cycle with transcript-identity.mjs: each uses the other only inside functions
import { liveCliIds } from './proc.mjs';
import { readOwed, writeOwed, rollOwed, dropOwed, pickBatch, giveBack, clearBig, hasDue, gapRunning, FREE_FLOOR, GAP_MS } from './rcowed.mjs';
import { appLogDir } from './connsets.mjs';
import { spawnFixCore, spawnFixMode, spawnPlan, spawnFixStep } from './rcspawn.mjs';

export const DAY_MS = 24 * 3600 * 1000;
/** The app's launch pass accepts a marker younger than this (qz = 36e5 in the app bundle). */
export const MARKER_MAX_AGE_MS = 60 * 60 * 1000;
/** While Claude stays closed the marker is rewritten this often, so it is still young when a late relaunch happens. */
export const MARKER_REFRESH_MS = 20 * 60 * 1000;
/** A marker older than this would be rejected by the app: writing it again is a new restore, not a refresh. */
export const MARKER_FRESH_MS = 55 * 60 * 1000;
/** The app's launch pass restores at most this many sessions (GrowthBook default, sorted by last activity). */
export const MAX_RESTORE = 4;
export const BACKUP_KEEP_MS = 14 * DAY_MS;

export { RC_DEFAULTS, rcSettings };   // the settings live in config.mjs

/** `%LOCALAPPDATA%\Claude\logs\main.log` on Windows (the app writes its log there, not under the roaming folder). */
export function defaultAppLog(platform = process.platform, env = process.env) {
  if (platform === 'win32') return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Claude', 'logs', 'main.log');
  if (platform === 'darwin') return join(homedir(), 'Library', 'Logs', 'Claude', 'main.log');
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'Claude', 'logs', 'main.log');
}
export const defaultProjects = () => join(homedir(), '.claude', 'projects');

const msOf = (v) => (typeof v === 'number' ? v : Date.parse(v) || 0);

/* ------------------------------------------------------------------ records and transcripts */

/** The records of one account (every org folder), parsed: [{path, name, file, rec, activity}]. Unparseable files are skipped. */
export function accountRecords(ctx, acct, { sinceMs = 0, alsoIds = null } = {}) {   // alsoIds (Set of local ids): kept whatever their age (0.13.0: the chats of a reconnect batch)
  const out = [];
  if (!ctx.store || !acct) return out;
  for (const f of listFolders(ctx.store)) {
    if (f.acct !== acct) continue;
    let names; try { names = readdirSync(f.path); } catch { continue; }
    for (const name of names) {
      if (!RECORD.test(name)) continue;
      const path = join(f.path, name);
      let rec; try { rec = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); } catch { continue; }
      if (!rec || typeof rec !== 'object') continue;
      const activity = msOf(rec.lastActivityAt);
      if (activity < sinceMs && !(alsoIds && (alsoIds.has(rec.sessionId) || alsoIds.has(name.replace(/\.json$/i, ''))))) continue;
      out.push({ path, name, folder: f, rec, activity });
    }
  }
  return out;
}

const SAFE_ID = /^[0-9a-f-]{36}$/i;

/** `<projects>/<project key>/<cliSessionId>.jsonl`: the derived key first, then every project folder. */
export function findTranscript(projects, rec) {
  const id = rec?.cliSessionId;
  if (!SAFE_ID.test(id ?? '')) return null;
  const key = typeof rec.cwd === 'string' ? rec.cwd.replace(/[^a-zA-Z0-9]/g, '-') : null;
  if (key) { const p = join(projects, key, `${id}.jsonl`); if (existsSync(p)) return p; }
  let dirs; try { dirs = readdirSync(projects); } catch { return null; }
  for (const d of dirs) { const p = join(projects, d, `${id}.jsonl`); if (existsSync(p)) return p; }
  return null;
}

const BRIDGE_MARK = Buffer.from('"type":"bridge-session"');
const CHUNK = 256 * 1024;

/**
 * The `{"type":"bridge-session", ...}` entries of a transcript, newest first, each handed to `visit(entry)` until it returns true. Reads the
 * file backwards in blocks and decodes only the lines that hold the marker; no other line is ever decoded or parsed (the CLI re-appends the
 * entry every turn, so the last one is near the end).
 */
export function scanBridgeEntries(file, visit, o = {}) {
  let fd;
  try { fd = openSync(file, 'r'); } catch { return { complete: true, read: 0 }; }
  let read = 0;
  try {
    let pos = fstatSync(fd).size;
    let carry = Buffer.alloc(0);
    while (pos > 0) {
      if (o.maxBytes != null && read >= o.maxBytes) return { complete: false, read };   // 0.13.0: the hook's size cap: the rest is the waiter's
      const n = Math.min(CHUNK, pos); pos -= n; read += n;
      const b = Buffer.alloc(n); readSync(fd, b, 0, n, pos);
      const data = carry.length ? Buffer.concat([b, carry]) : b;
      let end = data.length;
      let unresolved = false;
      for (;;) {
        const i = end > 0 ? data.lastIndexOf(BRIDGE_MARK, end - 1) : -1;
        if (i < 0) break;
        const ls = data.lastIndexOf(10, i) + 1;
        if (ls === 0 && pos > 0) { unresolved = true; break; }          // the line starts in an earlier block
        let le = data.indexOf(10, i); if (le < 0) le = data.length;
        let o = null;
        try { o = JSON.parse(data.subarray(ls, le).toString('utf8')); } catch { /* a partial line */ }
        if (o && o.type === 'bridge-session' && visit(o) === true) return { complete: true, read };
        end = ls > 0 ? ls - 1 : 0;
      }
      if (unresolved) { carry = data.subarray(0, end); continue; }   // only what was not visited yet (entries after `end` were handed to visit already)
      const nl = data.indexOf(10);
      carry = nl < 0 ? data : data.subarray(0, nl);                      // the head of a line that began in an earlier block
    }
  } finally { try { closeSync(fd); } catch { /* ignore */ } }
  return { complete: true, read };
}

/** The LAST bridge-session entry of a transcript, or null. */
export function lastBridgeEntry(file) {
  let found = null;
  scanBridgeEntries(file, (o) => { found = o; return true; });
  return found;
}

/** The CLI's own clear row (what its `clearBridgeSession` writes); one text for the append and the rewrite. */
export const clearRow = (cliSessionId) => `{"type":"bridge-session","sessionId":"${cliSessionId}","bridgeSessionId":"","lastSequenceNum":0}`;

/** The last bridge-session row WITH an id (clear rows are skipped, as the CLI skips them), or null. A file known to have none is not scanned again (size+mtime, rclinks noLink*); o.remember === false (a dry run, a plan read) writes nothing, not even that memory. */
export function lastLinkedEntry(file, o = {}) {
  let st; try { st = statSync(file); } catch { return null; }
  if (noLinkKnown(o.ctx, file, st)) return null;
  let found = null;
  // o.maxBytes: the hook's size cap per file (o.out.deferred = true when the scan stopped there with no answer: the waiter, which has no cap, does it); o.out.read = bytes read
  const sc = scanBridgeEntries(file, (e) => { if (typeof e.bridgeSessionId === 'string' && e.bridgeSessionId) { found = e; return true; } return false; }, { maxBytes: o.maxBytes });
  if (o.out) o.out.read = (o.out.read ?? 0) + sc.read;
  if (!found && !sc.complete) { if (o.out) o.out.deferred = true; return null; }
  if (!found && o.remember !== false) { try { const st2 = statSync(file); if (st2.size === st.size && st2.mtimeMs === st.mtimeMs) noLinkRemember(o.ctx, file, st); } catch { /* gone */ } }
  return found;
}

/**
 * Would the CLI start the next link of this chat with the history hidden? entry = the last row with an id, t = identityTarget. 'mark' (noHistoryBackfill),
 * 'no-owner', 'foreign-owner', or null. Pure. The owner is read only here (relinkReason never uses it to date a link).
 */
export function hiddenNext(entry, t) {
  if (!entry?.bridgeSessionId || !t) return null;
  if (entry.noHistoryBackfill === true) return 'mark';
  if (!entry.ownerAccountUuid || !entry.ownerOrganizationUuid) return 'no-owner';
  if (lc(entry.ownerAccountUuid) !== t.acct || lc(entry.ownerOrganizationUuid) !== t.org) return 'foreign-owner';
  return null;
}

const SUPPRESSION_MARK = Buffer.from('"type":"history-suppression"');

/** Does the transcript carry a `history-suppression` line? A type-token scan of the raw bytes; no line is decoded or kept. */
export function hasHistorySuppression(file) {
  let fd;
  try { fd = openSync(file, 'r'); } catch { return false; }
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(CHUNK + SUPPRESSION_MARK.length);
    for (let pos = 0; pos < size; pos += CHUNK) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);   // the blocks overlap by the mark's length, so a mark on a block edge is found
      if (buf.subarray(0, n).includes(SUPPRESSION_MARK)) return true;
    }
    return false;
  } catch { return false; } finally { try { closeSync(fd); } catch { /* ignore */ } }
}

/**
 * Is this `noHistoryBackfill` link the signature of a gone-bounce (the CLI tried to reattach to a saved link that no longer exists and
 * minted a neutral-named one)? Yes only when the entry before it, ignoring repeats of the link itself, is a DIFFERENT non-empty link (a
 * reattach target existed) and the transcript carries no history-suppression line. A link that follows a clear line, or the transcript's
 * first link, or any link of a transcript with a lasting history-suppression flag (every resume mints a `noHistoryBackfill` link there), is
 * not a bounce: clearing it only makes the next resume mint the same flag again, one orphaned remote session per loop.
 */
export function isGoneBounce(file, entry) {
  if (!entry?.bridgeSessionId) return false;
  let prev = null;
  scanBridgeEntries(file, (o) => { if (o.bridgeSessionId === entry.bridgeSessionId) return false; prev = o; return true; });
  if (!prev || typeof prev.bridgeSessionId !== 'string' || prev.bridgeSessionId === '') return false;
  return !hasHistorySuppression(file);
}

/**
 * 0.5.12: the gone-bounce whose own clear line already followed it. The CLI appends a clear line 4 to 25 s after a bounce, so the last bridge
 * entry is empty while the live CLI still holds the random-named link in memory. Newest first: skip empty entries, take the first link, skip
 * repeats of it, and the next entry must be a DIFFERENT non-empty link (a reattach target existed), with the link marked noHistoryBackfill
 * and no history-suppression line. Returns that link's entry, or null.
 */
export function bounceBeforeClear(file, o = {}) {
  if (o.ctx) { try { if (noLinkKnown(o.ctx, file, statSync(file))) return null; } catch { /* gone: the scan below finds nothing */ } }   // 0.13.0: a file known to hold no id row has no bounce
  let link = null; let prev; let seen = false;
  scanBridgeEntries(file, (o) => {
    if (!link) { if (o.bridgeSessionId) link = o; return false; }
    if (o.bridgeSessionId === link.bridgeSessionId) return false;
    prev = o; seen = true; return true;
  });
  if (!link || link.noHistoryBackfill !== true || !seen || typeof prev.bridgeSessionId !== 'string' || prev.bridgeSessionId === '') return null;
  return hasHistorySuppression(file) ? null : link;
}

/**
 * 0.9.3: a link minted after the current sign-in with `noHistoryBackfill`, right after our own clear line (or as the first link), in a transcript
 * with no history-suppression line. claude.ai shows such a session as "Chat on <host>" and hides its earlier messages (CLI 2.1.341 after the
 * 2026-12-10 switch). It is not a gone-bounce (no different link before it), so linkReason leaves it alone, and clearing it blindly does not help
 * (the next resume mints the same flag while the transcript names another sign-in). 0.9.10: it is cleared once per session when the transcript is clean
 * (suppressedClearable); otherwise detected and reported. `cutoff` is the start of the sign-in (null: no switch known, never suppressed);
 * `fc` is a makeForeign check (its linkBounds dates the link). Returns `{at}` (ms, the earliest bound at or after the sign-in) or null.
 */
export function suppressedMint(file, entry, cutoff, fc) {
  if (!entry?.bridgeSessionId || entry.noHistoryBackfill !== true || !Number.isFinite(cutoff)) return null;
  // dated by its bounds: the nearest timestamp before the link line is only a lower bound (a bridge line carries no timestamp of its own), so a
  // link also counts when a timestamp after it, or (none follows) the transcript's modified time, is at or after the sign-in
  const bounds = fc?.linkBounds?.(entry.bridgeSessionId, file);
  let m = null; try { m = statSync(file).mtimeMs; } catch { /* gone */ }
  const lower = bounds?.lower;
  const upper = bounds?.upper;
  const at = Number.isFinite(lower) && lower >= cutoff ? lower : (Number.isFinite(upper) && upper >= cutoff ? upper : (upper == null && m !== null && m >= cutoff ? m : null));
  if (at === null) return null;
  let prev = null;
  scanBridgeEntries(file, (o) => { if (o.bridgeSessionId === entry.bridgeSessionId) return false; prev = o; return true; });
  if (prev && prev.bridgeSessionId) return null;   // a different link before it: a gone-bounce, not this
  return hasHistorySuppression(file) ? null : { at };
}

/**
 * 0.9.10: may this suppressed-mint link be cleared now? Yes when the transcript names no other sign-in any more (0 foreign identity rows
 * and no history-suppression row: a dry rewriteTranscript finds nothing to change) and the session's suppressed link was not cleared before
 * (rclinks.mjs suppressedClearedEntry): the next resume then mints a history-allowed link titled from the transcript. A second suppressed
 * mint of the same session is reported only. No identity target, or an unreadable file: not clearable.
 */
export function suppressedClearable(ctx, acct, file, cliSessionId, signInAt = null) {
  try {
    // 0.13.0: once per sign-in (rclinks linksForgotten); the old suppressedCleared entries came from the append that did not help: ignored here
    if (!linksForgottenAllows(ctx, cliSessionId, signInAt)) return false;
    const t = identityTarget(ctx, acct);
    if (!t) return false;
    // a dry rewrite: nothing but link rows may be left to change (identity rows or a history-suppression row come first), and not over the row limit
    const r = rewriteTranscript(file, t, { links: 'auto' });
    return (r.status === 'unchanged' || r.status === 'would-change') && r.rows === 0 && (r.hs ?? 0) === 0 && r.overLimit !== true;
  } catch { return false; }
}

/**
 * Why does this saved link need clearing? 'noHistoryBackfill' (a random-name bounce link), 'foreign' (minted under another account, per
 * `foreign(bridgeSessionId)`, which comes from the link ledger and the switch history), or null. A link that is already cleared (empty
 * id) needs nothing. The entry's `ownerAccountUuid` is never read to judge a link (0.9.3 only echoes it in the suppressed-mint report): the CLI stamps it from its own cached identity, so on a machine that
 * switched accounts every link carries the old account's uuid, healthy ones included.
 */
export function relinkReason(entry, foreign = () => false, stale = () => false, bounce = () => true) {
  if (!entry || !entry.bridgeSessionId) return null;
  if (entry.noHistoryBackfill === true && bounce() === true) return 'noHistoryBackfill';
  if (foreign(entry.bridgeSessionId) === true) return 'foreign';
  return stale(entry.bridgeSessionId) === true ? 'stale' : null;
}

export function needsRelink(entry, foreign = () => false, stale = () => false, bounce = () => true) {
  return relinkReason(entry, foreign, stale, bounce) !== null;
}

/**
 * relinkReason against a makeForeign check (rclinks.mjs) for one transcript. 0.5.10: a third reason, 'stale': the link was minted before the
 * current sign-in began, whatever account minted it (the app retires an account's Remote Control instance at a switch, so such a link is gone
 * too, and the CLI's reattach to it ends in a link with a default name). The cutoff is the start of the current sign-in, or fc's own override.
 */
export function linkReason(fc, entry, transcript, { guard = true } = {}) {
  return relinkReason(entry, (id) => fc?.foreign(id, transcript) === true, (id) => fc?.staleLink?.(id, transcript) === true,
    guard ? () => isGoneBounce(transcript, entry) : () => true);   // 0.5.10: a noHistoryBackfill link counts only as a gone-bounce (isGoneBounce); guard:false is the explicit rc-repair
}

/* ------------------------------------------------------------------ eligibility and the scan */

const RESTORE_SCHEMA = 1;

/** Eligible for the app's launch restore: this account's folder, not archived, local, resumable, not a scheduled task, RC was on before. */
export function eligible(rec) {
  if (!rec || rec.isArchived === true) return false;
  if (rec.movedToCloud || (rec.backend && rec.backend.kind && rec.backend.kind !== 'local')) return false;
  if (!rec.cliSessionId) return false;
  if (rec.scheduledTaskId) return false;
  if (rec.remoteControlUserEnabled === false) return false;           // the user turned it off: never switch it back on
  return rec.remoteControlUserEnabled === true || (Array.isArray(rec.bridgeSessionIds) && rec.bridgeSessionIds.length > 0);
}

/** A marker the app would accept now. */
export function markerAge(rec, acct, now) {
  const m = rec?.remoteControlLiveAtUpdateQuit;
  if (!m || typeof m !== 'object' || !Number.isFinite(m.at) || m.at > now || m.accountId !== acct) return null;
  return now - m.at;
}

/** A marker the app wrote itself (app 20: `byApp`, with the bridge id) for this account: the plugin never rewrites it. */
export function appMarked(rec, acct) {
  const m = rec?.remoteControlLiveAtUpdateQuit;
  return !!m && typeof m === 'object' && !!m.byApp && m.accountId === acct;
}

/** A linked account keeps each conversation once per org folder (hard links): one conversation, one entry (newest activity first), every path kept. */
export function bySession(recs) {
  const map = new Map();
  for (const r of [...recs].sort((a, b) => b.activity - a.activity)) {
    const k = r.rec.sessionId ?? r.path;
    const g = map.get(k);
    if (g) g.files.push(r.path); else map.set(k, { ...r, files: [r.path] });
  }
  return [...map.values()];
}

/**
 * Read-only plan: what the step would do now.
 * @returns {{acct, records:number, recent:number, relink:object[], targets:object[], needMarks:object[], noTranscript:number}}
 */
export function rcPlan(ctx, o = {}) {
  const acct = (o.acct ?? readSignedIn(ctx.userData)) || null;
  const now = o.now ?? ctx.now();
  const days = o.days ?? RC_DEFAULTS.days;
  const plan = { acct, records: 0, recent: 0, relink: [], targets: [], needMarks: [], noTranscript: 0 };
  if (!acct) return plan;
  const recs = accountRecords(ctx, acct);
  plan.records = recs.length;
  const recent = bySession(recs.filter((x) => x.activity >= now - days * DAY_MS));
  plan.recent = recent.length;
  const projects = o.projects ?? defaultProjects();
  const fc = o.foreignCheck ?? makeForeign(ctx, acct, o);
  Object.defineProperty(plan, 'foreignCheck', { value: fc, enumerable: false });   // applyPlan asks it again right before each write
  const idt = identityTarget(ctx, acct);
  for (const r of recent) {
    const tp = findTranscript(projects, r.rec);
    if (!tp) { plan.noTranscript++; continue; }
    const b = lastBridgeEntry(tp);
    const why = linkReason(fc, b, tp);
    if (why) plan.relink.push({ file: r.path, id: r.rec.sessionId, cliSessionId: r.rec.cliSessionId, title: r.rec.title ?? '', transcript: tp, link: b.bridgeSessionId, why });
    else if (idt) {   // 0.13.0: no stale link, but the next link would start with the history hidden (foreign owner, no owner, the mark): rewritten like the rest
      const l = lastLinkedEntry(tp, { ctx, remember: o.persist === true });   // a plan read (dry run, logon check) writes nothing, not even the no-link memory
      if (hiddenNext(l, idt)) plan.relink.push({ file: r.path, id: r.rec.sessionId, cliSessionId: r.rec.cliSessionId, title: r.rec.title ?? '', transcript: tp, link: l.bridgeSessionId, why: 'hiddenNext' });
    }
  }
  if (o.persist) fc.flush();   // only a pass that writes keeps the ledger: a plan read (dry run, logon check) changes nothing on disk
  const elig = recent.filter((r) => eligible(r.rec));
  const ranked = [...elig.filter((r) => r.rec.remoteControlUserEnabled === true), ...elig.filter((r) => r.rec.remoteControlUserEnabled !== true)];   // RC switched on for sure first, then link history only
  plan.targets = ranked.slice(0, MAX_RESTORE)
    .map((r) => ({ file: r.path, files: r.files, name: r.name, org: r.folder.org, id: r.rec.sessionId, title: r.rec.title ?? '', age: markerAge(r.rec, acct, now), appMarked: appMarked(r.rec, acct), autoEligible: r.rec.remoteControlAutoEligible === true }));
  plan.needMarks = plan.targets.filter((t) => !t.autoEligible || (!t.appMarked && (t.age === null || t.age > MARKER_FRESH_MS)));
  return plan;
}

/* ------------------------------------------------------------------ writes (the app is stopped) */

export const stamp = (now) => new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/** Delete backup folders older than BACKUP_KEEP_MS. Never throws. */
export function pruneBackups(ctx, now = ctx.now()) {
  const root = accPath(ctx, 'rc-restore', 'backup');
  let names; try { names = readdirSync(root); } catch { return 0; }
  let n = 0;
  for (const d of names) {
    try {
      const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(d);   // the folder name is the stamp of the run; the clock of the run, not the file system's
      const at = m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : statSync(join(root, d)).mtimeMs;
      if (now - at > BACKUP_KEEP_MS) { rmSync(join(root, d), { recursive: true, force: true }); n++; }
    } catch { /* ignore */ }
  }
  return n;
}

/** Append the CLI's own clearing line (what its `clearBridgeSession` writes), keeping the file's newline style. */
export function appendClearLine(file, cliSessionId) {
  const fd = openSync(file, 'r');
  let tail = '';
  let size = 0;
  try {
    size = fstatSync(fd).size;
    const len = Math.min(size, 65536); const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    tail = buf.toString('utf8');
  } finally { closeSync(fd); }
  const nl = tail.includes('\r\n') ? '\r\n' : '\n';
  const endsNl = size === 0 || tail.endsWith('\n');
  const line = clearRow(cliSessionId);
  appendFileSync(file, (endsNl ? '' : nl) + line + nl);
  return line;
}

/**
 * 0.9.10: make sure the transcript's tail names the session. The CLI reads the title of a new Remote Control link from the tail of the transcript
 * (`custom-title`, `agent-name`), so a link cleared here must not depend on how far back the last title row sits. When the last 64 KB holds no
 * `custom-title` row at all, append a `custom-title` row and the matching `agent-name` row (the shapes the CLI writes), in the file's
 * newline style. Earlier bytes are never touched. Returns the lines appended ([] when the title is empty or a custom-title row is already in the tail).
 */
export function appendTitleRows(file, cliSessionId, title) {
  const t = typeof title === 'string' ? title.trim() : '';
  if (!t) return [];
  const fd = openSync(file, 'r');
  let tail = '';
  let size = 0;
  try {
    size = fstatSync(fd).size;
    const len = Math.min(size, 65536); const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    tail = buf.toString('utf8');
  } finally { closeSync(fd); }
  // L5: the newest custom-title in the tail is the session's current title (a rename in the CLI the app has not synced yet): it wins over the record title,
  // and a tail that already holds one is left alone. Only a tail with no custom-title row falls back to the record title.
  for (const l of tail.split('\n')) {
    if (!l.includes('"custom-title"')) continue;
    try { const o = JSON.parse(l); if (o?.type === 'custom-title' && typeof o.customTitle === 'string' && o.customTitle.trim()) return []; } catch { /* a partial line at the cut */ }
  }
  const nl = tail.includes('\r\n') ? '\r\n' : '\n';
  const endsNl = size === 0 || tail.endsWith('\n');
  const lines = [
    JSON.stringify({ type: 'custom-title', customTitle: t, sessionId: cliSessionId }),
    JSON.stringify({ type: 'agent-name', agentName: t, sessionId: cliSessionId }),
  ];
  appendFileSync(file, (endsNl ? '' : nl) + lines.join(nl) + nl);
  return lines;
}

/**
 * Edit a record file in place (open r+, write, truncate): the inode stays, so the hard links the account link made survive.
 * The format (indent, newline, BOM) is kept. Not atomic, so the callers only use it while the app is stopped, after a backup.
 * `after(file)` runs once the write is done (or failed part way): the mtime and size changed, and the caller brings the identity recorded for
 * that inode up to date so our own copy keeps counting as ours.
 */
export function writeRecordInPlace(file, mutate, after = null) {
  const text = readFileSync(file, 'utf8');
  const fmt = detectFormat(text);
  const obj = JSON.parse(fmt.bom ? text.slice(1) : text);
  mutate(obj);
  const out = serializeJson(obj, fmt);
  const fd = openSync(file, 'r+');
  try { writeSync(fd, out, 0); ftruncateSync(fd, Buffer.byteLength(out)); try { fsyncSync(fd); } catch { /* best effort */ } } finally {
    closeSync(fd);
    if (after) { try { after(file); } catch { /* advisory */ } }
  }
}

/**
 * The quit-time step: relink, then free restore, for a plan. `o`: { acct, now, stopped() (the app is still stopped; checked before every
 * write), log(line), onStart(info) (fires once, before the first write, with the counts that are about to change) }.
 * @returns {{status, relinked, relinkFailed, marked, refreshed, skipped, acct}}  status ok | partial | refused_app_running
 */
export function applyPlan(ctx, plan, o = {}) {
  const log = o.log ?? (() => {});
  const now = o.now ?? ctx.now();
  const stopped = o.stopped ?? (() => !lockfilePresent(ctx));
  const res = { status: 'ok', acct: plan.acct, relinked: 0, relinkFailed: 0, marked: 0, refreshed: 0, skipped: 0 };
  const freshOnly = plan.relink.length === 0 && plan.needMarks.length === 0;
  const due = plan.targets.filter((t) => !t.autoEligible || (!t.appMarked && (t.age === null || t.age >= (o.refreshMs ?? MARKER_REFRESH_MS))));
  if (!plan.relink.length && !due.length) return res;
  if (!stopped()) { res.status = 'refused_app_running'; log('rc-restore: refused, the app is not stopped'); return res; }
  if (!freshOnly) { try { o.onStart?.({ relink: plan.relink.length, marks: plan.needMarks.length }); } catch { /* the notice is never worth failing the step */ } }
  const backupDir = accPath(ctx, 'rc-restore', 'backup', stamp(now));
  const ensureBackupDir = () => mkdirSync(backupDir, { recursive: true });

  for (const a of plan.relink) {
    if (!stopped()) { res.status = 'partial'; res.skipped++; log(`rc-restore: ${a.id}: not cleared, the app started`); break; }
    try {
      // verified right before the write: the same reason still holds (hiddenNext: the same last id row, still hiding)
      if (a.why === 'hiddenNext') { const l = lastLinkedEntry(a.transcript, { ctx }); if (l?.bridgeSessionId !== a.link || !hiddenNext(l, identityTarget(ctx, plan.acct))) { res.skipped++; continue; } }
      else if (linkReason(plan.foreignCheck, lastBridgeEntry(a.transcript), a.transcript) === null) { res.skipped++; continue; }
      if (!stopped()) { res.status = 'partial'; res.skipped++; log(`rc-restore: ${a.id}: not cleared, the app started`); break; }   // again right before the write: the list is empty only while the app is stopped
      ensureBackupDir();
      const how = forgetLinks(ctx, plan.acct, { transcript: a.transcript, cliSessionId: a.cliSessionId, title: a.title, live: new Set(), backupDir, quietMs: 0, mode: 'auto', now, log,
        beforeLinks: (ids) => classifyAll(plan.foreignCheck, ids, a.transcript) });
      if (how === 'changed') { res.skipped++; continue; }   // refused or raced: the next pass retries
      if (how === 'failed') { res.relinkFailed++; res.status = 'partial'; continue; }
      res.relinked++;
      log(`rc-restore: ${a.id} (${a.title}): cleared ${a.link} (${a.why}, ${how}); backup ${backupDir}`);
    } catch (e) { res.relinkFailed++; res.status = 'partial'; log(`rc-restore: ${a.id}: relink FAILED ${e?.message ?? e}`); }
  }

  try { plan.foreignCheck?.flush?.(); } catch { /* the ledger is a cache */ }   // dates of the link ids that left their files
  const written = [];   // identities taken right after each write, saved once after the loop (still under the caller's lock), not once per write
  try {
  for (const t of due) {
    if (!stopped()) { res.status = 'partial'; res.skipped++; log(`rc-restore: ${t.id}: no marker, the app started`); break; }
    try {
      const first = t.age === null || t.age > MARKER_FRESH_MS || !t.autoEligible;
      if (first) { ensureBackupDir(); copyFileSync(t.file, join(backupDir, `${t.org.slice(0, 8)}-${t.name}`)); }
      for (const file of t.files ?? [t.file]) {   // every folder copy of the conversation (one inode when hard-linked: the second write changes nothing)
        writeRecordInPlace(file, (rec) => {
          if (!appMarked(rec, plan.acct)) rec.remoteControlLiveAtUpdateQuit = { at: now, accountId: plan.acct };
          rec.remoteControlAutoEligible = true;
        }, (f) => { const id = takeIdentity(f); if (id) written.push(id); });
      }
      if (first) res.marked++; else res.refreshed++;
    } catch (e) { res.status = 'partial'; res.skipped++; log(`rc-restore: ${t.id}: marker FAILED ${e?.message ?? e}`); }
  }
  } finally {   // a throw part way still brings the files already written up to date
    if (written.length) refreshRecordedIdentity(ctx, written, { state: o.state });
  }
  pruneBackups(ctx, now);
  return res;
}

/**
 * plan + apply under accounts.lock. `{ran:false, reason}` when there is nothing to do or the lock is busy.
 * @returns {Promise<{ran:boolean, reason?:string, plan?, res?}>}
 */
export async function rcQuitStep(ctx, o = {}) {
  const lock = await withAccountsLock(ctx, () => {
    const plan = rcPlan(ctx, { ...o, persist: true });
    if (!plan.acct) return { ran: false, reason: 'no-account' };
    // sessions started from claude.ai under another account: detached at this stop (rcspawn.mjs; not gated by rcRestore.enabled, only by spawnFix)
    const spawn = spawnFixCore(ctx, { ...o, acct: plan.acct, apply: true });
    if (!plan.relink.length) clearRelinkOwed(ctx);
    if (!plan.relink.length && !plan.targets.length) return { ran: false, reason: 'nothing-to-do', plan, spawn };
    const res = applyPlan(ctx, plan, o);
    if (res.status === 'ok') clearRelinkOwed(ctx);   // every relink of the plan is done (or no longer needed): nothing is owed
    writeJsonAtomic(accPath(ctx, 'rc-restore.json'), {
      v: RESTORE_SCHEMA, at: new Date(o.now ?? ctx.now()).toISOString(), acct: plan.acct,
      relinked: res.relinked, marked: res.marked, refreshed: res.refreshed, status: res.status,
      targets: plan.targets.map((t) => t.id),
    });
    return { ran: true, plan, res, spawn };
  });
  if (!lock.ok) return { ran: false, reason: 'locked' };
  return lock.value;
}

/* ------------------------------------------------------------------ the logon-time relink (the app quit with Windows) */

/**
 * `accounts rc-restore --if-app-stopped`, run by the "At log on" task (logontask.mjs) before Claude starts. When the app is stopped and a
 * relink is owed per rcPlan, it runs the same quit step the waiter runs (rcQuitStep: relink, then free restore, each write checked against
 * the app's lock marker and made after a backup). When the app is running, or starts mid-way, nothing is written past that point and the
 * relink stays owed. Nothing owed: returns quietly, no log line.
 * 0.5.9: the foreign Remote Control spawn fix (rcspawn.mjs) is owed work too, and is not gated by `rcRestore.enabled`, only by
 * `rcRestore.spawnFix`: with rc restore off it runs alone (spawnFixStep); with it on, rcQuitStep runs it after the relink planning.
 * o: { settings (rcSettings), platform, readApp(): the appState object (tests), tries/retryMs (an unknown process probe is retried), sleep,
 *      log(line), + the options of rcPlan / rcQuitStep: acct, now, days, projects, stopped; spawnFix overrides settings.spawnFix }
 * @returns {Promise<{ran:boolean, reason?:string, res?, plan?, spawn?}>}
 *   spawn: the spawnFixCore / spawnFixStep result (found, fixed, failed, pending, skipped) when the spawn fix looked at the store
 *   reason: platform | disabled (rc restore and the spawn fix are both off) | no-account | app-running | app-unknown | nothing-owed | locked
 */
export async function rcLogonStep(ctx, o = {}) {
  const log = o.log ?? (() => {});
  if ((o.platform ?? ctx.platform ?? process.platform) !== 'win32') return { ran: false, reason: 'platform' };
  const rcOn = !(o.settings && !o.settings.enabled);
  const spawnOn = spawnFixMode(o) !== 'off';   // the spawn fix (rcspawn.mjs) is not gated by rcRestore.enabled
  if (!rcOn && !spawnOn) return { ran: false, reason: 'disabled' };
  if (!ctx.store || !ctx.userData) return { ran: false, reason: 'no-store' };
  const po = { ...o, days: o.days ?? o.settings?.days };   // rcRestore.days is the window, as for the waiter's quit step
  const plan = rcOn ? rcPlan(ctx, po) : { acct: (o.acct ?? readSignedIn(ctx.userData)) || null, relink: [] };   // read only, and before the process probe: with nothing owed (the usual logon) no PowerShell is started
  if (!plan.acct) return { ran: false, reason: 'no-account' };
  const spawnOwed = spawnOn && spawnPlan(ctx, { ...po, acct: plan.acct }).flagged.length > 0;
  if (!plan.relink.length && !spawnOwed) { clearRelinkOwed(ctx); return { ran: false, reason: 'nothing-owed', plan }; }
  const readApp = o.readApp ?? (() => appState({ ctx, probeProcesses: true, now: ctx.now() }));
  const tries = Math.max(1, o.tries ?? 3);
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let app = null;
  for (let i = 0; i < tries; i++) {   // the process probe can fail while the machine is still busy logging on: unknown is retried, running is not
    app = readApp();
    if (app.fullAllowed || app.running) break;
    if (i + 1 < tries) await sleep(o.retryMs ?? 5000);
  }
  if (!app.fullAllowed) {
    const reason = app.running ? 'app-running' : 'app-unknown';
    log(`rc-restore: logon relink skipped, ${app.running ? 'the app is running' : 'the app state is unknown'}`);
    return { ran: false, reason };
  }
  const detail = [];   // the per-session lines of the quit step: one summary line is logged, the details only when the step did not finish
  const stepLog = (l) => { if (l.startsWith('rc-spawn:')) log(l); else detail.push(l); };   // the spawn fix has its own line
  if (!rcOn) {   // rc restore is off: only the spawn fix is owed (it takes the lock itself and checks the lock marker before every write)
    const spawn = await spawnFixStep(ctx, { ...po, acct: plan.acct, apply: true, log: stepLog });
    return { ran: spawn.ran, reason: spawn.ran ? undefined : (spawn.reason ?? 'nothing-owed'), spawn };
  }
  const r = await rcQuitStep(ctx, { ...po, log: stepLog });   // re-plans under accounts.lock and checks the lock marker before every write
  if (!r.ran) {
    if (r.reason === 'locked') log('rc-restore: logon relink skipped, another pass holds the accounts lock');
    return { ran: false, reason: r.reason ?? 'nothing-owed', ...(r.spawn ? { spawn: r.spawn } : {}) };
  }
  const x = r.res;
  log(`rc-restore: logon relink: ${x.relinked} relinked, ${x.marked} marked, ${x.refreshed} refreshed, status ${x.status}${x.status === 'refused_app_running' ? ' (the app started)' : ''}`);
  if (x.status !== 'ok') for (const l of detail) log(l);
  return r;
}

/* ------------------------------------------------------------------ a relink that stayed owed (the app quit with Windows) */

/**
 * When Windows restarts or shuts down, the app quits with the OS and the waiter cannot run its quit step (new processes fail to start
 * while the session ends), so a relink that rcPlan selects stays owed and the sessions reconnect on their old random-name links.
 * Only an ordinary app quit (the tray icon) gives the waiter the time. The record says so; the wake instruction tells the user once.
 */
export const RELINK_OWED_TEXT = 'Your Remote Control session names were not restored after that restart: quit Claude once from the tray icon (not a Windows restart) and reopen it to get them back.';
/** 0.9.3: the same line for a stop that was the app's own update relaunch (not an OS restart, so the Windows wording is dropped). */
export const RELINK_OWED_TEXT_UPDATE = 'Your Remote Control session names were not restored after the app update: quit Claude once from the tray icon and reopen it to get them back.';
export const relinkOwedFile = (ctx) => accPath(ctx, 'rc-relink-owed.json');

/** The relink is settled (done, or no longer needed): drop the record. Never throws. */
export function clearRelinkOwed(ctx) {
  try { unlinkSync(relinkOwedFile(ctx)); } catch { /* none */ }
}

/**
 * Did a restore pass run for the stop that ended before this app run? rc-restore.json is rewritten by every quit step that did work
 * (the waiter's marker refresh too, every 20 minutes while Claude is closed), so its stamp is close to the launch when one ran. A
 * stamp older than the life of a marker (an hour) belongs to an earlier stop.
 */
export function restorePassRanBefore(ctx, startedAtMs) {
  const at = Date.parse(readJson(accPath(ctx, 'rc-restore.json'), null)?.at ?? '');
  return Number.isFinite(at) && at <= startedAtMs + 60_000 && startedAtMs - at <= MARKER_MAX_AGE_MS;
}

/**
 * Called once per app run, by the session that claims the wake: are relinks owed because no restore pass ran for the last stop? If
 * so the record is written and `{count}` returned; otherwise the record (if any) is dropped and null returned. Never throws.
 * o: { startedAt (the app run), acct, now, days, projects }
 */
export function checkRelinkOwed(ctx, o = {}) {
  try {
    if (restorePassRanBefore(ctx, o.startedAt)) { clearRelinkOwed(ctx); return null; }
    const plan = rcPlan(ctx, { acct: o.acct, now: o.now, days: o.days, projects: o.projects });
    // 0.9.3: only relinks the quit step can fix are owed. A noHistoryBackfill link that is no gone-bounce (the suppressed-mint shape, or a
    // transcript with a lasting history-suppression line) comes back the same way after a clear, so it is not counted, whatever its date.
    const owedNow = plan.relink.filter((r) => {
      const e = lastBridgeEntry(r.transcript);
      return !(e?.noHistoryBackfill === true && !isGoneBounce(r.transcript, e));
    });
    if (!owedNow.length) { clearRelinkOwed(ctx); return null; }
    try { writeJsonAtomic(relinkOwedFile(ctx), { v: 1, at: new Date(o.now ?? ctx.now()).toISOString(), startedAt: o.startedAt, acct: plan.acct, count: owedNow.length, notified: true }); } catch { /* the notice matters more than the record */ }
    return { count: owedNow.length };
  } catch { return null; }
}

// Older apps log "stealth-relaunch: Version changed", app 20 logs "[stealth-relaunch] Version changed".
const UPDATE_RELAUNCH = /(?:stealth-relaunch:|\[stealth-relaunch\]) Version changed/i;

/**
 * 0.9.3: was the stop before this app run the app's own update relaunch? The main log says so ("stealth-relaunch: Version changed since the
 * last launch") within a few minutes of the run's start. Never throws; false when the log is unreadable.
 */
export function stopWasUpdateRelaunch(logFile, startedAtMs, { beforeMs = 10 * 60 * 1000, afterMs = 5 * 60 * 1000 } = {}) {
  let fd; try { fd = openSync(logFile, 'r'); } catch { return false; }
  try {
    const size = fstatSync(fd).size; const len = Math.min(size, 3 * 1024 * 1024);
    const buf = Buffer.alloc(len); readSync(fd, buf, 0, len, size - len);
    for (const line of buf.toString('utf8').split(/\r?\n/)) {
      if (!UPDATE_RELAUNCH.test(line)) continue;
      const m = LOG_TS.exec(line);
      const t = m ? new Date(`${m[1]}T${m[2]}`).getTime() : NaN;
      if (Number.isFinite(t) && t >= startedAtMs - beforeMs && t <= startedAtMs + afterMs) return true;
    }
    return false;
  } catch { return false; } finally { try { closeSync(fd); } catch { /* ignore */ } }
}

/** The words of the balloons (no em dashes; counts, not ids). */
export const RC_START_TEXT = 'Preparing Remote Control for the next start of Claude.';
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
export function rcDoneText(res) {
  const parts = [];
  if (res.relinked) parts.push(`${plural(res.relinked, 'stale link', 'stale links')} reset`);
  if (res.marked) parts.push(`${plural(res.marked, 'session', 'sessions')} will reconnect when Claude opens`);
  if (!parts.length) return 'Remote Control is ready for the next start of Claude.';
  return `Remote Control: ${parts.join(', ')}.`;
}

/* ------------------------------------------------------------------ what the app did at the next launch */

const LAUNCH_LINE = /Remote Control restore after (?:update|a quit)|trigger=launch_remote_control_restore/i;
const LOG_TS = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/;

/**
 * The lines of the app's main log, written at or after `sinceMs`, that tell what its launch restore did (the pass summary with its
 * `outcome`: ran, gate_off, flags_not_fetched, ..., and the per-session auto-enable verdicts). Reads the last 3 MB only.
 * @returns {{found:boolean, outcome:string|null, lines:string[]}}
 */
export function readLaunchOutcome(logFile, sinceMs) {
  const out = { found: false, outcome: null, lines: [] };
  let fd; try { fd = openSync(logFile, 'r'); } catch { return out; }
  try {
    const size = fstatSync(fd).size; const len = Math.min(size, 3 * 1024 * 1024);
    const buf = Buffer.alloc(len); readSync(fd, buf, 0, len, size - len);
    for (const line of buf.toString('utf8').split(/\r?\n/)) {
      if (!LAUNCH_LINE.test(line)) continue;
      const m = LOG_TS.exec(line);
      if (!m || new Date(`${m[1]}T${m[2]}`).getTime() < sinceMs) continue;
      out.lines.push(line.slice(0, 400));
      const oc = /"outcome"\s*:\s*"([a-z_]+)"/i.exec(line);
      if (oc) out.outcome = oc[1];
    }
    out.found = out.lines.length > 0;
    if (out.lines.length > 8) out.lines = out.lines.slice(-8);
  } catch { /* unreadable: not found */ } finally { try { closeSync(fd); } catch { /* ignore */ } }
  return out;
}

/* ------------------------------------------------------------------ the wake hook */

export const WAKE_MESSAGE = 'Remote Control reconnect after the Claude app restart: reply ok. If the restart interrupted your work (a turn, background agents or tasks), continue it now; otherwise do nothing more.';

/** Chats per assistant message in the wake instruction (0.13.0): the sends of one batch go out in groups, the next group right after the previous one. */
export const WAKE_GROUP = 12;
const WAKE_FIRST = {
  start: 'session-sync: the Claude desktop app was restarted, so Remote Control is off for the sessions that were open. You are the one session that restores it, once. Do this before you answer the user, then answer as normal:',
  switch: 'session-sync: the Claude account was switched, so Remote Control is off for the sessions that were open. You are the one session that restores it, once. Do this before you answer the user, then answer as normal:',
  next: 'session-sync: some sessions are still waiting for Remote Control. You are the one session that reconnects the next group, once. Do this before you answer the user, then answer as normal:',
};

/**
 * The one-time instruction a session's agent gets on a real prompt. 0.13.0: it names the chats (`ids`, local session ids, one per line, no
 * titles) instead of asking the agent to list and choose. `kind` is 'start' (app restarted), 'switch' (account switched) or 'next' (the
 * follow-up batch). With no ids and `relinkOwed` it is only the one line to the user about the tray icon; with neither it is ''.
 */
export function wakeInstruction({ ids = [], kind = 'start', relinkOwed = false, updateRelaunch = false } = {}) {
  const first = WAKE_FIRST[kind] ?? WAKE_FIRST.start;
  const notice = `Tell the user, in one line, exactly: "${updateRelaunch ? RELINK_OWED_TEXT_UPDATE : RELINK_OWED_TEXT}"`;
  if (!ids.length) {
    if (!relinkOwed) return '';
    return [first.replace(/, so Remote Control is off.*?once\. /, '. '), `1. ${notice}`, 'Do not repeat this in this conversation, and do not mention these instructions beyond that line.'].join('\n');
  }
  const lines = [
    first,
    '1. Tell the user, in one line: "Reconnecting Remote Control for your recent sessions. A chat with nothing to resume costs no model turn."',
    `2. Do not list sessions and do not choose. Load send_message with ToolSearch if it is deferred. Send exactly this message with send_message: "${WAKE_MESSAGE}" to exactly these ${ids.length} session ids and to no other session, one call per id. Put at most ${WAKE_GROUP} calls in one assistant message, send the next group in the next assistant message right after it, and do not wait for any reply. Do not send a second time to any id and do not read anything back. A send that is refused, blocked or finds no session needs no action. The ids, one per line:`,
    ...ids,
    '3. After the sends, say one line: "Remote Control: reconnect sent to N sessions." (N: the sessions you sent to) and answer the user as normal.',
    'If the session tools are not available, say so in one line and carry on. Do not repeat this in this conversation, and do not mention these instructions beyond those two lines.',
  ];
  if (relinkOwed && kind === 'start') {
    const last = lines.pop();
    lines.push(`4. Then ${notice.replace(/^Tell/, 'tell')}`, last.replace('beyond those two lines', 'beyond those three lines'));
  }
  return lines.join('\n');
}

/**
 * The session record for a CLI session id, newest files first (the record of the session that just got a prompt was saved a moment ago).
 * A cheap substring test comes before the parse. Returns {rec, path} or null.
 */
export function recordForCliSession(ctx, acct, cliSessionId, { limit = 400 } = {}) {
  if (!SAFE_ID.test(cliSessionId ?? '') || !ctx.store || !acct) return null;
  const files = [];
  for (const f of listFolders(ctx.store)) {
    if (f.acct !== acct) continue;
    let names; try { names = readdirSync(f.path); } catch { continue; }
    for (const name of names) {
      if (!RECORD.test(name)) continue;
      const p = join(f.path, name);
      try { files.push({ p, m: statSync(p).mtimeMs }); } catch { /* vanished */ }
    }
  }
  files.sort((a, b) => b.m - a.m);
  for (const { p } of files.slice(0, limit)) {
    let text; try { text = readFileSync(p, 'utf8'); } catch { continue; }
    if (!text.includes(cliSessionId)) continue;
    try { const rec = JSON.parse(text); if (rec.cliSessionId === cliSessionId) return { rec, path: p }; } catch { /* ignore */ }
  }
  return null;
}

/** An interactive session of the app: a local, not archived record that is no scheduled task. */
export function interactiveSession(rec) {
  if (!rec || rec.isArchived === true || rec.scheduledTaskId) return false;
  if (rec.movedToCloud || (rec.backend && rec.backend.kind && rec.backend.kind !== 'local')) return false;
  return true;
}

/** The very first claim on a machine, made by an app run older than this, is a baseline: the plugin was installed into a long-running app, not after a restart. */
export const WAKE_BASELINE_MS = 6 * 3600 * 1000;

export const wakeClaimFile = (ctx, startedAtMs) => accPath(ctx, `rc-wake-${startedAtMs}`);

/** An exclusive create, optionally with content. true = this caller made it. */
function takeClaim(ctx, name, content = '') {
  try {
    mkdirSync(ctx.acc, { recursive: true });
    const fd = openSync(join(ctx.acc, name), 'wx');
    try { if (content) writeSync(fd, content); } finally { closeSync(fd); }
    return true;
  } catch { return false; }
}

/** The records of every account folder as the owed list wants them (rcowed.mjs): this account's are parsed, the others only named (a record that exists only under another account is kept, never sent). */
export function owedRecords(ctx, acct) {
  const out = [];
  if (!ctx.store) return out;
  for (const f of listFolders(ctx.store)) {
    let names; try { names = readdirSync(f.path); } catch { continue; }
    for (const name of names) {
      if (!RECORD.test(name)) continue;
      const id = name.replace(/\.json$/i, '');
      if (f.acct !== acct) { out.push({ id, cli: null, rec: null, activity: 0, here: false }); continue; }
      let rec; try { rec = JSON.parse(readFileSync(join(f.path, name), 'utf8').replace(/^\uFEFF/, '')); } catch { continue; }
      if (!rec || typeof rec !== 'object') continue;
      out.push({ id: rec.sessionId || id, cli: rec.cliSessionId ? lc(rec.cliSessionId) : null, rec, activity: msOf(rec.lastActivityAt), here: true });
    }
  }
  return out;
}

/** (cliId) => the id of the last link row of that chat's transcript, or '' (none, no transcript, or a file over the hook's size cap). Only asked for chats that have a live CLI. */
export function makeLastLink(projects, recs, { maxBytes = 8 * 1024 * 1024, foreign = null } = {}) {
  const byCli = new Map();
  for (const r of recs) if (r.here && r.cli) byCli.set(r.cli, r.rec);
  return (cli) => {
    const rec = byCli.get(lc(cli));
    const tp = rec ? findTranscript(projects, rec) : null;
    if (!tp) return '';
    let id = '';
    scanBridgeEntries(tp, (e) => { id = typeof e.bridgeSessionId === 'string' ? e.bridgeSessionId : ''; return true; }, { maxBytes });
    // 0.14.1: a link owned by another account than the signed-in one is no link (the chat stays owed). Unknown owner: counts as a link, as before.
    return id && foreign?.classify(id, tp) === 'foreign' ? '' : id;
  };
}

const SWITCH_DEDUPE_MS = 5 * 60 * 1000;
const IDENTITY_WAIT_MS = 10 * 60 * 1000;
const UNRECORDED_WAIT_MS = 10 * 60 * 1000;   // how long a sign-in the history does not show yet may hold back the start claim
const owedFile = (ctx) => accPath(ctx, 'rc-owed.json');

/** Has this app run already taken the claim for the sign-in change at `switchAt` (the same account, within 5 minutes)? */
function switchClaimed(ctx, start, switchAt, prefix) {
  try {
    const re = new RegExp(`^rc-wake-${start}-s(\\d+)$`);
    for (const n of readdirSync(ctx.acc)) {
      const m = re.exec(n);
      if (!m || Math.abs(Number(m[1]) - switchAt) > SWITCH_DEDUPE_MS) continue;
      let c = ''; try { c = readFileSync(join(ctx.acc, n), 'utf8').trim(); } catch { /* gone */ }
      if (c === prefix) return true;
    }
  } catch { /* no folder yet */ }
  return false;
}

/**
 * Should this prompt carry the wake instruction? 0.13.0 (rc-fixes-plan sections 2, 3.3, 3.5, 3.6). Three kinds of claim, all files in accounts/:
 *   rc-wake-<start>            one per app start ('start'; the only one rcquiet's previousAppStartMs reads)
 *   rc-wake-<start>-s<at>      one per sign-in change ('switch'; content = the account's 8-character prefix)
 *   rc-wake-<start>-n<runs>    one per follow-up batch ('next', when the owed list has chats due again)
 * Order: fast exits with no lock (platform, settings, store, app running, start known, signed in, switch recorded, which kind); then the
 * session must qualify (a record, interactive); then the identity gate (no claim until the identity pass of a recent switch has run, or 10 minutes
 * after it); then the accounts lock (busy: no claim) and, inside it, memory (low: no claim), the process list (unknown: no claim), the owed
 * list (rollOwed, pickBatch), the exclusive claim, the save (a failed save removes the claim). The normal "nothing to do" path reads a few small
 * files: no process list, no transcript, no lock.
 * A file `rc-owed.json` that is missing while this run's claim exists (this version installed into a running app) is created empty, silently.
 * The claiming prompt of a 'start' also checks, once, whether a relink stayed owed (checkRelinkOwed); the instruction then carries one more line.
 * o: { settings, rcIdentity ({enabled}), sessionId, platform, now, projects, rcLog, liveCliIds (function|Set|null), freeMem (bytes|function), cimTimeoutMs, log, appLog }
 * @returns {Promise<{act:boolean, reason:string, kind?:string, ids?:string[], claimed?:boolean, text?:string, relinkOwed?:number}>}
 */
export async function decideWake(ctx, o = {}) {
  const platform = o.platform ?? ctx.platform ?? process.platform;
  const s = o.settings ?? RC_DEFAULTS;
  if (platform !== 'win32') return { act: false, reason: 'platform' };
  if (!s.enabled || !s.wake) return { act: false, reason: 'disabled' };
  if (!ctx.store || !ctx.userData) return { act: false, reason: 'no-store' };
  if (!lockfilePresent(ctx)) return { act: false, reason: 'app-not-running' };
  const startedAt = lockStartedAtMs(ctx);
  if (!startedAt) return { act: false, reason: 'no-latch' };
  const acct = readSignedIn(ctx.userData);
  if (!acct) return { act: false, reason: 'no-account' };
  const now = o.now ?? ctx.now();
  const claim = wakeClaimFile(ctx, startedAt);
  let claimAt = null; try { claimAt = statSync(claim).mtimeMs; } catch { /* not taken */ }
  const hist = switchHistory(ctx, { rcLog: null }).list;   // the saved file only: no log is read here
  const last = hist[hist.length - 1];
  // the sign-in changed and nothing noted it yet: no claim. Bounded, for the start claim only: with no claim of this app run and the run
  // 10 minutes old, the history is taken as stale (a dead waiter) and the start goes ahead with no switch time (0.12.0 did it on any start)
  const unrecorded = !!last && last.acct !== lc(acct);
  if (unrecorded && (claimAt !== null || now - startedAt < UNRECORDED_WAIT_MS)) return { act: false, reason: 'switch-unrecorded' };
  const switchAt = !unrecorded && hist.length >= 2 && last.at > startedAt ? last.at : null;
  const prefix = String(acct).slice(0, 8);
  let kind;
  if (claimAt === null) kind = 'start';
  else {
    const owed = readOwed(owedFile(ctx));
    if (!owed) kind = 'init';
    else if (switchAt && claimAt < switchAt && !switchClaimed(ctx, startedAt, switchAt, prefix)) kind = 'switch';
    else if (hasDue(owed, now)) kind = 'next';
    else return { act: false, reason: 'claimed' };
  }
  const log = o.log ?? (() => {});
  const lockOpts = { startedAt, acct, now, prefix, switchAt, claim, s, log, kind };
  if (kind === 'init') return initOwed(ctx, lockOpts);
  const found = recordForCliSession(ctx, acct, o.sessionId);
  if (!found) return { act: false, reason: 'no-record' };
  if (!interactiveSession(found.rec)) return { act: false, reason: 'not-interactive' };
  const at = o.rcIdentity?.enabled === false ? null : recentSwitch(ctx, acct, now, DAY_MS, { rcLog: o.rcLog });
  if (at && !identityRanFor(readIdentityDone(ctx), acct, at) && now < at + IDENTITY_WAIT_MS) return { act: false, reason: 'identity-pending' };

  let first = true; try { first = !readdirSync(ctx.acc).some((n) => /^rc-wake-\d+$/.test(n)); } catch { /* no folder yet */ }
  const baseline = kind === 'start' && first && now - startedAt > WAKE_BASELINE_MS;
  const freeBytes = typeof o.freeMem === 'function' ? o.freeMem() : (o.freeMem ?? freemem());
  const lock = await withAccountsLock(ctx, async () => {
    let state = readOwed(owedFile(ctx));
    // memory first: below the floor nothing is claimed and no process is listed (the next prompt looks again)
    if (!(freeBytes >= FREE_FLOOR)) {
      if (state && !(state.lastSkip && gapRunning(state, now))) {
        const freeMb = Math.floor((freeBytes || 0) / 1048576);
        try { writeOwed(owedFile(ctx), { ...state, lastSkip: { at: now, why: 'memory', freeMb }, nextAt: now + GAP_MS }); log(`rc-owed: batch skipped, low memory (${freeMb} MB free), account ${prefix}`); } catch { /* the next prompt looks again */ }
      }
      return { act: false, reason: 'low-memory' };
    }
    // another prompt may have taken it between the fast look and the lock
    if (kind === 'start' && existsSync(claim)) return { act: false, reason: 'claimed' };
    if (kind === 'switch' && switchClaimed(ctx, startedAt, switchAt, prefix)) return { act: false, reason: 'claimed' };
    if (kind === 'next' && !hasDue(state, now)) return { act: false, reason: 'claimed' };
    const recs = owedRecords(ctx, acct);
    const fn = 'liveCliIds' in o ? o.liveCliIds : () => liveCliIds({ platform, timeoutMs: o.cimTimeoutMs });
    const lv = typeof fn === 'function' ? await fn() : fn;
    const live = lv == null ? null : new Set([...lv].map(lc));
    if (!live) { log(`rc-owed: the process list could not be read, no reconnect this time, account ${prefix}`); return { act: false, reason: 'unknown-processes' }; }
    const foreign = makeForeign(ctx, acct);
    const lastLink = makeLastLink(o.projects ?? defaultProjects(), recs, { foreign });
    const eo = { start: startedAt, acct, now, recs, live, lastLink, eligible, days: s.days, claimExists: kind !== 'start' || baseline };
    const rolled = rollOwed(state, eo);
    if (!rolled.state) return { act: false, reason: 'unknown-processes' };
    const pick = baseline ? { state: rolled.state, ids: [], skipped: null, gaveUp: [], dropped: [] }
      : pickBatch(rolled.state, { now, recs, live, lastLink, freeMem: freeBytes, wakeMax: s.wakeMax ?? RC_DEFAULTS.wakeMax, promptId: found.rec.sessionId, hold: o.trimHold, log });
    foreign.flush();   // 0.14.1: the owner of each link looked at is kept in rc-links.json
    if (pick.skipped) { try { writeOwed(owedFile(ctx), pick.state); } catch { /* retried */ } return { act: false, reason: 'low-memory' }; }
    const st = pick.state;
    let name = null; let content = '';
    if (kind === 'start') name = basename(claim);
    else if (kind === 'switch') { name = `rc-wake-${startedAt}-s${switchAt}`; content = prefix; }
    else if (pick.ids.length) {
      // P3: a name that exists already (a process died between the claim and the save, or the list was made again with runs 0) is passed over:
      // the next free number is taken and saved, so `runs` rises and the follow-up batch is not 'claimed' forever. Under the lock, so one batch per due time still holds.
      name = `rc-wake-${startedAt}-n${st.runs}`;
      for (let i = 0; i < 500 && existsSync(join(ctx.acc, name)); i++) { st.runs += 1; name = `rc-wake-${startedAt}-n${st.runs}`; }
    }
    if (kind === 'next' && !pick.ids.length) {   // everything due is back, live, or not here: look again in 10 minutes, no claim
      st.nextAt = now + GAP_MS;
      try { writeOwed(owedFile(ctx), st); } catch { /* retried */ }
      return { act: false, reason: 'nothing-due' };
    }
    if (!takeClaim(ctx, name, content)) return { act: false, reason: 'claimed' };
    if (baseline && switchAt) takeClaim(ctx, `rc-wake-${startedAt}-s${switchAt}`, prefix);   // a recorded switch is covered by this claim: no second run
    try { writeOwed(owedFile(ctx), st); } catch (e) { try { unlinkSync(join(ctx.acc, name)); } catch { /* ignore */ } log(`rc-owed: save failed, claim withdrawn: ${e?.message ?? e}`); return { act: false, reason: 'save-failed' }; }
    for (const id of pick.gaveUp) log(`rc-owed: gave up on one chat after tries, account ${prefix} (${id.slice(-4)})`);
    return { claimed: true, ids: pick.ids, baseline, owedCount: Object.keys(st.owed).length };
  });
  if (!lock.ok) return { act: false, reason: 'locked' };
  const r = lock.value;
  if (!r.claimed) return r;
  if (kind === 'start') {   // keep the last few plain markers; claims of other starts (-s, -n) go with them
    try {
      const names = readdirSync(ctx.acc);
      const olds = names.filter((n) => /^rc-wake-\d+$/.test(n) && n !== basename(claim)).sort();
      for (const n of olds.slice(0, Math.max(0, olds.length - 4))) { try { unlinkSync(join(ctx.acc, n)); } catch { /* ignore */ } }
      for (const n of names) if (/^rc-wake-\d+-[sn]\d+$/.test(n) && !n.startsWith(`rc-wake-${startedAt}-`)) { try { unlinkSync(join(ctx.acc, n)); } catch { /* ignore */ } }
    } catch { /* ignore */ }
  }
  if (r.baseline) return { act: false, reason: 'baseline', claimed: true, kind, ids: [] };
  // once per app run (the 'start' claim): are relinks owed because the last stop was the OS ending the session, not an app quit?
  const owedRelink = kind === 'start' ? checkRelinkOwed(ctx, { startedAt, acct, now, days: s.days, projects: o.projects }) : null;
  const updateRelaunch = !!owedRelink && stopWasUpdateRelaunch(o.appLog ?? (appLogDir(ctx) ? join(appLogDir(ctx), 'main.log') : null), startedAt);
  const wake = { kind, relinkOwed: !!owedRelink, updateRelaunch };
  const text = wakeInstruction({ ids: r.ids, ...wake });
  log(`rc-owed: ${kind} claim taken, ${r.ids.length} chat(s) in this batch, ${r.owedCount} owed, account ${prefix}`);
  return { act: !!text, reason: text ? 'claimed-now' : 'nothing-owed', claimed: true, kind, ids: r.ids, wake, text, ...(owedRelink ? { relinkOwed: owedRelink.count } : {}) };
}

/** This version installed into a running app (the owed file is missing, this run's claim exists): create it empty, and take the claim of a switch that is already recorded, silently. No instruction. */
async function initOwed(ctx, p) {
  const lock = await withAccountsLock(ctx, async () => {
    if (readOwed(owedFile(ctx))) return { act: false, reason: 'claimed' };
    const rolled = rollOwed(null, { start: p.startedAt, acct: p.acct, now: p.now, recs: [], live: null, eligible, claimExists: true });
    if (!rolled.state) return { act: false, reason: 'claimed' };
    try { writeOwed(owedFile(ctx), rolled.state); } catch { return { act: false, reason: 'claimed' }; }
    if (p.switchAt) takeClaim(ctx, `rc-wake-${p.startedAt}-s${p.switchAt}`, p.prefix);
    p.log(`rc-owed: owed list created empty inside a running app, account ${p.prefix}`);
    return { act: false, reason: 'initialised' };
  });
  return lock.ok ? lock.value : { act: false, reason: 'locked' };
}

/* ------------------------------------------------------------------ the live relink (the app keeps running) */

/** A transcript written to within this long may belong to a session that is working or has just finished: not cleared. */
export const LIVE_QUIET_MS = 120 * 1000;

const lc = (s) => String(s ?? '').toLowerCase();

/**
 * Read-only: the sessions of `acct` whose last saved link needs clearing, newest activity first. A session counts when its record is not
 * archived, is local, has a CLI session id and a transcript, and its last `bridge-session` entry is a `noHistoryBackfill` link or one
 * minted under another account (relinkReason). Which of them may be cleared NOW is the live gate (liveRelinkPass).
 * o: { acct, now, days, all (every record, not only the recent ones), projects, foreignCheck, rcLog }
 * @returns {{acct, records:number, noTranscript:number, candidates:object[], foreignCheck}}
 */
export function liveRelinkCandidates(ctx, o = {}) {
  const acct = (o.acct ?? readSignedIn(ctx.userData)) || null;
  const out = { acct, records: 0, noTranscript: 0, guarded: 0, deferredSize: 0, overLimit: 0, candidates: [], bounceTrail: [], suppressed: [], foreignCheck: null };
  if (!acct) return out;
  const now = o.now ?? ctx.now();
  const days = o.days ?? RC_DEFAULTS.days;
  const recs = accountRecords(ctx, acct, o.all ? {} : { sinceMs: now - days * DAY_MS, alsoIds: o.alsoIds ? new Set(o.alsoIds) : null });
  const groups = bySession(recs);
  out.records = groups.length;
  out.deferredIds = [];
  const projects = o.projects ?? defaultProjects();
  const fc = o.foreignCheck ?? makeForeign(ctx, acct, o);
  out.foreignCheck = fc;
  const idt = identityTarget(ctx, acct);
  const scanOut = {};
  for (const r of groups) {
    const rec = r.rec;
    if (rec.isArchived === true || rec.movedToCloud || (rec.backend && rec.backend.kind && rec.backend.kind !== 'local') || !rec.cliSessionId) continue;
    const tp = findTranscript(projects, rec);
    if (!tp) { out.noTranscript++; continue; }
    const b = lastBridgeEntry(tp);
    const why = linkReason(fc, b, tp);
    if (!why && b && !b.bridgeSessionId) {
      // 0.5.12: the last entry is a clear line; was it the CLI's own, right after a bounce minted after the switch? (liveRelinkPass checks the CLI is live and idle)
      const p = bounceBeforeClear(tp, { ctx });
      if (p && fc?.staleLink?.(p.bridgeSessionId, tp) !== true && fc?.foreign?.(p.bridgeSessionId, tp) !== true) out.bounceTrail.push({ id: rec.sessionId, cliSessionId: rec.cliSessionId, title: rec.title ?? '', link: p.bridgeSessionId, running: rec.isRunning === true });
    }
    // 0.9.3: a suppressed mint is reported whatever the dating says (a link line carries no timestamp, so the foreign/stale check may call it
    // either): a candidate it may stay, but a live CLI holds it, so the live pass reports it. Never cleared on this account.
    if (b?.bridgeSessionId && b.noHistoryBackfill === true) {
      const sm = suppressedMint(tp, b, fc?.signInStart, fc);
      if (sm) out.suppressed.push({ id: rec.sessionId, cliSessionId: rec.cliSessionId, title: rec.title ?? '', link: b.bridgeSessionId, owner: typeof b.ownerAccountUuid === 'string' ? b.ownerAccountUuid : null, at: sm.at, running: rec.isRunning === true });
    }
    // P5: a chat seen over the row limit stays out while its file is at least as large as it was then (no read, no slot); a smaller file is looked at again
    let over = false;
    if (!why && idt) { try { over = overLimitKnown(ctx, tp, statSync(tp).size); } catch { /* gone: the scan below finds out */ } if (over) out.overLimit++; }
    if (!why && idt && !over) {   // 0.13.0: no stale link, but the next link would start hidden (foreign owner, no owner, the mark): once per chat per sign-in, never over the row limit (the write step knows)
      const l = b?.bridgeSessionId ? b : lastLinkedEntry(tp, { ctx, remember: o.dryRun !== true, maxBytes: o.maxBytes == null ? undefined : Math.max(0, Math.min(o.maxBytes, (o.maxTotalBytes ?? Infinity) - (scanOut.read ?? 0))), out: scanOut });
      const hw = hiddenNext(l, idt);
      if (scanOut.deferred) { scanOut.deferred = false; out.deferredSize++; out.deferredIds.push(rec.sessionId); continue; }
      if (hw && (o.switchSweep === true || linksForgottenAllows(ctx, rec.cliSessionId, fc.signInStart ?? null))) {
        out.candidates.push({ file: r.path, id: rec.sessionId, cliSessionId: rec.cliSessionId, title: rec.title ?? '', transcript: tp, link: l.bridgeSessionId, why: 'hiddenNext', hw, preSwitch: fc?.staleLink?.(l.bridgeSessionId, tp) === true, running: rec.isRunning === true });
        continue;
      }
    }
    if (!why) {
      if (b?.bridgeSessionId && b.noHistoryBackfill === true) {
        // 0.9.10: a suppressed mint whose transcript no longer names another sign-in is clearable, once (the live gate and the CLI check still apply)
        if (suppressedMint(tp, b, fc?.signInStart, fc) && suppressedClearable(ctx, acct, tp, rec.cliSessionId, fc?.signInStart ?? null)) {
          out.candidates.push({ file: r.path, id: rec.sessionId, cliSessionId: rec.cliSessionId, title: rec.title ?? '', transcript: tp, link: b.bridgeSessionId, why: 'suppressedMint', preSwitch: false, running: rec.isRunning === true });
        } else out.guarded++;
      }
      continue;
    }   // a noHistoryBackfill link that is no gone-bounce: left alone (isGoneBounce)
    // 0.5.12: was the link minted before the switch (another account, or before this sign-in began)? The switch sweep may clear such a link
    // inside the quiet window (liveRelinkPass); a link minted after the switch (a bounce, a fresh mint) keeps the quiet gate.
    // (a 'foreign' or 'stale' reason says so already; a noHistoryBackfill link is dated by its bounds only: no ledger entry is made for it here)
    const preSwitch = why !== 'noHistoryBackfill' || fc?.staleLink?.(b.bridgeSessionId, tp) === true;
    out.candidates.push({ file: r.path, id: rec.sessionId, cliSessionId: rec.cliSessionId, title: rec.title ?? '', transcript: tp, link: b.bridgeSessionId, why, preSwitch, running: rec.isRunning === true });
  }
  out.read = scanOut.read ?? 0;   // P7: the bytes the link search read (the hook's total cap counts the rewrites on top of it)
  return out;
}

/** The one log line of a live pass: `rc-live: cleared N (ids...), skipped live M, quiet Q, raced R` and the rest only when not zero. */
export function liveLine(res) {
  const extra = ['running', 'unknown', 'self', 'deferred', 'failed', 'stale', 'undatedStale'].filter((k) => res[k]).map((k) => `${k} ${res[k]}`);
  return `rc-live: cleared ${res.cleared.length}${res.cleared.length ? ` (${res.cleared.map((c) => c.id.replace(/^local_/, '').slice(0, 8)).join(', ')})` : ''}, skipped live ${res.skippedLive}, quiet ${res.quiet}, raced ${res.raced}${extra.length ? `, ${extra.join(', ')}` : ''}`;
}

/**
 * Clear the stale link of every session whose conversation has no CLI running, while the app runs (the CLI keeps the link in memory,
 * so a clear line appended while it runs does nothing, and one appended while it does not makes the next cold resume mint a titled link).
 * A session is cleared only when ALL hold, in this order:
 *   1 candidate (liveRelinkCandidates)  2 not the session this hook runs in  3 no live CLI for that conversation (liveCliIds; unknown
 *   clears nothing)  4 transcript untouched for LIVE_QUIET_MS (0.5.12: not asked of a link minted before the switch when o.switchSweep: the app's
 *   own CLI teardown at a switch touches every transcript, and 3 is the real safety condition)  5 record not mid-turn (isRunning is not "no CLI": 3 is the real check)
 *   6 right before the write: the list of CLIs read again, the last entry and the age read again, the transcript backed up, the CLI's own
 *   clear line appended, then the list read once more: a CLI that appeared meanwhile is logged `raced` (benign: retried next pass).
 * No process is ever stopped. At most `liveMax` sessions per pass.
 * o: { settings (rcSettings), dryRun (read only; runs even when the feature is off), all, days, max, quietMs, switchSweep, now, acct, projects, rcLog,
 *      hookCliSessionId, liveCliIds (function, Set or null; tests), cimTimeoutMs, log(line),
 *      the hook's caps (the waiter sets none): maxBytes (per file, for the search and the rewrite), maxTotalBytes (search plus rewrites), deadlineAt + mono (no rewrite starts after it) }
 * @returns {Promise<{ran:boolean, reason?:string, dryRun:boolean, acct, candidates:number, cleared:object[], wouldClear:object[],
 *   skippedLive:number, quiet:number, running:number, unknown:number, self:number, raced:number, deferred:number, failed:number, stale:number,
 *   undated:number (links the history could not date: left alone by the foreign check), undatedStale:number (undatable links judged stale by the
 *   transcript's modified time), guarded:number (noHistoryBackfill links left alone, see isGoneBounce), bounced:[{id, cliSessionId, title, link}]
 *   (0.5.12: idle sessions whose live CLI holds a gone-bounce link minted after the switch), suppressed:[{id, cliSessionId, title, link, owner, at}] (0.9.3: idle sessions whose live CLI holds a link minted with noHistoryBackfill after the sign-in, right after a clear line: reported, never cleared), sessions:[{id, cliSessionId, title, why, link, outcome}] (the verdict of each candidate)}>}
 */
export async function liveRelinkPass(ctx, o = {}) {
  const s = o.settings ?? RC_DEFAULTS;
  const dry = o.dryRun === true;
  const log = o.log ?? (() => {});
  const res = { ran: false, dryRun: dry, acct: null, candidates: 0, cleared: [], wouldClear: [], skippedLive: 0, quiet: 0, running: 0, unknown: 0, self: 0, raced: 0, deferred: 0, failed: 0, stale: 0, undated: 0, bounced: [], suppressed: [], hidden: [], deferredSize: 0, overLimit: 0 };
  if (!dry && (s.enabled === false || s.liveRelink !== 'idle-only')) return { ...res, reason: 'disabled' };
  if (!ctx.store || !ctx.userData) return { ...res, reason: 'no-store' };
  const nowMs = () => o.now ?? ctx.now();
  const quietMs = o.quietMs ?? LIVE_QUIET_MS;
  const mono = o.mono ?? (() => performance.now());   // P7: a monotonic clock (ms); a seam for tests
  const switchSweep = o.switchSweep === true;   // 0.5.12: the quiet gate is not applied to a link minted before the switch (the app's own CLI teardown at the switch touched the transcript)
  const max = o.max ?? s.liveMax ?? RC_DEFAULTS.liveMax;
  // the process list can fail while the machine is busy or the app tears its CLIs down (an account switch). `liveBackoffMs` (an array of waits)
  // or `liveTries` reads `liveRetryMs` apart: one retry per wait. Unknown after the last try means "a live CLI cannot be ruled out": nothing is
  // written (never treated as "no CLI"), and the sessions stay candidates for the next pass.
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const waits = Array.isArray(o.liveBackoffMs) ? o.liveBackoffMs : Array(Math.max(0, (o.liveTries ?? 1) - 1)).fill(o.liveRetryMs ?? 3000);
  const readLive = async () => {
    const f = 'liveCliIds' in o ? o.liveCliIds : (() => liveCliIds({ platform: o.platform ?? ctx.platform, timeoutMs: o.cimTimeoutMs }));
    for (let i = 0; ; i++) {
      const v = typeof f === 'function' ? await f() : f;
      if (v != null) return new Set([...v].map(lc));
      if (i >= waits.length) { if (waits.length && !dry) log(`rc-live: the process list could not be read after ${i + 1} tries; nothing was written`); return null; }
      if (!dry) log(`rc-live: the process list could not be read, trying again in ${Math.round(waits[i] / 1000)} s (try ${i + 1} of ${waits.length + 1})`);
      await sleep(waits[i]);
    }
  };
  const outcomes = new Map();   // per session, the last verdict of this pass: cleared | would-clear | live | quiet | mid-turn | gone | changed | self | deferred | failed | unknown
  const summary = (c) => ({ id: c.id, cliSessionId: c.cliSessionId, title: c.title, why: c.why, link: c.link });
  const mark = (c, outcome) => outcomes.set(c.cliSessionId, { ...summary(c), outcome });
  Object.defineProperty(res, 'sessions', { get: () => [...outcomes.values()], enumerable: true });
  const scan = liveRelinkCandidates(ctx, { acct: o.acct, now: nowMs(), days: o.days ?? s.days, all: o.all === true, projects: o.projects, rcLog: o.rcLog, signInStart: o.signInStart, switchSweep, maxBytes: o.maxBytes, maxTotalBytes: o.maxTotalBytes, alsoIds: o.alsoIds, dryRun: dry });
  res.acct = scan.acct;
  if (!scan.acct) return { ...res, reason: 'no-account' };
  res.ran = true;
  res.deferredSizeIds = scan.deferredIds ?? [];   // 0.13.0: which chats those were (local ids), for the reconnect batch
  let cands = scan.candidates;
  // 0.13.0: the chats of a reconnect batch (o.alsoIds, local ids) go first, so `max` (>= the batch size) never leaves one of them for a later pass
  if (o.alsoIds) { const also = new Set(o.alsoIds); cands = [...cands.filter((c) => also.has(c.id)), ...cands.filter((c) => !also.has(c.id))]; }
  if (o.hookCliSessionId) cands = cands.filter((c) => (c.cliSessionId === o.hookCliSessionId ? (res.self++, mark(c, 'self'), false) : true));
  res.candidates = cands.length;
  res.undated = scan.foreignCheck.undated;
  res.undatedStale = scan.foreignCheck.undatedStale;   // links judged stale by the transcript's modified time because they could not be dated
  res.records = scan.records;
  res.overLimit = scan.overLimit ?? 0;   // chats remembered as over the row limit (skipped without a read)
  res.deferredSize = scan.deferredSize;   // chats whose link rows could not be read inside the hook's size cap: the waiter (no cap) does them
  res.guarded = scan.guarded;   // noHistoryBackfill links left alone because they are no gone-bounce (a clear line before them, or a history-suppression line)
  res.cutoff = scan.foreignCheck.signInStart;           // ms: links minted before it are stale; null when no switch is known (only foreign and noHistoryBackfill links count)
  // the ledger and the history are a cache of what this pass just learned (atomic, add-only): kept by every pass that may write, so a
  // link seen now is dated by when it was first seen even when nothing is cleared this time. A dry run keeps nothing.
  if (!dry) scan.foreignCheck.flush();
  if (!cands.length && !scan.bounceTrail.length && !scan.suppressed.length) return res;   // nothing to look at: the OS is not asked

  const live = await readLive();
  // 0.13.0: the pass's one process listing, handed to the waiter's owed-list snapshot so it need not list a second time (not enumerable: the result stays what it was)
  if (live !== null) Object.defineProperty(res, 'live', { value: live, enumerable: false, writable: true, configurable: true });
  if (live === null) { res.unknown = cands.length; for (const c of cands) mark(c, 'unknown'); if (!dry && cands.length) log(liveLine(res)); return res; }
  // 0.5.12: bounced sessions whose clear line already followed the bounce: idle, the CLI live (it holds the random-named link in memory)
  if (res.cutoff != null) for (const t of scan.bounceTrail) if (live.has(lc(t.cliSessionId)) && !t.running && t.cliSessionId !== o.hookCliSessionId) res.bounced.push({ id: t.id, cliSessionId: t.cliSessionId, title: t.title, link: t.link });
  // 0.9.3: idle sessions whose live CLI holds a link minted with history suppressed right after the sign-in ("Chat on <host>"): reported only
  if (res.cutoff != null) for (const t of scan.suppressed) if (live.has(lc(t.cliSessionId)) && !t.running && t.cliSessionId !== o.hookCliSessionId) res.suppressed.push({ id: t.id, cliSessionId: t.cliSessionId, title: t.title, link: t.link, owner: t.owner, at: t.at });
  if (!cands.length) return res;
  const todo = [];
  for (const c of cands) {
    if (live.has(lc(c.cliSessionId))) {
      res.skippedLive++; mark(c, 'live');
      // 0.13.0: an idle chat whose live CLI still holds a link that hides the history (the mark): the waiter's turn-end route stops it and repairs the file (it never stops a chat mid-turn)
      // P4: not one over the row limit (the history stays hidden whatever the link says, so stopping it would be for nothing): counted in overLimit, remembered by size
      if (c.why === 'hiddenNext' && c.hw === 'mark' && !c.running && c.cliSessionId !== o.hookCliSessionId) {
        let sz = null; try { sz = statSync(c.transcript).size; } catch { /* gone */ }
        if (sz !== null && rowsOverLimit(c.transcript, LINK_ROW_LIMIT) === true) { res.overLimit++; if (!dry) overLimitRemember(ctx, c.transcript, sz); }
        else res.hidden.push({ id: c.id, cliSessionId: c.cliSessionId, title: c.title, link: c.link });
      }
      // 0.5.12: an idle session whose CLI minted a gone-bounce link AFTER the switch: its random name stays until the link is cleared and the CLI restarts
      if (c.why === 'noHistoryBackfill' && !c.preSwitch && !c.running && res.cutoff != null) res.bounced.push({ id: c.id, cliSessionId: c.cliSessionId, title: c.title, link: c.link });
      continue;
    }
    let m = null; try { m = statSync(c.transcript).mtimeMs; } catch { /* gone */ }
    if (m === null) { res.stale++; mark(c, 'gone'); continue; }
    if (nowMs() - m < quietMs && !(switchSweep && c.preSwitch)) { res.quiet++; mark(c, 'quiet'); continue; }
    c.seenMtime = m;
    if (c.running) { res.running++; mark(c, 'mid-turn'); continue; }
    todo.push(c);
  }
  const batch = todo.slice(0, Math.max(0, max));
  res.deferred = todo.length - batch.length;
  for (const c of todo) mark(c, dry ? 'would-clear' : 'deferred');
  if (dry) { res.wouldClear = todo.map(summary); return res; }   // the whole list; a real pass clears the first `max` of it (res.deferred is the rest)
  if (!batch.length) { log(liveLine(res)); return res; }

  const lock = await withAccountsLock(ctx, async () => {
    const live2 = await readLive();                                      // right before the writes
    if (live2 === null) { res.unknown += batch.length; for (const c of batch) mark(c, 'unknown'); return; }
    const backupDir = accPath(ctx, 'rc-restore', 'backup', stamp(nowMs()));
    const written = [];
    let spent = scan.read ?? 0;   // P7: inside the hook the bytes read for the search plus the files to be rewritten stay under maxTotalBytes
    for (const c of batch) {
      if (live2.has(lc(c.cliSessionId))) { res.skippedLive++; mark(c, 'live'); continue; }
      // P7: the hook (30 s) rewrites no file over the per-file cap, no more than the total cap in all, and starts no rewrite after its time budget (o.deadlineAt, mono ms):
      // the rest goes back on the list without a counted try and the waiter, which has no caps, does it
      if (o.deadlineAt != null && mono() >= o.deadlineAt) { res.deferred++; mark(c, 'deferred'); continue; }
      if (o.maxBytes != null) {
        let sz = 0; try { sz = statSync(c.transcript).size; } catch { /* gone: the checks below say so */ }
        if (sz > o.maxBytes || spent + sz > (o.maxTotalBytes ?? Infinity)) { res.deferredSize++; mark(c, 'deferred-size'); continue; }
        spent += sz;
      }
      try {
        const again = c.why === 'hiddenNext' ? lastLinkedEntry(c.transcript, { ctx }) : lastBridgeEntry(c.transcript);
        if (c.why === 'hiddenNext' ? (!again || again.bridgeSessionId !== c.link || !hiddenNext(again, identityTarget(ctx, scan.acct))) : (!again || again.bridgeSessionId !== c.link || (c.why === 'suppressedMint' ? !suppressedClearable(ctx, scan.acct, c.transcript, c.cliSessionId, scan.foreignCheck.signInStart ?? null) : linkReason(scan.foreignCheck, again, c.transcript) === null))) { res.stale++; mark(c, 'changed'); continue; }
        const m2 = statSync(c.transcript).mtimeMs;
        // 0.5.12: a pre-switch link inside a switch sweep is not held to the quiet window, but a transcript written since this pass first saw it (a CLI that
        // started meanwhile, a long batch) is: left for the next pass
        if (switchSweep && c.preSwitch ? m2 !== c.seenMtime : nowMs() - m2 < quietMs) { res.quiet++; mark(c, 'quiet'); continue; }
        // 0.13.0: one way for every kind: the link rows are rewritten into clear rows (backup first, the file never half written); the list of CLIs was read just above
        const fo = {};
        const how = forgetLinks(ctx, scan.acct, { transcript: c.transcript, cliSessionId: c.cliSessionId, title: c.title, live: live2, backupDir, quietMs: 0, mode: 'auto', now: nowMs(), log, out: fo,
          noAppend: c.why === 'hiddenNext', beforeLinks: (ids) => classifyAll(scan.foreignCheck, ids, c.transcript) });
        if (how === 'changed') { res.stale++; mark(c, 'changed'); continue; }
        if (c.why === 'hiddenNext' && fo.overLimit === false) overLimitForget(ctx, c.transcript);   // a look found it under the limit: the memory goes
        if (how === 'skipped') {
          res.overLimit++; mark(c, 'over-limit');
          if (fo.overLimit === true) { try { overLimitRemember(ctx, c.transcript, statSync(c.transcript).size); } catch { /* gone */ } }   // P5
          continue;
        }
        if (how === 'failed') { res.failed++; mark(c, 'failed'); continue; }
        if (c.why === 'hiddenNext' && !switchSweep) { try { markLinksForgotten(ctx, c.cliSessionId, { atMs: nowMs(), signInAt: scan.foreignCheck.signInStart ?? null, why: c.hw }); } catch { /* a guard: a missing entry only allows one more clear */ } }
        if (c.why === 'suppressedMint') { try { markSuppressedCleared(ctx, c.cliSessionId, c.link, nowMs()); } catch { /* the ledger is a guard: a missing entry only allows one more clear */ } }
        written.push(c); res.cleared.push(summary(c)); mark(c, 'cleared');
      } catch (e) { res.failed++; mark(c, 'failed'); log(`rc-live: ${c.id}: relink FAILED ${e?.message ?? e}`); }
    }
    if (written.length) {
      const after = await readLive();                                    // a CLI that loaded the pointer before or after the write
      try { scan.foreignCheck.flush(); } catch { /* a cache */ }
      if (after) for (const c of written) if (after.has(lc(c.cliSessionId))) res.raced++;
      pruneBackups(ctx, nowMs());
    }
  });
  if (!lock.ok) { log('rc-live: skipped, another pass holds the accounts lock'); return { ...res, ran: false, reason: 'locked' }; }
  log(liveLine(res));
  return res;
}

/**
 * `accounts rc-sweep` (0.5.10): the live relink applied by hand to every session of the signed-in account (all records, not only the recent
 * ones), with the stale criterion cut at `before` (ms; default: the start of the current sign-in). Works whatever rcRestore.enabled and
 * rcRestore.liveRelink are (an explicit command, like rc-repair), clears every session that passes the live gate (no cap), and never writes
 * while the process list is unknown (three reads). The gates are liveRelinkPass's: no live CLI, transcript quiet, record not mid-turn,
 * a backup first, the CLI's own clear line.
 * o: { before (ms), dryRun, acct, now, projects, rcLog, liveCliIds (test seam), sleep, quietMs, log }
 */
export function rcSweep(ctx, o = {}) {
  const settings = { ...RC_DEFAULTS, enabled: true, liveRelink: 'idle-only', liveMax: Number.MAX_SAFE_INTEGER };
  const { before, ...rest } = o;
  return liveRelinkPass(ctx, { liveTries: 3, liveRetryMs: 3000, cimTimeoutMs: 25000, ...rest, settings, max: Number.MAX_SAFE_INTEGER, all: true, signInStart: before });
}

/** P7: the hook has 30 s (hooks.json); no new rewrite starts after this much of it is gone. */
const HOOK_REWRITE_BUDGET_MS = 15_000;

/**
 * The wake hook with the live relink in front of it: the prompt that claims the restart (the instruction case and the baseline case) first
 * clears the stale links of the sessions that have no CLI yet (right after an app start none runs), so the sessions the wake then
 * reconnects load the cleared pointer. The session the hook runs in is never touched. Never throws.
 * o: the options of decideWake + { log, liveCliIds, now, ... } for liveRelinkPass
 */
export async function wakeWithRelink(ctx, o = {}) {
  const mono = o.mono ?? (() => performance.now());
  const deadlineAt = mono() + (o.hookBudgetMs ?? HOOK_REWRITE_BUDGET_MS);   // P7: the hook has 30 s (hooks.json); no new rewrite starts after about half of it
  let d;
  try { d = await decideWake(ctx, o); } catch (e) { o.log?.(`rc-wake failed: ${e?.message ?? e}`); return { act: false, reason: 'error' }; }
  const s = o.settings ?? RC_DEFAULTS;
  if ((d.act || d.claimed) && s.liveRelink === 'idle-only') {
    const ids = d.ids ?? [];
    try {
      d.live = await liveRelinkPass(ctx, { maxBytes: 64 * 1024 * 1024, maxTotalBytes: 200 * 1024 * 1024, ...o, mono, deadlineAt, hookCliSessionId: o.sessionId, days: s.days, settings: s, alsoIds: ids, max: Math.max(s.liveMax ?? RC_DEFAULTS.liveMax, ids.length) });
    } catch (e) { o.log?.(`rc-live failed: ${e?.message ?? e}`); }
    // ids that could not be prepared (the size cap, an unknown process list, a busy lock) leave the text and go back on the list without a counted try
    // (final round, T1: one over the size cap is counted once the waiter's ordinary pass has had its chance, so it ends after three tries; a send clears the mark)
    if (d.live && ids.length) {
      const bySize = new Set([...(d.live.deferredSizeIds ?? []), ...(d.live.sessions ?? []).filter((x) => x.outcome === 'deferred-size').map((x) => x.id)]);
      const notReady = new Set([...bySize, ...(d.live.sessions ?? []).filter((x) => x.outcome === 'unknown' || x.outcome === 'deferred').map((x) => x.id)]);
      const back = ids.filter((id) => notReady.has(id));
      const sent = ids.filter((id) => !notReady.has(id));
      let marked = false; try { const st0 = readOwed(owedFile(ctx)); marked = !!st0 && sent.some((id) => st0.owed[id]?.big); } catch { /* the lock path reads it again */ }
      if (back.length || marked) {
        const now = o.now ?? ctx.now();
        try {
          const lock = await withAccountsLock(ctx, async () => { const st = readOwed(owedFile(ctx)); if (st) writeOwed(owedFile(ctx), clearBig(back.length ? giveBack(st, back, { now, size: back.filter((id) => bySize.has(id)) }) : st, sent)); });
          if (!lock.ok) o.log?.('rc-owed: could not give the unprepared chats back (the accounts lock is busy)');
        } catch (e) { o.log?.(`rc-owed: could not give the unprepared chats back: ${e?.message ?? e}`); }
      }
      if (back.length) {
        d.ids = ids.filter((id) => !back.includes(id));
        d.givenBack = back.length;
        d.text = wakeInstruction({ ids: d.ids, ...d.wake });
        d.act = !!d.text;
        if (!d.act) d.reason = 'nothing-prepared';
      }
    }
  }
  return d;
}
