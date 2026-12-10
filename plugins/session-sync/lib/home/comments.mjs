/**
 * home/comments.mjs - the comment relay registry and its pure logic (0.7.0). No heavy imports: items.mjs, the hook and the CLI all load it.
 *
 * `ArtifactComments watch` fails for an artifact the app's account does not own ("no live-channel credential"). A session that hits that
 * is registered here; the home chat sweeps the due entries (reads the comments through ArtifactComments, which only a session can do) and
 * wakes the registered sessions. State: `accounts/comment-watch.json`, written atomically, never synced.
 *
 *   {v:1, artifacts: {<id>: {artifactId, url, title, ownerAccount, sessions:[{cliId, localId|null, at}],
 *                            seen:{<threadId>:{n, resolved}}, lastSweepAt|null, intervalMin, addedAt, touchedAt,
 *                            fail:{n, acct}|null,   // 0.9.7: consecutive failed reads and the loaded account they happened under
 *                            rewatch:<load id>|null}}}   // 0.9.7: the account load (loadIdOf) the "arm the live watch" item was handed out for
 *
 * 0.9.7: an entry whose owner is the loaded account is not swept (that account can watch it live: the home asks its sessions to re-arm the watch once);
 * failed reads back off up to 24 h, and a change of the loaded account starts them over.
 */

import { mkdirSync, readFileSync, writeFileSync, unlinkSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { accPath, readJson, writeJsonAtomic, sleepSync } from '../accounts/state.mjs';
import { pidAlive } from '../lock.mjs';

export const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const URL_RE = /claude\.ai\/(?:code\/)?artifact\/([A-Za-z0-9_-]{6,64})/;
const THREAD_RE = /^[A-Za-z0-9_.-]{1,128}$/;
/** What the tool says when the account cannot subscribe to live comments of this artifact. */
export const REFUSED_RE = /no live-channel credential|no_subscription_token|another organi[sz]ation/i;
export const STALE_MS = 7 * 24 * 3600 * 1000;
/** Failed reads double the interval up to this (24 h), whatever `comments.maxPollMin` says. */
export const FAIL_CAP_MIN = 24 * 60;
/** A session registered less than this long ago is not dropped as "gone" (its record may not be saved yet). */
export const GONE_GRACE_MS = 30 * 60 * 1000;

export const commentWatchFile = (ctx) => accPath(ctx, 'comment-watch.json');
export const urlOf = (id) => `https://claude.ai/artifact/${id}`;

/** The artifact id of a claude.ai artifact url, or of a bare id; null for anything else. */
export function artifactIdOf(s) {
  const t = String(s ?? '').trim();
  const m = URL_RE.exec(t);
  if (m) return m[1];
  return ID_RE.test(t) ? t : null;
}

const oneLine = (s, n = 120) => { const t = String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n); return t || null; };

/** The relay settings of a config (config.mjs commentsSettings), with defaults for a bare `{}`. */
export function settingsOf(cfg = {}) {
  const c = cfg?.comments && typeof cfg.comments === 'object' ? cfg.comments : {};
  const pollMin = Number.isInteger(c.pollMin) && c.pollMin >= 1 ? c.pollMin : 10;
  const maxPollMin = Math.max(pollMin, Number.isInteger(c.maxPollMin) && c.maxPollMin >= 1 ? c.maxPollMin : 60);
  return { relay: c.relay !== false, pollMin, maxPollMin };
}

export function readRegistry(ctx) {
  const j = readJson(commentWatchFile(ctx), null);
  const artifacts = {};
  if (j && j.v === 1 && j.artifacts && typeof j.artifacts === 'object') {
    for (const [id, e] of Object.entries(j.artifacts)) {
      if (!ID_RE.test(id) || !e || typeof e !== 'object') continue;
      artifacts[id] = {
        artifactId: id, url: typeof e.url === 'string' ? e.url : urlOf(id), title: e.title ?? null, ownerAccount: typeof e.ownerAccount === 'string' && e.ownerAccount ? e.ownerAccount.toLowerCase() : null,
        sessions: (Array.isArray(e.sessions) ? e.sessions : []).filter((s) => s && typeof s.cliId === 'string').map((s) => ({ cliId: s.cliId, localId: s.localId ?? null, at: Number.isFinite(s.at) ? s.at : 0 })),
        seen: e.seen && typeof e.seen === 'object' ? e.seen : {},
        baselined: e.baselined === true,
        fail: e.fail && typeof e.fail === 'object' && Number.isInteger(e.fail.n) && e.fail.n >= 1 ? { n: e.fail.n, acct: typeof e.fail.acct === 'string' ? e.fail.acct.toLowerCase() : null } : null,
        rewatch: typeof e.rewatch === 'string' && e.rewatch ? e.rewatch.toLowerCase() : null,
        lastSweepAt: Number.isFinite(e.lastSweepAt) ? e.lastSweepAt : null,
        intervalMin: Number.isFinite(e.intervalMin) && e.intervalMin >= 1 ? e.intervalMin : 10,
        addedAt: Number.isFinite(e.addedAt) ? e.addedAt : 0,
        touchedAt: Number.isFinite(e.touchedAt) ? e.touchedAt : (Number.isFinite(e.addedAt) ? e.addedAt : 0),
      };
    }
  }
  return { v: 1, artifacts };
}

export function writeRegistry(ctx, reg) { writeJsonAtomic(commentWatchFile(ctx), { v: 1, artifacts: reg.artifacts }); }

export const REG_LOCK_TTL_MS = 30_000;   // a read-modify-write is milliseconds: a lock older than this is a dead writer's
export const REG_LOCK_WAIT_MS = 2_000;   // never block a hook longer than this: past it fn runs unlocked (a skipped write is worse than a missed lock)
let regLockDepth = 0;
/**
 * Run fn (a read-modify-write of comment-watch.json) while holding accounts/comment-watch.lock: created exclusively (`wx`: one creator wins), holding
 * pid and time, taken over when its owner is gone or it is older than 30 s. The hook, `comments seen` and `list`'s prune no longer drop each other's
 * change. A held lock is waited out for up to 2 s (25 ms steps); after that fn runs unlocked rather than failing. Re-entrant within one process.
 */
export function withRegistryLock(ctx, fn, { waitMs = REG_LOCK_WAIT_MS, ttlMs = REG_LOCK_TTL_MS } = {}) {
  if (regLockDepth > 0) return fn();
  const file = accPath(ctx, 'comment-watch.lock');
  let held = false;
  try { mkdirSync(dirname(file), { recursive: true }); } catch { /* the create below reports it */ }
  for (let waited = 0; ; waited += 25) {
    try { writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' }); held = true; break; } catch (e) {
      if (e.code !== 'EEXIST') break;   // cannot write a lock here: go ahead unlocked
    }
    try {
      const rawLock = readFileSync(file, 'utf8');
      const cur = JSON.parse(rawLock);
      if (!pidAlive(cur?.pid) || Date.now() - (cur?.at || 0) > ttlMs) {
        // re-read just before the unlink: if another waiter already replaced the dead lock with its own, leave that one alone
        try { if (readFileSync(file, 'utf8') === rawLock) unlinkSync(file); } catch { /* another writer took it over first */ }
        continue;
      }
    } catch { try { if (Date.now() - statSync(file).mtimeMs > ttlMs) unlinkSync(file); } catch { /* being written right now, or gone: look again */ } }
    if (waited >= waitMs) break;
    sleepSync(25);
  }
  regLockDepth++;
  try { return fn(); } finally {
    regLockDepth--;
    if (held) { try { if (JSON.parse(readFileSync(file, 'utf8')).pid === process.pid) unlinkSync(file); } catch { /* gone */ } }
  }
}

/**
 * Register a session for an artifact (creates the entry). `title` and `ownerAccount` come from the artifacts queue when known and fill an empty
 * field only. Returns {entry, added} (added: this session was not registered before).
 */
export function addWatch(reg, { id, title = null, ownerAccount = null, cliId, localId = null, now, pollMin = 10 }) {
  let e = reg.artifacts[id];
  if (!e) { e = reg.artifacts[id] = { artifactId: id, url: urlOf(id), title: null, ownerAccount: null, sessions: [], seen: {}, fail: null, rewatch: null, lastSweepAt: null, intervalMin: pollMin, addedAt: now, touchedAt: now }; }
  if (!e.title && oneLine(title)) e.title = oneLine(title);
  if (!e.ownerAccount && ownerAccount) e.ownerAccount = String(ownerAccount).toLowerCase();
  let s = e.sessions.find((x) => x.cliId === cliId);
  const added = !s;
  if (!s) { s = { cliId, localId: null, at: now }; e.sessions.push(s); }
  if (localId) s.localId = localId;
  s.at = now;
  e.touchedAt = now;
  return { entry: e, added };
}

/** Remove one session from an entry; the entry goes when no session is left. Returns true when something was removed. */
export function removeWatch(reg, id, cliId) {
  const e = reg.artifacts[id];
  if (!e) return false;
  const n = e.sessions.length;
  e.sessions = e.sessions.filter((s) => s.cliId !== cliId);
  if (!e.sessions.length) { delete reg.artifacts[id]; return true; }
  return e.sessions.length !== n;
}

/** Is the loaded account the owner of this entry's artifact? Then it can watch the artifact live, and the entry needs no sweep. An unknown owner or account is never "owned". */
export const ownedBy = (e, active) => !!active && !!e.ownerAccount && e.ownerAccount === String(active).toLowerCase();
/**
 * The time an entry is due: right away when never swept, else one interval after the last sweep. When failed reads were recorded under another
 * loaded account than `active`, the backoff does not apply any more: it is due now (tried at the next sweep).
 */
export const dueAtOf = (e, active = null) => {
  if (active && e.fail && e.fail.acct !== String(active).toLowerCase()) return e.addedAt;
  return e.lastSweepAt == null ? e.addedAt : e.lastSweepAt + e.intervalMin * 60000;
};
export const isStale = (e, now) => now - e.touchedAt > STALE_MS;
/** The entries due for a sweep at `now` (empty when `comments.relay` is false). An entry the loaded account (`active`) owns is not due. Pure. */
export function dueEntries(reg, now, cfg = {}, active = null) {
  const s = settingsOf(cfg);
  if (!s.relay) return [];
  return Object.values(reg.artifacts).filter((e) => e.sessions.length && !isStale(e, now) && !ownedBy(e, active) && dueAtOf(e, active) <= now).sort((a, b) => (a.artifactId < b.artifactId ? -1 : 1));
}
/** Which load of which account this is: the account and the time the app's sign-in last changed (`state.signed.at`), so a switch away and back is a new load even when nobody looked in between. null without an account. */
export const loadIdOf = (active, signedAt = 0) => (active ? `${String(active).toLowerCase()}@${Number.isFinite(signedAt) ? signedAt : 0}` : null);
/** The entries the loaded account can now watch live and whose sessions were not asked yet for this load (`loadId`, from loadIdOf): one item each, once per account load. Pure. */
export function rewatchEntries(reg, now, cfg = {}, active = null, loadId = loadIdOf(active)) {
  if (!settingsOf(cfg).relay || !active || !loadId) return [];
  const a = String(active).toLowerCase();
  return Object.values(reg.artifacts).filter((e) => e.sessions.length && !isStale(e, now) && ownedBy(e, a) && e.rewatch !== loadId).sort((x, y) => (x.artifactId < y.artifactId ? -1 : 1));
}
/**
 * Keep the entries in step with the loaded account (read-modify-write under the lock; a no-op write is skipped). An entry that was handed out for re-arming but is
 * not owned by the loaded account any more goes back to sweep mode: the mark and the failure count are cleared and the interval starts again at pollMin.
 * Returns the ids that went back.
 */
export function syncOwnership(ctx, active, cfg = {}) {
  const a = active ? String(active).toLowerCase() : null;
  if (!a) return [];
  const away = (reg) => Object.values(reg.artifacts).filter((e) => e.rewatch && !ownedBy(e, a));
  if (!away(readRegistry(ctx)).length) return [];   // the common poll: no lock, no write
  return withRegistryLock(ctx, () => {
    const reg = readRegistry(ctx);
    const back = [];
    for (const e of Object.values(reg.artifacts)) {
      if (e.rewatch && !ownedBy(e, a)) { e.rewatch = null; e.fail = null; e.intervalMin = settingsOf(cfg).pollMin; back.push(e.artifactId); }
    }
    if (back.length) writeRegistry(ctx, reg);
    return back;
  });
}
/** Record that these re-arm items ({artifactId, loadId}, as the items carry them) were handed to the home (the home's `check` does it). */
export function markRewatched(ctx, its) {
  const list = (its ?? []).filter((i) => i && i.artifactId && typeof i.loadId === 'string');
  if (!list.length) return;
  withRegistryLock(ctx, () => {
    const reg = readRegistry(ctx);
    let n = 0;
    for (const i of list) { const e = reg.artifacts[i.artifactId]; if (e && ownedBy(e, i.loadId.split('@')[0]) && e.rewatch !== i.loadId) { e.rewatch = i.loadId; n++; } }
    if (n) writeRegistry(ctx, reg);
  });
}
/** The window a sweep falls in: one per `pollMin` minutes. The home item key carries it, so it wakes the home once per window and `home ack` covers one window. */
export const windowOf = (now, pollMin) => Math.floor(now / (Math.max(1, pollMin) * 60000));

/**
 * Parse `--threads "<id>:<n>[:r],..."`. Returns {ok, threads:{id:{n,resolved}}} or {ok:false, error}. An empty string is no threads.
 * Ids are plain tokens (letters, digits, `_`, `.`, `-`): they go into a message to other sessions.
 */
export function parseThreads(str) {
  const threads = {};
  for (const raw of String(str ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const parts = raw.split(':');
    const resolved = parts[parts.length - 1] === 'r';
    if (resolved) parts.pop();
    const n = Number(parts.pop());
    const id = parts.join(':');
    if (!THREAD_RE.test(id) || id === '__proto__' || !Number.isInteger(n) || n < 0) return { ok: false, error: `bad thread "${raw.slice(0, 60)}": use <id>:<comment count>[:r]` };
    threads[id] = { n, resolved };
  }
  return { ok: true, threads };
}

/** What changed since the last sweep: new threads, threads with more comments, threads that went from resolved to open. Pure. */
export function diffThreads(seen, threads) {
  const changed = [];
  for (const [id, t] of Object.entries(threads)) {
    const p = seen && Object.hasOwn(seen, id) ? seen[id] : null;
    if (!p) changed.push({ threadId: id, n: t.n, reason: 'new' });
    else if (t.n > p.n) changed.push({ threadId: id, n: t.n, reason: 'more' });
    else if (p.resolved && !t.resolved) changed.push({ threadId: id, n: t.n, reason: 'reopened' });
  }
  return changed;
}

/**
 * Record a sweep: update `seen` (unless the read `failed`), `lastSweepAt` and the interval (a change resets it to pollMin; none doubles it up to maxPollMin).
 * Returns the changed threads. The first sweep of an entry (never swept) reports the open threads that already exist once (the session should learn of
 * them) but takes resolved ones as the baseline: they are stored in `seen`, not reported.
 *
 * A failed read (0.9.7) changes nothing else but backs off: consecutive failures under the same loaded account (`active`) double the interval up to 24 h
 * (FAIL_CAP_MIN); the first failure under another account starts again from pollMin; a good read clears the count.
 */
export function applySweep(e, threads, now, cfg = {}, { failed = false, active = null } = {}) {
  const s = settingsOf(cfg);
  if (failed) {
    const acct = active ? String(active).toLowerCase() : null;
    const same = !!e.fail && e.fail.acct === acct;
    const base = !e.fail || same ? Math.max(e.intervalMin, s.pollMin) : s.pollMin;
    e.fail = { n: (same ? e.fail.n : 0) + 1, acct };
    e.lastSweepAt = now;
    e.intervalMin = Math.min(base * 2, FAIL_CAP_MIN);
    return [];
  }
  const first = !e.baselined && Object.keys(e.seen ?? {}).length === 0;   // a failed read sets lastSweepAt but is no baseline
  const changed = diffThreads(e.seen, threads).filter((c) => !(first && c.reason === 'new' && threads[c.threadId].resolved));
  e.seen = threads; e.baselined = true; e.fail = null; if (changed.length) e.touchedAt = now;
  e.lastSweepAt = now;
  e.intervalMin = changed.length ? s.pollMin : Math.min(Math.max(e.intervalMin, s.pollMin) * 2, s.maxPollMin);
  return changed;
}

/**
 * Prune a registry. `state(session)` says 'live' | 'archived' | 'gone' | 'unknown' (default: unknown, nothing dropped on that account). Drops sessions that are
 * archived, or gone and older than GONE_GRACE_MS, entries with no session left, and entries untouched for 7 days. Returns {dropped: ids}.
 */
export function pruneRegistry(reg, now, state = () => 'unknown') {
  const dropped = [];
  for (const [id, e] of Object.entries(reg.artifacts)) {
    e.sessions = e.sessions.filter((s) => { const st = state(s); return !(st === 'archived' || (st === 'gone' && now - s.at > GONE_GRACE_MS)); });
    if (!e.sessions.length || isStale(e, now)) { delete reg.artifacts[id]; dropped.push(id); }
  }
  return { dropped };
}
