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
 *                           next start checks again. A stamp in the future (clock change) counts for nothing.
 *   remote-check.claim      JSON { pid, at, phase }: who is checking right now. Created with the exclusive
 *                           flag, so of any number of starts exactly one gets it. It blocks the others only
 *                           while its owner can be alive:
 *                             - no pid recorded yet (the start is still spawning it): CLAIM_GRACE_MS
 *                             - pid recorded and gone: not at all (a crashed check is retaken at once)
 *                             - pid alive in phase 'check': CHECK_MAX_MS (a hung read does not block for long)
 *                             - pid alive in phase 'pull': PULL_MAX_MS (a real pull can take minutes)
 *                             - a claim dated in the future (clock change): not at all
 *                           Taking over a stale claim goes through a second exclusive file named after the stale
 *                           claim, so two starts that both find it stale do not both take it.
 *
 * Nothing here talks to the network. Every function takes its paths, so tests run on temp folders.
 */

import { writeFileSync, readFileSync, unlinkSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { pidAlive } from './lock.mjs';

export const CLAIM_GRACE_MS = 60 * 1000;
export const CHECK_MAX_MS = 3 * 60 * 1000;
export const PULL_MAX_MS = 30 * 60 * 1000;
const TOKEN_MAX_MS = 30 * 1000;   // a takeover token older than this was left by a crash
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);   // Windows answers these, not EEXIST, while a delete is pending

/** An ISO stamp file as epoch ms, or null when absent or unparseable. */
function readStampMs(file) {
  try {
    const t = new Date(readFileSync(file, 'utf8').trim()).getTime();
    return Number.isNaN(t) ? null : t;
  } catch { return null; }
}

/** Was the last answered check less than `windowMs` ago? A stamp in the future counts for nothing. */
export function windowFresh(doneFile, windowMs, now = Date.now()) {
  const done = readStampMs(doneFile);
  if (done === null || done > now) return { fresh: false, doneAt: done };
  return { fresh: now - done < windowMs, doneAt: done, agoMs: now - done };
}

/** The claim as { pid, at, phase }; an unreadable or half-written file counts as "just made, no owner yet". */
export function readClaim(claimFile) {
  let st = null;
  try { st = statSync(claimFile); } catch { return null; }
  try {
    const j = JSON.parse(readFileSync(claimFile, 'utf8'));
    if (j && typeof j === 'object' && Number.isFinite(j.at)) {
      return { pid: Number.isInteger(j.pid) ? j.pid : 0, at: j.at, phase: j.phase === 'pull' ? 'pull' : 'check' };
    }
  } catch { /* fall through to the file's own time */ }
  return { pid: 0, at: Math.round(st.mtimeMs), phase: 'check' };
}

/** Can the owner of this claim still be doing the check? See the header for each case. */
export function claimLive(info, now = Date.now()) {
  if (!info) return false;
  const age = now - info.at;
  if (age < 0) return false;
  if (!info.pid) return age < CLAIM_GRACE_MS;
  if (!pidAlive(info.pid)) return false;
  return age < (info.phase === 'pull' ? PULL_MAX_MS : CHECK_MAX_MS);
}

function tryCreate(file, body) {
  try { writeFileSync(file, body, { flag: 'wx' }); return { ok: true }; }
  catch (e) { return { ok: false, code: e?.code }; }
}

/**
 * Try to become the one checker. Returns { claimed: true } (also { degraded: true } when this folder cannot hold
 * a claim: then the check runs unclaimed rather than not at all) or { claimed: false, why: 'held' | 'lost' }.
 */
export function tryClaim(claimFile, now = Date.now()) {
  try { mkdirSync(dirname(claimFile), { recursive: true }); } catch { /* the create below reports it */ }
  const body = JSON.stringify({ pid: 0, at: now, phase: 'check' });
  const first = tryCreate(claimFile, body);
  if (first.ok) return { claimed: true };
  if (first.code !== 'EEXIST' && !(BUSY.has(first.code) && existsSync(claimFile))) {
    return { claimed: true, degraded: true };   // cannot hold a claim here: check anyway
  }
  const info = readClaim(claimFile);
  if (info === null) {
    // It vanished between the two calls: one more try, then let the next start have it.
    return tryCreate(claimFile, body).ok ? { claimed: true } : { claimed: false, why: 'lost' };
  }
  if (claimLive(info, now)) return { claimed: false, why: 'held', info };

  // Stale. Exactly one start may replace it: the one that creates the token named after this claim.
  const token = `${claimFile}.takeover-${info.at}`;
  let t = tryCreate(token, String(now));
  if (!t.ok) {
    let old = false;
    try { old = now - statSync(token).mtimeMs > TOKEN_MAX_MS; } catch { /* gone: retry below */ }
    if (old) { try { unlinkSync(token); } catch { /* another start did */ } t = tryCreate(token, String(now)); }
    else if (!existsSync(token)) t = tryCreate(token, String(now));
    if (!t.ok) return { claimed: false, why: 'lost' };
  }
  try {
    const again = readClaim(claimFile);
    if (!again || again.at !== info.at || again.pid !== info.pid) return { claimed: false, why: 'lost' };   // already replaced
    try { unlinkSync(claimFile); } catch { return { claimed: false, why: 'lost' }; }
    return tryCreate(claimFile, body).ok ? { claimed: true } : { claimed: false, why: 'lost' };
  } finally {
    try { unlinkSync(token); } catch { /* best effort */ }
  }
}

/** The owner records its pid (and the phase). `at` restarts so the age bound counts from here. */
export function recordOwner(claimFile, pid, phase = 'check', now = Date.now()) {
  try { writeFileSync(claimFile, JSON.stringify({ pid, at: now, phase })); } catch { /* the claim then ages out */ }
}

/** True when this process may run the check: nobody else holds a live claim. Adopts a claim with no pid yet. */
export function adoptClaim(claimFile, pid = process.pid) {
  const info = readClaim(claimFile);
  if (!info || info.pid === 0 || info.pid === pid || !pidAlive(info.pid)) { recordOwner(claimFile, pid); return true; }
  return false;
}

/** Drop the claim, but only our own (or one nobody has taken over). */
export function releaseClaim(claimFile, pid = process.pid) {
  try {
    const info = readClaim(claimFile);
    if (info && (info.pid === pid || info.pid === 0)) unlinkSync(claimFile);
  } catch { /* best effort */ }
}

/** The check got an answer: start the window. */
export function markDone(doneFile, now = Date.now()) {
  try { mkdirSync(dirname(doneFile), { recursive: true }); writeFileSync(doneFile, new Date(now).toISOString()); } catch { /* the next start checks again */ }
}

/**
 * The hook's whole decision, with no network. { run: true } = this start owns a check (its claim is made; the
 * caller starts the background process and calls recordOwner with its pid). { run: false, why, ... } = skip.
 * windowMs <= 0 = no sharing: always run, no claim, no stamp.
 */
export function gate({ claimFile, doneFile, windowMs, now: given }) {
  const now = given ?? Date.now();
  if (!(windowMs > 0)) return { run: true, shared: false };
  const w = windowFresh(doneFile, windowMs, now);
  if (w.fresh) return { run: false, why: 'fresh', agoMs: w.agoMs };
  const c = tryClaim(claimFile, now);
  if (c.claimed) {
    // A check may have finished between the stamp read above and the claim: look again before starting another.
    const again = windowFresh(doneFile, windowMs, given ?? Date.now());
    if (again.fresh) { releaseClaim(claimFile, 0); return { run: false, why: 'fresh', agoMs: again.agoMs }; }
    return { run: true, shared: true, degraded: !!c.degraded };
  }
  return { run: false, why: c.why === 'held' ? 'held' : 'lost' };
}
