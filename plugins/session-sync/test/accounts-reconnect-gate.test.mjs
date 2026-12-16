/**
 * 0.11.0 (ADR 0002): the evidence gate of the post-switch connector check (reconnect-gate.mjs, reached through connrestore.mjs reconnectCheck).
 *
 * Fixture roots and fixture log folders only. Every test passes the log folder explicitly (`ctx.appLogDir`, plus `logDir` where the module is called
 * directly) and asserts it is inside SESSION_SYNC_TEST_SANDBOX (fixtures/applog.mjs logDirIn), so nothing here can read the app's real main.log, the live
 * store or the app.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync, existsSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { reconnectCheck, reconnectInstruction, reconnectFollowUp } from '../lib/accounts/connrestore.mjs';
import { scanSwitchLog, logEvidence, parseLogLine, usedServerNames, evidenceCacheFile, PRE_WINDOW_MS } from '../lib/accounts/reconnect-gate.mjs';
import { readReconnectMarker } from '../lib/accounts/restore-due.mjs';
import { makeRoot, uuid, addFolder, putRecord } from './fixtures/store.mjs';
import { makeLogDir, logDirIn, sandboxRoot, writeLog, appendLog, ccdLine, failedToConnect, retryFailed, reconnectFailed, agentReconnectError, agentReconnectOk, partialSet, noise } from './fixtures/applog.mjs';

const A = uuid('a', 1); const B = uuid('b', 1);
const OB = uuid('2', 2);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DISCORD = 'plugin:discord:discord';
const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

const C1 = { name: 'Gmail', url: 'https://gmail.example.test/mcp' };
const C2 = { name: 'Drive', url: 'https://drive.example.test/mcp' };
const entry = (conns, over = {}) => ({ org: null, capturedAt: '2026-01-15T00:00:00.000Z', eventAt: '2026-01-15T00:00:00.000Z', sessionId: 'local_x', serverCount: conns.length, settled: true, withheld: false, connectors: conns, ...over });
const iso = (ms) => new Date(ms).toISOString();
const assistantLine = (tools) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: tools.map((name, i) => ({ type: 'tool_use', id: `t${i}`, name, input: {} })) } }) + '\n';
const CLEAN = [{ name: C1.name, url: C1.url, uuid: uuid('f', 1) }, { name: C2.name, url: C2.url, uuid: uuid('f', 2) }];   // what B's set holds: a current snapshot

/**
 * A root where B is the signed-in account (switched to `switchedAgo` ago) with a settled two-connector set, a fixture log folder inside the sandbox
 * (clean: a line from before the switch and a `[CCD]` line after it) and sessions whose snapshot is current. Time is the root's virtual clock.
 */
function world({ switchedAgo = 30 * MIN, settled = true, log = true } = {}) {
  const r = makeRoot('gate');
  roots.push(r.root);
  const now = r.ctx.now();
  const sw = now - switchedAgo;
  writeFileSync(join(r.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: {
    [A]: entry([{ ...C1, uuid: uuid('e', 1) }, { ...C2, uuid: uuid('e', 2) }]),
    [B]: entry([{ ...C2, uuid: uuid('f', 2) }, { ...C1, uuid: uuid('f', 1) }], { org: OB, settled }),
  } }));
  writeFileSync(join(r.acc, 'switch-history.json'), JSON.stringify([{ at: iso(sw - 600 * MIN), acct: A }, { at: iso(sw), acct: B }]));
  const folder = addFolder(r.store, B, OB);
  const w = { r, ctx: r.ctx, now, sw, folder };
  w.logDir = makeLogDir('gate');
  assert.ok(w.logDir.startsWith(sandboxRoot()), 'the fixture log folder is inside the test sandbox');
  assert.equal(logDirIn(w.logDir), w.logDir);
  r.ctx.appLogDir = w.logDir;   // appLogDir() reads LOCALAPPDATA, which the sandbox preload does not redirect: always explicit
  w.clean = (extra = []) => [noise(sw - 2 * HOUR), ...extra, ccdLine(sw + MIN)];
  if (log) writeLog(w.logDir, w.clean());
  w.session = (n, startedMs, snapshot = CLEAN) => { putRecord(folder.path, n, { createdAt: iso(startedMs), remoteMcpServersConfig: snapshot }); return uuid('d', n); };
  w.transcript = (name, tools) => { const f = join(r.root, `${name}.jsonl`); writeFileSync(f, assistantLine(tools)); return f; };
  w.both = w.transcript('both', ['mcp__claude_ai_Gmail__search', 'mcp__claude_ai_Drive__list']);
  w.check = (sid, o = {}) => reconnectCheck({ ctx: r.ctx, cfg: {}, active: B, sessionKey: sid, now: w.now, transcript: w.both, ...o });
  return w;
}

test('fixture guard: a log folder outside the sandbox is refused, every new test folder is inside it', () => {
  assert.throws(() => logDirIn(join(sandboxRoot(), '..', 'elsewhere')), /outside the test sandbox/);
  assert.throws(() => logDirIn('C:\\Users\\someone\\AppData\\Local\\Claude\\logs'), /outside the test sandbox/);
  assert.ok(makeLogDir().startsWith(sandboxRoot()));
});

test('no evidence: clean snapshot, settled set, no failure lines -> act false, reason no-evidence, skip marker written', async () => {
  const w = world();
  const sid = w.session(1, w.sw - 120 * MIN);
  const d = await w.check(sid);
  assert.deepEqual([d.act, d.reason], [false, 'no-evidence']);
  assert.equal(d.text, undefined);
  const m = readReconnectMarker(w.ctx.acc, sid, w.sw);
  assert.equal(m.d, 'skip');
  assert.equal(m.reason, 'no-evidence');
  assert.ok(m.until > w.now, 'a skip marker that holds for the retry interval, so level 0 stays quiet');
  // the skip marker never blocks a later asked write: new evidence (a failure after the switch) asks the session
  appendLog(w.logDir, [failedToConnect(w.sw + 5 * MIN, DISCORD)]);
  w.ctx.setNow(w.now + 6 * MIN);
  const again = await w.check(sid, { now: w.now + 6 * MIN, transcript: w.transcript('with-discord', ['mcp__claude_ai_Gmail__search', 'mcp__plugin_discord_discord__reply']) });
  assert.deepEqual([again.act, again.reason], [true, 'asked']);
});

test('stale snapshot of a used connector -> told, suspects name it', async () => {
  const w = world();
  const sid = w.session(1, w.sw - 120 * MIN, [{ name: C1.name, url: C1.url, uuid: uuid('e', 1) }, CLEAN[1]]);   // Gmail under the old account's id
  const d = await w.check(sid);
  assert.deepEqual([d.act, d.reason], [true, 'asked']);
  assert.deepEqual(d.reasons, ['stale-snapshot']);
  assert.match(d.text, /Suspect connectors for this session: Gmail \(stale-snapshot\)\./);
  assert.doesNotMatch(d.text, /Leave these alone/);
});

test('a used connector the snapshot lacks -> told (stale-snapshot)', async () => {
  const w = world();
  const sid = w.session(1, w.sw - 120 * MIN, [CLEAN[1]]);   // no Gmail row at all
  const d = await w.check(sid);
  assert.deepEqual([d.act, d.reasons], [true, ['stale-snapshot']]);
  assert.match(d.text, /Suspect connectors for this session: Gmail/);
});

test('stale id of a connector the session does not use -> not told', async () => {
  const w = world();
  const sid = w.session(1, w.sw - 120 * MIN, [{ name: C1.name, url: C1.url, uuid: uuid('e', 1) }, CLEAN[1]]);
  const d = await w.check(sid, { transcript: w.transcript('drive-only', ['mcp__claude_ai_Drive__list']) });
  assert.deepEqual([d.act, d.reason], [false, 'no-evidence']);
});

test('unsettled active set -> told (partial-set), with the 0.5.24 partial wording in the list step', async () => {
  const w = world({ settled: false });
  const sid = w.session(1, w.sw - 120 * MIN);
  const d = await w.check(sid);
  assert.deepEqual([d.act, d.reasons], [true, ['partial-set']]);
  assert.match(d.text, /Reason for this check: partial-set\./);
  assert.match(d.text, /a partial list so far/);
});

test('ensureAllConfiguredConnected failed after the switch -> told (partial-set); before the switch it is not a reason', async () => {
  const w = world();
  writeLog(w.logDir, w.clean([partialSet(w.sw - 30 * MIN)]));
  const sid = w.session(1, w.sw - 120 * MIN);
  assert.deepEqual([(await w.check(sid)).act], [false], 'a partial announcement before the switch is another switch\'s');
  const w2 = world();
  writeLog(w2.logDir, w2.clean([partialSet(w2.sw + 2 * MIN)]));
  const d = await w2.check(w2.session(1, w2.sw - 120 * MIN));
  assert.deepEqual([d.act, d.reasons], [true, ['partial-set']]);
});

test('used plugin server failed after the switch only -> told (server-failed); a server the session does not use is not a reason', async () => {
  const w = world();
  writeLog(w.logDir, w.clean([failedToConnect(w.sw + 3 * MIN, DISCORD), retryFailed(w.sw + 4 * MIN, 'plugin:other:other')]));
  const sid = w.session(1, w.sw - 120 * MIN);
  const used = await w.check(sid, { transcript: w.transcript('uses-discord', ['mcp__claude_ai_Gmail__search', 'mcp__plugin_discord_discord__reply']) });
  assert.deepEqual([used.act, used.reasons], [true, ['server-failed']]);
  assert.match(used.text, new RegExp(`Suspect connectors for this session: ${DISCORD} \\(server-failed\\)\\.`));
  assert.doesNotMatch(used.text, /plugin:other:other/);
  const sid2 = w.session(2, w.sw - 120 * MIN);
  const unused = await w.check(sid2);   // transcript uses only Gmail and Drive
  assert.deepEqual([unused.act, unused.reason], [false, 'no-evidence']);
});

test('every failure line shape counts: Failed to connect, mcpRetryConnection, mcpReconnect, agent reconnect -> error (and not -> ok)', () => {
  const t = 1_800_000_000_000;
  for (const [line, server] of [
    [failedToConnect(t, 'srv-a'), 'srv-a'],
    [retryFailed(t, 'srv-b'), 'srv-b'],
    [reconnectFailed(t, 'srv-c'), 'srv-c'],
    [agentReconnectError(t, 'srv-d'), 'srv-d'],
  ]) {
    const p = parseLogLine(line);
    assert.equal(p.kind, 'failed', line);
    assert.equal(p.server, server);
  }
  assert.equal(parseLogLine(agentReconnectOk(t, 'srv-e')).kind, null);
  assert.equal(parseLogLine(partialSet(t)).kind, 'partial');
  assert.equal(parseLogLine(noise(t)).kind, null);
  assert.equal(parseLogLine('    at X._onclose (C:\\app\\x.js:1:1)'), null, 'a stack continuation has no timestamp');
  assert.equal(parseLogLine(failedToConnect(t, 'bad\x07name')).kind, null, 'a name with control characters is never kept (it would go into a prompt)');
});

test('server failing before and after the switch -> chronic, listed as leave alone, not a reason', async () => {
  const w = world();
  writeLog(w.logDir, w.clean([failedToConnect(w.sw - 30 * MIN, DISCORD), failedToConnect(w.sw + 3 * MIN, DISCORD)]));
  const sid = w.session(1, w.sw - 120 * MIN);
  const discord = w.transcript('uses-discord', ['mcp__claude_ai_Gmail__search', 'mcp__plugin_discord_discord__reply']);
  const quiet = await w.check(sid, { transcript: discord });
  assert.deepEqual([quiet.act, quiet.reason], [false, 'no-evidence'], 'chronic alone is no reason');
  // with a real reason the session is told, and the chronic server is named as one to leave alone
  const sid2 = w.session(2, w.sw - 120 * MIN, [{ name: C1.name, url: C1.url, uuid: uuid('e', 1) }, CLEAN[1]]);
  const d = await w.check(sid2, { transcript: discord });
  assert.deepEqual([d.act, d.reasons], [true, ['stale-snapshot']]);
  assert.match(d.text, /Suspect connectors for this session: Gmail \(stale-snapshot\)\./);
  assert.match(d.text, new RegExp(`Leave these alone, they were failing before the switch \\(do not reconnect them\\): ${DISCORD}\\.`));
});

test('unreadable log dir -> told (unknown); a missing folder, an off folder and a folder with no main.log all fail open', async () => {
  const w = world();
  const dirs = [join(w.logDir, 'does-not-exist'), null, ''];
  for (let i = 0; i < dirs.length; i++) {
    const sid = w.session(i + 1, w.sw - 120 * MIN);
    w.ctx.appLogDir = dirs[i];
    const d = await w.check(sid);
    assert.deepEqual([d.act, d.reasons], [true, ['unknown']], String(dirs[i]));
  }
  rmSync(join(w.logDir, 'main.log'));
  w.ctx.appLogDir = w.logDir;   // the folder exists, main.log does not
  const d4 = await w.check(w.session(4, w.sw - 120 * MIN));
  assert.deepEqual([d4.act, d4.reasons], [true, ['unknown']]);
});

test('log with no [CCD] line since the switch -> told (unknown)', async () => {
  const w = world({ log: false });
  writeLog(w.logDir, [noise(w.sw - 2 * HOUR), noise(w.sw + MIN)]);   // alive, but no [CCD] line after the switch: a format drift or a rotated log
  const d = await w.check(w.session(1, w.sw - 120 * MIN));
  assert.deepEqual([d.act, d.reasons], [true, ['unknown']]);
});

test('a log that starts after the switch (rotated) and shows nothing wrong -> told (unknown)', async () => {
  const w = world({ log: false });
  writeLog(w.logDir, [ccdLine(w.sw + 2 * MIN)]);   // nothing from before the switch: the log cannot say that nothing failed since
  const d = await w.check(w.session(1, w.sw - 120 * MIN));
  assert.deepEqual([d.act, d.reasons], [true, ['unknown']]);
  // main1.log holds the rest: the read continues into it and the log is complete
  writeLog(w.logDir, [noise(w.sw - HOUR)], { name: 'main1.log' });
  const s = scanSwitchLog(w.ctx, { sw: w.sw, logDir: w.logDir });
  assert.equal(s.ok, true);
  assert.equal(s.complete, true);
});

test('transcript not found -> told (unknown); an unreadable record snapshot -> told (unknown)', async () => {
  const w = world();
  const sid = w.session(1, w.sw - 120 * MIN);
  const d = await w.check(sid, { transcript: join(w.r.root, 'no-such.jsonl') });
  // no transcript: usedExpected finds nothing used, so the 0.5.30 filter answers first (nothing is said about a connector the session may not use)
  assert.deepEqual([d.act, d.reason], [false, 'none-used']);
  const w2 = world();
  putRecord(w2.folder.path, 3, { createdAt: iso(w2.sw - 120 * MIN), remoteMcpServersConfig: undefined });
  const d2 = await w2.check(uuid('d', 3));
  assert.deepEqual([d2.act, d2.reasons], [true, ['unknown']]);
});

test('an evidence step that throws fails open to unknown, never to silence', async () => {
  const w = world();
  const sid = w.session(1, w.sw - 120 * MIN);
  // a sets object that breaks expectedFor and a log dir whose name is not a string: every step swallows its own error
  w.ctx.appLogDir = { not: 'a path' };
  const d = await w.check(sid);
  assert.equal(d.act, true);
  assert.ok(d.reasons.includes('unknown'));
});

test('local-entry: a plugin-managed local entry the session uses, added or adopted since the switch -> told; one that merely sat there is not', async () => {
  const w = world();
  const rec = (action) => ({ v: 1, entries: { myserver: { url: 'https://local.example.test/mcp', origin: 'added' } }, lastEnsureAt: w.sw, last: { at: w.sw + 2 * MIN, listedAt: w.sw + 2 * MIN, error: null, entries: [{ name: 'myserver', url: 'https://local.example.test/mcp', action, state: 'loaded' }] } });
  const tr = w.transcript('uses-local', ['mcp__claude_ai_Gmail__search', 'mcp__myserver__tool']);
  writeFileSync(join(w.ctx.acc, 'local-entries.json'), JSON.stringify(rec('present')));
  const idle = await w.check(w.session(1, w.sw - 120 * MIN), { transcript: tr });
  assert.deepEqual([idle.act, idle.reason], [false, 'no-evidence'], 'last.at is restamped every 5 minutes: the time alone says nothing');
  writeFileSync(join(w.ctx.acc, 'local-entries.json'), JSON.stringify(rec('added')));
  const d = await w.check(w.session(2, w.sw - 120 * MIN), { transcript: tr });
  assert.deepEqual([d.act, d.reasons], [true, ['local-entry']]);
  assert.match(d.text, /Suspect connectors for this session: myserver \(local-entry\)\./);
});

test('gate always -> 0.10.2 behaviour (told with no reason), the chronic list still in the text, no suspects line', async () => {
  const w = world();
  writeLog(w.logDir, w.clean([failedToConnect(w.sw - 30 * MIN, DISCORD), failedToConnect(w.sw + 3 * MIN, DISCORD)]));
  const cfg = { connectorParity: { reconnectGate: 'always' } };
  const d = await w.check(w.session(1, w.sw - 120 * MIN), { cfg });
  assert.deepEqual([d.act, d.reason], [true, 'asked']);
  assert.equal(d.reasons, undefined);
  assert.doesNotMatch(d.text, /Suspect connectors|Reason for this check/);
  assert.match(d.text, new RegExp(`Leave these alone, they were failing before the switch \\(do not reconnect them\\): ${DISCORD}\\.`));
  // with no log at all the text is exactly the 0.10.2 text
  w.ctx.appLogDir = join(w.logDir, 'gone');
  rmSync(evidenceCacheFile(w.ctx), { force: true });
  const plain = await w.check(w.session(2, w.sw - 120 * MIN), { cfg });
  assert.equal(plain.text, reconnectInstruction({ expected: ['Drive', 'Gmail'], partial: false, local: [], sid: uuid('d', 2) }));
  // reconnectAfterSwitch false still turns the check off in both modes
  assert.equal((await w.check(w.session(3, w.sw - 120 * MIN), { cfg: { connectorParity: { reconnectGate: 'always', reconnectAfterSwitch: false } } })).reason, 'disabled');
});

test('no list yet is told whatever the gate says; the follow-up carries the chronic list and is not gated', async () => {
  const w = world();
  writeLog(w.logDir, w.clean([failedToConnect(w.sw - 30 * MIN, DISCORD), failedToConnect(w.sw + 3 * MIN, DISCORD)]));
  const sets = join(w.ctx.acc, 'connector-sets.json');
  const full = readFileSync(sets, 'utf8');
  writeFileSync(sets, JSON.stringify({ v: 1, cursor: null, accounts: {} }));   // no set for B: the list is not known
  const sid = w.session(1, w.sw - 120 * MIN);
  const first = await w.check(sid);
  assert.deepEqual([first.act, first.reason], [true, 'asked']);
  assert.match(first.text, /not known yet/);
  writeFileSync(sets, full);   // the list exists now
  const second = await w.check(sid, { now: w.now + MIN });
  assert.deepEqual([second.act, second.reason], [true, 'asked-again']);
  assert.match(second.text, /follow-up to the connector check/);
  assert.match(second.text, new RegExp(`Leave these alone.*: ${DISCORD}\\.`));
});

test('evidence cache: the second session reads the cache, no rescan within 5 minutes; a scan after that', async () => {
  const w = world();
  const sid1 = w.session(1, w.sw - 120 * MIN); const sid2 = w.session(2, w.sw - 120 * MIN);
  const cacheFile = evidenceCacheFile(w.ctx);
  assert.equal(existsSync(cacheFile), false);
  const o = { sw: w.sw, now: w.now, logDir: w.logDir };
  assert.equal(logEvidence(w.ctx, o).source, 'scan');
  assert.equal(existsSync(cacheFile), true);
  const c = JSON.parse(readFileSync(cacheFile, 'utf8'));
  assert.deepEqual(Object.keys(c).sort(), ['ccdLines', 'chronic', 'complete', 'failedAfter', 'partial', 'scannedAt', 'sw', 'v']);
  // a failure appended now is not seen: the cache answers
  appendLog(w.logDir, [failedToConnect(w.sw + 10 * MIN, DISCORD)]);
  const hit = logEvidence(w.ctx, { ...o, now: w.now + 4 * MIN });
  assert.equal(hit.source, 'cache');
  assert.deepEqual(hit.failedAfter, []);
  // through the check: session 2 reads the same cache, so a log that is unreadable now still gives the answer
  const before = statSync(cacheFile).mtimeMs;
  const d1 = await w.check(sid1);
  assert.deepEqual([d1.act, d1.reason], [false, 'no-evidence']);
  assert.equal(statSync(cacheFile).mtimeMs, before, 'a cache hit does not rewrite the cache');
  w.ctx.appLogDir = join(w.logDir, 'gone');
  const d2 = await w.check(sid2);
  assert.deepEqual([d2.act, d2.reason], [false, 'no-evidence']);
  // 5 minutes later the scan runs again and sees the failure
  w.ctx.appLogDir = w.logDir;
  const later = logEvidence(w.ctx, { ...o, now: w.now + 6 * MIN });
  assert.equal(later.source, 'scan');
  assert.deepEqual(later.failedAfter, [DISCORD]);
  // a cache of another switch is never used
  assert.equal(logEvidence(w.ctx, { ...o, sw: w.sw - HOUR, now: w.now + 7 * MIN }).source, 'scan');
  // an old switch (over an hour) keeps its cache for good
  const old = logEvidence(w.ctx, { sw: w.sw - 3 * HOUR, now: w.now + 7 * MIN, logDir: w.logDir });
  assert.equal(old.source, 'scan');
  assert.equal(logEvidence(w.ctx, { sw: w.sw - 3 * HOUR, now: w.now + 60 * MIN, logDir: w.logDir }).source, 'cache');
});

test('a corrupt cache is ignored (rescan), never trusted', () => {
  const w = world();
  writeFileSync(evidenceCacheFile(w.ctx), '{"v":1,"sw":');
  assert.equal(logEvidence(w.ctx, { sw: w.sw, now: w.now, logDir: w.logDir }).source, 'scan');
  writeFileSync(evidenceCacheFile(w.ctx), JSON.stringify({ v: 1, sw: w.sw, scannedAt: w.now, failedAfter: 'x', chronic: [] }));
  assert.equal(logEvidence(w.ctx, { sw: w.sw, now: w.now, logDir: w.logDir }).source, 'scan');
});

test('scan reads at most maxBytes, never reads past the 24 h look-back, and finds a failure at the log end', () => {
  const w = world({ log: false });
  const sw = w.sw;
  const filler = [];
  for (let i = 0; i < 12000; i++) filler.push(noise(sw - 40 * HOUR + i * 1000));   // far older than the look-back, 2000 lines
  const lines = [...filler, failedToConnect(sw - 30 * HOUR, 'too-old'), noise(sw - 2 * HOUR), failedToConnect(sw - HOUR, 'before-only'), failedToConnect(sw + MIN, 'after-only'), failedToConnect(sw - 10 * MIN, 'both'), failedToConnect(sw + 2 * MIN, 'both'), ccdLine(sw + 3 * MIN)];
  writeLog(w.logDir, lines);
  const size = statSync(join(w.logDir, 'main.log')).size;
  const full = scanSwitchLog(w.ctx, { sw, logDir: w.logDir });
  assert.equal(full.ok, true);
  assert.deepEqual(full.failedAfter, ['after-only', 'both']);
  assert.deepEqual(full.failedBefore, ['before-only', 'both']);
  assert.deepEqual(full.chronic, ['both']);
  assert.ok(full.ccdLines >= 1);
  assert.equal(full.complete, true);
  assert.ok(full.bytes < size, `stopped at the look-back (${full.bytes} of ${size} bytes)`);
  assert.ok(!full.failedBefore.includes('too-old'), 'older than the 24 h look-back is never counted');
  // a small budget: reads at most that many bytes and says the log is not complete
  const small = scanSwitchLog(w.ctx, { sw, logDir: w.logDir, maxBytes: 600 });
  assert.equal(small.ok, true);
  assert.ok(small.bytes <= 600, `read ${small.bytes}`);
  assert.equal(small.complete, false);
  assert.equal(PRE_WINDOW_MS, 24 * HOUR);
});

test('a small-budget scan that cannot reach back to the switch fails open when nothing else is wrong', async () => {
  const w = world({ log: false });
  const lines = [noise(w.sw - 2 * HOUR)];
  for (let i = 0; i < 3000; i++) lines.push(noise(w.sw + 1000 + i * 1000));
  lines.push(ccdLine(w.sw + 3100 * 1000));
  writeLog(w.logDir, lines);
  const d = await w.check(w.session(1, w.sw - 120 * MIN), { maxBytes: 4096 });
  assert.deepEqual([d.act, d.reasons], [true, ['unknown']]);
});

test('usedServerNames: plugin tool ids become plugin:<p>:<s>, local names stay, uuids and claude_ai connectors are left out', () => {
  const w = world();
  const tr = w.transcript('names', ['mcp__plugin_discord_discord__reply', 'mcp__myserver__tool', 'mcp__claude_ai_Gmail__search', `mcp__${uuid('e', 1)}__x`]);
  assert.deepEqual(usedServerNames(w.ctx, tr), ['myserver', DISCORD]);
  assert.equal(usedServerNames(w.ctx, join(w.r.root, 'missing.jsonl')), null);
});

test('silent text keeps the home report line and quotes names; the gate line sits before it', () => {
  const text = reconnectInstruction({ expected: ['Google Drive', 'Gmail'], silent: true, sid: uuid('d', 1), cli: 'C:/x/cli.mjs', suspects: ['Gmail'], reasons: ['stale-snapshot'], chronic: [DISCORD] });
  assert.match(text, /home report --session dddddddd-0000-4000-8000-000000000001 --needs-auth <names> --failed <names> --missing <names>/);
  assert.match(text, /for example --needs-auth "Google Drive,Gmail"/);
  assert.match(text, /Suspect connectors for this session: Gmail \(stale-snapshot\)\. Leave these alone, they were failing before the switch \(do not reconnect them\): plugin:discord:discord\./);
  assert.ok(text.indexOf('Suspect connectors') < text.indexOf('home report'));
  assert.doesNotMatch(text, /session_connectors_status[\s\S]*Suspect connectors[\s\S]*Suspect connectors/);
  // no gate inputs: the 0.10.2 text, byte for byte the same as with empty inputs
  assert.equal(reconnectInstruction({ expected: ['Gmail'], silent: true, sid: uuid('d', 1), cli: 'C:/x/cli.mjs' }), reconnectInstruction({ expected: ['Gmail'], silent: true, sid: uuid('d', 1), cli: 'C:/x/cli.mjs', suspects: [], reasons: [], chronic: [] }));
  assert.doesNotMatch(reconnectInstruction({ expected: ['Gmail'], silent: true }), /Suspect connectors|Leave these alone/);
  // the interactive texts carry the line too, and the follow-up
  assert.match(reconnectInstruction({ expected: ['Gmail'], suspects: ['Gmail'], reasons: ['stale-snapshot'] }), /Suspect connectors for this session: Gmail \(stale-snapshot\)\./);
  assert.match(reconnectFollowUp({ expected: ['Gmail'], chronic: [DISCORD] }), /Leave these alone, they were failing before the switch \(do not reconnect them\): plugin:discord:discord\./);
  assert.match(reconnectFollowUp({ expected: ['Gmail'], silent: true, chronic: [DISCORD] }), /Leave these alone/);
});

test('the instruction lists at most 10 suspects and 10 chronic names, once each', () => {
  const many = Array.from({ length: 14 }, (_, i) => `srv${i}`);
  const text = reconnectInstruction({ expected: ['Gmail'], suspects: [...many, 'srv0'], reasons: ['server-failed'], chronic: many });
  assert.match(text, /Suspect connectors for this session: srv0, srv1, srv2, srv3, srv4, srv5, srv6, srv7, srv8, srv9 \(server-failed\)\./);
  assert.doesNotMatch(text, /srv10/);
});

test('no em dash in the module, the fixture or this test', () => {
  for (const f of ['../lib/accounts/reconnect-gate.mjs', './fixtures/applog.mjs', './accounts-reconnect-gate.test.mjs', '../lib/accounts/connrestore.mjs']) {
    assert.equal(readFileSync(new URL(f, import.meta.url), 'utf8').includes('\u2014'), false, f);
  }
});
