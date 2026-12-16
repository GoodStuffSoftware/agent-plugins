/**
 * reconnect-gate.mjs - 0.11.0 the evidence gate of the post-switch connector check (ADR 0002).
 *
 * `reconnectCheck` (connrestore.mjs) decides WHICH sessions are due; this module decides whether a due session is worth a turn. A session is told to run the check
 * only when the plugin can see a reason, from what it can read without the app's tools: the session's own record snapshot, the captured connector set, the app's
 * main.log and the local-entry record. Reasons (`reasons` of the result):
 *
 *   stale-snapshot  the record holds an old uuid of a connector the session uses, or lacks a used connector the active set has
 *   partial-set     the active set is not settled, or main.log has `ensureAllConfiguredConnected failed` at or after the switch
 *   server-failed   main.log has a connect failure after the switch for a plugin or local server this session's transcript uses, that did not also fail in the
 *                   24 h before the switch
 *   local-entry     a plugin-managed local entry the session uses was added or adopted at the switch or later (see localEntryReason)
 *   unknown         the log cannot be read, has no `[CCD]` line since the switch, does not reach back to the switch, the transcript or the record snapshot is not
 *                   found, or any evidence step throws. Fail open: the session is told.
 *
 * "The switch" is the waiter's detection time minus GAP_MS (connsets.mjs): the detection comes after the sign-in, so a failure logged in that gap is "after".
 * `chronic` = servers that failed both in the 24 h before the switch (starting SETTLE_MS after the previous switch if that is later) and after it (Discord's plugin server fails at every app
 * start): not a reason, and the instruction tells the session to leave them alone.
 *
 * One log scan per switch: the result is cached in accounts/reconnect-evidence.json ({v, sw, scannedAt, partial, failedAfter, chronic, ccdLines}); later sessions
 * read the cache and rescan when it is older than 5 minutes (30 minutes once the switch is over an hour old). The scan reads the tail of main.log backwards, at most
 * MAX_PASS_BYTES (2 MB) in total, and stops at the first line older than the look-back (24 h before the switch, or SETTLE_MS after the previous switch if that is later). It reads main1.log too when main.log ends before
 * that point (the log was rotated since), inside the same byte budget. No token, header or message text is read: only the timestamps and the server names of the
 * lines that match one of the patterns below.
 */

import { openSync, readSync, closeSync, fstatSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { accPath } from './state.mjs';
import { appLogDir, localLogTime, MAX_PASS_BYTES, GAP_MS, SETTLE_MS, readSets, entriesOf, connectorKey } from './connsets.mjs';
import { usedToolIds, sanitizeName } from './connuse.mjs';
import { readRecord as readLocalRecord } from './localentries.mjs';
import { expectedFor, usedExpected } from './connrestore.mjs';

/** How far before the switch a failure still counts as "failing before" (chronic). */
export const PRE_WINDOW_MS = 24 * 3600 * 1000;
/**
 * A cached scan is reused for this long; once the switch is older than CACHE_SWITCH_MAX_MS (the sign-in churn is over, so a rescan every 5 minutes buys
 * little) it is reused for CACHE_OLD_MAX_AGE_MS instead. Never longer: a failure logged later must show up in a later session's check.
 */
export const CACHE_MAX_AGE_MS = 5 * 60 * 1000;
export const CACHE_SWITCH_MAX_MS = 60 * 60 * 1000;
export const CACHE_OLD_MAX_AGE_MS = 30 * 60 * 1000;
/** The most chronic and suspect names kept and printed. */
export const MAX_NAMES = 10;
const MAX_STORED = 50;
const CHUNK = 256 * 1024;

export const evidenceCacheFile = (ctx) => accPath(ctx, 'reconnect-evidence.json');

/* ------------------------------------------------------------------ the one parser (fixture lines copied from real main.log lines: test/fixtures/applog.mjs) */

const STAMP = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?:\.\d+)? \[[^\]]*\] (.*)$/;
const FAIL_CONNECT = /^\[LocalMcpServerManager\] Failed to connect to (.+?)(?::\s|$)/;
const FAIL_RETRY = /^\[CCD\] mcp(?:RetryConnection|Reconnect)(?: \([^)]*\))?: "([^"]{1,120})" (?:failed|-> error)/;
const FAIL_AGENT = /^\[CCD\] agent reconnect of "([^"]{1,120})" -> error/;
const PARTIAL = /ensureAllConfiguredConnected failed/;
const NAME_OK = /^[A-Za-z0-9][\w.:@ -]{0,79}$/;

/** A server name as the log prints it, kept only when it is plain text (it goes into a prompt): else null. */
export function cleanServerName(s) {
  const n = String(s ?? '').trim();
  return NAME_OK.test(n) ? n : null;
}

/**
 * One main.log line -> {wall, ccd, kind: 'failed'|'partial'|null, server}, or null for a line with no timestamp (a continuation of a stack, a banner).
 * `ccd` = the line is tagged `[CCD]`. `server` is set only for kind 'failed'.
 */
export function parseLogLine(line) {
  const m = STAMP.exec(String(line ?? '').replace(/\r$/, ''));
  if (!m) return null;
  const rest = m[2];
  const out = { wall: m[1], ccd: rest.startsWith('[CCD]'), kind: null, server: null };
  const f = FAIL_CONNECT.exec(rest) ?? FAIL_RETRY.exec(rest) ?? FAIL_AGENT.exec(rest);
  if (f) { out.kind = 'failed'; out.server = cleanServerName(f[1]); if (!out.server) out.kind = null; } else if (PARTIAL.test(rest)) out.kind = 'partial';
  return out;
}

/* ------------------------------------------------------------------ the bounded backward read */

/** Visit the lines of `file` from the end towards the start, newest first, reading at most `budget` bytes. visit(line) returns false to stop. null when the file cannot be opened. */
function readBackward(file, budget, visit) {
  let fd;
  try { fd = openSync(file, 'r'); } catch { return null; }
  try {
    let pos = fstatSync(fd).size; let bytes = 0; let carry = Buffer.alloc(0);
    const buf = Buffer.alloc(CHUNK);
    while (pos > 0 && bytes < budget) {
      const n = Math.min(CHUNK, pos, budget - bytes);
      pos -= n;
      let got = 0;
      while (got < n) { const r = readSync(fd, buf, got, n - got, pos + got); if (r <= 0) break; got += r; }
      bytes += n;
      const data = Buffer.concat([buf.subarray(0, got), carry]);
      let end = data.length;
      for (let i = end - 1; i >= 0; i--) {
        if (data[i] !== 0x0a) continue;
        if (end > i + 1 && visit(data.subarray(i + 1, end).toString('utf8')) === false) return { bytes, reachedStart: false, stopped: true };
        end = i;
      }
      carry = Buffer.from(data.subarray(0, end));   // a line cut at the chunk start: finished by the next (older) chunk
    }
    if (pos === 0 && carry.length && visit(carry.toString('utf8')) === false) return { bytes, reachedStart: true, stopped: true };
    return { bytes, reachedStart: pos === 0, stopped: false };
  } catch { return null; } finally { try { closeSync(fd); } catch { /* ignore */ } }
}

/**
 * Read main.log (and main1.log when main.log does not reach back far enough) for the switch `sw` (ms). Never throws.
 * o: { sw, logDir (default: the app's, connsets.mjs appLogDir; tests always pass one), maxBytes (default MAX_PASS_BYTES), zone (tests) }
 * @returns {{ok:false, why:string} | {ok:true, complete:boolean, partial:boolean, failedAfter:string[], failedBefore:string[], chronic:string[], ccdLines:number, bytes:number}}
 *   `complete` = the read reached a line from before the switch (a log that does not reach back to it cannot prove that nothing failed since).
 */
export function scanSwitchLog(ctx, o = {}) {
  try {
    const sw = o.sw;
    if (!Number.isFinite(sw)) return { ok: false, why: 'no-switch' };
    const dir = o.logDir !== undefined ? o.logDir : appLogDir(ctx);
    if (!dir) return { ok: false, why: 'no-log-dir' };
    // `sw` is the waiter's DETECTION of the sign-in, up to GAP_MS after it (connsets.mjs): a failure logged in that gap already belongs to the new account.
    // The "after" boundary and the 24 h look-back both move back by it. The look-back also starts after the previous switch's own sign-in churn (o.prevSw plus
    // SETTLE_MS), so a server that failed at each of two switches in a day (the sign-in's own noise) is not "chronic" for the second one.
    const boundary = sw - GAP_MS;
    const lo = Math.max(boundary - PRE_WINDOW_MS, Number.isFinite(o.prevSw) && o.prevSw < sw ? Math.min(o.prevSw + SETTLE_MS, boundary) : -Infinity);
    const after = new Set(); const before = new Set();
    let partial = false; let ccdLines = 0; let oldest = null;
    const visit = (line) => {
      if (line.indexOf('[') < 0) return true;
      const p = parseLogLine(line);
      if (!p) return true;
      const t = localLogTime(p.wall, o.zone);
      if (t === null) return true;   // a wall time in the skipped hour of a clock change: never guessed
      if (t < lo) { if (oldest === null || t < oldest) oldest = t; return false; }
      if (oldest === null || t < oldest) oldest = t;
      const isAfter = t >= boundary;
      if (isAfter && p.ccd) ccdLines++;
      if (p.kind === 'failed') (isAfter ? after : before).add(p.server);
      else if (p.kind === 'partial' && isAfter) partial = true;
      return true;
    };
    let left = o.maxBytes ?? MAX_PASS_BYTES; let bytes = 0; let any = false;
    for (const f of ['main.log', 'main1.log']) {
      const r = readBackward(join(dir, f), left, visit);
      if (!r) { if (f === 'main.log') return { ok: false, why: 'no-log' }; break; }
      any = true; bytes += r.bytes; left -= r.bytes;
      if (r.stopped || !r.reachedStart || left <= 0) break;   // the look-back is reached, or the byte budget is used up
    }
    if (!any) return { ok: false, why: 'no-log' };
    const failedAfter = [...after].sort();
    const chronic = failedAfter.filter((n) => before.has(n));
    return { ok: true, complete: oldest !== null && oldest <= boundary, partial, failedAfter, failedBefore: [...before].sort(), chronic, ccdLines, bytes };
  } catch (e) { return { ok: false, why: `error: ${String(e?.message ?? e).slice(0, 80)}` }; }
}

/** The sign-in recorded just before the switch `sw` in switch-history.json (ms), or null (none, or the file cannot be read). Read only. */
export function previousSwitchMs(acc, sw) {
  try {
    const raw = JSON.parse(readFileSync(join(acc, 'switch-history.json'), 'utf8'));
    let prev = null;
    for (const e of Array.isArray(raw) ? raw : []) {
      const ms = typeof e?.at === 'number' ? e.at : Date.parse(e?.at);
      if (Number.isFinite(ms) && ms < sw && (prev === null || ms > prev)) prev = ms;
    }
    return prev;
  } catch { return null; }
}

/* ------------------------------------------------------------------ the per-switch cache */

/** The cached scan for the switch `sw` when it is still good at `now`, else null. Never throws. */
export function readEvidenceCache(ctx, sw, now) {
  try {
    const c = JSON.parse(readFileSync(evidenceCacheFile(ctx), 'utf8'));
    if (!c || c.v !== 1 || c.sw !== sw || !Number.isFinite(c.scannedAt) || !Array.isArray(c.failedAfter) || !Array.isArray(c.chronic)) return null;
    const age = now - c.scannedAt;
    const fresh = age >= 0 && age < (now - sw >= CACHE_SWITCH_MAX_MS ? CACHE_OLD_MAX_AGE_MS : CACHE_MAX_AGE_MS);
    return fresh ? c : null;
  } catch { return null; }
}

function writeEvidenceCache(ctx, c) {
  const file = evidenceCacheFile(ctx); const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(tmp, JSON.stringify(c));
    renameSync(tmp, file);   // the same content from any writer: no lock
  } catch { try { unlinkSync(tmp); } catch { /* ignore */ } /* a cache that did not write only costs the next session a scan */ }
}

/** The log facts for the switch: the cache, else one scan (then cached). {ok:false, why} when the log cannot be read. source: 'cache'|'scan'. */
export function logEvidence(ctx, o = {}) {
  const now = o.now ?? ctx.now();
  const hit = o.noCache ? null : readEvidenceCache(ctx, o.sw, now);
  if (hit) return { ok: true, source: 'cache', complete: hit.complete !== false, partial: !!hit.partial, failedAfter: hit.failedAfter, chronic: hit.chronic, ccdLines: hit.ccdLines ?? 0 };
  const s = scanSwitchLog(ctx, o);
  if (!s.ok) return s;
  const c = { v: 1, sw: o.sw, scannedAt: now, partial: s.partial, failedAfter: s.failedAfter.slice(0, MAX_STORED), chronic: s.chronic.slice(0, MAX_NAMES), ccdLines: s.ccdLines, complete: s.complete };
  writeEvidenceCache(ctx, c);
  return { ok: true, source: 'scan', complete: s.complete, partial: s.partial, failedAfter: c.failedAfter, chronic: c.chronic, ccdLines: s.ccdLines };
}

/* ------------------------------------------------------------------ what the session's transcript uses */

/** The tool-server ids a session's own tool calls used (connuse.mjs, cached per transcript): a Set, or null when the transcript cannot be read. */
export function usedServerIds(ctx, transcript) {
  try { return usedToolIds(transcript, { cacheDir: accPath(ctx, 'connector-use') }); } catch { return null; }
}

/** True when the ids hold the tool prefix Claude Code gives a server of this name (`plugin:discord:discord` -> `plugin_discord_discord`, `Filesystem` -> `filesystem`). */
export function serverUsed(ids, name) {
  return !!ids && ids.has(sanitizeName(name));
}

/**
 * The plugin and local servers a session's transcript calls, as names: `plugin_<p>_<s>` -> `plugin:<p>:<s>`, any other id as it is (uuids and `claude_ai_*`
 * connectors left out: those are the remote connectors the snapshot check covers). null when the transcript cannot be read.
 */
export function usedServerNames(ctx, transcript) {
  const ids = usedServerIds(ctx, transcript);
  if (!ids) return null;
  const out = [];
  for (const id of ids) {
    if (/^[0-9a-f-]{36}$/.test(id) || id.startsWith('claude_ai_')) continue;
    const m = /^plugin_([^_]+)_(.+)$/.exec(id);
    out.push(m ? `plugin:${m[1]}:${m[2]}` : id);
  }
  return [...new Set(out)].sort();
}

/* ------------------------------------------------------------------ the gate */

/**
 * Why this session should be told to check its connectors, from what the plugin can see. Never throws: a step that fails adds `unknown`.
 * o: { sid, active, sw, sets, transcript, rec (the session's parsed record), now, logDir, zone, maxBytes, exp, used }
 *   `exp` / `used` = expectedFor / usedExpected results when the caller has them already (reconnectCheck does); else they are computed here.
 * @returns {Promise<{reasons:string[], suspects:string[], chronic:string[], source:string}>}
 */
export async function reconnectEvidence(ctx, o = {}) {
  const now = o.now ?? ctx.now();
  const reasons = []; const suspects = new Set(); let chronic = []; let source = 'none';
  const add = (r, names = []) => { if (!reasons.includes(r)) reasons.push(r); for (const n of names) suspects.add(n); };
  let incomplete = false;
  let ids = null;
  try { ids = o.ids ?? usedServerIds(ctx, o.transcript); } catch { ids = null; }
  if (!ids) add('unknown');   // the transcript is not found or not readable
  let exp = { names: [], partial: false };
  try { exp = o.exp ?? expectedFor(ctx, o.active, o.sets ?? readSets(ctx)); } catch { add('unknown'); }

  // 1. the app's log: a partial-set announcement, a failed server this session uses, and the chronic list
  try {
    const ev = logEvidence(ctx, { sw: o.sw, prevSw: o.prevSw ?? previousSwitchMs(ctx.acc, o.sw), now, logDir: o.logDir, zone: o.zone, maxBytes: o.maxBytes });
    source = ev.ok ? ev.source : 'none';
    if (!ev.ok || ev.ccdLines === 0) add('unknown');
    else {
      incomplete = ev.complete === false;
      chronic = ev.chronic.map(cleanServerName).filter(Boolean).slice(0, MAX_NAMES);
      if (ev.partial) add('partial-set');
      const fresh = ev.failedAfter.filter((n) => !ev.chronic.includes(n) && serverUsed(ids, n));
      if (fresh.length) add('server-failed', fresh);
    }
  } catch { add('unknown'); }

  // 2. the captured set is not settled yet (the app announces 4, then 8, then 9 connectors after a sign-in)
  try {
    if (!exp.names.length) add('unknown');   // no list: nothing to compare
    else if (exp.partial) add('partial-set');
  } catch { add('unknown'); }

  // 3. the session's own snapshot of the connectors
  try {
    const snap = entriesOf(o.rec);
    if (!snap) add('unknown');   // a record with no remoteMcpServersConfig: nothing to compare
    else if (exp.names.length) {
      const used = o.used ?? await usedExpected(ctx, exp, o.transcript, o.rec);
      for (const name of used) {
        const c = (exp.conns ?? []).find((x) => x.name === name);
        if (!c) continue;
        const have = snap.filter((e) => connectorKey(e) === connectorKey(c));
        // the current id is among the entries, or an entry or the set has no id to compare: not stale
        if (!have.length || !have.some((e) => !e.uuid || !c.uuid || e.uuid === c.uuid)) add('stale-snapshot', [name]);
      }
    }
  } catch { add('unknown'); }

  // 4. a plugin-managed local entry the session uses was added or adopted at this switch
  try { for (const n of localEntryReason(ctx, ids, o.sw)) add('local-entry', [n]); } catch { add('unknown'); }

  if (!reasons.length && incomplete) add('unknown');   // the log does not reach back to the switch: it cannot say that nothing failed since
  return { reasons, suspects: [...suspects].slice(0, MAX_NAMES), chronic, source };
}

/**
 * Names of local entries (localentries.mjs record) the session uses that the plugin added or adopted at or after the switch (same slack as the log scan), and
 * that are loaded for this account (not held). The record's own `addedAt` (stamped by the pass that adds or adopts the entry, never re-stamped) says when. The
 * row in `last.entries` is no evidence: the next pass rewrites it as 'ok', and `last.at` is re-stamped every 5 minutes while nothing changes. A record from before
 * 0.11.0 has no `addedAt`: the row's own action ('added' or 'adopted', state 'loaded') still counts for the few minutes it survives.
 */
function localEntryReason(ctx, ids, sw) {
  if (!ids) return [];
  const rec = readLocalRecord(ctx);
  const boundary = sw - GAP_MS;
  const out = [];
  for (const [name, e] of Object.entries(rec.entries)) {
    if (e.held || !serverUsed(ids, name)) continue;
    if (e.addedAt >= boundary) { out.push(name); continue; }
    const row = rec.last?.at >= boundary ? rec.last.entries.find((r) => r.name === name) : null;
    if (row && row.state === 'loaded' && (row.action === 'added' || row.action === 'adopted')) out.push(name);
  }
  return out;
}
