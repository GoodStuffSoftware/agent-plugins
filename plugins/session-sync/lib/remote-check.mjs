/**
 * remote-check.mjs — one look at the remote per window, shared by every chat start (0.10.1).
 *
 * WHY: the SessionStart hook used to read the remote's marker file (a Google Drive read) in every
 * chat it started, and waited for it: 35 s on a cold start, one start measured at 52 s, 2372 reads
 * in the log for 4 real hits, 60 within 17 minutes after one app restart. Now:
 *   - the hook never waits for the remote. It decides in a few file reads, starts a background
 *     process if it should, and returns;
 *   - at most one background check runs per window (default 5 minutes, `remoteCheckMinutes`),
 *     however many chats start together.
 *
 * TWO FILES in the state folder:
 *   remote-check-done.txt   ISO time of the last check that GOT AN ANSWER (nothing newer, or newer and
 *                           handled). A failed, hung, crashed or lock-blocked check never writes it, so the
 *                           next start checks again. A stamp in the future (clock change) counts for nothing;
 *                           one a few seconds ahead (clock skew between two starts) counts as just made.
 *   remote-check.claim      JSON { id, pid, at, phase }: who is checking right now. Created with the exclusive
 *                           flag, so of any number of starts exactly one gets it. It blocks the others only
 *                           while its owner can be alive:
 *                             - no pid recorded yet (the start is still spawning it): CLAIM_GRACE_MS
 *                             - pid recorded and gone: not at all (a crashed check is retaken at once)
 *                             - pid alive in phase 'check': CHECK_MAX_MS (a hung read does not block for long)
 *                             - pid alive in phase 'pull': PULL_MAX_MS (a real pull can take minutes)
 *                             - a claim dated more than CLAIM_SKEW_MS in the future (clock change): not at all
 *                           A claim dated a little in the future (two processes whose clocks were read a
 *                           millisecond apart) is a LIVE claim of age 0, never a stale one.
 *                           KNOWN LIMIT: the pid is the only proof of life. If a dead owner's pid number now
 *                           belongs to another program, the claim looks alive until its bound runs out
 *                           (3 min in the check phase, 30 min in the pull phase). A heartbeat would tell, but
 *                           it adds a failure mode of its own (a busy event loop looks dead), so it is not done.
 *
 * OWNERSHIP, by construction rather than by timing. Every claim carries a random `id`. The claim file is
 * only ever changed in three ways, and each one checks the id first:
 *   - created, with the exclusive flag, by a start that finds no file (one creator wins, on every platform);
 *   - replaced, by the one start that holds the "op token" of the STALE claim's id;
 *   - rewritten (recordOwner) or removed (releaseClaim) by its owner, holding the op token of its own id.
 * The op token is a second exclusive file named after the claim id, so those three actors cannot overlap on one
 * claim. While a claim file exists nobody can create one, so a takeover removes exactly the claim it judged stale.
 * A process that was slow cannot overwrite or remove a later owner's claim: its id no longer matches.
 * ABANDONED TOKENS. A token older than TOKEN_MAX_MS (30 s), or dated more than CLAIM_SKEW_MS ahead of the clock
 * (a crash, then the clock was set back), counts as abandoned and is skipped: the next of TOKEN_LEVELS (3) levels
 * is used. Tokens are not removed on sight (two processes removing one could both end up holding it). They are
 * swept when a claim is made or skipped past: any token older than CLAIM_STUCK_MS or dated beyond the skew goes.
 *
 * NO CLAIM STATE STOPS CHECKS FOR GOOD. If a stale claim cannot be replaced, because all token levels are
 * abandoned or the file cannot be deleted, a start waits only until the claim is older than CLAIM_STUCK_MS
 * (PULL_MAX_MS + 1 min = 31 min, the longest claim bound plus a margin). After that, or at once when the claim is
 * dated beyond the skew, the start runs its check without a claim (degraded, as for a folder that cannot hold one).
 * Every start in that state checks until one answers and the window starts, which costs extra reads, not a lost check.
 * A token held by a live process, or a claim another start just replaced, is not this case: that start gets 'lost'.
 *
 * KNOWN LIMIT, two owners: a process that stalls for more than TOKEN_MAX_MS (30 s) between its re-read and its
 * delete, while it holds a token, can overlap with the next token holder. Both then own a check. The cost is one
 * extra read (the pull is still guarded by sync.lock). It needs a crash or a 30 s stall inside two file calls.
 * A reused pid (see above) is the other known limit.
 *
 * Nothing here talks to the network. Every function takes its paths, so tests run on temp folders.
 */

import { writeFileSync, readFileSync, unlinkSync, existsSync, mkdirSync, statSync, readdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, basename, join } from 'node:path';
import { pidAlive } from './lock.mjs';

export const CLAIM_GRACE_MS = 60 * 1000;
export const CHECK_MAX_MS = 3 * 60 * 1000;
export const PULL_MAX_MS = 30 * 60 * 1000;
export const READ_MAX_MS = 2 * 60 * 1000;      // the marker read itself is cut off here, inside CHECK_MAX_MS
export const CLAIM_SKEW_MS = 10 * 1000;        // a stamp this far ahead of our clock is skew; further ahead is a clock change
export const CLAIM_STUCK_MS = PULL_MAX_MS + 60 * 1000;   // a claim older than this that cannot be replaced is skipped (see header)
const TOKEN_MAX_MS = 30 * 1000;               // an op token older than this was left by a crash
const TOKEN_LEVELS = 3;
const TOKEN_WAIT_MS = 300;                     // release and record wait this long for a busy token
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);   // Windows answers these, not EEXIST, while a delete is pending

function sleepMs(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no wait */ } }

/** An ISO stamp file as epoch ms, or null when absent or unparseable. */
function readStampMs(file) {
  try {
    const t = new Date(readFileSync(file, 'utf8').trim()).getTime();
    return Number.isNaN(t) ? null : t;
  } catch { return null; }
}

/** Was the last answered check less than `windowMs` ago? A stamp far in the future counts for nothing. */
export function windowFresh(doneFile, windowMs, now = Date.now()) {
  const done = readStampMs(doneFile);
  if (done === null || done - now > CLAIM_SKEW_MS) return { fresh: false, doneAt: done };
  const ago = Math.max(0, now - done);
  return { fresh: ago < windowMs, doneAt: done, agoMs: ago };
}

/**
 * The claim as { id, pid, at, phase }; an unreadable or half-written file counts as "just made, no owner yet"
 * (its time is the file's own, and its id is made from that time).
 */
export function readClaim(claimFile) {
  let st = null;
  try { st = statSync(claimFile); } catch { return null; }
  try {
    const j = JSON.parse(readFileSync(claimFile, 'utf8'));
    if (j && typeof j === 'object' && Number.isFinite(j.at)) {
      return {
        id: typeof j.id === 'string' && /^[0-9a-f]{1,32}$/.test(j.id) ? j.id : `a${j.at}`,
        pid: Number.isInteger(j.pid) ? j.pid : 0,
        at: j.at,
        phase: j.phase === 'pull' ? 'pull' : 'check',
      };
    }
  } catch { /* fall through to the file's own time */ }
  const at = Math.round(st.mtimeMs);
  return { id: `m${at}`, pid: 0, at, phase: 'check' };
}

/** Can the owner of this claim still be doing the check? See the header for each case. */
export function claimLive(info, now = Date.now()) {
  if (!info) return false;
  let age = now - info.at;
  if (age < 0) {
    if (-age > CLAIM_SKEW_MS) return false;   // far ahead: a clock change, not skew
    age = 0;                                  // a little ahead: the claim was made just now by a clock that reads later
  }
  if (!info.pid) return age < CLAIM_GRACE_MS;
  if (!pidAlive(info.pid)) return false;
  return age < (info.phase === 'pull' ? PULL_MAX_MS : CHECK_MAX_MS);
}

function tryCreate(file, body) {
  try { writeFileSync(file, body, { flag: 'wx' }); return { ok: true }; }
  catch (e) { return { ok: false, code: e?.code }; }
}

const sameClaim = (a, b) => a.id === b.id && a.pid === b.pid && a.at === b.at;

/**
 * Run fn() while holding the op token of claim `id`. Returns { held: false } when another process holds it
 * (after waiting up to waitMs), else { held: true, value }. A token left by a crash (older than TOKEN_MAX_MS) is not
 * removed, because two processes removing it could both end up holding one; the next level's token is used instead.
 */
function withToken(claimFile, id, fn, waitMs = 0) {
  const end = Date.now() + waitMs;
  for (;;) {
    let exhausted = true;   // true when every level held an ABANDONED token (none was merely busy)
    for (let g = 0; g < TOKEN_LEVELS; g++) {
      const tok = `${claimFile}.op-${id}-${g}`;
      if (tryCreate(tok, String(process.pid)).ok) {
        try { return { held: true, value: fn() }; }
        finally { try { unlinkSync(tok); } catch { /* best effort */ } }
      }
      let st = null;
      try { st = statSync(tok); } catch { /* a delete is pending, or it is gone */ }
      if (st && tokenAbandoned(st.mtimeMs)) continue;   // abandoned by a crash: next level
      exhausted = false;
      break;
    }
    if (Date.now() >= end) return { held: false, exhausted };
    sleepMs(10);
  }
}

/** An op token older than TOKEN_MAX_MS was left by a crash; so was one dated beyond the skew (the clock was set back). */
function tokenAbandoned(mtimeMs, now = Date.now()) {
  return now - mtimeMs > TOKEN_MAX_MS || mtimeMs - now > CLAIM_SKEW_MS;
}

/**
 * Remove op tokens that are certainly dead: older than CLAIM_STUCK_MS (longer than any claim lives) or dated beyond
 * the skew. Without this, tokens left by crashes would pile up. Best effort; a token this old cannot be in use.
 */
function sweepTokens(claimFile) {
  try {
    const prefix = `${basename(claimFile)}.op-`;
    const now = Date.now();
    for (const n of readdirSync(dirname(claimFile))) {
      if (!n.startsWith(prefix)) continue;
      const p = join(dirname(claimFile), n);
      try {
        const m = statSync(p).mtimeMs;
        if (now - m > CLAIM_STUCK_MS || m - now > CLAIM_SKEW_MS) unlinkSync(p);
      } catch { /* gone, or busy: the next sweep */ }
    }
  } catch { /* best effort */ }
}

/**
 * Try to become the one checker. `now` is for tests; without it every time reading is taken when it is needed.
 * Returns { claimed: true, id } (no id and { degraded: true } when this folder cannot hold a claim: then the check
 * runs unclaimed rather than not at all) or { claimed: false, why: 'held' | 'lost' }.
 */
export function tryClaim(claimFile, now) {
  const clock = () => now ?? Date.now();
  try { mkdirSync(dirname(claimFile), { recursive: true }); } catch { /* the create below reports it */ }
  const id = randomBytes(8).toString('hex');
  const mine = () => JSON.stringify({ id, pid: 0, at: clock(), phase: 'check' });
  let first = tryCreate(claimFile, mine());
  // Windows answers EPERM/EACCES/EBUSY, not EEXIST, while the delete of the previous claim is pending, and the file
  // then does not exist either. That is a claim being replaced, not a folder that cannot hold one: give it a moment.
  for (let i = 0; !first.ok && BUSY.has(first.code) && !existsSync(claimFile) && i < 30; i++) { sleepMs(10); first = tryCreate(claimFile, mine()); }
  if (first.ok) { sweepTokens(claimFile); return { claimed: true, id }; }
  if (first.code !== 'EEXIST' && !(BUSY.has(first.code) && existsSync(claimFile))) {
    return { claimed: true, degraded: true };   // cannot hold a claim here: check anyway
  }
  const info = readClaim(claimFile);
  if (info === null) {
    // It vanished between the two calls: one more try, then let the next start have it.
    return tryCreate(claimFile, mine()).ok ? { claimed: true, id } : { claimed: false, why: 'lost' };
  }
  if (claimLive(info, clock())) return { claimed: false, why: 'held', info };

  // Stale. Only the start that holds the op token of THIS claim may replace it, and it re-reads the claim first,
  // so it removes exactly the claim it judged stale. Nobody else can create the file while it exists.
  const r = withToken(claimFile, info.id, () => {
    const again = readClaim(claimFile);
    if (!again || !sameClaim(again, info)) return 'moved';   // already replaced, or its owner moved on
    try { unlinkSync(claimFile); } catch { return 'stuck'; }
    return tryCreate(claimFile, mine()).ok ? 'won' : 'moved';
  });
  if (r.held && r.value === 'won') { sweepTokens(claimFile); return { claimed: true, id }; }
  // A claim that is far past any bound and still cannot be replaced (tokens all abandoned, or the file cannot be
  // deleted) must not stop checks for good: run this one unclaimed, like a folder that cannot hold a claim.
  // A token merely held by a live process, or a claim someone else just replaced, is not this case.
  const age = clock() - info.at;
  const farPast = age > CLAIM_STUCK_MS || -age > CLAIM_SKEW_MS;
  if (farPast && ((r.held && r.value === 'stuck') || (!r.held && r.exhausted))) {
    sweepTokens(claimFile);
    return { claimed: true, degraded: true };
  }
  return { claimed: false, why: 'lost' };
}

/**
 * The owner of claim `id` records its pid (and the phase). `at` restarts so the age bound counts from here.
 * Does nothing, and says so (false), when the claim is no longer ours.
 */
export function recordOwner(claimFile, id, pid, phase = 'check', now) {
  if (!id) return false;
  const r = withToken(claimFile, id, () => {
    const cur = readClaim(claimFile);
    if (!cur || cur.id !== id) return false;
    try { writeFileSync(claimFile, JSON.stringify({ id, pid, at: now ?? Date.now(), phase })); return true; } catch { return false; }
  }, TOKEN_WAIT_MS);
  return r.held && r.value === true;
}

/**
 * The background check takes over claim `id` (made for it by the hook) and records its own pid.
 * No id = the hook could not hold a claim at all: run, unclaimed. False = the claim is no longer ours.
 */
export function adoptClaim(claimFile, id, pid = process.pid) {
  if (!id) return true;
  return recordOwner(claimFile, id, pid, 'check');
}

/** Drop claim `id`, and only that one: a later owner's claim stays. */
export function releaseClaim(claimFile, id) {
  if (!id) return false;
  const r = withToken(claimFile, id, () => {
    const cur = readClaim(claimFile);
    if (!cur || cur.id !== id) return false;
    try { unlinkSync(claimFile); return true; } catch { return false; }
  }, TOKEN_WAIT_MS);
  return r.held && r.value === true;
}

/** The check got an answer: start the window. */
export function markDone(doneFile, now = Date.now()) {
  try { mkdirSync(dirname(doneFile), { recursive: true }); writeFileSync(doneFile, new Date(now).toISOString()); } catch { /* the next start checks again */ }
}

/**
 * The hook's whole decision, with no network. { run: true, id } = this start owns a check (its claim is made; the
 * caller starts the background process and calls recordOwner with the id and the pid). { run: false, why, ... } = skip.
 * windowMs <= 0 = no sharing: always run, no claim, no stamp.
 */
export function gate({ claimFile, doneFile, windowMs, now: given }) {
  if (!(windowMs > 0)) return { run: true, shared: false };
  const w = windowFresh(doneFile, windowMs, given ?? Date.now());
  if (w.fresh) return { run: false, why: 'fresh', agoMs: w.agoMs };
  const c = tryClaim(claimFile, given);
  if (c.claimed) {
    // A check may have finished between the stamp read above and the claim: look again before starting another.
    const again = windowFresh(doneFile, windowMs, given ?? Date.now());
    if (again.fresh) { releaseClaim(claimFile, c.id); return { run: false, why: 'fresh', agoMs: again.agoMs }; }
    return { run: true, shared: true, degraded: !!c.degraded, id: c.id };
  }
  return { run: false, why: c.why === 'held' ? 'held' : 'lost' };
}
