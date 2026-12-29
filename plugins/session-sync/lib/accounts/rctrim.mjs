/**
 * rctrim.mjs - the trim of bookkeeping rows in very long chats (0.13.0, fix 4).
 *
 * Over about 100,000 rows the Remote Control history of a chat is hidden. Most of a long chat's rows are real messages, but a good part are
 * bookkeeping rows the CLI re-appends every turn (mode, custom-title, agent-name, last-prompt, frame-link, pr-link, atis-latch, bridge-session,
 * queue-operation). Only the superseded ones are dropped (the rules of the lead's slim.mjs, ported byte-safe):
 *   mode / custom-title / agent-name / last-prompt: keep the last; frame-link without frameUrl, pr-link per url, atis-latch per value: keep the last;
 *   bridge-session: keep the last 100; queue-operation: cut only at a point where the queue was empty and at least 200 later ones remain.
 * A row with a uuid is never dropped. A row that does not parse is never dropped. Every kept row is copied byte for byte, whatever its line
 * ending, and a missing last newline stays missing.
 *
 * A failed check always leaves the original untouched. The order: read 1 (decide, nothing written), read 2 (write the temp file next to the
 * source and hash the rows that are not bookkeeping), read 3 (read the temp file back: same hash, same counts), then under the accounts lock:
 * the process list again, the file unchanged, a full size-checked backup, the file unchanged once more, the swap. An unknown process list, a
 * running process, low disk or a changed file means no write. Off by default (config rcTrim.enabled); `accounts rc-trim` applies by hand.
 *
 * No process is started here except through proc.mjs (hidden). Never throws out of trimStep / trimOne.
 */

import { openSync, closeSync, statSync, copyFileSync, mkdirSync, unlinkSync, renameSync, utimesSync, statfsSync, writeSync, readdirSync } from 'node:fs';
import { pidAlive } from '../lock.mjs';
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { RC_TRIM_DEFAULTS } from '../config.mjs';
import { accPath, readJson, writeJsonAtomic, withAccountsLock } from './state.mjs';
import { readSignedIn } from './appstate.mjs';
import { accountRecords, bySession, eligible, findTranscript, defaultProjects, stamp, pruneBackups } from './rcrestore.mjs';
import { liveCliIds } from './proc.mjs';
import { cleanIdentityTemps } from './transcript-identity.mjs';
import { idleStopHomeBar } from '../home/state.mjs';
import { claudeAlive } from './proc.mjs';

export { RC_TRIM_DEFAULTS };

/** Bump when the row rules change: every state entry is then forgotten (a chat is looked at again). */
export const TRIM_RULES = 1;
export const TRIM_MIN_BYTES = 8 * 1024 * 1024;
export const TRIM_CHUNK = 4 * 1024 * 1024;
export const TRIM_QUIET_MS = 120 * 1000;
export const TRIM_IDLE_MS = 30 * 60 * 1000;   // rcTrim.idleStop: a live chat is stopped only after this long without a write
export const TRIM_QUIT_QUIET_MS = 10 * 1000;   // trim at quit: the CLIs are gone, only a last write has to settle
export const TRIM_EVERY_MS = 30 * 60 * 1000;
export const TRIM_OVER_LIMIT = 100000;
export const TRIM_REGROW = 5000;
export const TRIM_BRIDGE_KEEP = 100;
export const TRIM_QUEUE_AFTER = 200;
export const TRIM_MTIME_BUMP_MS = 2000;
/** Final round (T2): after the n-th error in a row on the same unchanged chat it is passed over for this long (the last value for every later error). */
export const TRIM_ERROR_WAIT_MS = [60 * 60 * 1000, 4 * 60 * 60 * 1000, 24 * 60 * 60 * 1000];

export const trimStateFile = (ctx) => accPath(ctx, 'rc-trim.json');

const lc = (s) => String(s ?? '').toLowerCase();

/* ------------------------------------------------------------------ rows */

/**
 * The rows of `file` up to `size` bytes, one at a time: { buf (the row without its \n; a \r stays in it), nl (true when a \n ended it) }.
 * Reads `chunk` bytes at a time (a new buffer per read, so a yielded row stays valid); holds one chunk and the part of one row that spans chunks.
 * o: { chunk, onRead(bytes) }
 */
export async function* rowsOf(file, size, o = {}) {
  const chunk = o.chunk ?? TRIM_CHUNK;
  const fh = await open(file, 'r');
  try {
    let pos = 0;
    let carry = [];
    while (pos < size) {
      const buf = Buffer.allocUnsafe(Math.min(chunk, size - pos));
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead <= 0) break;
      o.onRead?.(bytesRead);
      pos += bytesRead;
      const data = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
      let from = 0;
      for (let i = data.indexOf(10, from); i !== -1; i = data.indexOf(10, from)) {
        const part = data.subarray(from, i);
        if (carry.length) { carry.push(part); yield { buf: Buffer.concat(carry), nl: true }; carry = []; } else yield { buf: part, nl: true };
        from = i + 1;
      }
      if (from < data.length) carry.push(data.subarray(from));
    }
    if (carry.length) yield { buf: carry.length === 1 ? carry[0] : Buffer.concat(carry), nl: false };
  } finally { await fh.close(); }
}

const CAND = /^\{"type":"(mode|custom-title|agent-name|last-prompt|frame-link|pr-link|queue-operation|bridge-session|atis-latch)"/;
const LAST = new Set(['mode', 'custom-title', 'agent-name', 'last-prompt']);

/**
 * Is this row a bookkeeping candidate? Only a row that starts with a known type, parses, is an object and has no uuid field.
 * @returns {null | {type:string, key:string|null, op?:string}}  null = never dropped
 */
export function classifyRow(buf) {
  const head = buf.latin1Slice(0, Math.min(buf.length, 64));
  const m = CAND.exec(head);
  if (!m) return null;
  let j; try { j = JSON.parse(buf.toString('utf8')); } catch { return null; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  if (Object.hasOwn(j, 'uuid')) return null;   // a row with a uuid is part of the conversation
  const type = m[1];
  if (type === 'bridge-session') return { type, key: null };
  if (type === 'queue-operation') return { type, key: null, op: j.operation };
  const key = type === 'atis-latch' ? `latch:${j.atis}` : LAST.has(type) ? type : type === 'frame-link' ? (j.frameUrl ? null : 'frame-count') : `pr:${j.prUrl}`;
  return { type, key };
}

/**
 * Read 1: which rows go. Nothing is written. The decision is a small plan (indexes only): keepLast (row indexes to keep for keyed rows),
 * bridgeCut (bridge-session rows before this index go), queueCut (queue-operation rows up to this index go), expected dropped counts.
 */
export async function planTrim(file, size, o = {}) {
  let n = 0;
  const keyLast = new Map(); const keyCount = new Map();
  const bridge = []; const zero = []; let depth = 0; let qn = 0;
  for await (const r of rowsOf(file, size, o)) {
    const i = n++;
    const c = classifyRow(r.buf);
    if (!c) continue;
    if (c.type === 'bridge-session') { bridge.push(i); continue; }
    if (c.type === 'queue-operation') { qn++; depth = c.op === 'enqueue' ? depth + 1 : c.op === 'popAll' ? 0 : Math.max(0, depth - 1); if (depth === 0) zero.push([i, qn]); continue; }
    if (c.key) { keyLast.set(c.key, i); keyCount.set(c.key, (keyCount.get(c.key) ?? 0) + 1); }
  }
  let queueCut = -1; let queueDrop = 0;
  for (let k = zero.length - 1; k >= 0; k--) if (qn - zero[k][1] >= TRIM_QUEUE_AFTER) { queueCut = zero[k][0]; queueDrop = zero[k][1]; break; }
  const bridgeCut = bridge.length > TRIM_BRIDGE_KEEP ? bridge[bridge.length - TRIM_BRIDGE_KEEP] : -1;
  const keep = new Set(keyLast.values());
  let keyedDrop = 0; for (const v of keyCount.values()) keyedDrop += v - 1;
  const bridgeDrop = bridge.length > TRIM_BRIDGE_KEEP ? bridge.length - TRIM_BRIDGE_KEEP : 0;
  const dropped = { 'bridge-session': bridgeDrop, 'queue-operation': queueDrop };
  for (const [k, v] of keyCount) { const t = k.startsWith('latch:') ? 'atis-latch' : k.startsWith('pr:') ? 'pr-link' : k === 'frame-count' ? 'frame-link' : k; dropped[t] = (dropped[t] ?? 0) + v - 1; }
  const total = bridgeDrop + queueDrop + keyedDrop;
  return { rows: n, keep, bridgeCut, queueCut, expected: total, dropped: Object.fromEntries(Object.entries(dropped).filter(([, v]) => v > 0)), queuedAtEnd: depth };
}

/** Does the plan drop this row? */
function dropsRow(plan, i, c) {
  if (!c) return false;
  if (c.type === 'bridge-session') return i < plan.bridgeCut;
  if (c.type === 'queue-operation') return i <= plan.queueCut;
  return c.key ? !plan.keep.has(i) : false;
}

const hashRow = (h, r) => { h.update(r.buf); h.update(r.nl ? NL : NONL); };
const NL = Buffer.from([10]); const NONL = Buffer.alloc(0);

/**
 * Read 2: write the temp file. Returns what was written and the hash of every row that is not a bookkeeping candidate (other).
 * Throws {code:'plan-mismatch'} when the source no longer matches the plan (it changed between the reads).
 */
export async function writeTrimmed(file, tmp, size, plan, o = {}) {
  const fd = openSync(tmp, 'wx');
  const outHash = createHash('sha256'); const other = createHash('sha256');
  let rows = 0; let kept = 0; let dropped = 0; let otherCount = 0; let bytes = 0;
  const pending = []; let pendingBytes = 0;
  const flush = () => { if (!pending.length) return; const b = Buffer.concat(pending); pending.length = 0; pendingBytes = 0; let p = 0; while (p < b.length) p += writeSync(fd, b, p, b.length - p); };
  try {
    for await (const r of rowsOf(file, size, o)) {
      const i = rows++;
      const c = classifyRow(r.buf);
      if (dropsRow(plan, i, c)) { dropped++; continue; }
      kept++;
      if (!c) { hashRow(other, r); otherCount++; }
      hashRow(outHash, r);
      pending.push(r.buf); if (r.nl) pending.push(NL);
      pendingBytes += r.buf.length + (r.nl ? 1 : 0); bytes += r.buf.length + (r.nl ? 1 : 0);
      if (pendingBytes >= (o.writeChunk ?? TRIM_CHUNK)) flush();
    }
    flush();
  } finally { closeSync(fd); }
  if (rows !== plan.rows || dropped !== plan.expected) throw Object.assign(new Error('the file changed between the reads'), { code: 'plan-mismatch' });
  return { rows, kept, dropped, otherCount, otherSha: other.digest('hex'), keptSha: outHash.digest('hex'), bytes };
}

/** Read 3: the temp file read back. Same classification, same hashes. */
export async function readBack(tmp, o = {}) {
  const size = statSync(tmp).size;
  const outHash = createHash('sha256'); const other = createHash('sha256');
  let rows = 0; let otherCount = 0;
  for await (const r of rowsOf(tmp, size, o)) {
    rows++;
    if (!classifyRow(r.buf)) { hashRow(other, r); otherCount++; }
    hashRow(outHash, r);
  }
  return { rows, otherCount, otherSha: other.digest('hex'), keptSha: outHash.digest('hex'), size };
}

/** The row count of a file (bytes 10 counted by stream, a last row without a newline counted). */
export async function countRows(file, size, o = {}) {
  let n = 0;
  for await (const r of rowsOf(file, size, o)) { void r; n++; }
  return n;
}

/* ------------------------------------------------------------------ state */

function emptyState() { return { v: 1, rules: TRIM_RULES, files: {} }; }

export function loadTrimState(ctx) {
  const s = readJson(trimStateFile(ctx), null);
  if (!s || typeof s !== 'object' || s.v !== 1 || s.rules !== TRIM_RULES || !s.files || typeof s.files !== 'object') return emptyState();   // new rules: every chat is looked at again
  return s;
}
function saveTrimState(ctx, s) {
  const keys = Object.keys(s.files);
  if (keys.length > 300) for (const k of keys.sort((a, b) => (s.files[b].at ?? 0) - (s.files[a].at ?? 0)).slice(300)) delete s.files[k];
  try { writeJsonAtomic(trimStateFile(ctx), s); } catch { /* a missing state only means a recount */ }
}
/** The row count the state knows for this file now (by size + mtime), else null: the file is counted again. */
const rowsFor = (e, c) => {
  if (!e) return null;
  if (e.seen && e.seen.size === c.size && e.seen.mtimeMs === c.mtimeMs) return e.seen.rows;
  if (e.size === c.size && e.mtimeMs === c.mtimeMs) { const r = Number.isFinite(e.rowsAfter) ? e.rowsAfter : e.rowsBefore; return Number.isFinite(r) ? r : null; }
  return null;
};

/**
 * T2: is this chat still being passed over for an error? entry.fail = { at, n, size, mtimeMs } is written by trimStep after an error on an unchanged file; it counts
 * only while the file has the size it had then (a changed size forgets it), and for TRIM_ERROR_WAIT_MS[n - 1] from `at`.
 */
export function trimErrorHold(entry, c, now) {
  const f = entry?.fail;
  if (!f || !Number.isFinite(f.at) || !Number.isFinite(f.n) || f.size !== c.size) return false;
  return now - f.at < TRIM_ERROR_WAIT_MS[Math.min(Math.max(f.n, 1), TRIM_ERROR_WAIT_MS.length) - 1];
}

/** Is a chat with `rows` rows due, given its last state entry? (the retry rules of the plan) */
export function trimDue(entry, rows, settings = RC_TRIM_DEFAULTS) {
  if (rows < settings.rows) return false;
  if (!entry) return true;
  switch (entry.status) {
    case 'trimmed': case 'nothing-to-trim': return rows >= (entry.rowsAfter ?? entry.rowsBefore ?? 0) + TRIM_REGROW;
    case 'over-limit': return rows < (entry.rowsAfter ?? Infinity);
    case 'check-failed': return false;
    default: return true;   // counted, busy
  }
}

/**
 * 0.14.1: the reconnect's question "is this chat queued for trimming?" as a function (cli) => boolean, from the state the trim step keeps (no
 * transcript is read). undefined = no hold: the trim or rcTrim.holdReconnect is off. A chat that stays after an error is not queued.
 */
export function trimHold(ctx, settings = RC_TRIM_DEFAULTS) {
  if (settings.enabled !== true || settings.holdReconnect === false) return undefined;
  const { files } = loadTrimState(ctx);
  return (cli) => {
    const e = files[lc(cli)];
    if (!e || e.fail) return false;
    const rows = e.seen?.rows ?? e.rowsAfter ?? e.rowsBefore;
    return Number.isFinite(rows) && trimDue(e, rows, settings);
  };
}

/* ------------------------------------------------------------------ gates and swap */

function freeBytes(file, o = {}) {
  try {
    const st = (o.statfs ?? statfsSync)(dirname(file));
    const free = Number(st.bavail) * Number(st.bsize);
    return Number.isFinite(free) ? free : null;
  } catch { return null; }
}

async function readLive(ctx, o) {
  const f = 'liveCliIds' in o ? o.liveCliIds : () => liveCliIds({ platform: o.platform ?? ctx.platform, timeoutMs: o.cimTimeoutMs });
  const v = typeof f === 'function' ? await f() : f;
  return v == null ? null : new Set([...v].map(lc));
}

const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* none */ } };
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * The swap: rename the finished temp file over the target, retried with a short backoff while another process holds the file (Windows).
 * Unlike transcript-identity's replaceFile there is NO in-place fallback (that reads the whole temp file and truncates the target): when the
 * target stays busy the swap fails with {code:'busy'} and the original is untouched. The target is checked unchanged before every try.
 */
export function swapFile(tmp, file, st0, o = {}) {
  const rn = o.renameFn ?? renameSync; const sl = o.sleepFn ?? sleepSync; const gaps = o.backoffMs ?? [20, 50, 100, 200, 400];
  const unchanged = () => { const st = statSync(file); if (st.size !== st0.size || st.mtimeMs !== st0.mtimeMs) throw Object.assign(new Error('file-changed'), { code: 'file-changed' }); };
  for (let i = 0; i <= gaps.length; i++) {
    unchanged();
    try { rn(tmp, file); return; } catch (e) {
      if (!BUSY.has(e?.code)) throw e;
      if (i === gaps.length) throw Object.assign(new Error('busy'), { code: 'busy' });
      sl(gaps[i]);
    }
  }
}

const sizeOk = (p, size) => { try { return statSync(p).size === size; } catch { return false; } };
const rm = (p) => { try { unlinkSync(p); } catch { /* gone */ } };

/* ------------------------------------------------------------------ one file */

/**
 * Trim one chat's transcript (reads 1 to 3, then the guarded swap). Never throws.
 * c: { file (the transcript), cli (cliSessionId), id (record id), running (record.isRunning) }
 * o: { dryRun (read and verify, never swap), now, quietMs, liveCliIds (function|Set|null), statfs, onRead, chunk, renameFn, sleepFn, backoffMs, log(line),
 *      writeGate() (async; a reason here, asked right before the swap, means no write), beforeSwap(file) (test seam: runs inside the lock right before the backup), afterRead(file) (test seam: runs between read 2 and read 3), settings }
 * @returns {Promise<{status:'trimmed'|'over-limit'|'nothing-to-trim'|'would-trim'|'check-failed'|'busy'|'skipped'|'error', reason?:string, id, cli, rowsBefore?, rowsAfter?, dropped?, backup?, bytesBefore?, bytesAfter?}>}
 */
export async function trimOne(ctx, c, o = {}) {
  const dry = o.dryRun === true;
  const now = () => o.now ?? ctx.now();
  const res = (status, extra = {}) => ({ status, id: c.id, cli: c.cli, ...extra });
  const tmp = `${c.file}.trim-${process.pid}.tmp`;
  const state = () => loadTrimState(ctx);
  const remember = (entry) => { const s = state(); const prev = s.files[c.cli]; s.files[c.cli] = { ...entry, ...(entry.status === 'over-limit' && prev?.status === 'over-limit' && prev.reported ? { reported: true } : {}) }; saveTrimState(ctx, s); };
  try {
    let st0; try { st0 = statSync(c.file); } catch { return res('skipped', { reason: 'no-transcript' }); }
    if (c.running === true) return res('skipped', { reason: 'running' });
    if (now() - st0.mtimeMs < (o.quietMs ?? TRIM_QUIET_MS)) return res('skipped', { reason: 'recent' });
    const free = freeBytes(c.file, o);
    if (free === null) return res('skipped', { reason: 'disk-unknown' });
    if (free < 3 * st0.size) return res('skipped', { reason: 'low-disk' });
    const live = await readLive(ctx, o);   // 0.14.1: the dry run too, so it never reports a chat a live run would skip
    if (live === null) return res('skipped', { reason: 'unknown-processes' });
    if (live.has(lc(c.cli))) return res('skipped', { reason: 'live' });

    const plan = await planTrim(c.file, st0.size, o);
    const at = now();
    const entryBase = { size: st0.size, mtimeMs: st0.mtimeMs, rowsBefore: plan.rows, at };
    if (plan.expected === 0) {
      const over = plan.rows > TRIM_OVER_LIMIT;
      const status = over ? 'over-limit' : 'nothing-to-trim';
      if (!dry) remember({ ...entryBase, rowsAfter: plan.rows, status });
      return res(dry ? 'would-trim' : status, { rowsBefore: plan.rows, rowsAfter: plan.rows, dropped: {}, ...(dry ? { wouldDrop: 0 } : {}) });
    }

    let w;
    try {
      w = await writeTrimmed(c.file, tmp, st0.size, plan, o);
      o.afterRead?.(c.file);
      const after = statSync(c.file);
      if (after.size !== st0.size || after.mtimeMs !== st0.mtimeMs) throw Object.assign(new Error('changed'), { code: 'source-changed' });
      const b = await readBack(tmp, o);
      if (b.rows !== w.kept || b.rows + w.dropped !== plan.rows || b.otherCount !== w.otherCount || b.otherSha !== w.otherSha || b.keptSha !== w.keptSha || b.size !== w.bytes) {
        throw Object.assign(new Error('the finished copy does not match'), { code: 'check-failed' });
      }
    } catch (e) {
      rm(tmp);
      if (e?.code === 'source-changed') return res('busy', { reason: 'file-changed' });
      if (e?.code === 'plan-mismatch') return res('busy', { reason: 'file-changed' });
      // R3: 'check-failed' (never tried again) is the verdict on a real mismatch between the copy and the original only; a read or write error
      // (EIO, ENOSPC, EEXIST, EBUSY) says nothing about the copy: nothing is remembered, the chat is tried again at a later step
      if (e?.code !== 'check-failed') return res('error', { reason: e?.code ?? e?.message ?? 'error' });
      if (!dry) remember({ ...entryBase, rowsAfter: null, status: 'check-failed' });
      return res('check-failed', { reason: 'mismatch' });
    }
    const rowsAfter = w.kept;
    const out = { rowsBefore: plan.rows, rowsAfter, dropped: plan.dropped, bytesBefore: st0.size, bytesAfter: w.bytes };
    if (dry) { rm(tmp); return res('would-trim', out); }

    // the swap: under the accounts lock, with every gate once more
    const lock = await withAccountsLock(ctx, async () => {
      try {
        const live2 = await readLive(ctx, o);
        if (live2 === null) return res('skipped', { reason: 'unknown-processes' });
        if (live2.has(lc(c.cli))) return res('skipped', { reason: 'live' });
        const same = (s) => s.size === st0.size && s.mtimeMs === st0.mtimeMs;
        if (!same(statSync(c.file))) return res('busy', { reason: 'file-changed' });
        o.beforeSwap?.(c.file);
        if (!same(statSync(c.file))) return res('busy', { reason: 'file-changed' });
        const dir = accPath(ctx, 'rc-restore', 'backup', stamp(now()));
        mkdirSync(dir, { recursive: true });
        const backup = join(dir, `${c.cli}.trim.jsonl`);
        try { copyFileSync(c.file, backup); } catch (e) { rm(backup); return res('error', { reason: `backup-failed: ${e?.code ?? e?.message}` }); }
        if (!sizeOk(backup, st0.size)) { rm(backup); return res('error', { reason: 'backup-size' }); }
        if (!same(statSync(c.file))) return res('busy', { reason: 'file-changed' });
        const bump = Math.min(now(), st0.mtimeMs + TRIM_MTIME_BUMP_MS);
        try { utimesSync(tmp, bump / 1000, bump / 1000); } catch { /* the swap itself matters */ }
        const no = await o.writeGate?.();   // the last thing before the write
        if (no) { rm(backup); return res('skipped', { reason: no }); }
        try { swapFile(tmp, c.file, st0, o); } catch (e) { return res('busy', { reason: e?.code === 'file-changed' ? 'file-changed' : (e?.code ?? 'swap-failed') }); }
        const fin = statSync(c.file);
        const status = rowsAfter > TRIM_OVER_LIMIT ? 'over-limit' : 'trimmed';
        remember({ size: fin.size, mtimeMs: fin.mtimeMs, rowsBefore: plan.rows, rowsAfter, at: now(), status });
        try { pruneBackups(ctx, now()); } catch { /* best effort */ }
        return res(status, { ...out, bytesAfter: fin.size, backup });
      } finally { rm(tmp); }
    });
    if (!lock.ok) { rm(tmp); return res('busy', { reason: 'locked' }); }
    return lock.value;
  } catch (e) {
    rm(tmp);
    return res('error', { reason: e?.message ?? String(e) });
  }
}

/* ------------------------------------------------------------------ candidates and the step */

/** Eligible local chats of `acct` with a transcript of at least `minBytes`, biggest first: [{id, cli, file, size, mtimeMs, running}]. */
export function trimCandidates(ctx, acct, o = {}) {
  const out = [];
  const projects = o.projects ?? defaultProjects();
  const min = o.minBytes ?? TRIM_MIN_BYTES;
  for (const g of bySession(accountRecords(ctx, acct))) {
    const rec = g.rec;
    if (!eligible(rec)) continue;
    if (o.skipCli?.has(lc(rec.cliSessionId))) continue;   // 0.13.0: the waiter passes the chats it repaired or queued for repair in this very pass
    const file = findTranscript(projects, rec);
    if (!file) continue;
    let st; try { st = statSync(file); } catch { continue; }
    if (st.size < min) continue;
    out.push({ id: rec.sessionId, cli: lc(rec.cliSessionId), file, size: st.size, mtimeMs: st.mtimeMs, running: rec.isRunning === true, title: rec.title ?? '' });
  }
  return out.sort((a, b) => b.size - a.size);
}

/**
 * 0.13.0 (A6): the temp file of a trim whose process died (`<chat>.jsonl.trim-<pid>.tmp`, up to the size of the chat) is removed at the next step; one whose process
 * still lives (a trim under way, here or in another waiter) is left alone. `files` = transcripts; each folder is listed once. Returns how many were removed. Never throws.
 */
export function cleanTrimTemps(files, o = {}) {
  let removed = 0;
  const alive = o.pidAlive ?? pidAlive;
  const dirs = new Map();
  for (const f of files) { const d = dirname(f); if (!dirs.has(d)) dirs.set(d, new Set()); dirs.get(d).add(f.slice(d.length + 1)); }
  for (const [d, bases] of dirs) {
    let names; try { names = readdirSync(d); } catch { continue; }
    for (const n of names) {
      const m = /^(.+\.jsonl)\.trim-(\d+)\.tmp$/.exec(n);
      if (!m || !bases.has(m[1])) continue;
      if (alive(Number(m[2]))) continue;
      try { unlinkSync(join(d, n)); removed++; o.log?.(`rc-trim: removed the left-over temp file of a stopped trim (${m[1].slice(0, 8)})`); } catch { /* gone, or held */ }
    }
  }
  return removed;
}

/** One chat by `--id`: a record id (local_...), a CLI session id, or an 8+ character prefix of either. */
export function trimFindOne(ctx, acct, idArg, o = {}) {
  const want = lc(idArg).replace(/^local_/, '');
  if (want.length < 8) return null;
  const projects = o.projects ?? defaultProjects();
  const hits = [];
  for (const g of bySession(accountRecords(ctx, acct))) {
    const rec = g.rec;
    if (!rec.cliSessionId || rec.isArchived === true) continue;
    if (!lc(rec.cliSessionId).startsWith(want) && !lc(rec.sessionId).replace(/^local_/, '').startsWith(want)) continue;
    const file = findTranscript(projects, rec);
    if (file) hits.push({ id: rec.sessionId, cli: lc(rec.cliSessionId), file, running: rec.isRunning === true, title: rec.title ?? '' });
  }
  return hits.length === 1 ? hits[0] : (hits.length ? { ambiguous: hits.length } : null);
}

/**
 * The waiter's step (stage 2 hooks it in; this module never schedules itself): pick ONE due chat, trim it, return what happened. At most one
 * chat per TRIM_EVERY_MS (state.lastStepAt) unless o.force; only while the app runs (o.appRunning === false: nothing); off unless settings.enabled.
 * Every candidate is judged each step (0.14.1), also a throttled one: the stat is cheap, counting rows is a stream read done only for a file big enough to
 * hold settings.rows rows (a row is at least one byte) whose size or mtime changed since its cached count.
 * stopIdle(c) (0.14.1, only with settings.idleStop): when no due chat is free, one idle live chat that a trim brings to TRIM_OVER_LIMIT or less has its CLI
 * stopped by this and is trimmed. Resolves { ok, reason, attempted }. At most one stop is attempted per step: once it was, the step ends with that chat whatever came of
 * it, the throttle starts, and the outcome is kept in state.lastStop.
 * o: { settings ({enabled, rows}), stopIdle, appRunning, appClosed (a record's isRunning flag is then stale and ignored; the live process gate stays), acct, now, force, minBytes, projects, log(line), + trimOne's seams }
 * @returns {Promise<{ran:boolean, reason?:string, result?:object, line?:string, firstReport?:boolean}>}  line = the one log line for the waiter
 */
export async function trimStep(ctx, o = {}) {
  try {
    const settings = o.settings ?? RC_TRIM_DEFAULTS;
    if (settings.enabled !== true && o.force !== true) return { ran: false, reason: 'disabled' };
    if (o.appRunning === false) return { ran: false, reason: 'app-not-running' };
    const now = o.now ?? ctx.now();
    const acct = (o.acct ?? readSignedIn(ctx.userData)) || null;
    if (!acct) return { ran: false, reason: 'no-account' };
    const state = loadTrimState(ctx);
    let pick = null; let dirty = false; const due = [];
    let live; let unknown = false;   // P6: the process list, read once, only when a chat is due
    const quiet = o.quietMs ?? TRIM_QUIET_MS;
    let cands = trimCandidates(ctx, acct, { ...o, skipCli: undefined });   // a skipped chat is still judged, only not picked
    if (o.appClosed) cands = cands.map((c) => ({ ...c, running: false }));
    if (o.dryRun !== true) cleanTrimTemps(cands.map((c) => c.file), o);   // A6: the left-over temp file of a dead process
    if (o.dryRun !== true) cleanIdentityTemps(cands.map((c) => c.file), { now, pidAlive: o.pidAlive, log: o.log });   // R1: the same for a killed identity rewrite (only an old one whose chat is whole)
    for (const c of cands) {
      if (c.size < settings.rows) continue;
      let e = state.files[c.cli];
      let rows = rowsFor(e, c);
      if (rows === null) {
        try { rows = await countRows(c.file, c.size, o); } catch { continue; }   // one unreadable file must not stop the others
        // a chat with a verdict keeps it (the retry rules read it); the count of the changed file is cached beside it
        e = !e || e.status === 'counted' ? { ...(e?.fail ? { fail: e.fail } : {}), size: c.size, mtimeMs: c.mtimeMs, rowsBefore: rows, rowsAfter: null, at: now, status: 'counted' } : { ...e, seen: { size: c.size, mtimeMs: c.mtimeMs, rows } };
        state.files[c.cli] = e; dirty = true;
      }
      if (!trimDue(e, rows, settings)) continue;
      if (e?.fail && e.fail.size !== c.size) { delete e.fail; dirty = true; }   // T2: the file changed size since the error: forgotten
      if (trimErrorHold(e, c, now)) continue;   // T2: an error that stays must not hold up the chats after it
      due.push({ ...c, rows });
    }
    if (dirty && o.dryRun !== true) saveTrimState(ctx, state);
    if (o.force !== true && Number.isFinite(state.lastStepAt) && now - state.lastStepAt < TRIM_EVERY_MS) return { ran: false, reason: 'throttled' };
    const passedOver = []; const idle = []; let stopTried = false;
    for (const c of due) {
      if (o.skipCli?.has(c.cli)) { passedOver.push({ cli: c.cli, rows: c.rows, reason: 'repair-pending' }); continue; }
      // P6: a due chat that is running, live or just written is passed over (the next biggest gets its turn); the throttle starts only for a real attempt
      if (live === undefined) live = await readLive(ctx, o);
      if (live === null) { unknown = true; break; }
      const why = c.running === true ? 'running' : live.has(lc(c.cli)) ? 'live' : now - c.mtimeMs < quiet ? 'recent' : null;
      if (why) { passedOver.push({ cli: c.cli, rows: c.rows, reason: why }); if (why === 'live' && now - c.mtimeMs >= TRIM_IDLE_MS) idle.push(c); continue; }
      pick ??= c;
      if (o.dryRun !== true) break;   // a dry run goes on, to report every chat a live run would pass over
    }
    if (unknown) return { ran: false, reason: 'unknown-processes' };   // never "no process": nothing is trimmed, no throttle
    if (!pick && settings.idleStop === true && o.stopIdle && o.dryRun !== true) {
      // no usable home.json: cannot tell which chat is the home, so none is stopped this pass; the reason is kept, and logged when it changes
      const cannotTell = idle.length ? idleStopHomeBar(ctx) : null;
      if (idle.length && (state.idleBlocked?.reason ?? null) !== cannotTell) {
        if (cannotTell) { state.idleBlocked = { reason: cannotTell, at: now }; o.log?.(`rc-trim: no idle chat is stopped (${cannotTell}): the home chat is not known, set it with "accounts home set"`); }
        else delete state.idleBlocked;
        saveTrimState(ctx, state);
      }
      for (const c of cannotTell ? [] : idle) {
        if (idleStopHomeBar(ctx, { id: c.id, clis: [c.cli] })) continue;   // not even read
        const was = state.idleSkip?.[c.cli];   // refused a moment ago and unchanged: not read or checked again until the next window
        if (was && was.size === c.size && was.mtimeMs === c.mtimeMs && now - was.at < TRIM_EVERY_MS) continue;
        const free = freeBytes(c.file, o);
        if (free === null || free < 3 * c.size) continue;   // trimOne's disk gate, before anything is stopped
        const refused = () => { (state.idleSkip ??= {})[c.cli] = { size: c.size, mtimeMs: c.mtimeMs, at: now }; for (const [k, v] of Object.entries(state.idleSkip)) if (now - v.at >= TRIM_EVERY_MS) delete state.idleSkip[k]; saveTrimState(ctx, state); };
        let plan; try { plan = await planTrim(c.file, c.size, o); } catch { refused(); continue; }   // R5: not re-read every pass
        if (!plan.expected || plan.rows - plan.expected > TRIM_OVER_LIMIT) { refused(); continue; }   // a stop that would gain nothing is not made
        const s = await o.stopIdle(c);
        stopTried = !!(s?.ok || s?.attempted || s?.stopped?.length);
        if (!stopTried) { if (!['locked', 'unknown-processes'].includes(s?.reason)) refused(); o.log?.(`rc-trim: idle chat ${c.cli.slice(0, 8)} not stopped (${s?.reason ?? 'error'})`); continue; }
        state.lastStepAt = now; state.lastStop = { cli: c.cli, at: now, ok: s.ok === true, ...(s.ok ? {} : { reason: s.reason ?? 'error' }) }; saveTrimState(ctx, state);
        if (!s.ok) {
          o.log?.(`rc-trim: stopped the idle CLI of ${c.cli.slice(0, 8)} but could not confirm it is gone (${s.reason ?? 'error'}); nothing else is stopped or trimmed this pass`);
          return { ran: false, reason: 'stop-unconfirmed', ...(passedOver.length ? { passedOver } : {}) };
        }
        o.log?.(`rc-trim: stopped the idle CLI of ${c.cli.slice(0, 8)} to trim it`);
        live = undefined; pick = c; break;
      }
    }
    if (!pick) return { ran: false, reason: 'none-due', ...(passedOver.length ? { passedOver } : {}) };
    if (o.dryRun === true) { const r = await trimOne(ctx, pick, o); return { ran: true, result: r, line: trimLine(r), passedOver }; }   // no state, no throttle
    const prevEntry = state.files[pick.cli];
    const prevStep = state.lastStepAt;
    state.lastStepAt = now; saveTrimState(ctx, state);
    const result = await trimOne(ctx, pick, o);
    const s2 = loadTrimState(ctx);
    // a gate that refused after all (the chat became live or was written meanwhile) was no attempt: the throttle goes back
    const gated = result.status === 'skipped' && ['running', 'recent', 'live', 'unknown-processes', 'no-transcript', 'claude-alive', 'claude-unknown'].includes(result.reason);
    // after a stop the throttle stays, gated or not: the next pass must not stop another chat
    if (gated && !stopTried) { if (Number.isFinite(prevStep)) s2.lastStepAt = prevStep; else delete s2.lastStepAt; } else s2.lastStepAt = now;
    // T2: an error (or a swap that stays busy) is remembered with its time and number; a success or a changed file forgets it (remember() replaces the entry)
    const failed = result.status === 'error' || (result.status === 'busy' && !['file-changed', 'locked'].includes(result.reason));
    if (failed) {
      const ent = s2.files[pick.cli] ?? { size: pick.size, mtimeMs: pick.mtimeMs, rowsBefore: pick.rows, rowsAfter: null, at: now, status: 'counted' };
      const prevN = prevEntry?.fail && prevEntry.fail.size === pick.size ? prevEntry.fail.n : 0;
      ent.fail = { at: now, n: (Number.isFinite(prevN) ? prevN : 0) + 1, size: pick.size, mtimeMs: pick.mtimeMs };
      s2.files[pick.cli] = ent;
    }
    let firstReport = false;
    if (result.status === 'over-limit') { const ent = s2.files[pick.cli]; if (ent && !ent.reported && !prevEntry?.reported) { ent.reported = true; firstReport = true; } }
    saveTrimState(ctx, s2);
    const line = trimLine(result);
    if (line && (result.status !== 'over-limit' || firstReport)) o.log?.(line);
    return { ran: true, result, line, firstReport, ...(passedOver.length ? { passedOver } : {}) };
  } catch (e) {
    return { ran: false, reason: 'error', error: e?.message ?? String(e) };
  }
}

/**
 * 0.14.1 (rcTrim.trimAtQuit): the desktop app is fully closed: trim every due chat, one after the other, biggest first. Each is tried once.
 * Only while no Claude process of any kind is alive (the app, or any `claude` CLI: a terminal `claude --continue` names no chat on its command line): asked once
 * before anything, and again right before each write. A list that cannot be read: nothing is done. No chat's CLI is ever stopped here.
 * o: { settings, appRunning() (true = the app is back: stop), between() (after each chat, the waiter's heartbeat), claudeAlive() (true | false | null), + trimStep's options and seams }
 * @returns {Promise<{ran:boolean, reason?:string, results:object[]}>}
 */
export async function trimAtQuit(ctx, o = {}) {
  const results = [];
  const { settings, appRunning, between, claudeAlive: probe, stopIdle: _never, ...rest } = o;
  if (settings?.enabled !== true || settings.trimAtQuit !== true) return { ran: false, reason: 'disabled', results };
  const writeGate = async () => {
    let alive = null;
    try { alive = await (probe ?? (() => claudeAlive({ platform: o.platform ?? ctx.platform, timeoutMs: o.cimTimeoutMs })))(); } catch { /* cannot tell */ }
    return alive === false ? null : alive === true ? 'claude-alive' : 'claude-unknown';
  };
  const first = await writeGate();
  if (first) { o.log?.(`rc-trim: trim at quit does nothing (${first})`); return { ran: false, reason: first, results }; }
  const tried = new Set();
  for (;;) {
    if (appRunning?.()) return { ran: true, reason: 'app-back', results };
    const r = await trimStep(ctx, { quietMs: TRIM_QUIT_QUIET_MS, ...rest, settings, force: true, appClosed: true, skipCli: tried, writeGate });
    if (!r.ran || !r.result?.cli || tried.has(r.result.cli)) return { ran: true, reason: r.reason, results };
    if (['claude-alive', 'claude-unknown'].includes(r.result.reason)) return { ran: true, reason: r.result.reason, results };
    tried.add(r.result.cli); results.push(r.result);
    between?.();
  }
}

/** The one waiter log line: 8-character id and counts only. */
export function trimLine(r) {
  const id = String(r.cli ?? '').slice(0, 8);
  if (r.status === 'trimmed' || r.status === 'over-limit') return `rc-trim: ${r.status} ${id}, rows ${r.rowsBefore} -> ${r.rowsAfter}`;
  if (r.status === 'nothing-to-trim') return `rc-trim: nothing to trim ${id}, rows ${r.rowsBefore}`;
  if (r.status === 'would-trim') return `rc-trim: would trim ${id}, rows ${r.rowsBefore} -> ${r.rowsAfter}`;
  return `rc-trim: ${r.status} ${id}${r.reason ? ` (${r.reason})` : ''}`;
}
