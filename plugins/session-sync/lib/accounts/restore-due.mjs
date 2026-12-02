/**
 * restore-due.mjs - the "nothing to do until" marker of the connector restore wake (0.5.22).
 *
 * `artifact-hook.mjs restore` runs on every prompt, and the wake logic (connrestore.mjs, about 900 lines of modules) is loaded with dynamic imports.
 * When the last decision was "nothing to do" for a reason that only the saved files and the clock can change (every account level, fewer than two
 * sets, every missing connector parked, or waiting out a backoff), the wake logic writes accounts/restore-due.json:
 *   { v: 1, key: <stat signature of connector-sets.json, connector-waivers.json, switch-history.json>, until: <ms> | null }
 * and the hook stats those three files first. Same signature and (until is null or the clock is before it): exit at once, with no import and no read of
 * the big files. Any change to a file, or the time passing `until`, falls through to the full decision, which writes a fresh marker.
 *
 * Imports node built-ins only, on purpose: it is loaded by the hook before anything else. Every function swallows its errors (a failure means
 * "not quiet", the full decision then runs).
 */

import { statSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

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

/** Record "nothing to do until `until` (ms) or null for until a watched file changes". `key` is the signature taken BEFORE the decision read the files. */
export function writeRestoreQuiet(acc, key, until) {
  try {
    mkdirSync(acc, { recursive: true });
    writeFileSync(dueMarkerFile(acc), JSON.stringify({ v: 1, key, until: until ?? null }));
  } catch { /* the next prompt decides in full again */ }
}
