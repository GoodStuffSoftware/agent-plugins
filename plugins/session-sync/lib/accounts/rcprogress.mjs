/**
 * 0.13.0: the one line in `accounts status` and `accounts ready` (and the `rcProgress` field of --json) about the quiet reconnects of Remote Control chats:
 * how many chats still wait to be reconnected, how many were given up, when the next try is due, and what the last trim did.
 *
 * Information only: nothing here is read by a verdict, so it can never turn a GO into a NO-GO. Counts and times only, no titles, ids, emails or urls.
 * Reading never throws: a missing or broken rc-owed.json or rc-trim.json is the same as "nothing to say".
 */

import { accPath, readJson } from './state.mjs';
import { readOwed, owedCounts } from './rcowed.mjs';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const iso = (ms) => { try { return new Date(ms).toISOString(); } catch { return null; } };

/** The newest real trim outcome in rc-trim.json (an entry that only counted rows is not one), or null. */
function lastTrim(ctx) {
  let s;
  try { s = readJson(accPath(ctx, 'rc-trim.json'), null); } catch { return null; }
  if (!s || typeof s !== 'object' || !s.files || typeof s.files !== 'object') return null;
  let best = null;
  for (const e of Object.values(s.files)) {
    if (!e || typeof e !== 'object' || typeof e.status !== 'string' || e.status === 'counted' || !isNum(e.at)) continue;
    if (!best || e.at > best.at) best = { status: e.status, at: e.at };
  }
  return best ? { status: best.status.slice(0, 24), at: iso(best.at) } : null;
}

/**
 * @param {object} ctx
 * @param {{now?:number, trimEnabled?:boolean}} [o]  trimEnabled: the waiter's trim is on here (rcTrim.enabled and Windows)
 * @returns {null | {waiting:number, gaveUp:number, nextAt:string|null, trim:{enabled:boolean, last:{status:string, at:string}|null}}}
 *   null = nothing to say (no owed list or an empty one, and trim off)
 */
export function rcProgress(ctx, o = {}) {
  try {
    const now = isNum(o.now) ? o.now : ctx.now();
    const trimEnabled = o.trimEnabled === true;
    let waiting = 0, gaveUp = 0, nextAt = null, known = false;
    try {
      const st = readOwed(accPath(ctx, 'rc-owed.json'));
      if (st) {
        const c = owedCounts(st);
        waiting = c.waiting; gaveUp = c.gaveUp;
        known = waiting + gaveUp > 0;
        if (waiting > 0 && isNum(st.nextAt)) nextAt = iso(Math.max(st.nextAt, 0) > now ? st.nextAt : now);   // due already: "now"
      }
    } catch { /* the owed part stays empty */ }
    const last = lastTrim(ctx);
    if (!known && !trimEnabled) return null;
    return { waiting, gaveUp, nextAt, trim: { enabled: trimEnabled, last } };
  } catch { return null; }
}

const when = (ms, now) => {
  const m = Math.round((ms - now) / 60000);
  if (m <= 0) return 'due now';
  if (m < 90) return `in ${m} min`;
  return `in ${Math.round(m / 60)} h`;
};
const ago = (ms, now) => {
  const m = Math.round((now - ms) / 60000);
  if (m < 1) return 'just now';
  if (m < 90) return `${m} min ago`;
  if (m < 36 * 60) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} d ago`;
};

/** The one text line for a progress object (or null when there is none). `now` only decides the wording of the times. */
export function rcProgressLine(p, now = Date.now()) {
  if (!p) return null;
  const parts = [];
  if (p.waiting + p.gaveUp > 0) {
    parts.push(`${p.waiting} chat(s) waiting to be reconnected`);
    if (p.gaveUp > 0) parts.push(`${p.gaveUp} given up`);
    if (p.waiting > 0 && p.nextAt) parts.push(`next try ${when(Date.parse(p.nextAt), now)}`);
  }
  if (p.trim.enabled || p.trim.last) {
    const l = p.trim.last;
    parts.push(`trim ${p.trim.enabled ? 'on' : 'off'}${l ? `, last result ${l.status} ${ago(Date.parse(l.at), now)}` : ', nothing trimmed yet'}`);
  }
  return parts.length ? `Remote Control reconnects: ${parts.join('; ')}.` : null;
}
