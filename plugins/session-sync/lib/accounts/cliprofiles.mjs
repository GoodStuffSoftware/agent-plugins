/**
 * cliprofiles.mjs - 0.8.0: CLI profiles. Claude Code keeps one login per config folder, and CLAUDE_CONFIG_DIR points the CLI at another folder. The user signs a
 * second folder in as another account himself (`claude auth login` with CLAUDE_CONFIG_DIR set); session-sync registers that folder here and runs
 * `claude mcp add --web` with it, so a connector lands on the right claude.ai account while the app and the default CLI stay on another one.
 *
 *   accounts/cli-profiles.json  {v:1, profiles:[{dir, email, org8, acct, checkedAt}]}   written atomically under accounts/cli-profiles.lock
 *   accounts/web-adds.json      {v:1, adds:{"<acct8>:<name>": {acct, name, status: link|connected|timed-out|failed, link|null, at}}}
 *
 * The ONLY probe of a profile folder is `claude auth status --json` run with CLAUDE_CONFIG_DIR set (webadd.cliAccount keeps email, orgId, authMethod and nothing
 * else). No file inside a profile folder is ever opened; the folder itself is only checked to exist. `claude auth login`, `logout` and `mcp login` are never run.
 */

import { mkdirSync, readFileSync, writeFileSync, unlinkSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { accPath, readJson, writeJsonAtomic, sleepSync, lockBusy, releaseLockFile } from './state.mjs';
import { pidAlive } from '../lock.mjs';

const lower = (s) => String(s ?? '').toLowerCase();
const id8 = (s) => (s ? String(s).slice(0, 8) : null);

export const profilesFile = (ctx) => accPath(ctx, 'cli-profiles.json');
export const webAddsFile = (ctx) => accPath(ctx, 'web-adds.json');
/** A link a person has not used in this long is not handed out any more (the CLI itself polls for 10 minutes). */
export const LINK_FRESH_MS = 15 * 60 * 1000;
export const LOCK_TTL_MS = 30_000;
export const LOCK_WAIT_MS = 2_000;

/** One path as it is compared: absolute, resolved, no trailing separator, lower case on Windows. */
export const sameDir = (a, b) => { const n = (x) => { const r = resolve(String(x)); return process.platform === 'win32' ? r.toLowerCase() : r; }; return n(a) === n(b); };

const lockDepth = new Map();
/**
 * Run fn (a read-modify-write of one state file) while holding `<file>.lock`: created exclusively, holding pid and time, taken over when its owner is gone or it
 * is older than 30 s; waited out for up to 2 s, then fn runs unlocked rather than failing. Re-entrant within one process (same shape as the comment relay's lock).
 */
export function withFileLock(lockFile, fn, { waitMs = LOCK_WAIT_MS, ttlMs = LOCK_TTL_MS } = {}) {
  if ((lockDepth.get(lockFile) ?? 0) > 0) return fn();
  let held = false;
  try { mkdirSync(dirname(lockFile), { recursive: true }); } catch { /* the create below reports it */ }
  for (let waited = 0; ; waited += 25) {
    try { writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' }); held = true; break; } catch (e) {
      if (!lockBusy(e)) break;   // EEXIST, or on Windows EPERM/EACCES/EBUSY while the owner's delete is pending: held, wait. Any other code: this folder cannot hold a lock.
    }
    try {
      const raw = readFileSync(lockFile, 'utf8');
      const cur = JSON.parse(raw);
      if (!pidAlive(cur?.pid) || Date.now() - (cur?.at || 0) > ttlMs) {
        try { if (readFileSync(lockFile, 'utf8') === raw) unlinkSync(lockFile); } catch { /* another writer took it over first */ }
        if (waited >= waitMs) break;   // a stale lock that cannot be removed must not spin forever: the bound counts every pass
        continue;
      }
    } catch { try { if (Date.now() - statSync(lockFile).mtimeMs > ttlMs) unlinkSync(lockFile); } catch { /* being written, or gone */ } }
    if (waited >= waitMs) break;
    sleepSync(25);
  }
  lockDepth.set(lockFile, 1);
  try { return fn(); } finally {
    lockDepth.delete(lockFile);
    if (held) releaseLockFile(lockFile);
  }
}

/* ------------------------------------------------------------------ the registry */

export function readProfiles(ctx) {
  const j = readJson(profilesFile(ctx), null);
  const profiles = [];
  if (j && j.v === 1 && Array.isArray(j.profiles)) {
    for (const p of j.profiles) {
      if (!p || typeof p.dir !== 'string' || !p.dir || !isAbsolute(p.dir)) continue;
      profiles.push({ dir: p.dir, email: typeof p.email === 'string' ? p.email : null, org8: typeof p.org8 === 'string' ? p.org8.slice(0, 8) : null, acct: typeof p.acct === 'string' ? p.acct : null, checkedAt: Number.isFinite(p.checkedAt) ? p.checkedAt : 0 });
    }
  }
  return { v: 1, profiles };
}
const writeProfiles = (ctx, reg) => writeJsonAtomic(profilesFile(ctx), { v: 1, profiles: reg.profiles });
export const withProfilesLock = (ctx, fn) => withFileLock(accPath(ctx, 'cli-profiles.lock'), fn);

/**
 * The account a login belongs to: a known account (a key of the captured connector sets, or a folder of the store) whose org is the login's org, else the one the
 * configured emails (artifactShare.emails: acct prefix -> email) name for the login's email. { ok, acct } or { ok:false, error }. `known` = full account ids.
 */
export function resolveAcct({ org8, email, known = [], orgOf = () => null, emails = {} }) {
  const accts = [...new Set(known.map(lower))];
  const byOrg = org8 ? accts.filter((a) => id8(lower(orgOf(a) ?? '')) === lower(org8)) : [];
  const mail = email ? Object.entries(emails ?? {}).filter(([, v]) => lower(v) === lower(email)).map(([k]) => lower(k)) : [];
  const byMail = accts.filter((a) => mail.some((k) => a.startsWith(k)));
  let cands = byOrg;
  if (cands.length > 1 && byMail.length) cands = cands.filter((a) => byMail.includes(a));
  if (!cands.length) cands = byMail;
  if (cands.length === 1) return { ok: true, acct: cands[0] };
  if (cands.length > 1) return { ok: false, error: `the login (${email ?? 'no email'}, org ${org8 ?? '?'}) matches more than one known account (${cands.map(id8).join(', ')}); set artifactShare.email for it` };
  return { ok: false, error: `the login (${email ?? 'no email'}, org ${org8 ?? '?'}) matches no account session-sync knows: not by org (captured connector sets) and not by a configured email (config artifactShare.email <acct> <email>)` };
}

/**
 * Check one folder: `claude auth status --json` with CLAUDE_CONFIG_DIR=dir and nothing else. Refuses a folder that is not signed in, is not a claude.ai
 * sign-in, reports no org, or belongs to no known account. { ok, email, org8, acct } or { ok:false, error }.
 * deps: { cliAccount(o) (webadd.cliAccount), known, orgOf, emails, claude, claudePath }
 */
export async function inspectProfile(dir, deps) {
  let st; try { st = statSync(dir); } catch { return { ok: false, error: `${dir} does not exist; sign it in first: set CLAUDE_CONFIG_DIR to it, then run \`claude auth login\`` }; }
  if (!st.isDirectory()) return { ok: false, error: `${dir} is not a folder` };
  const c = await deps.cliAccount({ configDir: dir, claude: deps.claude, claudePath: deps.claudePath });
  if (!c.ok) return { ok: false, error: `no usable login in ${dir}: ${c.error}` };
  if (c.authMethod && lower(c.authMethod) !== 'claude.ai') return { ok: false, error: `the login in ${dir} is not a claude.ai sign-in (${c.authMethod}), so connectors would not load there` };
  if (!c.orgId) return { ok: false, error: `the login in ${dir} reported no org, so a link add cannot be checked against an account` };
  const a = resolveAcct({ org8: c.orgId.slice(0, 8), email: c.email, known: deps.known ?? [], orgOf: deps.orgOf, emails: deps.emails });
  if (!a.ok) return a;
  return { ok: true, email: c.email ?? null, org8: c.orgId.slice(0, 8), acct: a.acct };
}

/** Register (or refresh) a folder. { ok, profile } or { ok:false, error }. */
export async function addProfile(ctx, dir, deps) {
  if (!dir || !isAbsolute(String(dir))) return { ok: false, error: 'give the profile folder as an absolute path (for example C:\\Users\\you\\.claude-mike)' };
  const d = resolve(String(dir));
  const r = await inspectProfile(d, deps);
  if (!r.ok) return r;
  const profile = { dir: d, email: r.email, org8: r.org8, acct: r.acct, checkedAt: ctx.now() };
  withProfilesLock(ctx, () => {
    const reg = readProfiles(ctx);
    reg.profiles = [...reg.profiles.filter((p) => !sameDir(p.dir, d)), profile].sort((a, b) => (a.dir < b.dir ? -1 : 1));
    writeProfiles(ctx, reg);
  });
  return { ok: true, profile };
}

export function removeProfile(ctx, dir) {
  return withProfilesLock(ctx, () => {
    const reg = readProfiles(ctx);
    const n = reg.profiles.length;
    reg.profiles = reg.profiles.filter((p) => !sameDir(p.dir, dir));
    if (reg.profiles.length !== n) writeProfiles(ctx, reg);
    return { ok: true, removed: reg.profiles.length !== n };
  });
}

/** Re-check every registered folder live, record the result (email, org, account, time) and report each: [{dir, ok, error|null, profile}]. A folder that fails stays registered. */
export async function checkProfiles(ctx, deps) {
  const reg = readProfiles(ctx);
  const rows = [];
  for (const p of reg.profiles) {
    const r = await inspectProfile(p.dir, deps);
    rows.push({ dir: p.dir, ok: r.ok, error: r.ok ? null : r.error, profile: r.ok ? { ...p, email: r.email, org8: r.org8, acct: r.acct, checkedAt: ctx.now() } : p });
  }
  withProfilesLock(ctx, () => {
    const cur = readProfiles(ctx);
    cur.profiles = cur.profiles.map((p) => rows.find((r) => sameDir(r.dir, p.dir))?.profile ?? p);
    writeProfiles(ctx, cur);
  });
  return rows;
}

/**
 * One `claude` child per config folder at a time, across processes: an exclusive claim file per folder (pid and time). A claim whose owner is gone, or that is
 * older than `ttlMs`, is taken over. { ok:true, release() } or { ok:false, error }. (A run in this process is sequential already; this guards a second run.)
 */
export function claimProfileRun(ctx, dir, { ttlMs = 12 * 60 * 1000 } = {}) {
  const file = accPath(ctx, `web-run-${createHash('sha1').update(isAbsolute(String(dir)) ? (process.platform === 'win32' ? resolve(String(dir)).toLowerCase() : resolve(String(dir))) : String(dir)).digest('hex').slice(0, 10)}.lock`);
  try { mkdirSync(dirname(file), { recursive: true }); } catch { /* the write below reports it */ }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, at: ctx.now() }), { flag: 'wx' });
      return { ok: true,
        /** Refresh the claim's time (before each item of a long run) so a live owner is never taken over by the TTL. */
        touch: () => { try { if (JSON.parse(readFileSync(file, 'utf8')).pid === process.pid) writeFileSync(file, JSON.stringify({ pid: process.pid, at: ctx.now() })); } catch { /* gone */ } },
        release: () => { try { if (JSON.parse(readFileSync(file, 'utf8')).pid === process.pid) unlinkSync(file); } catch { /* gone */ } } };
    } catch (e) {
      if (e.code !== 'EEXIST') return { ok: false, error: `could not claim ${dir}: ${e.code ?? e.message}` };
    }
    try {
      const raw = readFileSync(file, 'utf8');
      const cur = JSON.parse(raw);
      if (pidAlive(cur?.pid) && ctx.now() - (cur?.at || 0) < ttlMs) return { ok: false, error: `another connector add is already running with ${dir} (pid ${cur.pid}); two claude children never share one config folder` };
      try { if (readFileSync(file, 'utf8') === raw) unlinkSync(file); } catch { /* taken over first by another run */ }
    } catch { try { unlinkSync(file); } catch { /* gone */ } }
  }
  return { ok: false, error: `could not claim ${dir}: the claim file kept changing` };
}

/* ------------------------------------------------------------------ the link hand-off (web-adds.json) */

const STATUSES = new Set(['link', 'connected', 'timed-out', 'failed']);
const addKey = (acct, name) => `${id8(lower(acct))}:${name}`;

export function readWebAdds(ctx) {
  const j = readJson(webAddsFile(ctx), null);
  const adds = {};
  if (j && j.v === 1 && j.adds && typeof j.adds === 'object') {
    for (const [k, e] of Object.entries(j.adds)) {
      if (!e || typeof e.name !== 'string' || typeof e.acct !== 'string' || !STATUSES.has(e.status)) continue;
      adds[k] = { acct: e.acct, name: e.name, status: e.status, link: typeof e.link === 'string' && e.status === 'link' ? e.link : null, at: Number.isFinite(e.at) ? e.at : 0 };
    }
  }
  return { v: 1, adds };
}

/** Record one add's state. The link is kept only while status is 'link'; any other status clears it. */
export function recordWebAdd(ctx, { acct, name, status, link = null }) {
  return withFileLock(accPath(ctx, 'web-adds.lock'), () => {
    const reg = readWebAdds(ctx);
    reg.adds[addKey(acct, name)] = { acct: lower(acct), name, status, link: status === 'link' ? link : null, at: ctx.now() };
    const cut = ctx.now() - 24 * 3600 * 1000;
    for (const [k, e] of Object.entries(reg.adds)) if (e.status !== 'link' && e.at < cut) delete reg.adds[k];   // finished adds are history for a day
    writeJsonAtomic(webAddsFile(ctx), { v: 1, adds: reg.adds });
  });
}

/** The adds waiting on a person right now: status 'link', a link, fresh. [{acct, name, link, at}] sorted by key. Read only. */
export function pendingLinks(ctx, now = ctx.now()) {
  return Object.entries(readWebAdds(ctx).adds).filter(([, e]) => e.status === 'link' && e.link && now - e.at < LINK_FRESH_MS).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, e]) => ({ acct: e.acct, name: e.name, link: e.link, at: e.at }));
}
