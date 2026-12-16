/**
 * pluginmirror.mjs - 0.5.27: plugin installs and updates take effect on every desktop account at once.
 *
 * The desktop app keeps its own copy of each claude.ai plugin per account (`<userData>/rpm/<acct>/<org>/plugin_<id>/`, listed in that
 * folder's `manifest.json`) and loads it in place of the CLI install (`~/.claude/plugins/installed_plugins.json`). The app re-syncs
 * those copies about hourly, so an account lags behind `claude plugin update` by up to an hour. This module mirrors the CLI install
 * into every lagging copy. Design note: README "Plugin mirror (0.5.27)".
 *
 *   readRpm(ctx) / readCliInstalls(home)   the two sides, read only
 *   planPlugins(ctx, o)                    per account and plugin: rpm version, CLI version, state; plus the cross-account gaps
 *   runMirror(ctx, o)                      mirror every `behind` copy (dry run: only say so)
 *   restorePlugin(ctx, name, o)            undo the last mirror of a plugin (per account), and hold it until the CLI install moves on
 *   createMirrorWatch(ctx, o)              the waiter's tick: re-mirror when an hourly re-sync brought an older copy back
 *   pluginsCommand(ctx, args, deps)        `accounts plugins [--json]`, `... mirror [--dry-run]`, `... restore <plugin> [--account <id>]`
 *
 * Safety: only a copy whose manifest entry matches a CLI install by plugin name (and the CLI marketplace where it can) and whose version is
 * OLDER is touched; never a downgrade, never an equal or newer copy, never manifest.json or any app config. The new copy is built in a
 * temp sibling and verified before it replaces the old one by renames; a copy a running process holds (EBUSY, EPERM, EACCES) is left
 * whole and retried later. `.in_use` and any other app-owned dotfile are carried over. The replaced copy is kept (the last one per plugin
 * per account) under `<acc>/plugin-backups/`. One build-and-swap at a time, across processes (0.11.0): `<acc>/plugin-mirror.lock` (takeMirrorLock); a second
 * caller does not wait and reports `busy`.
 */

import { existsSync, readdirSync, readFileSync, mkdirSync, cpSync, rmSync, renameSync, statSync, appendFileSync, writeFileSync, unlinkSync, openSync, writeSync, closeSync, linkSync } from 'node:fs';
import { join, dirname, resolve, relative, sep, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { accPath, readJson, writeJsonAtomic, lockBusy, releaseLockFile } from './state.mjs';
import { pidAlive } from '../lock.mjs';
import { compareVersions } from './version.mjs';
import { readSets } from './connsets.mjs';
import { loadConfig, PLUGIN_MIRROR_DEFAULTS, pluginMirrorSettings } from '../config.mjs';

const SELF_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));

export { PLUGIN_MIRROR_DEFAULTS, pluginMirrorSettings };

/** Top-level names of the CLI install that are the CLI's own bookkeeping, never part of the plugin. */
const SOURCE_SKIP = new Set(['.in_use', '.orphaned_at']);
/** Top-level dotfiles that belong to a plugin; any other top-level dotfile of an rpm copy is the app's (`.in_use`, ...) and is carried over. */
const PLUGIN_DOTS = new Set(['.claude-plugin', '.mcp.json', '.lsp.json', '.gitignore', '.gitattributes', '.github', '.npmrc', '.npmignore', '.editorconfig']);
const LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const MIN_GAP_MS = 60 * 1000;           // the waiter looks at most this often
const LOCK_RETRY_MS = 5 * 60 * 1000;    // a copy that was locked is tried again after this
const LOG_CAP = 512 * 1024;
/** A mirror lock older than this is a dead run's, whatever its pid says (a build and swap of one plugin takes seconds). */
export const MIRROR_LOCK_STALE_MS = 10 * 60 * 1000;
/** An empty or unreadable lock file older than this is a dead run's. */
export const MIRROR_LOCK_EMPTY_MS = 30 * 1000;

const id8 = (s) => (s ? String(s).slice(0, 8) : null);
const subdirs = (d) => { try { return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };
const pluginJson = (root) => readJson(join(root, '.claude-plugin', 'plugin.json'), null);
const SAFE_ID = /^plugin_[A-Za-z0-9]+$/;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const insideDir = (parent, child) => { const r = relative(resolve(parent), resolve(child)); return r !== '' && !r.startsWith('..') && !r.includes(':') && !r.startsWith(sep); };

/* ------------------------------------------------------------------ reading */

/**
 * The app's copies: [{acct, org, id, name, marketplace, kind, dir, exists, version}] per manifest entry, accounts that have a manifest only.
 * A manifest entry with an unsafe id or name is ignored (its folder name is joined into a path).
 */
export function readRpm(ctx) {
  const out = [];
  if (!ctx.userData) return out;
  const rpm = join(ctx.userData, 'rpm');
  for (const acct of subdirs(rpm)) {
    for (const org of subdirs(join(rpm, acct))) {
      const manifest = readJson(join(rpm, acct, org, 'manifest.json'), null);
      if (!manifest || !Array.isArray(manifest.plugins)) continue;
      out.push({ acct, org, marker: true });
      for (const p of manifest.plugins) {
        if (!p || !SAFE_ID.test(String(p.id ?? '')) || !SAFE_NAME.test(String(p.name ?? ''))) continue;
        const dir = join(rpm, acct, org, p.id);
        const meta = existsSync(dir) ? pluginJson(dir) : null;
        out.push({
          acct, org, id: p.id, name: p.name, marketplace: p.marketplaceName ?? null, kind: p.marketplaceKind ?? null, dir,
          exists: existsSync(dir), version: meta?.version ? String(meta.version) : null, metaName: meta?.name ?? null,
        });
      }
    }
  }
  return out;
}

/**
 * The CLI installs: Map plugin name -> [{marketplace, scope, version, path}] (an entry whose folder or plugin.json is missing is left out;
 * the version is the one in the folder's plugin.json, the list's own number only when that has none).
 */
export function readCliInstalls(home) {
  const out = new Map();
  const inst = readJson(join(home, '.claude', 'plugins', 'installed_plugins.json'), null);
  if (!inst || typeof inst.plugins !== 'object' || !inst.plugins) return out;
  for (const [key, entries] of Object.entries(inst.plugins)) {
    const at = key.lastIndexOf('@');
    const name = at > 0 ? key.slice(0, at) : key;
    const marketplace = at > 0 ? key.slice(at + 1) : null;
    for (const e of Array.isArray(entries) ? entries : []) {
      if (!e?.installPath) continue;
      const path = resolve(String(e.installPath));
      const meta = existsSync(path) ? pluginJson(path) : null;
      if (!meta || meta.name !== name) continue;
      const version = String(meta.version ?? e.version ?? '') || null;
      if (!out.has(name)) out.set(name, []);
      out.get(name).push({ marketplace, scope: e.scope ?? null, version, path });
    }
  }
  return out;
}

/** The marketplaces the CLI knows and the plugin names each offers: Map marketplace -> Set(names). (What `claude plugin marketplace list` shows, read from its files.) */
export function readCliMarketplaces(home) {
  const out = new Map();
  const known = readJson(join(home, '.claude', 'plugins', 'known_marketplaces.json'), null);
  if (!known || typeof known !== 'object') return out;
  for (const [mp, v] of Object.entries(known)) {
    const loc = v?.installLocation ? String(v.installLocation) : join(home, '.claude', 'plugins', 'marketplaces', mp);
    const m = readJson(join(loc, '.claude-plugin', 'marketplace.json'), null);
    if (m && Array.isArray(m.plugins)) out.set(mp, new Set(m.plugins.map((p) => p?.name).filter((n) => typeof n === 'string')));
  }
  return out;
}

/**
 * Which CLI install stands for an rpm copy: the entries of that plugin name, those from the same marketplace when there are any, user
 * scope before project scope, then the highest version. `match` says how it was found (`marketplace` or `name`).
 */
export function pickCli(list, marketplace) {
  if (!list?.length) return null;
  const exact = list.filter((e) => e.marketplace === marketplace);
  let pool = exact.length ? exact : list;
  const user = pool.filter((e) => e.scope === 'user');
  if (user.length) pool = user;
  let best = null;
  for (const e of pool) if (!best || (compareVersions(e.version, best.version) ?? -1) > 0) best = e;
  return best ? { ...best, match: exact.length ? 'marketplace' : 'name' } : null;
}

/* ------------------------------------------------------------------ holds (after a restore) */

const holdsFile = (ctx) => accPath(ctx, 'plugin-backups', 'holds.json');
const readHolds = (ctx) => readJson(holdsFile(ctx), {}) ?? {};
const holdKey = (acct, name) => `${acct}/${name}`;

/* ------------------------------------------------------------------ plan */

const inScope = (row, settings) => row.kind === 'account_marketplace' || settings.catalog === true;

/** The state of one rpm copy against its CLI install. */
export function rowState(row, cli, settings, holds = {}) {
  if (!row.exists) return 'missing-dir';
  if (!cli) return 'no-cli';
  const order = compareVersions(row.version, cli.version);
  if (order === null) return 'unknown-version';
  if (order > 0) return 'ahead';
  if (order === 0) return 'current';
  if (!inScope(row, settings)) return 'catalog-skip';
  const held = holds[holdKey(row.acct, row.name)];
  if (held && (compareVersions(cli.version, held) ?? 1) <= 0) return 'held';
  return 'behind';
}

/**
 * Cross-account gaps: a plugin in one account's manifest and not in another's. How each closes without a claude.ai change:
 * `cli-install` (no rpm copy there and a CLI install exists: that account already loads the CLI install), `cli-marketplace` (print
 * `claude plugin install <name>@<marketplace>`), else `claude-ai` (an account change: it needs the owner's yes). Commands are printed, never run.
 */
export function computeGaps(accounts, cliMap, marketplaces, emails = {}, connectors = {}) {
  const gaps = [];
  const names = [...new Set(accounts.flatMap((a) => a.plugins.map((p) => p.name)))].sort();
  for (const name of names) {
    const have = accounts.filter((a) => a.plugins.some((p) => p.name === name));
    const src = have[0].plugins.find((p) => p.name === name);
    for (const a of accounts) {
      if (a.plugins.some((p) => p.name === name)) continue;
      const gap = { plugin: name, missingIn: a.acct, org: a.org, haveIn: have.map((h) => h.acct), marketplace: src.marketplace, kind: src.kind };
      const cli = pickCli(cliMap.get(name), src.marketplace);
      if (cli) {
        Object.assign(gap, { closes: 'cli-install', cliVersion: cli.version, text: `no copy in this account: it loads the CLI install (${cli.version ?? 'unknown version'})` });
      } else {
        const offered = [...marketplaces.entries()].filter(([, names2]) => names2.has(name)).map(([mp]) => mp);
        const mp = offered.includes(src.marketplace) ? src.marketplace : offered[0];
        if (mp) Object.assign(gap, { closes: 'cli-marketplace', command: `claude plugin install ${name}@${mp}`, text: `run: claude plugin install ${name}@${mp}` });
        else {
          const email = emailFor(emails, a.acct);
          Object.assign(gap, { closes: 'claude-ai', needsApproval: true, email, text: `add it on claude.ai for ${email ?? id8(a.acct)} (an account change: needs the owner's yes)` });
        }
      }
      advise(gap, src, cli, connectorsOf(connectors, a.acct));
      gaps.push(gap);
    }
  }
  return gaps;
}

/**
 * 0.5.28: what else the source copy says about closing a gap. A plugin whose servers are all http and whose hosts the account already holds
 * as connectors needs no install (closes `connector`); a plugin with a required userConfig option says which keys ("needs config: <key>").
 * Only names and hosts go into the text: never a full url, query, id or token.
 */
function advise(gap, src, cli, held) {
  const dir = [src?.dir, cli?.path].find((d) => d && existsSync(d));
  if (!dir) return;
  const meta = pluginJson(dir);
  const match = connectorMatch(dir, meta, held);
  if (match) {
    Object.assign(gap, { closes: 'connector', connectors: match, text: `the account already has this as connector ${match.map((m) => m.name).join(', ')}: no install needed` });
    delete gap.command; delete gap.needsApproval; delete gap.email;
    return;
  }
  const keys = requiredConfig(meta);
  if (keys.length) { gap.needsConfig = keys; gap.text = `${gap.text}; needs config: ${keys.join(', ')}`; }
}

const isObjOf = (v) => v && typeof v === 'object' && !Array.isArray(v);
const connectorsOf = (connectors, acct) => {
  const id = String(acct ?? '').toLowerCase();
  for (const [k, v] of Object.entries(connectors ?? {})) {
    const key = String(k).toLowerCase();
    if (key === id || (id.length >= 8 && key.length >= 8 && (key.startsWith(id) || id.startsWith(key)))) return Array.isArray(v) ? v : (v?.connectors ?? []);
  }
  return [];
};
const hostOf = (url) => { if (String(url).includes('<redacted>')) return null; try { const h = new URL(String(url)).hostname.toLowerCase(); return h && !h.includes('<') ? h : null; } catch { return null; } };

/** The required userConfig option keys of a plugin.json (option field `required: true`), sorted; only key names. */
function requiredConfig(meta) {
  const uc = meta?.userConfig;
  if (!isObjOf(uc)) return [];
  return Object.entries(uc).filter(([, o]) => isObjOf(o) && o.required === true).map(([k]) => String(k).slice(0, 60)).sort();
}

/** The MCP servers a plugin copy declares: .mcp.json (wrapped in `mcpServers` or not) and an inline plugin.json `mcpServers` object. */
function mcpServersOf(dir, meta) {
  const out = {};
  const raw = readJson(join(dir, '.mcp.json'), null);
  if (isObjOf(raw)) Object.assign(out, isObjOf(raw.mcpServers) ? raw.mcpServers : raw);
  if (isObjOf(meta?.mcpServers)) Object.assign(out, meta.mcpServers);
  return out;
}

/** [{name, host}] when the plugin has servers, every one is http with a url, and each host is held by one of the account's connectors; else null. */
function connectorMatch(dir, meta, held) {
  const servers = Object.values(mcpServersOf(dir, meta));
  if (!servers.length || !held.length) return null;
  // a plugin with skills, commands, agents or hooks of its own is more than its connector: installing it still adds those
  if (['skills', 'commands', 'agents', 'hooks'].some((d) => existsSync(join(dir, d)))) return null;
  const byHost = new Map();
  for (const c of held) { const h = hostOf(c?.url); if (h && c.name && !byHost.has(h)) byHost.set(h, String(c.name)); }
  const out = [];
  for (const s of servers) {
    if (!isObjOf(s) || s.type !== 'http' || s.command) return null;
    const host = hostOf(s.url);
    const name = host ? byHost.get(host) : null;
    if (!name) return null;
    if (!out.some((m) => m.host === host)) out.push({ name, host });
  }
  return out;
}

function emailFor(emails, acct) {
  const id = String(acct ?? '').toLowerCase();
  for (const [k, v] of Object.entries(emails ?? {})) if (id.startsWith(String(k).toLowerCase()) || String(k).toLowerCase().startsWith(id)) return v;
  return null;
}

/** The captured connector sets (names and redacted urls) per account; none when the store cannot be read. */
function capturedConnectors(ctx) { try { return readSets(ctx).accounts; } catch { return {}; } }

/**
 * Read both sides and say what is what.
 * o: { home, settings, emails, connectors }. Returns {accounts:[{acct, org, email, plugins:[{plugin, id, marketplace, kind, dir, rpmVersion, cliVersion, cliMarketplace, cliPath, match, state}]}], gaps}.
 */
export function planPlugins(ctx, o = {}) {
  const home = o.home ?? ctx.home ?? homedir();
  const settings = o.settings ?? pluginMirrorSettings(loadConfig());
  const emails = o.emails ?? {};
  const cliMap = readCliInstalls(home);
  const holds = readHolds(ctx);
  const accounts = [];
  const byKey = new Map();
  for (const r of readRpm(ctx)) {
    const key = `${r.acct}/${r.org}`;
    if (r.marker) { const a = { acct: r.acct, org: r.org, email: emailFor(emails, r.acct), plugins: [] }; byKey.set(key, a); accounts.push(a); continue; }
    const cli = pickCli(cliMap.get(r.name), r.marketplace);
    byKey.get(key).plugins.push({
      plugin: r.name, id: r.id, marketplace: r.marketplace, kind: r.kind, name: r.name, acct: r.acct, org: r.org, dir: r.dir, exists: r.exists,
      rpmVersion: r.version, cliVersion: cli?.version ?? null, cliMarketplace: cli?.marketplace ?? null, cliPath: cli?.path ?? null, match: cli?.match ?? null,
      state: rowState(r, cli, settings, holds),
    });
  }
  return { accounts, gaps: computeGaps(accounts, cliMap, o.marketplaces ?? readCliMarketplaces(home), emails, o.connectors ?? capturedConnectors(ctx)), settings };
}

/* ------------------------------------------------------------------ the copy */

/** Relative path -> size of every file under `root`, the source's own bookkeeping (top-level SOURCE_SKIP names) left out. A folder that cannot be read throws. */
function listFiles(root) {
  const files = new Map();
  const walk = (abs, rel) => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (!rel && SOURCE_SKIP.has(e.name)) continue;
      if (e.isDirectory()) { files.set(`${r}/`, 0); walk(join(abs, e.name), r); } else if (e.isFile()) files.set(r, statSync(join(abs, e.name)).size);
    }
  };
  walk(root, '');
  return files;
}

class Locked extends Error {}
const asLocked = (e) => (e && LOCK_CODES.has(e.code) ? new Locked(`${e.code}: ${e.path ?? ''}`.trim()) : e);

/** Copy `src` to `tmp` (bookkeeping left out) and check the result holds exactly the source's files and sizes and the same plugin.json version. */
function buildCopy(src, tmp, version) {
  rmSync(tmp, { recursive: true, force: true });
  try {
    cpSync(src, tmp, { recursive: true, filter: (p) => { const rel = relative(src, p).split(sep); return !(rel.length && SOURCE_SKIP.has(rel[0])); } });
  } catch (e) { throw asLocked(e); }
  for (const n of SOURCE_SKIP) rmSync(join(tmp, n), { recursive: true, force: true });   // some Node versions on Windows still create a filtered-out folder
  const want = listFiles(src); const got = listFiles(tmp);
  for (const [rel, size] of want) if (!got.has(rel) || got.get(rel) !== size) throw new Error(`the copy is incomplete: ${rel}`);
  for (const rel of got.keys()) if (!want.has(rel)) throw new Error(`the copy holds a file the source lacks: ${rel}`);
  if (version && String(pluginJson(tmp)?.version ?? '') !== String(version)) throw new Error('the copy carries another version label');
}

/** The app-owned dotfiles of an rpm copy (`.in_use` and any other top-level dot entry that is not a plugin file and not in the new copy). */
function appMarkers(oldDir, newDir) {
  let ents = [];
  try { ents = readdirSync(oldDir, { withFileTypes: true }); } catch { return []; }
  return ents.filter((e) => e.name.startsWith('.') && !PLUGIN_DOTS.has(e.name) && !existsSync(join(newDir, e.name))).map((e) => e.name);
}

const stampOf = (ctx) => new Date(ctx.now()).toISOString();
const backupDir = (ctx, acct, name) => accPath(ctx, 'plugin-backups', acct, name);

/** One line per mirror, restore, lock and failure, in `<acc>/plugin-mirror.log` (a new file; state.json and switch-history.json are not touched). */
export function logMirror(ctx, entry) {
  try {
    const file = accPath(ctx, 'plugin-mirror.log');
    mkdirSync(dirname(file), { recursive: true });
    try { if (statSync(file).size > LOG_CAP) renameSync(file, `${file}.1`); } catch { /* none yet */ }
    appendFileSync(file, `${JSON.stringify({ at: stampOf(ctx), ...entry })}\n`);
  } catch { /* a log must never stop a mirror */ }
}

export const mirrorLockFile = (ctx) => accPath(ctx, 'plugin-mirror.lock');

/**
 * 0.11.0: one build-and-swap at a time across processes. The waiter's mirror tick and `accounts after-switch --apply` (and `accounts plugins mirror`,
 * `accounts ready`) use the same `.session-sync-new-<id>` and `.session-sync-old-<id>` folders; `buildCopy` clears the first and a swap moves the second, so
 * two overlapping runs could discard each other's temp or aside copy. The lock is `accounts/plugin-mirror.lock`, created exclusively (`wx`: the OS lets one
 * creator win) with `{pid, at}`, taken over when its owner is gone or it is older than MIRROR_LOCK_STALE_MS, and released in `finally`. It is never waited
 * for: the second caller gets `{ok:false, holder}` and reports `busy`; the next waiter tick tries again. A folder that cannot hold a lock at all (any other
 * error code) runs unlocked: a mirror that cannot lock is no worse off than before 0.11.0.
 * @returns {{ok:true, release:Function}|{ok:false, holder:object|null}}
 */
export function takeMirrorLock(ctx, o = {}) {
  const file = mirrorLockFile(ctx);
  const now = o.now ?? ctx.now();
  const alive = o.pidAlive ?? pidAlive;
  try { mkdirSync(dirname(file), { recursive: true }); } catch { /* the create below reports it */ }
  let holder = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd = null;
    try {
      fd = openSync(file, 'wx');
    } catch (e) {
      if (!lockBusy(e)) return { ok: true, release: () => {} };   // cannot write a lock here: go ahead unlocked
    }
    if (fd !== null) {
      try { writeSync(fd, JSON.stringify({ pid: process.pid, at: now })); closeSync(fd); return { ok: true, release: () => releaseLockFile(file) }; }
      catch {
        // created but not filled (disk full and the like): never leave an empty lock for the next caller to read as a 10-minute busy
        try { closeSync(fd); } catch { /* already closed */ }
        try { unlinkSync(file); } catch { /* gone */ }
        return { ok: true, release: () => {} };
      }
    }
    let raw = null; let stale = false;
    try {
      raw = readFileSync(file, 'utf8');
      try {
        holder = JSON.parse(raw);
        stale = !alive(holder?.pid) || !(now - (holder?.at ?? 0) <= MIRROR_LOCK_STALE_MS);
      } catch {
        // empty or unreadable: being written right now, or a dead run's; stale only once it is older than a short bound
        holder = null;
        stale = Date.now() - statSync(file).mtimeMs > MIRROR_LOCK_EMPTY_MS;
      }
    } catch { continue; }   // gone meanwhile: create again
    if (!stale) return { ok: false, holder };
    o.afterJudge?.();   // test seam: another taker may act between our verdict and our takeover
    // take over by renaming the dead file to a name only this caller uses: one rename of a given file can win, the loser reports busy. A rename that
    // caught a different file than the one judged (the winner already put a live lock there) is put back and this caller is busy.
    const mine = `${file}.stale-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    try { renameSync(file, mine); } catch { return { ok: false, holder }; }
    let same = false;
    try { same = readFileSync(mine, 'utf8') === raw; } catch { /* unreadable: treat as not the file judged */ }
    if (!same) {
      try { linkSync(mine, file); } catch { /* a newer lock is there already, or no hard links: the live holder's file is gone; its release finds nothing to do */ }
      try { unlinkSync(mine); } catch { /* leftover */ }
      return { ok: false, holder: null };
    }
    try { unlinkSync(mine); } catch { /* leftover */ }
  }
  return { ok: false, holder };
}

/**
 * Put the plugin tree `srcDir` in place of the rpm copy `row.dir`: temp sibling, verify, swap by rename, keep the old copy as the plugin's backup.
 * `rename` is a test seam. Returns {action:'mirrored'|'locked'|'failed'|'busy', ...}; the old copy is whole in every other outcome.
 * `busy` (0.11.0): another run holds the mirror lock, or the copy is no longer the version this run planned from (another run mirrored it first: building over
 * it again would replace the real backup with the new copy). Nothing was touched.
 */
function swapIn(ctx, row, srcDir, version, rpmRoot, deps, extraMeta = {}) {
  if (!insideDir(rpmRoot, row.dir)) return { action: 'failed', error: `refusing to write outside ${rpmRoot}` };
  const lock = takeMirrorLock(ctx, deps.lock);
  if (!lock.ok) return { action: 'busy', error: `another mirror run holds the lock${lock.holder?.pid ? ` (pid ${lock.holder.pid})` : ''}` };
  try {
    const now = row.version ? pluginJson(row.dir)?.version : null;
    if (row.version && now && String(now) !== String(row.version)) return { action: 'busy', error: `the app copy changed to ${now} since it was read (another run mirrored it)` };
    return swapInLocked(ctx, row, srcDir, version, rpmRoot, deps, extraMeta);
  } finally { lock.release(); }
}

function swapInLocked(ctx, row, srcDir, version, rpmRoot, deps, extraMeta) {
  const rename = deps.rename ?? renameSync;
  const parent = dirname(row.dir);
  const tmp = join(parent, `.session-sync-new-${row.id}`);
  const aside = join(parent, `.session-sync-old-${row.id}`);
  const stage = `${backupDir(ctx, row.acct, row.name)}.incoming`;
  try {
    // our own leftovers of a run that was cut short; but if the copy folder is gone, the aside folder is the only copy of the plugin: keep it
    if (existsSync(row.dir)) rmSync(aside, { recursive: true, force: true });
    else if (existsSync(aside)) return { action: 'failed', error: `the app copy is missing and the old copy is at ${aside}: not touched` };
    buildCopy(srcDir, tmp, version);
    for (const m of appMarkers(row.dir, tmp)) { try { cpSync(join(row.dir, m), join(tmp, m), { recursive: true }); } catch (e) { throw asLocked(e); } }
    try { rename(row.dir, aside); } catch (e) { throw asLocked(e); }
    try { rename(tmp, row.dir); } catch (e) {
      try { rename(aside, row.dir); } catch (e2) { throw new Error(`could not put the new copy in place (${e?.message ?? e}) and could not put the old copy back (${e2?.message ?? e2}); the old copy is at ${aside}`); }
      throw asLocked(e);
    }
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    if (e instanceof Locked) return { action: 'locked', error: e.message };
    return { action: 'failed', error: String(e?.message ?? e) };
  }
  // the new copy is live; now keep the old one as the plugin's last backup (a failure here costs the backup, not the mirror)
  const out = { action: 'mirrored' };
  try {
    mkdirSync(dirname(stage), { recursive: true });
    rmSync(stage, { recursive: true, force: true });
    try { rename(aside, stage); } catch { cpSync(aside, stage, { recursive: true }); rmSync(aside, { recursive: true, force: true }); }
    const final = backupDir(ctx, row.acct, row.name);
    rmSync(final, { recursive: true, force: true });
    rename(stage, final);
    writeJsonAtomic(`${final}.json`, { plugin: row.name, id: row.id, org: row.org, acct: row.acct, version: row.version, replacedBy: version, at: stampOf(ctx), rpmPath: row.dir, ...extraMeta });
    out.backup = final;
  } catch (e) { out.backupError = String(e?.message ?? e); }
  return out;
}

/**
 * `accounts ready`'s step: put the newest cache copy of session-sync over one older rpm copy, by the same swap, backup (accounts/plugin-backups) and
 * log as `accounts plugins mirror`. Not gated by `pluginMirror.enabled` (ready's contract is that the copies are current before a switch).
 * copy: { name, path, acct, org, version }. @returns {{action:'mirrored'|'locked'|'failed', error?, backup?}}
 */
export function mirrorRpmCopy(ctx, copy, srcDir, version, o = {}) {
  const rpmRoot = join(ctx.userData ?? '', 'rpm');
  const row = { acct: copy.acct ?? 'unknown', org: copy.org, name: copy.name, id: basename(copy.path), dir: copy.path, version: copy.version };
  const r = swapIn(ctx, row, srcDir, version, rpmRoot, o.deps ?? {});
  if (r.action === 'mirrored') { const holds = readHolds(ctx); const k = holdKey(row.acct, row.name); if (holds[k]) { delete holds[k]; writeJsonAtomic(holdsFile(ctx), holds); } }
  logMirror(ctx, { event: r.action, via: 'ready', acct: row.acct, org: row.org, plugin: row.name, from: row.version, to: version, ...(r.error ? { error: r.error } : {}), ...(r.backupError ? { backupError: r.backupError } : {}) });
  return r;
}

/* ------------------------------------------------------------------ mirror and restore */

const runsInside = (row, selfRoot) => { const r = relative(resolve(row.dir), resolve(selfRoot)); return !r.startsWith('..') && !r.includes(':'); };

/**
 * Mirror every `behind` rpm copy from its CLI install.
 * o: { home, settings, emails, dryRun, skipSelf (the waiter: leave the copy this process runs from), only:{acct, plugin}, deps:{rename, selfRoot}, lockedUntil: Map }
 * @returns {{enabled:boolean, rows:object[], mirrored:number, locked:number, failed:number, busy:number, selfCopyMirrored:boolean}}
 */
export function runMirror(ctx, o = {}) {
  const settings = o.settings ?? pluginMirrorSettings(loadConfig());
  const out = { enabled: settings.enabled, dryRun: !!o.dryRun, rows: [], mirrored: 0, locked: 0, failed: 0, busy: 0, selfCopyMirrored: false };
  if (!settings.enabled) return out;
  const plan = planPlugins(ctx, { ...o, settings });
  const rpmRoot = join(ctx.userData ?? '', 'rpm');
  const holds = readHolds(ctx);
  const now = ctx.now();
  for (const a of plan.accounts) {
    for (const p of a.plugins) {
      if (p.state !== 'behind') continue;
      if (o.only?.acct && !String(p.acct).toLowerCase().startsWith(String(o.only.acct).toLowerCase())) continue;
      if (o.only?.plugin && p.plugin !== o.only.plugin) continue;
      const row = { acct: p.acct, org: p.org, plugin: p.plugin, from: p.rpmVersion, to: p.cliVersion, match: p.match, action: null };
      out.rows.push(row);
      const key = holdKey(p.acct, p.plugin);
      if (o.lockedUntil?.get(key) > now) { row.action = 'waiting'; continue; }
      if (o.skipSelf && runsInside(p, o.deps?.selfRoot ?? SELF_ROOT)) { row.action = 'skipped-self'; continue; }
      if (o.dryRun) { row.action = 'would-mirror'; continue; }
      const r = swapIn(ctx, { acct: p.acct, org: p.org, name: p.plugin, id: p.id, dir: p.dir, version: p.rpmVersion }, p.cliPath, p.cliVersion, rpmRoot, o.deps ?? {});
      Object.assign(row, r);
      if (r.action === 'mirrored') {
        out.mirrored++;
        if (holds[key]) { delete holds[key]; writeJsonAtomic(holdsFile(ctx), holds); }   // the CLI install moved on: a restore no longer holds this copy back
        if (p.plugin === 'session-sync') out.selfCopyMirrored = true;
        o.lockedUntil?.delete(key);
      } else if (r.action === 'busy') { out.busy++; continue; }   // another run is on it: no retry delay, no log line; the next look decides
      else if (r.action === 'locked') { out.locked++; o.lockedUntil?.set(key, now + LOCK_RETRY_MS); } else { out.failed++; o.lockedUntil?.set(key, now + LOCK_RETRY_MS); }   // a failed copy waits too: no full copy and verify every minute
      logMirror(ctx, { event: r.action, acct: p.acct, org: p.org, plugin: p.plugin, from: p.rpmVersion, to: p.cliVersion, match: p.match, ...(r.error ? { error: r.error } : {}), ...(r.backupError ? { backupError: r.backupError } : {}) });
    }
  }
  return out;
}

/**
 * Undo the last mirror of `plugin`: put its backup back as the rpm copy (the copy it replaces becomes the backup, so a second restore undoes the first)
 * and hold the account's copy until the CLI install is newer than it is now. o: { account, home, deps:{rename} }.
 * @returns {{rows:object[], restored:number}}  one row per account that has a backup
 */
export function restorePlugin(ctx, plugin, o = {}) {
  const rows = [];
  const rpmRoot = join(ctx.userData ?? '', 'rpm');
  const cur = readRpm(ctx).filter((r) => r.name === plugin);
  const root = accPath(ctx, 'plugin-backups');
  for (const acct of subdirs(root)) {
    if (o.account && !acct.toLowerCase().startsWith(String(o.account).toLowerCase())) continue;
    const dir = backupDir(ctx, acct, plugin);
    if (!existsSync(dir)) continue;
    const meta = readJson(`${dir}.json`, {});
    const target = cur.find((r) => r.acct === acct && (!meta.org || r.org === meta.org));
    const row = { acct, plugin, action: null };
    rows.push(row);
    if (!target) { row.action = 'failed'; row.error = 'the account has no copy of this plugin now'; continue; }
    const version = pluginJson(dir)?.version ?? null;
    const cliMap = readCliInstalls(o.home ?? ctx.home ?? homedir());
    const cli = pickCli(cliMap.get(plugin), target.marketplace);
    const from = target.version;
    const r = swapIn(ctx, { acct, org: target.org, name: plugin, id: target.id, dir: target.dir, version: target.version }, dir, version, rpmRoot, o.deps ?? {}, { restoredFrom: version });
    // the swap moved the backup folder's content into place by copy; the backup now holds the copy that was just replaced
    Object.assign(row, r, { from, to: version });
    if (r.action === 'mirrored') {
      row.action = 'restored';
      if (cli?.version) { const holds = readHolds(ctx); holds[holdKey(acct, plugin)] = cli.version; writeJsonAtomic(holdsFile(ctx), holds); }
    }
    logMirror(ctx, { event: row.action === 'restored' ? 'restore' : r.action, acct, plugin, from, to: version, ...(r.error ? { error: r.error } : {}) });
  }
  return { rows, restored: rows.filter((r) => r.action === 'restored').length };
}

/* ------------------------------------------------------------------ the waiter */

/**
 * The waiter's look: at most once a minute (at once when installed_plugins.json changed), mirror what an hourly re-sync brought back older.
 * A copy the waiter itself runs from is left to `accounts plugins mirror` or `accounts ready`. A locked copy waits 5 minutes. Never throws.
 * o: { settings(), home, log(line), clock(), deps }
 */
export function createMirrorWatch(ctx, o = {}) {
  const home = o.home ?? ctx.home ?? homedir();
  const clock = o.clock ?? Date.now;
  const lockedUntil = new Map();
  let lastAt = -Infinity; let sig = null;
  const sigOf = () => { try { return String(statSync(join(home, '.claude', 'plugins', 'installed_plugins.json')).mtimeMs); } catch { return 'none'; } };
  return {
    tick() {
      try {
        const now = clock();
        const s = sigOf();
        if (now - lastAt < MIN_GAP_MS && s === sig) return null;
        lastAt = now; sig = s;
        const settings = o.settings ? o.settings() : pluginMirrorSettings(loadConfig());
        if (!settings.enabled) return null;
        const r = runMirror(ctx, { home, settings, skipSelf: true, lockedUntil, deps: o.deps });
        for (const row of r.rows) if (row.action && row.action !== 'waiting' && row.action !== 'skipped-self') o.log?.(`waiter: plugin mirror ${row.plugin} in ${id8(row.acct)}: ${row.action} (${row.from ?? '?'} -> ${row.to ?? '?'})${row.error ? `: ${row.error}` : ''}`);
        return r;
      } catch (e) { o.log?.(`waiter: plugin mirror failed: ${e?.message ?? e}`); return null; }
    },
  };
}

/* ------------------------------------------------------------------ the command */

const stateText = { current: 'current', behind: 'behind (mirror updates it)', ahead: 'app copy is newer (left alone)', 'no-cli': 'no CLI install', 'unknown-version': 'version unreadable', 'catalog-skip': 'catalog plugin (off: config pluginMirror.catalog)', held: 'held after a restore', 'missing-dir': 'copy folder missing' };

export function formatPlugins(plan) {
  const lines = [];
  if (!plan.accounts.length) return ['No desktop plugin copies were found (no account folder with a manifest under the app data).'];
  lines.push(`Plugin mirror: ${plan.settings.enabled ? 'on' : 'off'}${plan.settings.catalog ? ', catalog plugins included' : ''}`);
  for (const a of plan.accounts) {
    lines.push('', `Account ${id8(a.acct)}${a.email ? ` (${a.email})` : ''}`);
    for (const p of a.plugins) lines.push(`  ${p.plugin.padEnd(26)} app ${String(p.rpmVersion ?? '-').padEnd(9)} CLI ${String(p.cliVersion ?? '-').padEnd(9)} ${stateText[p.state] ?? p.state}`);
  }
  if (plan.gaps.length) {
    lines.push('', 'Not in every account:');
    for (const g of plan.gaps) lines.push(`  ${g.plugin} (in ${g.haveIn.map(id8).join(', ')}) is missing in ${id8(g.missingIn)}: ${g.text}`);
  }
  return lines;
}

export function formatMirror(res) {
  if (!res.enabled) return ['Plugin mirror is off (config pluginMirror.enabled).'];
  if (!res.rows.length) return ['Every app copy is current (nothing to mirror).'];
  const lines = [];
  for (const r of res.rows) {
    const what = { 'would-mirror': 'would mirror', mirrored: 'mirrored', locked: 'in use, left whole (retry later)', busy: 'busy (another mirror run is on it; nothing touched, try again in a minute)', failed: 'failed', waiting: 'waiting to retry', 'skipped-self': 'left for `accounts plugins mirror` (this process runs from it)' }[r.action] ?? r.action;
    lines.push(`${r.plugin} in ${id8(r.acct)}: ${r.from ?? '?'} -> ${r.to ?? '?'}: ${what}${r.error ? ` (${r.error})` : ''}${r.backupError ? ` (backup not kept: ${r.backupError})` : ''}`);
  }
  return lines;
}

/**
 * session-sync's own app copy was mirrored: a waiter running from an older copy is ended by the existing rule (replaceOldWaiter) and one from this copy's
 * folder is started in its place. Only when a waiter was running. Not called from the waiter itself (it cannot end itself).
 */
export async function afterSelfMirror(ctx, cliCli, deps = {}) {
  const { waiterStatus, replaceOldWaiter, ensureWaiter } = deps.waiter ?? await import('./waiter.mjs');
  if (!waiterStatus(ctx).alive) return { action: 'no-waiter' };
  const r = (deps.replaceOld ?? replaceOldWaiter)(ctx);
  if (!r.replaced) return { action: 'kept', reason: r.reason };
  const launch = deps.launch ?? (await import('./launcher.mjs')).launchViaHelper;
  const e = ensureWaiter(ctx, 'watch', (rsn) => {
    const l = launch(['accounts', 'wait', '--reason', rsn], { ctx, cli: cliCli });
    if (!l.ok) throw new Error(l.error ?? 'could not start the waiter');
    return l.pid;
  });
  return { action: e.action === 'failed' ? 'failed' : 'restarted', ...(e.error ? { error: e.error } : {}) };
}

const flagValue = (args, f) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null; };

/**
 * `accounts plugins [--json]`, `accounts plugins mirror [--dry-run] [--json]`, `accounts plugins restore <plugin> [--account <id>] [--json]`.
 * @returns {Promise<{code:number, json:object, lines:string[]}>}
 */
export async function pluginsCommand(ctx, args, deps = {}) {
  const home = deps.home ?? ctx.home ?? homedir();
  const settings = deps.settings ?? pluginMirrorSettings(loadConfig());
  const emails = deps.emails ?? (() => { try { return loadConfig().artifactShare?.emails ?? {}; } catch { return {}; } })();
  const sub = args[0] && !args[0].startsWith('--') ? args[0] : 'list';
  const common = { home, settings, emails, deps: deps.swap };
  if (sub === 'mirror') {
    const dryRun = args.includes('--dry-run');
    const res = runMirror(ctx, { ...common, dryRun });
    const lines = formatMirror(res);
    // every row busy: nothing was done, and `ok:true` would say it was (the `plugins restore` convention: code 1, ok false)
    const allBusy = !dryRun && res.rows.length > 0 && res.rows.every((r) => r.action === 'busy');
    const json = { ok: res.failed === 0 && !allBusy, command: 'plugins-mirror', ...res, ...(allBusy ? { busy: true } : {}) };
    if (res.selfCopyMirrored && !dryRun) {
      const cli = pickCli(readCliInstalls(home).get('session-sync'), null);
      const after = cli ? await afterSelfMirror(ctx, join(cli.path, 'lib', 'cli.mjs'), deps.after).catch((e) => ({ action: 'failed', error: String(e?.message ?? e) })) : { action: 'no-cli' };
      json.waiter = after;
      if (after.action === 'restarted') lines.push('session-sync was mirrored: the old background waiter was replaced.');
      else if (after.action === 'failed') lines.push(`session-sync was mirrored; the background waiter could not be replaced (${after.error ?? 'unknown'}); run: accounts ready`);
    }
    return { code: res.failed || allBusy ? 1 : 0, json, lines };
  }
  if (sub === 'restore') {
    const name = args[1] && !args[1].startsWith('--') ? args[1] : null;
    if (!name) return { code: 3, json: { ok: false, command: 'plugins-restore', reason: 'usage' }, lines: ['Usage: accounts plugins restore <plugin> [--account <id>]'] };
    const res = restorePlugin(ctx, name, { account: flagValue(args, '--account'), home, deps: deps.swap });
    const lines = res.rows.length ? res.rows.map((r) => `${r.plugin} in ${id8(r.acct)}: ${r.action}${r.error ? ` (${r.error})` : ''}${r.action === 'restored' ? `, ${r.from ?? '?'} -> ${r.to ?? '?'}; held until the CLI install is newer` : ''}`) : [`No saved copy of ${name} to restore.`];
    return { code: res.rows.some((r) => r.action === 'failed' || r.action === 'locked' || r.action === 'busy') ? 1 : 0, json: { ok: !res.rows.some((r) => r.action === 'failed' || r.action === 'locked' || r.action === 'busy'), command: 'plugins-restore', ...res }, lines };
  }
  if (sub !== 'list') return { code: 3, json: { ok: false, command: 'plugins', reason: 'usage' }, lines: ['Usage: accounts plugins [--json] | mirror [--dry-run] | restore <plugin> [--account <id>]'] };
  const plan = planPlugins(ctx, common);
  return { code: 0, json: { ok: true, command: 'plugins', enabled: plan.settings.enabled, catalog: plan.settings.catalog, accounts: plan.accounts, gaps: plan.gaps }, lines: formatPlugins(plan) };
}
