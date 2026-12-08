/**
 * 0.5.28 cross-org first-prompt notice (lib/accounts/crossorg.mjs, `artifact-hook.mjs crossorg`). Fixture homes only, run as a real child process
 * (the hook's own input and output); the live store and transcripts are never read.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, utimesSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { decide, buildTexts, readHistory, localTime, pruneMarkers, crossOrgCheck, MARKER_MAX_AGE_MS } from '../lib/accounts/crossorg.mjs';
import { crossOrgSettings } from '../lib/config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK = join(HERE, '..', 'lib', 'artifact-hook.mjs');
const A = 'a'.repeat(8) + '-1111-4111-8111-' + '1'.repeat(12);
const B = 'b'.repeat(8) + '-2222-4222-8222-' + '2'.repeat(12);
const SID = '5f0e3c1a-9d2b-4c7e-8a11-0123456789ab';
const BODY = 'SECRET-BODY-TEXT-do-not-carry';
const SW = Date.parse('2026-12-06T18:47:19Z');
const iso = (ms) => new Date(ms).toISOString();

const tmps = [];
afterEach(() => { for (const d of tmps.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });

const asst = (ms, { cc = 150000, cr = 0 } = {}) => JSON.stringify({
  isSidechain: false, type: 'assistant', uuid: 'u',
  message: { model: 'claude-x', role: 'assistant', content: [{ type: 'text', text: BODY }], usage: { input_tokens: 2, cache_creation_input_tokens: cc, cache_read_input_tokens: cr, output_tokens: 7 } },
  timestamp: iso(ms),
});
const compact = (ms) => JSON.stringify({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', timestamp: iso(ms) });
const userLine = (ms) => JSON.stringify({ isSidechain: false, type: 'user', message: { role: 'user', content: BODY }, uuid: 'u2', timestamp: iso(ms) });

/** A sandbox home with config, history and a transcript. o: { hist (array of [ms, acct]), lines (strings), cfg, marker } */
function world(o = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ss-crossorg-'));
  tmps.push(home);
  const state = join(home, '.claude', 'session-sync');
  const acc = join(state, 'accounts');
  mkdirSync(acc, { recursive: true });
  const hist = 'hist' in o ? o.hist : [[SW - 86400000, B], [SW, A]];
  if (hist) writeFileSync(join(acc, 'switch-history.json'), JSON.stringify(hist.map(([at, acct]) => ({ at: iso(at), acct }))));
  if (o.cfg) writeFileSync(join(state, 'config.json'), JSON.stringify(o.cfg));
  const transcript = join(home, 'transcript.jsonl');
  writeFileSync(transcript, (o.lines ?? [asst(SW - 3600000), userLine(SW + 60000)]).join('\n') + '\n');
  if (o.marker) {
    const dir = join(home, '.claude', 'agent-companion', 'state', 'checkpoints');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${SID}.json`), JSON.stringify(o.marker));
  }
  return { home, state, acc, transcript };
}
const markers = (w) => readdirSync(w.acc).filter((f) => /^crossorg-/.test(f));
function run(w, payload = {}) {
  const env = { ...process.env, USERPROFILE: w.home, HOME: w.home, APPDATA: join(w.home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(w.home, '.config') };
  const input = { session_id: SID, transcript_path: w.transcript, prompt: 'next thing', hook_event_name: 'UserPromptSubmit', ...payload };
  const r = spawnSync(process.execPath, [HOOK, 'crossorg'], { env, input: JSON.stringify(input), encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
}

test('warn fires once for a session that last ran under the other account before the switch', () => {
  const w = world({ cfg: { artifactShare: { emails: { [B.slice(0, 8)]: 'old@example.com' } } } });
  const out = run(w);
  assert.ok(out);
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(out.systemMessage, /last ran on old@example\.com before the account switch at \d{4}-\d\d-\d\d \d\d:\d\d/);
  assert.match(out.systemMessage, /thinking is not carried over/);
  assert.match(out.systemMessage, /re-reads about 150k tokens/);
  assert.match(out.hookSpecificOutput.additionalContext, /old@example\.com/);
  assert.match(out.hookSpecificOutput.additionalContext, /150k tokens/);
  assert.doesNotMatch(JSON.stringify(out), /fresh session|new session|start over/i);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(BODY), 'message text is never carried');
  assert.equal(markers(w).length, 1);
  assert.equal(run(w), null, 'the second prompt of the same session is not warned again');
  assert.equal(markers(w).length, 1);
});

test('the account id stands in when no email is configured', () => {
  const out = run(world());
  assert.match(out.systemMessage, /account bbbbbbbb/);
});

test('no warning when the last turn ran under the account that is loaded now', () => {
  const w = world({ hist: [[SW - 86400000, A], [SW - 5 * 3600000, B], [SW, A]], lines: [asst(SW - 6 * 3600000), userLine(SW + 1000)] });
  assert.equal(run(w), null);
  assert.equal(markers(w).length, 1, 'the "not due" decision is remembered');
});

test('no warning when a compact boundary follows the last pre-switch turn', () => {
  const w = world({ lines: [asst(SW - 3600000), compact(SW - 1800000), userLine(SW + 1000)] });
  assert.equal(run(w), null);
});

test('no warning when no switch is recorded (no history, or a single entry)', () => {
  assert.equal(run(world({ hist: null })), null);
  assert.equal(run(world({ hist: [[SW, A]] })), null);
});

test('no warning when the session already ran after the switch', () => {
  const w = world({ lines: [asst(SW - 3600000), asst(SW + 600000), userLine(SW + 700000)] });
  assert.equal(run(w), null);
});

test('no warning when the history does not reach back to the last turn', () => {
  const w = world({ hist: [[SW - 1000, B], [SW, A]], lines: [asst(SW - 3600000), userLine(SW + 1000)] });
  assert.equal(run(w), null);
});

test('block mode blocks the first prompt once, the second try passes', async () => {
  const w = world();
  const o = { acc: w.acc, sid: SID, transcript: w.transcript, mode: 'block', emails: {}, home: w.home };
  const out = await crossOrgCheck(o);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /last ran on account bbbbbbbb before the account switch at/);
  assert.match(out.reason, /Send your message again/);
  assert.equal(out.systemMessage, undefined);
  assert.equal(await crossOrgCheck(o), null);
  assert.equal(await crossOrgCheck(o), null);
  assert.equal(markers(w).length, 1);
});

test('block mode in the hook: a session the app does not list as interactive is warned, never blocked', () => {
  const w = world({ cfg: { crossOrg: { prompt: 'block' } } });   // no app record for the session in the fixture
  const out = run(w);
  assert.equal(out.decision, undefined);
  assert.ok(out.systemMessage);
  assert.equal(run(w), null);
});

test('a marker written shortly before the last turn (the checkpoint reply follows it) still counts as newer', () => {
  const w = world({ marker: { v: 1, at: iso(SW - 3600000 - 120000), files: ['C:/work/notes/a.md'] } });   // 2 min before the last assistant record
  assert.match(run(w).hookSpecificOutput.additionalContext, /a\.md/);
});

test('a turn that ended within the detection lag of the recorded switch is not counted as before it', () => {
  const w = world({ lines: [asst(SW - 60000), userLine(SW + 60000)] });
  assert.equal(run(w), null);
});

test('off: no output, nothing written', () => {
  const w = world({ cfg: { crossOrg: { prompt: 'off' } } });
  assert.equal(run(w), null);
  assert.equal(markers(w).length, 0);
});

test('a slash command prompt, missing input or an unreadable transcript is never warned or remembered', () => {
  const w = world();
  assert.equal(run(w, { prompt: '/compact' }), null);
  assert.equal(run(w, { session_id: '' }), null);
  assert.equal(run(w, { transcript_path: join(w.home, 'missing.jsonl') }), null);
  assert.equal(markers(w).length, 0);
  assert.ok(run(w), 'a normal prompt after those still warns');
});

test('a corrupt history or a garbage hook input exits 0 with no output', () => {
  const w = world();
  writeFileSync(join(w.acc, 'switch-history.json'), '{not json');
  assert.equal(run(w), null);
  const env = { ...process.env, USERPROFILE: w.home, HOME: w.home };
  const r = spawnSync(process.execPath, [HOOK, 'crossorg'], { env, input: 'not json at all', encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), '');
});

test('checkpoint files are listed when a marker newer than the last pre-switch turn exists', () => {
  const w = world({ marker: { v: 1, at: iso(SW - 600000), reason: 'account switch', files: ['C:/work/notes/decisions.md', 'C:/work/notes/open-tasks.md'], summaryChars: 900 } });
  const out = run(w);
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /C:\/work\/notes\/decisions\.md, C:\/work\/notes\/open-tasks\.md/);
  assert.match(ctx, /Read them before continuing/);
  assert.doesNotMatch(out.systemMessage, /decisions\.md/, 'the user line stays short');
});

test('a checkpoint marker older than the last pre-switch turn is not listed', () => {
  const w = world({ marker: { v: 1, at: iso(SW - 7200000), files: ['C:/old/file.md'] } });
  assert.doesNotMatch(run(w).hookSpecificOutput.additionalContext, /old\/file\.md/);
});

test('decide and buildTexts: the pure parts', () => {
  const hist = [{ at: SW - 3600000, acct: B }, { at: SW, acct: A }];
  assert.deepEqual(decide(hist, { lastAssistantAt: SW - 300000, compactAfter: false }), { sw: SW - 0, from: B, to: A });
  assert.equal(decide(hist, { lastAssistantAt: SW, compactAfter: false }), null, 'not before the switch');
  assert.equal(decide(hist, { lastAssistantAt: SW - 300000, compactAfter: true }), null);
  assert.equal(decide(hist, null), null);
  const t = buildTexts({ from: B, sw: SW, ctxTokens: null, emails: {}, marker: null });
  assert.match(t.user, /re-reads its whole context/);
  assert.equal(localTime(SW).length, 16);
  assert.deepEqual(readHistory(join(tmpdir(), 'ss-no-such-dir-crossorg')), []);
});

test('config: crossOrg.prompt defaults to warn, accepts block and off, falls back on a bad value; the CLI saves it', () => {
  assert.deepEqual(crossOrgSettings({}), { prompt: 'warn' });
  assert.equal(crossOrgSettings({ crossOrg: { prompt: 'BLOCK' } }).prompt, 'block');
  assert.equal(crossOrgSettings({ crossOrg: { prompt: 'off' } }).prompt, 'off');
  assert.equal(crossOrgSettings({ crossOrg: { prompt: 'nope' } }).prompt, 'warn');
  const w = world();
  const env = { ...process.env, USERPROFILE: w.home, HOME: w.home, APPDATA: join(w.home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(w.home, '.config') };
  const cli = join(HERE, '..', 'lib', 'cli.mjs');
  const set = spawnSync(process.execPath, [cli, 'config', 'crossOrg.prompt', 'block'], { env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(set.status, 0, set.stderr);
  assert.equal(JSON.parse(readFileSync(join(w.state, 'config.json'), 'utf8')).crossOrg.prompt, 'block');
  assert.equal(spawnSync(process.execPath, [cli, 'config', 'crossOrg.prompt', 'maybe'], { env, encoding: 'utf8', windowsHide: true, timeout: 30000 }).status, 2);
  assert.equal(JSON.parse(spawnSync(process.execPath, [cli, 'config'], { env, encoding: 'utf8', windowsHide: true, timeout: 30000 }).stdout).crossOrg.prompt, 'block');
});

test('the hooks file registers crossorg on UserPromptSubmit with a short timeout', () => {
  const hooks = JSON.parse(readFileSync(join(HERE, '..', 'hooks', 'hooks.json'), 'utf8')).hooks;
  const h = hooks.UserPromptSubmit.flatMap((g) => g.hooks).find((x) => x.args.includes('crossorg') && /artifact-hook\.mjs$/.test(x.args[0]));
  assert.ok(h);
  assert.ok(h.timeout <= 10);
});

test('markers older than 30 days are pruned when a new marker is made; recent and unrelated files stay', () => {
  const w = world();
  const old = join(w.acc, 'crossorg-0123456789abcdef.json');
  const fresh = join(w.acc, 'crossorg-fedcba9876543210.json');
  const other = join(w.acc, 'state.json');
  for (const f of [old, fresh, other]) writeFileSync(f, '{}');
  const past = new Date(Date.now() - MARKER_MAX_AGE_MS - 86400000);
  utimesSync(old, past, past);
  utimesSync(other, past, past);
  run(w);   // a due session: makes its own marker, which prunes
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(fresh), true);
  assert.equal(existsSync(other), true);
  pruneMarkers(join(w.acc, 'does-not-exist'));   // never throws
});
