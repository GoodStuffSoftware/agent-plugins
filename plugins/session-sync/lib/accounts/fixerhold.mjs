/**
 * fixerhold.mjs - the fixer hold (0.12.0). Before an account switch, `accounts ready` asks a separate auto-fixer to stop claiming work; once the
 * post-switch check has passed, the hold is lifted.
 *
 * The contract belongs to the fixer's own tool and is followed exactly:
 *   file     <home>/.claude/findings-store/fixer-hold.json
 *   content  {"until":"<ISO UTC>","reason":"account-switch","by":"session-sync"}
 *   in force while the file exists and `until` is in the future; clearing = deleting the file
 *   written atomically (a tmp file in the same folder, then a rename)
 *   when <home>/.claude/findings-store does not exist the fixer is not installed: skip quietly and never create the folder
 *
 * Nothing here throws: every function answers with a state, and an error becomes a one-line `why`. The home comes from `o.home`, else `o.ctx.home`,
 * else os.homedir(), so a test can point it at a temp HOME. Only a hold this plugin set (`by` = "session-sync") is ever deleted.
 */

import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const HOLD_BY = 'session-sync';
export const HOLD_REASON = 'account-switch';

const homeOf = (o = {}) => o.home ?? o.ctx?.home ?? homedir();
export const holdDir = (o = {}) => join(homeOf(o), '.claude', 'findings-store');
export const holdFile = (o = {}) => join(holdDir(o), 'fixer-hold.json');
const msg = (e) => String(e?.code ?? e?.message ?? e).split('\n')[0].replace(/['"]?[A-Za-z]:[\\/][^'"\s]*['"]?|['"]?\/[^'"\s]+['"]?/g, '<path>').slice(0, 120);   // no path in a note: the digest holds names and counts only
const nowMs = (o = {}) => (typeof o.now === 'function' ? o.now() : typeof o.now === 'number' ? o.now : (o.ctx?.now ? o.ctx.now() : Date.now()));

const installed = (o) => { try { return statSync(holdDir(o)).isDirectory(); } catch { return false; } };

/**
 * What the hold file says. { state: 'none' } (no file), 'unreadable' (not JSON, or not an object; why), or 'present' with
 * { by, until, untilMs, active } (active = `until` is in the future).
 */
export function fixerHoldStatus(o = {}) {
  const file = holdFile(o);
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) { return e?.code === 'ENOENT' ? { state: 'none' } : { state: 'unreadable', why: msg(e) }; }
  let j;
  try { j = JSON.parse(text); } catch { return { state: 'unreadable', why: 'not valid JSON' }; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { state: 'unreadable', why: 'not a JSON object' };
  const untilMs = Date.parse(j.until);
  return { state: 'present', by: typeof j.by === 'string' ? j.by : null, until: typeof j.until === 'string' ? j.until : null, untilMs: Number.isFinite(untilMs) ? untilMs : null, active: Number.isFinite(untilMs) && untilMs > nowMs(o) };
}

/**
 * Set (or refresh) the hold until now + minutes. o: { home|ctx, minutes (default 60), enabled (default true), now }.
 * @returns {{state:'set', until:string, untilMs:number}|{state:'skipped', why:string}|{state:'error', why:string}}
 */
export function setFixerHold(o = {}) {
  let tmp = null;
  try {
    if (o.enabled === false) return { state: 'skipped', why: 'disabled' };
    if (!installed(o)) return { state: 'skipped', why: 'not installed' };
    const st = fixerHoldStatus(o);
    if (st.state === 'present' && st.active && st.by !== HOLD_BY) return { state: 'skipped', why: `held by ${st.by ?? 'someone else'}` };
    const m = Number.isInteger(o.minutes) && o.minutes >= 1 && o.minutes <= 1440 ? o.minutes : 60;
    const untilMs = nowMs(o) + m * 60000;
    const until = new Date(untilMs).toISOString();
    const file = holdFile(o);
    tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify({ until, reason: HOLD_REASON, by: HOLD_BY }) + '\n');
    renameSync(tmp, file);
    tmp = null;
    return { state: 'set', until, untilMs };
  } catch (e) {
    if (tmp) try { unlinkSync(tmp); } catch { /* none */ }
    return { state: 'error', why: msg(e) };
  }
}

/**
 * Lift the hold. Deletes the file only when `by` is "session-sync" (active or expired). o: { home|ctx }.
 * @returns {{state:'cleared'}|{state:'left', by:string|null}|{state:'none'}|{state:'error', why:string}}
 */
export function clearFixerHold(o = {}) {
  try {
    const st = fixerHoldStatus(o);
    if (st.state === 'none') return { state: 'none' };
    if (st.state === 'unreadable') return { state: 'error', why: `hold file unreadable (${st.why})` };
    if (st.by !== HOLD_BY) return { state: 'left', by: st.by };
    try { unlinkSync(holdFile(o)); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
    return { state: 'cleared' };
  } catch (e) {
    return { state: 'error', why: msg(e) };
  }
}

/** The digest line for a clear result: `fixer hold: cleared` / `left (set by <by>)` / `none` / `not cleared (<why>)`. */
export function holdClearLine(r) {
  if (!r) return null;
  if (r.state === 'cleared') return 'fixer hold: cleared';
  if (r.state === 'left') return `fixer hold: left (set by ${String(r.by ?? 'unknown').replace(/[^\w .@-]/g, '').slice(0, 40) || 'unknown'})`;
  if (r.state === 'error') return `fixer hold: not cleared (${r.why})`;
  return 'fixer hold: none';
}

/** "HH:MM <tz>" in the machine's local zone, the zone's short name from Intl. */
export function localTimeLabel(ms) {
  try {
    const d = new Date(ms);
    const parts = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' }).formatToParts(d);
    const g = (t) => parts.find((p) => p.type === t)?.value ?? '';
    return `${g('hour')}:${g('minute')} ${g('timeZoneName')}`.trim();
  } catch { return new Date(ms).toISOString(); }
}

/** The one text line of `accounts ready` for a set result. */
export function holdReadyLine(h) {
  if (!h) return null;
  if (h.state === 'set') return `Fixer hold: set until ${localTimeLabel(h.untilMs)}`;
  return `Fixer hold: skipped (${h.why})`;
}

/**
 * The clear step shared by every path that writes the after-switch "done" mark. Never throws.
 * @returns {{state:string, by?:string|null, why?:string}}
 */
export function clearHoldAfterDone(o = {}) {
  // a disabled setting only stops new holds; one this plugin already set is still lifted, so a later disable cannot strand it
  return clearFixerHold(o);
}
