/**
 * home/route.mjs - which role does a session play for session-sync notices (0.6.0)?
 *
 *   routeFor(ctx, sid, {now, cfg}) -> { mode: 'legacy'|'home'|'other', home, running, live }
 *
 *   legacy  config home.routing === false: every gate is a no-op, the 0.5.30 behaviour.
 *   home    sid is the stored home session's CLI id (copies of a record across linked accounts are hard links of one file, so the
 *           cliSessionId is the same in every account: rectify.mjs addLink).
 *   other   any other session, also when no home is set.
 *
 * `live` (home set and its record is present, not archived, not moved to the cloud) and `running` (a fresh heartbeat of `home wait`
 * from a live process) are computed only when asked for (the relay and offer path), never in `mode` alone: the common case is one small file read.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { listFolders } from '../accounts/folders.mjs';
import { recordForCliSession } from '../accounts/rcrestore.mjs';
import { pidAlive } from '../lock.mjs';
import { modeFor, readAlive } from './state.mjs';

export const ALIVE_MS = 3 * 60 * 1000;
/** Longest poll interval of `home wait` (and of config home.pollSec): with the 3-poll window that is 30 minutes of staleness at most. */
export const MAX_POLL_SEC = 600;
/** The heartbeat is written once per poll, so it counts as fresh for at least 3 polls (and never less than ALIVE_MS). */
export const aliveWindowMs = (pollSec) => Math.max(ALIVE_MS, 3 * 1000 * (Number.isFinite(pollSec) && pollSec > 0 ? pollSec : 0));

const isLive = (rec) => !!rec && rec.isArchived !== true && !rec.movedToCloud && !(rec.backend && rec.backend.kind && rec.backend.kind !== 'local');

/** The home's record in the store: by its stored local id in every folder (newest copy wins), else by CLI session id. {rec, path} or null. */
export function homeRecord(ctx, home) {
  if (!home || !ctx.store) return null;
  let best = null;
  if (home.localId && /^local_[0-9a-f-]{36}$/i.test(home.localId)) {
    for (const f of listFolders(ctx.store)) {
      const p = join(f.path, `${home.localId}.json`);
      try {
        const m = statSync(p).mtimeMs;
        if (!best || m > best.m) best = { p, m, rec: JSON.parse(readFileSync(p, 'utf8')) };
      } catch { /* not in this folder, or unreadable */ }
    }
  }
  if (best) return { rec: best.rec, path: best.p };
  const accts = [...new Set(listFolders(ctx.store).map((f) => f.acct))];
  for (const a of accts) { const r = recordForCliSession(ctx, a, home.cliSessionId); if (r) return r; }
  return null;
}

/** Cached per process for the relay path: the answer for one (store, session) does not change within one hook run. */
const liveCache = new Map();
export function homeLive(ctx, home, { fresh = false } = {}) {
  if (!home) return false;
  if (!ctx.store) return true;                                 // a CLI-only machine has no store to check: set means live
  const key = `${ctx.store}|${home.cliSessionId}`;
  if (!fresh && liveCache.has(key)) return liveCache.get(key);
  const found = homeRecord(ctx, home);
  const v = !!found && isLive(found.rec);
  liveCache.set(key, v);
  return v;
}

/** A fresh heartbeat of this home's waiter, from a process that still exists. */
export function homeRunning(ctx, home, now = ctx.now()) {
  if (!home) return false;
  const a = readAlive(ctx);
  if (!a || a.cliSessionId !== home.cliSessionId) return false;
  const win = aliveWindowMs(a.pollSec);
  if (!Number.isFinite(a.at) || now - a.at > win || a.at - now > win) return false;
  return Number.isInteger(a.pid) && a.pid > 0 && pidAlive(a.pid);
}

export function routeFor(ctx, sid, o = {}) {
  const now = o.now ?? ctx.now();
  const { mode, home } = modeFor(ctx, sid, o.cfg);
  if (mode === 'legacy') return { mode, home: null, running: false, live: false };
  if (!o.detail) return { mode, home, running: undefined, live: undefined };
  return { mode, home, live: homeLive(ctx, home, { fresh: !!o.fresh }), running: homeRunning(ctx, home, now) };
}
