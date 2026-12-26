/**
 * 0.6.0 home chat, leg A: home/items.mjs. For each kind: the peek lists what the take emits (same world), and the peek writes nothing
 * (tree hash of the whole root unchanged). Fixtures only: a synthetic root in a temp dir, never the live store or ~/.claude/session-sync.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { collectItems, fingerprint, askPairHash, askDayStamp, askDue, restartPending } from '../lib/home/items.mjs';
import { writeReport } from '../lib/home/state.mjs';
import { claimAfterSwitchNudge, markAfterSwitchDone, newestSwitchMs } from '../lib/accounts/restore-due.mjs';
import { restoreWake } from '../lib/accounts/connrestore.mjs';
import { takeConnectorReport } from '../lib/accounts/connectors.mjs';
import { takeLocalEntryNotice } from '../lib/accounts/localentries.mjs';
import { takeGoLiveReport } from '../lib/accounts/golive.mjs';
import { wake as wakeArtifacts, enqueue, recordBrowser } from '../lib/artifacts.mjs';
import { makeRoot, addFolder, putRecord, uuid, treeHashes } from './fixtures/store.mjs';

const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } delete process.env.SESSION_SYNC_TEST_APP_STATE; });

const A = uuid('a', 1); const B = uuid('b', 1); const OA = uuid('1', 1); const OB = uuid('2', 2);
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const EMAILS = { [A.slice(0, 8)]: 'ay@example.test', [B.slice(0, 8)]: 'bee@example.test' };
const CFG = { accountLink: 'off', artifactShare: { enabled: true, emails: EMAILS }, connectorParity: { enabled: true, localEntries: [] } };

/** A root with accounts dir <root>/accounts (as in production) and two account folders in the store. */
function world() {
  const r = makeRoot('home-items');
  roots.push(r.root);
  const acc = join(r.root, 'accounts');
  mkdirSync(acc, { recursive: true });
  const ctx = { ...r.ctx, acc };
  const fA = addFolder(r.store, A, OA);
  const fB = addFolder(r.store, B, OB);
  putRecord(fA.path, 1); putRecord(fB.path, 2);
  const now = ctx.now();
  const items = (cfg = CFG, o = {}) => collectItems(ctx, { now, cfg, active: B, ...o });
  const kinds = (cfg, o) => items(cfg, o).map((i) => i.kind);
  /** collect, and prove it wrote nothing anywhere under the root. */
  const peek = (cfg, o) => {
    const before = JSON.stringify(treeHashes(r.root));
    const got = items(cfg, o);
    assert.equal(JSON.stringify(treeHashes(r.root)), before, 'peek wrote nothing');
    return got;
  };
  return { ...r, ctx, acc, fA, fB, now, items, kinds, peek, S: r.root };
}

/* ---- the worlds, one setup per kind ---- */

const putSwitch = (w, agoMs = 30 * MIN) => {
  const sw = w.now - agoMs;
  writeFileSync(join(w.acc, 'switch-history.json'), JSON.stringify([{ at: iso(sw - 600 * MIN), acct: A }, { at: iso(sw), acct: B }]));
  return sw;
};
const putArtifact = (w, id, over = {}) => {
  writeFileSync(join(w.acc, 'state.json'), JSON.stringify({ linked: true }));
  const dir = join(w.S, 'artifact-queue');
  enqueue(dir, { id, url: `https://claude.ai/artifact/${id}`, title: `Art ${id.slice(0, 4)}`, ownerAccount: A, createdAt: iso(w.now - 10 * MIN), sessionId: 's', status: 'pending', ...over });
  recordBrowser(dir, 'pane', 'ay@example.test', { now: w.now });
  return dir;
};
const entry = (conns, over = {}) => ({ org: null, capturedAt: '2026-01-15T00:00:00.000Z', eventAt: '2026-01-15T00:00:00.000Z', sessionId: 'local_x', serverCount: conns.length, settled: true, withheld: false, connectors: conns, ...over });
const putSets = (w) => {
  const C1 = { name: 'Gmail', url: 'https://gmail.example.test/mcp' }; const C2 = { name: 'Drive', url: 'https://drive.example.test/mcp' };
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [A]: entry([{ ...C1, uuid: uuid('e', 1) }, { ...C2, uuid: uuid('e', 2) }]), [B]: entry([{ ...C2, uuid: uuid('f', 2) }], { org: OB }) } }));
};
/** Flags for one task. By default the account switched to has a settled set captured after the switch (so the flag is confirmed); `settled: false` leaves it without. */
const putTaskFlags = (w, { settled = true } = {}) => {
  const sw = iso(w.now - 20 * MIN);
  writeFileSync(join(w.acc, 'connector-flags.json'), JSON.stringify({ v: 1, switchAt: sw, from: A, to: B, tasks: { 'task-one': { displayName: 'Task one', findings: [{ kind: 'missing', name: 'Grocery List', uuid: uuid('e', 7) }], at: sw } } }));
  if (settled && !existsSync(join(w.acc, 'connector-sets.json'))) {
    writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [B]: entry([{ name: 'Drive', url: 'https://drive.example.test/mcp', uuid: uuid('f', 2) }], { org: OB, eventAt: iso(w.now - 10 * MIN) }) } }));
  }
  return Date.parse(sw);
};
const putLocalEntry = (w) => writeFileSync(join(w.acc, 'local-entries.json'), JSON.stringify({ v: 1, entries: { 'grocery-list': { url: 'https://grocery.example.test/mcp', origin: 'added' } } }));
const putGoLive = (w, over = {}) => writeFileSync(join(w.acc, 'go-live-result.json'), JSON.stringify({ v: 1, id: 'gl-1', status: 'ok', phase: 'done', resumable: false, counts: { expected: 5, folders: 2, remoteDuplicates: 0 }, messages: [], attention: [], log: '/x/go-live.log', ...over }));
const LOCAL_CFG = { ...CFG, connectorParity: { enabled: true, localEntries: [{ name: 'grocery-list', url: 'https://grocery.example.test/mcp' }] } };

/* ---- fingerprint ---- */

test('fingerprint: 16 hex, order independent, changes with the key set', () => {
  const a = { key: 'a:1' }; const b = { key: 'b:2' };
  assert.match(fingerprint([a, b]), /^[0-9a-f]{16}$/);
  assert.equal(fingerprint([a, b]), fingerprint([b, a]));
  assert.notEqual(fingerprint([a, b]), fingerprint([a]));
  assert.equal(fingerprint([]), fingerprint([]));
});

test('an empty world has no items and the peek writes nothing', () => {
  const w = world();
  assert.deepEqual(w.peek(), []);
});

/* ---- peek == take, per kind ---- */

test('after-switch: peek lists the open switch, the take claims it for one caller; the claim is a rate limit (the item stays until the check is marked done)', () => {
  const w = world();
  const sw = putSwitch(w);
  assert.equal(newestSwitchMs(w.acc), sw);
  const got = w.peek();
  assert.deepEqual(got.map((i) => i.key), [`after-switch:${sw}`]);
  assert.equal(claimAfterSwitchNudge(w.acc, w.now), sw, 'the take emits for the same switch');
  assert.deepEqual(w.kinds(), ['after-switch'], 'told is not done');
  markAfterSwitchDone(w.acc, sw, w.now);
  assert.deepEqual(w.peek(), []);
  const old = world();
  putSwitch(old, 13 * 3600 * 1000);
  assert.deepEqual(old.peek(), [], 'a switch older than 12 hours is not open');
  assert.deepEqual(world().peek(), []);
});

test('after-switch: connectorParity.enabled false hides it', () => {
  const w = world();
  putSwitch(w);
  assert.deepEqual(w.kinds({ ...CFG, connectorParity: { enabled: false } }), []);
});

test('artifacts: peek lists what the wake works on (pending and invited), the wake claim does not hide it', async () => {
  const w = world();
  const dir = putArtifact(w, 'AbCdEf123456AbCdEf1234');
  enqueue(dir, { id: 'ZyXwVu987654ZyXwVu9876', url: 'https://claude.ai/artifact/ZyXwVu987654ZyXwVu9876', title: 'Second', ownerAccount: A, createdAt: iso(w.now - 10 * MIN), sessionId: 's', status: 'invited', updatedAt: iso(w.now - 10 * MIN) });
  const got = w.peek();
  assert.deepEqual(got.map((i) => i.key), ['artifact:AbCdEf123456AbCdEf1234:pending', 'artifact:ZyXwVu987654ZyXwVu9876:invited']);
  const r = await wakeArtifacts({ dir, cfg: CFG, stateDir: w.S, active: B, now: w.now });
  assert.equal(r.act, true, r.reason);
  assert.ok(r.due.some((e) => e.id === 'AbCdEf123456AbCdEf1234'), 'the take emits the entry the peek listed');
  assert.deepEqual(w.peek().map((i) => i.key), got.map((i) => i.key), 'the 30 minute claim and the wake count are not part of "open"');
});

test('artifacts: nothing when the accounts are not linked, the emails are not both set, the entry is too new, or the entry is done', () => {
  const w = world();
  const dir = putArtifact(w, 'AbCdEf123456AbCdEf1234');
  assert.equal(w.kinds().length, 1);
  assert.deepEqual(w.kinds({ ...CFG, artifactShare: { enabled: true, emails: { [A.slice(0, 8)]: 'ay@example.test' } } }), [], 'one email only');
  assert.deepEqual(w.kinds({ ...CFG, artifactShare: { enabled: false, emails: EMAILS } }), [], 'feature off');
  writeFileSync(join(w.acc, 'state.json'), JSON.stringify({ linked: false }));
  assert.deepEqual(w.kinds(), [], 'not linked');
  const w2 = world();
  putArtifact(w2, 'AbCdEf123456AbCdEf1234', { createdAt: iso(w2.now - 10_000) });
  assert.deepEqual(w2.kinds(), [], 'younger than 2 minutes');
  const w3 = world();
  putArtifact(w3, 'AbCdEf123456AbCdEf1234', { status: 'done' });
  assert.deepEqual(w3.kinds(), []);
  assert.ok(dir);
});

test('restore-connectors: peek lists what the wake would work on (names the active account lacks); a waiver or a level account lists nothing', async () => {
  const w = world();
  putSets(w);
  const got = w.peek();
  assert.deepEqual(got.map((i) => i.key), [`restore:${B.slice(0, 8)}:Gmail`]);
  assert.equal(got[0].kind, 'restore-connectors');
  writeFileSync(join(w.acc, 'switch-history.json'), JSON.stringify([{ at: iso(w.now - 600 * MIN), acct: A }, { at: iso(w.now - 30 * MIN), acct: B }]));
  const d = await restoreWake({ ctx: w.ctx, cfg: CFG, active: B, shareState: { browsers: { pane: { email: 'bee@example.test', at: iso(w.now) } } }, sessionCheck: async () => true, now: w.now });
  assert.equal(d.act, true, d.reason);
  assert.deepEqual(d.due.map((x) => x.name), ['Gmail'], 'the take emits what the peek listed');
  assert.ok(w.kinds().includes('restore-connectors'), 'the wake claim and wake count do not hide it');
  assert.deepEqual(w.kinds(CFG, { active: null }).filter((k) => k === 'restore-connectors'), [], 'no known account: nothing to compare');
  assert.deepEqual(w.kinds({ ...CFG, connectorParity: { enabled: false } }), [], 'parity off hides every connector kind');
});

test('task-connectors: peek lists what takeConnectorReport emits, and the once-told claim hides it', () => {
  const w = world();
  const sw = putTaskFlags(w);
  assert.deepEqual(w.peek().map((i) => i.key), [`taskconn:${sw}:task-one`]);
  const text = takeConnectorReport(w.ctx);
  assert.match(text, /task-one/);
  assert.deepEqual(w.peek(), [], 'told once');
  assert.equal(takeConnectorReport(w.ctx), null);
});

test('task-connectors 0.9.1: with no settled set the item is unconfirmed; it clears at the next check once the set lists the connector, or a waiver covers it', () => {
  const w = world();
  const sw = putTaskFlags(w, { settled: false });
  const got = w.peek();
  assert.deepEqual(got.map((i) => i.key), [`taskconn:${sw}:task-one:unconfirmed`]);
  assert.match(got[0].summary, /unconfirmed/);
  // the account's set settles after the switch and lists the connector (same name, another uuid): the item is gone, nothing was ever "told"
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: { [B]: entry([{ name: 'Grocery List', url: 'https://grocery.example.test/mcp', uuid: uuid('f', 9) }], { org: OB, eventAt: iso(w.now - 5 * MIN) }) } }));
  assert.deepEqual(w.peek(), []);
  // a waiver of the connector for that account does the same
  rmSync(join(w.acc, 'connector-sets.json'));
  assert.equal(w.peek().length, 1);
  writeFileSync(join(w.acc, 'connector-waivers.json'), JSON.stringify({ v: 1, waivers: [{ account: B, key: 'name:grocery list', name: 'Grocery List', since: iso(w.now), reason: 'covered by another connector' }] }));
  assert.deepEqual(w.peek(), []);
});

test('local-entry: peek lists the recorded entry the take tells about; told hides it; only with a configured local entry', () => {
  const w = world();
  putLocalEntry(w);
  assert.deepEqual(w.kinds(CFG), [], 'no localEntries configured: this machine does not manage any');
  const got = w.peek(LOCAL_CFG);
  assert.deepEqual(got.map((i) => [i.kind, i.key, i.needsUser]), [['local-entry', 'localentry:grocery-list', true]]);
  assert.match(takeLocalEntryNotice(w.ctx), /grocery-list/);
  assert.deepEqual(w.peek(LOCAL_CFG), []);
});

test('go-live: peek lists the final result a take reports; told hides it; a new run lists again; ok does not need the user', () => {
  const w = world();
  putGoLive(w);
  const got = w.peek();
  assert.deepEqual(got.map((i) => [i.kind, i.key, i.needsUser]), [['go-live', 'golive:gl-1-ok', false]]);
  assert.match(takeGoLiveReport(w.ctx), /go-live finished/);
  assert.deepEqual(w.peek(), []);
  putGoLive(w, { id: 'gl-2', status: 'attention', attention: ['one thing'] });
  assert.deepEqual(w.peek().map((i) => [i.key, i.needsUser]), [['golive:gl-2-attention', true]]);
  assert.ok(takeGoLiveReport(w.ctx));
});

test('link-ask: peek lists a due question for unanswered account pairs; the day claim hides it; an answer or accountLink off or auto hides it', () => {
  const w = world();
  const cfg = { ...CFG, accountLink: 'ask' };
  const got = w.peek(cfg);
  const pair = `${A}|${B}`;
  assert.deepEqual(got.map((i) => i.key), [`linkask:${askPairHash([pair])}`]);
  assert.equal(got[0].needsUser, true);
  writeFileSync(join(w.acc, `ask-claim-${askPairHash([pair])}-${askDayStamp(w.now)}`), '');
  assert.deepEqual(w.kinds(cfg), [], 'asked today');
  assert.deepEqual(world().kinds({ ...CFG, accountLink: 'auto' }), []);
  assert.deepEqual(world().kinds({ ...CFG, accountLink: 'off' }), []);
  assert.equal(askDue({ pairs: { [pair]: { askCount: 3 } } }, [pair], w.now), false, 'asked three times');
  assert.equal(askDue({ pairs: { [pair]: { askCount: 1, askedAt: iso(w.now - MIN) } } }, [pair], w.now), false, 'asked within 7 days');
  assert.equal(askDue({ pairs: { [pair]: { askCount: 1, askedAt: iso(w.now - 8 * 24 * 60 * MIN) } } }, [pair], w.now), true);
});

test('restart: peek lists an account that joined a linked group (app running); a restart-notice marker hides it', () => {
  const w = world();
  const appFile = join(w.root, 'app.json');
  writeFileSync(appFile, JSON.stringify({ running: true }));
  process.env.SESSION_SYNC_TEST_APP_STATE = appFile;
  writeFileSync(join(w.acc, 'state.json'), JSON.stringify({ v: 1, store: w.store, linked: true, group: [], pairs: { [`${A}|${B}`]: { answer: 'yes' } } }));
  const cfg = { ...CFG, accountLink: 'ask' };
  const got = w.peek(cfg);
  assert.deepEqual(got.map((i) => i.key), [`restart:${A.slice(0, 8)}`, `restart:${B.slice(0, 8)}`]);
  writeFileSync(join(w.acc, `restart-notice-${A.slice(0, 8)}`), '');
  assert.deepEqual(w.peek(cfg).map((i) => i.key), [`restart:${B.slice(0, 8)}`]);
  const state = JSON.parse(JSON.stringify({ group: [`${A}/${OA}`] }));
  assert.deepEqual(restartPending(w.ctx, state, [{ acct: A }, { acct: B }]), [B], 'a known account needs no notice');
  assert.equal(existsSync(join(w.acc, `restart-notice-${B.slice(0, 8)}`)), false, 'restartPending never claims');
  writeFileSync(appFile, JSON.stringify({ running: false }));
  assert.deepEqual(w.kinds(cfg).filter((k) => k === 'restart'), [], 'app not running: no restart to ask for');
});

test('session-report: peek lists a stored report by session and content; an empty report removes it; needsAuth needs the user', () => {
  const w = world();
  const sid = uuid('9', 5);
  writeReport(w.ctx, sid, { title: 'Chat', failed: ['Gmail'], missing: ['Drive'] }, w.now);
  const a = w.peek();
  assert.equal(a.length, 1);
  assert.match(a[0].key, new RegExp(`^sessrep:${sid}:[0-9a-f]{8}$`));
  assert.equal(a[0].needsUser, false);
  assert.match(a[0].summary, /Chat/);
  writeReport(w.ctx, sid, { failed: ['Gmail'], needsAuth: ['Slack'] }, w.now);
  const b = w.peek();
  assert.notEqual(b[0].key, a[0].key, 'a changed report is a new item');
  assert.equal(b[0].needsUser, true);
  writeReport(w.ctx, sid, {}, w.now);
  assert.deepEqual(w.peek(), []);
});

test('everything at once: all kinds listed, sorted by key, the peek writes nothing and a failing source never hides the others', () => {
  const w = world();
  putSwitch(w); putArtifact(w, 'AbCdEf123456AbCdEf1234'); putSets(w); putTaskFlags(w); putLocalEntry(w); putGoLive(w);
  writeReport(w.ctx, uuid('9', 5), { failed: ['Gmail'] }, w.now);
  const cfg = { ...LOCAL_CFG, accountLink: 'ask' };
  const got = w.peek(cfg);
  assert.deepEqual([...new Set(got.map((i) => i.kind))].sort(), ['after-switch', 'artifacts', 'go-live', 'link-ask', 'local-entry', 'restore-connectors', 'session-report', 'task-connectors']);
  const keys = got.map((i) => i.key);
  assert.deepEqual(keys, [...keys].sort());
  assert.equal(new Set(keys).size, keys.length, 'keys are unique');
  assert.equal(fingerprint(got), fingerprint([...got].reverse()));
  writeFileSync(join(w.acc, 'connector-flags.json'), 'not json');
  writeFileSync(join(w.S, 'artifact-queue', 'AbCdEf123456AbCdEf1234.json'), 'not json');
  assert.ok(w.items(cfg).some((i) => i.kind === 'go-live'), 'corrupt files in two sources do not stop the rest');
});
