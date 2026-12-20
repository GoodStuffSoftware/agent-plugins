/**
 * rclinks.mjs - which Remote Control links were minted under another account (0.5.7).
 *
 * The `ownerAccountUuid` of a `bridge-session` entry says nothing about the account the app was signed in as: the CLI stamps it from its own
 * cached identity, so on a machine that switched accounts every link carries the old account's uuid. The decision "was this link minted
 * under another account" therefore never reads that field. It comes from two records the plugin keeps (and can rebuild):
 *
 *   switch-history.json   [{at (ISO), acct}]: the account that was signed in from `at` on. Appended by the account pass when it sees a
 *                         switch; seeded (and refreshed when it is stale) from the app's remote-control.log, whose `start identity=<org>:<acct>`
 *                         lines name the account of each start of the Remote Control service.
 *   rc-links.json         {v:1, links:{<bridgeSessionId>: {acct, firstSeen}}}: for each link, the account that was signed in when the
 *                         transcript first named it. A cache: it can be rebuilt from the transcript and the history.
 *
 * A transcript's `bridge-session` lines carry no timestamp, so the first sighting of a link is dated by the `timestamp` of the nearest
 * preceding line (only that one token is read from it; nothing else of that line is decoded or kept). Without a date the transcript's
 * modified time is used when it is older than the last switch. A link whose account cannot be told is never called foreign.
 *
 * 0.5.10: "foreign" is not the only way a link is dead. The app retires an account's Remote Control instance at every switch, so a link minted
 * under the account that is signed in NOW, but before this sign-in began (an A to B and back to A round trip), is gone as well, and the CLI's
 * owner check lets it through to a "gone" reattach that mints a link with a default name. `staleLink` answers that, whatever the owner.
 */

import { openSync, readSync, fstatSync, closeSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { accPath, readJson, writeJsonAtomic } from './state.mjs';

export const ledgerFile = (ctx) => accPath(ctx, 'rc-links.json');
export const switchHistoryFile = (ctx) => accPath(ctx, 'switch-history.json');

const lower = (s) => (typeof s === 'string' ? s.toLowerCase() : '');
const msOf = (v) => (typeof v === 'number' ? v : Date.parse(v));

/**
 * The app's Remote Control log. `SESSION_SYNC_RC_LOG` replaces the path (an empty value switches the seed off; the test preload sets it).
 */
export function defaultRcLog(platform = process.platform, env = process.env) {
  if (env.SESSION_SYNC_RC_LOG !== undefined) return env.SESSION_SYNC_RC_LOG || null;
  if (platform === 'win32') return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Claude', 'logs', 'remote-control.log');
  if (platform === 'darwin') return join(homedir(), 'Library', 'Logs', 'Claude', 'remote-control.log');
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'Claude', 'logs', 'remote-control.log');
}

const START_LINE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.\d+)? \[\w+\] start identity=[0-9a-f-]{36}:([0-9a-f-]{36})\b/i;

/** The account changes in a remote-control.log text: [{at (ms, the log's local clock), acct}], oldest first, consecutive repeats dropped. */
export function parseIdentityLog(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = START_LINE.exec(line);
    if (!m) continue;
    const at = new Date(`${m[1]}T${m[2]}`).getTime();
    const acct = lower(m[3]);
    if (!Number.isFinite(at)) continue;
    if (out.length && out[out.length - 1].acct === acct) continue;
    out.push({ at, acct });
  }
  return out;
}

/** Per log path: the parse of the last read, and the size and mtime it was read at. The waiter looks at the history on every poll; an unchanged log is not read again. */
const seedCache = new Map();
let seedReads = 0;
/** How many times a log has actually been read and parsed (a test hook: the steady-state poll must not add to it). */
export const logSeedReads = () => seedReads;

function readLogSeed(rcLog) {
  if (!rcLog) return [];
  let fd; try { fd = openSync(rcLog, 'r'); } catch { return []; }
  try {
    const st = fstatSync(fd);
    const hit = seedCache.get(rcLog);
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.entries.map((e) => ({ ...e }));
    const size = st.size; const len = Math.min(size, 16 * 1024 * 1024);
    const buf = Buffer.alloc(len); readSync(fd, buf, 0, len, size - len);
    seedReads++;
    const entries = parseIdentityLog(buf.toString('utf8'));
    seedCache.set(rcLog, { size, mtimeMs: st.mtimeMs, entries });
    return entries.map((e) => ({ ...e }));
  } catch { return []; } finally { try { closeSync(fd); } catch { /* ignore */ } }
}

/**
 * The switch history: [{at (ms), acct}] oldest first, and `dirty` when it differs from the saved file (a seed or a refresh from the log).
 * Read only. o: { acct (the signed-in account), rcLog (path; null: no seed; default defaultRcLog()) }
 */
export function switchHistory(ctx, o = {}) {
  const raw = readJson(switchHistoryFile(ctx), null);
  let list = Array.isArray(raw)
    ? raw.map((e) => ({ at: msOf(e?.at), acct: lower(e?.acct) })).filter((e) => Number.isFinite(e.at) && e.acct).sort((a, b) => a.at - b.at)
    : null;
  const exists = list !== null;
  list ??= [];
  const cur = lower(o.acct);
  let dirty = !exists;
  if (!exists || (cur && list.length && list[list.length - 1].acct !== cur)) {   // missing, or stale: the app was switched while nothing noted it
    // an explicit null means "no seed"; undefined (a caller that has none, even as a present key) means the app's own log
    const rcLog = o.rcLog !== undefined ? o.rcLog : (ctx.rcLog !== undefined ? ctx.rcLog : defaultRcLog(ctx.platform));
    for (const s of readLogSeed(rcLog)) {
      const last = list[list.length - 1];
      if (last && (s.at <= last.at || s.acct === last.acct)) continue;
      list.push(s); dirty = true;
    }
  }
  if (!list.length) dirty = false;
  return { list, dirty };
}

/**
 * When did the current sign-in begin, if that was within `withinMs` of `nowMs`? (ms), else null: no switch recorded (one history entry only),
 * the last entry names another account, or the switch is older. A watcher that starts just after a switch uses it to sweep at once.
 * Read only. o: { rcLog }
 */
export function recentSwitch(ctx, acct, nowMs, withinMs, o = {}) {
  const { list } = switchHistory(ctx, { ...o, acct });
  const last = list[list.length - 1];
  if (list.length < 2 || !last || last.acct !== lower(acct)) return null;
  const age = nowMs - last.at;
  return age >= 0 && age <= withinMs ? last.at : null;
}

/** The account that was signed in at `tMs`, or null when that cannot be told (before the history, or after a switch nothing recorded). */
export function acctAt(list, tMs, curAcct) {
  let hit = null;
  for (const e of list) { if (e.at <= tMs) hit = e; else break; }
  if (!hit) return null;
  if (hit === list[list.length - 1] && curAcct && hit.acct !== lower(curAcct)) return null;
  return hit.acct;
}

const writeHistory = (ctx, list) => writeJsonAtomic(switchHistoryFile(ctx), list.map((e) => ({ at: new Date(e.at).toISOString(), acct: e.acct })));

/** The account pass saw `acct` signed in at `atMs`: append it when it differs from the last entry. Never throws. */
export function recordSwitch(ctx, acct, atMs, o = {}) {
  try {
    const a = lower(acct);
    if (!a) return false;
    const { list, dirty } = switchHistory(ctx, { ...o, acct: a });
    if (!list.length && o.prev) list.push({ at: 0, acct: lower(o.prev) });   // nothing known before: the account just left was signed in until now
    const last = list[list.length - 1];
    if (last && last.acct === a) { if (dirty) writeHistory(ctx, list); return false; }
    list.push({ at: atMs, acct: a });
    writeHistory(ctx, list);
    return true;
  } catch { return false; }
}

/* ------------------------------------------------------------------ the switch sweep record (0.5.20) */

/**
 * A sign-in whose switch is younger than this and has no finished sweep on record is swept (level-triggered: the record decides, not the edge of
 * one process's own pass). An older switch is left to the quit-time relink and the wake hook.
 */
export const SWEEP_RECENT_MS = 24 * 60 * 60 * 1000;
/** The second sweep of a sign-in, this long after the first finished: it catches the CLIs that reconnected (and minted a random-named link) meanwhile. */
export const SWEEP_SECOND_MS = 4 * 60 * 1000;
/** The report flags the sign-in when no sweep has finished this long after the switch. */
export const SWEEP_ATTENTION_MS = 5 * 60 * 1000;

/** Which sign-in the switch sweep has run for: {acct, at (the switch, ms), startedAt, firstDoneAt, secondDoneAt} (ms). Its own file: never part of the state or the history. */
export const sweepDoneFile = (ctx) => accPath(ctx, 'rc-sweep-done.json');

/** The sweep record, or null when none is saved or it is unreadable. */
export function readSweepDone(ctx) {
  const j = readJson(sweepDoneFile(ctx), null);
  if (!j || typeof j !== 'object' || !Number.isFinite(j.at)) return null;
  return { acct: lower(j.acct), at: j.at, startedAt: Number.isFinite(j.startedAt) ? j.startedAt : null, firstDoneAt: Number.isFinite(j.firstDoneAt) ? j.firstDoneAt : null, secondDoneAt: Number.isFinite(j.secondDoneAt) ? j.secondDoneAt : null };
}

/** Save the sweep record (atomic). Never throws. */
export function writeSweepDone(ctx, rec) {
  try { writeJsonAtomic(sweepDoneFile(ctx), { v: 1, ...rec, acct: lower(rec.acct) }); return true; } catch { return false; }
}

/** Has the sweep of the sign-in that began at `at` for `acct` finished its first pass? (what the waiter and the report both ask) */
export function sweepRanFor(done, acct, at) {
  return !!done && done.acct === lower(acct) && done.at === at && done.firstDoneAt !== null;
}

export function readLedger(ctx) {
  const j = readJson(ledgerFile(ctx), null);
  return j && typeof j === 'object' && j.links && typeof j.links === 'object' ? j : { v: 1, links: {} };
}

/** Record links that are not in the ledger yet: found = {<bridgeSessionId>: {acct, firstSeen (ms)}}. Atomic (tmp + rename); adds only. */
export function observeLinks(ctx, found) {
  const ids = Object.keys(found ?? {});
  if (!ids.length) return 0;
  const led = readLedger(ctx);
  let n = 0;
  for (const id of ids) {
    if (led.links[id]) continue;
    led.links[id] = { acct: lower(found[id].acct), firstSeen: new Date(found[id].firstSeen).toISOString() };
    n++;
  }
  if (n) writeJsonAtomic(ledgerFile(ctx), led);
  return n;
}

/* ------------------------------------------------------------------ the first sighting of a link in a transcript */

const CHUNK = 512 * 1024;
const BLOCK = 256 * 1024;
const LINK_ID = /^[A-Za-z0-9_-]{4,100}$/;
const TS = /"timestamp":"(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)"/g;

/**
 * When did this transcript first name the link? The first `bridge-session` line that carries `"bridgeSessionId":"<id>"`, dated by the
 * nearest preceding line that has a `timestamp`. Only that token is taken from those lines (a regex over the raw bytes); nothing of
 * them is parsed or kept. Returns ms, or null when it cannot be told.
 */
export function firstSeenOfLink(file, bridgeId) { return firstSeenBounds(file, bridgeId).before; }

/**
 * The same search, with both neighbours: `before` is the nearest timestamp before the line, `after` the nearest after it (up to 3 lines
 * each way). A link minted while the session sat idle lies between the two, which may straddle an account switch.
 */
export function firstSeenBounds(file, bridgeId) {
  const none = { before: null, after: null };
  if (!LINK_ID.test(bridgeId ?? '')) return none;
  const needle = Buffer.from(`"bridgeSessionId":"${bridgeId}"`);
  let fd; try { fd = openSync(file, 'r'); } catch { return none; }
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(CHUNK + needle.length);
    for (let pos = 0; pos < size; pos += CHUNK) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      let from = 0;
      for (;;) {
        const i = buf.subarray(0, n).indexOf(needle, from);
        if (i < 0 || i >= CHUNK) break;
        from = i + 1;
        const abs = pos + i;
        const line = bridgeLineStart(fd, abs, needle.length, size);
        if (line !== null) return { before: timestampBefore(fd, line.start), after: timestampAfter(fd, line.end, size) };
      }
    }
    return none;
  } catch { return none; } finally { try { closeSync(fd); } catch { /* ignore */ } }
}

const ID_MARK = Buffer.from('"bridgeSessionId":"');

/**
 * P8: firstSeenBounds for many ids in ONE pass over the file (one search per id reads the whole file when the id is far in, or not there at all:
 * 60 ids in a 200 MB chat took 3.5 to 6.8 s). Same answer per id as firstSeenBounds: the first `bridge-session` line that carries the id, with the
 * same bounds; an id that is not valid or not found gets {before:null, after:null}. Returns a Map id -> {before, after}.
 */
export function firstSeenBoundsMany(file, ids) {
  const none = () => ({ before: null, after: null });
  const out = new Map();
  const want = new Set();
  for (const id of ids ?? []) { out.set(id, none()); if (LINK_ID.test(id ?? '')) want.add(id); }
  if (!want.size) return out;
  let fd; try { fd = openSync(file, 'r'); } catch { return out; }
  try {
    const size = fstatSync(fd).size;
    const tail = ID_MARK.length + 101;   // a marker, an id of up to 100 characters and its closing quote, from a start inside the block
    const buf = Buffer.alloc(CHUNK + tail);
    for (let pos = 0; pos < size && want.size; pos += CHUNK) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      const view = buf.subarray(0, n);
      let from = 0;
      for (;;) {
        const i = view.indexOf(ID_MARK, from);
        if (i < 0 || i >= CHUNK) break;
        from = i + 1;
        const s0 = i + ID_MARK.length;
        let e = s0; while (e < n && e - s0 <= 100 && view[e] !== 34) e++;
        if (e >= n || view[e] !== 34) continue;   // no closing quote inside the block (a too long id, or the file ends)
        const id = view.latin1Slice(s0, e);
        if (!want.has(id)) continue;
        const line = bridgeLineStart(fd, pos + i, ID_MARK.length + (e - s0) + 1, size);
        if (line === null) continue;
        out.set(id, { before: timestampBefore(fd, line.start), after: timestampAfter(fd, line.end, size) });
        want.delete(id);
        if (!want.size) break;
      }
    }
    return out;
  } catch { return out; } finally { try { closeSync(fd); } catch { /* ignore */ } }
}

/** The start and end offsets of the line that holds a match at `abs`, when that line is a short `bridge-session` line; else null. */
function bridgeLineStart(fd, abs, len, size) {
  const a = Math.max(0, abs - 2048);
  const b = Buffer.alloc(Math.min(size, abs + len + 2048) - a);
  readSync(fd, b, 0, b.length, a);
  const rel = abs - a;
  const ls = b.lastIndexOf(10, rel) + 1;
  if (ls === 0 && a > 0) return null;                       // the line is longer than the window: not a bridge-session line
  let le = b.indexOf(10, rel + len); if (le < 0) { if (a + b.length < size) return null; le = b.length; }
  return b.subarray(ls, le).includes('"type":"bridge-session"') ? { start: a + ls, end: a + le } : null;
}

/** The `timestamp` of the nearest of the (up to 20: metadata lines carry none) lines after offset `le` (the newline that ends the bridge line); null when none has one. */
function timestampAfter(fd, le, size) {
  const from = le + 1;
  if (from >= size) return null;
  const b = Buffer.alloc(Math.min(BLOCK, size - from));
  readSync(fd, b, 0, b.length, from);
  let pos = 0;
  for (let k = 0; k < 20 && pos < b.length; k++) {
    let nl = b.indexOf(10, pos); if (nl < 0) nl = b.length;
    const text = b.subarray(pos, nl).toString('latin1');
    TS.lastIndex = 0;
    const m = TS.exec(text);
    if (m) { const t = Date.parse(m[1]); if (Number.isFinite(t)) return t; }
    pos = nl + 1;
  }
  return null;
}

/** The `timestamp` of the nearest of the (up to 3) lines before offset `ls`; null when none has one. */
function timestampBefore(fd, ls) {
  if (ls === 0) return null;
  const start = Math.max(0, ls - BLOCK);
  const b = Buffer.alloc(ls - 1 - start);          // up to the newline that ends the previous line
  if (b.length <= 0) return null;
  readSync(fd, b, 0, b.length, start);
  let end = b.length;
  for (let k = 0; k < 3 && end > 0; k++) {
    const nl = b.lastIndexOf(10, end - 1);
    const text = b.subarray(nl + 1, end).toString('latin1');
    let last = null; TS.lastIndex = 0;
    for (let m = TS.exec(text); m; m = TS.exec(text)) last = m[1];
    if (last) { const t = Date.parse(last); if (Number.isFinite(t)) return t; }
    if (nl < 0) break;
    end = nl;
  }
  return null;
}

/** P8: date the link ids that leave a transcript: one pass over the file when the check can (classifyMany), else one classify per id (a test double). */
export function classifyAll(fc, ids, transcript) {
  if (typeof fc?.classifyMany === 'function') fc.classifyMany(ids, transcript);
  else for (const id of ids) fc?.classify?.(id, transcript);
}

/* ------------------------------------------------------------------ the decision */

/**
 * `foreign(bridgeSessionId, transcript)`: was this link minted under an account other than `acct`? true | false. A link the ledger
 * does not know is dated from its transcript (and recorded by `flush()`); one that cannot be dated is not foreign.
 * Read only until `flush()` (the callers that write call it; a dry run never does).
 * o: { rcLog }
 */
export function makeForeign(ctx, acct, o = {}) {
  const cur = lower(acct);
  const { list, dirty } = switchHistory(ctx, { ...o, acct: cur });
  const links = readLedger(ctx).links;
  const cache = new Map();
  const fresh = {};
  let undated = 0;   // links this check could not date (kept: an undatable link is never called foreign)
  const lastSwitch = list.length && list[list.length - 1].acct === cur ? list[list.length - 1].at : null;
  // when the CURRENT sign-in began: the last history entry, but only when an earlier entry names another account (a history of one entry says
  // when the log began, not that a switch happened, so nothing is stale by it). o.signInStart (ms) replaces it (accounts rc-sweep --before).
  const signInStart = Number.isFinite(o.signInStart) ? o.signInStart : (list.length >= 2 && list[list.length - 1].acct === cur ? list[list.length - 1].at : null);
  const dates = new Map();
  let undatedStale = 0;   // links whose date could not be told and that were judged by the transcript's modified time instead
  const preBounds = new Map();   // P8: bounds found by classifyMany's one pass, used once by the classify that follows
  const boundsOf = (transcript, id) => { const k = `${transcript}\0${id}`; const b = preBounds.get(k); if (b) { preBounds.delete(k); return b; } return firstSeenBounds(transcript, id); };
  /** 'foreign' | 'own' (minted under the signed-in account, or no link) | 'undated' (cannot be told; not foreign). */
  function classify(bridgeId, transcript) {
    if (!bridgeId) return 'own';
    if (cache.has(bridgeId)) return cache.get(bridgeId);
    let r = 'own';
    const led = links[bridgeId];
    if (led?.acct) r = lower(led.acct) !== cur ? 'foreign' : 'own';
    else if (list.length) {
      const { before: seen, after } = transcript ? boundsOf(transcript, bridgeId) : { before: null, after: null };
      if (seen !== null) {
        const a = acctAt(list, seen, cur);
        // the link may have been minted after the last event before it: when the next event is under another account, it cannot be dated
        const straddles = after !== null && acctAt(list, after, cur) !== a;
        if (a && !straddles) { fresh[bridgeId] = { acct: a, firstSeen: seen }; r = a !== cur ? 'foreign' : 'own'; }
        else { undated++; r = 'undated'; }
      } else if (transcript && lastSwitch !== null) {
        let m = null; try { m = statSync(transcript).mtimeMs; } catch { /* gone */ }
        if (m !== null && m < lastSwitch) { const a = acctAt(list, m, cur); r = a && a !== cur ? 'foreign' : (a ? 'own' : 'undated'); }   // untouched since the switch: dated by its last write
        else { undated++; r = 'undated'; }
      } else { undated++; r = 'undated'; }
    } else r = 'undated';   // no history at all: nothing to date it by
    cache.set(bridgeId, r);
    return r;
  }
  /** P8: classify every id of `ids` (the link ids that leave a transcript), the ones the ledger does not know dated in one pass over the file. Same results as one classify per id. */
  function classifyMany(ids, transcript) {
    const need = [...new Set(ids)].filter((id) => id && !cache.has(id) && !links[id]?.acct);
    if (transcript && list.length && need.length > 1) {
      const m = (o.boundsMany ?? firstSeenBoundsMany)(transcript, need);   // o.boundsMany: a test seam (counts the passes)
      for (const [id, b] of m) preBounds.set(`${transcript}\0${id}`, b);
    }
    try { return ids.map((id) => classify(id, transcript)); } finally { for (const id of need) preBounds.delete(`${transcript}\0${id}`); }
  }
  const foreign = (bridgeId, transcript) => classify(bridgeId, transcript) === 'foreign';
  /**
   * The bounds of the mint time of a link: `lower` (the nearest timestamp before its first line, or the ledger's first sighting, whichever is
   * later: the link existed no earlier than that) and `upper` (the nearest timestamp after its first line; null when there is none).
   */
  function linkBounds(bridgeId, transcript) {
    if (dates.has(bridgeId)) return dates.get(bridgeId);
    const b = transcript ? firstSeenBounds(transcript, bridgeId) : { before: null, after: null };
    const led = Date.parse(links[bridgeId]?.firstSeen ?? '');
    const lows = [b.before, Number.isFinite(led) ? led : null].filter((x) => x !== null);
    const out = { lower: lows.length ? Math.max(...lows) : null, upper: b.after };
    dates.set(bridgeId, out);
    return out;
  }
  /**
   * Was this link certainly minted before `cutoff` (default: the start of the current sign-in), whatever account minted it? The nearest
   * timestamp BEFORE the link line is only a lower bound of the mint time (a resumed session writes its link before its next timestamped
   * line), so a link is stale only when its UPPER bound is below the cutoff: the nearest timestamp after it or, when none follows, the
   * transcript's modified time (nothing was written since). A link first seen at or after the cutoff, or whose bounds straddle it, is left
   * alone. No cutoff known: false.
   */
  function staleLink(bridgeId, transcript, cutoff = signInStart) {
    if (!bridgeId || !Number.isFinite(cutoff)) return false;
    const { lower, upper } = linkBounds(bridgeId, transcript);
    if (lower !== null && lower >= cutoff) return false;
    if (upper !== null) return upper < cutoff;
    let m = null; try { m = statSync(transcript).mtimeMs; } catch { /* gone */ }
    if (m !== null && m < cutoff) { undatedStale++; return true; }
    return false;
  }
  function flush() {
    try {
      if (dirty) writeHistory(ctx, list);
      observeLinks(ctx, fresh);
    } catch { /* a cache: the next pass rebuilds it */ }
  }
  return { foreign, classify, classifyMany, staleLink, linkBounds, signInStart, flush, history: list, get undated() { return undated; }, get undatedStale() { return undatedStale; } };
}

/* ------------------------------------------------------------------ 0.9.10: a suppressed mint is cleared at most once */

/**
 * The sessions whose `noHistoryBackfill` (suppressed-mint) link was cleared once: `led.suppressedCleared[<cliSessionId>] = {link, at (ISO)}`. Kept in
 * the link ledger (rc-links.json) next to `links`, so it survives with it. A session is keyed, not only its link: the next mint is a different
 * link, and a second suppressed mint of the same session is reported, never cleared again (one orphaned remote session per loop otherwise).
 */
export function suppressedClearedEntry(ctx, cliSessionId) {
  const e = readLedger(ctx).suppressedCleared?.[lower(cliSessionId)];
  return e && typeof e === 'object' ? e : null;
}

/** Record that the suppressed-mint link of a session was cleared. Atomic (tmp + rename); keeps the rest of the ledger. */
export function markSuppressedCleared(ctx, cliSessionId, link, atMs) {
  const led = readLedger(ctx);
  led.suppressedCleared = { ...(led.suppressedCleared && typeof led.suppressedCleared === 'object' ? led.suppressedCleared : {}), [lower(cliSessionId)]: { link, at: new Date(atMs).toISOString() } };
  writeJsonAtomic(ledgerFile(ctx), led);
}

/* ------------------------------------------------------------------ 0.13.0: a hidden-history clear happens once per chat per sign-in */

/**
 * `led.linksForgotten[<cliSessionId>] = {at (ISO), signInAt (ms or null), why}`: a clear for `hiddenNext` is allowed once per chat per sign-in (equal signInAt = no).
 * Reason: a CLI may stamp a healthy new link with an old cached owner; without this guard such a chat would be cleared every pass. The switch-time pass ignores it.
 */
export function linksForgottenAllows(ctx, cliSessionId, signInAt) {
  const e = readLedger(ctx).linksForgotten?.[lower(cliSessionId)];
  if (!e || typeof e !== 'object') return true;
  return (Number.isFinite(e.signInAt) ? e.signInAt : null) !== (Number.isFinite(signInAt) ? signInAt : null);
}

export function markLinksForgotten(ctx, cliSessionId, { atMs, signInAt, why }) {
  const led = readLedger(ctx);
  led.linksForgotten = { ...(led.linksForgotten && typeof led.linksForgotten === 'object' ? led.linksForgotten : {}), [lower(cliSessionId)]: { at: new Date(atMs).toISOString(), signInAt: Number.isFinite(signInAt) ? signInAt : null, why } };
  writeJsonAtomic(ledgerFile(ctx), led);
}

/* ------------------------------------------------------------------ 0.13.0: files known to hold no link row */

/**
 * After a rewrite almost every chat has no id row, and finding that out reads the whole file (up to 190 MB; the hook has 30 s). So a file that was read to
 * the start with no id row is remembered by size and mtime: in memory (first look) and in `accounts/rc-nolink.json` (a hook is a fresh process every time).
 * A cache: a missing or wrong entry only costs one more scan. Pruned when a file is gone or changed, and capped.
 */
const noLinkMem = new Map();   // file -> {size, mtimeMs}
const noLinkFile = (ctx) => accPath(ctx, 'rc-nolink.json');
const NO_LINK_MAX = 4000;
const cliOf = (file) => String(file).replace(/^.*[\\/]/, '').replace(/\.jsonl$/i, '').toLowerCase();

export function noLinkKnown(ctx, file, st) {
  const m = noLinkMem.get(file);
  if (m) return m.size === st.size && m.mtimeMs === st.mtimeMs;
  if (!ctx?.acc) return false;
  const e = readJson(noLinkFile(ctx), null)?.files?.[cliOf(file)];
  if (e && e.size === st.size && e.mtimeMs === st.mtimeMs) { noLinkMem.set(file, { size: st.size, mtimeMs: st.mtimeMs }); return true; }
  return false;
}

export function noLinkRemember(ctx, file, st) {
  noLinkMem.set(file, { size: st.size, mtimeMs: st.mtimeMs });
  if (!ctx?.acc) return;
  try {
    const cur = readJson(noLinkFile(ctx), null);
    let files = cur && typeof cur.files === 'object' && cur.files ? cur.files : {};
    const k = cliOf(file);
    if (files[k]?.size === st.size && files[k]?.mtimeMs === st.mtimeMs) return;
    files = { ...files, [k]: { size: st.size, mtimeMs: st.mtimeMs } };
    const keys = Object.keys(files);
    if (keys.length > NO_LINK_MAX) for (const x of keys.slice(0, keys.length - NO_LINK_MAX)) delete files[x];
    writeJsonAtomic(noLinkFile(ctx), { v: 1, files });
  } catch { /* a cache */ }
}

/** Test seam: forget the in-memory half (a fresh process). */
export const noLinkResetMemory = () => { noLinkMem.clear(); overMem.clear(); };

/* ------------------------------------------------------------------ 0.13.0: chats seen over the row limit */

/**
 * A chat over the row limit (LINK_ROW_LIMIT) cannot have its next link un-hidden: the CLI hides the history whatever the link rows say, and a rewrite of the
 * link rows does not help. Without a memory such a chat is a candidate on every pass, is read whole under the accounts lock, and takes one of the pass's
 * `liveMax` slots. The verdict is kept by cli id with the file SIZE it was seen at (`accounts/rc-overlimit.json`, next to rc-nolink.json): a file at least
 * as large is skipped without a read; a smaller one (a trim cut it) is looked at again. A cache: a missing or stale entry costs one more look.
 */
const overMem = new Map();   // file -> size
const overFile = (ctx) => accPath(ctx, 'rc-overlimit.json');

export function overLimitKnown(ctx, file, size) {
  const m = overMem.get(file);
  if (m !== undefined) return size >= m;
  if (!ctx?.acc) return false;
  const e = readJson(overFile(ctx), null)?.files?.[cliOf(file)];
  if (e && Number.isFinite(e.size)) { overMem.set(file, e.size); return size >= e.size; }
  return false;
}

export function overLimitRemember(ctx, file, size) {
  overMem.set(file, size);
  if (!ctx?.acc) return;
  try {
    const cur = readJson(overFile(ctx), null);
    let files = cur && typeof cur.files === 'object' && cur.files ? cur.files : {};
    const k = cliOf(file);
    if (files[k]?.size === size) return;
    files = { ...files, [k]: { size } };
    const keys = Object.keys(files);
    if (keys.length > NO_LINK_MAX) for (const x of keys.slice(0, keys.length - NO_LINK_MAX)) delete files[x];
    writeJsonAtomic(overFile(ctx), { v: 1, files });
  } catch { /* a cache */ }
}

/** A look found the chat under the limit again: the entry goes. */
export function overLimitForget(ctx, file) {
  overMem.delete(file);
  if (!ctx?.acc) return;
  try {
    const cur = readJson(overFile(ctx), null);
    const k = cliOf(file);
    if (!cur?.files?.[k]) return;
    const files = { ...cur.files }; delete files[k];
    writeJsonAtomic(overFile(ctx), { v: 1, files });
  } catch { /* a cache */ }
}

/** Are there more than `limit` rows in the file? Counts line ends in chunks and stops as soon as the answer is yes. Unreadable: null (unknown). */
export function rowsOverLimit(file, limit) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.allocUnsafe(1 << 20);
    let rows = 0, last = 10, n;
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) {
      const view = buf.subarray(0, n);
      for (let at = view.indexOf(10); at !== -1; at = view.indexOf(10, at + 1)) rows++;
      last = view[n - 1];
      if (rows > limit) return true;
    }
    return rows + (last !== 10 ? 1 : 0) > limit;
  } catch { return null; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ } }
}
