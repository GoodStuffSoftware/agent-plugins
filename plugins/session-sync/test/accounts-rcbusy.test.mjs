/**
 * rcbusy (0.13.0, A4): does a chat still have work in the background? Synthetic process listings and transcripts; the process list is a seam, so nothing
 * here starts PowerShell.
 */
import './sandbox-env.mjs';   // must stay the first import (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { makeRoot, uuid } from './fixtures/store.mjs';
import { makeBusyGuard, parseTree, treeFromProcs, listTreeReal, hasOpenToolUse, claudeAncestor, SUBAGENT_RECENT_MS } from '../lib/accounts/rcbusy.mjs';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const cli = (n) => uuid('d', n);
const SECRET = 'SECRET-TOKEN-xyz';

/** A listing text from [pid, ppid, name, cmd]. */
const listing = (rows, { end = true } = {}) => rows.map(([pid, ppid, name, cmd = '']) => `P\t${pid}\t${ppid}\t${name}\t${cmd}`).join('\r\n') + (end ? '\r\nok-end\r\n' : '\r\n');
const claude = (pid, n) => [pid, 1, 'claude.exe', `"C:\\app\\claude.exe" --resume ${cli(n)} --token ${SECRET}`];
const treeOf = (rows) => parseTree(listing(rows));

function world() {
  const r = makeRoot('busy');
  const dir = join(r.root, 'projects', 'p1');
  mkdirSync(dir, { recursive: true });
  const transcript = (n, lines = [{ type: 'user', message: { role: 'user', content: 'hi' } }]) => {
    const f = join(dir, `${cli(n)}.jsonl`);
    writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    return f;
  };
  r.ctx.setNow(NOW);
  return { ...r, dir, transcript };
}
const guardOf = (w, tree) => makeBusyGuard(w.ctx, { listTree: async () => tree, now: NOW });
const chat = (n, tp) => ({ cliSessionId: cli(n), transcript: tp });
const use = (id) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] } });
const result = (id) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });

test('B1 parseTree keeps pids, names and flags only: never the command line; an incomplete or unreadable listing is null', () => {
  const t = treeOf([claude(10, 1), [11, 10, 'bash.exe', `bash -c "run ${SECRET}"`]]);
  assert.deepEqual(t.claude.get(cli(1)), [10]);
  assert.equal(t.procs.get(11).name, 'bash');
  assert.ok(!JSON.stringify([...t.procs.values(), [...t.kids], [...t.claude]]).includes(SECRET));
  assert.equal(parseTree(listing([claude(10, 1)], { end: false })), null, 'no end mark');
  assert.equal(parseTree('P\tx\ty\n' + 'ok-end\n'), null, 'a line that is not a process line');
  assert.equal(parseTree(listing([[10, 1, 'claude.exe', '']])), null, 'a claude.exe with no readable command line could be the chat');
  assert.ok(parseTree(listing([[4, 0, 'System', '']])), 'a system process with no command line is fine');
  assert.equal(parseTree(null), null);
});

test('B2 treeFromProcs: claude pids only, no children; null stays null', () => {
  const t = treeFromProcs([{ pid: 7, ids: [cli(1).toUpperCase()] }]);
  assert.deepEqual(t.claude.get(cli(1)), [7]); assert.equal(t.kids.size, 0);
  assert.equal(treeFromProcs(null), null);
});

test('B3 an unknown process list means busy (no write, no stop)', async () => {
  const w = world(); const tp = w.transcript(1);
  assert.deepEqual(await guardOf(w, null).check(chat(1, tp)), { busy: true, reason: 'unknown-processes' });
  const g = makeBusyGuard(w.ctx, { listTree: async () => { throw new Error('boom'); }, now: NOW });
  assert.equal((await g.check(chat(1, tp))).reason, 'unknown-processes');
});

test('B4 an idle chat with no children and no other signs is not busy', async () => {
  const w = world(); const tp = w.transcript(1);
  assert.deepEqual(await guardOf(w, treeOf([claude(10, 1), [20, 1, 'explorer.exe', 'explorer']])).check(chat(1, tp)), { busy: false, reason: null });
});

test('B5 a shell or interpreter below the chat\'s claude.exe is background work; other children are not; other chats\' children do not count', async () => {
  const w = world(); const tp = w.transcript(1);
  for (const name of ['bash.exe', 'sh.exe', 'powershell.exe', 'pwsh.exe', 'cmd.exe', 'python.exe', 'python3.12.exe', 'node.exe']) {
    const r = await guardOf(w, treeOf([claude(10, 1), [11, 10, name, `${name} run.js`]])).check(chat(1, tp));
    assert.equal(r.busy, true, name); assert.equal(r.reason, 'child-process', name);
  }
  // a grandchild counts too (claude -> cmd -> node)
  assert.equal((await guardOf(w, treeOf([claude(10, 1), [11, 10, 'conhost.exe', 'conhost'], [12, 11, 'node.exe', 'node server.js']])).check(chat(1, tp))).busy, true);
  for (const name of ['git.exe', 'rg.exe', 'conhost.exe']) assert.equal((await guardOf(w, treeOf([claude(10, 1), [11, 10, name, name]])).check(chat(1, tp))).busy, false, name);
  // the shell belongs to chat 2, chat 1 is idle
  assert.equal((await guardOf(w, treeOf([claude(10, 1), claude(30, 2), [31, 30, 'bash.exe', 'bash']])).check(chat(1, tp))).busy, false);
});

test('B6 an MCP server (and what it started) is not background work', async () => {
  const w = world(); const tp = w.transcript(1);
  const rows = [claude(10, 1), [11, 10, 'cmd.exe', 'cmd /c npx -y @playwright/mcp@latest'], [12, 11, 'node.exe', 'node playwright-mcp/cli.js'], [13, 12, 'node.exe', 'node child.js'],
    [14, 10, 'node.exe', 'node C:/x/server-filesystem/dist/index.js @modelcontextprotocol/server-filesystem']];
  assert.equal((await guardOf(w, treeOf(rows)).check(chat(1, tp))).busy, false);
  // the same shape without "mcp" in the command line is background work
  assert.equal((await guardOf(w, treeOf([claude(10, 1), [11, 10, 'cmd.exe', 'cmd /c npx -y some-server'], [12, 11, 'node.exe', 'node some-server.js']])).check(chat(1, tp))).busy, true);
});

test('B7 own turn end: the chat\'s own hook processes are not background work, anything else below them is judged as usual; a repair from the waiter counts them', async () => {
  const w = world(); const tp = w.transcript(1);
  const hook = [11, 10, 'cmd.exe', 'cmd /c node C:\\Users\\x\\.claude\\plugins\\cache\\a\\session-sync\\bin\\x.mjs rc-turn-end --from-hook', NOW - 2000];   // created two seconds ago: shown to be a hook of this turn end
  const t = treeC([claude(10, 1), hook, [12, 11, 'node.exe', 'node x.mjs']]);
  assert.equal((await guardOf(w, t).check(chat(1, tp), { ownTurnEnd: true })).busy, false);
  assert.equal((await guardOf(w, t).check(chat(1, tp), { ownTurnEnd: false })).busy, true);
  assert.equal((await guardOf(w, t).check(chat(1, tp))).busy, true, 'default: counted');
  // a dev server is not skipped by ownTurnEnd
  const t2 = treeC([claude(10, 1), hook, [13, 10, 'bash.exe', 'bash -c "npm run dev"']]);
  assert.equal((await guardOf(w, t2).check(chat(1, tp), { ownTurnEnd: true })).busy, true);
});

test('B8 a node process with an unreadable command line cannot be told from an MCP server or a hook: busy', async () => {
  const w = world(); const tp = w.transcript(1);
  const r = await guardOf(w, treeOf([claude(10, 1), [11, 10, 'node.exe', '']])).check(chat(1, tp), { ownTurnEnd: true });
  assert.deepEqual([r.busy, r.reason], [true, 'child-unreadable']);
});

test('B9 a helper (subagent) transcript written in the last 5 minutes is busy; an older one, none, or a non-jsonl file is not', async () => {
  const w = world(); const tp = w.transcript(1);
  const sub = join(w.dir, cli(1), 'subagents'); mkdirSync(sub, { recursive: true });
  const g = guardOf(w, treeOf([claude(10, 1)]));
  assert.equal((await g.check(chat(1, tp))).busy, false, 'empty folder');
  const f = join(sub, 'agent-a1.jsonl'); writeFileSync(f, '{}\n');
  const at = (ageMs) => utimesSync(f, (NOW - ageMs) / 1000, (NOW - ageMs) / 1000);
  at(SUBAGENT_RECENT_MS - 1000); assert.deepEqual([(await g.check(chat(1, tp))).busy, (await g.check(chat(1, tp))).reason], [true, 'subagent-recent']);
  at(SUBAGENT_RECENT_MS + 1000); assert.equal((await g.check(chat(1, tp))).busy, false);
  writeFileSync(join(sub, 'notes.txt'), 'x'); utimesSync(join(sub, 'notes.txt'), NOW / 1000, NOW / 1000);
  assert.equal((await g.check(chat(1, tp))).busy, false, 'only jsonl helper transcripts count');
  // another chat's helper folder is not this chat's
  const tp2 = w.transcript(2); mkdirSync(join(w.dir, cli(2), 'subagents'), { recursive: true });
  writeFileSync(join(w.dir, cli(2), 'subagents', 'agent-b.jsonl'), '{}\n'); utimesSync(join(w.dir, cli(2), 'subagents', 'agent-b.jsonl'), NOW / 1000, NOW / 1000);
  assert.equal((await g.check(chat(1, tp))).busy, false); assert.equal((await g.check(chat(2, tp2))).busy, true);
});

test('B10 a tool call without its result (a question or permission waits, a tool runs) is busy; a finished one, or a helper\'s, is not', async () => {
  const w = world();
  const open = w.transcript(1, [{ type: 'user', message: { content: 'go' } }, use('t1')]);
  const done = w.transcript(2, [use('t1'), result('t1'), use('t2'), result('t2')]);
  const side = w.transcript(3, [{ ...use('t1'), isSidechain: true }]);
  const mixed = w.transcript(4, [use('t1'), use('t2'), result('t1')]);
  const g = guardOf(w, treeOf([claude(10, 1)]));
  assert.deepEqual([(await g.check(chat(1, open))).busy, (await g.check(chat(1, open))).reason], [true, 'open-tool-use']);
  assert.equal((await g.check(chat(2, done))).busy, false);
  assert.equal((await g.check(chat(3, side))).busy, false, 'isSidechain is not the chat\'s own');
  assert.equal((await g.check(chat(4, mixed))).busy, true, 'one of two still open');
});

// 0.13.0 on real data: the chat file also holds `api-request-blob` rows (no timestamp; keys hash, message, sessionId, type): a copy of one message of an API request,
// message {role, content[]}, written AFTER the real rows, so a blob copy of a call comes after that call's result. Made-up content below, real row forms.
const blob = (message) => ({ type: 'api-request-blob', hash: 'h1', sessionId: 's1', message });
const blobUse = (id) => blob({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] });
const blobResult = (id) => blob({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] });
const ended = () => ({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } });
const openIn = (w, n, rows) => hasOpenToolUse(w.transcript(n, rows));

test('B10a a blob copy of a call that came after its result does not reopen it (the false busy of 7 of 14 running chats)', () => {
  const w = world();
  assert.equal(openIn(w, 1, [use('t1'), result('t1'), blobUse('t1')]), false, 'the copy follows the result');
  assert.equal(openIn(w, 2, [use('t1'), result('t1'), blobUse('t1'), blobResult('t1'), blobUse('t2')]), false, 'a blob call of a call the real rows never made');
  assert.equal(openIn(w, 3, [blobUse('t9')]), false, 'a blob alone is not a call of the chat');
});

test('B10b only real chat rows close a call: a blob copy of a result does not, a real result does, also before a later copy of the call', () => {
  const w = world();
  assert.equal(openIn(w, 1, [use('t1'), blobResult('t1')]), true, 'a copy of a result is not the result');
  assert.equal(openIn(w, 2, [use('t1'), result('t1')]), false);
  assert.equal(openIn(w, 3, [use('t1'), result('t1'), use('t1')]), false, 'a real copy of a closed call, later: still closed');
  assert.equal(openIn(w, 4, [{ ...result('t1'), isSidechain: true }, use('t1')]), true, 'a helper\'s result is not the chat\'s');
});

test('B10c a finished turn (assistant end_turn) closes every call before it; a call after it, or one of the running turn, stays open', () => {
  const w = world();
  assert.equal(openIn(w, 1, [use('t1'), ended()]), false, 'a killed turn followed by a finished one');
  assert.equal(openIn(w, 2, [use('t1'), use('t2'), result('t2'), ended()]), false);
  assert.equal(openIn(w, 3, [use('t1'), ended(), use('t2')]), true, 'a question waits after an earlier ended turn');
  assert.equal(openIn(w, 4, [use('t0'), ended(), use('t1'), use('t2'), result('t1')]), true, 'parallel calls of the running turn, one result missing');
  assert.equal(openIn(w, 5, [use('t1'), { ...ended(), isSidechain: true }]), true, 'a helper\'s end_turn is not the chat\'s');
  assert.equal(openIn(w, 6, [use('t1'), { type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'text', text: 'x' }] } }]), true, 'only end_turn ends a turn');
  assert.equal(openIn(w, 7, [use('t1'), blob({ role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'x' }] })]), true, 'a blob is not the chat\'s end of turn');
});

test('B10d the guard: a chat with blob copies after the results and an old killed turn is not busy; a waiting question after them is', async () => {
  const w = world(); const g = guardOf(w, treeOf([claude(10, 1)]));
  const idle = w.transcript(1, [use('t1'), ended(), use('t2'), result('t2'), blobUse('t2'), blobResult('t2'), ended()]);
  assert.equal((await g.check(chat(1, idle))).busy, false);
  const asking = w.transcript(2, [use('t1'), ended(), use('t2'), blobUse('t1')]);
  assert.deepEqual([(await g.check(chat(2, asking))).busy, (await g.check(chat(2, asking))).reason], [true, 'open-tool-use']);
});

test('B11 only the last ~4 MB are read: a use before the tail is not seen, a cut first line is dropped, and a use inside the tail is', () => {
  const w = world();
  const filler = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(200) } });
  const lines = [use('old'), ...Array.from({ length: 30 }, () => filler)].map((l) => (typeof l === 'string' ? l : JSON.stringify(l)));
  const f = join(w.dir, 'tail.jsonl'); writeFileSync(f, lines.join('\n') + '\n');
  assert.equal(hasOpenToolUse(f), true, 'whole file inside the default tail');
  assert.equal(hasOpenToolUse(f, 2000), false, 'the use sits before a 2 KB tail');
  const g = join(w.dir, 'tail2.jsonl'); writeFileSync(g, lines.join('\n') + '\n' + JSON.stringify(use('new')) + '\n');
  assert.equal(hasOpenToolUse(g, 2000), true);
  assert.throws(() => hasOpenToolUse(join(w.dir, 'nope.jsonl')));
});

test('B12 an unreadable or missing transcript is busy, and the process list is not asked', async () => {
  const w = world(); let asked = 0;
  const g = makeBusyGuard(w.ctx, { listTree: async () => { asked++; return treeOf([claude(10, 1)]); }, now: NOW });
  assert.deepEqual(await g.check(chat(1, join(w.dir, 'missing.jsonl'))), { busy: true, reason: 'transcript-unreadable' });
  assert.equal((await g.check({ cliSessionId: cli(1), transcript: null })).busy, true);
  assert.equal(asked, 0);
});

test('B13 one listing per guard, shared by every chat of the pass; fresh lists again; a busy answer from the files asks nothing', async () => {
  const w = world(); let asked = 0;
  const g = makeBusyGuard(w.ctx, { listTree: async () => { asked++; return treeOf([claude(10, 1), claude(11, 2), claude(12, 3)]); }, now: NOW });
  const a = w.transcript(1); const b = w.transcript(2); const c = w.transcript(3, [use('t')]);
  await Promise.all([g.check(chat(1, a)), g.check(chat(2, b)), g.check(chat(3, c))]);
  await g.check(chat(1, a));
  assert.equal(asked, 1, 'one listing for four checks (the third was busy by its file and asked nothing)');
  await g.check(chat(1, a), { fresh: true });
  assert.equal(asked, 2); assert.equal(g.listings(), 2);
  await g.check(chat(2, b));
  assert.equal(asked, 2, 'the fresh listing is the new shared one');
});

test('B14 listTreeReal: Windows only, one hidden call, a failed or incomplete call is unknown; the real script lists parent ids', async () => {
  assert.equal(await listTreeReal({ platform: 'linux', execFileFn: () => assert.fail('must not run') }), null);
  let seen = null;
  const ok = await listTreeReal({ platform: 'win32', execFileFn: (file, args, opts, cb) => { seen = { file, args, opts }; cb(null, listing([claude(10, 1), [11, 10, 'bash.exe', 'bash']])); } });
  assert.deepEqual(ok.claude.get(cli(1)), [10]);
  assert.equal(seen.file, 'powershell.exe'); assert.equal(seen.opts.windowsHide, true);
  assert.match(seen.args.join(' '), /ParentProcessId/); assert.match(seen.args.join(' '), /ok-end/);
  assert.equal(await listTreeReal({ platform: 'win32', execFileFn: (f, a, o, cb) => cb(new Error('x'), '') }), null);
  assert.equal(await listTreeReal({ platform: 'win32', execFileFn: (f, a, o, cb) => cb(null, listing([claude(10, 1)], { end: false })) }), null);
  assert.equal(await listTreeReal({ platform: 'win32', execFileFn: () => { throw new Error('spawn'); } }), null);
});

test('B15 a helper folder that cannot be listed (not "no such folder") is busy', async () => {
  const w = world(); const tp = w.transcript(1);
  const err = (code) => () => { throw Object.assign(new Error(code), { code }); };
  const g = (code) => makeBusyGuard(w.ctx, { listTree: async () => treeOf([claude(10, 1)]), now: NOW, readdirFn: err(code) });
  assert.deepEqual(await g('EACCES').check(chat(1, tp)), { busy: true, reason: 'subagents-unreadable' });
  assert.equal((await g('ENOENT').check(chat(1, tp))).busy, false);
});

/* ---------------------------------------------------------------- 0.13.0 review fixes: P2 (what counts as an MCP server or a hook) */

/** A listing with creation times: [pid, ppid, name, cmd, createdMs?]; a creation time is the line's `\t@<ms>` tail. */
const listingC = (rows) => rows.map(([pid, ppid, name, cmd = '', created]) => `P\t${pid}\t${ppid}\t${name}\t${cmd}${created === undefined ? '' : `\t@${created}`}`).join('\r\n') + '\r\nok-end\r\n';
const treeC = (rows) => parseTree(listingC(rows));
const SNAP = 'C:\\Users\\x\\.claude\\shell-snapshots\\snapshot-bash-1700000000-abc.sh';
const HOOK_CMD = 'node C:\\Users\\x\\.claude\\plugins\\cache\\a\\session-sync\\bin\\x.mjs rc-turn-end --from-hook';

test('P2a a background shell is never taken for an MCP server, whatever its command line names; cmd, node and python still are', async () => {
  const w = world(); const tp = w.transcript(1);
  for (const [name, cmd] of [['bash.exe', 'bash -c "cd /c/dev/mcp-tools && npm run dev"'], ['sh.exe', 'sh -c "run-mcp-inspector"'], ['powershell.exe', 'powershell -Command "Set-Location C:\\dev\\mcp; npm start"'], ['pwsh.exe', 'pwsh -c "watch modelcontextprotocol-docs"']]) {
    const r = await guardOf(w, treeC([claude(10, 1), [11, 10, name, cmd]])).check(chat(1, tp));
    assert.deepEqual([name, r.busy, r.reason], [name, true, 'child-process']);
  }
  // the exempt launchers stay exempt (an MCP server starts through them on Windows)
  for (const [name, cmd] of [['cmd.exe', 'cmd /c npx -y @playwright/mcp@latest'], ['node.exe', 'node C:/x/server-mcp.js'], ['python.exe', 'python -m some_mcp_server']]) {
    assert.equal((await guardOf(w, treeC([claude(10, 1), [11, 10, name, cmd]])).check(chat(1, tp))).busy, false, name);
  }
  // an MCP server started through a shell is not told from background work: busy (the safe answer)
  assert.equal((await guardOf(w, treeC([claude(10, 1), [11, 10, 'bash.exe', 'bash -c "npx @playwright/mcp"']])).check(chat(1, tp))).busy, true);
});

test('P2b only a process shown to be a hook of this turn end is exempt: not a shell of the Bash tool (shell-snapshots), not an old process, not one of unknown age', async () => {
  const w = world(); const tp = w.transcript(1);
  const own = { ownTurnEnd: true };
  const at = (rows) => guardOf(w, treeC(rows)).check(chat(1, tp), own);
  // a hook that just started: exempt
  assert.equal((await at([claude(10, 1), [11, 10, 'cmd.exe', `cmd /c ${HOOK_CMD}`, NOW - 3000]])).busy, false);
  // the same line, old: a background process of the model
  assert.deepEqual((await at([claude(10, 1), [11, 10, 'cmd.exe', `cmd /c ${HOOK_CMD}`, NOW - 60 * 60 * 1000]])).reason, 'child-process');
  // unknown creation time: cannot be told, busy
  assert.deepEqual((await at([claude(10, 1), [11, 10, 'cmd.exe', `cmd /c ${HOOK_CMD}`]])).reason, 'child-process');
  // a shell the Bash tool started carries its snapshot: busy even when it is new and names plugins/cache
  const bg = await at([claude(10, 1), [11, 10, 'bash.exe', `bash -c "source ${SNAP} && cd /c/Users/x/.claude/plugins/cache/a && npm run watch"`, NOW - 1000]]);
  assert.deepEqual([bg.busy, bg.reason], [true, 'child-process']);
  // a hook run through a shell of its own (no snapshot) and fresh is exempt; an old one is not
  assert.equal((await at([claude(10, 1), [11, 10, 'bash.exe', `bash -c "${HOOK_CMD}"`, NOW - 2000]])).busy, false);
  assert.equal((await at([claude(10, 1), [11, 10, 'bash.exe', `bash -c "${HOOK_CMD}"`, NOW - 10 * 60 * 1000]])).busy, true);
  // a creation time in the future (clock skew) is not "just started"
  assert.equal((await at([claude(10, 1), [11, 10, 'cmd.exe', `cmd /c ${HOOK_CMD}`, NOW + 10 * 60 * 1000]])).busy, true);
});

test('R7 a PowerShell tool run (claude > cmd with CLAUDE_CODE_SHELL_LAUNCHER) is never taken for an MCP server or a hook, whatever its temp path says', async () => {
  const w = world(); const tp = w.transcript(1);
  const LAUNCH = 'cmd /c "set CLAUDE_CODE_SHELL_LAUNCHER=1 && powershell -File C:\\Users\\x\\AppData\\Local\\Temp\\claude\\mcp-out\\run.ps1 > out.txt"';
  const r = await guardOf(w, treeC([claude(10, 1), [11, 10, 'cmd.exe', LAUNCH]])).check(chat(1, tp));
  assert.deepEqual([r.busy, r.reason], [true, 'child-process']);
  // the same with a hook-looking path and a fresh creation time, at a turn end of the chat itself
  const h = await guardOf(w, treeC([claude(10, 1), [11, 10, 'cmd.exe', `${LAUNCH} plugins\\cache\\a rc-turn-end --from-hook`, NOW - 1000]])).check(chat(1, tp), { ownTurnEnd: true });
  assert.deepEqual([h.busy, h.reason], [true, 'child-process']);
  // without the launcher word the same cmd line is still an exempt MCP server
  assert.equal((await guardOf(w, treeC([claude(10, 1), [11, 10, 'cmd.exe', 'cmd /c "powershell -File C:\\Temp\\mcp-out\\run.ps1"']])).check(chat(1, tp))).busy, false);
});

test('P2c parseTree: an optional creation time at the end of a line; a bad one is a bad listing; the command line is still never kept', () => {
  const t = treeC([claude(10, 1), [11, 10, 'bash.exe', `bash -c "run ${SECRET}"`, 1766232000000], [12, 10, 'node.exe', 'node x.js']]);
  assert.equal(t.procs.get(11).created, 1766232000000);
  assert.equal(t.procs.get(12).created, null, 'no time: null');
  assert.ok(!JSON.stringify([...t.procs.values()]).includes(SECRET));
  assert.equal(parseTree('P\t11\t10\tbash.exe\tcmd\t@12x\nok-end\n'), null);
  assert.equal(parseTree('P\t11\t10\tbash.exe\tcmd\t@1\textra\nok-end\n'), null);
});

test('P2d the real script asks for CreationDate as epoch milliseconds, after the command line', async () => {
  let script = '';
  await listTreeReal({ platform: 'win32', execFileFn: (file, args, opts, cb) => { script = args.join(' '); cb(null, listingC([claude(10, 1)])); } });
  assert.match(script, /CreationDate/); assert.match(script, /ToUnixTimeMilliseconds/);
});

test('W1 claudeAncestor: the nearest claude above a process; null for an unknown pid, no claude above, or a broken chain', () => {
  const t = treeC([[1, 0, 'System', ''], claude(10, 1), [11, 10, 'bash.exe', `bash -c "source ${SNAP}"`], [12, 11, 'node.exe', 'node cli.mjs home wait'], [20, 1, 'explorer.exe', 'explorer'], [21, 20, 'node.exe', 'node x'], [30, 99, 'node.exe', 'node orphan']]);
  assert.equal(claudeAncestor(t, 12), 10);
  assert.equal(claudeAncestor(t, 11), 10);
  assert.equal(claudeAncestor(t, 21), null, 'no claude above it');
  assert.equal(claudeAncestor(t, 30), null, 'the parent is gone from the listing');
  assert.equal(claudeAncestor(t, 777), null, 'not in the listing');
  assert.equal(claudeAncestor(null, 12), null);
  const loop = treeC([[5, 6, 'node.exe', 'a'], [6, 5, 'node.exe', 'b']]);
  assert.equal(claudeAncestor(loop, 5), null, 'a cycle ends');
});
