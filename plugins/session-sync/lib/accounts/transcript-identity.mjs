/**
 * transcript-identity.mjs - 0.9.5: make a conversation transcript name the loaded account, so the CLI mints Remote Control links WITH history.
 *
 * Claude Code CLI 2.1.341 scans the transcript for `attachment` rows of `attachment.type: "credential_org"` (organizationUuid, accountUuid) and for
 * `"preCompactOrganizations": [...]`. When any names another org or account than the current login, it starts "with history channels suppressed"
 * (`noHistoryBackfill: true`, "Chat on <host>" on claude.ai). The check runs when the CLI loads the transcript, so a running CLI must be stopped first.
 *
 * rewriteTranscript(file, target, o): works on Buffers (transcripts can exceed 512 MB: the file is never turned into a string). Rows are found with
 * Buffer.indexOf on the key strings; only a row that changes is re-serialized (utf8 JSON, a trailing \r kept); every other byte is copied as is.
 * Writes: backup -> temp file -> recheck mtime and size -> rename. Refuses while a live CLI holds the conversation. Ids are printed as 8-char prefixes only.
 */
import { existsSync, readFileSync, statSync, openSync, writeSync, closeSync, copyFileSync, mkdirSync, renameSync, unlinkSync, readdirSync, utimesSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { pidAlive } from '../lock.mjs';
import { accPath, readJson, writeJsonAtomic, loadState } from './state.mjs';
import { listFolders } from './folders.mjs';
import { makeForeign, noLinkRemember } from './rclinks.mjs';
import { stamp, pruneBackups, defaultProjects, DAY_MS, lastBridgeEntry, appendClearLine, appendTitleRows, accountRecords, eligible, hiddenNext, clearRow } from './rcrestore.mjs';
import { writeTurnEndRequest, turnEndFile } from './rcrepair.mjs';   // a cycle with rcrepair.mjs: each uses the other only inside functions
import { readPending, writePending, applyPassToPending, pendingExpired, pendingCount } from './identity-pending.mjs';

const NEEDLES = [Buffer.from('"credential_org"'), Buffer.from('"preCompactOrganizations"'), Buffer.from('"history-suppression"')];
const lc = (s) => String(s ?? '').toLowerCase();
export const p8 = (u) => (u ? String(u).slice(0, 8) : '(none)');

/**
 * The target identity of an account: its uuid and the org folder under the app's claude-code-sessions store. The app's CLI runs on the app's sign-in, and
 * the credential_org row it writes itself names that org, so the store folder is authoritative (not the terminal CLI's ~/.claude.json identity). With more
 * than one org folder for the account: the one session-sync records as loaded (state.loadedSnapshot), then the one with the newest record.
 */
export function identityTarget(ctx, acct) {
  const a = lc(acct);
  if (!a || !ctx.store) return null;
  const cands = [];
  for (const f of listFolders(ctx.store)) {
    if (lc(f.acct) !== a) continue;
    let newest = 0; let n = 0;
    try { for (const nm of readdirSync(f.path)) { n++; try { newest = Math.max(newest, statSync(join(f.path, nm)).mtimeMs); } catch { /* gone */ } } } catch { /* empty */ }
    cands.push({ org: lc(f.org), key: lc(f.key), newest, n });
  }
  if (!cands.length) return null;
  let loaded = new Set();
  try { loaded = new Set(Object.keys(loadState(ctx).loadedSnapshot ?? {}).map(lc)); } catch { /* none */ }
  cands.sort((x, y) => (loaded.has(y.key) - loaded.has(x.key)) || (y.newest - x.newest) || (y.n - x.n) || (x.org < y.org ? -1 : 1));
  return { acct: a, org: cands[0].org };
}

/** Fix a parsed row in place. Returns the number of things changed (0 = already right). */
function fixRow(o, t) {
  let n = 0;
  const a = o?.attachment;
  if (a && typeof a === 'object' && a.type === 'credential_org') {
    if (a.organizationUuid !== t.org) { a.organizationUuid = t.org; n++; }
    if (a.accountUuid !== t.acct) { a.accountUuid = t.acct; n++; }
  }
  const walk = (v, d) => {
    if (!v || typeof v !== 'object' || d > 6) return;
    if (Array.isArray(v)) { for (const x of v) walk(x, d + 1); return; }
    for (const k of Object.keys(v)) {
      if (k === 'preCompactOrganizations' && Array.isArray(v[k])) {
        const arr = v[k];
        const named = (e) => (typeof e === 'string' ? lc(e) : lc(e?.organizationUuid ?? e?.uuid ?? e?.id));
        if (arr.some((e) => named(e) !== t.org)) {
          v[k] = arr.length && arr.every((e) => e && typeof e === 'object') ? [{ ...arr[0], organizationUuid: t.org, ...(arr[0].accountUuid !== undefined ? { accountUuid: t.acct } : {}) }] : [t.org];
          n++;
        }
      } else walk(v[k], d + 1);
    }
  };
  walk(o, 0);
  return n;
}

/** Scan a transcript Buffer: [{start, end (exclusive of \n), bytes (new row bytes), changes}] for the rows that must change, plus counts. Pure. */
export const LINK_ROW_LIMIT = 100000;   // measured: over about this many rows the CLI hides the history whatever the link rows say
const BRIDGE_NEEDLE = Buffer.from('"bridge-session"');

export function inspectBuffer(buf, t, { links = false } = {}) {
  const spans = new Map();
  for (const nd of links ? [...NEEDLES, BRIDGE_NEEDLE] : NEEDLES) {
    let at = buf.indexOf(nd);
    while (at >= 0) {
      const s = buf.lastIndexOf(10, at) + 1;
      let e = buf.indexOf(10, at); if (e < 0) e = buf.length;
      spans.set(s, e);
      at = buf.indexOf(nd, e);
    }
  }
  const rows = []; let cand = 0; let unparsable = 0; let hs = 0; const idRows = [];
  for (const s of [...spans.keys()].sort((x, y) => x - y)) {
    const e = spans.get(s); cand++;
    const cr = e > s && buf[e - 1] === 13;
    let o; try { o = JSON.parse(buf.toString('utf8', s, cr ? e - 1 : e)); } catch { unparsable++; continue; }
    if (links && o && typeof o === 'object' && o.type === 'bridge-session') {   // only a parsed row of that type: a message that quotes the text is none
      if (typeof o.bridgeSessionId === 'string' && o.bridgeSessionId) idRows.push({ s, e, cr, o });
      continue;
    }
    // 0.9.6: a history-suppression metadata row (no uuid, nothing chains to it) makes the CLI refuse the history backfill: the whole line goes
    if (o && typeof o === 'object' && o.type === 'history-suppression') { hs++; rows.push({ start: s, end: e < buf.length ? e + 1 : e, changes: 0, del: true, bytes: Buffer.alloc(0) }); continue; }
    const changes = fixRow(o, t);
    if (changes) rows.push({ start: s, end: e, changes, bytes: Buffer.from(JSON.stringify(o) + (cr ? '\r' : ''), 'utf8') });
  }
  if (!links) return { rows, hs, candidates: cand, unparsable };
  // 1.2: every id row becomes the CLI's own clear row (the CLI skips clear rows when it looks for the last link, so appending one never helped)
  const last = idRows.length ? idRows[idRows.length - 1].o : null;
  const linkWhy = hiddenNext(last, t);
  let nl = 0; for (let i = buf.indexOf(10); i >= 0; i = buf.indexOf(10, i + 1)) nl++;
  const overLimit = nl + (buf.length && buf[buf.length - 1] !== 10 ? 1 : 0) > LINK_ROW_LIMIT;
  let linkRows = 0;
  if (idRows.length && (links === 'force' || (linkWhy && !overLimit))) {
    for (const r of idRows) { rows.push({ start: r.s, end: r.e, changes: 1, link: true, bytes: Buffer.from(clearRow(r.o.sessionId) + (r.cr ? '\r' : ''), 'utf8') }); linkRows++; }
    rows.sort((x, y) => x.start - y.start);
  }
  return { rows, hs, candidates: cand, unparsable, linkRows, linkWhy, overLimit, linkIds: [...new Set(idRows.map((r) => r.o.bridgeSessionId))] };
}

const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no wait available */ } };
export const RENAME_BACKOFF_MS = [20, 50, 100, 200];
const BUSY = new Set(['EPERM', 'EBUSY']);

/**
 * 0.9.6: put the finished temp file over the target. rename, retried a few times with short backoff when another process briefly holds the file
 * (Windows EPERM/EBUSY); then, if the target still matches what was read (mtime and size), write the bytes in place over it (the backup exists) and
 * remove the temp file. Returns 'rename' | 'in-place'; throws {code:'file-changed'} when the target changed, or the last error.
 * Seams: o.renameFn, o.sleepFn, o.backoffMs.
 */
export function replaceFile(tmp, file, st0, o = {}) {
  const rn = o.renameFn ?? renameSync; const sl = o.sleepFn ?? sleepSync;
  const gaps = o.backoffMs ?? RENAME_BACKOFF_MS;
  const unchanged = () => { const st = statSync(file); if (st.size !== st0.size || st.mtimeMs !== st0.mtimeMs) throw Object.assign(new Error('file-changed'), { code: 'file-changed' }); };
  let err;
  for (let i = 0; i <= gaps.length; i++) {
    if (i > 0) unchanged();   // the holder may be a writer: never rename over a target that moved on
    try { rn(tmp, file); return 'rename'; } catch (e) {
      err = e;
      if (!BUSY.has(e?.code)) throw e;
      if (i < gaps.length) sl(gaps[i]);
    }
  }
  const data = readFileSync(tmp);   // read first: the target check below is the last step before the file is opened (truncated)
  unchanged();
  const wr = o.writeFn ?? writeSync;
  const put = () => {
    const fd = openSync(file, 'w');
    try { let p = 0; while (p < data.length) p += wr(fd, data, p, data.length - p); } finally { closeSync(fd); }
  };
  try { put(); } catch (e1) {
    // the target was truncated by the open: one more full attempt, else keep the temp file (the finished content) and say so
    try { put(); } catch {
      throw Object.assign(new Error(`in-place write failed (${e1?.code ?? 'error'}); target may be truncated; finished copy kept at ${tmp}`), { code: 'in-place-failed', keepTmp: true, tmp });
    }
  }
  try { utimesSync(file, st0.atime, o.mtimeMs != null ? new Date(o.mtimeMs) : st0.mtime); } catch { /* best effort */ }
  void err;
  try { unlinkSync(tmp); } catch { /* best effort */ }
  return 'in-place';
}

/**
 * @param {string} file  the transcript
 * @param {{acct:string, org:string}} t  full uuids
 * @param {{apply?:boolean, live?:Set<string>|null, backupDir?:string|null (null: the caller already backed up), ctx?:object, now?:number, log?:Function, beforeRename?:Function}} o
 *   live: ids of conversations with a running CLI (null = unknown). Apply refuses while the conversation is live or the list is unknown.
 * @returns {{status:'unchanged'|'would-change'|'changed'|'refused-live'|'refused-recent'|'refused-unknown'|'aborted'|'unreadable'|'error', rows:number, cli:string, backup?:string, reason?:string}}
 */
let tmpSeq = 0;
/** A file written this recently may have a CLI the process list cannot name (a plain terminal claude): left alone like a running one. */
export const QUIET_MS = 15000;

/** R1: a leftover rewrite temp file is cleaned only when it is at least this old (and its process is dead). */
export const IDENT_TMP_MAX_AGE_MS = 24 * 3600 * 1000;   // (a plain number: this module and rcrestore.mjs import each other)

/**
 * R1: remove the temp file of a rewrite that was killed before its rename (`<chat>.jsonl.<pid>.<n>.rcident.tmp`, as large as the chat). Only one whose
 * process is gone and that is at least a day old, and NEVER while the chat file is missing, empty or smaller than the temp file: then the chat may
 * have been cut short by an in-place write and the temp file is the finished copy (kept; a person or a later pass can restore from it). Other file
 * names are never touched. `files` = transcripts; each folder is listed once. Returns how many were removed. Never throws.
 * o: { now, maxAgeMs, pidAlive (seam), log }
 */
export function cleanIdentityTemps(files, o = {}) {
  let removed = 0;
  try {
    const alive = o.pidAlive ?? pidAlive;
    const now = o.now ?? Date.now();
    const maxAge = o.maxAgeMs ?? IDENT_TMP_MAX_AGE_MS;
    const dirs = new Map();
    for (const f of files) { const d = dirname(f); if (!dirs.has(d)) dirs.set(d, new Set()); dirs.get(d).add(basename(f)); }
    for (const [d, bases] of dirs) {
      let names; try { names = readdirSync(d); } catch { continue; }
      for (const n of names) {
        const m = /^(.+\.jsonl)\.(\d+)\.\d+\.rcident\.tmp$/.exec(n);
        if (!m || !bases.has(m[1])) continue;
        if (alive(Number(m[2]))) continue;
        try {
          const ts = statSync(join(d, n));
          if (now - ts.mtimeMs < maxAge) continue;
          let cs; try { cs = statSync(join(d, m[1])); } catch { continue; }
          if (cs.size === 0 || cs.size < ts.size) continue;
          unlinkSync(join(d, n)); removed++;
          o.log?.(`rc-identity: removed the left-over temp file of a stopped rewrite (${m[1].slice(0, 8)})`);
        } catch { /* gone, or held */ }
      }
    }
  } catch { /* a cleanup never breaks a pass */ }
  return removed;
}

export function rewriteTranscript(file, t, o = {}) {
  const cli = basename(file).replace(/\.jsonl$/i, '').toLowerCase();
  const res = { status: 'unchanged', rows: 0, cli: p8(cli), cliFull: cli };
  let st0; let buf;
  try { st0 = statSync(file); buf = readFileSync(file); } catch (e) { return { ...res, status: 'unreadable', reason: String(e?.code ?? 'read').slice(0, 20) }; }
  const ins = inspectBuffer(buf, t, { links: o.links ? o.links : false });
  const { rows, hs, unparsable } = ins;
  const linkRows = ins.linkRows ?? 0;
  res.rows = rows.length - hs - linkRows; res.hs = hs; res.unparsable = unparsable;
  if (o.links) { res.links = linkRows; res.linkWhy = ins.linkWhy; res.overLimit = ins.overLimit; res.linkIds = ins.linkIds; if (!ins.linkIds.length) noLinkRemember(o.ctx, file, st0); }
  if (!rows.length) return res;
  if (!o.apply) return { ...res, status: 'would-change', running: o.live ? o.live.has(cli) : null };
  if (o.live == null) return { ...res, status: 'refused-unknown' };
  if (o.live.has(cli)) return { ...res, status: 'refused-live' };
  const quiet = o.quietMs ?? QUIET_MS;
  if (quiet > 0 && (o.now ?? Date.now()) - st0.mtimeMs < quiet) return { ...res, status: 'refused-recent' };
  cleanIdentityTemps([file], { now: o.now, log: o.log });
  const tmp = `${file}.${process.pid}.${++tmpSeq}.rcident.tmp`;
  try {
    if (o.backupDir !== null) {
      const dir = o.backupDir ?? accPath(o.ctx, 'rc-restore', 'backup', stamp(o.now ?? o.ctx.now()));
      mkdirSync(dir, { recursive: true });
      const b = join(dir, o.backupName ?? (linkRows ? `${cli}.jsonl` : `${cli}.identity.jsonl`));
      copyFileSync(file, b);
      if (statSync(b).size !== st0.size) return { ...res, status: 'error', reason: 'backup-size-mismatch' };
      res.backup = dir;
    }
    if (linkRows) o.beforeLinks?.(ins.linkIds);   // the caller dates the ids that leave the file (rc-links.json) before they go
    const fd = openSync(tmp, 'w');
    try {
      let pos = 0;
      for (const r of rows) { writeSync(fd, buf, pos, r.start - pos); writeSync(fd, r.bytes); pos = r.end; }
      writeSync(fd, buf, pos, buf.length - pos);
    } finally { closeSync(fd); }
    let want = buf.length; for (const r of rows) want += r.bytes.length - (r.end - r.start);
    if (statSync(tmp).size !== want) { unlinkSync(tmp); return { ...res, status: 'error', reason: 'short-write' }; }
    // link rows changed: the mtime moves up by at most 2 s. A pull uses `rclone --update`: an equal mtime with a different size could let an older remote copy win.
    const mt = linkRows ? new Date(Math.min(o.now ?? Date.now(), st0.mtimeMs + 2000)) : st0.mtime;
    try { utimesSync(tmp, st0.atime, mt); } catch { /* best effort */ }
    o.beforeRename?.();
    const st1 = statSync(file);
    if (st1.size !== st0.size || st1.mtimeMs !== st0.mtimeMs) { unlinkSync(tmp); return { ...res, status: 'aborted', reason: 'file-changed' }; }
    let how;
    try { how = replaceFile(tmp, file, st0, linkRows ? { ...o, mtimeMs: mt.getTime() } : o); } catch (e) {
      if (e?.code === 'file-changed') { try { unlinkSync(tmp); } catch { /* none */ } return { ...res, status: 'aborted', reason: 'file-changed' }; }
      throw e;
    }
    res.writePath = how;
    o.log?.(`rc-identity: ${res.cli}: ${res.rows} row(s) now name ${p8(t.acct)}/${p8(t.org)}${hs ? `, ${hs} history-suppression row(s) removed` : ''}${linkRows ? `, ${linkRows} link row(s) cleared (${ins.linkWhy ?? 'forced'})` : ''} (${how})`);
    if (o.ctx && o.backupDir !== null) { try { pruneBackups(o.ctx, o.now ?? o.ctx.now()); } catch { /* best effort */ } }
    return { ...res, status: 'changed' };
  } catch (e) {
    if (e?.keepTmp) {
      o.log?.(`rc-identity: ${res.cli}: ${e.message}; the original is in the backup`);
      return { ...res, status: 'error', reason: 'in-place-failed', damaged: true, tmp: e.tmp, backup: res.backup };
    }
    try { unlinkSync(tmp); } catch { /* none */ }
    return { ...res, status: 'error', reason: String(e?.code ?? e?.message ?? 'error').slice(0, 40) };
  }
}

/** Every transcript (<projects>/<project>/<id>.jsonl) modified within `days`. */
export function recentTranscripts(projects, days, now) {
  const out = [];
  let dirs; try { dirs = readdirSync(projects); } catch { return out; }
  for (const d of dirs) {
    let names; try { names = readdirSync(join(projects, d)); } catch { continue; }
    for (const n of names) {
      if (!/^[0-9a-f-]{36}\.jsonl$/i.test(n)) continue;
      const p = join(projects, d, n);
      try { if (now - statSync(p).mtimeMs <= days * DAY_MS) out.push(p); } catch { /* gone */ }
    }
  }
  return out;
}

/**
 * The pass over every recent transcript. o: {acct (target), days (30), apply, projects, now, listProcs (async () => [{pid, ids}] | null), log}
 * @returns {{ok, target:{acct,org}|null, files:[...], changed:number (rows), changedFiles, running:[{cli, rows}], failed, unknown}}
 */
export const MAX_ID_TRIES = 3;
export const ID_RETRY_GAPS_MS = [60000, 300000, 1200000];

export async function identityPass(ctx, o = {}) {
  const t = identityTarget(ctx, o.acct);
  const out = { ok: false, apply: o.apply === true, target: t ? { acct: p8(t.acct), org: p8(t.org) } : null, files: [], changed: 0, hsRows: 0, linkRows: 0, changedFiles: 0, running: [], failed: 0, gaveUp: 0, deferred: 0, nextRetryAt: null, unknown: false, pendingAdded: 0, pending: 0 };
  if (!t) return { ...out, reason: 'no-target' };
  const now = o.now ?? ctx.now();
  const procs = o.listProcs ? await o.listProcs() : null;
  const live = procs ? new Set(procs.flatMap((p) => p.ids.map(lc))) : null;
  out.unknown = live === null;
  const dir = o.apply ? accPath(ctx, 'rc-restore', 'backup', stamp(now)) : null;
  const fc = o.apply && o.acct ? makeForeign(ctx, o.acct, { rcLog: o.rcLog }) : null;   // 0.13.0: dates the link ids that leave a file (rc-links.json), flushed once
  const fails = o.failures instanceof Map ? o.failures : new Map();   // file -> {n, until}: a file that keeps failing is tried a few times with growing gaps, then left
  const days = o.days ?? 30;
  let recs = null;
  const recsOf = () => { if (!recs) { recs = new Map(); for (const g of accountRecords(ctx, t.acct)) if (g.rec.cliSessionId) recs.set(lc(g.rec.cliSessionId), g.rec); } return recs; };
  const skipped = []; const settled = [];   // 0.9.7: files a CLI held (recorded as pending) and files fixed or already right (dropped from the pending list)
  for (const f of recentTranscripts(o.projects ?? defaultProjects(), o.days ?? 30, now)) {
    await new Promise((res) => setImmediate(res));
    const fl = o.apply ? fails.get(f) : null;
    if (fl && fl.n >= MAX_ID_TRIES) { out.gaveUp++; continue; }
    if (fl && now < fl.until) { out.deferred++; out.nextRetryAt = out.nextRetryAt === null ? fl.until : Math.min(out.nextRetryAt, fl.until); continue; }
    const r = rewriteTranscript(f, t, { apply: o.apply, links: 'auto', beforeLinks: fc ? (ids) => ids.forEach((id) => fc.classify(id, f)) : undefined, live, backupDir: dir, ctx, now, log: o.log, quietMs: o.quietMs, ...(o.writeSeams ?? {}) });
    if (r.status === 'unchanged') { fails.delete(f); settled.push(f); continue; }
    out.files.push({ cli: r.cli, cliFull: r.cliFull, status: r.status, rows: r.rows, hs: r.hs ?? 0, links: r.links ?? 0, writePath: r.writePath ?? null, file: f });
    if (r.status === 'changed') {
      out.changed += r.rows; out.hsRows += r.hs ?? 0; out.linkRows += r.links ?? 0; out.changedFiles++; settled.push(f);
      if (r.links > 0) { try { recsOf(); settleTitle(f, r.cliFull, recs.get(r.cliFull)?.title, ctx); } catch { /* the titles are a nicety */ } }   // the names come from the title rows: put them back in the tail
    }
    else if (r.status === 'refused-live' || r.status === 'refused-recent') {
      out.running.push({ cli: r.cli, rows: r.rows + (r.hs ?? 0) + (r.links ?? 0) });
      if (o.apply) {
        skipped.push({ file: f, cli: r.cliFull, acct: t.acct, org: t.org });
        // 0.9.10: a live CLI with Remote Control on keeps minting history-suppressed links until its transcript is right: also queue the turn-end repair
        // (stop at turn end, rewrite, clear, title rows), so the fix does not wait for the CLI to exit by itself. Only a CLI that is live, never a recent write.
        if (r.status === 'refused-live' && o.turnEnd !== false && (r.rows + (r.hs ?? 0) + (r.links ?? 0)) > 0) {   // only while the file still needs the rewrite
          try {
            if (!recs) { recs = new Map(); for (const g of accountRecords(ctx, t.acct)) if (g.rec.cliSessionId) recs.set(lc(g.rec.cliSessionId), g.rec); }
            const rec = recs.get(r.cliFull);
            if (rec && eligible(rec) && !existsSync(turnEndFile(ctx, r.cliFull))) { writeTurnEndRequest(ctx, { cliSessionId: r.cliFull, session: rec.sessionId, force: true, now }); out.turnEndQueued = (out.turnEndQueued ?? 0) + 1; o.log?.(`rc-identity: ${r.cli}: Remote Control is on, turn-end repair queued`); }
          } catch (e) { o.log?.(`rc-identity: ${r.cli}: turn-end repair not queued (${e?.message ?? e})`); }
        }
      }
    }
    else if (r.status === 'would-change' && r.running) out.running.push({ cli: r.cli, rows: r.rows + (r.hs ?? 0) + (r.links ?? 0) });
    else if (r.status !== 'would-change') {
      if (r.status === 'error' || r.status === 'aborted' || r.status === 'unreadable') {
        const n = r.damaged ? MAX_ID_TRIES : (fails.get(f)?.n ?? 0) + 1;   // a half-written file is never retried (the finished copy is kept)
        const until = now + ID_RETRY_GAPS_MS[Math.min(n, ID_RETRY_GAPS_MS.length) - 1];
        fails.set(f, { n, until });
        if (n >= MAX_ID_TRIES) { out.gaveUp++; o.log?.(`rc-identity: ${r.cli}: gave up after ${n} tries (${r.reason ?? r.status}); left as is`); }
        else { out.deferred++; out.nextRetryAt = out.nextRetryAt === null ? until : Math.min(out.nextRetryAt, until); }
      } else out.failed++;
    }
  }
  out.ok = true;
  try { fc?.flush(); } catch { /* a cache */ }
  if (o.apply && o.pending !== false) {
    try {
      const cur = readPending(ctx);
      const upd = applyPassToPending(cur, { skipped, settled, now, days });
      if (skipped.length || upd.dropped || upd.expired) writePending(ctx, upd.entries);
      out.pendingAdded = upd.added; out.pending = upd.entries.length;
    } catch { /* the pending list is best effort: the pass itself is done */ }
  } else {
    try { out.pending = pendingCount(ctx, now); } catch { /* report only */ }   // a dry run records nothing but reports what waits
  }
  return out;
}

/* ------------------------------------------------------------------ 0.13.0: forget the links (hidden history) */

/** Append the title rows, then put the mtime back to what it was (an append must not make the file look "just written"). Never throws; returns the rows appended. */
export function settleTitle(file, cli, title, ctx) {
  let st = null; try { st = statSync(file); } catch { return []; }
  try { return appendTitleRows(file, cli, title); } catch { return []; } finally {
    try { utimesSync(file, st.atime, st.mtime); } catch { /* best effort */ }
    // the link rows are gone and the title rows hold none: remember the finished file as "no link row", so no pass reads it whole again
    if (ctx) { try { noLinkRemember(ctx, file, statSync(file)); } catch { /* a cache */ } }
  }
}

/**
 * The one way every path now clears the Remote Control links of a chat: rewrite EVERY id row into a clear row (a clear row is skipped by the CLI when it looks for
 * the last link, and an id row with a foreign owner or the mark makes it start with the history hidden). Backup first, the file never half-written.
 * o: {transcript, cliSessionId, title, live (Set, null = unknown: nothing is written), backupDir, quietMs, mode ('auto'|'force'), log, now, beforeLinks, writeSeams, out}
 * @returns {'cleared'|'cleared-append'|'changed'|'failed'}  cleared: link rows rewritten; cleared-append: the old way (nothing to rewrite, over the row limit,
 *   unreadable, no identity target); changed: refused or aborted, retried next pass; failed: an error.
 */
export function forgetLinks(ctx, acct, o) {
  const cli = String(o.cliSessionId).toLowerCase();
  const out = o.out ?? {};
  if (!o.live || o.live.has(cli)) return 'changed';   // an unknown process list is never "no process"
  const t = identityTarget(ctx, acct);
  let r = null;
  if (t) {
    r = rewriteTranscript(o.transcript, t, { apply: true, links: o.mode ?? 'auto', live: o.live, backupDir: o.backupDir, backupName: `${cli}.jsonl`, quietMs: o.quietMs, ctx, now: o.now, log: o.log, beforeLinks: o.beforeLinks, ...(o.writeSeams ?? {}) });
    Object.assign(out, r);
    if (r.status === 'changed' && r.links > 0) { settleTitle(o.transcript, cli, o.title, ctx); return 'cleared'; }
    if (r.status === 'aborted' || String(r.status).startsWith('refused-')) return 'changed';
    if (o.noAppend && (r.overLimit || r.status === 'unchanged')) return 'skipped';   // hiddenNext: an appended clear row never helped, so nothing is appended
    if (r.status === 'error') return 'failed';
  }
  try {
    if (!r?.backup) { mkdirSync(o.backupDir, { recursive: true }); copyFileSync(o.transcript, join(o.backupDir, `${cli}.jsonl`)); }
    appendClearLine(o.transcript, cli);
    appendTitleRows(o.transcript, cli, o.title);
    return 'cleared-append';
  } catch (e) { o.log?.(`rc-forget: ${p8(cli)}: not cleared (${e?.message ?? e})`); return 'failed'; }
}

/* ------------------------------------------------------------------ 0.9.7: serve the pending list */

/**
 * The waiter looks at the pending list at most this often. Serving it lists the CLI processes (one hidden PowerShell call on Windows), and the waiter's
 * other process listings are internal to their own passes (the live relink, every 10 minutes and only while the app runs, returns ids only), so there is
 * no listing to share: the look is rare instead, and does no listing at all when the list is empty or no entry is past its quiet window.
 */
export const PENDING_EVERY_MS = 5 * 60 * 1000;

/**
 * Fix the pending conversations whose CLI has closed. Called by the waiter under the accounts lock; never stops or signals a CLI, never wakes a session.
 * The loaded account is the target (an entry recorded for another account is re-evaluated against it; nothing to change: dropped). Per entry, cheap
 * checks first (expired, file gone, written inside the quiet window), then ONE process list for the rest (unreadable: nothing is written), then the
 * same rewriteTranscript as the pass: same live check, quiet window, recheck-before-rename and backup. A file whose CLI is still live is left listed.
 * o: {acct (loaded account), now, listProcs (async () => [{pid, ids}] | null), quietMs, writeSeams, log}
 * @returns {{ok:boolean, reason?:string, entries:number, fixed:number, dropped:number, expired:number, still:number, failed:number, retargeted:number, unknown:boolean}}
 */
export async function servePending(ctx, o = {}) {
  const out = { ok: false, entries: 0, fixed: 0, dropped: 0, expired: 0, still: 0, failed: 0, retargeted: 0, unknown: false };
  const now = o.now ?? ctx.now();
  const log = o.log;
  let list = readPending(ctx);
  out.entries = list.length;
  if (!list.length) return { ...out, ok: true };
  const keep = []; const changedList = { v: false };
  const drop = (e, why) => { changedList.v = true; log?.(`rc-identity pending: ${p8(e.cli)}: ${why}`); };
  const t = identityTarget(ctx, o.acct);
  const quiet = o.quietMs ?? QUIET_MS;
  const cand = [];
  // 0.9.10: a link the CLI minted with noHistoryBackfill took its title from a message, not from the transcript. The identity rows are right now, so
  // clear that link (backup first) and put the title rows in the tail: the next resume mints a link with history and the desktop title. Never throws.
  let titles = null;
  let fcMade = null;   // 0.13.0: dates the link ids that leave a file (rc-links.json), made on first use, flushed once
  const fc = () => (fcMade ??= makeForeign(ctx, o.acct, { rcLog: o.rcLog }));
  const titleOf =(cli) => { if (!titles) { titles = new Map(); for (const g of accountRecords(ctx, o.acct)) if (g.rec.cliSessionId) titles.set(lc(g.rec.cliSessionId), g.rec.title ?? ''); } return titles.get(cli); };
  const clearSuppressedLink = (e) => {
    try {
      const b = lastBridgeEntry(e.file);
      if (!b?.bridgeSessionId || b.noHistoryBackfill !== true) return;
      const bdir = accPath(ctx, 'rc-restore', 'backup', stamp(now));
      mkdirSync(bdir, { recursive: true });
      copyFileSync(e.file, join(bdir, `${e.cli}.jsonl`));
      appendClearLine(e.file, e.cli);
      appendTitleRows(e.file, e.cli, titleOf(e.cli));
      out.cleared = (out.cleared ?? 0) + 1;
      log?.(`rc-identity pending: ${p8(e.cli)}: cleared suppressed link ${p8(b.bridgeSessionId)}`);
    } catch (err) { log?.(`rc-identity pending: ${p8(e.cli)}: suppressed link not cleared (${err?.message ?? err})`); }
  };
  for (const e of list) {
    if (pendingExpired(e, now)) { out.expired++; drop(e, `expired after ${e.days} day(s), dropped`); continue; }
    if (!t) { keep.push(e); continue; }   // the loaded account is unknown here: nothing can be judged, nothing is dropped
    if (e.acct !== t.acct || e.org !== t.org) { out.retargeted++; changedList.v = true; log?.(`rc-identity pending: ${p8(e.cli)}: target changed to ${p8(t.acct)}/${p8(t.org)}`); e.acct = t.acct; e.org = t.org; }
    let st;
    try { st = statSync(e.file); } catch (err) {
      if (err?.code === 'ENOENT') { out.dropped++; drop(e, 'transcript is gone, dropped'); continue; }
      keep.push(e); continue;
    }
    if (now < e.retryAt || (quiet > 0 && now - st.mtimeMs < quiet)) { out.still++; keep.push(e); continue; }   // recent writes or a retry gap: the CLI may be mid-turn
    cand.push(e);
  }
  if (!t) { out.reason = 'no-target'; if (changedList.v) writePending(ctx, [...keep, ...cand]); return out; }
  if (cand.length) {
    const procs = o.listProcs ? await o.listProcs() : null;
    const live = procs ? new Set(procs.flatMap((p) => p.ids.map(lc))) : null;
    if (live === null) { out.unknown = true; keep.push(...cand); cand.length = 0; }
    const dir = cand.length ? accPath(ctx, 'rc-restore', 'backup', stamp(now)) : null;
    for (const e of cand) {
      await new Promise((res) => setImmediate(res));
      if (live.has(e.cli)) { out.still++; keep.push(e); continue; }   // still running: left alone, stays listed
      let procsNow = null;   // L2: list again just before the write; the loop yields, so a CLI may have been resumed since the first listing
      try { procsNow = o.listProcs ? await o.listProcs() : null; } catch { procsNow = null; }
      if (procsNow === null) { out.unknown = true; out.still++; keep.push(e); continue; }
      for (const p of procsNow) for (const id of p.ids) live.add(lc(id));
      if (live.has(e.cli)) { out.still++; keep.push(e); continue; }
      const r = rewriteTranscript(e.file, t, { apply: true, links: 'auto', beforeLinks: (ids) => ids.forEach((id) => fc().classify(id, e.file)), live, backupDir: dir, ctx, now, log, quietMs: o.quietMs, ...(o.writeSeams ?? {}) });
      // 0.13.0: a rewrite that cleared the link rows already did what the appended clear line tried; only the titles are left to settle
      if (r.status === 'changed' && r.links > 0) {
        settleTitle(e.file, e.cli, titleOf(e.cli), ctx);
        out.cleared = (out.cleared ?? 0) + 1;
        log?.(`rc-identity pending: ${p8(e.cli)}: cleared suppressed link ${p8(r.linkIds?.at(-1) ?? '')}`);
      } else if (r.status === 'changed' || r.status === 'unchanged') clearSuppressedLink(e);
      if (r.status === 'changed' && r.rows + (r.hs ?? 0) === 0) { out.dropped++; drop(e, 'identity rows already right (link rows only), dropped'); continue; }
      if (r.status === 'changed') { out.fixed++; drop(e, `fixed after its CLI closed (${r.rows} row(s)${r.hs ? `, ${r.hs} history-suppression row(s) removed` : ''}, ${r.writePath ?? 'rename'})`); continue; }
      if (r.status === 'unchanged') { out.dropped++; drop(e, 'nothing to change, dropped'); continue; }
      if (r.status === 'refused-live' || r.status === 'refused-recent' || r.status === 'aborted') { out.still++; keep.push(e); continue; }   // a CLI or a writer came back: try later
      if (r.status === 'unreadable' && r.reason === 'ENOENT') { out.dropped++; drop(e, 'transcript is gone, dropped'); continue; }
      // error, unreadable, refused-unknown: counted, tried again after a growing gap, then left
      out.failed++;
      if (r.reason === 'backup-size-mismatch') { out.still++; out.failed--; keep.push(e); continue; }   // the file grew while it was backed up: a writer is back, not a failure to count
      const n = r.damaged ? MAX_ID_TRIES : e.tries + 1;
      if (n >= MAX_ID_TRIES) { drop(e, `${r.damaged ? 'gave up (the rewrite left a half-written copy)' : `gave up after ${n} tries`} (${r.reason ?? r.status}); accounts rc-identity --apply or rc-repair <id> --stop-cli fixes it`); continue; }
      changedList.v = true; e.tries = n; e.retryAt = now + ID_RETRY_GAPS_MS[Math.min(n, ID_RETRY_GAPS_MS.length) - 1]; keep.push(e);
      log?.(`rc-identity pending: ${p8(e.cli)}: not rewritten (${r.reason ?? r.status}); tried again later`);
    }
  }
  try { fcMade?.flush(); } catch { /* a cache */ }
  if (changedList.v) writePending(ctx, keep);
  out.ok = true;
  return out;
}

/* ------------------------------------------------------------------ the switch-time record */

/** Which sign-in the switch-time identity pass ran for: {acct, at (the switch, ms), doneAt, changed (rows), changedFiles, running: [{cli, rows}], failed}. Its own file: never part of the state or the history. */
export const identityDoneFile = (ctx) => accPath(ctx, 'rc-identity-done.json');

export function readIdentityDone(ctx) {
  const j = readJson(identityDoneFile(ctx), null);
  if (!j || typeof j !== 'object' || !Number.isFinite(j.at)) return null;
  const num = (v) => (Number.isFinite(v) ? v : 0);
  return { acct: lc(j.acct), at: j.at, doneAt: Number.isFinite(j.doneAt) ? j.doneAt : null, changed: num(j.changed), hsRows: num(j.hsRows), changedFiles: num(j.changedFiles), failed: num(j.failed),
    running: Array.isArray(j.running) ? j.running.filter((r) => r && typeof r.cli === 'string').map((r) => ({ cli: r.cli.slice(0, 8), rows: num(r.rows) })) : [] };
}

export function writeIdentityDone(ctx, rec) {
  try { writeJsonAtomic(identityDoneFile(ctx), { v: 1, ...rec, acct: lc(rec.acct) }); return true; } catch { return false; }
}

/** Has the pass for the sign-in that began at `at` for `acct` finished? */
export const identityRanFor = (done, acct, at) => !!done && done.acct === lc(acct) && done.at === at && done.doneAt !== null;
