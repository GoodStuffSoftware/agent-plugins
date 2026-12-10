/**
 * cliidentity-step.mjs - 0.9.4: the one place the waiter, the SessionStart hook and `accounts cli-identity` run the CLI identity module from.
 *
 *   identityStep(ctx, {align, alignEnabled, dryRun, configPath, log}) -> {capture, align|null}
 *     capture: captureDefault with linked = accountsOf(listFolders(ctx.store)); always runs.
 *     align:   only when `align` is asked AND `alignEnabled` (config cliIdentity.align) AND the app's signed-in account is known; the loaded account comes from
 *              readSignedIn(ctx.userData). Capture always runs first, so the block that is about to be replaced is kept.
 *   readAlignState(ctx) -> {at, status, acct, wrote} | null: the last align result (accounts/cli-identity-state.json), prefixes and codes only.
 *   lastAlignLine / identityReport: the `CLI identity:` line of `accounts status`.
 *
 * Nothing here returns, logs or stores a block field: codes and 8-character prefixes only. Never throws.
 */

import { accPath, readJson, writeJsonAtomic } from './state.mjs';
import { readSignedIn } from './appstate.mjs';
import { listFolders, accountsOf } from './folders.mjs';
import { captureDefault, align as alignDefault, status as identityStatus, storedList } from './cliidentity.mjs';

const lower = (s) => String(s ?? '').toLowerCase();
/** Align results the waiter tries again on later passes (a transient condition, never a settled one). */
export const ALIGN_RETRY_STATUSES = ['no-config', 'write-failed', 'verify-failed', 'locked', 'raced', 'error'];
export const stateFile = (ctx) => accPath(ctx, 'cli-identity-state.json');

export function readAlignState(ctx) {
  const j = readJson(stateFile(ctx), null);
  if (!j || typeof j.status !== 'string') return null;
  return { at: typeof j.at === 'string' ? j.at : null, status: j.status, acct: typeof j.acct === 'string' ? j.acct.slice(0, 8) : null, wrote: j.wrote === true,
    reason: typeof j.reason === 'string' && /^[a-z-]{1,24}$/.test(j.reason) ? j.reason : null };
}

export function linkedAccounts(ctx) {
  try { return ctx.store ? accountsOf(listFolders(ctx.store)) : []; } catch { return []; }
}

/** Run capture, then (when asked and allowed) align. `log(line)` gets `cli-identity: ...` lines (codes and prefixes). */
export function identityStep(ctx, { align = false, alignEnabled = true, dryRun = false, configPath, log = null, loadedAccount = undefined, alignOpts = {} } = {}) {
  const out = { capture: { status: 'error', acct: null }, align: null };
  const say = (l) => { try { log?.(`cli-identity: ${l}`); } catch { /* a logger never breaks the step */ } };
  const cfg = configPath ? { configPath } : {};
  try {
    out.capture = captureDefault(ctx, { ...cfg, linked: linkedAccounts(ctx) });
    if (!['unchanged', 'not-linked', 'no-block'].includes(out.capture.status)) say(`capture ${out.capture.status}${out.capture.acct ? ` acct ${out.capture.acct}` : ''}`);
  } catch { say('capture error'); }
  if (!align) return out;
  if (!alignEnabled) { out.align = { status: 'disabled', acct: null, wrote: false }; return out; }
  try {
    const loaded = loadedAccount !== undefined ? loadedAccount : readSignedIn(ctx.userData);
    if (!loaded) { out.align = { status: 'no-loaded-account', acct: null, wrote: false }; say('align skipped: the app account is unknown'); return out; }
    out.align = alignDefault(ctx, { loadedAccount: loaded, dryRun, ...cfg, ...alignOpts });
    say(`align ${out.align.status} acct ${out.align.acct ?? '-'}${dryRun ? ' (dry run)' : ''}`);
    const prev = dryRun ? null : readAlignState(ctx);
    // a second look at the same switch finds it done: keep the result that did the work
    if (!dryRun && !(out.align.status === 'already' && prev?.status === 'aligned' && prev.acct === out.align.acct)) {
      try { writeJsonAtomic(stateFile(ctx), { v: 1, at: new Date(ctx.now()).toISOString(), status: out.align.status, acct: out.align.acct, wrote: !!out.align.wrote, ...(out.align.reason ? { reason: out.align.reason } : {}) }); } catch { /* the report is optional */ }
    }
  } catch { out.align = { status: 'error', acct: null, wrote: false }; say('align error'); }
  return out;
}

/**
 * The status block: {current, matches: true|false|null, stored: [acct8], last: {at,status,acct,wrote}|null, configError, loaded}. `loaded` = the app's account prefix.
 * `matches`: the config's identity is the loaded account's; null when either is unknown.
 */
export function identityReport(ctx, { configPath, loadedAccount = undefined } = {}) {
  const loadedFull = lower(loadedAccount !== undefined ? loadedAccount : readSignedIn(ctx.userData));
  const loaded = loadedFull ? loadedFull.slice(0, 8) : null;
  const st = identityStatus(ctx, configPath ? { configPath } : {});
  return {
    current: st.current,
    loaded,
    matches: st.current && loaded ? st.current === loaded : null,
    stored: st.stored.map((s) => s.acct),
    last: readAlignState(ctx),
    configError: st.configError,
  };
}

/** Whether `acct` (full id or prefix) has a stored block. */
export function hasStoredBlock(ctx, acct) {
  const a = lower(acct).slice(0, 8);
  if (!/^[0-9a-f]{8}$/.test(a)) return false;
  try { return storedList(ctx).some((s) => s.acct === a); } catch { return false; }   // the store only: the real config is not read
}

/** The `CLI identity:` line of `accounts status` from identityReport(): prefixes and codes only. */
export function formatCliIdentity(r) {
  if (!r) return null;
  const cur = r.current
    ? `${r.current} (${r.matches === true ? 'matches the loaded account' : r.matches === false ? `differs from the loaded account ${r.loaded}` : 'loaded account unknown'})`
    : r.configError ? `unreadable (${r.configError})` : 'none';
  const stored = r.stored.length ? r.stored.join(', ') : 'none';
  const last = r.last ? `${r.last.status}${r.last.reason ? ` (${r.last.reason})` : ''}${r.last.acct ? ` for ${r.last.acct}` : ''}${r.last.at ? ` at ${r.last.at}` : ''}` : 'never';
  return `CLI identity: ${cur}; stored blocks: ${stored}; last align: ${last}.`;
}
