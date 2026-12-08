/**
 * home/state.mjs - the small per-machine files of the home chat (0.6.0). All live under ACC (`~/.claude/session-sync/accounts`), never synced.
 *
 *   home.json            {v:1, cliSessionId, localId|null, title|null, setAt}   the one session-sync chat of this machine
 *   home-alive.json      {cliSessionId, pid, at}                               heartbeat of `home wait`
 *   home-ack.json        {keys:[...], at}                                      item keys the home has handled
 *   session-reports/<cliSessionId>.json  {at, title, needsAuth[], failed[], missing[]}   from `home report`
 *
 * Node built-ins and state.mjs only. Every reader swallows its errors (missing or unreadable means "not set").
 */

import { readFileSync, writeFileSync, mkdirSync, unlinkSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { accPath, readJson, writeJsonAtomic } from '../accounts/state.mjs';

export const SID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const homeFile = (ctx) => accPath(ctx, 'home.json');
export const aliveFile = (ctx) => accPath(ctx, 'home-alive.json');
export const ackFile = (ctx) => accPath(ctx, 'home-ack.json');
export const reportsDir = (ctx) => accPath(ctx, 'session-reports');

export function readHome(ctx) {
  const h = readJson(homeFile(ctx), null);
  return h && h.v === 1 && SID_RE.test(h.cliSessionId ?? '') ? h : null;
}
/**
 * The role of a session, from config and home.json alone (one small read; no store, no process check): 'legacy' (home.routing false),
 * 'home' (sid is the stored home's CLI id) or 'other'. route.mjs routeFor adds the live and running facts on top; the hooks that run on
 * every prompt (artifact-hook.mjs) use this one so they load nothing heavy. `ctx` needs only { acc }.
 */
export function modeFor(ctx, sid, cfg = {}) {
  if (cfg?.home?.routing === false) return { mode: 'legacy', home: null };
  const home = readHome(ctx);
  return { mode: home && sid && sid === home.cliSessionId ? 'home' : 'other', home };
}
export function writeHome(ctx, h) { writeJsonAtomic(homeFile(ctx), { v: 1, cliSessionId: h.cliSessionId, localId: h.localId ?? null, title: h.title ?? null, setAt: h.setAt ?? ctx.now() }); }
export function clearHome(ctx) { try { unlinkSync(homeFile(ctx)); return true; } catch { return false; } }

export function readAlive(ctx) { return readJson(aliveFile(ctx), null); }
export function writeAlive(ctx, cliSessionId, now = ctx.now()) {
  try { mkdirSync(ctx.acc, { recursive: true }); writeFileSync(aliveFile(ctx), JSON.stringify({ cliSessionId, pid: process.pid, at: now })); } catch { /* the next beat retries */ }
}
export function clearAlive(ctx, pid = process.pid) {
  try { if (readAlive(ctx)?.pid === pid) unlinkSync(aliveFile(ctx)); } catch { /* gone */ }
}

export function readAck(ctx) {
  const a = readJson(ackFile(ctx), null);
  return { keys: Array.isArray(a?.keys) ? a.keys.filter((k) => typeof k === 'string') : [], at: Number.isFinite(a?.at) ? a.at : null };
}
export function writeAck(ctx, keys, now = ctx.now()) { writeJsonAtomic(ackFile(ctx), { keys: [...new Set(keys)].sort(), at: now }); }

const clean = (list) => [...new Set((list ?? []).map((s) => String(s).replace(/[\r\n]+/g, ' ').trim().slice(0, 80)).filter(Boolean))].sort();

/** Write (or, when all three lists are empty, delete) the report of one session. Names only. Returns the stored report or null. */
export function writeReport(ctx, cliSessionId, { title = null, needsAuth = [], failed = [], missing = [] } = {}, now = ctx.now()) {
  const file = join(reportsDir(ctx), `${cliSessionId}.json`);
  const r = { at: now, title: title ? String(title).slice(0, 120) : null, needsAuth: clean(needsAuth), failed: clean(failed), missing: clean(missing) };
  if (!r.needsAuth.length && !r.failed.length && !r.missing.length) { try { unlinkSync(file); } catch { /* none */ } return null; }
  mkdirSync(reportsDir(ctx), { recursive: true });
  writeFileSync(file, JSON.stringify(r));
  return r;
}

/** Every stored report: [{sid, ...report}], sorted by session id. */
export function readReports(ctx) {
  const out = [];
  let names; try { names = readdirSync(reportsDir(ctx)); } catch { return out; }
  for (const n of names.sort()) {
    const m = /^([0-9a-f-]{36})\.json$/i.exec(n);
    if (!m) continue;
    try { const r = JSON.parse(readFileSync(join(reportsDir(ctx), n), 'utf8')); if (r && typeof r === 'object') out.push({ sid: m[1], ...r }); } catch { /* skip */ }
  }
  return out;
}
