/**
 * identity-pending.mjs - 0.9.7: the conversations the identity pass skipped because their CLI was running (or the file was written a moment ago).
 *
 * The pass (switch-time or `accounts rc-identity --apply`) never rewrites a transcript whose CLI is live. Each skipped file is recorded here, in its own
 * file in the accounts folder (accounts/rc-identity-pending.json; never state.json or switch-history.json), so the waiter can fix it soon after that CLI
 * exits (transcript-identity.mjs servePending) instead of at the next account switch.
 *
 * File shape: { v: 1, entries: [{ file, cli (full id, lower case), acct, org (the target when recorded), at (ms, last time a pass skipped it), days (the
 * pass's day window), tries, retryAt }] }. Keyed by `file`. An entry is dropped when a pass fixes the file or finds nothing to change, when the file is
 * gone, or when it is older than its day window. Ids in any output are 8-character prefixes (the callers print them); nothing here prints.
 *
 * Imports only state.mjs (it keeps its own day constant, so it does not pull in rcrestore.mjs): transcript-identity.mjs (which records and serves) imports this module, not the other way round.
 */
import { unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { accPath, readJson, writeJsonAtomic } from './state.mjs';

const DAY_MS = 24 * 3600 * 1000;
const lc = (s) => String(s ?? '').toLowerCase();

export const pendingFile = (ctx) => accPath(ctx, 'rc-identity-pending.json');

/** The entries on file, validated (a damaged entry is skipped, a damaged file is an empty list). Never throws. */
export function readPending(ctx) {
  const j = readJson(pendingFile(ctx), null);
  const out = [];
  if (!j || typeof j !== 'object' || !Array.isArray(j.entries)) return out;
  const num = (v, d) => (Number.isFinite(v) ? v : d);
  for (const e of j.entries) {
    if (!e || typeof e.file !== 'string' || !e.file || !Number.isFinite(e.at)) continue;
    out.push({ file: e.file, cli: lc(e.cli), acct: lc(e.acct), org: lc(e.org), at: e.at, days: num(e.days, 30), tries: num(e.tries, 0), retryAt: num(e.retryAt, 0) });
  }
  return out;
}

/** Write the list (an empty list removes the file). Returns false when it could not be written. */
export function writePending(ctx, entries) {
  try {
    if (!entries.length) { try { unlinkSync(pendingFile(ctx)); } catch { /* none */ } return true; }
    writeJsonAtomic(pendingFile(ctx), { v: 1, entries });
    return true;
  } catch { return false; }
}

/** The same file on disk, whatever the separators or (on Windows) the case. */
const sameFile = (a, b) => { const n = (x) => { const r = resolve(String(x)); return process.platform === 'win32' ? r.toLowerCase() : r; }; return n(a) === n(b); };

/** 0.9.7: a repair that fixed (or found nothing to change in) one transcript drops its own entry, so the status count does not lag. Never throws. */
export function dropPending(ctx, file) {
  try {
    const cur = readPending(ctx);
    const keep = cur.filter((e) => !sameFile(e.file, file));
    if (keep.length === cur.length) return false;
    return writePending(ctx, keep);
  } catch { return false; }
}

/** An entry is expired once its pass's day window has gone by since a pass last skipped it. */
export const pendingExpired = (e, now) => now - e.at > e.days * DAY_MS;

/** How many conversations wait for their CLI to close (expired entries are not counted). Never throws. */
export function pendingCount(ctx, now) {
  try { return readPending(ctx).filter((e) => !pendingExpired(e, now)).length; } catch { return 0; }
}

/**
 * Apply one pass's outcome to the list (pure; the caller writes it).
 * @param {object[]} entries  the list read from the file
 * @param {{skipped: {file, cli, acct, org}[], settled: string[], now: number, days: number}} d
 *   skipped: files the pass skipped as refused-live / refused-recent (added, or refreshed when already listed)
 *   settled: files the pass fixed or found with nothing to change (dropped)
 * @returns {{entries: object[], added: number, dropped: number, expired: number}}
 */
export function applyPassToPending(entries, d) {
  const byFile = new Map(entries.map((e) => [e.file, e]));
  let added = 0; let dropped = 0; let expired = 0;
  for (const f of d.settled ?? []) if (byFile.delete(f)) dropped++;
  for (const s of d.skipped ?? []) {
    const cur = byFile.get(s.file);
    if (!cur) added++;
    byFile.set(s.file, { file: s.file, cli: lc(s.cli), acct: lc(s.acct), org: lc(s.org), at: d.now, days: d.days, tries: 0, retryAt: 0 });
  }
  for (const [f, e] of [...byFile]) if (pendingExpired(e, d.now)) { byFile.delete(f); expired++; }
  return { entries: [...byFile.values()], added, dropped, expired };
}
