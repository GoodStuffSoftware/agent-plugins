/**
 * crossorg.mjs - 0.5.28 first-prompt notice after an account switch (the `crossorg` command of artifact-hook.mjs, a UserPromptSubmit hook).
 *
 * Why: a session continued under the other org loses the thinking it did in the first one, and its first turn re-reads its whole context
 * uncached (about 126k to 198k tokens). Sonnet sessions show a notice for it; Opus sessions show nothing. Decision (logged): warn once, do not
 * block by default (`config crossOrg.prompt warn|block|off`).
 *
 * One session is warned for one switch at most. The warning is due only when ALL of these hold:
 *   - the session's last assistant record before this prompt is older than the newest switch in switch-history.json;
 *   - the history says the account loaded at that record's time differs from the account loaded now (no entry that early: unknown, no warning);
 *   - no compact boundary follows that record (a compacted context no longer holds the other org's thinking).
 * accounts/crossorg-<16 hex of sha256("<session id>:<switch ms>")>.json = {v:1, sw, d:'warned'|'blocked'|'none', at} is created exclusively (flag wx), so
 * two prompts of one session cannot both be told; 'none' remembers a session that is not due, so every later prompt costs one history read and one stat.
 * Block mode: the first prompt gets {decision:'block', reason}, the marker then exists, and the second try passes.
 *
 * Fast: only the transcript tail is read (checkpoint.mjs tailFacts: type, timestamp, usage numbers and compact markers, never message text).
 * switch-history.json is only read. Any error: no output.
 */

import { readFileSync, mkdirSync, writeFileSync, statSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { emailOf } from '../artifacts.mjs';

/** Markers older than this are removed (one is made per session per switch; a switch older than a month has no session worth warning). */
export const MARKER_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

/** Remove crossorg-*.json markers older than MARKER_MAX_AGE_MS. Called only when a new marker is made (once per session per switch), never on a prompt that is already decided. Never throws. */
export function pruneMarkers(acc, now = Date.now()) {
  try {
    for (const f of readdirSync(acc)) {
      if (!/^crossorg-[0-9a-f]{16}\.json$/.test(f)) continue;
      try { const p = join(acc, f); if (now - statSync(p).mtimeMs > MARKER_MAX_AGE_MS) unlinkSync(p); } catch { /* gone or locked */ }
    }
  } catch { /* no folder */ }
}

export const crossOrgMarkerFile = (acc, sid, sw) => join(acc, `crossorg-${createHash('sha256').update(`${sid}:${sw}`).digest('hex').slice(0, 16)}.json`);

/** switch-history.json as [{at (ms), acct (lower case)}], oldest first. Read only; [] when missing or unreadable. */
export function readHistory(acc) {
  try {
    const raw = JSON.parse(readFileSync(join(acc, 'switch-history.json'), 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw
      .map((e) => ({ at: typeof e?.at === 'number' ? e.at : Date.parse(e?.at), acct: typeof e?.acct === 'string' ? e.acct.toLowerCase() : '' }))
      .filter((e) => Number.isFinite(e.at) && e.acct)
      .sort((a, b) => a.at - b.at);
  } catch { return []; }
}

/**
 * Pure decision. hist: readHistory(); t: tailFacts() ({lastAssistantAt, compactAfter, ctxTokens}).
 * @returns {{sw:number, from:string, to:string}|null} null when no warning is due.
 */
export function decide(hist, t) {
  if (!Array.isArray(hist) || hist.length < 2 || !t || !Number.isFinite(t.lastAssistantAt)) return null;
  const last = hist[hist.length - 1];
  const sw = last.at;
  if (!(t.lastAssistantAt < sw - DETECT_LAG_MS)) return null;
  if (t.compactAfter) return null;
  let prior = null;
  for (const e of hist) { if (e.at <= t.lastAssistantAt) prior = e; else break; }
  if (!prior || prior.acct === last.acct) return null;
  return { sw, from: prior.acct, to: last.acct };
}

/** switch-history.json stamps the waiter's detection of a sign-in (30 s poll), later than the sign-in itself: a turn that ended within this of the recorded switch is not counted as before it. */
export const DETECT_LAG_MS = 3 * 60 * 1000;

const p2 = (n) => String(n).padStart(2, '0');
/** Local time, like 2026-12-06 10:47. */
export const localTime = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`; };

/** The two texts: user (short) and model (the same facts, plus the checkpoint files when a newer marker exists). */
export function buildTexts({ from, sw, ctxTokens, emails, marker }) {
  const who = emailOf(emails, from) ?? `account ${from.slice(0, 8)}`;
  const when = localTime(sw);
  const k = Number.isFinite(ctxTokens) && ctxTokens > 0 ? Math.round(ctxTokens / 1000) : null;
  const reread = k ? `this turn re-reads about ${k}k tokens` : 'this turn re-reads its whole context';
  const user = `This session last ran on ${who} before the account switch at ${when}. Its earlier thinking is not carried over, and ${reread}.`;
  let model = `Account switch notice (session-sync): before the account switch at ${when} this session last ran on ${who}, a different account from the one signed in now. Its earlier thinking is not carried over to this account, and ${reread} because the prompt cache does not cross accounts. What it decided before the switch is in the conversation text; reasoning that was only in thinking blocks is gone.`;
  if (marker && marker.newer && marker.files?.length) {
    model += ` A checkpoint marker written after the session's last turn before the switch lists these files: ${marker.files.join(', ')}. Read them before continuing.`;
  } else if (marker && marker.newer) {
    model += ' A checkpoint marker written after the session\'s last turn before the switch exists but lists no files.';
  }
  return { user, model };
}

/**
 * The hook decision for one prompt. Returns the hook's stdout object, or null (nothing to say). Never throws.
 * o: { acc, sid, transcript, mode ('warn'|'block'), emails, home, now }
 */
export async function crossOrgCheck(o) {
  try {
    const { acc, sid, transcript, mode } = o;
    if (!sid || !transcript || (mode !== 'warn' && mode !== 'block')) return null;
    const hist = readHistory(acc);
    if (hist.length < 2) return null;
    const sw = hist[hist.length - 1].at;
    const markerFile = crossOrgMarkerFile(acc, sid, sw);
    try { statSync(markerFile); return null; } catch { /* not yet decided */ }
    const { tailFacts, readMarker } = await import('./checkpoint.mjs');
    const t = tailFacts(transcript);
    if (!t) return null;   // unreadable now: decide on a later prompt
    const d = decide(hist, t);
    const claim = (state) => {
      try {
        mkdirSync(acc, { recursive: true });
        writeFileSync(markerFile, JSON.stringify({ v: 1, sw, d: state, at: o.now ?? Date.now() }), { flag: 'wx' });
        pruneMarkers(acc, o.now ?? Date.now());
        return true;
      } catch { return false; }
    };
    if (!d) { claim('none'); return null; }
    if (!claim(mode === 'block' ? 'blocked' : 'warned')) return null;
    const marker = o.home ? readMarker(o.home, [sid], t.lastAssistantAt) : null;
    const text = buildTexts({ from: d.from, sw: d.sw, ctxTokens: t.ctxTokens, emails: o.emails, marker });
    if (mode === 'block') return { decision: 'block', reason: `${text.user} Send your message again to continue.` };
    return { systemMessage: text.user, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text.model } };
  } catch { return null; }
}
