/**
 * backup-alert.mjs - when a failed backup is worth interrupting the user for.
 *
 * One failed push attempt is not: the deferred worker retries 30 seconds later
 * and nearly always succeeds (2 to 17 failed attempts a day in practice, each
 * followed by a good push). What the user must act on is a backup that has not
 * worked for a long time. So:
 *   - every push outcome is recorded;
 *   - a failure alerts only when no push has succeeded for `afterMs`
 *     (config backupAlertHours, default 24 h);
 *   - then at most once per `repeatMs` (a day) until one succeeds, which resets it.
 * A push that finds nothing to do counts as a success: the backup is current.
 *
 * State: one small JSON file of its own (not state.json): { lastOk, since, lastAlert }.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const BACKUP_ALERT_DEFAULT_HOURS = 24;
export const BACKUP_ALERT_REPEAT_MS = 24 * 3600 * 1000;

/** Config value -> hours: a number from 1 to 720, else the default. */
export function backupAlertHours(v) {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n >= 1 && n <= 720 ? n : BACKUP_ALERT_DEFAULT_HOURS;
}

function readJson(file) { try { const j = JSON.parse(readFileSync(file, 'utf8')); return j && typeof j === 'object' ? j : null; } catch { return null; } }
const ms = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };

/**
 * Record one push outcome and decide whether to alert. Never throws.
 * @param {{file: string, ok: boolean, now?: number, afterMs?: number, repeatMs?: number, seedFile?: string, quiet?: boolean}} o
 *   seedFile - an older file holding the time of the last good push (last-push.txt), used once when there is no record yet
 * @returns {{alert: boolean, sinceOkMs: number|null, why: string}}  `why` is a log-ready reason
 */
export function recordPushOutcome({ file, ok, now = Date.now(), afterMs = BACKUP_ALERT_DEFAULT_HOURS * 3600 * 1000, repeatMs = BACKUP_ALERT_REPEAT_MS, seedFile = null, quiet = false }) {
  try {
    let st = readJson(file);
    if (!st) {
      let seed = null;
      if (seedFile) { try { seed = ms(readFileSync(seedFile, 'utf8').trim()); } catch { /* none */ } }
      st = { lastOk: seed ? new Date(seed).toISOString() : null, since: new Date(now).toISOString(), lastAlert: null };
    }
    let out;
    if (ok) {
      st.lastOk = new Date(now).toISOString();
      st.lastAlert = null;
      out = { alert: false, sinceOkMs: 0, why: 'success' };
    } else {
      const base = ms(st.lastOk) ?? ms(st.since) ?? now;
      const gap = now - base;
      const lastAlert = ms(st.lastAlert);
      if (gap < afterMs) out = { alert: false, sinceOkMs: gap, why: `no alert: ${fmtH(gap)} since the last good backup, under ${fmtH(afterMs)}` };
      else if (lastAlert != null && now - lastAlert < repeatMs) out = { alert: false, sinceOkMs: gap, why: `no alert: one was sent ${fmtH(now - lastAlert)} ago` };
      else if (quiet) out = { alert: false, sinceOkMs: gap, why: 'no alert: quiet run (nothing is shown, so the daily alert is kept for a real run)' };
      else { st.lastAlert = new Date(now).toISOString(); out = { alert: true, sinceOkMs: gap, why: `alert: no good backup for ${fmtH(gap)}` }; }
    }
    try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(st)); } catch { /* the rule still answers; worst case it repeats */ }
    return out;
  } catch { return { alert: false, sinceOkMs: null, why: 'no alert: the outcome could not be recorded' }; }
}

function fmtH(msv) { return `${(msv / 3600000).toFixed(1)} h`; }
