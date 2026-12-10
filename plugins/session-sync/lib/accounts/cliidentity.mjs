/**
 * cliidentity.mjs - 0.9.4: keep the CLI's cached identity in step with the desktop app's account.
 *
 * The CLI stamps every Remote Control link with the owner from the `oauthAccount` block of `~/.claude.json`. When the app is signed in to a different
 * account than that block, the CLI mints links it cannot confirm. session-sync therefore keeps one stored copy of each linked account's block and, at a switch,
 * writes the loaded account's block back. Mike approved exactly this on 2026-12-10: the `oauthAccount` key of `~/.claude.json`, read and written in code, never
 * printed, and nothing else in that file. Never `.credentials.json`, never a token or key field.
 *
 *   accounts/cli-identity/<accountUuid>.json   {v:1, accountUuid, capturedAt, source:'default-config'|'profile:<dir>', oauthAccount:{...}}   one account per file
 *
 * Rules the code keeps:
 *   - a block is stored only under the file of its OWN accountUuid; nothing is merged, copied between accounts, or built from parts;
 *   - every read of a config file parses it, takes the one `oauthAccount` key and drops the rest at once;
 *   - nothing returned or thrown from here carries a block field: results hold 8-character prefixes and status codes only (JSON.parse messages can quote the
 *     file, so no error text is ever passed on);
 *   - align writes only the `oauthAccount` key (every other key keeps its value), via a temp file in the same folder and a rename (to the resolved target of a
 *     symlinked config), after re-checking mtime, size and a hash of the bytes re-read, before EVERY rename attempt (the EPERM/EBUSY retries too); bounded retries,
 *     a wait for `.claude.json.lock`, and a read-back verify. No `.bak` is made (a copy would be one more place for the block to sit).
 *   - the CLI's own lock is waited for but NOT taken: the lock format of the Claude CLI (file or folder, stale rule, owner) is not documented and no fixture or
 *     observable artifact in this repo establishes it, so writing one could break the CLI's own locking. The residual window (a CLI that locks and reads the file
 *     after our last check and before our rename) is microseconds wide; the hash check plus the read-back verify narrow it, and a CLI write that lands after the read-back verify is not re-aligned until the next account change, session start or manual `align`.
 *   - temp files of our own writer older than a few minutes are swept from the config's folder at the start of an align (exact name pattern only).
 *
 * The config path is always injectable (`configPath`); the default is `~/.claude.json`.
 */

import { readFileSync, statSync, mkdirSync, openSync, writeSync, fsyncSync, closeSync, unlinkSync, readdirSync, existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { accPath, readJson, renameRetry, sleepSync, detectFormat, serializeJson, writeTextAtomic, sweepOurTmp } from './state.mjs';
import { readProfiles, sameDir, withFileLock } from './cliprofiles.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const lower = (s) => String(s ?? '').toLowerCase();
const id8 = (s) => (s ? lower(s).slice(0, 8) : null);

export const MAX_CONFIG_BYTES = 64 * 1024 * 1024;
export const ALIGN_TRIES = 4;
export const RACE_WAIT_MS = 150;
export const LOCK_STALE_MS = 15 * 1000;
export const LOCK_WAIT_MS = 1500;
export const STALE_TMP_MS = 5 * 60 * 1000;   // our own leftover temp copies of the config are swept after this

export const defaultConfigPath = () => join(homedir(), '.claude.json');
export const identityDir = (ctx) => accPath(ctx, 'cli-identity');
export const identityFile = (ctx, uuid) => join(identityDir(ctx), `${lower(uuid)}.json`);

/** A block is usable only when it is a plain object with a well-formed accountUuid. */
export function validBlock(b) {
  return !!b && typeof b === 'object' && !Array.isArray(b) && typeof b.accountUuid === 'string' && UUID_RE.test(lower(b.accountUuid));
}

/**
 * Read ONLY the `oauthAccount` key of a config file: parse, take that key, drop the rest. Returns {block} (block may be null: absent or not usable),
 * or {error:'missing'|'unreadable'|'too-large'|'unparseable'}. No text of the file leaves this function except the block.
 */
export function readOauthAccount(file) {
  let text;
  try {
    if (statSync(file).size > MAX_CONFIG_BYTES) return { error: 'too-large' };
    text = readFileSync(file, 'utf8');
  } catch (e) { return { error: e?.code === 'ENOENT' ? 'missing' : 'unreadable' }; }
  let obj;
  try { obj = JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text); } catch { return { error: 'unparseable' }; }
  text = '';
  const block = obj && typeof obj === 'object' && !Array.isArray(obj) ? obj.oauthAccount : null;
  obj = null;
  return { block: validBlock(block) ? block : null };
}

/** Write a small state file with no `.bak`, owner-only where the OS allows (0600), temp in the same folder, then rename. */
function writeStoreFile(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.session-sync-link-${randomBytes(6).toString('hex')}`);
  const fd = openSync(tmp, 'wx', 0o600);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  try { renameRetry(tmp, file); } catch (e) { try { unlinkSync(tmp); } catch { /* ignore */ } throw e; }
}

/** The stored record of one account, or null. Returns {block, capturedAt, source} (the block is for callers inside this module and align). */
export function readStored(ctx, uuid) {
  if (!UUID_RE.test(lower(uuid))) return null;
  const j = readJson(identityFile(ctx, uuid), null);
  if (!j || j.v !== 1 || !validBlock(j.oauthAccount) || lower(j.oauthAccount.accountUuid) !== lower(uuid) || lower(j.accountUuid) !== lower(uuid)) return null;
  return { block: j.oauthAccount, capturedAt: typeof j.capturedAt === 'string' ? j.capturedAt : null, source: typeof j.source === 'string' ? j.source : null };
}

/** Find the stored file for a full uuid, or for a unique prefix of at least 8 characters. Returns the full lowercase uuid or null. */
function resolveStoredUuid(ctx, acct) {
  const a = lower(acct);
  if (UUID_RE.test(a)) return a;
  if (!/^[0-9a-f-]{8,35}$/.test(a)) return null;
  let names = [];
  try { names = readdirSync(identityDir(ctx)); } catch { return null; }
  const hits = names.map((n) => n.replace(/\.json$/, '')).filter((n) => UUID_RE.test(n) && n.startsWith(a));
  return hits.length === 1 ? hits[0] : null;
}

/** Store `block` under its own accountUuid. Returns 'stored' (new), 'updated' (differed) or 'unchanged'. Only prefixes are ever the caller's to print. */
function storeBlock(ctx, block, source) {
  const uuid = lower(block.accountUuid);
  const file = identityFile(ctx, uuid);
  return withFileLock(accPath(ctx, 'cli-identity.lock'), () => {
    const cur = readStored(ctx, uuid);
    if (cur && isDeepStrictEqual(cur.block, block)) return 'unchanged';
    const rec = { v: 1, accountUuid: uuid, capturedAt: new Date(ctx.now()).toISOString(), source, oauthAccount: block };
    writeStoreFile(file, JSON.stringify(rec, null, 2));
    return cur ? 'updated' : 'stored';
  });
}

const belongsTo = (uuid, accts) => (accts ?? []).some((a) => a && lower(uuid).startsWith(lower(a)));

/**
 * Capture from the default config (`~/.claude.json`): store its `oauthAccount` under its own accountUuid when that account is linked.
 * `linked` = the linked account ids (full uuids or prefixes). Result: {status:'stored'|'updated'|'unchanged'|'not-linked'|'no-block'|'no-config', acct}.
 */
export function captureDefault(ctx, { configPath = defaultConfigPath(), linked = [] } = {}) {
  const r = readOauthAccount(configPath);
  if (r.error) return { status: 'no-config', reason: r.error, acct: null };
  if (!r.block) return { status: 'no-block', acct: null };
  const acct = id8(r.block.accountUuid);
  if (!belongsTo(r.block.accountUuid, linked)) return { status: 'not-linked', acct };
  try { return { status: storeBlock(ctx, r.block, 'default-config'), acct }; } catch { return { status: 'store-failed', acct }; }
}

/**
 * Capture from a registered CLI profile folder (`<dir>/.claude.json`). Hand-invoked only. The folder must be in cli-profiles.json with a recorded account,
 * and the block's accountUuid must start with that account; anything else is refused and nothing is stored.
 * Result: {status:'stored'|'updated'|'unchanged'|'not-registered'|'no-account'|'mismatch'|'no-block'|'no-config', acct, want}.
 */
export function captureProfile(ctx, dir, { configName = '.claude.json' } = {}) {
  const prof = readProfiles(ctx).profiles.find((p) => sameDir(p.dir, dir));
  if (!prof) return { status: 'not-registered', acct: null };
  const want = prof.acct ? lower(prof.acct) : null;
  // the registered id must be at least 8 hex characters and at most a uuid, so a short or hand-edited value cannot match any account
  if (!want || !/^[0-9a-f]{8}[0-9a-f-]{0,28}$/.test(want)) return { status: 'no-account', acct: null };
  const r = readOauthAccount(join(prof.dir, configName));
  if (r.error) return { status: 'no-config', reason: r.error, acct: want.slice(0, 8) };
  if (!r.block) return { status: 'no-block', acct: want.slice(0, 8) };
  if (!lower(r.block.accountUuid).startsWith(want)) return { status: 'mismatch', acct: want.slice(0, 8), found: id8(r.block.accountUuid) };
  try { return { status: storeBlock(ctx, r.block, `profile:${prof.dir}`), acct: want.slice(0, 8) }; } catch { return { status: 'store-failed', acct: want.slice(0, 8) }; }
}

const sig = (st) => `${st.mtimeMs}:${st.size}`;
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const resolveTarget = (p) => { try { return realpathSync(p); } catch { return p; } };

/** Wait (bounded) for a fresh `<config>.lock` (file or folder) to go away. True when it is clear or stale. */
function lockClear(lockPath, { waitMs, staleMs, sleep }) {
  for (let waited = 0; ; waited += 50) {
    let st;
    try { st = statSync(lockPath); } catch { return true; }
    if (Date.now() - st.mtimeMs > staleMs) return true;
    if (waited >= waitMs) return false;
    sleep(50);
  }
}

/**
 * Align `~/.claude.json`'s `oauthAccount` with the loaded app account's stored block. Writes only that key.
 * Result {status, acct, wrote} where status is one of:
 *   'aligned' (written and verified) | 'would-align' (dry run) | 'already' (already matches) | 'no-block' (nothing stored for this account: nothing written)
 *   | 'mismatch' (the stored block is not this account's: nothing written) | 'no-config' | 'locked' | 'raced' (the file kept changing) | 'write-failed' | 'verify-failed' | 'bad-account'.
 * A failure carries `reason`, a code only: missing | too-large | read-error | torn-parse | not-object | lock-held | changed | rename-failed | write-error | verify-mismatch.
 * The waiter retries no-config, write-failed, verify-failed, locked and raced on later passes (see cliidentity-step ALIGN_RETRY_STATUSES).
 */
export function align(ctx, { loadedAccount, dryRun = false, configPath = defaultConfigPath(), tries = ALIGN_TRIES, raceWaitMs = RACE_WAIT_MS, lockWaitMs = LOCK_WAIT_MS, lockStaleMs = LOCK_STALE_MS, sleep = sleepSync, beforeRename = null, rename = undefined } = {}) {
  const want = lower(loadedAccount);
  const acct = id8(want);
  if (!/^[0-9a-f-]{8,36}$/.test(want)) return { status: 'bad-account', acct: null, wrote: false };
  const uuid = resolveStoredUuid(ctx, want);
  const stored = uuid ? readStored(ctx, uuid) : null;
  if (!stored) return { status: 'no-block', acct, wrote: false };
  const block = stored.block;
  if (!lower(block.accountUuid).startsWith(want)) return { status: 'mismatch', acct, wrote: false };

  const target = resolveTarget(configPath);   // a symlinked config: read, lock-check and rename the real file, never replace the link
  if (!dryRun) { try { sweepOurTmp(dirname(target), ctx.now(), { maxAgeMs: STALE_TMP_MS }); } catch { /* best effort */ } }
  const differs = (cur) => !cur || lower(cur.accountUuid) !== lower(block.accountUuid) || (cur.organizationUuid ?? null) !== (block.organizationUuid ?? null);
  let last = 'raced'; let reason = 'changed';
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt > 0) sleep(raceWaitMs);
    if (!lockClear(`${target}.lock`, { waitMs: lockWaitMs, staleMs: lockStaleMs, sleep })) { last = 'locked'; reason = 'lock-held'; continue; }
    let st; let buf;
    try {
      st = statSync(target);
      if (st.size > MAX_CONFIG_BYTES) return { status: 'no-config', reason: 'too-large', acct, wrote: false };
      buf = readFileSync(target);
    } catch (e) {
      if (e?.code === 'ENOENT') return { status: 'no-config', reason: 'missing', acct, wrote: false };
      last = 'no-config'; reason = 'read-error'; continue;   // a CLI mid-rename can make the read fail for a moment: retry
    }
    let text = buf.toString('utf8');
    const before = sig(st); const digest = sha(buf);
    buf = null;
    let obj;
    try { obj = JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text); } catch { last = 'no-config'; reason = 'torn-parse'; continue; }   // a torn read: retry
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { status: 'no-config', reason: 'not-object', acct, wrote: false };
    if (!differs(validBlock(obj.oauthAccount) ? obj.oauthAccount : null)) return { status: 'already', acct, wrote: false };
    if (dryRun) return { status: 'would-align', acct, wrote: false };
    const next = serializeJson({ ...obj, oauthAccount: block }, detectFormat(text));
    obj = null; text = '';
    try {
      writeTextAtomic(target, next, {
        guardEachRename: true, sleep, ...(rename ? { rename } : {}),
        // runs before EVERY rename attempt, the EPERM/EBUSY retries included: the file must still be the bytes we read
        guard: () => {
          beforeRename?.(attempt);   // test seam: a CLI writing the file between our read and our rename
          if (existsSync(`${target}.lock`) && !lockClear(`${target}.lock`, { waitMs: 0, staleMs: lockStaleMs, sleep })) throw Object.assign(new Error('locked'), { code: 'ALIGN_LOCKED' });
          let now; try { now = statSync(target); } catch { throw Object.assign(new Error('gone'), { code: 'ALIGN_RACED' }); }
          if (sig(now) !== before) throw Object.assign(new Error('changed'), { code: 'ALIGN_RACED' });
          let again; try { again = readFileSync(target); } catch { throw Object.assign(new Error('unreadable'), { code: 'ALIGN_RACED' }); }
          if (sha(again) !== digest) throw Object.assign(new Error('changed'), { code: 'ALIGN_RACED' });
        },
      });
    } catch (e) {
      if (e?.code === 'ALIGN_RACED') { last = 'raced'; reason = 'changed'; continue; }
      if (e?.code === 'ALIGN_LOCKED') { last = 'locked'; reason = 'lock-held'; continue; }
      return { status: 'write-failed', reason: ['EPERM', 'EBUSY', 'EACCES'].includes(e?.code) ? 'rename-failed' : 'write-error', acct, wrote: false };
    }
    const v = readOauthAccount(target);
    if (v.block && isDeepStrictEqual(v.block, block)) return { status: 'aligned', acct, wrote: true };
    return { status: 'verify-failed', reason: 'verify-mismatch', acct, wrote: true };
  }
  return { status: last, reason, acct, wrote: false };
}

/** What the store holds, as prefixes only: [{acct, source, capturedAt}]. Reads the store folder alone, never a config file. */
export function storedList(ctx) {
  let names = [];
  try { names = readdirSync(identityDir(ctx)); } catch { /* none stored */ }
  const stored = [];
  for (const n of names.sort()) {
    const u = n.replace(/\.json$/, '');
    if (!UUID_RE.test(u)) continue;
    const s = readStored(ctx, u);
    if (s) stored.push({ acct: u.slice(0, 8), source: (s.source ?? '').startsWith('profile:') ? 'profile' : (s.source ?? null), capturedAt: s.capturedAt });
  }
  return stored;
}

/**
 * What is stored and where the config stands, as prefixes only: {stored:[{acct, source, capturedAt}], current: acct8|null, configError: code|null}.
 * `source` is 'default-config' or 'profile' (the folder is not repeated).
 */
export function status(ctx, { configPath = defaultConfigPath() } = {}) {
  const stored = storedList(ctx);
  const r = readOauthAccount(configPath);
  return { stored, current: r.block ? id8(r.block.accountUuid) : null, configError: r.error ?? null };
}
