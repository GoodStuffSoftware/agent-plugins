/**
 * connsets.mjs - 0.5.21 connector parity: which connectors does each claude.ai account have (plan connector-parity-0.5.21-plan.md, section 1).
 *
 * Source: the desktop app's own refresh events in its main log (`LocalSessions.replaceRemoteMcpServers: sessionId=..., serverCount=N`), joined to the
 * session record the event wrote, attributed to the account that was signed in at the event time (switch-history.json), and captured into
 * `accounts/connector-sets.json`. Neither the copied records alone (a record's folder says nothing about whose snapshot it holds) nor LevelDB.
 *
 * What is read from a record: `remoteMcpServersConfig[].name`, `.url` (display form: no query, no userinfo, token-like segments redacted) and
 * `.uuid`, and the presence of `withheldConnectorHosts`. Nothing else of the record is read; no other field of an entry is ever copied, logged,
 * stored or printed (an entry can carry headers or credentials). state.json and switch-history.json are not changed.
 *
 * Read only apart from connector-sets.json and connector-waivers.json.
 */

import { openSync, readSync, closeSync, fstatSync, statSync, readFileSync, readdirSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { accPath, readJson, readJsonSettled, writeJsonAtomic, sleepSync, lockBusy, releaseLockFile } from './state.mjs';
import { pidAlive } from '../lock.mjs';
import { listFolders, accountsOf, UUID } from './folders.mjs';
import { switchHistory, acctAt } from './rclinks.mjs';
import { signedInNow } from './appstate.mjs';
import { normUrl, displayUrl, isRedactedUrl, clean } from './lists.mjs';
import { usedToolIds, transcriptFor, usedNames } from './connuse.mjs';
import { claudeHome } from '../paths.mjs';

/** An event is settled once its sign-in has run this long (the first refreshes after a switch can be partial: 4, then 8, then 9). */
export const SETTLE_MS = 10 * 60 * 1000;
/** A capture whose event is older than this is flagged by `ready`. */
export const STALE_CAPTURE_MS = 14 * 24 * 3600 * 1000;
/** One incremental pass reads at most this much of the log, and looks at the newest this many sessions' last events. */
export const MAX_PASS_BYTES = 2 * 1024 * 1024;
export const MAX_PASS_EVENTS = 50;
/**
 * The switch history stamps the waiter's DETECTION of a sign-in (it polls every 30 s), later than the sign-in itself. An event this close before a
 * recorded switch may already belong to the new account, so it is skipped, not credited to the old one; and an event this close to now never
 * replaces a settled stored set (the switch may not be recorded yet).
 */
export const GAP_MS = 3 * 60 * 1000;
/** The cursor is saved when this much log has been read with no event in it (so an idle log is not re-read forever, nor the file rewritten on every pass). */
/** An account that has no stored set (the target of a switch is never seen while the other account is signed in) is looked for in a full read at most this often. */
export const BACKFILL_RETRY_MS = 60 * 60 * 1000;
const CURSOR_SAVE_BYTES = 256 * 1024;
const HEAD_BYTES = 200;
const LOG_FILES = ['main4.log', 'main3.log', 'main2.log', 'main1.log', 'main.log'];   // oldest first
const NEEDLE = 'replaceRemoteMcpServers';

export const setsFile = (ctx) => accPath(ctx, 'connector-sets.json');
export const waiversFile = (ctx) => accPath(ctx, 'connector-waivers.json');

const SETS_LOCK_TTL_MS = 30_000;   // a read-modify-write of this file is milliseconds; a lock older than this is a dead writer's
const SETS_LOCK_WAIT_MS = 2_000;   // never block a hook longer than this: past it the write goes ahead unlocked (as lock.mjs does when it cannot write a lock)

/**
 * Run fn (a read-modify-write of connector-sets.json) while holding accounts/connector-sets.lock: created exclusively (`wx`: the OS lets one
 * creator win; lock.mjs's acquireLock reads, then writes, so two writers can both think they hold it), holding pid and time, taken over when its
 * owner is gone or it is older than 30 s. Two writers (the hook, the waiter, a CLI command) no longer drop each other's change.
 * A held lock is waited out for up to 2 s; after that fn runs unlocked rather than failing. Re-entrant within one process.
 * On Windows the create answers EPERM, EACCES or EBUSY (not EEXIST) while the owner's delete of its lock is pending: that counts as held too, so a writer
 * does not go ahead unlocked in that instant. Only a folder that cannot hold a lock at all (any other code) runs unlocked at once.
 */
let setsLockDepth = 0;
export function withSetsLock(ctx, fn, { waitMs = SETS_LOCK_WAIT_MS } = {}) {
  if (setsLockDepth > 0) return fn();
  const file = accPath(ctx, 'connector-sets.lock');
  let held = false;
  try { mkdirSync(dirname(file), { recursive: true }); } catch { /* the create below reports it */ }
  for (let waited = 0; ; waited += 25) {
    try { writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' }); held = true; break; } catch (e) {
      if (!lockBusy(e)) break;   // cannot write a lock here: go ahead unlocked, a skipped write is worse than a missed lock
    }
    try {
      const cur = JSON.parse(readFileSync(file, 'utf8'));
      if (!pidAlive(cur?.pid) || Date.now() - (cur?.at || 0) > SETS_LOCK_TTL_MS) {
        try { unlinkSync(file); } catch { /* another writer took it over first */ }
        if (waited >= waitMs) break;   // a stale lock that cannot be removed must not spin forever: the bound counts every pass
        continue;
      }
    } catch { try { if (Date.now() - statSync(file).mtimeMs > SETS_LOCK_TTL_MS) unlinkSync(file); } catch { /* being written right now, or gone: look again */ } }
    if (waited >= waitMs) break;
    sleepSync(25);
  }
  setsLockDepth++;
  try { return fn(); } finally {
    setsLockDepth--;
    if (held) releaseLockFile(file);
  }
}

const lower = (s) => (typeof s === 'string' ? s.toLowerCase() : '');
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const id8 = (s) => (s ? String(s).slice(0, 8) : null);
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/* ------------------------------------------------------------------ the app's log */

/**
 * The directory of the app's main.log. `ctx.appLogDir` replaces it (null: off); else `SESSION_SYNC_APP_LOG_DIR` (empty: off, the test preload sets
 * it); else the app's own folder per platform.
 */
export function appLogDir(ctx = {}, env = process.env) {
  if (ctx.appLogDir !== undefined) return ctx.appLogDir || null;
  if (env.SESSION_SYNC_APP_LOG_DIR !== undefined) return env.SESSION_SYNC_APP_LOG_DIR || null;
  const platform = ctx.platform ?? process.platform;
  if (platform === 'win32') return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Claude', 'logs');
  if (platform === 'darwin') return join(homedir(), 'Library', 'Logs', 'Claude');
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'Claude', 'logs');
}

const LINE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.\d+)? \[\w+\] \[CCD\] LocalSessions\.replaceRemoteMcpServers: sessionId=(local_[0-9a-f-]{36}),\s*serverCount=(\d+)\s*$/i;

/** One log line -> {wall: {y,mo,d,h,mi,s}, sessionId, serverCount}, or null for any other line. The wall time is the log's local clock, no zone. */
export function parseReplaceLine(line) {
  const m = LINE.exec(String(line));
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  return { wall: { y, mo, d, h, mi, s }, sessionId: m[7].toLowerCase(), serverCount: Number(m[8]) };
}

/** Offset (ms, east positive) of a time zone at a UTC instant. `zone`: an IANA name, or undefined for this machine's own zone. */
function offsetAt(zone, utcMs) {
  if (!zone) return -new Date(utcMs).getTimezoneOffset() * 60000;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(Math.floor(utcMs / 1000) * 1000));
  const g = (t) => Number(parts.find((p) => p.type === t)?.value);
  return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - Math.floor(utcMs / 1000) * 1000;
}

/**
 * A log wall time (local clock, no zone) as epoch ms. null when it cannot be told: the hour that does not exist (spring forward) or the hour that
 * happens twice (fall back). An event in either hour is skipped, never guessed. `zone` is for tests (default: this machine's zone).
 */
export function localLogTime(wall, zone) {
  const w = typeof wall === 'string' ? parseWall(wall) : wall;
  if (!w) return null;
  const asUtc = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
  const offs = new Set([offsetAt(zone, asUtc - 86400000), offsetAt(zone, asUtc + 86400000)]);
  const hits = new Set();
  for (const off of offs) { const u = asUtc - off; if (offsetAt(zone, u) === off) hits.add(u); }
  return hits.size === 1 ? [...hits][0] : null;
}
function parseWall(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(s));
  if (!m) return null;
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number);
  return { y, mo, d, h, mi, s: sec };
}

/**
 * Read lines of `file` from byte `from` up to `to`, passing the ones that hold the needle to fn(line). Chunked: never loads the file.
 * A last line with no newline is passed only when `final` (a finished file); otherwise it is left for the next read.
 * @returns {number} the byte offset after the last line it consumed
 */
function scanLines(file, from, to, fn, final) {
  let fd;
  try { fd = openSync(file, 'r'); } catch { return from; }
  try {
    const buf = Buffer.alloc(256 * 1024);
    let carry = Buffer.alloc(0); let pos = from; let consumed = from;
    while (pos < to) {
      const got = readSync(fd, buf, 0, Math.min(buf.length, to - pos), pos);
      if (!got) break;
      pos += got;
      let chunk = Buffer.concat([carry, buf.subarray(0, got)]);
      let base = pos - chunk.length;
      let i;
      while ((i = chunk.indexOf(10)) >= 0) {
        const line = chunk.subarray(0, i);
        if (line.indexOf(NEEDLE) >= 0) fn(line.toString('utf8').replace(/\r$/, ''));
        chunk = chunk.subarray(i + 1); base += i + 1; consumed = base;
      }
      carry = Buffer.from(chunk);
    }
    if (final && carry.length) {
      if (carry.indexOf(NEEDLE) >= 0) fn(carry.toString('utf8').replace(/\r$/, ''));
      consumed = pos;
    }
    return consumed;
  } finally { try { closeSync(fd); } catch { /* ignore */ } }
}

const sizeOf = (p) => { try { return statSync(p).size; } catch { return null; } };
function headHash(file) {
  let fd;
  try { fd = openSync(file, 'r'); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (st.size < HEAD_BYTES) return null;
    const b = Buffer.alloc(HEAD_BYTES);
    readSync(fd, b, 0, HEAD_BYTES, 0);
    return createHash('sha1').update(b).digest('hex');
  } catch { return null; } finally { try { closeSync(fd); } catch { /* ignore */ } }
}

/** Parse what `scanLines` passes into events [{at (ms), sessionId, serverCount, seq}]; a line whose time cannot be told is dropped (counted in `skipped`). */
function collector(out, zone) {
  return (line) => {
    const p = parseReplaceLine(line);
    if (!p) { out.unparsed++; return; }
    out.parsedLines++;
    const at = localLogTime(p.wall, zone);
    if (at === null) { out.skipped++; return; }
    out.events.push({ at, sessionId: p.sessionId, serverCount: p.serverCount, seq: out.events.length });
  };
}

/* ------------------------------------------------------------------ the files */

/** The stored sets: { v:1, cursor, accounts:{ <acct>: {...} } }. Anything unreadable is an empty store. */
export function readSets(ctx) {
  const raw = readJsonSettled(setsFile(ctx), null);   // a read that meets the file mid-replace (Windows: EPERM, EBUSY) tries again, never reads as an empty store
  const accounts = {};
  if (isObj(raw?.accounts)) {
    for (const [a, e] of Object.entries(raw.accounts)) {
      if (!isObj(e) || !Array.isArray(e.connectors)) continue;
      accounts[lower(a)] = {
        org: typeof e.org === 'string' ? e.org : null, capturedAt: e.capturedAt ?? null, eventAt: e.eventAt ?? null, sessionId: e.sessionId ?? null,
        serverCount: Number.isFinite(e.serverCount) ? e.serverCount : e.connectors.length, settled: !!e.settled, withheld: !!e.withheld,
        intervalStart: e.intervalStart ?? null, restore: normRestore(e.restore),
        connectors: e.connectors.filter(isObj).map((c) => ({ name: clean(c.name, 80), url: typeof c.url === 'string' ? displayUrl(c.url) : null, uuid: typeof c.uuid === 'string' ? c.uuid : null })),   // re-redacted on read: a set stored by an older version never prints a secret
      };
    }
  }
  const c = raw?.cursor;
  const cursor = isObj(c) && typeof c.file === 'string' && Number.isFinite(c.offset) && typeof c.firstLine === 'string'
    ? { file: c.file, size: Number.isFinite(c.size) ? c.size : c.offset, offset: c.offset, firstLine: c.firstLine, ...(Number.isFinite(c.backfilledAt) ? { backfilledAt: c.backfilledAt } : {}) } : null;
  return { v: 1, cursor, accounts };
}

/**
 * 0.5.22: the saved restore answers and wake counters of one account, `accounts.<acct>.restore` in the same file:
 * { approvedAt (iso|null), standing (bool), orgName (string|null), providers: {<provider>: <email>}, items: {<connector key>: {name, wakes, lastWakeAt, setSig, switchAt}} }.
 * Rebuilt field by field on every read and write, so nothing else a hand edit left in it is ever carried along. null when the account has none.
 */
export function normRestore(r) {
  if (!isObj(r)) return null;
  const providers = {};
  if (isObj(r.providers)) for (const [k, v] of Object.entries(r.providers)) if (/^[a-z][a-z0-9-]{0,30}$/.test(k) && typeof v === 'string' && v.length <= 200) providers[k] = v;
  const items = {};
  if (isObj(r.items)) {
    for (const [k, v] of Object.entries(r.items)) {
      if (!isObj(v) || typeof k !== 'string' || !k || k.length > 400) continue;
      items[k] = {
        name: typeof v.name === 'string' ? clean(v.name, 80) : null, wakes: Number.isFinite(v.wakes) && v.wakes > 0 ? Math.floor(v.wakes) : 0,
        lastWakeAt: typeof v.lastWakeAt === 'string' ? v.lastWakeAt : null, setSig: typeof v.setSig === 'string' ? v.setSig.slice(0, 40) : null,
        switchAt: Number.isFinite(v.switchAt) ? v.switchAt : 0,
      };
    }
  }
  return {
    approvedAt: typeof r.approvedAt === 'string' && Number.isFinite(Date.parse(r.approvedAt)) ? r.approvedAt : null, standing: r.standing === true,
    orgName: typeof r.orgName === 'string' && r.orgName.trim() ? clean(r.orgName, 80) : null, providers, items,
  };
}

export function writeSets(ctx, sets) {
  // Only name, url and uuid of a connector are ever stored: rebuilt field by field, never spread from a record.
  const accounts = {};
  for (const [a, e] of Object.entries(sets.accounts)) {
    accounts[a] = { org: e.org ?? null, capturedAt: e.capturedAt, eventAt: e.eventAt, sessionId: e.sessionId, serverCount: e.serverCount, settled: !!e.settled, withheld: !!e.withheld, intervalStart: e.intervalStart ?? null, ...(normRestore(e.restore) ? { restore: normRestore(e.restore) } : {}),
      connectors: e.connectors.map((c) => ({ name: c.name, url: c.url ?? null, uuid: c.uuid ?? null })) };
  }
  writeJsonAtomic(setsFile(ctx), { v: 1, cursor: sets.cursor ?? null, accounts });
}

/* ------------------------------------------------------------------ the record side */

/** `remoteMcpServersConfig` of a parsed record as [{name, url, uuid}] (display url), or null when the record has none. Reads three keys of each entry and nothing else. */
export function entriesOf(rec) {
  const raw = rec?.remoteMcpServersConfig;
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const c of raw) {
    if (!isObj(c)) continue;
    const name = typeof c.name === 'string' ? clean(c.name, 80) : '';
    const url = typeof c.url === 'string' ? displayUrl(c.url) : null;
    const uuid = typeof c.uuid === 'string' && UUID.test(c.uuid) ? c.uuid.toLowerCase() : null;
    if (!name && !url) continue;
    out.push({ name: name || (url ?? ''), url, uuid });
  }
  return out;
}
const sigOf = (list) => list.map((c) => `${c.uuid ?? ''}|${c.url ?? ''}|${c.name}`).sort().join('\n');

/** Every readable copy of a record under the store: [{folder, mtimeMs, list, withheld}] (hard-linked copies are read once). */
function recordCopies(folders, sessionId) {
  const out = []; const seen = new Set();
  for (const f of folders) {
    const p = join(f.path, `${sessionId}.json`);
    let st; try { st = statSync(p); } catch { continue; }
    const key = st.ino ? `${st.dev}:${st.ino}` : null;
    if (key && seen.has(key)) { const first = out.find((c) => c.key === key); if (first) out.push({ ...first, folder: f }); continue; }
    let rec; try { rec = JSON.parse(readFileSync(p, 'utf8')); } catch { continue; }
    const list = entriesOf(rec);
    if (!list) continue;
    const w = rec.withheldConnectorHosts;
    const withheld = w !== undefined && w !== null && (!Array.isArray(w) || w.length > 0);
    if (key) seen.add(key);
    out.push({ key, folder: f, mtimeMs: st.mtimeMs, list, withheld });
  }
  return out;
}

/**
 * The connector list that record copy holds for one refresh event, or null. The copies are compared by their uuid/url/name set: when they all agree
 * it is that set; when they disagree only a copy written at or after the event counts (agree among those, else the account's own folder, else null).
 * @returns {{list, withheld, org}|null}
 */
export function pickRecordSet(folders, sessionId, eventAt, acct) {
  const copies = recordCopies(folders, sessionId);
  if (!copies.length) return null;
  let use = copies;
  if (new Set(copies.map((c) => sigOf(c.list))).size > 1) {
    use = copies.filter((c) => c.mtimeMs >= eventAt);
    if (!use.length) return null;
    if (new Set(use.map((c) => sigOf(c.list))).size > 1) {
      use = use.filter((c) => c.folder.acct === acct);
      if (!use.length || new Set(use.map((c) => sigOf(c.list))).size > 1) return null;
    }
  }
  const pick = use.find((c) => c.folder.acct === acct);   // never another account's copy: its list may be the other account's connectors
  if (!pick) return null;
  const mine = folders.filter((f) => f.acct === acct);
  const holding = copies.filter((c) => c.folder.acct === acct).map((c) => c.folder.org);
  const orgs = new Set(holding);
  const org = orgs.size === 1 ? [...orgs][0] : (!orgs.size && mine.length === 1 ? mine[0].org : null);
  return { list: pick.list, withheld: pick.withheld, org };
}

/* ------------------------------------------------------------------ capture */

/**
 * Turn events into candidate sets and fold them into `sets` (mutated). Rules (plan 1, capture algorithm):
 *  - only the LAST event of a session can be matched to its record (a record holds the newest set it was written with);
 *  - the account is the one signed in at the event (switch history); unknown -> skipped;
 *  - accepted when the record's list length equals serverCount, or is shorter and the record has withheldConnectorHosts;
 *  - settled when the event is SETTLE_MS or more into its sign-in; the newest settled event of an interval wins, else the fullest unsettled one;
 *  - a later interval of an account replaces the stored set even when smaller (connectors can be removed).
 * @returns {string[]} the accounts whose stored set changed
 */
export function applyEvents(ctx, sets, events, o = {}) {
  const folders = o.folders ?? (ctx.store ? listFolders(ctx.store) : []);
  const { list: history } = switchHistory(ctx, { acct: o.signedIn });
  const now = o.now ?? ctx.now();
  const last = new Map();
  for (const e of events) { const p = last.get(e.sessionId); if (!p || e.seq >= p.seq) last.set(e.sessionId, e); }
  // an event in the gap before a recorded switch (not the first history entry) is dropped; its session is not matched to an older event
  const inGap = (t) => history.some((h, i) => i > 0 && h.at > t && h.at - t <= GAP_MS);
  for (const [id, e] of last) if (inGap(e.at)) last.delete(id);
  events = events.filter((e) => last.has(e.sessionId));

  // the first event of each sign-in interval in this batch: the settle clock of an interval with no recorded start (history entry at 0)
  const firstOf = new Map();
  for (const e of events) {
    const a = acctAt(history, e.at, o.signedIn); if (!a) continue;
    const start = coverStart(history, e.at);
    const k = `${a}@${start}`;
    if (!firstOf.has(k) || e.at < firstOf.get(k)) firstOf.set(k, e.at);
  }

  const cands = new Map();   // acct -> [candidate]
  let picked = [...last.values()].sort((x, y) => y.at - x.at);
  if (o.maxEvents) picked = picked.slice(0, o.maxEvents);
  for (const e of picked) {
    const acct = acctAt(history, e.at, o.signedIn);
    if (!acct) continue;
    const start = coverStart(history, e.at);
    const rec = pickRecordSet(folders, e.sessionId, e.at, acct);
    if (!rec) continue;
    const n = rec.list.length;
    if (!(n === e.serverCount || (n < e.serverCount && rec.withheld))) continue;
    const settleFrom = start > 0 ? start : firstOf.get(`${acct}@${start}`);
    const cand = {
      acct, org: rec.org, eventAt: e.at, sessionId: e.sessionId, serverCount: e.serverCount, settled: e.at >= settleFrom + SETTLE_MS, withheld: n < e.serverCount,
      intervalStart: start, connectors: rec.list,
    };
    if (!cands.has(acct)) cands.set(acct, []);
    cands.get(acct).push(cand);
  }

  const changed = [];
  for (const [acct, list] of cands) {
    const maxStart = Math.max(...list.map((c) => c.intervalStart));
    const inLatest = list.filter((c) => c.intervalStart === maxStart);
    const settled = inLatest.filter((c) => c.settled).sort((a, b) => b.eventAt - a.eventAt);
    const best = settled[0] ?? [...inLatest].sort((a, b) => b.serverCount - a.serverCount || b.eventAt - a.eventAt)[0];
    const cur = sets.accounts[acct];
    const curStart = cur?.intervalStart ? Date.parse(cur.intervalStart) : -1;
    let take = false;
    if (cur?.settled && best.intervalStart === curStart && best.eventAt > now - GAP_MS) continue;   // too fresh to replace a settled set: the sign-in behind it may not be recorded yet
    if (!cur) take = true;
    else if (best.intervalStart > curStart) take = true;
    else if (best.intervalStart === curStart) {
      const curAt = Date.parse(cur.eventAt) || 0;
      if (best.settled) take = !cur.settled || best.eventAt >= curAt;
      else if (!cur.settled) take = best.serverCount > cur.serverCount || (best.serverCount === cur.serverCount && best.eventAt > curAt);
    }
    if (!take) continue;
    const entry = {
      org: best.org, capturedAt: iso(now), eventAt: iso(best.eventAt), sessionId: best.sessionId, serverCount: best.serverCount, settled: best.settled, withheld: best.withheld,
      intervalStart: iso(best.intervalStart), connectors: best.connectors,
    };
    const same = cur && cur.eventAt === entry.eventAt && cur.sessionId === entry.sessionId && cur.settled === entry.settled && sigOf(cur.connectors) === sigOf(entry.connectors);
    sets.accounts[acct] = same ? cur : { ...entry, restore: cur?.restore ?? null };   // the saved restore answers outlive a new capture
    if (!same) changed.push(acct);
  }
  return changed;
}

/** The start of the history entry that covers time t (ms; 0 for a seed entry that has no real start). */
function coverStart(history, t) {
  let hit = null;
  for (const e of history) { if (e.at <= t) hit = e; else break; }
  return hit ? hit.at : 0;
}

/**
 * Read the new log events and store the sets. Incremental from the saved cursor (bounded to MAX_PASS_BYTES and MAX_PASS_EVENTS); a full read of
 * main4..main (`backfill`) when there is no cursor, when the log was rotated more than once since, or when asked. Never throws.
 * o: { logDir, signedIn, now, backfill, maxBytes, maxEvents, zone, folders }
 * @returns {{ran, reason?, mode?, events?, changed?:string[], parsedLines?, unparsed?, skipped?, formatChanged?:boolean}}
 */
export function captureFromLog(ctx, o = {}) {
  return withSetsLock(ctx, () => captureFromLogUnlocked(ctx, o));
}

function captureFromLogUnlocked(ctx, o = {}) {
  try {
    const dir = o.logDir !== undefined ? o.logDir : appLogDir(ctx);
    if (!dir) return { ran: false, reason: 'no-log-dir' };
    const mainPath = join(dir, 'main.log');
    const size = sizeOf(mainPath);
    if (size === null) return { ran: false, reason: 'no-log' };
    const signedIn = o.signedIn !== undefined ? o.signedIn : signedInNow(ctx);
    const sets = readSets(ctx);
    const maxBytes = o.maxBytes ?? MAX_PASS_BYTES;
    const acc = { events: [], skipped: 0, parsedLines: 0, unparsed: 0 };
    const add = collector(acc, o.zone);
    const cur = sets.cursor;
    let mode = 'incremental';
    let next = null;   // the cursor to save
    let readBytes = 0;

    const head = headHash(mainPath);
    const sameFile = cur && cur.file === 'main.log' && head && head === cur.firstLine;
    if (o.backfill || !cur || cur.file !== 'main.log') mode = 'backfill';
    else if (sameFile && size >= cur.offset) mode = 'incremental';
    else {
      // rotated: main.log became main1.log; the unread tail of the old file is in main1.log
      const m1 = join(dir, 'main1.log');
      if (headHash(m1) === cur.firstLine && (sizeOf(m1) ?? 0) >= cur.offset) mode = 'rotated';
      else mode = 'backfill';
    }

    if (mode === 'backfill') {
      for (const f of LOG_FILES) {
        const p = join(dir, f); const sz = sizeOf(p);
        if (sz === null) continue;
        if (f === 'main.log') {
          const consumed = scanLines(p, 0, size, add, false);
          readBytes += consumed;
          next = { file: 'main.log', size, offset: consumed, firstLine: head ?? '' };
        } else { scanLines(p, 0, sz, add, true); readBytes += sz; }
      }
    } else {
      if (mode === 'rotated') {
        const m1 = join(dir, 'main1.log'); const sz = sizeOf(m1);
        scanLines(m1, cur.offset, sz, add, true); readBytes += sz - cur.offset;
        const to = Math.min(size, maxBytes);
        const consumed = scanLines(mainPath, 0, to, add, false);
        readBytes += consumed;
        next = { file: 'main.log', size, offset: consumed, firstLine: head ?? '' };
      } else {
        const to = Math.min(size, cur.offset + maxBytes);
        const consumed = scanLines(mainPath, cur.offset, to, add, false);
        readBytes += consumed - cur.offset;
        next = { file: 'main.log', size, offset: consumed, firstLine: cur.firstLine };
      }
    }

    // the log has `[CCD]` refresh lines the parser cannot read: say so, never guess (plan risk 1)
    const formatChanged = acc.parsedLines === 0 && acc.unparsed > 0;
    const changed = acc.events.length ? applyEvents(ctx, sets, acc.events, { signedIn, now: o.now ?? ctx.now(), folders: o.folders, maxEvents: mode === 'incremental' ? (o.maxEvents ?? MAX_PASS_EVENTS) : o.maxEvents }) : [];
    const persist = mode !== 'incremental' || changed.length > 0 || acc.events.length > 0 || readBytes >= CURSOR_SAVE_BYTES;
    if (persist) {
      if (next) next.backfilledAt = mode === 'backfill' ? (o.now ?? ctx.now()) : cur?.backfilledAt;   // when the last full read was: ensureSets does not repeat it within BACKFILL_RETRY_MS
      sets.cursor = next && next.firstLine ? next : null;   // a log too short to recognise again is read in full next time
      writeSets(ctx, sets);
    }
    return { ran: true, mode, events: acc.events.length, changed, parsedLines: acc.parsedLines, unparsed: acc.unparsed, skipped: acc.skipped, formatChanged };
  } catch (e) {
    return { ran: false, reason: 'error', error: String(e?.message ?? e).slice(0, 200) };
  }
}

/** Full read of main4..main. */
export const backfill = (ctx, o = {}) => captureFromLog(ctx, { ...o, backfill: true });

/** The sets for a command: a backfill first when the cursor is missing or an account in `need` has no entry. Never throws. */
export function ensureSets(ctx, o = {}) {
  const have = readSets(ctx);
  const lacking = (o.need ?? []).filter(Boolean).some((a) => !have.accounts[lower(a)]);
  const recent = Number.isFinite(have.cursor?.backfilledAt) && (o.now ?? ctx.now()) - have.cursor.backfilledAt < BACKFILL_RETRY_MS;
  const capture = captureFromLog(ctx, { ...o, backfill: !!(o.backfill || !have.cursor || (lacking && !recent)) });
  return { sets: readSets(ctx), capture };
}

/* ------------------------------------------------------------------ the diff */

/**
 * What a connector is compared by: its normalized URL, else its lower-cased name. uuids differ between accounts and are never compared.
 * A URL that was redacted for display (a secret in it) is no identity: such a connector is keyed by its name plus the host that is still shown.
 */
export function connectorKey(c) {
  if (isRedactedUrl(c?.url)) {
    const host = /^[a-z][a-z0-9+.-]*:\/\/([^/]*)/i.exec(c.url)?.[1] ?? '';
    return `name:${lower(c?.name ?? '')}|${lower(host)}`;
  }
  const u = c?.url ? normUrl(c.url) : null;
  return u ?? `name:${lower(c?.name ?? '')}`;
}

export const waiverMatches = (w, c, acct) => (w.account === '*' || w.account === lower(acct))
  && (w.key === connectorKey(c) || (w.key.startsWith('name:') && w.key === `name:${lower(c.name)}`));

/**
 * source - target (missing on the target), minus the waived ones for that target; target - source (extra, info only).
 * @returns {{missing:[{name,url}], waived:[{name,url,since,reason}], extra:[{name,url}]}}
 */
export function diffSets(source, target, waivers = [], targetAcct = null) {
  const have = new Set((target?.connectors ?? []).map(connectorKey));
  const src = new Set((source?.connectors ?? []).map(connectorKey));
  const missing = []; const waived = [];
  for (const c of source?.connectors ?? []) {
    if (have.has(connectorKey(c))) continue;
    const w = waivers.find((x) => waiverMatches(x, c, targetAcct));
    if (w) waived.push({ name: c.name, url: c.url ?? null, since: w.since ?? null, reason: w.reason ?? '' });
    else missing.push({ name: c.name, url: c.url ?? null });
  }
  const extra = (target?.connectors ?? []).filter((c) => !src.has(connectorKey(c))).map((c) => ({ name: c.name, url: c.url ?? null }));
  return { missing, waived, extra };
}

/* ------------------------------------------------------------------ waivers */

/** The stored waivers: [{account: <acct uuid>|'*', key, name, since, reason}]. */
export function readWaivers(ctx) {
  const raw = readJson(waiversFile(ctx), null);
  const list = Array.isArray(raw?.waivers) ? raw.waivers : [];
  return list.filter((w) => isObj(w) && typeof w.key === 'string' && w.key).map((w) => ({
    account: typeof w.account === 'string' && w.account ? lower(w.account) : '*', key: w.key, name: typeof w.name === 'string' ? w.name : null, since: w.since ?? null, reason: typeof w.reason === 'string' ? w.reason : '',
  }));
}
const writeWaivers = (ctx, waivers) => writeJsonAtomic(waiversFile(ctx), { v: 1, waivers });

/** The key a name or URL typed by a person stands for. */
export function waiverKeyOf(input) {
  const s = String(input ?? '').trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) { const u = normUrl(s); return u ? { key: u, name: null } : null; }
  return { key: `name:${lower(clean(s, 80))}`, name: clean(s, 80) };
}

/** The full account id for `--account` (a full uuid or a unique prefix among the accounts that have a folder or a captured set), or '*'. Throws on no or several matches. */
export function resolveWaiverAccount(ctx, a, sets = readSets(ctx)) {
  if (a === undefined || a === null || a === '*') return '*';
  const q = lower(String(a));
  const known = [...new Set([...(ctx.store ? accountsOf(listFolders(ctx.store)).map(lower) : []), ...Object.keys(sets.accounts)])];
  const m = known.filter((k) => k === q).length ? known.filter((k) => k === q) : known.filter((k) => k.startsWith(q));
  if (m.length === 1) return m[0];
  throw new Error(m.length ? `--account ${a} matches ${m.length} accounts: ${m.map(id8).join(', ')}` : `--account ${a}: no such account (known: ${known.map(id8).join(', ') || 'none'})`);
}

/** Add (or update the reason of) a waiver. `input`: a connector name or URL. */
export function addWaiver(ctx, input, { account = '*', reason = '', now = ctx.now() } = {}) {
  const k = waiverKeyOf(input);
  if (!k) throw new Error('give a connector name or URL');
  const waivers = readWaivers(ctx);
  const acct = account === '*' ? '*' : lower(account);
  let name = k.name;
  if (!name) { const hit = Object.values(readSets(ctx).accounts).flatMap((e) => e.connectors).find((c) => c.url && normUrl(c.url) === k.key); name = hit?.name ?? null; }
  const i = waivers.findIndex((w) => w.account === acct && w.key === k.key);
  const entry = { account: acct, key: k.key, name, since: i >= 0 ? (waivers[i].since ?? iso(now)) : iso(now), reason: clean(reason, 200) };
  if (i >= 0) waivers[i] = entry; else waivers.push(entry);
  writeWaivers(ctx, waivers);
  return { added: i < 0, waiver: entry };
}

/** Remove the waivers for a name or URL (of one account when given, else of every account). Returns how many were removed. */
export function removeWaiver(ctx, input, { account } = {}) {
  const k = waiverKeyOf(input);
  if (!k) throw new Error('give a connector name or URL');
  const waivers = readWaivers(ctx);
  const acct = account === undefined || account === null ? null : (account === '*' ? '*' : lower(account));
  const keep = waivers.filter((w) => !(w.key === k.key && (acct === null || w.account === acct)));
  const removed = waivers.length - keep.length;
  if (removed) writeWaivers(ctx, keep);
  return { removed };
}

/* ------------------------------------------------------------------ the `accounts connectors` report */

/**
 * Each account's stored set with the waivers, and the diff of the signed-in (or `source`) account against every other account that has a set.
 * Names and display URLs only.
 */
export function connectorsReport(ctx, o = {}) {
  const loaded = lower(o.loaded ?? (o.signedIn !== undefined ? o.signedIn : signedInNow(ctx)) ?? '') || null;
  const folders = ctx.store ? listFolders(ctx.store) : [];
  const need = [...new Set([...accountsOf(folders).map(lower)])];
  const { sets, capture } = ensureSets(ctx, { ...o, signedIn: loaded, need, backfill: !!o.backfill });
  const waivers = readWaivers(ctx);
  const accounts = Object.entries(sets.accounts).map(([a, e]) => ({
    account: id8(a), loaded: a === loaded, count: e.connectors.length, serverCount: e.serverCount, eventAt: e.eventAt, capturedAt: e.capturedAt, settled: e.settled, withheld: e.withheld,
    org: id8(e.org), connectors: e.connectors.map((c) => ({ name: c.name, url: c.url })),
  }));
  const noSet = need.filter((a) => !sets.accounts[a]).map(id8);
  const diffs = [];
  const src = loaded ? sets.accounts[loaded] : null;
  if (src) for (const [a, e] of Object.entries(sets.accounts)) {
    if (a === loaded) continue;
    diffs.push({ from: id8(loaded), to: id8(a), ...diffSets(src, e, waivers, a) });
  }
  return {
    loaded: id8(loaded), accounts, noSet, diffs,
    waivers: waivers.map((w) => ({ account: w.account === '*' ? '*' : id8(w.account), name: w.name ?? w.key, key: w.key, since: w.since, reason: w.reason })),
    capture: capture ? { ran: !!capture.ran, mode: capture.mode ?? null, reason: capture.reason ?? null, events: capture.events ?? 0, formatChanged: !!capture.formatChanged } : null,
  };
}

const cn = (c) => `${c.name}${c.url ? (isRedactedUrl(c.url) ? ' (URL hidden: it holds a secret)' : ` (${c.url})`) : ''}`;

export function formatConnectors(r) {
  const out = [];
  if (r.capture && !r.capture.ran) out.push(`log not read: ${r.capture.reason ?? 'unknown'}`);
  if (r.capture?.formatChanged) out.push('the app log has refresh lines this version cannot read (log format changed): sets are unknown, not guessed');
  if (!r.accounts.length) out.push('no connector set has been captured yet');
  for (const a of r.accounts) {
    out.push(`account ${a.account}${a.loaded ? ' (loaded)' : ''}: ${a.count} connector(s), as of ${a.eventAt ?? 'unknown'}, ${a.settled ? 'settled' : 'not settled (may be short)'}${a.withheld ? `, ${a.serverCount - a.count} withheld by the app` : ''}`);
    for (const c of a.connectors) out.push(`  ${cn(c)}`);
  }
  if (r.noSet.length) out.push(`no captured set: ${r.noSet.join(', ')}`);
  for (const d of r.diffs) {
    out.push(`${d.to} vs loaded ${d.from}: missing ${d.missing.length}, waived ${d.waived.length}, extra ${d.extra.length}`);
    for (const c of d.missing) out.push(`  missing ${cn(c)}`);
    for (const c of d.waived) out.push(`  waived ${cn(c)}${c.reason ? `: ${c.reason}` : ''}`);
    for (const c of d.extra) out.push(`  extra ${cn(c)}`);
  }
  for (const w of r.waivers) out.push(`waiver ${w.name} for ${w.account === '*' ? 'any account' : w.account}${w.reason ? `: ${w.reason}` : ''}`);
  return out;
}

/* ------------------------------------------------------------------ `accounts connector-stale` (0.5.21 leg B) */

const DAY_MS = 24 * 3600 * 1000;
const msOf = (v) => (typeof v === 'number' ? v : Date.parse(v ?? ''));

/** A session the user can still be working in: Remote Control on (the same test the restore uses), or the explicit flag. */
const remoteOn = (rec) => rec.remoteControlUserEnabled === true || rec.remoteControlActive === true || (Array.isArray(rec.bridgeSessionIds) && rec.bridgeSessionIds.length > 0);

/**
 * Every connector the sets know, by key: {name, ids} where ids = every uuid it has had in any account's captured set (old or new). 0.5.30.
 * @returns {Map<string,{name:string, ids:Set<string>}>}
 */
export function connectorIndex(sets) {
  const idx = new Map();
  for (const e of Object.values(sets?.accounts ?? {})) for (const c of e.connectors ?? []) {
    const k = connectorKey(c);
    const cur = idx.get(k) ?? { name: c.name, ids: new Set() };
    if (c.uuid) cur.ids.add(c.uuid);
    idx.set(k, cur);
  }
  return idx;
}

/**
 * Sessions of the signed-in account whose stored connector snapshot is out of step with the account's captured set: `staleIds` = entries whose uuid
 * is not one of the account's connector uuids (an id from the other account, or a connector that is gone), `lacking` = connectors the account has that the
 * snapshot does not hold. Live folders of that account only; not archived, not a scheduled-task run; active within `days`, or Remote Control on.
 * Reads id, title, lastActivityAt and the name, url and uuid of each entry; nothing else. A session only the app can refresh: open it once.
 * 0.5.30: each row also holds `used`: the names, among the connectors that make it stale (old ids, lacking), that the session's own transcript
 * calls (tool_use names only, connuse.mjs); [] when the transcript is not found or uses none of them. All rows are returned; `viewStale` filters.
 * o: { active, days, now, sets (injected), projects (the transcript folder), useCache (a folder for the per-transcript cache) }
 * @returns {{active, setAt, settled, days, known, reason, sessions:[{id, title, lastActivityAt, staleIds, lacking, used}]}}
 */
export function staleSessions(ctx, o = {}) {
  const now = o.now ?? ctx.now();
  const active = lower(o.active ?? signedInNow(ctx) ?? '') || null;
  const days = Number.isFinite(o.days) ? o.days : 7;
  const base = { active: id8(active), setAt: null, settled: null, days, known: false, reason: null, sessions: [] };
  if (!active) return { ...base, reason: 'the signed-in account is not known' };
  const sets = o.sets ?? ensureSets(ctx, { signedIn: active, now, need: [active] }).sets;
  const set = sets.accounts[active];
  if (!set) return { ...base, reason: `no captured connector set for account ${id8(active)}` };
  const uuids = new Set(set.connectors.map((c) => c.uuid).filter(Boolean));
  const keys = new Map(set.connectors.map((c) => [connectorKey(c), c]));
  const index = connectorIndex(sets);
  const projects = o.projects ?? join(claudeHome(), 'projects');
  const cacheDir = o.useCache ?? accPath(ctx, 'connector-use');
  const seen = new Map();
  for (const f of ctx.store ? listFolders(ctx.store).filter((x) => x.acct === active) : []) {
    let names; try { names = readdirSync(f.path); } catch { continue; }
    for (const n of names) {
      const m = /^(local_[0-9a-f-]{36})\.json$/i.exec(n);
      if (!m) continue;
      const p = join(f.path, n);
      let st; try { st = statSync(p); } catch { continue; }
      const prev = seen.get(m[1].toLowerCase());
      if (!prev || st.mtimeMs > prev.mtimeMs) seen.set(m[1].toLowerCase(), { p, mtimeMs: st.mtimeMs });
    }
  }
  const sessions = [];
  for (const [id, { p }] of seen) {
    let rec; try { rec = JSON.parse(readFileSync(p, 'utf8')); } catch { continue; }
    if (!isObj(rec) || rec.isArchived === true || rec.scheduledTaskId) continue;
    const last = msOf(rec.lastActivityAt);
    if (!(Number.isFinite(last) && now - last <= days * DAY_MS) && !remoteOn(rec)) continue;
    const list = entriesOf(rec);
    if (!list) continue;
    const staleIds = list.filter((c) => c.uuid && !uuids.has(c.uuid)).length;
    const have = new Set(list.map(connectorKey));
    const lacking = [...keys.keys()].filter((k) => !have.has(k)).length;
    if (!staleIds && !lacking) continue;
    // the connectors behind the staleness: entries with an old id, and the account's connectors the snapshot lacks
    const affected = [
      ...list.filter((c) => c.uuid && !uuids.has(c.uuid)).map((c) => ({ name: c.name, ids: [...(index.get(connectorKey(c))?.ids ?? []), c.uuid] })),
      ...[...keys.keys()].filter((k) => !have.has(k)).map((k) => ({ name: keys.get(k).name, ids: [...(index.get(k)?.ids ?? [])] })),
    ];
    const tp = transcriptFor(projects, rec);
    const used = tp ? usedNames(usedToolIds(tp, { cacheDir }), affected) : [];
    sessions.push({ id, title: clean(rec.title, 60), lastActivityAt: Number.isFinite(last) ? iso(last) : null, staleIds, lacking, used });
  }
  sessions.sort((a, b) => (Date.parse(b.lastActivityAt ?? '') || 0) - (Date.parse(a.lastActivityAt ?? '') || 0) || (a.id < b.id ? -1 : 1));
  return { ...base, known: true, setAt: set.eventAt, settled: set.settled, sessions };
}

/** 0.5.30: the default view keeps only the sessions that use a connector that is stale for them; `all` keeps every row. `hidden` counts the others. */
export function viewStale(r, { all = false } = {}) {
  const rows = r.sessions ?? [];
  const sessions = all ? rows : rows.filter((s) => s.used?.length);
  return { ...r, sessions, hidden: all ? 0 : rows.length - sessions.length, all };
}

export function formatStale(r) {
  if (!r.known) return [`connector-stale: ${r.reason ?? 'unknown'}; nothing compared`];
  const out = [`account ${r.active}: ${r.sessions.length} session(s) with an out-of-date connector snapshot${r.all === false ? ' that use one of those connectors' : ''} (active in the last ${r.days} days or Remote Control on)${r.settled ? '' : '; the account set is not settled, this may list too many'}`];
  for (const s of r.sessions) out.push(`${s.id.slice(0, 14)}  ${s.title || '(untitled)'}  old ids: ${s.staleIds}, lacking: ${s.lacking}, used: ${s.used?.length ? s.used.join(', ') : 'none'}`);
  if (r.hidden) out.push(`${r.hidden} more session(s) are out of date but use none of the connectors that are stale for them (hidden; --all lists them).`);
  if (r.sessions.length) out.push('Open each once in the app sidebar to refresh it (nothing is lost, no restart).');
  return out;
}

/* ------------------------------------------------------------------ restore data for `accounts ready` (0.5.21 leg B) */

/** Said wherever a connector's URL is not shown because it holds a secret: the real URL is never typed from here. */
const URL_HIDDEN_HOW = "its URL is not shown because it holds a secret; the user gets it from the loaded account (claude.ai Settings > Connectors, that connector's entry) or from the service's own setup page";

/**
 * The org that belongs to an account, from the app's own skills-plugin folder (`local-agent-mode-sessions/skills-plugin/<org>/<account>`, folder
 * names only, no file is opened). The app creates it for the org an account is a member of, while session-sync copies of records can sit in
 * several orgs of one account. Exactly one org holding the account's folder gives the org, otherwise null.
 */
export function ownOrgOf(ctx, acct) {
  try {
    const root = join(ctx.userData ?? '', 'local-agent-mode-sessions', 'skills-plugin');
    const orgs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && UUID.test(d.name) && existsSync(join(root, d.name, acct)));
    return orgs.length === 1 ? orgs[0].name : null;
  } catch { return null; }
}

/**
 * What it takes to add each connector the target lacks, from data only: the name and URL of the connector (the loaded account has it), the
 * target's configured email and org (its last capture), and whether the app's browser pane is registered as signed in to that email. No
 * directory-or-custom guess is made: both routes are stated and the person (or the browser worker) picks the one the page offers.
 * @returns {{target, email, org, items:[{name, url, byName, byUrl}], possible, browser, reason}}
 */
export function restoreInfo({ target, email, org, missing, shareState, ctx }) {
  if (!org && ctx) org = ownOrgOf(ctx, target);   // 0.5.22: the capture can be ambiguous (copied records sit in several orgs); the app's own per-account folder is not
  const pane = shareState?.browsers?.pane;
  const paneEmail = typeof pane?.email === 'string' ? pane.email.trim().toLowerCase() : null;
  const sameEmail = !!(email && paneEmail && paneEmail === String(email).trim().toLowerCase());
  const browser = sameEmail && !pane.unavailableAt ? 'pane' : null;
  const need = [];
  if (!email) need.push(`no email configured for account ${id8(target)} (config artifactShare.email ${id8(target)} <email>)`);
  if (!org) need.push(`no org known for account ${id8(target)}`);
  const reason = need.length ? need.join('; ')
    : browser ? `the app's browser pane is signed in as ${email}`
      : !paneEmail ? 'no browser pane is registered (artifacts pane <email>); the steps are for a person'
        : sameEmail ? "the app's browser pane was reported unavailable at its last use" : `the app's browser pane is signed in as another account, not ${email}`;
  return {
    target: id8(target), email: email ?? null, org: id8(org), possible: !need.length, browser, reason,
    items: missing.map((c) => {
      const hidden = isRedactedUrl(c.url);
      const url = c.url && !hidden ? c.url : null;
      return {
        name: c.name, url, urlHidden: hidden, byName: `claude.ai Settings > Connectors: search the directory for "${c.name}" (Settings > Connectors opens the Plugins page) and press Add`,
        byUrl: url ? `or Add custom connector with name "${c.name}" and URL ${url}` : null, ...(hidden ? { getUrl: URL_HIDDEN_HOW } : {}),
      };
    }),
  };
}

/* ------------------------------------------------------------------ `accounts status`: "Connectors missing" from the captured sets */

/**
 * Replace the `connectorsMissing` of each status view with the captured-set diff when its account and at least one other account have a captured
 * set (union over the other accounts of what they have and the view's account lacks, waived ones left out); the view is tagged `connectorsSource`
 * 'captured', else 'estimate' (the session-record guess). Read only: the stored file is read, the app's log is not.
 */
export function viewsFromSets(ctx, views, accts) {
  const sets = readSets(ctx);
  const waivers = readWaivers(ctx);
  return views.map((v) => {
    const full = accts.find((a) => lower(a).startsWith(lower(v.account)));
    const mine = full ? sets.accounts[lower(full)] : null;
    const others = Object.entries(sets.accounts).filter(([a]) => lower(a) !== lower(full ?? ''));
    if (!mine || !others.length) return { ...v, connectorsSource: 'estimate' };
    const miss = new Map();
    for (const [, e] of others) for (const c of diffSets(e, mine, waivers, full).missing) if (!miss.has(connectorKey(c))) miss.set(connectorKey(c), { name: c.name, ...(c.url ? { url: c.url } : {}) });
    return { ...v, connectorsMissing: [...miss.values()], connectorsSource: 'captured' };
  });
}

/* ------------------------------------------------------------------ `accounts connectors --restore-plan` (0.5.21 leg B2) */

/** Where the work stops and a person takes over. Printed with every plan; a browser worker never goes past one of these. */
export const RESTORE_HARD_STOPS = [
  'a password field (never type a password)',
  'a two-factor or one-time code prompt',
  'a CAPTCHA',
  'an account chooser that lists more than one account, or does not list the target email',
  'an org that cannot be confirmed in the org switcher (it shows names, not ids: with more than one org listed and none named for you, stop; never guess)',
  'any payment, upgrade, plan or billing screen, any invite, and any "ask your admin" or owner-only prompt (a Team or Enterprise org may block custom connectors for non-owners)',
  'a Disconnect, Remove, Delete or settings-change button: only Connect and Add are ever pressed',
  'a connector whose URL is hidden (<redacted>) or null and that is not in the directory: never type a redacted URL; hand it to the user',
  'a third-party consent screen (Google or another provider) unless it shows exactly the provider account the user named in the approval, with no chooser; with none named, stop',
  'any error page',
  "never call claude.ai APIs, never read cookies, local storage or the page's network log; follow an OAuth page only when it shows a signed-in session and a plain Allow or Continue for the expected account",
];

/**
 * The ordered steps that bring the target account's connector set level with the other accounts' (the target is the signed-in account unless
 * `o.target` names another). Built from the captured sets only (name, display URL), the target's configured email and org, and the browser
 * registry (`restoreInfo`). Read only apart from the capture `ensureSets` may run. Nothing is added or clicked here.
 * o: { target (full id), active, email, shareState, sets, now }
 * @returns {{target, active, email, org, known, reason, possible, browser, parity, sources:[id8], warnings:[string], items, steps:[string], hardStops:[string]}}
 */
export function restorePlan(ctx, o = {}) {
  const now = o.now ?? ctx.now();
  const active = lower(o.active ?? signedInNow(ctx) ?? '') || null;
  const target = lower(o.target ?? active ?? '') || null;
  const base = { target: id8(target), active: id8(active), email: o.email ?? null, org: null, known: false, reason: null, possible: false, browser: null, parity: null, saved: null, sources: [], warnings: [], items: [], steps: [], hardStops: RESTORE_HARD_STOPS };
  if (!target) return { ...base, reason: 'no signed-in account is known; name the account with --to <acct>' };
  const folders = ctx.store ? listFolders(ctx.store) : [];
  const need = [...new Set(accountsOf(folders).map(lower))];
  const sets = o.sets ?? ensureSets(ctx, { signedIn: active, now, need }).sets;
  const mine = sets.accounts[target];
  if (!mine) return { ...base, reason: `no captured connector set for account ${id8(target)} (it is only visible while that account is signed in)` };
  const others = Object.entries(sets.accounts).filter(([a]) => a !== target);
  const saved = savedView(mine.restore);
  if (!others.length) return { ...base, org: id8(mine.org ?? ownOrgOf(ctx, target)), saved, reason: 'no other account has a captured connector set to level with' };
  const waivers = readWaivers(ctx);
  const miss = new Map();
  for (const [, e] of others) for (const c of diffSets(e, mine, waivers, target).missing) if (!miss.has(connectorKey(c))) miss.set(connectorKey(c), { name: c.name, url: c.url ?? null });
  const missing = [...miss.values()];
  const info = restoreInfo({ target, email: o.email ?? null, org: mine.org, missing, shareState: o.shareState, ctx });
  const warnings = [];
  if (!mine.settled) warnings.push(`account ${id8(target)}'s set was captured soon after a sign-in and may be short; some items may already be there`);
  if (others.some(([, e]) => !e.settled)) warnings.push('another account\'s set is not settled; the list may be too long');
  const who = info.email ?? `the ${id8(target)} account's email`;
  const steps = [];
  if (missing.length) {
    steps.push(info.browser === 'pane'
      ? `Open claude.ai in the Claude app's browser pane (registered as signed in as ${who}); check the account menu shows ${who}.`
      : `Open claude.ai in the Claude app or a browser and check the account menu shows ${who}.`);
    steps.push(info.org ? `Pick org ${info.org} in the org switcher (it shows names, not ids: with one org listed use it; with more than one, ask the user which; never guess).` : "Pick the account's own org in the org switcher (with more than one org listed, ask the user which; never guess).");
    steps.push('Open Settings > Connectors.');
    for (const it of info.items) {
      const custom = it.url ? `; if it is not listed, open the Add dropdown, Add custom connector, enter name "${it.name}" and URL ${it.url}, Continue, then Add`
        : it.urlHidden ? `; if it is not listed, do not add a custom connector: hand "${it.name}" to the user (${URL_HIDDEN_HOW})` : '';
      steps.push(`Add ${it.name}: search the directory for "${it.name}", press Add and allow access for ${who}${custom}.`);
    }
    steps.push('Back here: run `accounts connectors --restore-plan` (or `accounts ready`) again; the list is empty once the app has refreshed a session on this account.');
  }
  return {
    ...base, email: info.email, org: info.org, known: true, reason: info.reason, possible: info.possible, browser: info.browser,
    parity: !missing.length, saved, sources: others.map(([a]) => id8(a)), warnings, items: info.items, steps, hardStops: RESTORE_HARD_STOPS,
  };
}

/** The saved answers of a stored restore block as shown to a reader: no counters. null when nothing is saved. */
export function savedView(r) {
  if (!r || (!r.approvedAt && !r.standing && !r.orgName && !Object.keys(r.providers ?? {}).length)) return null;
  return { approvedAt: r.approvedAt ?? null, standing: !!r.standing, orgName: r.orgName ?? null, providers: { ...(r.providers ?? {}) } };
}

export function formatRestorePlan(p) {
  if (!p.known) return [`restore plan: ${p.reason ?? 'unknown'}; nothing planned`];
  const out = [];
  if (p.parity) { out.push(`account ${p.target}: level with ${p.sources.join(', ')}; nothing to restore`); return out; }
  out.push(`account ${p.target}: ${p.items.length} connector(s) to add to match ${p.sources.join(', ')}${p.email ? ` (${p.email}${p.org ? `, org ${p.org}` : ''})` : ''}`);
  out.push(`browser: ${p.browser ?? 'none'} (${p.reason})`);
  for (const w of p.warnings) out.push(`WARN ${w}`);
  if (p.saved) out.push(`saved answers: ${p.saved.standing ? 'standing approval' : `approved ${p.saved.approvedAt ?? 'never'}`}${p.saved.orgName ? `, org ${p.saved.orgName}` : ''}${Object.entries(p.saved.providers).map(([k, v]) => `, ${k} ${v}`).join('')}`);
  p.steps.forEach((s, i) => out.push(`${i + 1}. ${s}`));
  out.push('Stop and hand over at:');
  for (const h of p.hardStops) out.push(`  - ${h}`);
  return out;
}

/* ------------------------------------------------------------------ the stale marker and its SessionStart line (0.5.21 leg B2) */

/**
 * `accounts/connector-stale.json`: {v, switchAt, to, createdAt, stale?}. Written by the live pass on a switch; `stale` ({at, days, known, count, sessions:[{id, title}]})
 * is added by the waiter's pass once the set has settled (`precomputeStale`, the only place the session store is scanned for it); read by the SessionStart
 * hook, which reads nothing else of the store. Own file, state.json is untouched.
 */
export const staleMarkerFile = (ctx) => accPath(ctx, 'connector-stale.json');
/** A marker older than this is dropped unread. */
export const STALE_MARKER_TTL_MS = 3 * 24 * 3600 * 1000;
const STALE_LINE_MAX = 8;

/** The live pass saw a switch to `to` at `at` (ms). Never throws. */
export function writeStaleMarker(ctx, { at, to }) {
  try {
    writeJsonAtomic(staleMarkerFile(ctx), { v: 1, switchAt: iso(at), to: lower(to) || null, createdAt: iso(ctx.now()) });
    return true;
  } catch { return false; }
}

export function readStaleMarker(ctx) {
  const m = readJson(staleMarkerFile(ctx), null);
  return isObj(m) && Number.isFinite(Date.parse(m.switchAt)) && UUID.test(String(m.to ?? '')) ? m : null;
}

/** Told-claim files older than this are removed when their marker expires. */
const TOLD_KEEP_MS = 30 * 24 * 3600 * 1000;
function pruneTold(ctx, now) {
  try {
    const dir = dirname(accPath(ctx, 'x'));
    for (const n of readdirSync(dir)) {
      const m = /^connector-stale-told-(\d+)$/.exec(n);
      if (m && now - Number(m[1]) > TOLD_KEEP_MS) { try { unlinkSync(join(dir, n)); } catch { /* gone */ } }
    }
  } catch { /* nothing to prune */ }
}

/**
 * The waiter's pass calls this: once the marker's account has a settled set from after the switch, scan the account's session records ONCE
 * (staleSessions) and store the small result in the marker. The SessionStart hook reads only that. Never throws; true when it wrote.
 * o: { now, days, sets (injected) }
 */
export function precomputeStale(ctx, o = {}) {
  try {
    const m = readStaleMarker(ctx);
    if (!m || m.stale) return false;
    const now = o.now ?? ctx.now();
    const sw = Date.parse(m.switchAt);
    if (now - sw > STALE_MARKER_TTL_MS || existsSync(accPath(ctx, `connector-stale-told-${sw}`))) return false;
    const sets = o.sets ?? readSets(ctx);
    const mine = sets.accounts[lower(m.to)];
    if (!mine || !mine.settled || !(Date.parse(mine.eventAt) >= sw)) return false;
    const st = staleSessions(ctx, { active: m.to, days: o.days, now, sets, projects: o.projects });
    // 0.5.30: only the sessions that use a connector that is stale for them are kept (count is theirs); the rest are `connector-stale --all`
    const usedRows = st.sessions.filter((x) => x.used?.length);
    const stale = { at: iso(now), days: st.days, known: st.known, count: usedRows.length, sessions: usedRows.slice(0, STALE_LINE_MAX).map((x) => ({ id: x.id, title: x.title, used: x.used.slice(0, 6) })) };
    writeJsonAtomic(staleMarkerFile(ctx), { v: 1, switchAt: m.switchAt, to: m.to, createdAt: m.createdAt, stale });
    return true;
  } catch { return false; }
}

/** Take the once-per-switch claim; false when it was taken before (or on any error: never tell twice). */
function claimStale(ctx, sw) {
  const file = accPath(ctx, `connector-stale-told-${sw}`);
  try { mkdirSync(dirname(file), { recursive: true }); closeSync(openSync(file, 'wx')); return true; } catch { return false; }
}

/**
 * The SessionStart line for the switch in the stale marker, or null. Fast and read only apart from its claim: the marker (with the stale sessions
 * the waiter precomputed) and the stored sets; never the session store, the app's log or a process. Waits (null, no claim) until the account's set
 * has an event after the switch and is settled and the waiter has stored its stale-session result; says nothing (claim taken) when the account is
 * level with the others and no session holds old ids. Once per switch; a process that dies after the claim loses the line (fail quiet).
 * o: { now, sets (injected) }. Never throws.
 */
export function takeStaleReport(ctx, o = {}) {
  try {
    const m = readStaleMarker(ctx);
    if (!m) return null;
    const now = o.now ?? ctx.now();
    const sw = Date.parse(m.switchAt);
    if (now - sw > STALE_MARKER_TTL_MS) { try { unlinkSync(staleMarkerFile(ctx)); } catch { /* gone */ } pruneTold(ctx, now); return null; }
    if (existsSync(accPath(ctx, `connector-stale-told-${sw}`))) return null;
    const sets = o.sets ?? readSets(ctx);
    const mine = sets.accounts[lower(m.to)];
    if (!mine || !mine.settled || !(Date.parse(mine.eventAt) >= sw)) return null;
    const stale = isObj(m.stale) && Array.isArray(m.stale.sessions) ? m.stale : null;
    if (!stale) return null;   // the waiter has not scanned the store yet; the hook never does
    // 0.5.30: the line names only sessions that use a connector that is stale for them (the waiter stored those) and only those connectors; none: silent
    const st = {
      sessions: stale.sessions.filter((x) => isObj(x) && /^local_[0-9a-f-]{36}$/i.test(String(x.id)) && Array.isArray(x.used) && x.used.length).map((x) => ({ id: x.id, title: clean(x.title, 60), used: x.used.filter((n) => typeof n === 'string').map((n) => clean(n, 40)) })),
    };
    st.count = st.sessions.length ? (Number.isFinite(stale.count) ? Math.max(stale.count, st.sessions.length) : st.sessions.length) : 0;
    if (!claimStale(ctx, sw)) return null;
    if (!st.count) return null;
    const shown = st.sessions.slice(0, STALE_LINE_MAX).map((x) => `[${(x.title || 'untitled').replace(/[[\]()]/g, ' ').replace(/\s+/g, ' ').trim()}](#${x.id}) (uses ${x.used.join(', ')})`);
    const text = `session-sync: after the account switch at ${m.switchAt}, ${st.count} session(s) use connectors that still hold old ids: ${shown.join(', ')}${st.count > STALE_LINE_MAX ? `, and ${st.count - STALE_LINE_MAX} more` : ''}. Open each once in the app sidebar (nothing is lost, no restart). Sessions that use none of them are not listed.`;
    return text;
  } catch { return null; }
}
