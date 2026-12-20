/**
 * 0.13.0 fix 3: hidden history. Every link row of a chat becomes the CLI's own clear row (a clear row is skipped when the CLI looks for the last link; an id
 * row with a foreign owner, no owner or noHistoryBackfill makes the next link start with the history hidden). Synthetic transcripts in temp folders only;
 * the process list and the clock are injected: nothing starts PowerShell and nothing touches the live store.
 */
import './sandbox-env.mjs';   // must stay the first import (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { makeRoot, addFolder, putRecord, uuid, setMtime } from './fixtures/store.mjs';
import { inspectBuffer, rewriteTranscript, forgetLinks, settleTitle, identityPass, servePending, LINK_ROW_LIMIT } from '../lib/accounts/transcript-identity.mjs';
import { hiddenNext, lastLinkedEntry, clearRow, appendClearLine, liveRelinkPass, liveRelinkCandidates, RC_DEFAULTS } from '../lib/accounts/rcrestore.mjs';
import { readLedger, switchHistoryFile, linksForgottenAllows, markLinksForgotten, noLinkKnown, noLinkRemember, noLinkResetMemory, overLimitKnown } from '../lib/accounts/rclinks.mjs';
import { readPending, writePending } from '../lib/accounts/identity-pending.mjs';

const ME = '00000000-0000-4000-8000-0000000000a1';
const OLD = '00000000-0000-4000-8000-0000000000a2';
const ORG = uuid('f', 1);
const OLD_ORG = uuid('e', 1);
const T = { acct: ME, org: ORG };
const CLI = uuid('d', 1);
const NOW = Date.parse('2026-11-18T15:00:00Z');
const SWITCH = Date.parse('2026-11-16T18:21:47Z');
const iso = (ms) => new Date(ms).toISOString();
const OWN = { ownerAccountUuid: ME, ownerOrganizationUuid: ORG };
const FOREIGN = { ownerAccountUuid: OLD, ownerOrganizationUuid: ORG };

const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } noLinkResetMemory(); });

function world() {
  const r = makeRoot('rcforget'); roots.push(r.root);
  writeFileSync(join(r.userData, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ME }));
  const projects = join(r.root, 'projects'); mkdirSync(projects, { recursive: true });
  const folder = addFolder(r.store, ME, ORG);
  putRecord(folder.path, 1, { title: 'Session one' });
  r.ctx.platform = 'win32'; r.ctx.rcLog = null; r.ctx.setNow(NOW);
  mkdirSync(r.acc, { recursive: true });
  writeFileSync(switchHistoryFile(r.ctx), JSON.stringify([{ at: iso(SWITCH - 30 * 86400_000), acct: OLD }, { at: iso(SWITCH), acct: ME }]));
  return { ...r, projects, folder, dir: join(r.root, 'work') };
}
const link = (id, o = {}, cli = CLI) => JSON.stringify({ type: 'bridge-session', sessionId: cli, bridgeSessionId: id, lastSequenceNum: 7, ...o });
const msg = (t) => JSON.stringify({ type: 'user', message: t });
function mkfile(w, lines, { eol = '\n', trailing = true, ageMs = 3600_000, cli = CLI } = {}) {
  mkdirSync(w.dir, { recursive: true });
  const f = join(w.dir, `${cli}.jsonl`);
  writeFileSync(f, lines.join(eol) + (trailing ? eol : ''));
  setMtime(f, NOW - ageMs);
  return f;
}
const opts = (w, extra = {}) => ({ apply: true, links: 'auto', live: new Set(), quietMs: 0, backupDir: join(w.root, 'bk'), ctx: w.ctx, now: NOW, ...extra });
const tmpLeft = (w) => readdirSync(w.dir).filter((n) => n.endsWith('.tmp'));

/* ------------------------------------------------------------------ hiddenNext (pure) */

test('F1 hiddenNext: mark, no owner, foreign owner, foreign org each hide; own and unmarked does not; clear row or no target gives null', () => {
  assert.equal(hiddenNext({ bridgeSessionId: 'x', noHistoryBackfill: true, ...OWN }, T), 'mark');
  assert.equal(hiddenNext({ bridgeSessionId: 'x' }, T), 'no-owner');
  assert.equal(hiddenNext({ bridgeSessionId: 'x', ownerAccountUuid: ME }, T), 'no-owner');
  assert.equal(hiddenNext({ bridgeSessionId: 'x', ...FOREIGN }, T), 'foreign-owner');
  assert.equal(hiddenNext({ bridgeSessionId: 'x', ownerAccountUuid: ME, ownerOrganizationUuid: OLD_ORG }, T), 'foreign-owner');
  assert.equal(hiddenNext({ bridgeSessionId: 'x', ownerAccountUuid: ME.toUpperCase(), ownerOrganizationUuid: ORG.toUpperCase() }, T), null, 'case never matters');
  assert.equal(hiddenNext({ bridgeSessionId: 'x', ...OWN, noHistoryBackfill: false }, T), null);
  assert.equal(hiddenNext({ bridgeSessionId: '', noHistoryBackfill: true }, T), null);
  assert.equal(hiddenNext(null, T), null);
  assert.equal(hiddenNext({ bridgeSessionId: 'x', ...FOREIGN }, null), null);
});

/* ------------------------------------------------------------------ inspectBuffer / rewriteTranscript */

test('F2 inspectBuffer without links gives exactly the old result (no link fields); with links it reports them', () => {
  const buf = Buffer.from([msg('a'), link('cse_1', FOREIGN)].join('\n') + '\n');
  const old = inspectBuffer(buf, T);
  assert.deepEqual(Object.keys(old).sort(), ['candidates', 'hs', 'rows', 'unparsable']);
  const ins = inspectBuffer(buf, T, { links: 'auto' });
  assert.equal(ins.linkRows, 1); assert.equal(ins.linkWhy, 'foreign-owner'); assert.deepEqual(ins.linkIds, ['cse_1']); assert.equal(ins.overLimit, false);
});

test('F3 EVERY id row becomes a clear row, not only the last; all other bytes stay equal; backup holds the original', () => {
  const w = world();
  const lines = [msg('hello'), link('cse_a', OWN), msg('mid'), link('cse_b', FOREIGN), msg('later'), link('cse_c', { ...FOREIGN, noHistoryBackfill: true })];
  const f = mkfile(w, lines);
  const before = readFileSync(f);
  const r = rewriteTranscript(f, T, opts(w));
  assert.equal(r.status, 'changed'); assert.equal(r.links, 3); assert.equal(r.rows, 0); assert.equal(r.linkWhy, 'mark');
  const expect = [lines[0], clearRow(CLI), lines[2], clearRow(CLI), lines[4], clearRow(CLI)].join('\n') + '\n';
  assert.equal(readFileSync(f, 'utf8'), expect);
  assert.deepEqual(readFileSync(join(w.root, 'bk', `${CLI}.jsonl`)), before, 'backup named <cli>.jsonl, byte for byte');
  assert.deepEqual(tmpLeft(w), []);
});

test('F4 each cause triggers on its own (foreign owner, no owner, mark); an own, unmarked last link does not and nothing is written', () => {
  for (const [name, o, why] of [['foreign', FOREIGN, 'foreign-owner'], ['none', {}, 'no-owner'], ['mark', { ...OWN, noHistoryBackfill: true }, 'mark']]) {
    const w = world();
    const f = mkfile(w, [msg('a'), link('cse_x', o)]);
    const r = rewriteTranscript(f, T, opts(w));
    assert.equal(r.status, 'changed', name); assert.equal(r.linkWhy, why, name); assert.equal(r.links, 1, name);
  }
  const w = world();
  const f = mkfile(w, [msg('a'), link('cse_x', OWN)]);
  const before = readFileSync(f);
  const r = rewriteTranscript(f, T, opts(w));
  assert.equal(r.status, 'unchanged'); assert.equal(r.links, 0); assert.equal(r.linkWhy, null);
  assert.deepEqual(readFileSync(f), before); assert.ok(!existsSync(join(w.root, 'bk')), 'no backup for a no-op');
});

test('F5 the judged link is the last row WITH an id: a clear row after a foreign link still triggers (the CLI skips clear rows); an own last link after a foreign one does not', () => {
  const w = world();
  const f = mkfile(w, [msg('a'), link('cse_old', FOREIGN), link('', {})]);
  const r = rewriteTranscript(f, T, opts(w));
  assert.equal(r.status, 'changed'); assert.equal(r.links, 1);
  assert.deepEqual(readFileSync(f, 'utf8').trim().split('\n').slice(1), [clearRow(CLI), link('', {})]);
  const w2 = world();
  const g = mkfile(w2, [msg('a'), link('cse_old', FOREIGN), link('cse_new', OWN)]);
  const r2 = rewriteTranscript(g, T, opts(w2));
  assert.equal(r2.status, 'unchanged', 'the newest id row is healthy: the older foreign one never matters');
});

test('F6 text "bridge-session" inside another row is untouched: only a parsed row of that type is a link row', () => {
  const w = world();
  const quoting = JSON.stringify({ type: 'user', kind: 'bridge-session', bridgeSessionId: 'cse_quoted', message: 'about "bridge-session" rows' });
  const f = mkfile(w, [quoting, link('cse_real', FOREIGN)]);
  const r = rewriteTranscript(f, T, opts(w));
  assert.equal(r.links, 1);
  const out = readFileSync(f, 'utf8').split('\n');
  assert.equal(out[0], quoting); assert.equal(out[1], clearRow(CLI));
  const w2 = world();   // a file whose only "link" is a quoting row: nothing at all to do
  const g = mkfile(w2, [quoting, msg('x')]);
  assert.equal(rewriteTranscript(g, T, opts(w2)).status, 'unchanged');
});

test('F7 CRLF rows keep their \\r and a file with no final newline stays without one; identity rows in the same file are fixed in the same write', () => {
  const w = world();
  const cred = JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: OLD_ORG, accountUuid: OLD } });
  const f = mkfile(w, [msg('a'), cred, link('cse_a', FOREIGN)], { eol: '\r\n', trailing: false });
  const r = rewriteTranscript(f, T, opts(w));
  assert.equal(r.status, 'changed'); assert.equal(r.links, 1); assert.equal(r.rows, 1, 'res.rows counts identity rows only');
  const raw = readFileSync(f, 'utf8');
  assert.ok(raw.endsWith(clearRow(CLI)), 'no newline added');
  const lines = raw.split('\r\n'); assert.equal(lines.length, 3);
  assert.equal(JSON.parse(lines[1]).attachment.organizationUuid, ORG);
  const w2 = world();
  const g = mkfile(w2, [msg('a'), link('cse_a', FOREIGN)], { eol: '\r\n' });
  rewriteTranscript(g, T, opts(w2));
  assert.equal(readFileSync(g, 'utf8'), [msg('a'), clearRow(CLI)].join('\r\n') + '\r\n');
});

test('F8 mtime moves up by 2 s (never to "now"), so a pull with --update cannot let an older remote copy win; an identity-only rewrite keeps the original mtime', () => {
  const w = world();
  const f = mkfile(w, [msg('a'), link('cse_a', FOREIGN)]);
  const m0 = statSync(f).mtimeMs;
  rewriteTranscript(f, T, opts(w));
  const dm = statSync(f).mtimeMs - m0;
  assert.ok(Math.abs(dm - 2000) < 5, `moved by ${dm} ms`);
  const w2 = world();
  const cred = JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: OLD_ORG } });
  const g = mkfile(w2, [msg('a'), cred, link('cse_a', OWN)]);
  const g0 = statSync(g).mtimeMs;
  const r = rewriteTranscript(g, T, opts(w2));
  assert.equal(r.status, 'changed'); assert.equal(r.links, 0);
  assert.equal(statSync(g).mtimeMs, g0);
});

test('F9 a file that changes before the rename is left as it is (aborted), with no temp file and no half write', () => {
  const w = world();
  const f = mkfile(w, [msg('a'), link('cse_a', FOREIGN)]);
  let seen = null;
  const r = rewriteTranscript(f, T, opts(w, { beforeRename: () => { writeFileSync(f, readFileSync(f, 'utf8') + msg('grew') + '\n'); utimesSync(f, new Date(), new Date(Date.now() + 5000)); seen = readFileSync(f); } }));
  assert.equal(r.status, 'aborted');
  assert.deepEqual(readFileSync(f), seen, 'what the other writer left is what is there');
  assert.ok(readFileSync(f, 'utf8').includes('cse_a'));
  assert.deepEqual(tmpLeft(w), []);
});

test('F10 a live CLI, an unknown process list, a recent write and a dry run write nothing', () => {
  const w = world();
  const f = mkfile(w, [msg('a'), link('cse_a', FOREIGN)]);
  const before = readFileSync(f);
  assert.equal(rewriteTranscript(f, T, opts(w, { live: new Set([CLI]) })).status, 'refused-live');
  assert.equal(rewriteTranscript(f, T, opts(w, { live: null })).status, 'refused-unknown');
  assert.equal(rewriteTranscript(f, T, opts(w, { quietMs: 24 * 3600_000 })).status, 'refused-recent');
  const dry = rewriteTranscript(f, T, opts(w, { apply: false }));
  assert.equal(dry.status, 'would-change'); assert.equal(dry.links, 1);
  assert.deepEqual(readFileSync(f), before);
  assert.ok(!existsSync(join(w.root, 'bk')), 'no backup without a write');
});

test('F11 over 100,000 rows the link rows stay (auto); a forced run (rc-repair) rewrites them anyway', () => {
  const w = world();
  const filler = msg('x');
  const lines = Array(LINK_ROW_LIMIT).fill(filler); lines.push(link('cse_a', FOREIGN));
  const f = mkfile(w, lines);
  const before = readFileSync(f);
  const r = rewriteTranscript(f, T, opts(w));
  assert.equal(r.status, 'unchanged'); assert.equal(r.overLimit, true); assert.equal(r.links, 0); assert.equal(r.linkWhy, 'foreign-owner');
  assert.deepEqual(readFileSync(f), before);
  const r2 = rewriteTranscript(f, T, opts(w, { links: 'force' }));
  assert.equal(r2.status, 'changed'); assert.equal(r2.links, 1);
  const w2 = world();   // exactly at the limit is still allowed
  const g = mkfile(w2, [...Array(LINK_ROW_LIMIT - 1).fill(filler), link('cse_a', FOREIGN)]);
  assert.equal(rewriteTranscript(g, T, opts(w2)).links, 1);
});

test('F12 force rewrites a healthy link too; a file with no id row is "unchanged" and remembered as having none', () => {
  const w = world();
  const f = mkfile(w, [msg('a'), link('cse_a', OWN)]);
  assert.equal(rewriteTranscript(f, T, opts(w, { links: 'force' })).links, 1);
  const g = mkfile(w, [msg('a'), link('')], { cli: uuid('d', 2) });
  const r = rewriteTranscript(g, T, opts(w));
  assert.equal(r.status, 'unchanged');
  assert.equal(noLinkKnown(w.ctx, g, statSync(g)), true);
});

test('F13 beforeLinks gets the ids before they leave the file, once, and not for a no-op', () => {
  const w = world();
  const f = mkfile(w, [msg('a'), link('cse_a', FOREIGN), link('cse_b', FOREIGN), link('cse_a', FOREIGN)]);
  const calls = [];
  rewriteTranscript(f, T, opts(w, { beforeLinks: (ids) => calls.push([...ids]) }));
  assert.deepEqual(calls, [['cse_a', 'cse_b']]);
  const w2 = world();
  const g = mkfile(w2, [msg('a'), link('cse_a', OWN)]);
  rewriteTranscript(g, T, opts(w2, { beforeLinks: (ids) => calls.push(ids) }));
  assert.equal(calls.length, 1);
});

/* ------------------------------------------------------------------ forgetLinks / settleTitle */

const fl = (w, f, extra = {}) => forgetLinks(w.ctx, ME, { transcript: f, cliSessionId: CLI, title: 'Session one', live: new Set(), backupDir: join(w.root, 'bk'), quietMs: 0, now: NOW, ...extra });

test('F14 forgetLinks: rewrites the rows, puts the title rows at the end and leaves the mtime where the rewrite put it (+2 s)', () => {
  const w = world();
  const f = mkfile(w, [msg('a'), link('cse_a', FOREIGN), msg('b')]);
  const m0 = statSync(f).mtimeMs;
  assert.equal(fl(w, f), 'cleared');
  const rows = readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => r.type), ['user', 'bridge-session', 'user', 'custom-title', 'agent-name']);
  assert.equal(rows[1].bridgeSessionId, ''); assert.equal(rows[3].customTitle, 'Session one');
  assert.ok(Math.abs(statSync(f).mtimeMs - m0 - 2000) < 5, 'the title append did not move the mtime');
  assert.equal(noLinkKnown(w.ctx, f, statSync(f)), true, 'the finished file is remembered as having no link row');
  assert.equal(lastLinkedEntry(f, { ctx: w.ctx }), null);
});

test('F15 forgetLinks: an unknown or live process list, an aborted write: "changed", the file untouched', () => {
  const w = world();
  const f = mkfile(w, [msg('a'), link('cse_a', FOREIGN)]);
  const before = readFileSync(f);
  assert.equal(fl(w, f, { live: null }), 'changed');
  assert.equal(fl(w, f, { live: new Set([CLI]) }), 'changed');
  assert.equal(fl(w, f, { writeSeams: { beforeRename: () => { writeFileSync(f, before + msg('grew') + '\n'); utimesSync(f, new Date(), new Date(Date.now() + 5000)); } } }), 'changed');
  assert.ok(readFileSync(f, 'utf8').includes('cse_a'), 'the link is still there');
  assert.ok(!readFileSync(f, 'utf8').includes('custom-title'));
  // no identity target (the append path would otherwise run): an unknown or live list still means no write
  const after = readFileSync(f);
  const own = (live) => forgetLinks(w.ctx, OLD, { transcript: f, cliSessionId: CLI, title: 'x', live, backupDir: join(w.root, 'bk2'), quietMs: 0 });
  assert.equal(own(null), 'changed'); assert.equal(own(new Set([CLI])), 'changed');
  assert.deepEqual(readFileSync(f), after); assert.ok(!existsSync(join(w.root, 'bk2')), 'no backup, no write');
});

test('F16 forgetLinks falls back to the old append (backup first) when nothing can be rewritten: over the row limit, or no identity target', () => {
  const w = world();
  const f = mkfile(w, [...Array(LINK_ROW_LIMIT).fill(msg('x')), link('cse_a', FOREIGN)]);
  const before = readFileSync(f);
  assert.equal(fl(w, f), 'cleared-append');
  const lines = readFileSync(f, 'utf8').trim().split('\n');
  assert.equal(lines.at(-3), clearRow(CLI)); assert.equal(JSON.parse(lines.at(-2)).customTitle, 'Session one');
  assert.deepEqual(readFileSync(join(w.root, 'bk', `${CLI}.jsonl`)), before);
  const w2 = world();
  const g = mkfile(w2, [msg('a'), link('cse_a', FOREIGN)]);
  const r = forgetLinks(w2.ctx, OLD, { transcript: g, cliSessionId: CLI, title: '', live: new Set(), backupDir: join(w2.root, 'bk'), quietMs: 0 });   // OLD has no store folder
  assert.equal(r, 'cleared-append');
  assert.equal(readFileSync(g, 'utf8').trim().split('\n').at(-1), clearRow(CLI));
});

test('F17 settleTitle puts the mtime back after the append and never throws', () => {
  const w = world();
  const f = mkfile(w, [msg('a')]);
  const m0 = statSync(f).mtimeMs;
  assert.equal(settleTitle(f, CLI, 'T').length, 2);
  assert.equal(statSync(f).mtimeMs, m0);
  assert.deepEqual(settleTitle(f, CLI, ''), []);
  assert.deepEqual(settleTitle(join(w.dir, 'nope.jsonl'), CLI, 'T'), []);
});

/* ------------------------------------------------------------------ identityPass / servePending */

test('F18 identityPass clears link rows, dates the ids that leave the file into rc-links.json, adds the title rows, counts linkRows', async () => {
  const w = world();
  const proj = join(w.projects, 'P1'); mkdirSync(proj, { recursive: true });
  const f = join(proj, `${CLI}.jsonl`);
  const t0 = iso(SWITCH - 3600_000);
  writeFileSync(f, [JSON.stringify({ type: 'user', timestamp: t0, message: 'hi' }), link('cse_oldlink', FOREIGN), JSON.stringify({ type: 'assistant', timestamp: iso(SWITCH - 1800_000), message: 'yo' })].join('\n') + '\n');
  setMtime(f, NOW - 3600_000);
  const r = await identityPass(w.ctx, { acct: ME, days: 30, apply: true, projects: w.projects, listProcs: async () => [], quietMs: 0 });
  assert.equal(r.linkRows, 1); assert.equal(r.changedFiles, 1); assert.equal(r.changed, 0);
  const rows = readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows[1].bridgeSessionId, ''); assert.deepEqual(rows.slice(-2).map((x) => x.type), ['custom-title', 'agent-name']);
  const led = readLedger(w.ctx);
  assert.equal(led.links?.cse_oldlink?.acct, OLD, 'the link was minted under the old account: dated before its row was removed');
  assert.ok(existsSync(join(w.acc, 'rc-restore', 'backup')));
  const again = await identityPass(w.ctx, { acct: ME, days: 30, apply: true, projects: w.projects, listProcs: async () => [], quietMs: 0 });
  assert.equal(again.linkRows, 0); assert.equal(again.changedFiles, 0);
});

test('F19 identityPass: a live chat with only link rows to clear is reported as running and queued as pending; a dry run reports the rows and writes nothing', async () => {
  const w = world();
  const proj = join(w.projects, 'P1'); mkdirSync(proj, { recursive: true });
  const f = join(proj, `${CLI}.jsonl`);
  writeFileSync(f, [msg('a'), link('cse_x', FOREIGN)].join('\n') + '\n'); setMtime(f, NOW - 3600_000);
  const before = readFileSync(f);
  const dry = await identityPass(w.ctx, { acct: ME, days: 30, apply: false, projects: w.projects, listProcs: async () => [{ pid: 9, ids: [CLI] }] });
  assert.deepEqual(dry.running, [{ cli: CLI.slice(0, 8), rows: 1 }]);
  const r = await identityPass(w.ctx, { acct: ME, days: 30, apply: true, projects: w.projects, listProcs: async () => [{ pid: 9, ids: [CLI] }], quietMs: 0 });
  assert.equal(r.changedFiles, 0); assert.equal(r.running.length, 1); assert.equal(r.pendingAdded, 1);
  assert.deepEqual(readFileSync(f), before);
});

test('F20 servePending: a pending chat with a marked or foreign link gets its link rows cleared (rows 0 = dropped), title rows after', async () => {
  const w = world();
  const proj = join(w.projects, 'P1'); mkdirSync(proj, { recursive: true });
  const f = join(proj, `${CLI}.jsonl`);
  writeFileSync(f, [msg('a'), link('cse_x', { ...OWN, noHistoryBackfill: true })].join('\n') + '\n'); setMtime(f, NOW - 3600_000);
  writePending(w.ctx, [{ file: f, cli: CLI, acct: ME, org: ORG, at: NOW - 1000, days: 30, tries: 0, retryAt: 0 }]);
  const r = await servePending(w.ctx, { acct: ME, listProcs: async () => [] });
  assert.equal(r.cleared, 1); assert.equal(r.dropped, 1); assert.equal(r.fixed, 0);
  const rows = readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((x) => x.type), ['user', 'bridge-session', 'custom-title', 'agent-name']);
  assert.equal(rows[1].bridgeSessionId, '');
  assert.equal(readPending(w.ctx).length, 0);
});

/* ------------------------------------------------------------------ lastLinkedEntry, the no-link cache, the once-per-sign-in guard */

test('F21 lastLinkedEntry skips clear rows; a file with no id row is remembered (in memory and on disk) and not scanned again', () => {
  const w = world();
  const f = mkfile(w, [msg('a'), link('cse_a', OWN), link('')]);
  assert.equal(lastLinkedEntry(f, { ctx: w.ctx }).bridgeSessionId, 'cse_a');
  const g = mkfile(w, [msg('a'), link('')], { cli: uuid('d', 2) });
  assert.equal(lastLinkedEntry(g, { ctx: w.ctx }), null);
  assert.ok(existsSync(join(w.acc, 'rc-nolink.json')), 'written for the next process');
  assert.equal(noLinkKnown(w.ctx, g, statSync(g)), true);
  noLinkResetMemory();   // a fresh process (the hook)
  assert.equal(noLinkKnown(w.ctx, g, statSync(g)), true, 'read back from the file');
  // proof that no scan happens: the file now holds an id row, but its size and mtime are what the cache was told: the cache answers
  const text = readFileSync(g, 'utf8');
  writeFileSync(g, text.replace('"bridgeSessionId":""', '"bridgeSessionId":"cse_z"')); setMtime(g, NOW - 1800_000);
  noLinkRemember(w.ctx, g, statSync(g));
  noLinkResetMemory();
  assert.equal(lastLinkedEntry(g, { ctx: w.ctx }), null, 'cache hit: not read');
  appendClearLine(g, CLI);   // any change of the file (size) drops the entry
  assert.equal(lastLinkedEntry(g, { ctx: w.ctx })?.bridgeSessionId, 'cse_z');
});

test('F22 the once-per-sign-in guard: a second clear in the same sign-in is refused, the next sign-in allows it; no entry allows', () => {
  const w = world();
  assert.equal(linksForgottenAllows(w.ctx, CLI, SWITCH), true);
  markLinksForgotten(w.ctx, CLI, { atMs: NOW, signInAt: SWITCH, why: 'foreign-owner' });
  assert.equal(linksForgottenAllows(w.ctx, CLI, SWITCH), false);
  assert.equal(linksForgottenAllows(w.ctx, CLI.toUpperCase(), SWITCH), false, 'case never matters');
  assert.equal(linksForgottenAllows(w.ctx, CLI, SWITCH + 1), true);
  assert.equal(linksForgottenAllows(w.ctx, uuid('d', 9), SWITCH), true, 'another chat');
  markLinksForgotten(w.ctx, CLI, { atMs: NOW, signInAt: null, why: 'mark' });
  assert.equal(linksForgottenAllows(w.ctx, CLI, null), false);
  assert.equal(readLedger(w.ctx).linksForgotten[CLI].why, 'mark');
});

/* ------------------------------------------------------------------ the live pass (liveRelinkCandidates / liveRelinkPass) */

const clearLine = (cli = CLI) => JSON.stringify({ type: 'bridge-session', sessionId: cli, bridgeSessionId: '', lastSequenceNum: 0 });
/** Chat n of the world: a record and a transcript with the given lines (an old, quiet file), under projects/. */
function chat(w, n, lines, { ageMs = 3600_000, rec = {} } = {}) {
  putRecord(w.folder.path, n, { title: `Session ${n}`, lastActivityAt: iso(NOW - ageMs), remoteControlUserEnabled: true, ...rec });
  const cli = uuid('d', n);
  const d = join(w.projects, `proj-${n}`); mkdirSync(d, { recursive: true });
  const f = join(d, `${cli}.jsonl`);
  writeFileSync(f, lines.join('\n') + '\n');
  setMtime(f, NOW - ageMs);
  return { f, cli, id: `local_${uuid('c', n)}` };
}
const L = (cli, id, o = {}) => link(id, o, cli);
const pass = (w, o = {}) => liveRelinkPass(w.ctx, { settings: RC_DEFAULTS, projects: w.projects, rcLog: null, liveCliIds: () => new Set(), now: NOW, ...o });
const liveOf = (...clis) => () => new Set(clis);

test('F23 liveRelinkCandidates: a healthy-looking last link that would start hidden (foreign owner, no owner, mark) is a hiddenNext candidate; an own link is not; a clear row after the link does not hide it', () => {
  const w = world();
  const a = chat(w, 1, [msg('a'), L(uuid('d', 1), 'cse_f', FOREIGN)]);
  const b = chat(w, 2, [msg('a'), L(uuid('d', 2), 'cse_n', { ownerAccountUuid: ME })]);                   // no org: "no-owner"
  const c = chat(w, 3, [msg('a'), L(uuid('d', 3), 'cse_own', OWN)]);
  const d = chat(w, 4, [msg('a'), L(uuid('d', 4), 'cse_f4', FOREIGN), clearLine(uuid('d', 4))]);          // the CLI skips clear rows: still hidden next
  const e = chat(w, 5, [msg('a'), L(uuid('d', 5), 'cse_own5', OWN), clearLine(uuid('d', 5))]);
  const r = liveRelinkCandidates(w.ctx, { projects: w.projects, rcLog: null, now: NOW });
  const got = Object.fromEntries(r.candidates.map((x) => [x.id, [x.why, x.hw, x.link]]));
  assert.deepEqual(got, { [a.id]: ['hiddenNext', 'foreign-owner', 'cse_f'], [b.id]: ['hiddenNext', 'no-owner', 'cse_n'], [d.id]: ['hiddenNext', 'foreign-owner', 'cse_f4'] });
  assert.ok(![c.id, e.id].some((x) => x in got));
});

test('F24 liveRelinkPass writes a hiddenNext candidate in place, sets the guard, then refuses a second clear in the same sign-in; the switch-time pass ignores and does not set it; the next sign-in allows it', async () => {
  const w = world();
  const a = chat(w, 1, [msg('a'), L(uuid('d', 1), 'cse_f', FOREIGN), msg('b')]);
  const before = readFileSync(a.f, 'utf8');
  const r = await pass(w);
  assert.deepEqual(r.cleared.map((x) => [x.id, x.why]), [[a.id, 'hiddenNext']]);
  assert.equal(readFileSync(a.f, 'utf8').replace(/\{"type":"(?:custom-title|agent-name)"[^\n]*\}\n/g, ''), before.replace(/\{"type":"bridge-session"[^\n]*\}\n/, `${clearLine(a.cli)}\n`), 'in place: the link row is a clear row, nothing is appended');
  const g = readLedger(w.ctx).linksForgotten[a.cli];
  assert.equal(g.why, 'foreign-owner');
  assert.ok(Number.isFinite(g.signInAt) || g.signInAt === null);
  assert.equal(readdirSync(join(w.acc, 'rc-restore', 'backup')).length, 1, 'a backup came first');
  // the CLI mints another link stamped with the old owner: the second clear in the same sign-in is refused
  writeFileSync(a.f, readFileSync(a.f, 'utf8') + L(a.cli, 'cse_f2', FOREIGN) + '\n'); setMtime(a.f, NOW - 3600_000);
  const again = readFileSync(a.f, 'utf8');
  const r2 = await pass(w);
  assert.equal(r2.candidates, 0);
  assert.equal(readFileSync(a.f, 'utf8'), again);
  // the switch-time pass ignores the guard and leaves the entry alone
  const at1 = readLedger(w.ctx).linksForgotten[a.cli].at;
  const r3 = await pass(w, { switchSweep: true });
  assert.deepEqual(r3.cleared.map((x) => x.id), [a.id]);
  assert.equal(readLedger(w.ctx).linksForgotten[a.cli].at, at1, 'the sweep sets no guard');
  // the next sign-in (another signInAt) allows it again
  writeFileSync(a.f, readFileSync(a.f, 'utf8') + L(a.cli, 'cse_f3', FOREIGN) + '\n'); setMtime(a.f, NOW - 3600_000);
  markLinksForgotten(w.ctx, a.cli, { atMs: NOW, signInAt: (g.signInAt ?? 0) - 1000, why: 'foreign-owner' });
  const r4 = await pass(w);
  assert.deepEqual(r4.cleared.map((x) => x.id), [a.id]);
});

test('F25 res.hidden: an idle chat whose live CLI holds the mark; not a running one, not a foreign owner, not the hook\'s own chat, not a guarded one; nothing is written', async () => {
  const w = world();
  const mk = (n, o = {}, rec = {}) => chat(w, n, [msg('a'), L(uuid('d', n), `cse_${n}`, { noHistoryBackfill: true, ...OWN, ...o })], { rec });
  const a = mk(1); const run = mk(2, {}, { isRunning: true }); const fo = mk(3, { ...FOREIGN, noHistoryBackfill: undefined }); const own = mk(4); const gd = mk(5);
  const snap = [a, run, fo, own, gd].map((x) => readFileSync(x.f, 'utf8'));
  markLinksForgotten(w.ctx, gd.cli, { atMs: NOW, signInAt: liveRelinkCandidates(w.ctx, { projects: w.projects, rcLog: null, now: NOW }).foreignCheck.signInStart ?? null, why: 'mark' });
  const r = await pass(w, { liveCliIds: liveOf(a.cli, run.cli, fo.cli, own.cli, gd.cli), hookCliSessionId: own.cli });
  assert.deepEqual(r.hidden.map((x) => x.id), [a.id], 'the one idle chat that holds the mark');
  assert.equal(r.skippedLive, 3, 'a, run and fo are candidates and live; own is the hook itself and gd is guarded');
  assert.deepEqual([a, run, fo, own, gd].map((x) => readFileSync(x.f, 'utf8')), snap, 'a live chat is never written');
});

test('F26 deferred-size: a file whose last row is a clear row is not read past the hook\'s cap (outcome deferredSize, no candidate, nothing written, not remembered); the waiter (no cap) finds the link', async () => {
  const w = world();
  const a = chat(w, 1, [msg('a'), L(uuid('d', 1), 'cse_f', FOREIGN), clearLine(uuid('d', 1)), msg('x'.repeat(5000))]);   // the link row is far from the end
  const before = readFileSync(a.f, 'utf8');
  const capped = liveRelinkCandidates(w.ctx, { projects: w.projects, rcLog: null, now: NOW, maxBytes: 0 });
  assert.equal(capped.deferredSize, 1);
  assert.equal(capped.candidates.length, 0);
  const r = await pass(w, { maxBytes: 0 });
  assert.equal(r.deferredSize, 1);
  assert.equal(r.cleared.length, 0);
  assert.equal(readFileSync(a.f, 'utf8'), before);
  assert.equal(noLinkKnown(w.ctx, a.f, statSync(a.f)), false, 'an unfinished scan is not "no link"');
  const free = liveRelinkCandidates(w.ctx, { projects: w.projects, rcLog: null, now: NOW });
  assert.equal(free.deferredSize, 0);
  assert.deepEqual(free.candidates.map((x) => x.why), ['hiddenNext']);
  // maxTotalBytes: the budget is shared by the chats of one pass
  const b = chat(w, 2, [msg('a'), L(uuid('d', 2), 'cse_f2', FOREIGN), clearLine(uuid('d', 2)), msg('y'.repeat(5000))]);
  const tot = liveRelinkCandidates(w.ctx, { projects: w.projects, rcLog: null, now: NOW, maxBytes: 100_000, maxTotalBytes: 5000 });
  assert.equal(tot.candidates.length + tot.deferredSize, 2);
  assert.equal(tot.deferredSize, 1, 'the second file does not fit the total budget');
  void b;
});

test('F26b P7 the bytes the link search read count against the total cap with the files to be rewritten (a cap that fits the rewrites alone, not the search on top, lets only one chat through)', async () => {
  const w = world();
  const a = chat(w, 1, [msg('a'), L(uuid('d', 1), 'cse_f', FOREIGN), clearLine(uuid('d', 1)), msg('x'.repeat(5000))]);
  const b = chat(w, 2, [msg('a'), L(uuid('d', 2), 'cse_f2', FOREIGN), clearLine(uuid('d', 2)), msg('y'.repeat(5000))]);
  const sa = statSync(a.f).size, sb = statSync(b.f).size;
  const scan = liveRelinkCandidates(w.ctx, { projects: w.projects, rcLog: null, now: NOW, maxBytes: 100_000, maxTotalBytes: 1e9 });
  assert.equal(scan.read, sa + sb, 'the search read both files (each one block)');
  assert.ok(sa + sb < 3 * Math.min(sa, sb) + 100, 'the two files are about the same size');
  // room for the search (sa + sb) and the first rewrite (sa), not for the second (sb): without the search bytes both would fit
  const total = sa + sb + sa + 1;
  assert.ok(sa + sb < total && total < sa + sb + sa + sb, 'the cap sits between the two cases');
  const r = await pass(w, { maxBytes: 100_000, maxTotalBytes: total });
  assert.equal(r.cleared.length, 1, 'only one rewrite fits');
  assert.equal(r.sessions.filter((x) => x.outcome === 'deferred-size').length, 1);
  assert.equal(r.deferredSize, 1);
});

test('F27 after a rewrite the file is known to hold no link row (on disk too): a second pass does not read it again, even with a cap that would defer it', async () => {
  const w = world();
  const a = chat(w, 1, [msg('x'.repeat(5000)), L(uuid('d', 1), 'cse_f', FOREIGN), msg('y')]);
  const r = await pass(w);
  assert.equal(r.cleared.length, 1);
  const st = statSync(a.f);
  assert.equal(noLinkKnown(w.ctx, a.f, st), true, 'the rewrite remembered it');
  noLinkResetMemory();                                  // a fresh process (the hook)
  assert.equal(noLinkKnown(w.ctx, a.f, st), true, 'from disk');
  const again = liveRelinkCandidates(w.ctx, { projects: w.projects, rcLog: null, now: NOW, maxBytes: 0 });
  assert.equal(again.deferredSize, 0, 'not read: not deferred');
  assert.equal(again.candidates.length, 0);
  // a file that changed is read again
  writeFileSync(a.f, readFileSync(a.f, 'utf8') + L(a.cli, 'cse_new', FOREIGN) + '\n'); setMtime(a.f, NOW - 3600_000);
  assert.equal(noLinkKnown(w.ctx, a.f, statSync(a.f)), false);
});

/* ------------------------------------------------------------------ P4 / P5: chats over the row limit */

const bigLines = (cli, link, extra = 0) => [...Array(LINK_ROW_LIMIT + extra).fill(msg('x')), link];

test('P5 a chat seen over the row limit is remembered by file size: skipped without a read while the file is as large, takes no liveMax slot, looked at again when smaller', async () => {
  const w = world();
  const big = chat(w, 1, bigLines(uuid('d', 1), L(uuid('d', 1), 'cse_f', FOREIGN)), { ageMs: 600_000 });   // the newest: first in line
  const r1 = await pass(w);
  assert.equal(r1.overLimit, 1, 'the write step found it over the limit');
  assert.equal(r1.cleared.length, 0);
  assert.equal(overLimitKnown(w.ctx, big.f, statSync(big.f).size), true, 'remembered');
  noLinkResetMemory();                                    // a fresh process: from disk
  assert.equal(overLimitKnown(w.ctx, big.f, statSync(big.f).size), true, 'on disk too');
  const small = chat(w, 3, [msg('a'), L(uuid('d', 3), 'cse_g', FOREIGN)], { ageMs: 3600_000 });
  const sc = liveRelinkCandidates(w.ctx, { projects: w.projects, rcLog: null, now: NOW });
  assert.deepEqual(sc.candidates.map((x) => x.id), [small.id], 'the big chat is no candidate any more');
  assert.equal(sc.overLimit, 1);
  const r2 = await pass(w, { settings: { ...RC_DEFAULTS, liveMax: 1 } });
  assert.deepEqual(r2.cleared.map((x) => x.id), [small.id], 'no slot was used up by the big chat');
  assert.equal(r2.candidates, 1);
  assert.equal(r2.overLimit, 1, 'still counted');
  // the file was written to (mtime changes) but is not smaller: still skipped
  setMtime(big.f, NOW - 500_000);
  assert.equal(liveRelinkCandidates(w.ctx, { projects: w.projects, rcLog: null, now: NOW }).candidates.length, 0);
  // trimmed (smaller, under the limit): looked at again, and now it is cleared in place
  writeFileSync(big.f, [...Array(1000).fill(msg('x')), L(big.cli, 'cse_f', FOREIGN)].join('\n') + '\n'); setMtime(big.f, NOW - 600_000);
  const r3 = await pass(w);
  assert.deepEqual(r3.cleared.map((x) => x.id), [big.id]);
  assert.equal(overLimitKnown(w.ctx, big.f, statSync(big.f).size), false, 'the entry went with the verdict');
});

test('P4 an idle live chat over the row limit never goes into res.hidden (stopping it would not help); it is counted in overLimit and remembered; a small one still does', async () => {
  const w = world();
  const mk = (n, lines) => chat(w, n, lines);
  const mark = (n) => L(uuid('d', n), `cse_${n}`, { noHistoryBackfill: true, ...OWN });
  const big = mk(1, bigLines(uuid('d', 1), mark(1)));
  const ok = mk(2, [msg('a'), mark(2)]);
  const live = liveOf(big.cli, ok.cli);
  const r = await pass(w, { liveCliIds: live });
  assert.deepEqual(r.hidden.map((x) => x.id), [ok.id], 'only the chat that stopping helps');
  assert.equal(r.overLimit, 1);
  assert.equal(overLimitKnown(w.ctx, big.f, statSync(big.f).size), true);
  const r2 = await pass(w, { liveCliIds: live });
  assert.deepEqual(r2.hidden.map((x) => x.id), [ok.id]);
  assert.equal(r2.overLimit, 1);
  assert.equal(r2.candidates, 1, 'skipped by the memory, no read');
});
