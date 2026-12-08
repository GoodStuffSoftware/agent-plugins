/**
 * connrestore.mjs (0.5.22 leg A): the connector restore wake (restoreWake, `artifact-hook.mjs restore`), its once-per-switch rule, the saved
 * answers (`accounts connector-approve`) and their place in `--restore-plan --json`. Fixture roots only; the live store and ~/.claude are never touched.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, rmSync, mkdirSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { restoreQuiet } from '../lib/accounts/restore-due.mjs';
import { restoreWake, approveRestore, removeRestoreAnswers, listRestoreAnswers, parseProvider } from '../lib/accounts/connrestore.mjs';
import { readSets, applyEvents, restorePlan, addWaiver } from '../lib/accounts/connsets.mjs';
import { makeRoot, uuid } from './fixtures/store.mjs';
import { cworld, cleanupWorlds, A as CA, B as CB } from './fixtures/cliworld.mjs';

const A = uuid('a', 1); const B = uuid('b', 1);
const OB = uuid('2', 2);
const HOOK = fileURLToPath(new URL('../lib/artifact-hook.mjs', import.meta.url));
const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
test.after(() => cleanupWorlds());

const MIN = 60_000;
const C1 = { name: 'Gmail', url: 'https://gmail.example.test/mcp' };
const C2 = { name: 'Drive', url: 'https://drive.example.test/mcp' };
const entry = (conns, over = {}) => ({ org: null, capturedAt: '2026-01-15T00:00:00.000Z', eventAt: '2026-01-15T00:00:00.000Z', sessionId: 'local_x', serverCount: conns.length, settled: true, withheld: false, connectors: conns, ...over });
const cfg = { artifactShare: { emails: { aaaaaaaa: 'ay@example.test', bbbbbbbb: 'bee@example.test' } } };
const pane = { browsers: { pane: { email: 'bee@example.test', at: '2026-12-01T00:00:00.000Z' } } };

/** A root where account A has Gmail and Drive and the signed-in account B has Drive only. */
function world(over = {}) {
  const r = makeRoot('crestore');
  roots.push(r.root);
  const put = (a, b) => writeFileSync(join(r.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [A]: a, [B]: b } }));
  put(entry([{ ...C1, uuid: uuid('e', 1) }, { ...C2, uuid: uuid('e', 2) }]), entry([{ ...C2, uuid: uuid('f', 2) }], { org: OB, ...over }));
  const w = { r, ctx: r.ctx, put, now: r.ctx.now() };
  w.wake = (o = {}) => restoreWake({ ctx: r.ctx, cfg, active: B, shareState: pane, sessionCheck: async () => true, now: w.now, ...o });
  w.sets = () => readSets(r.ctx);
  return w;
}

test('due: a settled account missing a connector, with email, org and the pane, is told once; the text names the skill and the connector, not its URL', async () => {
  const w = world();
  const d = await w.wake();
  assert.equal(d.act, true, d.reason);
  assert.deepEqual(d.due.map((x) => x.name), ['Gmail']);
  assert.match(d.text, /restore-connectors skill/);
  assert.match(d.text, /missing 1 connector.*: Gmail/);
  assert.match(d.text, /No approval is saved/);
  assert.ok(!d.text.includes('example.test/mcp'), 'no URL in the instruction');
  assert.ok(!d.text.includes(uuid('e', 1)), 'no connector id in the instruction');
  const st = w.sets().accounts[B].restore.items;
  assert.equal(Object.values(st)[0].wakes, 1);
});

test('not due: level accounts, a waived gap, unsettled or withheld set, no email, no org, no pane, the feature off, an unknown account', async () => {
  let w = world();
  w.put(entry([{ ...C1, uuid: uuid('e', 1) }]), entry([{ ...C1, uuid: uuid('f', 1) }], { org: OB }));
  assert.equal((await w.wake()).reason, 'level');
  w = world();
  addWaiver(w.ctx, C1.url, { account: B });
  assert.equal((await w.wake()).reason, 'level');
  assert.equal((await world({ settled: false }).wake()).reason, 'unconfirmed-set');
  assert.equal((await world({ withheld: true }).wake()).reason, 'unconfirmed-set');
  w = world();
  assert.equal((await w.wake({ cfg: {} })).reason, 'cannot-act');
  assert.equal((await world({ org: null }).wake()).reason, 'cannot-act');
  assert.equal((await world().wake({ shareState: { browsers: {} } })).reason, 'no-browser-pane');
  assert.equal((await world().wake({ shareState: { browsers: { pane: { email: 'other@example.test', at: 'x' } } } })).reason, 'no-browser-pane');
  assert.equal((await world().wake({ cfg: { ...cfg, connectorParity: { enabled: false } } })).reason, 'disabled');
  assert.equal((await world().wake({ active: uuid('c', 3) })).reason, 'no-active-set');
  assert.equal((await world().wake({ active: null })).reason, 'no-active-set');
});

test('a plan the session cannot act on never takes the claim', async () => {
  const w = world();
  assert.equal((await w.wake({ shareState: { browsers: {} } })).reason, 'no-browser-pane');
  assert.deepEqual(readdirSync(w.r.acc).filter((n) => n.startsWith('restore-claim')), []);
  assert.equal((await w.wake()).act, true);
});

test('non-interactive session: skipped, no claim, no counter; the refusal is remembered per session for a while', async () => {
  const w = world();
  let calls = 0;
  const no = async () => { calls++; return false; };
  assert.equal((await w.wake({ sessionCheck: no, sessionKey: 's1' })).reason, 'not-interactive');
  assert.equal((await w.wake({ sessionCheck: no, sessionKey: 's1' })).reason, 'not-interactive');
  assert.equal(calls, 1, 'the second prompt used the memo');
  assert.deepEqual(readdirSync(w.r.acc).filter((n) => n.startsWith('restore-claim')), []);
  assert.equal(w.sets().accounts[B].restore, null);
  // an interactive session still gets it
  assert.equal((await w.wake({ sessionKey: 's2' })).act, true);
});

test('claim exclusivity: one session per account per 30 minutes; the claim is renewed when expired', async () => {
  const w = await world();
  const res = await Promise.all([1, 2, 3, 4].map((i) => w.wake({ sessionKey: `s${i}` })));
  assert.equal(res.filter((x) => x.act).length, 1, JSON.stringify(res.map((x) => x.reason)));
  assert.ok(res.every((x) => x.act || x.reason === 'claimed' || x.reason === 'parked'));
  assert.equal((await w.wake({ now: w.now + 29 * MIN })).act, false);
});

const switchTo = (w, acct, at) => writeFileSync(join(w.r.acc, 'switch-history.json'), JSON.stringify([{ at: new Date(at).toISOString(), acct: A }, { at: new Date(at + MIN).toISOString(), acct }]));

test('0.5.23: one wake per switch; none after 30 min, 1 h, 2 h or a day, even with the 30 minute claim expired', async () => {
  const w = world();
  switchTo(w, B, w.now - 10 * MIN);
  assert.equal((await w.wake()).act, true);
  for (const m of [1, 29, 31, 61, 121, 24 * 60]) {
    const d = await w.wake({ now: w.now + m * MIN + 1000 });
    assert.equal(d.act, false, `no wake after ${m} min`);
    assert.equal(d.reason, 'parked');
  }
  assert.equal(Object.values(w.sets().accounts[B].restore.items)[0].wakes, 1);
  assert.match((await world().wake()).text, /only reminder for this switch/);
});

test('0.5.23: a switch not yet recorded (history ends on the other account) gives no wake and no stamp; once recorded, one wake', async () => {
  const w = world();
  writeFileSync(join(w.r.acc, 'switch-history.json'), JSON.stringify([{ at: new Date(w.now - 60 * MIN).toISOString(), acct: B }, { at: new Date(w.now - 30 * MIN).toISOString(), acct: A }]));
  const d = await w.wake();
  assert.equal(d.act, false);
  assert.equal(d.reason, 'switch-unrecorded');
  assert.equal(Object.keys(w.sets().accounts[B].restore?.items ?? {}).length, 0, 'nothing stamped');
  switchTo(w, B, w.now - 5 * MIN);
  assert.equal((await w.wake()).act, true);
  assert.equal((await w.wake({ now: w.now + 40 * MIN })).act, false);
});

test('0.5.23: no switch recorded still wakes at most once', async () => {
  const w = world();
  assert.equal((await w.wake()).act, true);
  assert.equal((await w.wake({ now: w.now + 3 * 60 * MIN })).act, false);
  assert.equal((await w.wake({ now: w.now + 48 * 60 * MIN })).act, false);
});

test('0.5.23: a changed captured set does not wake again; a newer switch to the account does, once', async () => {
  const w = world();
  switchTo(w, B, w.now - 10 * MIN);
  assert.equal((await w.wake()).act, true);
  let t = w.now + 3 * 60 * MIN;
  // another connector arrives on B (Gmail still missing), the saved wake state is kept
  const s = JSON.parse(readFileSync(join(w.r.acc, 'connector-sets.json'), 'utf8'));
  s.accounts[B].connectors.push({ name: 'Extra', url: 'https://extra.example.test/mcp', uuid: uuid('f', 9) });
  writeFileSync(join(w.r.acc, 'connector-sets.json'), JSON.stringify({ ...s, accounts: { ...s.accounts, [B]: { ...s.accounts[B], restore: w.sets().accounts[B].restore } } }));
  assert.equal((await w.wake({ now: t })).act, false, 'set change: no wake');
  // a set where the woken connector is gone and a different one is missing: still the same switch, still no wake
  const s2 = JSON.parse(readFileSync(join(w.r.acc, 'connector-sets.json'), 'utf8'));
  s2.accounts[B].connectors = [{ ...C1, uuid: uuid('f', 1) }];
  writeFileSync(join(w.r.acc, 'connector-sets.json'), JSON.stringify(s2));
  assert.equal((await w.wake({ now: t })).act, false, 'a different missing connector in the same switch: no wake');
  // a newer switch to B
  switchTo(w, B, t - 5 * MIN);
  const r2 = await w.wake({ now: t });
  assert.equal(r2.act, true, r2.reason);
  assert.equal((await w.wake({ now: t + 5 * 60 * MIN })).act, false, 'and once only');
  // switch-history.json was only read
  assert.equal(JSON.parse(readFileSync(join(w.r.acc, 'switch-history.json'), 'utf8')).length, 2);
});

test('0.5.23: 0.5.22 state (wakes 3 for the current switch) counts as done; a stale one from an older switch does not', async () => {
  const w = world();
  switchTo(w, B, w.now - 10 * MIN);
  const at = w.now - 10 * MIN + MIN;
  const old = (switchAt, setSig) => {
    const s = w.sets();
    const key = 'gmail|0.5.22';   // the key of an item is not read by the decision; only its counters and switch time are
    s.accounts[B].restore = { approvedAt: null, standing: false, orgName: null, providers: {}, items: { [key]: { name: 'Gmail', wakes: 3, lastWakeAt: new Date(w.now - 90 * MIN).toISOString(), setSig, switchAt } } };
    writeFileSync(join(w.r.acc, 'connector-sets.json'), JSON.stringify(s));
  };
  old(at, 'oldsigoldsig');   // a different signature than now: the set changed since, still done
  const d = await w.wake({ now: w.now + 3 * 60 * MIN });
  assert.equal(d.act, false);
  assert.equal(d.reason, 'parked');
  old(at - 60 * MIN, 'oldsigoldsig');
  assert.equal((await w.wake({ now: w.now + 3 * 60 * MIN })).act, true, 'wakes counted at an older switch do not count');
});

test('saved answers shape the text: a standing approval skips the question and carries the org name and provider account; a per-switch approval older than the switch asks again', async () => {
  let w = world();
  approveRestore(w.ctx, { account: B, standing: true, orgName: 'Acme Org', providers: [parseProvider('google=Me@Example.test')] });
  let d = await w.wake();
  assert.equal(d.act, true, d.reason);
  assert.match(d.text, /standing approval is saved: do NOT ask/);
  assert.match(d.text, /org name "Acme Org"/);
  assert.match(d.text, /google account Me@Example\.test/);
  w = world();
  approveRestore(w.ctx, { account: B, now: w.now - 60 * MIN });
  writeFileSync(join(w.r.acc, 'switch-history.json'), JSON.stringify([{ at: new Date(w.now - 10 * MIN).toISOString(), acct: B }]));
  d = await w.wake();
  assert.match(d.text, /No approval is saved for this switch/);
  w = world();
  approveRestore(w.ctx, { account: B, now: w.now - 5 * MIN });
  writeFileSync(join(w.r.acc, 'switch-history.json'), JSON.stringify([{ at: new Date(w.now - 10 * MIN).toISOString(), acct: B }]));
  assert.match((await w.wake()).text, /approved this switch/);
  assert.ok(!/google account/.test((await world().wake()).text), 'no provider account is ever applied by default');
});

test('saved answers survive a new capture of the account set', () => {
  const w = world();
  approveRestore(w.ctx, { account: B, standing: true, orgName: 'single' });
  const sets = w.sets();
  sets.accounts[B] = { ...sets.accounts[B], connectors: [] };       // as applyEvents replaces an entry
  assert.equal(readSets(w.ctx).accounts[B].restore.orgName, 'single');
  // applyEvents keeps the block when it stores a changed set: exercised through the entry it builds
  const cur = readSets(w.ctx).accounts[B];
  assert.deepEqual(applyEvents(w.ctx, { v: 1, cursor: null, accounts: { [B]: cur } }, [], { folders: [], signedIn: B }), []);
});

test('approve: set, merge, list, remove; a hand-edited block is rebuilt field by field', () => {
  const w = world();
  const r = approveRestore(w.ctx, { account: B.slice(0, 8), standing: true, orgName: 'Acme', providers: [parseProvider('google=me@example.test')], now: w.now });
  assert.equal(r.account, B);
  assert.deepEqual(r.restore, { approvedAt: new Date(w.now).toISOString(), standing: true, orgName: 'Acme', providers: { google: 'me@example.test' } });
  approveRestore(w.ctx, { account: B, providers: [parseProvider('github=dev@example.test')] });      // merges, standing stays
  let list = listRestoreAnswers(w.ctx);
  assert.equal(list.length, 1);
  assert.equal(list[0].account, 'bbbbbbbb');
  assert.equal(list[0].standing, true);
  assert.deepEqual(list[0].providers, { google: 'me@example.test', github: 'dev@example.test' });
  approveRestore(w.ctx, { account: B, standing: false });
  assert.equal(listRestoreAnswers(w.ctx)[0].standing, false);
  assert.deepEqual(removeRestoreAnswers(w.ctx, { account: B, provider: 'github' }), { account: B, removed: true });
  assert.deepEqual(listRestoreAnswers(w.ctx)[0].providers, { google: 'me@example.test' });
  assert.equal(removeRestoreAnswers(w.ctx, { account: B, provider: 'github' }).removed, false);
  assert.equal(removeRestoreAnswers(w.ctx, { account: B }).removed, true);
  assert.deepEqual(listRestoreAnswers(w.ctx), []);
  assert.equal(removeRestoreAnswers(w.ctx, { account: B }).removed, false);
  const raw = JSON.parse(readFileSync(join(w.r.acc, 'connector-sets.json'), 'utf8'));
  raw.accounts[B].restore = { approvedAt: 'not a date', standing: 'yes', orgName: 42, providers: { 'Bad Name': 'x@y.zz', google: { a: 1 }, ok: 'a@b.cc' }, items: { k: 'x' }, extra: 'drop' };
  writeFileSync(join(w.r.acc, 'connector-sets.json'), JSON.stringify(raw));
  assert.deepEqual(w.sets().accounts[B].restore, { approvedAt: null, standing: false, orgName: null, providers: { ok: 'a@b.cc' }, items: {} });
});

test('approve: input validation (provider, org name, account)', () => {
  const w = world();
  for (const bad of ['google', 'google=', '=me@example.test', 'Google Mail=me@example.test', 'google=not-an-email', 'google=a@b', 'google=a b@c.dd', 'google=a@b.c;rm']) assert.throws(() => parseProvider(bad), /--provider/, bad);
  for (const bad of ['', '   ', 'x'.repeat(81), 'a\u0000b', 'a\nb']) assert.throws(() => approveRestore(w.ctx, { account: B, orgName: bad }), /--org-name/);
  assert.throws(() => approveRestore(w.ctx, { account: 'zzzz' }), /no such account/);
  assert.throws(() => approveRestore(w.ctx, { account: undefined, signedIn: null }), /no account to act on/);
  assert.throws(() => approveRestore(w.ctx, { account: uuid('c', 3) }), /no such account|no captured/);
  assert.throws(() => removeRestoreAnswers(w.ctx, { account: B, provider: 'Bad Name' }), /provider name/);
  assert.deepEqual(listRestoreAnswers(w.ctx), [], 'nothing was saved by the failed calls');
});

test('--restore-plan --json carries the saved answers (and null before any)', () => {
  const w = world();
  const plan = () => restorePlan(w.ctx, { target: B, active: B, email: 'bee@example.test', shareState: pane, sets: w.sets(), now: w.now });
  assert.equal(plan().saved, null);
  approveRestore(w.ctx, { account: B, standing: true, orgName: 'Acme', providers: [parseProvider('google=me@example.test')], now: w.now });
  const p = plan();
  assert.deepEqual(p.saved, { approvedAt: new Date(w.now).toISOString(), standing: true, orgName: 'Acme', providers: { google: 'me@example.test' } });
  assert.ok(!JSON.stringify(p.saved).includes('items'), 'no counters in the plan');
  assert.deepEqual(p.items.map((i) => i.name), ['Gmail']);
});

test('cli: connector-approve sets, lists and removes; bad input exits 2 and saves nothing; --restore-plan --json shows it', () => {
  const w = cworld({ config: { accountLink: 'off', artifactShare: { emails: { aaaaaaaa: 'ay@example.test', bbbbbbbb: 'bee@example.test' } } } });
  w.setApp({ running: true, signedIn: CB });
  mkdirSync(w.acc, { recursive: true });
  const at = new Date(Date.now() - 3600_000).toISOString();
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [CA]: entry([{ ...C1, uuid: uuid('e', 1) }, { ...C2, uuid: uuid('e', 2) }], { eventAt: at, capturedAt: at }), [CB]: entry([{ ...C2, uuid: uuid('f', 2) }], { eventAt: at, capturedAt: at, org: OB }) } }));
  let r = w.run(['accounts', 'connector-approve', '--standing', '--org-name', 'Acme Org', '--provider', 'google=me@example.test', '--json']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  let o = JSON.parse(r.stdout);
  assert.equal(o.ok, true);
  assert.equal(o.account, 'bbbbbbbb');
  assert.deepEqual(o.saved.providers, { google: 'me@example.test' });
  r = w.run(['accounts', 'connector-approve', '--list', '--json']);
  assert.equal(JSON.parse(r.stdout).approvals[0].orgName, 'Acme Org');
  r = w.run(['accounts', 'connectors', '--restore-plan', '--json']);
  assert.equal(JSON.parse(r.stdout).saved.standing, true, r.stdout);
  for (const bad of [['--provider', 'google'], ['--provider', 'x=notanemail'], ['--org-name'], ['--org-name', ''], ['--account', 'zzzz'], ['--bogus'], ['stray'], ['--standing', '--no-standing']]) {
    r = w.run(['accounts', 'connector-approve', ...bad, '--json']);
    assert.equal(r.status, 2, `${bad.join(' ')}: ${r.stdout}${r.stderr}`);
  }
  assert.equal(JSON.parse(w.run(['accounts', 'connector-approve', '--list', '--json']).stdout).approvals[0].providers.google, 'me@example.test', 'bad calls changed nothing');
  r = w.run(['accounts', 'connector-approve', '--remove', '--json']);
  assert.equal(JSON.parse(r.stdout).removed, true);
  assert.deepEqual(JSON.parse(w.run(['accounts', 'connector-approve', '--list', '--json']).stdout).approvals, []);
  assert.equal(JSON.parse(w.run(['accounts', 'connectors', '--restore-plan', '--json']).stdout).saved, null);
});

test('hook: restore exits 0 with no output when nothing is due, on garbage state, with no input and with a slash prompt', () => {
  const w = cworld({ config: { accountLink: 'off' } });
  const run = (stdin) => spawnSync(process.execPath, [HOOK, 'restore'], {
    input: stdin, encoding: 'utf8', timeout: 20000, windowsHide: true,
    env: { ...process.env, USERPROFILE: w.home, HOME: w.home, APPDATA: join(w.home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(w.home, '.config'), SESSION_SYNC_TEST_APP_STATE: w.appFile },
  });
  const input = JSON.stringify({ session_id: 'abc12345', prompt: 'hello' });
  let r = run(input);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  mkdirSync(w.acc, { recursive: true });
  writeFileSync(join(w.acc, 'connector-sets.json'), '{broken');
  r = run(input);
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, '');
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, accounts: { [CA]: { connectors: 'nope' }, [CB]: null } }));
  r = run(input);
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, '');
  for (const bad of ['', 'not json', JSON.stringify({ prompt: 'x' }), JSON.stringify({ session_id: 's', prompt: '/clear' })]) {
    r = run(bad);
    assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, '');
  }
  assert.ok(!existsSync(join(w.acc, 'restore-claim-x')));
});

test('hook: the connector restore command is wired as a UserPromptSubmit hook beside the artifact wake', () => {
  const hooks = JSON.parse(readFileSync(fileURLToPath(new URL('../hooks/hooks.json', import.meta.url)), 'utf8'));
  const cmds = hooks.hooks.UserPromptSubmit.flatMap((e) => e.hooks);
  assert.ok(cmds.some((c) => c.args?.[0].endsWith('artifact-hook.mjs') && c.args[1] === 'restore'));
  assert.ok(statSync(HOOK).isFile());
});

test('org falls back to the app skills-plugin folder when the captured set has none; two orgs holding the account give none', async () => {
  const w = world({ org: null });
  const sp = join(w.ctx.userData, 'local-agent-mode-sessions', 'skills-plugin');
  assert.equal((await w.wake()).act, false, 'no org anywhere: not actionable');
  mkdirSync(join(sp, OB, B), { recursive: true });
  const d = await w.wake();
  assert.equal(d.act, true, d.reason);
  const plan = () => restorePlan(w.ctx, { target: B, active: B, email: 'bee@example.test', shareState: pane, sets: w.sets(), now: w.now });
  assert.equal(plan().org, OB.slice(0, 8));
  assert.equal(plan().possible, true);
  mkdirSync(join(sp, uuid('9', 9), B), { recursive: true });
  assert.equal(plan().org, null, 'two orgs hold the account: never guess');
});

/* ------------------------------------------------------------------ 0.5.22 fix round: hook cost (marker) and the sets lock */

test('marker: level and parked decisions leave accounts/restore-due.json; any change to a watched file or the clock past until ends the quiet', async () => {
  const w = world();
  const acc = w.r.acc;
  const marker = () => JSON.parse(readFileSync(join(acc, 'restore-due.json'), 'utf8'));
  // a due decision writes no marker
  assert.equal((await w.wake()).act, true);
  assert.ok(!existsSync(join(acc, 'restore-due.json')), 'an act leaves no marker');
  // woken for this switch: parked, the marker has no end
  assert.equal((await w.wake({ now: w.now + 5 * MIN })).reason, 'parked');
  const m = marker();
  assert.equal(m.v, 1);
  assert.equal(m.until, null);
  assert.equal(restoreQuiet(acc, w.now + 5 * MIN), true);
  assert.equal(restoreQuiet(acc, w.now + 99 * 60 * MIN), true);
  // a rewrite of the sets file changes the signature
  writeFileSync(join(acc, 'connector-sets.json'), `${readFileSync(join(acc, 'connector-sets.json'), 'utf8')} `);
  assert.equal(restoreQuiet(acc, w.now + 5 * MIN), false);
  // level: until null
  const l = world();
  l.put(entry([{ ...C1, uuid: uuid('e', 1) }]), entry([{ ...C1, uuid: uuid('f', 1) }], { org: OB }));
  assert.equal((await l.wake()).reason, 'level');
  assert.equal(JSON.parse(readFileSync(join(l.r.acc, 'restore-due.json'), 'utf8')).until, null);
  assert.equal(restoreQuiet(l.r.acc, l.now + 99 * 60 * MIN), true, 'level stays quiet until a file changes');
  // parked: until null
  const p = world();
  let t = p.now;
  assert.equal((await p.wake({ now: t })).act, true);
  t += 600 * MIN;
  assert.equal((await p.wake({ now: t })).reason, 'parked');
  assert.equal(JSON.parse(readFileSync(join(p.r.acc, 'restore-due.json'), 'utf8')).until, null);
  assert.equal(restoreQuiet(p.r.acc, t + 1), true);
  // a garbage marker and a missing folder are not quiet
  writeFileSync(join(p.r.acc, 'restore-due.json'), '{nope');
  assert.equal(restoreQuiet(p.r.acc, t), false);
  assert.equal(restoreQuiet(join(p.r.acc, 'missing-dir'), t), false);
});

test('hook level 0: with a valid marker the hook loads no restore module; without one, or after a watched file changed, it does; errors still exit 0 silently', () => {
  const w = cworld({ config: { accountLink: 'off' } });
  mkdirSync(w.acc, { recursive: true });
  const levelSet = () => entry([{ ...C1, uuid: uuid('e', 1) }]);
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [CA]: levelSet(), [CB]: levelSet() } }));
  // an ESM resolve hook (off-thread) that logs every module specifier the hook resolves
  const log = join(w.home, 'resolved.log');
  const hooksFile = join(w.home, 'trace-hooks.mjs');
  writeFileSync(hooksFile, `import { appendFileSync } from 'node:fs';\nexport async function resolve(spec, ctx, next) { try { appendFileSync(${JSON.stringify(log)}, spec + '\\n'); } catch {} return next(spec, ctx); }\n`);
  const preload = join(w.home, 'trace-register.mjs');
  writeFileSync(preload, `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(hooksFile).href)});\n`);
  const run = () => spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, HOOK, 'restore'], {
    input: JSON.stringify({ session_id: 'abc12345', prompt: 'hello' }), encoding: 'utf8', timeout: 30000, windowsHide: true,
    env: { ...process.env, USERPROFILE: w.home, HOME: w.home, APPDATA: join(w.home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(w.home, '.config'), SESSION_SYNC_TEST_APP_STATE: w.appFile },
  });
  const loaded = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
  let r = run();
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, '');
  assert.match(loaded(), /connrestore\.mjs/, 'no marker yet: the full decision loads the module');
  assert.ok(existsSync(join(w.acc, 'restore-due.json')), 'the level decision wrote the marker');
  rmSync(log, { force: true });
  r = run();
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, '');
  assert.doesNotMatch(loaded(), /connrestore|connsets|rclinks|state\.mjs/, 'quiet: nothing of the restore wake is imported');
  rmSync(log, { force: true });
  writeFileSync(join(w.acc, 'connector-sets.json'), `${readFileSync(join(w.acc, 'connector-sets.json'), 'utf8')}\n`);
  r = run();
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, '');
  assert.match(loaded(), /connrestore\.mjs/, 'a changed sets file ends the quiet');
  rmSync(log, { force: true });
  writeFileSync(join(w.acc, 'restore-due.json'), 'garbage');
  r = run();
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, '');
});

test('sets lock: two processes each doing many read-modify-writes of connector-sets.json lose none of them; a dead owner or an old lock is taken over', async () => {
  const w = world();
  const child = join(w.r.root, 'writer.mjs');
  writeFileSync(child, [
    `import { approveRestore } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../lib/accounts/connrestore.mjs', import.meta.url))).href)};`,
    `const ctx = { acc: ${JSON.stringify(w.r.acc)}, now: () => Date.now(), platform: process.platform };`,
    'const tag = process.argv[2];',
    `for (let i = 0; i < 12; i++) approveRestore(ctx, { signedIn: ${JSON.stringify(B)}, providers: [{ provider: tag + i, email: 'x' + i + '@example.test' }] });`,
  ].join('\n'));
  const go = (tag) => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [child, tag], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; c.stderr.on('data', (d) => { err += d; });
    c.on('error', reject); c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`writer ${tag} exited ${code}: ${err.slice(0, 300)}`))));
  });
  await Promise.all([go('pa'), go('pb')]);
  const providers = Object.keys(w.sets().accounts[B].restore.providers).sort();
  assert.equal(providers.length, 24, `every write kept: ${providers.join(',')}`);
  assert.ok(!existsSync(join(w.r.acc, 'connector-sets.lock')), 'the lock is released');
  // a lock left by a dead process, and one older than 30 s, are taken over
  writeFileSync(join(w.r.acc, 'connector-sets.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }));
  approveRestore(w.ctx, { signedIn: B, providers: [{ provider: 'dead', email: 'd@example.test' }] });
  writeFileSync(join(w.r.acc, 'connector-sets.lock'), JSON.stringify({ pid: process.pid, at: Date.now() - 60_000 }));
  approveRestore(w.ctx, { signedIn: B, providers: [{ provider: 'old', email: 'o@example.test' }] });
  assert.ok('dead' in w.sets().accounts[B].restore.providers && 'old' in w.sets().accounts[B].restore.providers);
  assert.ok(!existsSync(join(w.r.acc, 'connector-sets.lock')));
});
