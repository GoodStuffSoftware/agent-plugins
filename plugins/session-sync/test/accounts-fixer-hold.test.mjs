/**
 * 0.12.0: the fixer hold. `accounts ready` (the CLI command only) asks a separate auto-fixer to stop claiming work; the after-switch "done" mark lifts it.
 * Contract: <home>/.claude/findings-store/fixer-hold.json = {"until","reason":"account-switch","by":"session-sync"}, written atomically, never creating the folder.
 *
 * Fixtures only: a temp HOME per test (and cworld fixture homes for the CLI). Nothing here touches the real ~/.claude/findings-store.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFixerHold, clearFixerHold, clearHoldAfterDone, fixerHoldStatus, holdFile, holdDir, holdReadyLine, holdClearLine, localTimeLabel } from '../lib/accounts/fixerhold.mjs';
import { digestLines } from '../lib/accounts/afterswitch.mjs';
import { fixerHoldSettings, FIXER_HOLD_DEFAULTS } from '../lib/config.mjs';
import { afterSwitchDoneFile } from '../lib/accounts/restore-due.mjs';
import { pairKey } from '../lib/accounts/folders.mjs';
import { uuid } from './fixtures/store.mjs';
import { cworld, cleanupWorlds, A as CA, B as CB, OB as COB } from './fixtures/cliworld.mjs';

const MIN = 60_000;
const tmps = [];
afterEach(() => { for (const d of tmps.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
test.after(() => cleanupWorlds());

/** A temp HOME; with `installed` the fixer's findings-store folder exists. */
function home({ installed = true } = {}) {
  const h = mkdtempSync(join(tmpdir(), 'ss-fixerhold-'));
  tmps.push(h);
  mkdirSync(join(h, '.claude'), { recursive: true });
  if (installed) mkdirSync(join(h, '.claude', 'findings-store'), { recursive: true });
  return h;
}
const read = (h) => JSON.parse(readFileSync(holdFile({ home: h }), 'utf8'));
const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);

test('set: writes the contract content, until = now + minutes in UTC ISO', () => {
  const h = home();
  const r = setFixerHold({ home: h, minutes: 45, now: NOW });
  assert.equal(r.state, 'set');
  assert.equal(r.until, new Date(NOW + 45 * MIN).toISOString());
  assert.deepEqual(read(h), { until: r.until, reason: 'account-switch', by: 'session-sync' });
  assert.ok(holdFile({ home: h }).endsWith(join('.claude', 'findings-store', 'fixer-hold.json')));
  assert.equal(fixerHoldStatus({ home: h, now: NOW }).active, true);
});

test('set: the default is 60 minutes; ctx.home is honoured; a bad minutes value falls back to 60', () => {
  const h = home();
  assert.equal(setFixerHold({ ctx: { home: h }, now: NOW }).until, new Date(NOW + 60 * MIN).toISOString());
  assert.equal(setFixerHold({ home: h, minutes: 0, now: NOW }).until, new Date(NOW + 60 * MIN).toISOString());
  assert.equal(setFixerHold({ home: h, minutes: 'x', now: NOW }).until, new Date(NOW + 60 * MIN).toISOString());
});

test('refresh: every run moves until forward and leaves one file', () => {
  const h = home();
  const first = setFixerHold({ home: h, minutes: 10, now: NOW });
  const second = setFixerHold({ home: h, minutes: 10, now: NOW + 5 * MIN });
  assert.equal(second.state, 'set');
  assert.notEqual(second.until, first.until);
  assert.equal(read(h).until, new Date(NOW + 15 * MIN).toISOString());
  assert.deepEqual(readdirSync(holdDir({ home: h })), ['fixer-hold.json']);
});

test('disabled: skipped with why "disabled" and nothing written', () => {
  const h = home();
  const r = setFixerHold({ home: h, enabled: false, now: NOW });
  assert.deepEqual(r, { state: 'skipped', why: 'disabled' });
  assert.equal(existsSync(holdFile({ home: h })), false);
});

test('folder missing: skipped "not installed", and the folder is not created', () => {
  const h = home({ installed: false });
  const r = setFixerHold({ home: h, now: NOW });
  assert.deepEqual(r, { state: 'skipped', why: 'not installed' });
  assert.equal(existsSync(holdDir({ home: h })), false);
  assert.deepEqual(clearFixerHold({ home: h }), { state: 'none' });
  assert.equal(existsSync(holdDir({ home: h })), false);
});

test('atomic write: no tmp file is left behind, and a failed rename is an error state that cleans its tmp file', () => {
  const h = home();
  setFixerHold({ home: h, now: NOW });
  assert.deepEqual(readdirSync(holdDir({ home: h })), ['fixer-hold.json']);
  // a folder where the file should go makes the rename fail: the state is "error" with a one-line why, never a throw, and no tmp file stays
  const h2 = home();
  mkdirSync(holdFile({ home: h2 }), { recursive: true });
  const r = setFixerHold({ home: h2, now: NOW });
  assert.equal(r.state, 'error');
  assert.ok(r.why && !r.why.includes('\n'));
  assert.deepEqual(readdirSync(holdDir({ home: h2 })), ['fixer-hold.json']);
});

test('set leaves a hold that someone else holds in force, and replaces an expired foreign one', () => {
  const h = home();
  const live = { until: new Date(NOW + 30 * MIN).toISOString(), reason: 'other', by: 'other-tool' };
  writeFileSync(holdFile({ home: h }), JSON.stringify(live));
  assert.deepEqual(setFixerHold({ home: h, now: NOW }), { state: 'skipped', why: 'held by other-tool' });
  assert.deepEqual(read(h), live);
  assert.equal(setFixerHold({ home: h, now: NOW + 40 * MIN }).state, 'set');
  assert.equal(read(h).by, 'session-sync');
});

test('clear: a hold set by session-sync is deleted (active or expired)', () => {
  const h = home();
  setFixerHold({ home: h, now: NOW });
  assert.deepEqual(clearFixerHold({ home: h }), { state: 'cleared' });
  assert.equal(existsSync(holdFile({ home: h })), false);
  writeFileSync(holdFile({ home: h }), JSON.stringify({ until: '2000-01-01T00:00:00.000Z', reason: 'account-switch', by: 'session-sync' }));
  assert.equal(fixerHoldStatus({ home: h }).active, false, 'expired');
  assert.deepEqual(clearHoldAfterDone({ home: h }), { state: 'cleared' });
  assert.equal(existsSync(holdFile({ home: h })), false);
  assert.deepEqual(clearFixerHold({ home: h }), { state: 'none' });
});

test('clear: a hold with another "by" (or none) is left alone and says whose it is', () => {
  const h = home();
  const f = holdFile({ home: h });
  writeFileSync(f, JSON.stringify({ until: new Date(Date.now() + 30 * MIN).toISOString(), reason: 'x', by: 'findings-cli' }));
  assert.deepEqual(clearFixerHold({ home: h }), { state: 'left', by: 'findings-cli' });
  assert.equal(existsSync(f), true);
  writeFileSync(f, JSON.stringify({ until: '2000-01-01T00:00:00.000Z' }));
  assert.deepEqual(clearFixerHold({ home: h }), { state: 'left', by: null });
  assert.equal(existsSync(f), true);
  assert.equal(holdClearLine({ state: 'left', by: 'findings-cli' }), 'fixer hold: left (set by findings-cli)');
  assert.equal(holdClearLine({ state: 'cleared' }), 'fixer hold: cleared');
  assert.equal(holdClearLine({ state: 'none' }), 'fixer hold: none');
});

test('unreadable file: status says unreadable, clear is an error state with one line, nothing is deleted or thrown', () => {
  const h = home();
  const f = holdFile({ home: h });
  writeFileSync(f, '{ not json');
  assert.equal(fixerHoldStatus({ home: h }).state, 'unreadable');
  const r = clearFixerHold({ home: h });
  assert.equal(r.state, 'error');
  assert.ok(!r.why.includes('\n'));
  assert.equal(existsSync(f), true);
  assert.match(holdClearLine(r), /^fixer hold: not cleared \(/);
  writeFileSync(f, '[1,2]');
  assert.equal(fixerHoldStatus({ home: h }).state, 'unreadable');
  // a set over an unreadable file replaces it (it is not anyone's live hold)
  assert.equal(setFixerHold({ home: h, now: NOW }).state, 'set');
});

test('expired hold: status inactive; a set refreshes it', () => {
  const h = home();
  writeFileSync(holdFile({ home: h }), JSON.stringify({ until: '2000-01-01T00:00:00.000Z', reason: 'account-switch', by: 'session-sync' }));
  const st = fixerHoldStatus({ home: h });
  assert.equal(st.state, 'present');
  assert.equal(st.active, false);
  assert.equal(setFixerHold({ home: h }).state, 'set');
  assert.equal(fixerHoldStatus({ home: h }).active, true);
});

test('ready text line: HH:MM and the short zone name; skipped lines say why', () => {
  const label = localTimeLabel(NOW);
  assert.match(label, /^\d{2}:\d{2} \S+/);
  const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(new Date(NOW)).find((p) => p.type === 'timeZoneName').value;
  assert.ok(label.endsWith(zone), `${label} vs ${zone}`);
  assert.equal(holdReadyLine({ state: 'set', untilMs: NOW }), `Fixer hold: set until ${label}`);
  assert.equal(holdReadyLine({ state: 'skipped', why: 'disabled' }), 'Fixer hold: skipped (disabled)');
  assert.equal(holdReadyLine({ state: 'skipped', why: 'not installed' }), 'Fixer hold: skipped (not installed)');
  assert.equal(holdReadyLine({ state: 'error', why: 'EPERM' }), 'Fixer hold: skipped (EPERM)');
});

test('config: defaults and validation', () => {
  assert.deepEqual({ ...FIXER_HOLD_DEFAULTS }, { enabled: true, minutes: 60 });
  assert.deepEqual(fixerHoldSettings({}), { enabled: true, minutes: 60 });
  assert.deepEqual(fixerHoldSettings({ fixerHold: { enabled: false, minutes: 90 } }), { enabled: false, minutes: 90 });
  for (const bad of [0, 1441, 1.5, '30', null, '']) assert.equal(fixerHoldSettings({ fixerHold: { minutes: bad } }).minutes, 60, String(bad));
});

test('digest: the fixer hold line is the last of at most 6 lines, and absent without a done mark', () => {
  const rep = {
    v: 1, sw: 1, to: 'bbbbbbbb', from: 'aaaaaaaa', stage: 'final',
    steps: {
      restore: { known: true, parity: false, missing: [{}], browser: 'x' }, localEntries: { notOk: ['a'], held: [] }, connectorCheck: { flagged: [] },
      plugins: { behind: [1], gaps: [{ plugin: 'p' }], mirror: true }, rcNames: { checked: true, randomNamed: 1, queued: 0 }, artifacts: { pending: 2 },
    },
  };
  assert.equal(digestLines(rep, {}).length, 6);
  const d = digestLines(rep, { hold: { state: 'cleared' } });
  assert.equal(d.length, 6);
  assert.equal(d[5], 'fixer hold: cleared');
  assert.equal(digestLines(rep, { hold: null }).some((l) => /fixer hold/.test(l)), false);
});

/* ------------------------------------------------------------------ the CLI, in fixture homes */

function readyWorld({ installed = true, config = {} } = {}) {
  const w = cworld({ config, accounts: 2, records: 1 });
  w.putState((s) => { s.linked = true; s.pairs[pairKey(CA, CB)] = { answer: 'yes' }; });
  w.setApp({ running: true, signedIn: CA });
  w.store_dir = join(w.home, '.claude', 'findings-store');
  if (installed) mkdirSync(w.store_dir, { recursive: true });
  w.holdPath = join(w.store_dir, 'fixer-hold.json');
  w.ready = (...a) => w.run(['accounts', 'ready', '--no-fix', '--to', CB.slice(0, 8), ...a]);
  return w;
}

test('cli ready: sets the hold, prints one Fixer hold line, and --json carries fixerHold {state, until}', () => {
  const w = readyWorld();
  const before = Date.now();
  const t = w.ready();
  assert.ok([0, 1].includes(t.status), `${t.status} ${t.stderr}`);
  assert.match(t.stdout, /^Fixer hold: set until \d{2}:\d{2} \S+$/m);
  assert.equal(t.stdout.match(/^Fixer hold:/gm).length, 1);
  const f = JSON.parse(readFileSync(w.holdPath, 'utf8'));
  assert.equal(f.by, 'session-sync');
  assert.equal(f.reason, 'account-switch');
  const until = Date.parse(f.until);
  assert.ok(until >= before + 59 * MIN && until <= Date.now() + 61 * MIN, f.until);
  const j = JSON.parse(w.ready('--json').stdout);
  assert.equal(j.fixerHold.state, 'set');
  assert.ok(Date.parse(j.fixerHold.until) >= until, 'a second run refreshes until');
  assert.equal(j.fixerHold.why, undefined);
});

test('cli ready: fixerHold.minutes is honoured; disabled and not installed say why in text and JSON', () => {
  const w = readyWorld({ config: { fixerHold: { minutes: 5 } } });
  const j = JSON.parse(w.ready('--json').stdout);
  assert.ok(Date.parse(j.fixerHold.until) <= Date.now() + 5 * MIN + 1000);
  const off = readyWorld({ config: { fixerHold: { enabled: false } } });
  assert.match(off.ready().stdout, /^Fixer hold: skipped \(disabled\)$/m);
  assert.deepEqual(JSON.parse(off.ready('--json').stdout).fixerHold, { state: 'skipped', why: 'disabled' });
  assert.equal(existsSync(off.holdPath), false);
  const none = readyWorld({ installed: false });
  assert.match(none.ready().stdout, /^Fixer hold: skipped \(not installed\)$/m);
  assert.deepEqual(JSON.parse(none.ready('--json').stdout).fixerHold, { state: 'skipped', why: 'not installed' });
  assert.equal(existsSync(none.store_dir), false, 'the folder is never created');
});

test('cli ready --no-hold: no hold is set and the output says so; a usage error sets no hold', () => {
  const w = readyWorld();
  const r = w.ready('--no-hold');
  assert.match(r.stdout, /^Fixer hold: skipped \(--no-hold\)$/m);
  assert.deepEqual(JSON.parse(w.ready('--no-hold', '--json').stdout).fixerHold, { state: 'skipped', why: '--no-hold' });
  assert.equal(existsSync(w.holdPath), false);
  assert.equal(w.run(['accounts', 'ready', '--to', 'zzzz']).status, 2);
  assert.equal(existsSync(w.holdPath), false);
});

/** A fixture home on which `after-switch --apply` marks the switch done (the shape of accounts-after-switch-apply's cw: parity level, switch 20 min ago). */
function doneWorld() {
  const w = cworld({ config: { accountLink: 'off' }, accounts: 2, records: 1 });
  w.setApp({ running: true, signedIn: CB });
  mkdirSync(w.acc, { recursive: true });
  w.sw = Date.now() - 20 * MIN;
  const iso = (ms) => new Date(ms).toISOString();
  writeFileSync(join(w.acc, 'switch-history.json'), JSON.stringify([{ at: iso(w.sw - 600 * MIN), acct: CA }, { at: iso(w.sw), acct: CB }]));
  const e = (conns, org) => ({ org: org ?? null, capturedAt: '2026-01-15T00:00:00.000Z', eventAt: '2026-01-15T00:00:00.000Z', sessionId: 'local_x', serverCount: conns.length, settled: true, withheld: false, connectors: conns });
  const c = [{ name: 'Gmail', url: 'https://gmail.example.test/mcp', uuid: uuid('e', 1) }];
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [CA]: e(c), [CB]: e([{ ...c[0], uuid: uuid('f', 1) }], COB) } }));
  const run = w.run.bind(w);
  w.run = (args, env = {}, o) => run(args, { CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', ...env }, o);
  w.store_dir = join(w.home, '.claude', 'findings-store');
  mkdirSync(w.store_dir, { recursive: true });
  w.holdPath = join(w.store_dir, 'fixer-hold.json');
  w.hold = (by) => writeFileSync(w.holdPath, JSON.stringify({ until: new Date(Date.now() + 30 * MIN).toISOString(), reason: 'account-switch', by }));
  w.apply = (...a) => w.run(['accounts', 'after-switch', '--apply', '--json', '--session', uuid('9', 9), ...a]);
  w.done = () => existsSync(afterSwitchDoneFile(w.acc, w.sw));
  return w;
}

test('after-switch --apply that marks done clears the hold, adds one digest line and the JSON field', () => {
  const w = doneWorld();
  w.hold('session-sync');
  const r = w.apply();
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.markedDone, true);
  assert.ok(w.done());
  assert.deepEqual(j.fixerHold, { state: 'cleared' });
  assert.equal(existsSync(w.holdPath), false);
  assert.equal(j.digest.at(-1), 'fixer hold: cleared');
  assert.ok(j.digest.length <= 6);
  const text = w.run(['accounts', 'after-switch', '--apply', '--session', uuid('9', 9)]).stdout;
  assert.doesNotMatch(text, /fixer hold/, 'an already-done switch is not cleared again');
});

test('after-switch --apply: a hold someone else set is left, and the digest says whose; no hold file reads "none"', () => {
  const w = doneWorld();
  w.hold('findings-cli');
  const j = JSON.parse(w.apply().stdout);
  assert.equal(j.markedDone, true);
  assert.deepEqual(j.fixerHold, { state: 'left', by: 'findings-cli' });
  assert.equal(j.digest.at(-1), 'fixer hold: left (set by findings-cli)');
  assert.equal(existsSync(w.holdPath), true);
  const w2 = doneWorld();
  const j2 = JSON.parse(w2.apply().stdout);
  assert.deepEqual(j2.fixerHold, { state: 'none' });
  assert.equal(j2.digest.at(-1), 'fixer hold: none');
});

test('after-switch --apply that does not mark done keeps the hold', () => {
  const w = doneWorld();
  w.hold('session-sync');
  const r = w.run(['accounts', 'after-switch', '--apply', '--json']);   // no --session: not marked done
  const j = JSON.parse(r.stdout);
  assert.equal(j.markedDone, false);
  assert.equal(j.fixerHold, null);
  assert.equal(existsSync(w.holdPath), true);
  assert.equal(j.digest.some((l) => /fixer hold/.test(l)), false);
});

test('after-switch --done (alone and with --apply) clears the hold', () => {
  const w = doneWorld();
  w.hold('session-sync');
  const r = w.run(['accounts', 'after-switch', '--done', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.fixerHold, { state: 'cleared' });
  assert.equal(j.digest.at(-1), 'fixer hold: cleared');
  assert.equal(existsSync(w.holdPath), false);
  const t = doneWorld();
  t.hold('session-sync');
  const text = t.run(['accounts', 'after-switch', '--done']).stdout;
  assert.match(text, /^fixer hold: cleared$/m);
  const a = doneWorld();
  a.hold('session-sync');
  const ja = JSON.parse(a.apply('--done').stdout);
  assert.deepEqual(ja.fixerHold, { state: 'cleared' });
  assert.equal(existsSync(a.holdPath), false);
});

test('after-switch --done with no findings-store folder: no error, nothing created', () => {
  const w = doneWorld();
  rmSync(w.store_dir, { recursive: true, force: true });
  const r = w.run(['accounts', 'after-switch', '--done', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).fixerHold, { state: 'none' });
  assert.equal(existsSync(w.store_dir), false);
});
