/**
 * localentries.mjs - 0.5.22 leg B: plugin-managed user-scope MCP entries for servers that hold their OWN OAuth tokens (agent-bus as `bus`, Grocery Run
 * as `grocery-run`). Configured per machine (`connectorParity.localEntries`), never hard-coded.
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

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, copyFileSync, openSync, closeSync, mkdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, extname } from 'node:path';
import { accPath, readJson, writeJsonAtomic, writeTextAtomic, detectFormat, serializeJson } from './state.mjs';
import { readSets } from './connsets.mjs';
import { normUrl, isRedactedUrl } from './lists.mjs';
import { loadConfig, connectorParitySettings } from '../config.mjs';

export const recordFile = (ctx) => accPath(ctx, 'local-entries.json');
const toldFile = (ctx, name) => accPath(ctx, `local-entry-told-${name}`);
const ENSURE_RETRY_MS = 30 * 60 * 1000;
const lower = (s) => String(s ?? '').toLowerCase();

/** The claude command: o.claude, else SESSION_SYNC_CLAUDE (empty = none, the test sandbox), else `claude`. A .mjs/.js path is run with node. */
export function claudeCommand(o = {}, env = process.env) {
  const c = o.claude !== undefined ? o.claude : (env.SESSION_SYNC_CLAUDE !== undefined ? env.SESSION_SYNC_CLAUDE : 'claude');
  if (!c) return null;
  return /^\.?[mc]?js$/.test(extname(c)) ? { cmd: process.execPath, pre: [c] } : { cmd: c, pre: [] };
}

export function runClaude(args, o = {}) {
  const c = claudeCommand(o);
  if (!c) return { ok: false, error: 'no claude command (SESSION_SYNC_CLAUDE is empty)', stdout: '', stderr: '' };
  const r = spawnSync(c.cmd, [...c.pre, ...args], { windowsHide: true, encoding: 'utf8', timeout: o.timeoutMs ?? 45000, cwd: o.cwd ?? homedir(), stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: !r.error && r.status === 0, status: r.status, error: r.error ? String(r.error.message ?? r.error).slice(0, 160) : null, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '').trim().slice(0, 300) };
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
  if (r && typeof r.entries === 'object' && r.entries) for (const [k, v] of Object.entries(r.entries)) if (v && typeof v === 'object') entries[k] = { url: String(v.url ?? ''), origin: v.origin === 'adopted' ? 'adopted' : 'added', auth: v.auth ?? null, held: !!v.held };
  return { v: 1, entries, denied: Array.isArray(r?.denied) ? r.denied.filter((x) => typeof x === 'string') : [], lastEnsureAt: Number(r?.lastEnsureAt) || 0 };
}
const saveRecord = (ctx, rec) => writeJsonAtomic(recordFile(ctx), rec);

export const settingsFilePath = (o = {}) => o.settingsFile ?? join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');

/** The settings file as {obj, fmt} (obj {} when absent), or {error} when it cannot be edited safely. */
function readSettingsFile(file) {
  if (!existsSync(file)) return { obj: {}, fmt: { indent: 2, trailingNewline: true } };
  try {
    const text = readFileSync(file, 'utf8');
    const obj = JSON.parse(text.replace(/^﻿/, ''));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { error: 'settings.json is not an object' };
    if (obj.deniedMcpServers !== undefined && !Array.isArray(obj.deniedMcpServers)) return { error: 'deniedMcpServers is not a list' };
    return { obj, fmt: detectFormat(text) };
  } catch { return { error: 'settings.json is not valid JSON' }; }
}

const isDenyFor = (e, name) => e && typeof e === 'object' && e.serverName === name && Object.keys(e).length === 1;

/** Add/remove {serverName} marks for the names in `hold` / `release`; only names in `ours` are ever removed. Returns {changed, added, removed, notes, error}. Writes unless dryRun. */
export function syncDenied(file, { hold = [], release = [], ours = [] }, o = {}) {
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
  if (changed && !o.dryRun) {
    const next = { ...s.obj };
    if (arr.length) next.deniedMcpServers = arr; else delete next.deniedMcpServers;
    try {
      if (existsSync(file)) { try { copyFileSync(file, `${file}.bak`); } catch { /* a missing .bak is not fatal */ } }
      writeTextAtomic(file, serializeJson(next, s.fmt));
    } catch (e) { return { changed: false, added: [], removed: [], notes, error: `could not write settings.json: ${String(e?.message ?? e).slice(0, 100)}` }; }
  }
  return { changed, added, removed, notes, error: null };
}

/** True when the signed-in account's captured set has a connector with this entry's URL. false for an unknown account or set (the entry then loads). */
export function setHasUrl(ctx, signedIn, url, sets) {
  const mine = (sets ?? readSets(ctx)).accounts[lower(signedIn)];
  const want = normUrl(url);
  return !!(mine && want && mine.connectors.some((c) => c.url && !isRedactedUrl(c.url) && normUrl(c.url) === want));
}

/**
 * Ensure each configured entry exists at user scope, then hold it off or let it load for the signed-in account.
 * o: { cfg (connectorParity settings), signedIn, now, ensure (default true), dryRun, claude, settingsFile, sets, run (injected runClaude), force }
 * Returns { ok, entries:[{name,url,action,state:'loaded'|'held'|'conflict'|'missing',auth,note}], notes, error }.
 */
export function applyLocalEntries(ctx, o = {}) {
  const cfg = o.cfg ?? connectorParitySettings(loadConfig());
  const entries = cfg.localEntries ?? [];
  const rec = readRecord(ctx);
  const now = o.now ?? ctx.now();
  const run = o.run ?? ((a) => runClaude(a, o));
  const notes = []; const out = [];
  if (!entries.length && !Object.keys(rec.entries).length && !rec.denied.length) return { ok: true, entries: [], notes, error: null };
  let list = null; let error = null;
  const doEnsure = o.ensure !== false && entries.length > 0 && (o.force || o.dryRun || now - rec.lastEnsureAt >= ENSURE_RETRY_MS || entries.some((e) => !rec.entries[e.name]));
  if (doEnsure) {
    const r = run(['mcp', 'list']);
    if (r.ok || r.stdout) list = parseMcpList(r.stdout); else error = `claude mcp list failed: ${r.error ?? r.stderr ?? 'no output'}`;
    if (!o.dryRun) rec.lastEnsureAt = now;
  }
  const hold = []; const load = [];
  for (const e of entries) {
    const row = { name: e.name, url: e.url, action: 'ok', state: 'loaded', auth: rec.entries[e.name]?.auth ?? null, note: null };
    const found = list?.get(e.name);
    if (list) {
      if (found && found.url && normUrl(found.url) === normUrl(e.url)) {
        if (!rec.entries[e.name]) { row.action = o.dryRun ? 'would-adopt' : 'adopted'; if (!o.dryRun) rec.entries[e.name] = { url: e.url, origin: 'adopted', auth: null, held: false }; }
        row.auth = found.status;
      } else if (found) { row.action = 'conflict'; row.state = 'conflict'; row.note = `a server named "${e.name}" already exists with ${found.url ? 'a different URL' : 'another kind of definition'}; left alone`; }
      else if (rec.denied.includes(e.name) && rec.entries[e.name]) { row.note = 'not listed: assumed hidden by its own deny mark'; }
      else if (o.dryRun) { row.action = 'would-add'; row.state = 'missing'; }
      else {
        const r = run(['mcp', 'add', '--transport', 'http', '--scope', 'user', e.name, e.url]);
        if (r.ok || /already exists/i.test(r.stderr)) { row.action = 'added'; rec.entries[e.name] = { url: e.url, origin: 'added', auth: 'needs-auth', held: false }; row.auth = 'needs-auth'; }
        else { row.action = 'add-failed'; row.state = 'missing'; row.note = (r.error ?? r.stderr ?? 'claude mcp add failed').slice(0, 160); }
      }
      if (rec.entries[e.name] && row.auth) rec.entries[e.name].auth = row.auth;
    } else if (!rec.entries[e.name]) { row.state = 'missing'; row.action = error ? 'unknown' : 'skipped'; }
    if (row.state === 'conflict' || row.state === 'missing') { out.push(row); continue; }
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
  if (!o.dryRun) { try { saveRecord(ctx, rec); } catch (e) { error = error ?? `record not saved: ${String(e?.message ?? e).slice(0, 80)}`; } }
  return { ok: !error, entries: out, notes, error };
}

/** Undo what this module did for `names` (default all recorded): its deny marks, and the entries it ADDED (adopted ones stay). */
export function undoLocalEntries(ctx, o = {}) {
  const rec = readRecord(ctx);
  const names = o.names ?? [...new Set([...Object.keys(rec.entries), ...rec.denied])];
  const run = o.run ?? ((a) => runClaude(a, o));
  const res = { removedEntries: [], keptAdopted: [], releasedDenies: [], errors: [] };
  const sd = syncDenied(settingsFilePath(o), { release: names, ours: rec.denied }, o);
  if (sd.error) res.errors.push(sd.error); else res.releasedDenies = sd.removed;
  for (const n of names) {
    const e = rec.entries[n];
    if (!e) continue;
    if (e.origin === 'adopted') { res.keptAdopted.push(n); }
    else if (!sd.error) { const r = run(['mcp', 'remove', '--scope', 'user', n]); if (r.ok) res.removedEntries.push(n); else { res.errors.push(`${n}: ${r.error ?? r.stderr ?? 'claude mcp remove failed'}`); continue; } }
    else continue;
    delete rec.entries[n];
    try { unlinkSync(toldFile(ctx, n)); } catch { /* none */ }
  }
  if (!sd.error) rec.denied = rec.denied.filter((n) => !names.includes(n));
  try { saveRecord(ctx, rec); } catch { /* best effort */ }
  return res;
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

/** Status lines and WARNs for `accounts status` and `ready` (a dry run: nothing is written). null when no entry is configured. */
export function localEntriesStatus(ctx, o = {}) {
  const cfg = o.cfg ?? connectorParitySettings(loadConfig());
  if (!cfg.localEntries?.length) return null;
  const r = applyLocalEntries(ctx, { ...o, cfg, dryRun: true });
  const lines = []; const warnings = [];
  for (const e of r.entries) {
    const st = e.state === 'held' ? 'held off (the account has the connector)' : e.state === 'loaded' ? 'loaded' : e.state;
    lines.push(`local connector ${e.name}: ${st}${e.auth === 'needs-auth' ? ', needs sign-in' : ''}${e.note ? ` (${e.note})` : ''}`);
    if (e.auth === 'needs-auth') warnings.push({ code: 'local-entry-needs-signin', text: `local connector "${e.name}" needs sign-in: type /mcp in a new Code-tab session and sign in to ${e.name}` });
    if (e.state === 'conflict') warnings.push({ code: 'local-entry-conflict', text: `local connector "${e.name}": ${e.note}` });
    if (e.state === 'missing') warnings.push({ code: 'local-entry-missing', text: `local connector "${e.name}" is not added yet: run accounts local-entry apply` });
  }
  if (r.error) warnings.push({ code: 'local-entry-unknown', text: `local connectors not fully checked: ${r.error}` });
  return { entries: r.entries, lines, warnings };
}
