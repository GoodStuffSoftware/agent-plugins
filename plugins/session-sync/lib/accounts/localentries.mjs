/**
 * localentries.mjs - 0.5.22 leg B: plugin-managed user-scope MCP entries for servers that hold their OWN OAuth tokens (agent-bus as `bus`, Grocery List
 * as `grocery-list`). Configured per machine (`connectorParity.localEntries`), never hard-coded.
 *
 * Toggle (no double copies): desktop loads a user-scope entry AND the account's claude.ai connector with the same URL (measured, D204). When the
 * signed-in account's captured set already has the URL, the entry is HELD OFF with `deniedMcpServers: [{serverName}]` in ~/.claude/settings.json.
 * Docs checked 2026-12-01: code.claude.com/docs/en/settings-reference#deniedmcpservers (scope "Any file", `serverName` matches wherever a server is
 * defined) and /mcp ("When you remove a remote server, Claude Code also deletes the OAuth tokens and client registration it stored for that server").
 * So `claude mcp remove` would lose the sign-in; the deny mark keeps entry and sign-in. Denied by serverName only (a serverUrl rule would hide the
 * account connector too). Only that key is touched, only for names this module recorded; permissions are never written.
 *
 * Every spawn is hidden. `claude mcp get` is never run (it can print headers). The record is accounts/local-entries.json.
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync, copyFileSync, constants as fsConstants, openSync, closeSync, mkdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, extname } from 'node:path';
import { accPath, readJson, writeJsonAtomic, writeTextAtomic, detectFormat, serializeJson } from './state.mjs';
import { readSets } from './connsets.mjs';
import { normUrl, isRedactedUrl } from './lists.mjs';
import { loadConfig, connectorParitySettings } from '../config.mjs';

export const recordFile = (ctx) => accPath(ctx, 'local-entries.json');
const toldFile = (ctx, name) => accPath(ctx, `local-entry-told-${name}`);
const ENSURE_RETRY_MS = 30 * 60 * 1000;
/** A recorded result older than this is "stale" for `ready` and `status` (a WARN, never a NO-GO). */
export const LAST_STALE_MS = 2 * 60 * 60 * 1000;
const LAST_REFRESH_MS = 5 * 60 * 1000;   // an unchanged result is re-stamped at most this often (no disk write per waiter tick)
const lower = (s) => String(s ?? '').toLowerCase();

/**
 * Where the `claude` command is, as an absolute path: `claude.exe`, then `claude.cmd` (the npm shim) on Windows, in the PATH folders and then the usual
 * install folders (~/.local/bin, %APPDATA%/npm, the folder of this node). The waiter starts from the CIM launcher with no PATH, so the answer is
 * recorded (local-entries.json `claudePath`) whenever a `local-entry` command finds it with the user's PATH. null when nothing is found.
 */
export function findClaude(env = process.env, platform = process.platform, home = homedir()) {
  const win = platform === 'win32';
  const dirs = String(env.PATH ?? env.Path ?? '').split(win ? ';' : ':').map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const extra = win ? [join(home, '.local', 'bin'), env.APPDATA ? join(env.APPDATA, 'npm') : null, dirname(process.execPath)] : [join(home, '.local', 'bin'), '/usr/local/bin'];
  for (const name of win ? ['claude.exe', 'claude.cmd'] : ['claude']) {
    for (const d of [...dirs, ...extra.filter(Boolean)]) { const p = join(d, name); try { if (statSync(p).isFile()) return p; } catch { /* not here */ } }
  }
  return null;
}

/**
 * The claude command: o.claude, else SESSION_SYNC_CLAUDE (empty = none, the test sandbox), else o.claudePath (the recorded path), else a fresh
 * findClaude(), else `claude`. A .mjs/.js path is run with node. A .cmd/.bat (the npm shim on Windows) cannot be spawned directly (Node refuses it since
 * CVE-2024-27980): spawnPlan resolves it to the native exe or node + cli.js, else runs it as `cmd.exe /d /s /c` with every argument quoted and checked.
 */
export function claudeCommand(o = {}, env = process.env, platform = process.platform) {
  const c = o.claude !== undefined ? o.claude : (env.SESSION_SYNC_CLAUDE !== undefined ? env.SESSION_SYNC_CLAUDE : (findClaude(env, platform) ?? (o.claudePath && existsSync(o.claudePath) ? o.claudePath : null) ?? 'claude'));
  if (!c) return null;
  if (/^\.?[mc]?js$/.test(extname(c))) return { cmd: process.execPath, pre: [c] };
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(c)) return { cmd: env.ComSpec || env.COMSPEC || 'cmd.exe', pre: [], shim: c };
  return { cmd: c, pre: [] };
}

/** 0.8.0: the child's environment for a CLI profile: the current one with CLAUDE_CONFIG_DIR set to `configDir`; nothing else changes. */
export const claudeEnv = (configDir, base = process.env) => ({ ...base, CLAUDE_CONFIG_DIR: String(configDir) });

export const SAFE_SHIM = /^[A-Za-z]:[\\/][^"%&|<>^!\r\n\0]+$/;   // an absolute drive path (spaces allowed: it is quoted)
// 0.8.1: what cannot be made safe inside a cmd.exe double-quoted word: a quote (cannot be escaped), % (expands even in quotes), a control character.
// Space, ? = & # ^ | < > ! and the rest are literal inside quotes, so they pass.
export const UNSAFE_CMD_ARG = /["%\x00-\x1f]|\\$/;   // also a trailing backslash: it would escape the closing quote for the CRT

/** Resolve an npm claude.cmd shim to what it runs, so no shell is needed: the native claude.exe, else node plus cli.js, from the package beside the shim. */
export function resolveShim(shim, exists = existsSync) {
  const dir = dirname(shim);
  const pkg = join(dir, 'node_modules', '@anthropic-ai', 'claude-code');
  const exe = join(pkg, 'bin', 'claude.exe');
  if (exists(exe)) return { cmd: exe, pre: [] };
  for (const js of ['cli.js', 'cli.mjs']) {
    const p = join(pkg, js);
    if (exists(p)) { const node = join(dir, 'node.exe'); return { cmd: exists(node) ? node : process.execPath, pre: [p] }; }
  }
  return null;
}

const describeArg = (a) => /^https?:\/\//i.test(a) ? 'the url' : `"${String(a).replace(/[\x00-\x1f]/g, '?').slice(0, 60)}"`;

/**
 * How to spawn `claude <args>` for a command from claudeCommand: { cmd, argv, windowsVerbatimArguments? } or { error }.
 * A .cmd shim is resolved to its target and spawned with no shell (every argument passes intact, spaces and all); only when that fails does it run as
 * `cmd.exe /d /s /c ""shim" "arg" ..."` with each argument double-quoted, refusing a quote, % or control character (which cannot be made safe there).
 * The error names the offending argument (a url is only called "the url").
 */
export function spawnPlan(c, args) {
  if (!c.shim) return { cmd: c.cmd, argv: [...c.pre, ...args] };
  const r = resolveShim(c.shim);
  if (r) return { cmd: r.cmd, argv: [...r.pre, ...args] };
  const bad = args.find((a) => UNSAFE_CMD_ARG.test(a));
  if (!SAFE_SHIM.test(c.shim)) return { error: 'refused: the claude shim path holds a character that is not safe for cmd.exe' };
  if (bad !== undefined) return { error: `refused: argument ${describeArg(bad)} holds a quote, percent sign, trailing backslash or control character, which is not safe for cmd.exe` };
  return { cmd: c.cmd, argv: ['/d', '/v:off', '/s', '/c', `"${[c.shim, ...args].map((a) => `"${a}"`).join(' ')}"`], windowsVerbatimArguments: true };
}

/**
 * `claude <args>` without blocking: spawn (never a window), output capped, killed after o.timeoutMs (45 s). Always resolves, never rejects.
 * Which route for a .cmd shim: see spawnPlan (target exe, else quoted cmd.exe).
 */
export function runClaude(args, o = {}) {
  return new Promise((resolve) => {
    const c = claudeCommand(o);
    const fail = (error) => resolve({ ok: false, status: null, error, stdout: '', stderr: '' });
    if (!c) return fail('no claude command (SESSION_SYNC_CLAUDE is empty)');
    const plan = spawnPlan(c, args);
    if (plan.error) return fail(plan.error);
    const opts = { windowsHide: true, cwd: o.cwd ?? homedir(), stdio: ['ignore', 'pipe', 'pipe'] };
    if (o.configDir) opts.env = claudeEnv(o.configDir);   // 0.8.0: a CLI profile; the only env change is CLAUDE_CONFIG_DIR
    if (plan.windowsVerbatimArguments) opts.windowsVerbatimArguments = true;
    let child; let out = ''; let err = ''; let done = false; let timer = null;
    const end = (r) => { if (done) return; done = true; clearTimeout(timer); resolve({ ok: false, status: null, error: null, stdout: out, stderr: err.trim().slice(0, 300), ...r }); };
    try { child = spawn(plan.cmd, plan.argv, opts); } catch (e) { return fail(String(e?.message ?? e).slice(0, 160)); }
    child.stdout.on('data', (d) => { if (out.length < 1_000_000) out += d; });
    child.stderr.on('data', (d) => { if (err.length < 20_000) err += d; });
    child.on('error', (e) => end({ error: String(e?.message ?? e).slice(0, 160) }));
    child.on('close', (code) => end({ ok: code === 0, status: code }));
    timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } end({ error: `timed out after ${Math.round((o.timeoutMs ?? 45000) / 1000)} s` }); }, o.timeoutMs ?? 45000);
    timer.unref?.();
  });
}

/** `claude mcp list` -> Map name -> {url|null, status: connected|needs-auth|failed|other}. claude.ai connectors (names with a space) are skipped. */
export function parseMcpList(text) {
  const out = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^([a-z0-9][a-z0-9_.-]*): (.*?) - (.*)$/.exec(line);
    if (!m) continue;
    const u = /^(https?:\/\/\S+)(?: \((?:HTTP|SSE)\))?$/i.exec(m[2]);
    const s = m[3];
    out.set(m[1], { url: u ? u[1] : null, status: /needs authentication/i.test(s) ? 'needs-auth' : /fail/i.test(s) ? 'failed' : /connected/i.test(s) ? 'connected' : 'other' });
  }
  return out;
}

export function readRecord(ctx) {
  const r = readJson(recordFile(ctx), null);
  const entries = {};
  if (r && typeof r.entries === 'object' && r.entries) for (const [k, v] of Object.entries(r.entries)) if (v && typeof v === 'object') entries[k] = { url: String(v.url ?? ''), origin: v.origin === 'adopted' ? 'adopted' : 'added', auth: v.auth ?? null, held: !!v.held, addedAt: Number(v.addedAt) || 0 };
  const lastRows = Array.isArray(r?.last?.entries) ? r.last.entries.filter((x) => x && typeof x.name === 'string').map((x) => ({ name: x.name, url: String(x.url ?? ''), action: String(x.action ?? ''), state: String(x.state ?? ''), auth: x.auth ?? null, note: x.note ?? null })) : [];
  const attempts = {};
  if (r && typeof r.attempts === 'object' && r.attempts) for (const [k, v] of Object.entries(r.attempts)) if (Number.isFinite(Number(v))) attempts[k] = Number(v);
  return {
    v: 1, entries, denied: Array.isArray(r?.denied) ? r.denied.filter((x) => typeof x === 'string') : [], lastEnsureAt: Number(r?.lastEnsureAt) || 0,
    attempts,                                                  // name -> when `claude mcp list` was last run for it (success or not): the 30 minute gate
    claudePath: typeof r?.claudePath === 'string' ? r.claudePath : null,   // where the claude command was found with the user's PATH (the waiter has none)
    last: r?.last && typeof r.last === 'object' ? { at: Number(r.last.at) || 0, listedAt: Number(r.last.listedAt) || 0, error: r.last.error ? String(r.last.error) : null, entries: lastRows } : null,   // the waiter's last result, read by ready and status
  };
}
const saveRecord = (ctx, rec) => writeJsonAtomic(recordFile(ctx), rec);

/** Record where `claude` is, found with the CURRENT process's PATH (call it from a `local-entry` command). Returns the path or null. Never throws. */
export function rememberClaude(ctx, o = {}) {
  try {
    const p = findClaude(o.env ?? process.env);
    if (!p) return null;
    const rec = readRecord(ctx);
    if (rec.claudePath !== p) { rec.claudePath = p; saveRecord(ctx, rec); }
    return p;
  } catch { return null; }
}

export const settingsFilePath = (o = {}) => o.settingsFile ?? join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');

/** The settings file as {obj, fmt, text, mtimeMs} (obj {} and text null when absent), or {error} when it cannot be edited safely. */
function readSettingsFile(file) {
  if (!existsSync(file)) return { obj: {}, fmt: { indent: 2, trailingNewline: true }, text: null, mtimeMs: 0 };
  try {
    const mtimeMs = statSync(file).mtimeMs;
    const text = readFileSync(file, 'utf8');
    const obj = JSON.parse(text.replace(/^﻿/, ''));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { error: 'settings.json is not an object' };
    if (obj.deniedMcpServers !== undefined && !Array.isArray(obj.deniedMcpServers)) return { error: 'deniedMcpServers is not a list' };
    return { obj, fmt: detectFormat(text), text, mtimeMs };
  } catch { return { error: 'settings.json is not valid JSON' }; }
}

const isDenyFor = (e, name) => e && typeof e === 'object' && e.serverName === name && Object.keys(e).length === 1;
const CHANGED = 'settings.json changed while it was being edited';
/** True when the file still is what `s` read (same mtime and same text; absent still absent). */
function unchanged(file, s) {
  try {
    if (s.text === null) return !existsSync(file);
    return statSync(file).mtimeMs === s.mtimeMs && readFileSync(file, 'utf8') === s.text;
  } catch { return false; }
}

/**
 * Add/remove {serverName} marks for the names in `hold` / `release`; only names in `ours` are ever removed. Returns {changed, added, removed, notes, error}. Writes unless dryRun.
 * The file is re-read and compared (mtime and text) just before the atomic rename: if Claude Code or the app wrote it meanwhile, the edit is redone on the
 * new content once; a second change gives up (error, nothing written; the next check retries). One `.bak` is kept: written only when none exists (the original).
 */
export function syncDenied(file, { hold = [], release = [], ours = [] }, o = {}) {
  for (let attempt = 0; ; attempt++) {
    const s = readSettingsFile(file);
    if (s.error) return { changed: false, added: [], removed: [], notes: [], error: s.error };
    const arr = Array.isArray(s.obj.deniedMcpServers) ? [...s.obj.deniedMcpServers] : [];
    const added = []; const removed = []; const notes = [];
    for (const n of hold) {
      if (arr.some((e) => isDenyFor(e, n))) { if (!ours.includes(n)) notes.push(`${n}: already denied by a rule that is not session-sync's; left alone`); continue; }
      arr.push({ serverName: n }); added.push(n);
    }
    for (const n of release) {
      if (!ours.includes(n)) { if (arr.some((e) => isDenyFor(e, n))) notes.push(`${n}: denied by a rule that is not session-sync's; left alone`); continue; }
      for (let i = arr.length - 1; i >= 0; i--) if (isDenyFor(arr[i], n)) { arr.splice(i, 1); if (!removed.includes(n)) removed.push(n); }
    }
    const changed = added.length > 0 || removed.length > 0;
    if (!changed || o.dryRun) return { changed, added, removed, notes, error: null };
    const next = { ...s.obj };
    if (arr.length) next.deniedMcpServers = arr; else delete next.deniedMcpServers;
    try {
      if (existsSync(file) && !existsSync(`${file}.bak`)) { try { copyFileSync(file, `${file}.bak`, fsConstants.COPYFILE_EXCL); } catch { /* a missing .bak is not fatal */ } }
      writeTextAtomic(file, serializeJson(next, s.fmt), { guard: () => { o.beforeRename?.(attempt); if (!unchanged(file, s)) throw new Error(CHANGED); } });   // beforeRename: a test seam
    } catch (e) {
      if (String(e?.message) === CHANGED) { if (attempt === 0) continue; return { changed: false, added: [], removed: [], notes, error: `${CHANGED} twice; nothing written, the next check retries` }; }
      return { changed: false, added: [], removed: [], notes, error: `could not write settings.json: ${String(e?.message ?? e).slice(0, 100)}` };
    }
    return { changed, added, removed, notes, error: null };
  }
}

/** True when the signed-in account's captured set has a connector with this entry's URL. false for an unknown account or set (the entry then loads). */
export function setHasUrl(ctx, signedIn, url, sets) {
  const mine = (sets ?? readSets(ctx)).accounts[lower(signedIn)];
  const want = normUrl(url);
  return !!(mine && want && mine.connectors.some((c) => c.url && !isRedactedUrl(c.url) && normUrl(c.url) === want));
}

/**
 * Ensure each configured entry exists at user scope, then hold it off or let it load for the signed-in account.
 * `claude mcp list` runs only when `force` (the CLI `apply`), `live` (ready/status --live) or a configured entry has not been tried for 30 minutes
 * (attempts[name], recorded after every run whether it succeeded, conflicted, failed or timed out). The spawn is async: it never blocks the caller's loop.
 * o: { cfg (connectorParity settings), signedIn, now, ensure (default true), live, dryRun, claude, settingsFile, sets, run (injected runClaude; may return a promise), force }
 * Returns (a promise of) { ok, entries:[{name,url,action,state:'loaded'|'held'|'conflict'|'missing'|'unknown',auth,note}], notes, error, listed }.
 * A non-dry run also records `last` (this result and its time) for ready and status.
 */
export async function applyLocalEntries(ctx, o = {}) {
  const cfg = o.cfg ?? connectorParitySettings(loadConfig());
  const entries = cfg.localEntries ?? [];
  const rec = readRecord(ctx);
  const before = JSON.stringify(rec);
  const now = o.now ?? ctx.now();
  const claudePath = rec.claudePath;
  const run = o.run ?? ((a) => runClaude(a, { ...o, claudePath }));
  const notes = []; const out = [];
  if (!entries.length && !Object.keys(rec.entries).length && !rec.denied.length) return { ok: true, entries: [], notes, error: null, listed: false };
  let list = null; let error = null;
  const doEnsure = o.ensure !== false && entries.length > 0 && (o.force || o.live || entries.some((e) => now - (rec.attempts[e.name] ?? 0) >= ENSURE_RETRY_MS));
  if (doEnsure) {
    const r = await run(['mcp', 'list']);
    if (r.ok || r.stdout) list = parseMcpList(r.stdout); else error = `claude mcp list failed: ${r.error ?? r.stderr ?? 'no output'}`;
    if (!o.dryRun) { rec.lastEnsureAt = now; for (const e of entries) rec.attempts[e.name] = now; }
  }
  const prevRow = (n) => rec.last?.entries.find((x) => x.name === n);
  const hold = []; const load = [];
  for (const e of entries) {
    const row = { name: e.name, url: e.url, action: 'ok', state: 'loaded', auth: rec.entries[e.name]?.auth ?? null, note: null };
    const found = list?.get(e.name);
    if (list) {
      if (found && found.url && normUrl(found.url) === normUrl(e.url)) {
        if (!rec.entries[e.name]) { row.action = o.dryRun ? 'would-adopt' : 'adopted'; if (!o.dryRun) rec.entries[e.name] = { url: e.url, origin: 'adopted', auth: null, held: false, addedAt: now }; }
        row.auth = found.status;
      } else if (found) { row.action = 'conflict'; row.state = 'conflict'; row.note = `a server named "${e.name}" already exists with ${found.url ? 'a different URL' : 'another kind of definition'}; left alone`; }
      else if (rec.denied.includes(e.name) && rec.entries[e.name]) { row.note = 'not listed: assumed hidden by its own deny mark'; }
      else if (o.dryRun) { row.action = 'would-add'; row.state = 'missing'; }
      else {
        const r = await run(['mcp', 'add', '--transport', 'http', '--scope', 'user', e.name, e.url]);
        if (r.ok || /already exists/i.test(r.stderr)) { row.action = 'added'; rec.entries[e.name] = { url: e.url, origin: 'added', auth: 'needs-auth', held: false, addedAt: now }; row.auth = 'needs-auth'; }
        else { row.action = 'add-failed'; row.state = 'missing'; row.note = (r.error ?? r.stderr ?? 'claude mcp add failed').slice(0, 160); }
      }
      if (rec.entries[e.name] && row.auth) rec.entries[e.name].auth = row.auth;
    } else if (!rec.entries[e.name]) {
      // not listed this time (no run, or it failed): never "missing" from an unknown list; carry the last known outcome (conflict, add-failed) until the next try
      const p = prevRow(e.name);
      if (p && !error && ['conflict', 'missing'].includes(p.state)) { row.state = p.state; row.action = p.action; row.note = p.note; }
      else { row.state = 'unknown'; row.action = error ? 'unknown' : 'skipped'; }
    }
    if (['conflict', 'missing', 'unknown'].includes(row.state)) { out.push(row); continue; }
    if (setHasUrl(ctx, o.signedIn, e.url, o.sets)) { row.state = 'held'; hold.push(e.name); } else load.push(e.name);
    out.push(row);
  }
  const stale = rec.denied.filter((n) => !entries.some((e) => e.name === n));   // configured no more: release its mark
  const sd = syncDenied(settingsFilePath(o), { hold, release: [...load, ...stale], ours: rec.denied }, o);
  if (sd.error) { error = error ?? sd.error; for (const r of out) if (r.state === 'held') r.state = 'loaded'; }
  notes.push(...sd.notes);
  if (!o.dryRun && !sd.error) {
    for (const n of sd.added) if (!rec.denied.includes(n)) rec.denied.push(n);
    rec.denied = rec.denied.filter((n) => !sd.removed.includes(n));
    for (const r of out) if (rec.entries[r.name]) rec.entries[r.name].held = r.state === 'held';
  }
  if (!o.dryRun) {
    // the result ready and status read: re-stamped at most every 5 minutes when nothing changed, so a waiter tick is not a disk write
    const rows = out.map((r) => ({ name: r.name, url: r.url, action: r.action, state: r.state, auth: r.auth ?? null, note: r.note ?? null }));
    const prev = rec.last;
    const lastError = error ?? (!doEnsure && prev?.error && /^claude mcp list failed/.test(prev.error) ? prev.error : null);   // a list failure stays on record until the next list
    const same = prev && JSON.stringify(prev.entries) === JSON.stringify(rows) && prev.error === lastError && !list;
    rec.last = { at: same && now - prev.at < LAST_REFRESH_MS ? prev.at : now, listedAt: list ? now : (prev?.listedAt ?? 0), error: lastError, entries: rows };
    if (JSON.stringify(rec) !== before) { try { saveRecord(ctx, rec); } catch (e) { error = error ?? `record not saved: ${String(e?.message ?? e).slice(0, 80)}`; } }
  }
  return { ok: !error, entries: out, notes, error, listed: !!list };
}

/** Undo what this module did for `names` (default all recorded): its deny marks, and the entries it ADDED (adopted ones stay). */
export async function undoLocalEntries(ctx, o = {}) {
  const rec = readRecord(ctx);
  const names = o.names ?? [...new Set([...Object.keys(rec.entries), ...rec.denied])];
  const run = o.run ?? ((a) => runClaude(a, { ...o, claudePath: rec.claudePath }));
  const res = { removedEntries: [], keptAdopted: [], releasedDenies: [], errors: [] };
  const sd = syncDenied(settingsFilePath(o), { release: names, ours: rec.denied }, o);
  if (sd.error) res.errors.push(sd.error); else res.releasedDenies = sd.removed;
  for (const n of names) {
    const e = rec.entries[n];
    if (!e) continue;
    if (e.origin === 'adopted') { res.keptAdopted.push(n); }
    else if (!sd.error) { const r = await run(['mcp', 'remove', '--scope', 'user', n]); if (r.ok) res.removedEntries.push(n); else { res.errors.push(`${n}: ${r.error ?? r.stderr ?? 'claude mcp remove failed'}`); continue; } }
    else continue;
    delete rec.entries[n]; delete rec.attempts[n];
    try { unlinkSync(toldFile(ctx, n)); } catch { /* none */ }
  }
  if (!sd.error) rec.denied = rec.denied.filter((n) => !names.includes(n));
  try { saveRecord(ctx, rec); } catch { /* best effort */ }
  return res;
}

/** 0.6.0 peek: the entries a take would tell about now (recorded, not told yet), without claiming. [{name, url, origin}] sorted by name. */
export function peekLocalEntryNotice(ctx) {
  try {
    const rec = readRecord(ctx);
    return Object.entries(rec.entries).filter(([name]) => !existsSync(toldFile(ctx, name))).map(([name, e]) => ({ name, url: e.url, origin: e.origin })).sort((a, b) => (a.name < b.name ? -1 : 1));
  } catch { return []; }
}

/** The once-per-machine-per-entry SessionStart text for entries the plugin added or adopted; claims with a file. Fast, never spawns, never throws. */
export function takeLocalEntryNotice(ctx) {
  try {
    const rec = readRecord(ctx);
    const lines = [];
    for (const [name, e] of Object.entries(rec.entries)) {
      const f = toldFile(ctx, name);
      try { mkdirSync(dirname(f), { recursive: true }); closeSync(openSync(f, 'wx')); } catch { continue; }
      lines.push(`session-sync ${e.origin === 'added' ? 'added' : 'now manages'} the local connector "${name}" (${e.url}). Its tools arrive in sessions started after this one: type /mcp in a new Code-tab session and sign in to ${name} once. Scheduled tasks that run unattended need mcp__${name}__* in permissions.allow (session-sync never edits permissions).`);
    }
    return lines.length ? lines.join('\n') : null;
  } catch { return null; }
}

/**
 * Status lines and WARNs for `accounts status` and `ready` (a dry run: nothing is written, nothing is spawned unless `o.live`). null when no entry is configured.
 * Without `live` it reads the result the waiter recorded (rec.last, with its time); a missing or stale (over 2 h) result is a WARN, never a NO-GO.
 */
export async function localEntriesStatus(ctx, o = {}) {
  const cfg = o.cfg ?? connectorParitySettings(loadConfig());
  if (!cfg.localEntries?.length) return null;
  const now = o.now ?? ctx.now();
  const rec = readRecord(ctx);
  const r = await applyLocalEntries(ctx, { ...o, cfg, dryRun: true, ensure: !!o.live });
  const lines = []; const warnings = [];
  const checkedAt = o.live ? now : (rec.last?.at || null);
  if (!o.live) {
    if (!rec.last) warnings.push({ code: 'local-entry-unchecked', text: 'local connectors have not been checked yet (the background waiter checks them while Claude is open); run accounts local-entry apply, or add --live' });
    else if (now - rec.last.at > LAST_STALE_MS) warnings.push({ code: 'local-entry-stale', text: `local connectors were last checked ${new Date(rec.last.at).toISOString()} (over 2 hours ago); open Claude so the waiter refreshes it, or add --live` });
    else if (rec.last.error && !r.error) warnings.push({ code: 'local-entry-unknown', text: `local connectors not fully checked at ${new Date(rec.last.at).toISOString()}: ${rec.last.error}` });
  }
  for (const e of r.entries) {
    const st = e.state === 'held' ? 'held off (the account has the connector)' : e.state === 'loaded' ? 'loaded' : e.state === 'unknown' ? 'not checked yet' : e.state;
    lines.push(`local connector ${e.name}: ${st}${e.auth === 'needs-auth' ? ', needs sign-in' : ''}${e.note ? ` (${e.note})` : ''}`);
    if (e.auth === 'needs-auth') warnings.push({ code: 'local-entry-needs-signin', text: `local connector "${e.name}" needs sign-in: type /mcp in a new Code-tab session and sign in to ${e.name}` });
    if (e.state === 'conflict') warnings.push({ code: 'local-entry-conflict', text: `local connector "${e.name}": ${e.note}` });
    if (e.state === 'missing') warnings.push({ code: 'local-entry-missing', text: `local connector "${e.name}" is not added yet: run accounts local-entry apply` });
  }
  if (r.error) warnings.push({ code: 'local-entry-unknown', text: `local connectors not fully checked: ${r.error}` });
  return { entries: r.entries, lines, warnings, checkedAt };
}
