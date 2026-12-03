/**
 * restore-due.mjs - the "nothing to do until" marker of the connector restore wake (0.5.22).
 *
 * `artifact-hook.mjs restore` runs on every prompt, and the wake logic (connrestore.mjs, about 900 lines of modules) is loaded with dynamic imports.
 * When the last decision was "nothing to do" for a reason that only the saved files and the clock can change (every account level, fewer than two
 * sets, the account already woken for this switch), the wake logic writes accounts/restore-due.json:
 *   { v: 1, key: <stat signature of connector-sets.json, connector-waivers.json, switch-history.json>, until: <ms> | null }
 * and the hook stats those three files first. Same signature and (until is null or the clock is before it): exit at once, with no import and no read of
 * the big files. Any change to a file, or the time passing `until`, falls through to the full decision, which writes a fresh marker.
 *
 * Imports node built-ins only, on purpose: it is loaded by the hook before anything else. Every function swallows its errors (a failure means
 * "not quiet", the full decision then runs).
 */

import { statSync, readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const WATCHED = ['connector-sets.json', 'connector-waivers.json', 'switch-history.json'];
export const dueMarkerFile = (acc) => join(acc, 'restore-due.json');

/** The signature of the watched files: size and mtime of each, "-" for one that is missing. */
export function dueKey(acc) {
  return WATCHED.map((n) => { try { const s = statSync(join(acc, n)); return `${s.size}:${s.mtimeMs}`; } catch { return '-'; } }).join('|');
}

/** True when the marker says the wake has nothing to do right now. Never throws. */
export function restoreQuiet(acc, now = Date.now()) {
  try {
    const m = JSON.parse(readFileSync(dueMarkerFile(acc), 'utf8'));
    if (!m || m.v !== 1 || typeof m.key !== 'string' || m.key !== dueKey(acc)) return false;
    return m.until === null || (Number.isFinite(m.until) && now < m.until);
  } catch { return false; }
}

/* ------------------------------------------------------------------ 0.5.24: the post-switch connector check (reconnect) marker */

/**
 * One small file per (session, switch): accounts/reconnect-<16 hex of sha256("<session id>:<switch ms>")>.json = {v:1, sw, d:'asked'|'skip', until:<ms>|null, at}.
 * 'asked' = the session was given the instruction for that switch; 'skip' = it was looked at and is not due (until null: for good; a number: look again after it,
 * used while the session's record is not found or not interactive yet). The hook's level 0 reads switch-history.json (small), takes the newest entry
 * and stats this one file: no import, no other read.
 */
export const reconnectMarkerFile = (acc, sid, sw) => join(acc, `reconnect-${createHash('sha256').update(`${sid}:${sw}`).digest('hex').slice(0, 16)}.json`);

/** The newest switch in switch-history.json (ms), or 0 when the file is missing or holds fewer than two entries (one entry is a first sign-in, not a switch). Never throws. */
export function newestSwitchMs(acc) {
  try {
    const raw = JSON.parse(readFileSync(join(acc, 'switch-history.json'), 'utf8'));
    if (!Array.isArray(raw) || raw.length < 2) return 0;
    let at = 0;
    for (const e of raw) { const ms = typeof e?.at === 'number' ? e.at : Date.parse(e?.at); if (Number.isFinite(ms) && ms > at) at = ms; }
    return at;
  } catch { return 0; }
}

/** True when this session has nothing to be asked for the newest switch (no switch recorded, or a marker already says asked / not due). Never throws; any doubt is "not quiet". */
export function reconnectQuiet(acc, sid, now = Date.now()) {
  try {
    const sw = newestSwitchMs(acc);
    if (!sw) return true;
    const m = JSON.parse(readFileSync(reconnectMarkerFile(acc, sid, sw), 'utf8'));
    if (!m || m.v !== 1 || m.sw !== sw) return false;
    return m.until === null || (Number.isFinite(m.until) && now < m.until);
  } catch { return false; }
}

/** Write the marker. `exclusive` (the asked case) uses an exclusive create and returns false when it already exists, so two prompts of one session cannot both be told. */
export function writeReconnectMarker(acc, sid, sw, d, until, now, exclusive = false) {
  try {
    mkdirSync(acc, { recursive: true });
    const file = reconnectMarkerFile(acc, sid, sw);
    const body = JSON.stringify({ v: 1, sw, d, until: until ?? null, at: now });
    try { writeFileSync(file, body, exclusive ? { flag: 'wx' } : undefined); return true; } catch (e) {
      if (!exclusive || e?.code !== 'EEXIST') return false;
      // an earlier "not due yet" (skip) marker never blocks the asked write; an asked marker does
      let prev = null;
      try { prev = JSON.parse(readFileSync(file, 'utf8')); } catch { /* unreadable: leave it */ }
      if (prev?.d !== 'skip') return false;
      writeFileSync(file, body);
      return true;
    }
  } catch { return false; }
}

/** Sessions asked for the switch `sw`: the count of 'asked' markers. Never throws. */
export function reconnectAskedCount(acc, sw) {
  let n = 0;
  try {
    for (const f of readdirSync(acc)) {
      if (!/^reconnect-[0-9a-f]{16}\.json$/.test(f)) continue;
      try { const m = JSON.parse(readFileSync(join(acc, f), 'utf8')); if (m?.d === 'asked' && m.sw === sw) n++; } catch { /* skip */ }
    }
  } catch { /* none */ }
  return n;
}

/** Remove reconnect markers whose file is older than 30 days by the real clock (file times are real; called when one is written; best effort). */
export function pruneReconnectMarkers(acc) {
  const now = Date.now();
  try {
    for (const f of readdirSync(acc)) {
      if (!/^reconnect-[0-9a-f]{16}\.json$/.test(f)) continue;
      try { if (now - statSync(join(acc, f)).mtimeMs > 30 * 86400000) unlinkSync(join(acc, f)); } catch { /* gone */ }
    }
  } catch { /* none */ }
}

/** Record "nothing to do until `until` (ms) or null for until a watched file changes". `key` is the signature taken BEFORE the decision read the files. */
export function writeRestoreQuiet(acc, key, until) {
  try {
    mkdirSync(acc, { recursive: true });
    writeFileSync(dueMarkerFile(acc), JSON.stringify({ v: 1, key, until: until ?? null }));
  } catch { /* the next prompt decides in full again */ }
}
