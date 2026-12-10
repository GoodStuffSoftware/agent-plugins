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
import { readFileSync, statSync, openSync, writeSync, closeSync, copyFileSync, mkdirSync, renameSync, unlinkSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { accPath, readJson, writeJsonAtomic } from './state.mjs';
import { listFolders } from './folders.mjs';
import { stamp, pruneBackups, defaultProjects, DAY_MS } from './rcrestore.mjs';

const NEEDLES = [Buffer.from('"credential_org"'), Buffer.from('"preCompactOrganizations"')];
const lc = (s) => String(s ?? '').toLowerCase();
export const p8 = (u) => (u ? String(u).slice(0, 8) : '(none)');

/** The target identity of an account: its uuid and the org folder (the one with the most records) under the app's claude-code-sessions store. */
export function identityTarget(ctx, acct) {
  const a = lc(acct);
  if (!a || !ctx.store) return null;
  let best = null;
  for (const f of listFolders(ctx.store)) {
    if (lc(f.acct) !== a) continue;
    let n = 0; try { n = readdirSync(f.path).length; } catch { /* empty */ }
    if (!best || n > best.n) best = { acct: lc(f.acct), org: lc(f.org), n };
  }
  return best ? { acct: best.acct, org: best.org } : null;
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
export function inspectBuffer(buf, t) {
  const spans = new Map();
  for (const nd of NEEDLES) {
    let at = buf.indexOf(nd);
    while (at >= 0) {
      const s = buf.lastIndexOf(10, at) + 1;
      let e = buf.indexOf(10, at); if (e < 0) e = buf.length;
      spans.set(s, e);
      at = buf.indexOf(nd, e);
    }
  }
  const rows = []; let cand = 0; let unparsable = 0;
  for (const s of [...spans.keys()].sort((x, y) => x - y)) {
    const e = spans.get(s); cand++;
    const cr = e > s && buf[e - 1] === 13;
    let o; try { o = JSON.parse(buf.toString('utf8', s, cr ? e - 1 : e)); } catch { unparsable++; continue; }
    const changes = fixRow(o, t);
    if (changes) rows.push({ start: s, end: e, changes, bytes: Buffer.from(JSON.stringify(o) + (cr ? '\r' : ''), 'utf8') });
  }
  return { rows, candidates: cand, unparsable };
}

/**
 * @param {string} file  the transcript
 * @param {{acct:string, org:string}} t  full uuids
 * @param {{apply?:boolean, live?:Set<string>|null, backupDir?:string|null (null: the caller already backed up), ctx?:object, now?:number, log?:Function, beforeRename?:Function}} o
 *   live: ids of conversations with a running CLI (null = unknown). Apply refuses while the conversation is live or the list is unknown.
 * @returns {{status:'unchanged'|'would-change'|'changed'|'refused-live'|'refused-unknown'|'aborted'|'unreadable'|'error', rows:number, cli:string, backup?:string, reason?:string}}
 */
export function rewriteTranscript(file, t, o = {}) {
  const cli = basename(file).replace(/\.jsonl$/i, '').toLowerCase();
  const res = { status: 'unchanged', rows: 0, cli: p8(cli), cliFull: cli };
  let st0; let buf;
  try { st0 = statSync(file); buf = readFileSync(file); } catch (e) { return { ...res, status: 'unreadable', reason: String(e?.code ?? 'read').slice(0, 20) }; }
  const { rows, unparsable } = inspectBuffer(buf, t);
  res.rows = rows.length; res.unparsable = unparsable;
  if (!rows.length) return res;
  if (!o.apply) return { ...res, status: 'would-change', running: o.live ? o.live.has(cli) : null };
  if (o.live == null) return { ...res, status: 'refused-unknown' };
  if (o.live.has(cli)) return { ...res, status: 'refused-live' };
  const tmp = `${file}.rcident.tmp`;
  try {
    if (o.backupDir !== null) {
      const dir = o.backupDir ?? accPath(o.ctx, 'rc-restore', 'backup', stamp(o.now ?? o.ctx.now()));
      mkdirSync(dir, { recursive: true });
      const b = join(dir, `${cli}.jsonl`);
      copyFileSync(file, b);
      if (statSync(b).size !== st0.size) return { ...res, status: 'error', reason: 'backup-size-mismatch' };
      res.backup = dir;
    }
    const fd = openSync(tmp, 'w');
    try {
      let pos = 0;
      for (const r of rows) { writeSync(fd, buf, pos, r.start - pos); writeSync(fd, r.bytes); pos = r.end; }
      writeSync(fd, buf, pos, buf.length - pos);
    } finally { closeSync(fd); }
    o.beforeRename?.();
    const st1 = statSync(file);
    if (st1.size !== st0.size || st1.mtimeMs !== st0.mtimeMs) { unlinkSync(tmp); return { ...res, status: 'aborted', reason: 'file-changed' }; }
    renameSync(tmp, file);
    o.log?.(`rc-identity: ${res.cli}: ${rows.length} row(s) now name ${p8(t.acct)}/${p8(t.org)}`);
    if (o.ctx && o.backupDir !== null) { try { pruneBackups(o.ctx, o.now ?? o.ctx.now()); } catch { /* best effort */ } }
    return { ...res, status: 'changed' };
  } catch (e) {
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
export async function identityPass(ctx, o = {}) {
  const t = identityTarget(ctx, o.acct);
  const out = { ok: false, apply: o.apply === true, target: t ? { acct: p8(t.acct), org: p8(t.org) } : null, files: [], changed: 0, changedFiles: 0, running: [], failed: 0, unknown: false };
  if (!t) return { ...out, reason: 'no-target' };
  const now = o.now ?? ctx.now();
  const procs = o.listProcs ? await o.listProcs() : null;
  const live = procs ? new Set(procs.flatMap((p) => p.ids.map(lc))) : null;
  out.unknown = live === null;
  const dir = o.apply ? accPath(ctx, 'rc-restore', 'backup', stamp(now)) : null;
  for (const f of recentTranscripts(o.projects ?? defaultProjects(), o.days ?? 30, now)) {
    const r = rewriteTranscript(f, t, { apply: o.apply, live, backupDir: dir, ctx, now, log: o.log });
    if (r.status === 'unchanged') continue;
    out.files.push({ cli: r.cli, cliFull: r.cliFull, status: r.status, rows: r.rows, file: f });
    if (r.status === 'changed') { out.changed += r.rows; out.changedFiles++; }
    else if (r.status === 'refused-live') out.running.push({ cli: r.cli, rows: r.rows });
    else if (r.status === 'would-change' && r.running) out.running.push({ cli: r.cli, rows: r.rows });
    else if (r.status !== 'would-change') out.failed++;
  }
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
  return { acct: lc(j.acct), at: j.at, doneAt: Number.isFinite(j.doneAt) ? j.doneAt : null, changed: num(j.changed), changedFiles: num(j.changedFiles), failed: num(j.failed),
    running: Array.isArray(j.running) ? j.running.filter((r) => r && typeof r.cli === 'string').map((r) => ({ cli: r.cli.slice(0, 8), rows: num(r.rows) })) : [] };
}

export function writeIdentityDone(ctx, rec) {
  try { writeJsonAtomic(identityDoneFile(ctx), { v: 1, ...rec, acct: lc(rec.acct) }); return true; } catch { return false; }
}

/** Has the pass for the sign-in that began at `at` for `acct` finished? */
export const identityRanFor = (done, acct, at) => !!done && done.acct === lc(acct) && done.at === at && done.doneAt !== null;
