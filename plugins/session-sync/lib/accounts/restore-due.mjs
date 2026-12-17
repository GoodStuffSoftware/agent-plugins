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

/**
 * 0.11.0: the hook's own pre-filters for the post-switch connector check, in one place (connrestore.mjs reconnectCheck and afterswitch.mjs sessionEvidence both call it):
 * the session's record must be found and interactive, and it must have started before the switch or within `windowMs` after it. Pure.
 * found: recordForCliSession's result or null; interactive: whether that record is an interactive session (the caller decides: it needs rcrestore.mjs).
 * @returns {{ok:true, started:number}|{ok:false, reason:'not-interactive'|'start-unknown'|'started-later'}}
 */
export function reconnectStartFilter(found, interactive, sw, windowMs) {
  if (!found || !interactive) return { ok: false, reason: 'not-interactive' };
  const c = found.rec?.createdAt;
  const started = typeof c === 'number' ? c : Date.parse(c ?? '');
  if (!Number.isFinite(started)) return { ok: false, reason: 'start-unknown' };
  if (started > sw + windowMs) return { ok: false, reason: 'started-later' };
  return { ok: true, started };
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
export function writeReconnectMarker(acc, sid, sw, d, until, now, exclusive = false, extra = null) {
  try {
    mkdirSync(acc, { recursive: true });
    const file = reconnectMarkerFile(acc, sid, sw);
    const body = JSON.stringify({ v: 1, sw, d, until: until ?? null, at: now, ...(extra ?? {}) });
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

/** The session's marker for the switch `sw`, or null (missing, unreadable, another switch). Never throws. */
export function readReconnectMarker(acc, sid, sw) {
  try { const m = JSON.parse(readFileSync(reconnectMarkerFile(acc, sid, sw), 'utf8')); return m && m.v === 1 && m.sw === sw ? m : null; } catch { return null; }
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

/** 0.11.0: sessions skipped for the switch `sw` with the marker reason `reason` (the evidence gate writes 'no-evidence'): the status line `connector check: N asked, M skipped (no evidence)`. Never throws. */
export function reconnectSkippedCount(acc, sw, reason = 'no-evidence') {
  let n = 0;
  try {
    for (const f of readdirSync(acc)) {
      if (!/^reconnect-[0-9a-f]{16}\.json$/.test(f)) continue;
      try { const m = JSON.parse(readFileSync(join(acc, f), 'utf8')); if (m?.d === 'skip' && m.sw === sw && m.reason === reason) n++; } catch { /* skip */ }
    }
  } catch { /* none */ }
  return n;
}

/** Remove reconnect markers whose file is older than 30 days by the real clock (file times are real; called when one is written; best effort). */
export function pruneReconnectMarkers(acc) {
  const now = Date.now();
  try {
    for (const f of readdirSync(acc)) {
      if (!/^(reconnect-[0-9a-f]{16}\.json|after-switch-(told|done)-\d+)$/.test(f)) continue;
      try { if (now - statSync(join(acc, f)).mtimeMs > 30 * 86400000) unlinkSync(join(acc, f)); } catch { /* gone */ }
    }
  } catch { /* none */ }
}

/* ------------------------------------------------------------------ 0.5.26: the once-per-switch nudge to run the after-switch skill */

/**
 * The first interactive session that gets a prompt after a switch is told once to run the `after-switch` skill (artifact-hook.mjs restore).
 * Two small files per switch (sw = the newest switch-history.json entry, ms): accounts/after-switch-told-<sw> (the claim, created exclusively so two
 * sessions cannot both take it) and accounts/after-switch-done-<sw> (the skill ran: `accounts after-switch --done`). No nudge for a switch older than
 * AFTER_SWITCH_NUDGE_MS (a switch nobody acted on for half a day is not announced to a fresh session). No SessionStart nudge: headless sessions would take the claim.
 */
export const AFTER_SWITCH_NUDGE_MS = 12 * 3600 * 1000;
export const afterSwitchToldFile = (acc, sw) => join(acc, `after-switch-told-${sw}`);
export const afterSwitchDoneFile = (acc, sw) => join(acc, `after-switch-done-${sw}`);
/** A session that can never take the nudge (not interactive) leaves this memo, so its later prompts stay at level 0 (two stats) for the rest of the switch. */
export const afterSwitchSkipFile = (acc, sw, sid) => join(acc, `after-switch-skip-${sw}-${String(sid).replace(/[^A-Za-z0-9]/g, '').slice(0, 40)}`);

const exists = (p) => { try { statSync(p); return true; } catch { return false; } };

/** True when there is nothing to nudge: no switch, an old one, or the nudge was already given or the skill already ran. Any doubt is "not quiet"; the claim decides. Never throws. */
export function afterSwitchQuiet(acc, now = Date.now(), sid = '') {
  try {
    const sw = newestSwitchMs(acc);
    if (!sw) return true;
    if (now - sw > AFTER_SWITCH_NUDGE_MS) return true;
    return exists(afterSwitchToldFile(acc, sw)) || exists(afterSwitchDoneFile(acc, sw)) || (!!sid && exists(afterSwitchSkipFile(acc, sw, sid)));
  } catch { return false; }
}

/** The session `sid` is not one that can take the nudge for the newest switch: remember it (afterSwitchQuiet). Never throws. */
export function noteAfterSwitchSkip(acc, sid, now = Date.now()) {
  try {
    const sw = newestSwitchMs(acc);
    if (!sw || !sid) return;
    mkdirSync(acc, { recursive: true });
    writeFileSync(afterSwitchSkipFile(acc, sw, sid), JSON.stringify({ v: 1, sw, at: now }));
  } catch { /* the next prompt looks again */ }
}

/**
 * The newest switch (ms) when the post-switch check is still open: within AFTER_SWITCH_NUDGE_MS and no done mark. Pure (0.6.0 peek, shared with the claim below:
 * the told claim is a rate limit, not a record that the work was done). Else null. Never throws.
 */
export function afterSwitchOpen(acc, now = Date.now()) {
  try {
    const sw = newestSwitchMs(acc);
    if (!sw || now - sw > AFTER_SWITCH_NUDGE_MS) return null;
    return exists(afterSwitchDoneFile(acc, sw)) ? null : sw;
  } catch { return null; }
}

/** Take the nudge for the newest switch: returns the switch ms for exactly one caller (exclusive create), else null. Never throws. */
export function claimAfterSwitchNudge(acc, now = Date.now(), sid = '') {
  try {
    const sw = afterSwitchOpen(acc, now);
    if (!sw) return null;
    mkdirSync(acc, { recursive: true });
    try { writeFileSync(afterSwitchToldFile(acc, sw), JSON.stringify({ v: 1, sw, at: now, sid: sid ? String(sid).slice(0, 64) : null }), { flag: 'wx' }); } catch { return null; }
    return sw;
  } catch { return null; }
}

/** True when the nudge for the newest switch went to session `sid` and the skill has since marked the switch done: the skill did that session's connector check and restore handoff. Never throws. */
export function nudgedSessionFinished(acc, sid, now = Date.now()) {
  try {
    const sw = newestSwitchMs(acc);
    if (!sw || !sid || !exists(afterSwitchDoneFile(acc, sw))) return false;
    return JSON.parse(readFileSync(afterSwitchToldFile(acc, sw), 'utf8'))?.sid === String(sid).slice(0, 64);
  } catch { return false; }
}

/** The skill ran for the switch `sw` (default: the newest): no more nudges for it. Returns the switch ms, or 0 when there is none. Never throws. */
export function markAfterSwitchDone(acc, sw = newestSwitchMs(acc), now = Date.now()) {
  try {
    if (!sw) return 0;
    mkdirSync(acc, { recursive: true });
    writeFileSync(afterSwitchDoneFile(acc, sw), JSON.stringify({ v: 1, sw, at: now }));
    return sw;
  } catch { return 0; }
}

/** When the skill marked the switch done (ms), or null. */
export function afterSwitchDoneAt(acc, sw) {
  try { const m = JSON.parse(readFileSync(afterSwitchDoneFile(acc, sw), 'utf8')); return Number.isFinite(m?.at) ? m.at : null; } catch { return null; }
}

/** The nudge text: names the skill, no account detail. */
export function afterSwitchInstruction(sid) {
  const sess = typeof sid === 'string' && /^[0-9a-f-]{36}$/i.test(sid) ? ` Pass this session's id to the command: \`accounts after-switch --session ${sid}\` (it names the connectors this session uses; only those are worth a word to the user).` : '';
  return [
    'session-sync: the app just switched accounts and nobody has run the post-switch check yet. Before anything else, run the `after-switch` skill once (Skill tool, `session-sync:after-switch`; it runs the plugin\'s `accounts after-switch` command and the few steps only a session can do). The plugin already did the rest and wrote its report.' + sess,
    'Tell the user one short line with the result; if it needs them (a sign-in, a browser step), say what. If the user is busy, mention it in one line and carry on with their request first. Other sessions are not asked, only this one.',
  ].join('\n');
}

/** Record "nothing to do until `until` (ms) or null for until a watched file changes". `key` is the signature taken BEFORE the decision read the files. */
export function writeRestoreQuiet(acc, key, until) {
  try {
    mkdirSync(acc, { recursive: true });
    writeFileSync(dueMarkerFile(acc), JSON.stringify({ v: 1, key, until: until ?? null }));
  } catch { /* the next prompt decides in full again */ }
}
