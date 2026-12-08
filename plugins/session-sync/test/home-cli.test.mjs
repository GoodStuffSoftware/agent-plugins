/**
 * 0.6.0 home chat, leg A: `session-sync home set|show|clear|ack|report|check|wait` through the real cli.mjs as a child process.
 * Fixtures only: cworld is a sandbox home with a synthetic store; nothing of the live store or ~/.claude/session-sync is read.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync, utimesSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { cworld, cleanupWorlds, CLI, waitFor, A, B } from './fixtures/cliworld.mjs';
import { uuid } from './fixtures/store.mjs';

after(cleanupWorlds);

const HOME_SID = uuid('d', 1);       // cliSessionId of fixture record 1 ("A 1")
const SID2 = uuid('d', 2);
const SID3 = uuid('e', 3);           // a session the store has no record of
const NO_ENV = { CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', CLAUDE_PLUGIN_OPTION_ACCOUNTLINK: 'off' };

/** One account, no link question, so the only items are the ones a test makes. */
const world = (config = {}) => cworld({ accounts: 1, config: { accountLink: 'off', home: { routing: true }, ...config } });
const run = (w, args, env = {}) => w.run(['home', ...args], { ...NO_ENV, ...env });
const runJson = (w, args, env) => { const r = run(w, [...args, '--json'], env); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
const aliveFile = (w) => join(w.acc, 'home-alive.json');
const reportFile = (w, sid) => join(w.acc, 'session-reports', `${sid}.json`);
const homeFile = (w) => join(w.acc, 'home.json');
const goLiveFile = (w) => join(w.acc, 'go-live-result.json');
const putGoLive = (w, id = 'gl1') => { mkdirSync(w.acc, { recursive: true }); writeFileSync(goLiveFile(w), JSON.stringify({ id, status: 'ok', log: 'go-live.log' })); };

/** Start `home wait` as a child process; resolves with {code, line} when it exits. */
function startWait(w, args) {
  const env = {
    ...process.env, ...NO_ENV, USERPROFILE: w.home, HOME: w.home, APPDATA: join(w.home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(w.home, '.config'),
    CLAUDE_SESSION_SYNC_REMOTE: w.remote, SESSION_SYNC_TEST_APP_STATE: w.appFile,
  };
  const child = spawn(process.execPath, [CLI, 'home', 'wait', ...args], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve) => child.on('close', (code) => resolve({ code, out, err, line: out.trim().split('\n').filter(Boolean).pop() })));
  return { child, done };
}
const exitOf = async (p) => { const r = await p.done; assert.equal(r.code, 0, r.err); return JSON.parse(r.line); };

test('set: records the session with the title of its record; replacing names the old one; set with no session id is refused', () => {
  const w = world();
  const none = run(w, ['set']);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /no session id/);
  assert.equal(existsSync(homeFile(w)), false);

  const a = runJson(w, ['set', '--session', HOME_SID]);
  assert.equal(a.ok, true);
  assert.equal(a.home.cliSessionId, HOME_SID);
  assert.equal(a.home.title, 'A 1');
  assert.match(a.home.localId, /^local_/);
  assert.equal(a.replaced, null);
  assert.equal(JSON.parse(readFileSync(homeFile(w), 'utf8')).cliSessionId, HOME_SID);

  const same = runJson(w, ['set', '--session', HOME_SID]);
  assert.equal(same.replaced, null, 'setting the same session again replaces nothing');

  const b = runJson(w, ['set', '--session', SID3]);       // no record in the store: ids only
  assert.equal(b.home.cliSessionId, SID3);
  assert.equal(b.home.title, null);
  assert.equal(b.home.localId, null);
  assert.equal(b.replaced.cliSessionId, HOME_SID);
  const text = run(w, ['set', '--session', HOME_SID]);
  assert.match(text.stdout, /It replaces/);
  assert.equal(run(w, ['set', '--session', 'nope']).status, 2, 'a malformed id is refused');
});

test('show --json: no home; then home, routing, items and which are new', () => {
  const w = world();
  const a = runJson(w, ['show']);
  assert.equal(a.home, null);
  assert.equal(a.routing, 'home');
  assert.equal(a.live, false);
  assert.deepEqual(a.items, []);
  assert.deepEqual(a.new, []);

  run(w, ['set', '--session', HOME_SID]);
  putGoLive(w);
  const b = runJson(w, ['show']);
  assert.equal(b.home.cliSessionId, HOME_SID);
  assert.equal(b.live, true);
  assert.equal(b.running, false);
  assert.deepEqual(b.items.map((i) => i.key), ['golive:gl1-ok']);
  assert.deepEqual(b.new, ['golive:gl1-ok']);
  assert.match(run(w, ['show']).stdout, /\[new\]\s+go-live\s+golive:gl1-ok/, 'the plain form lists the item too');

  const off = world({ home: { routing: false } });
  assert.equal(runJson(off, ['show']).routing, 'legacy');
});

test('clear: removes the home; clearing again says none was set', () => {
  const w = world();
  run(w, ['set', '--session', HOME_SID]);
  assert.equal(runJson(w, ['clear']).cleared, true);
  assert.equal(existsSync(homeFile(w)), false);
  assert.equal(runJson(w, ['clear']).cleared, false);
  assert.match(run(w, ['clear']).stdout, /No session-sync chat was set/);
});

test('ack: --keys adds those keys, --all every current item, and a key whose item is gone is dropped; --keys needs a value', () => {
  const w = world();
  run(w, ['report', '--session', HOME_SID, '--needs-auth', 'alpha']);
  run(w, ['report', '--session', SID2, '--failed', 'beta']);
  const before = runJson(w, ['show']);
  assert.equal(before.items.length, 2);
  const [k1, k2] = before.items.map((i) => i.key);
  assert.match(k1, /^sessrep:/);

  const one = runJson(w, ['ack', '--keys', k1]);
  assert.deepEqual(one.added, [k1]);
  assert.deepEqual(one.acked, [k1]);
  assert.deepEqual(runJson(w, ['show']).new, [k2], 'only the other item is still new');

  const all = runJson(w, ['ack', '--all']);
  assert.deepEqual(all.acked, [k1, k2].sort());
  assert.deepEqual(runJson(w, ['show']).new, []);

  run(w, ['report', '--session', SID2]);                  // empty report: the second item is gone
  const dropped = runJson(w, ['ack', '--all']);
  assert.deepEqual(dropped.acked, [k1], 'the acked key of the vanished item is dropped');

  const bogus = runJson(w, ['ack', '--keys', 'bogus:1']);
  assert.deepEqual(bogus.acked, [k1, 'bogus:1'].sort(), 'a given key is stored as given');
  assert.deepEqual(runJson(w, ['ack', '--all']).acked, [k1], 'the next ack drops it: no such item');

  const bare = run(w, ['ack', '--keys']);
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /--keys needs/);
});

test('report: writes names only; an empty report deletes the file; the session id is required', () => {
  const w = world();
  assert.equal(run(w, ['report', '--needs-auth', 'x']).status, 2);

  const r = runJson(w, ['report', '--session', HOME_SID, '--needs-auth', 'zeta,alpha,https://secret.example.test/mcp,alpha', '--failed', `${SID2},beta`, '--missing', 'gamma']);
  assert.deepEqual(r.report.needsAuth, ['alpha', 'zeta'], 'sorted, de-duplicated, no URL');
  assert.deepEqual(r.report.failed, ['beta'], 'no session id as a name');
  assert.deepEqual(r.report.missing, ['gamma']);
  assert.equal(r.report.title, 'A 1');
  const raw = readFileSync(reportFile(w, HOME_SID), 'utf8');
  assert.doesNotMatch(raw, /secret|https?:/);
  assert.deepEqual(readdirSync(join(w.acc, 'session-reports')), [`${HOME_SID}.json`]);

  const again = runJson(w, ['report', '--session', HOME_SID, '--needs-auth', 'alpha']);
  assert.deepEqual(again.report.failed, [], 'a new report replaces the old one');

  const empty = runJson(w, ['report', '--session', HOME_SID]);
  assert.equal(empty.report, null);
  assert.equal(existsSync(reportFile(w, HOME_SID)), false);
  const onlyUrl = runJson(w, ['report', '--session', HOME_SID, '--failed', 'https://x.example.test']);
  assert.equal(onlyUrl.report, null, 'a list of only rejected names is an empty report');
});

test('check: the home session claims its go-live report once; another session claims nothing; home routing off claims nothing', () => {
  const w = world();
  run(w, ['set', '--session', HOME_SID]);
  putGoLive(w);
  const claimed = () => readdirSync(w.acc).filter((n) => n.startsWith('go-live-reported-'));

  const other = runJson(w, ['check', '--session', SID2]);
  assert.equal(other.mode, 'other');
  assert.deepEqual(other.text, []);
  assert.match(other.note, /not the session-sync chat/);
  assert.deepEqual(other.items.map((i) => i.key), ['golive:gl1-ok'], 'it still lists what is waiting');
  assert.deepEqual(claimed(), [], 'nothing was claimed');
  assert.match(run(w, ['check', '--session', SID2]).stdout, /nothing was claimed/);

  const first = runJson(w, ['check', '--session', HOME_SID]);
  assert.equal(first.mode, 'home');
  assert.equal(first.text.length, 1);
  assert.match(first.text[0], /go-live\.log/);
  assert.equal(first.note, undefined);
  assert.deepEqual(first.items.map((i) => i.key), ['golive:gl1-ok'], 'the items are collected before the take claims');
  assert.equal(claimed().length, 1);

  const second = runJson(w, ['check', '--session', HOME_SID]);
  assert.deepEqual(second.text, [], 'told once');
  assert.deepEqual(second.items, []);

  const off = world({ home: { routing: false } });
  run(off, ['set', '--session', HOME_SID]);
  putGoLive(off);
  const legacy = runJson(off, ['check', '--session', HOME_SID]);
  assert.equal(legacy.mode, 'legacy');
  assert.deepEqual(legacy.text, []);
  assert.deepEqual(readdirSync(off.acc).filter((n) => n.startsWith('go-live-reported-')), []);
});

test('wait: times out with a short poll and max, and leaves no heartbeat', async () => {
  const w = world();
  run(w, ['set', '--session', HOME_SID]);
  const r = run(w, ['wait', '--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '0.02']);   // 1.2 s
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').pop()), { reason: 'timeout' });
  assert.equal(existsSync(aliveFile(w)), false);
  assert.equal(run(w, ['wait']).status, 2, 'the session id is required');
});

test('wait: exits with reason new on a key that is not acked, and deletes its heartbeat', async () => {
  const w = world();
  run(w, ['set', '--session', HOME_SID]);
  const p = startWait(w, ['--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '5']);
  assert.ok(waitFor(() => existsSync(aliveFile(w)), { timeoutMs: 10000, intervalMs: 50 }), 'a heartbeat appears while it waits');
  assert.equal(JSON.parse(readFileSync(aliveFile(w), 'utf8')).cliSessionId, HOME_SID);
  putGoLive(w);
  const res = await exitOf(p);
  assert.equal(res.reason, 'new');
  assert.deepEqual(res.items.map((i) => i.key), ['golive:gl1-ok']);
  assert.match(res.fp, /^[0-9a-f]{16}$/);
  assert.equal(existsSync(aliveFile(w)), false);

  // an item that is already acked does not wake it: it times out instead
  run(w, ['ack', '--all']);
  const quiet = run(w, ['wait', '--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '0.02']);
  assert.equal(JSON.parse(quiet.stdout.trim().split('\n').pop()).reason, 'timeout');
  assert.equal(existsSync(aliveFile(w)), false);
});

test('wait: exits with reason moved when home.json names another session, and when it is cleared', async () => {
  const w = world();
  run(w, ['set', '--session', HOME_SID]);
  const p = startWait(w, ['--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '5']);
  assert.ok(waitFor(() => existsSync(aliveFile(w)), { timeoutMs: 10000, intervalMs: 50 }));
  run(w, ['set', '--session', SID2]);
  const moved = await exitOf(p);
  assert.deepEqual(moved, { reason: 'moved', home: SID2 });
  assert.equal(existsSync(aliveFile(w)), false);

  const q = startWait(w, ['--session', SID2, '--poll-sec', '0.1', '--max-min', '5']);
  assert.ok(waitFor(() => existsSync(aliveFile(w)), { timeoutMs: 10000, intervalMs: 50 }));
  run(w, ['clear']);
  const cleared = await exitOf(q);
  assert.deepEqual(cleared, { reason: 'moved', home: null });
  assert.equal(existsSync(aliveFile(w)), false);

  const notHome = run(w, ['wait', '--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '5']);   // no home at all: moved at once
  assert.deepEqual(JSON.parse(notHome.stdout.trim().split('\n').pop()), { reason: 'moved', home: null });
});

test('wait: the same item set does not exit new twice, and a different set waits out --gap-sec', async () => {
  const w = world();
  run(w, ['set', '--session', HOME_SID]);
  putGoLive(w, 'gl1');
  const first = JSON.parse(run(w, ['wait', '--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '1']).stdout.trim().split('\n').pop());
  assert.equal(first.reason, 'new');
  assert.equal(JSON.parse(readFileSync(join(w.acc, 'home-wait.json'), 'utf8')).fp, first.fp);
  const again = JSON.parse(run(w, ['wait', '--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '0.03']).stdout.trim().split('\n').pop());
  assert.equal(again.reason, 'timeout', 'the same set (not acked) does not wake the home again');
  putGoLive(w, 'gl2');
  const gapped = JSON.parse(run(w, ['wait', '--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '0.03']).stdout.trim().split('\n').pop());
  assert.equal(gapped.reason, 'timeout', 'a different set inside the default 60 s gap waits');
  const open = JSON.parse(run(w, ['wait', '--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '1', '--gap-sec', '0.1']).stdout.trim().split('\n').pop());
  assert.equal(open.reason, 'new', '--gap-sec 0.1 lets the different set through');
  assert.notEqual(open.fp, first.fp);
  run(w, ['ack', '--all']);
  run(w, ['wait', '--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '0.03']);
  const kept = JSON.parse(readFileSync(join(w.acc, 'home-wait.json'), 'utf8'));
  assert.equal(kept.fp, '', 'no fresh items: the fingerprint is cleared');
  assert.ok(Number.isFinite(kept.at), 'the time of the last new exit is kept, so the gap still applies');
  putGoLive(w, 'gl3');
  const flap = JSON.parse(run(w, ['wait', '--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '0.03']).stdout.trim().split('\n').pop());
  assert.equal(flap.reason, 'timeout', 'an item that comes back right after the set emptied waits out the gap');
});

test('wait: an exclusive lock: a live holder makes a second waiter exit already-running; a dead holder is replaced; the lock is released on exit', () => {
  const w = world();
  run(w, ['set', '--session', HOME_SID]);
  mkdirSync(w.acc, { recursive: true });
  const lock = join(w.acc, 'home-wait.lock');
  writeFileSync(lock, String(process.pid));                  // a live process (this test) holds a fresh lock
  const r = JSON.parse(run(w, ['wait', '--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '1']).stdout.trim().split('\n').pop());
  assert.deepEqual(r, { reason: 'already-running', pid: process.pid });
  assert.equal(readFileSync(lock, 'utf8'), String(process.pid), 'the holder\'s lock is left alone');
  writeFileSync(lock, '99999999');                           // no such process: stale
  const t = JSON.parse(run(w, ['wait', '--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '0.03']).stdout.trim().split('\n').pop());
  assert.equal(t.reason, 'timeout');
  assert.equal(existsSync(lock), false, 'released on exit');
  writeFileSync(lock, String(process.pid)); const old = new Date(Date.now() - 3600 * 1000); utimesSync(lock, old, old);   // live pid but not touched for an hour: stale
  assert.equal(JSON.parse(run(w, ['wait', '--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '0.03']).stdout.trim().split('\n').pop()).reason, 'timeout');
});

test('check: the relay claim covers the remainder after the takes, not only the set from before them', () => {
  const w = world();
  run(w, ['set', '--session', HOME_SID]);
  putGoLive(w);
  run(w, ['report', '--session', SID2, '--failed', 'beta']);
  const relays = () => readdirSync(w.acc).filter((n) => n.startsWith('home-relay-'));
  const before = runJson(w, ['show']);
  assert.equal(before.items.length, 2);
  const c = runJson(w, ['check', '--session', HOME_SID]);
  assert.equal(c.text.length, 1, 'the go-live text was taken');
  const rest = runJson(w, ['show']);
  assert.equal(rest.items.length, 1, 'one item (the report) remains');
  assert.ok(relays().includes(`home-relay-${c.fp}`), 'the pre-take set is claimed');
  assert.equal(relays().length, 2, 'and the remainder too');
});

test('report: a re-report refreshes the file time, so a still-true report is not pruned at 7 days', () => {
  const w = world();
  run(w, ['report', '--session', SID2, '--failed', 'beta']);
  const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  utimesSync(reportFile(w, SID2), old, old);
  run(w, ['report', '--session', SID2, '--failed', 'beta']);
  assert.ok(Date.now() - require_mtime(reportFile(w, SID2)) < 60 * 1000, 'mtime is now');
});
const require_mtime = (p) => statSync(p).mtimeMs;

test('wait: another live waiter of this home: exits already-running at once and leaves its heartbeat alone; wait takes the relay claim on new', () => {
  const w = world();
  run(w, ['set', '--session', HOME_SID]);
  mkdirSync(w.acc, { recursive: true });
  writeFileSync(aliveFile(w), JSON.stringify({ cliSessionId: HOME_SID, pid: process.pid, at: Date.now(), pollSec: 60 }));
  const r = run(w, ['wait', '--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '1']);
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').pop()), { reason: 'already-running', pid: process.pid });
  assert.equal(JSON.parse(readFileSync(aliveFile(w), 'utf8')).pid, process.pid, 'the other waiter\'s heartbeat is untouched');
  unlinkSync(aliveFile(w));
  putGoLive(w);
  const n = JSON.parse(run(w, ['wait', '--session', HOME_SID, '--poll-sec', '0.1', '--max-min', '1']).stdout.trim().split('\n').pop());
  assert.equal(n.reason, 'new');
  assert.ok(existsSync(join(w.acc, `home-relay-${n.fp}`)), 'the new exit took the relay claim of its item set');
});

test('check: the home takes the relay claim of the open item set; another session does not', () => {
  const w = world();
  run(w, ['set', '--session', HOME_SID]);
  putGoLive(w);
  const relays = () => readdirSync(w.acc).filter((n) => n.startsWith('home-relay-'));
  runJson(w, ['check', '--session', SID2]);
  assert.deepEqual(relays(), []);
  const c = runJson(w, ['check', '--session', HOME_SID]);
  assert.deepEqual(relays(), [`home-relay-${c.fp}`]);
});

test('report: repeated flags, quoted values with spaces and unquoted words all give whole names ("Google Drive")', () => {
  const w = world();
  const rep = (args) => runJson(w, ['report', '--session', HOME_SID, ...args]).report;
  assert.deepEqual(rep(['--needs-auth', 'Google Drive,Gmail']).needsAuth, ['Gmail', 'Google Drive'], 'one quoted value, comma list');
  assert.deepEqual(rep(['--needs-auth', 'Google Drive', '--needs-auth', 'Gmail']).needsAuth, ['Gmail', 'Google Drive'], 'repeated flag');
  assert.deepEqual(rep(['--needs-auth', 'Google', 'Drive,Gmail']).needsAuth, ['Gmail', 'Google Drive'], 'unquoted words join up to the next flag');
  const r = rep(['--failed', 'Notion', '--missing', 'Google Drive']);
  assert.deepEqual([r.failed, r.missing], [['Notion'], ['Google Drive']]);
});

test('check in home mode takes the link question (once a day) and the restart notice; another session takes neither', () => {
  const ask = { CLAUDE_PLUGIN_OPTION_ACCOUNTLINK: 'ask' };
  const w = cworld({ accounts: 2, config: { accountLink: 'ask', home: { routing: true } } });
  runJson(w, ['set', '--session', HOME_SID], ask);
  const other = runJson(w, ['check', '--session', SID3], ask);
  assert.equal(other.mode, 'other');
  assert.deepEqual(other.text, [], 'a session that is not the home takes nothing');
  assert.ok(other.items.some((i) => i.kind === 'link-ask'), 'but it still lists the item');

  const c = runJson(w, ['check', '--session', HOME_SID], ask);
  assert.equal(c.mode, 'home');
  assert.ok(c.items.some((i) => i.kind === 'link-ask'));
  assert.equal(c.text.length, 1, 'the link question text');
  const again = runJson(w, ['check', '--session', HOME_SID], ask);
  assert.deepEqual(again.text, [], 'the day claim: asked once');

  // restart notice: linked group, app running with its lockfile
  const w2 = cworld({ accounts: 2, config: { accountLink: 'ask', home: { routing: true } } });
  w2.setApp({ running: true });
  w2.putState((s) => { s.linked = true; s.pairs = { [`${A}|${B}`]: { answer: 'yes' } }; });
  runJson(w2, ['set', '--session', HOME_SID], ask);
  const r = runJson(w2, ['check', '--session', HOME_SID], ask);
  assert.ok(r.text.some((t) => /Restart Claude/.test(t)), 'the restart text: ' + JSON.stringify(r.text));
  assert.deepEqual(runJson(w2, ['check', '--session', HOME_SID], ask).text.filter((t) => /Restart Claude/.test(t)), [], 'told once per account');
});

test('unknown subcommand prints the usage and exits 2', () => {
  const w = world();
  const r = run(w, ['frobnicate']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: home set/);
});
