/**
 * 0.13.0 the owed list (accounts/rc-owed.json): which chats were on Remote Control before an app restart or an account switch and are
 * still to be brought back. Pure functions over a state object plus read/write of the file.
 *
 * LOCKING: this module NEVER takes the accounts lock (withAccountsLock is not re-entrant). The caller holds it for every
 * read-modify-write: readOwed, the functions below, then writeOwed.
 *
 * Everything from outside comes in as arguments (no machine state is read here):
 *   recs      [{ id (local session id), cli (CLI session id), rec (the record), activity (ms), here (true: this account's folder) }]
 *             across all account folders; a chat that only exists with here:false is kept but never sent
 *   live      Set of live CLI session ids, or null = process list unknown (then: no snapshot, no drop, no batch)
 *   lastLink  (cliId) => the last link row's id or ''/null
 *   freeMem   bytes free, now ms, start (app start ms), acct (account id; only its first 8 characters are stored or logged)
 * State and logs hold 8-character account prefixes only, never link ids. Each function returns a new state; inputs are not changed.
 */
import { readJson, writeJsonAtomic } from './state.mjs';

export const GB = 1024 ** 3;
export const MB = 1024 ** 2;
export const FREE_FLOOR = 6 * GB;       // below this free memory nothing is sent
export const PER_CHAT = 250 * MB;       // about what one chat process costs
export const GAP_MS = 10 * 60 * 1000;   // between two sends of the same chat, and between two batches
export const MAX_TRIES = 3;
export const UNION_MS = 15 * 60 * 1000; // a stop may already have been under way at the previous snapshot
export const TRIM_HOLD_MS = 60 * 60 * 1000;   // a chat queued for trimming waits at most this long for its reconnect
export const BIG_PATIENCE_MS = 30 * 60 * 1000;   // a chat the hook cannot prepare: after this long the give-back counts even if no waiter pass has looked at it
const DAY = 86400000;

const isNum = (x) => Number.isFinite(x);
const pfx = (acct) => String(acct ?? '').slice(0, 8);
const emptySeen = () => ({ at: null, ids: [], prevAt: null, prevIds: [] });

function validShape(s) {
  if (!s || typeof s !== 'object' || s.v !== 1) return false;
  const r = s.run, n = s.seen;
  if (!r || typeof r !== 'object' || !isNum(r.start) || typeof r.acct !== 'string' || !isNum(r.since)) return false;
  if (!n || typeof n !== 'object' || !Array.isArray(n.ids) || !Array.isArray(n.prevIds)) return false;
  if (!(n.at === null || isNum(n.at)) || !(n.prevAt === null || isNum(n.prevAt))) return false;
  if (!s.owed || typeof s.owed !== 'object' || Array.isArray(s.owed)) return false;
  for (const e of Object.values(s.owed)) {
    if (!e || typeof e !== 'object' || !isNum(e.since) || !isNum(e.tries) || typeof e.gaveUp !== 'boolean') return false;
    if (!(e.lastSent === null || isNum(e.lastSent))) return false;
  }
  if (!isNum(s.runs) || !isNum(s.nextAt)) return false;
  if (!(s.lastSkip === null || (s.lastSkip && typeof s.lastSkip === 'object' && isNum(s.lastSkip.at)))) return false;
  return true;
}

/** The state, or null when missing, unreadable or of the wrong shape. */
export function readOwed(file) {
  let s;
  try { s = readJson(file, null); } catch { return null; }
  return validShape(s) ? s : null;
}

/** Atomic write (caller holds the accounts lock). Throws on failure, so the caller can undo its claim. */
export function writeOwed(file, state) {
  writeJsonAtomic(file, state, { indent: 2 });
}

export function newState({ start, acct, now }) {
  return { v: 1, run: { start, acct: pfx(acct), since: now }, seen: emptySeen(), owed: {}, runs: 0, nextAt: 0, lastSkip: null };
}

/* ---- the view of the records ---- */

function byId(recs) {
  const m = new Map();
  for (const r of recs ?? []) {
    if (!r || !r.id) continue;
    const cur = m.get(r.id);
    if (!cur || (r.here && !cur.here)) m.set(r.id, r);
  }
  return m;
}

const cliOf = (r) => r?.cli || r?.rec?.cliSessionId || null;
// 0.13.0 A7: the one `eligible(rec)` rule of rcrestore.mjs comes in as o.eligible (an import here would be a cycle), so there is no second copy that could differ.
const isEligible = (o, r) => {
  if (typeof o?.eligible !== 'function') throw new TypeError('rcowed: o.eligible (the rule of rcrestore.eligible) is required');
  return !!r?.rec && !!cliOf(r) && o.eligible(r.rec) === true;
};
const hasLink = (o, r) => { const c = cliOf(r); return !!c && o.live.has(c) && !!(o.lastLink?.(c)); };

/* ---- 3.3 roll ---- */

/**
 * Roll the run over on a new app start or a new account. Idempotent.
 * o = { start, acct, now, recs, live, claimExists, days = 3 }
 * Returns { state, changed, rolled, silentClaim }. state null = nothing to write (not signed in, or the first fill needs a process list we do not have).
 * silentClaim: the file was missing while rc-wake-<start> already existed (an upgrade inside a running app): the caller takes the -s claim silently.
 */
export function rollOwed(state, o) {
  const { start, now } = o;
  const acct = pfx(o.acct);
  if (!acct || !isNum(start)) return { state: state ?? null, changed: false, rolled: false, silentClaim: false };
  if (!state) {
    const s = newState({ start, acct, now });
    if (o.claimExists) return { state: s, changed: true, rolled: false, silentClaim: true };
    if (!o.live) return { state: null, changed: false, rolled: false, silentClaim: false };
    const days = o.days ?? 3;
    for (const r of byId(o.recs).values()) {
      if (!r.here || !isEligible(o, r) || o.live.has(cliOf(r))) continue;
      if (!(r.activity >= now - days * DAY)) continue;
      s.owed[r.id] = { since: now, lastSent: null, tries: 0, why: 'first', gaveUp: false };
    }
    return { state: s, changed: true, rolled: false, silentClaim: false };
  }
  if (state.run.start === start && state.run.acct === acct) return { state, changed: false, rolled: false, silentClaim: false };
  const s = structuredClone(state);
  const ids = new Set(s.seen.ids);
  if (s.seen.at !== null && s.seen.prevAt !== null && s.seen.prevAt >= s.seen.at - UNION_MS) for (const i of s.seen.prevIds) ids.add(i);
  if (s.seen.at === null) {
    for (const r of byId(o.recs).values()) if (r.here && isEligible(o, r) && r.activity >= s.run.since) ids.add(r.id);
  }
  const why = s.run.start !== start ? 'restart' : 'switch';
  for (const id of ids) if (!s.owed[id]) s.owed[id] = { since: now, lastSent: null, tries: 0, why, gaveUp: false };
  for (const e of Object.values(s.owed)) { e.gaveUp = false; e.tries = 0; delete e.big; }
  s.run = { start, acct, since: now };
  s.seen = emptySeen();
  return { state: s, changed: true, rolled: true, silentClaim: false };
}

/* ---- 3.4 drop ---- */

/**
 * Remove what is back, archived, scheduled, in the cloud, turned off by hand or gone. Unknown process list (live null): nothing is dropped.
 * o = { recs, live, lastLink }. Returns { state, dropped: [{id, why}] }.
 */
export function dropOwed(state, o) {
  if (!state || !o.live) return { state, dropped: [] };
  const recs = byId(o.recs);
  const s = structuredClone(state);
  const dropped = [];
  for (const id of Object.keys(s.owed)) {
    const r = recs.get(id);
    let why = null;
    if (!r) why = 'gone';
    else if (!r.here) why = null;                                  // only under another account: keep, do not send
    else if (r.rec?.isArchived === true) why = 'archived';
    else if (r.rec?.scheduledTaskId) why = 'scheduled';
    else if (r.rec?.movedToCloud || (r.rec?.backend?.kind && r.rec.backend.kind !== 'local')) why = 'cloud';
    else if (r.rec?.remoteControlUserEnabled === false) why = 'off';
    else if (hasLink(o, r)) why = 'back';
    if (why) { delete s.owed[id]; dropped.push({ id, why }); }
  }
  return { state: s, dropped };
}

/* ---- 3.2 snapshot ---- */

/**
 * Record who is connected now. Rolls first (so a stop can never erase the last good snapshot), drops what is back, then writes seen.
 * o = rollOwed's arguments + lastLink. Unknown process list: the roll still happens, no snapshot, no drop.
 * Returns { state, changed, rolled, silentClaim, dropped }; state null = nothing to write.
 */
export function recordSnapshot(state, o) {
  const r = rollOwed(state, o);
  let s = r.state;
  if (!s || !o.live) return { ...r, dropped: [] };
  const d = dropOwed(s, o);
  s = d.state;
  const ids = [];
  for (const x of byId(o.recs).values()) if (x.here && isEligible(o, x) && hasLink(o, x)) ids.push(x.id);
  ids.sort();
  s.seen = { at: o.now, ids, prevAt: s.seen.at, prevIds: s.seen.ids };
  return { state: s, changed: true, rolled: r.rolled, silentClaim: r.silentClaim, dropped: d.dropped };
}

/**
 * Does `next` (a state recordSnapshot made) differ from `prev` in anything but the clock? The timestamps of `seen` do not count when the two
 * lists already agree (prevIds == ids: the union of the last two snapshots is then the same set whatever their times), but a first snapshot
 * (seen.at null before) does, because the roll reads "no snapshot yet" differently from "an empty one". The waiter writes only when this is true.
 */
export function snapshotChanged(prev, next) {
  if (!prev || !next) return !!next;
  const key = (s) => JSON.stringify({ ...s, seen: { has: s.seen.at !== null, ids: s.seen.ids, prevIds: s.seen.prevIds } });
  return key(prev) !== key(next);
}

/* ---- 3.5 batch ---- */

/** n = min(wakeMax, max(1, floor((free - 6 GB) / 250 MB))). Below 6 GB free: 0. */
export function batchSize(freeBytes, wakeMax) {
  if (!isNum(freeBytes) || freeBytes < FREE_FLOOR) return 0;
  return Math.min(wakeMax, Math.max(1, Math.floor((freeBytes - FREE_FLOOR) / PER_CHAT)));
}

/** Is the gap in `nextAt` still running? nextAt is never set further than one gap ahead, so a longer wait means the clock went back since: not trusted. */
export const gapRunning = (state, now) => !!state && now < state.nextAt && state.nextAt - now <= GAP_MS;

/** Are there entries a batch could still take (the cheap fast-path test)? */
export function hasDue(state, now) {
  if (!state || gapRunning(state, now)) return false;
  return Object.values(state.owed).some((e) => !e.gaveUp);
}

/**
 * Pick the next batch. o = { now, recs, live, lastLink, freeMem, wakeMax, promptId, hold, log }.
 * hold(cli) true = queued for trimming (0.14.1): not sent until it no longer is, or TRIM_HOLD_MS after it was first held (holdSince, kept across app runs).
 * Returns { state, ids, skipped: null|'memory'|'unknown', gaveUp: [id], dropped: [...] }.
 * Unknown process list: no batch, nothing changed. Nothing due: no instruction, runs/nextAt untouched.
 */
export function pickBatch(state, o) {
  if (!state) return { state, ids: [], skipped: null, gaveUp: [], dropped: [] };
  if (!o.live) return { state, ids: [], skipped: 'unknown', gaveUp: [], dropped: [] };
  const d = dropOwed(state, o);
  const s = d.state;
  const { now } = o;
  const recs = byId(o.recs);
  const gaveUp = [];
  for (const [id, e] of Object.entries(s.owed)) {
    if (!e.gaveUp && e.tries >= MAX_TRIES && e.lastSent !== null && now - e.lastSent > GAP_MS) { e.gaveUp = true; gaveUp.push(id); }
  }
  for (const id of gaveUp) o.log?.(`rc-owed: gave up on a chat after ${MAX_TRIES} tries, account ${pfx(s.run.acct)}`);
  const n = batchSize(o.freeMem, o.wakeMax ?? 4);
  if (n === 0) {
    s.lastSkip = { at: now, why: 'memory', freeMb: Math.floor((o.freeMem ?? 0) / MB) };
    s.nextAt = now + GAP_MS;
    o.log?.(`rc-owed: batch skipped, low memory (${s.lastSkip.freeMb} MB free), account ${pfx(s.run.acct)}`);
    return { state: s, ids: [], skipped: 'memory', gaveUp, dropped: d.dropped };
  }
  const due = [];
  for (const [id, e] of Object.entries(s.owed)) {
    const r = recs.get(id);
    if (e.gaveUp || !r || !r.here) continue;
    if (id === o.promptId) continue;
    const c = cliOf(r);
    if (c && o.live.has(c)) continue;
    if (e.lastSent !== null && now - e.lastSent <= GAP_MS) continue;
    if (c && o.hold?.(c)) { e.holdSince ??= now; if (now - e.holdSince < TRIM_HOLD_MS) continue; }
    else delete e.holdSince;   // released: a chat that becomes due again is held again
    due.push({ id, r });
  }
  due.sort((a, b) => {
    // final round (T1): a chat the hook could not prepare (over its size cap) comes after every chat it can do, so it never takes a place from one
    const ba = s.owed[a.id].big ? 1 : 0, bb = s.owed[b.id].big ? 1 : 0;
    if (ba !== bb) return ba - bb;
    const fa = a.r.rec?.remoteControlUserEnabled === true ? 0 : 1, fb = b.r.rec?.remoteControlUserEnabled === true ? 0 : 1;
    return fa - fb || (b.r.activity ?? 0) - (a.r.activity ?? 0) || (a.id < b.id ? -1 : 1);
  });
  const ids = due.slice(0, n).map((x) => x.id);
  for (const id of ids) { s.owed[id].tries += 1; s.owed[id].lastSent = now; }
  if (ids.length) { s.runs += 1; s.nextAt = now + GAP_MS; }
  return { state: s, ids, skipped: null, gaveUp, dropped: d.dropped };
}

/**
 * Ids that were not sent after all (deferred, unknown): the try does not count. nextAt = now + 10 min so the next prompt does not retry at once.
 * o.size: the ids among them that the hook could not prepare because of its size caps. Those are remembered (`big`, so pickBatch puts them after the chats the
 * hook can do) and the first give-back does not count; once the waiter has had its chance (`big.waiterAt`, noteWaiterChance) or BIG_PATIENCE_MS have passed,
 * a give-back for size keeps the try, so the chat ends like any other that fails (three tries, then given up) instead of staying on the list for good.
 */
export function giveBack(state, ids, { now, size = [] }) {
  if (!state) return state;
  const s = structuredClone(state);
  const bigIds = new Set(size);
  for (const id of ids) {
    const e = s.owed[id];
    if (!e) continue;
    if (bigIds.has(id)) {
      if (!e.big) e.big = { at: now, waiterAt: null };
      if (e.big.waiterAt != null || now - e.big.at >= BIG_PATIENCE_MS) continue;   // counted: the try and the send time stay
    }
    e.tries = Math.max(0, e.tries - 1);
    e.lastSent = null;
  }
  s.nextAt = now + GAP_MS;
  return s;
}

/** Ids that went out in the instruction: a `big` mark on them goes (a new state; the same one when there was none). */
export function clearBig(state, ids) {
  if (!state || !ids.some((id) => state.owed[id]?.big)) return state;
  const s = structuredClone(state);
  for (const id of ids) if (s.owed[id]) delete s.owed[id].big;
  return s;
}

/** The waiter's ordinary pass has looked at these chats (and could not or need not do them). Returns the new state, or null when no `big` chat was newly noted. */
export function noteWaiterChance(state, ids, { now }) {
  if (!state) return null;
  let s = null;
  for (const id of ids) {
    const e = state.owed[id];
    if (!e?.big || e.big.waiterAt != null) continue;
    s ??= structuredClone(state);
    s.owed[id].big.waiterAt = now;
  }
  return s;
}

/** Add one chat as owed (why 'repair' by default). An entry that exists gets a new chance. o = { now, start, acct, why }. */
export function addOwed(state, id, o) {
  const s = state ? structuredClone(state) : newState({ start: o.start, acct: o.acct, now: o.now });
  const e = s.owed[id];
  if (e) { e.gaveUp = false; e.tries = 0; delete e.big; delete e.holdSince; }
  else s.owed[id] = { since: o.now, lastSent: null, tries: 0, why: o.why ?? 'repair', gaveUp: false };
  return s;
}

/** Counts for the status line. */
export function owedCounts(state) {
  if (!state) return { waiting: 0, gaveUp: 0, lastSkip: null };
  const all = Object.values(state.owed);
  const gaveUp = all.filter((e) => e.gaveUp).length;
  return { waiting: all.length - gaveUp, gaveUp, lastSkip: state.lastSkip ?? null };
}
