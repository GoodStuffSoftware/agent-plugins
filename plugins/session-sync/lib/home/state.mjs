/**
 * home/state.mjs - the small per-machine files of the home chat (0.6.0). All live under ACC (`~/.claude/session-sync/accounts`), never synced.
 *
 *   home.json            {v:1, cliSessionId, localId|null, title|null, setAt}   the one session-sync chat of this machine
 *   home-alive.json      {cliSessionId, pid, at, pollSec}                      heartbeat of `home wait` (written atomically: temp file + rename)
 *   home-wait.json       {fp, at}                                              the item set the last `home wait` exited `new` for
 *   home-ack.json        {keys:[...], at}                                      item keys the home has handled
 *   session-reports/<cliSessionId>.json  {at, title, needsAuth[], failed[], missing[]}   from `home report`
 *
 * Node built-ins and state.mjs only. Every reader swallows its errors (missing or unreadable means "not set").
 */

import { readFileSync, writeFileSync, mkdirSync, unlinkSync, readdirSync, statSync, openSync, closeSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { accPath, readJson, writeJsonAtomic, renameRetry, sleepSync, lockBusy } from '../accounts/state.mjs';
import { pidAlive } from '../lock.mjs';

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
 * 0.14.1: the idle stop's gate on the home chat, which it must never stop, `home wait` running or not. Returns null when the chat may be stopped, else why not:
 * 'home-chat' (its record id or one of the CLI session ids is the home chat's), or, when it cannot be told which chat that is, for every chat:
 * 'home-missing' (no home.json), 'home-unreadable' (any other read error) or 'home-invalid'. Stricter than readHome, and one read, so the answer and the compare agree.
 */
export function idleStopHomeBar(ctx, { id = null, clis = [] } = {}) {
  let text; try { text = readFileSync(homeFile(ctx), 'utf8'); } catch (e) { return e?.code === 'ENOENT' ? 'home-missing' : 'home-unreadable'; }
  let h; try { h = JSON.parse(text); } catch { return 'home-invalid'; }
  if (!(h && h.v === 1 && SID_RE.test(h.cliSessionId ?? ''))) return 'home-invalid';
  const mine = h.cliSessionId.toLowerCase();
  return clis.some((c) => !!c && String(c).toLowerCase() === mine) || (!!id && id === h.localId) ? 'home-chat' : null;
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
export function writeAlive(ctx, cliSessionId, now = ctx.now(), pollSec = 0) {
  const file = aliveFile(ctx);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(ctx.acc, { recursive: true });
    writeFileSync(tmp, JSON.stringify({ cliSessionId, pid: process.pid, at: now, pollSec }));
    renameRetry(tmp, file);
  } catch { try { unlinkSync(tmp); } catch { /* none */ } /* the next beat retries */ }
}
export function clearAlive(ctx, pid = process.pid) {
  try { if (readAlive(ctx)?.pid === pid) unlinkSync(aliveFile(ctx)); } catch { /* gone */ }
}

export const waitFile = (ctx) => accPath(ctx, 'home-wait.json');
/** The item set (fingerprint) and time of the last `home wait` exit with reason `new`: {fp, at} or null. */
export function readLastNew(ctx) { const a = readJson(waitFile(ctx), null); return a && typeof a.fp === 'string' && Number.isFinite(a.at) ? { fp: a.fp, at: a.at } : null; }
export function writeLastNew(ctx, fp, now = ctx.now()) { try { writeJsonAtomic(waitFile(ctx), { fp, at: now }); } catch { /* the guard is best effort */ } }
/** The item set is empty: forget the fingerprint but keep the time, so a flapping item still waits out the gap. */
export function clearLastNew(ctx) { try { const l = readLastNew(ctx); if (l && l.fp !== '') writeJsonAtomic(waitFile(ctx), { fp: '', at: l.at }); } catch { /* none */ } }

export const updateSeenFile = (ctx) => accPath(ctx, 'home-update.json');
/** 0.11.0: the newer plugin copies a waiter already exited `plugin-updated` for, as `<path>@<version>` keys (newest last). A waiter exits at most once per copy. */
export function readUpdateSeen(ctx) { const a = readJson(updateSeenFile(ctx), null); return Array.isArray(a?.seen) ? a.seen.filter((k) => typeof k === 'string') : []; }
export function writeUpdateSeen(ctx, seen, now = ctx.now()) { writeJsonAtomic(updateSeenFile(ctx), { seen: [...new Set(seen)].slice(-20), at: now }); }

export const waitLockFile = (ctx) => accPath(ctx, 'home-wait.lock');
/**
 * An exclusive-create lock so two waiters started at once cannot both pass the guard. Returns {ok:true} for the one that made it, else {ok:false, pid}.
 * A lock is stale (and replaced) when its holder pid is gone or its mtime is older than windowMs (the holder touches it each poll).
 * On Windows the create answers EPERM, EACCES or EBUSY while another process's delete of its lock is pending: tried again (25 ms, up to 12 times)
 * before the waiter goes ahead without a lock, as it does at once for any other code (an unwritable folder).
 */
export function acquireWaitLock(ctx, windowMs, now = ctx.now()) {
  const file = waitLockFile(ctx);
  try { mkdirSync(ctx.acc, { recursive: true }); } catch { /* the create below fails soft */ }
  let busyTries = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { const fd = openSync(file, 'wx'); try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); } return { ok: true }; } catch (e) {
      if (e?.code !== 'EEXIST') {
        if (lockBusy(e) && busyTries++ < 12) { sleepSync(25); attempt--; continue; }
        return { ok: true };            // an unwritable dir must not stop the waiter; the heartbeat guard remains
      }
    }
    let pid = 0; let stale = false;
    try {
      pid = Number(readFileSync(file, 'utf8').trim());
      const age = now - statSync(file).mtimeMs;
      stale = pid === process.pid || !(pid > 0) || !pidAlive(pid) || age > windowMs || -age > windowMs;
    } catch { stale = true; }
    if (!stale) return { ok: false, pid };
    try { unlinkSync(file); } catch { /* another waiter replaced it first */ }
  }
  return { ok: false, pid: 0 };
}
export function touchWaitLock(ctx, now = ctx.now()) { try { const t = new Date(now); utimesSync(waitLockFile(ctx), t, t); } catch { /* none */ } }
export function releaseWaitLock(ctx) { try { if (Number(readFileSync(waitLockFile(ctx), 'utf8').trim()) === process.pid) unlinkSync(waitLockFile(ctx)); } catch { /* gone */ } }

/** The relay claim of one item set (`home-relay-<fp>`, an exclusive create): true for the one caller that made it. hook.mjs relays only when it wins; the home takes it itself when it handles the set. */
export function claimRelay(ctx, fp) {
  try { mkdirSync(ctx.acc, { recursive: true }); closeSync(openSync(join(ctx.acc, `home-relay-${fp}`), 'wx')); return true; } catch { return false; }
}

const CLAIM_KEEP_MS = 7 * 24 * 3600 * 1000;
const REPORT_KEEP_MS = 7 * 24 * 3600 * 1000;
/** Drop relay and offer claims and session reports older than 7 days (by mtime; `home-offer-last` is the 24 h rate stamp and stays). Never throws. */
export function pruneHomeFiles(ctx, now = ctx.now()) {
  const old = (p, keep) => { try { return now - statSync(p).mtimeMs > keep; } catch { return false; } };
  try {
    for (const n of readdirSync(ctx.acc)) {
      if ((n.startsWith('home-relay-') || (n.startsWith('home-offer-') && n !== 'home-offer-last')) && old(join(ctx.acc, n), CLAIM_KEEP_MS)) { try { unlinkSync(join(ctx.acc, n)); } catch { /* gone */ } }
    }
  } catch { /* no dir */ }
  try {
    for (const n of readdirSync(reportsDir(ctx))) {
      if (/\.json$/i.test(n) && old(join(reportsDir(ctx), n), REPORT_KEEP_MS)) { try { unlinkSync(join(reportsDir(ctx), n)); } catch { /* gone */ } }
    }
  } catch { /* no dir */ }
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
  try { const t = new Date(now); utimesSync(file, t, t); } catch { /* the write already set the mtime */ }   // a re-report is a fresh report: the 7-day prune counts from here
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
