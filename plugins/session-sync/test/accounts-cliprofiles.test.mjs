/**
 * 0.8.0 CLI profiles (cliprofiles.mjs, webRoute's profile route, `accounts cli-profile`, `connector-add-web --to/--all`, web-adds.json, the home items).
 * A fake `claude` (fixtures/fake-claude-web.mjs) answers `auth status` per CLAUDE_CONFIG_DIR (FAKE_WEB_PROFILES) and simulates `mcp add --web`; the real CLI and
 * every real profile folder stay untouched (the profile folders here are empty temp folders no test opens).
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, existsSync, rmSync, mkdtempSync, readdirSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { cliAccount, webRoute } from '../lib/accounts/webadd.mjs';
import { resolveAcct, addProfile, removeProfile, checkProfiles, readProfiles, readWebAdds, recordWebAdd, pendingLinks, claimProfileRun, withFileLock, LINK_FRESH_MS } from '../lib/accounts/cliprofiles.mjs';
import { collectItems, fingerprint } from '../lib/home/items.mjs';
import { formatReady } from '../lib/accounts/ready.mjs';
import { makeRoot, addFolder, putRecord, uuid } from './fixtures/store.mjs';
import { cworld, cleanupWorlds, CLI, waitFor, A as CA, B as CB, OA, OB } from './fixtures/cliworld.mjs';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude-web.mjs', import.meta.url));
const OTHER_ORG = '2ffc5480-0000-4000-8000-000000000001';
const EMAILS = { [CA.slice(0, 8)]: 'ay@example.test', [CB.slice(0, 8)]: 'bee@example.test' };
const tmps = [];
test.after(() => { cleanupWorlds(); for (const d of tmps) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
afterEach(() => { for (const k of ['FAKE_WEB_LOG', 'FAKE_WEB_ORG', 'FAKE_WEB_EMAIL', 'FAKE_WEB_MODE', 'FAKE_WEB_PROFILES', 'FAKE_WEB_DELAY_MS', 'CLAUDE_CONFIG_DIR', 'SESSION_SYNC_CLAUDE']) delete process.env[k]; });

const tmp = (label) => { const d = resolve(mkdtempSync(join(tmpdir(), `ss-${label}-`))); tmps.push(d); return d; };
const logFile = () => join(tmp('prof-log'), 'calls.jsonl');
const lines = (f) => (existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const prof = (map) => { process.env.FAKE_WEB_PROFILES = JSON.stringify(map); };

/** deps for the lib calls: the fake claude, two known accounts with their orgs, the configured emails. */
const deps = { cliAccount: (o) => cliAccount({ ...o, claude: FAKE }), claude: FAKE, known: [CA, CB], orgOf: (a) => ({ [CA]: OA, [CB]: OB })[a] ?? null, emails: EMAILS };

/* ------------------------------------------------------------------ resolveAcct and the registry */

test('resolveAcct: by org, by configured email, an ambiguous org is split by email, no match is an error that says why', () => {
  const orgOf = (a) => ({ [CA]: OA, [CB]: OB })[a] ?? null;
  assert.deepEqual(resolveAcct({ org8: OB.slice(0, 8), email: 'x@y.test', known: [CA, CB], orgOf, emails: {} }), { ok: true, acct: CB });
  assert.deepEqual(resolveAcct({ org8: 'ffffffff', email: 'ay@example.test', known: [CA, CB], orgOf, emails: EMAILS }), { ok: true, acct: CA }, 'the email finds it when no org matches');
  const same = () => OA;
  assert.match(resolveAcct({ org8: OA.slice(0, 8), email: null, known: [CA, CB], orgOf: same, emails: {} }).error, /more than one known account/);
  assert.deepEqual(resolveAcct({ org8: OA.slice(0, 8), email: 'bee@example.test', known: [CA, CB], orgOf: same, emails: EMAILS }), { ok: true, acct: CB }, 'an email splits two accounts of one org');
  const none = resolveAcct({ org8: 'ffffffff', email: 'who@example.test', known: [CA, CB], orgOf, emails: EMAILS });
  assert.equal(none.ok, false);
  assert.match(none.error, /matches no account session-sync knows/);
});

test('add: refuses a relative path, a missing folder, a folder not signed in, a non claude.ai login, a login with no org and one that matches no known account', async () => {
  const r = makeRoot('prof-add');
  const dir = tmp('prof-dir');
  prof({});   // an empty map: the folder is "signed out" (answers loggedIn false)
  assert.match((await addProfile(r.ctx, 'relative/dir', deps)).error, /absolute path/);
  assert.match((await addProfile(r.ctx, join(dir, 'nope'), deps)).error, /does not exist/);
  const signedOut = await addProfile(r.ctx, dir, deps);
  assert.equal(signedOut.ok, false);
  assert.match(signedOut.error, /no usable login .* not signed in/);
  prof({ [dir]: { email: 'bee@example.test', org: OB, authMethod: 'api_key' } });
  assert.match((await addProfile(r.ctx, dir, deps)).error, /not a claude\.ai sign-in \(api_key\)/);
  prof({ [dir]: { email: 'bee@example.test', org: undefined } });
  assert.match((await addProfile(r.ctx, dir, deps)).error, /reported no org/);
  prof({ [dir]: { email: 'stranger@example.test', org: 'ffffffff-0000-4000-8000-000000000009' } });
  assert.match((await addProfile(r.ctx, dir, deps)).error, /matches no account session-sync knows/);
  assert.deepEqual(readProfiles(r.ctx).profiles, [], 'a refused folder is not registered');
  assert.equal(existsSync(join(r.acc, 'cli-profiles.json')), false);
});

test('add, list, check and remove: the registry keeps dir, email, org prefix, account and time only; a failing check keeps the entry; remove leaves the folder alone', async () => {
  const r = makeRoot('prof-reg');
  const dir = tmp('prof-dir'); const dir2 = tmp('prof-dir2');
  prof({ [dir]: { email: 'bee@example.test', org: OB }, [dir2]: { email: 'ay@example.test', org: OA } });
  const a = await addProfile(r.ctx, dir, deps);
  assert.equal(a.ok, true, a.error);
  assert.deepEqual([a.profile.acct, a.profile.org8, a.profile.email], [CB, OB.slice(0, 8), 'bee@example.test']);
  assert.equal((await addProfile(r.ctx, dir, deps)).ok, true, 'adding again refreshes, it does not duplicate');
  assert.equal((await addProfile(r.ctx, dir2, deps)).ok, true);
  const reg = readProfiles(r.ctx).profiles;
  assert.deepEqual(reg.map((p) => p.acct).sort(), [CA, CB]);
  const raw = readFileSync(join(r.acc, 'cli-profiles.json'), 'utf8');
  assert.ok(!raw.includes('LEAK'), 'nothing of the auth status beyond email, org and method is kept');
  assert.deepEqual(Object.keys(JSON.parse(raw).profiles[0]).sort(), ['acct', 'checkedAt', 'dir', 'email', 'org8']);

  let rows = await checkProfiles(r.ctx, deps);
  assert.deepEqual(rows.map((x) => x.ok), [true, true]);
  prof({ [dir]: { email: 'bee@example.test', org: OB }, [dir2]: { email: 'ay@example.test', org: OA, authMethod: 'api_key' } });   // dir2 changed its login
  rows = await checkProfiles(r.ctx, deps);
  assert.deepEqual(rows.map((x) => x.ok).sort(), [false, true]);
  assert.match(rows.find((x) => !x.ok).error, /not a claude\.ai sign-in/);
  assert.equal(readProfiles(r.ctx).profiles.length, 2, 'a failing folder stays registered');

  assert.deepEqual(removeProfile(r.ctx, dir2), { ok: true, removed: true });
  assert.deepEqual(removeProfile(r.ctx, dir2), { ok: true, removed: false });
  assert.deepEqual(readProfiles(r.ctx).profiles.map((p) => p.dir), [dir]);
  assert.ok(existsSync(dir2), 'the folder itself is untouched');
});

/* ------------------------------------------------------------------ webRoute and the CLI */

test('webRoute: with the default CLI on another account it picks the registered profile of the target (live check, only that account\'s profiles); a profile that no longer matches is named in the reason', async () => {
  const dirB = tmp('prof-b'); const dirA = tmp('prof-a');
  const f = logFile(); process.env.FAKE_WEB_LOG = f;
  prof({ [dirB]: { email: 'bee@example.test', org: OB }, [dirA]: { email: 'ay@example.test', org: OA } });
  const profiles = [{ dir: dirB, org8: OB.slice(0, 8), acct: CB, email: 'bee@example.test' }, { dir: dirA, org8: OA.slice(0, 8), acct: CA, email: 'ay@example.test' }];
  const cliOther = { ok: true, email: 'me@gmail.test', orgId: OTHER_ORG, authMethod: 'claude.ai' };
  const w = await webRoute({ org: OB.slice(0, 8), email: 'bee@example.test', acct: CB.slice(0, 8) }, { cli: cliOther, profiles, claude: FAKE });
  assert.deepEqual([w.available, w.profile], [true, dirB]);
  assert.match(w.reason, /CLI profile .*signed in as the target account \(bee@example\.test\)/);
  assert.ok(lines(f).every((c) => c.args[0] === 'auth' && c.configDir === dirB), 'only the target\'s own profile was asked, with its CLAUDE_CONFIG_DIR');
  // the default CLI already is the target: no profile is looked at
  const same = await webRoute({ org: OB.slice(0, 8), email: 'bee@example.test', acct: CB.slice(0, 8) }, { cli: { ok: true, email: 'bee@example.test', orgId: OB, authMethod: 'claude.ai' }, profiles, claude: FAKE });
  assert.deepEqual([same.available, same.profile], [true, null]);
  // the profile's login changed since it was registered: not available, and the reason says so
  prof({ [dirB]: { email: 'someone@example.test', org: OTHER_ORG } });
  const gone = await webRoute({ org: OB.slice(0, 8), email: 'bee@example.test', acct: CB.slice(0, 8) }, { cli: cliOther, profiles, claude: FAKE });
  assert.equal(gone.available, false);
  assert.equal(gone.profile, null);
  assert.match(gone.reason, /would land on that other account; CLI profile .*not as the target account/);
  // a target nobody registered a profile for
  const none = await webRoute({ org: 'eeeeeeee', email: 'z@example.test', acct: 'eeeeeeee' }, { cli: cliOther, profiles, claude: FAKE });
  assert.deepEqual([none.available, none.profile], [false, null]);
});

/** The CLI world: A has Gmail, Drive and Docs; B (the signed-in account) has Drive. B is missing Gmail and Docs. The default CLI is another account. */
const entry = (conns, over = {}) => ({ org: null, capturedAt: '2026-01-15T00:00:00.000Z', eventAt: '2026-01-15T00:00:00.000Z', sessionId: 'local_x', serverCount: conns.length, settled: true, withheld: false, connectors: conns, ...over });
function cliWorld() {
  const w = cworld({ config: { accountLink: 'off', artifactShare: { emails: EMAILS } } });
  w.setApp({ running: true, signedIn: CB });
  mkdirSync(w.acc, { recursive: true });
  const at = new Date(Date.now() - 3600_000).toISOString();
  const c = (name, n, k) => ({ name, url: `https://${name.toLowerCase()}.example.test/mcp`, uuid: uuid(k, n) });
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: {
    [CA]: entry([c('Gmail', 1, 'e'), c('Drive', 2, 'e'), c('Docs', 3, 'e')], { eventAt: at, capturedAt: at }),
    [CB]: entry([c('Drive', 2, 'f')], { eventAt: at, capturedAt: at, org: OB }) } }));
  return w;
}
const B8 = CB.slice(0, 8);
const envFor = (f, dir, over = {}) => ({ SESSION_SYNC_CLAUDE: FAKE, FAKE_WEB_LOG: f, FAKE_WEB_ORG: OTHER_ORG, FAKE_WEB_EMAIL: 'me@gmail.test', FAKE_WEB_PROFILES: JSON.stringify({ [dir]: { email: 'bee@example.test', org: OB } }), ...over });
const json = (r) => {
  assert.ok(r.stdout.trim(), r.stderr);
  const ls = r.stdout.trim().split('\n');
  for (let i = ls.length - 1; i >= 0; i--) { if (!ls[i].startsWith('{')) continue; try { return JSON.parse(ls.slice(i).join('\n')); } catch { /* a longer tail */ } }
  return assert.fail(`no JSON in: ${r.stdout}`);
};

test('cli: cli-profile add refuses a folder that is not signed in, not claude.ai or unknown; add, list, check and remove work; only auth status ran, always with CLAUDE_CONFIG_DIR', () => {
  const w = cliWorld(); const f = logFile();
  const dir = tmp('prof-cli'); const ghost = tmp('prof-ghost'); const key = tmp('prof-key'); const stranger = tmp('prof-stranger');
  const map = { [dir]: { email: 'bee@example.test', org: OB }, [key]: { email: 'bee@example.test', org: OB, authMethod: 'api_key' }, [stranger]: { email: 'x@example.test', org: 'ffffffff-0000-4000-8000-000000000009' } };
  const env = { SESSION_SYNC_CLAUDE: FAKE, FAKE_WEB_LOG: f, FAKE_WEB_ORG: OTHER_ORG, FAKE_WEB_EMAIL: 'me@gmail.test', FAKE_WEB_PROFILES: JSON.stringify(map) };
  const run = (...a) => w.run(['accounts', 'cli-profile', ...a, '--json'], env);
  for (const [d, re] of [[ghost, /not signed in/], [key, /not a claude\.ai sign-in/], [stranger, /matches no account session-sync knows/]]) {
    const r = run('add', d);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(json(r).error, re);
  }
  assert.deepEqual(json(run('list')).profiles, [], 'nothing was registered');
  assert.equal(w.run(['accounts', 'cli-profile', 'add'], env).status, 2, 'no folder: usage');

  const add = run('add', dir);
  assert.equal(add.status, 0, add.stdout + add.stderr);
  assert.deepEqual([json(add).profile.dir, json(add).profile.account, json(add).profile.email], [dir, B8, 'bee@example.test']);
  assert.deepEqual(json(run('list')).profiles.map((p) => p.dir), [dir]);
  assert.equal(json(run('check')).ok, true);
  assert.match(w.run(['accounts', 'cli-profile', 'list'], env).stdout, new RegExp(`bee@example\\.test, org ${OB.slice(0, 8)}, account ${B8}`));
  assert.equal(json(run('remove', dir)).removed, true);
  assert.equal(json(run('remove', dir)).removed, false);
  assert.deepEqual(json(run('list')).profiles, []);
  assert.ok(existsSync(dir), 'remove leaves the folder alone');

  const c = lines(f);
  assert.ok(c.length > 0 && c.every((x) => x.args[0] === 'auth' && x.args[1] === 'status'), 'no command but auth status ran');
  assert.ok(c.every((x) => x.configDir !== null), 'every call carried a CLAUDE_CONFIG_DIR');
  assert.ok(!(JSON.stringify(c)).includes('login'));
});

test('cli: the restore plan picks the registered profile when the default CLI is another account (web.profile, the ready line); without one it is not available', () => {
  const w = cliWorld(); const f = logFile();
  const dir = tmp('prof-cli'); const env = envFor(f, dir);
  let j = json(w.run(['accounts', 'connectors', '--restore-plan', '--json'], env));
  assert.equal(j.web.available, false);
  assert.equal(j.web.profile, null);
  assert.equal(w.run(['accounts', 'cli-profile', 'add', dir], env).status, 0);
  j = json(w.run(['accounts', 'connectors', '--restore-plan', '--json'], env));
  assert.equal(j.web.available, true, JSON.stringify(j.web));
  assert.equal(j.web.profile, dir);
  assert.match(w.run(['accounts', 'connectors', '--restore-plan'], env).stdout, /link adds \(claude mcp add --web\): available through a CLI profile/);
});

test('ready line: a usable CLI profile route says the CLI route will run and names the next command', () => {
  const base = { verdict: 'NO-GO', reasons: [], newest: { version: '0.8.0' }, copies: [], waiter: { before: { alive: false }, after: { alive: false } }, behind: { target: false, source: false }, midTurn: [], restore: { possible: false, browser: null, reason: 'the pane is signed in as another account' }, target: CB };
  const withProfile = formatReady({ ...base, web: { available: true, profile: 'D:\\p', reason: 'CLI profile D:\\p: ok' } });
  assert.match([].concat(withProfile).join('\n'), /restore: the CLI route will run through a CLI profile \(next: accounts connector-add-web --all --to bbbbbbbb\)/);
  assert.match([].concat(formatReady({ ...base, web: { available: false, profile: null, reason: 'x' } })).join('\n'), /restore: not possible yet/);
});

/* ------------------------------------------------------------------ connector-add-web --to / --all, web-adds.json */

test('cli: connector-add-web --all --to runs the items one after the other over the profile (CLAUDE_CONFIG_DIR set on each mcp add; the default login never adds); the link is cleared when each add ends', () => {
  const w = cliWorld(); const f = logFile();
  const dir = tmp('prof-cli'); const env = envFor(f, dir);
  assert.equal(w.run(['accounts', 'cli-profile', 'add', dir], env).status, 0);
  // without the profile registered nothing may run: --all on the other account's CLI is refused
  const w2 = cliWorld(); const f2 = logFile();
  const refused = w2.run(['accounts', 'connector-add-web', '--all', '--to', B8, '--json'], envFor(f2, dir));
  assert.equal(refused.status, 2);
  assert.match(json(refused).error, /link adds are not available/);
  assert.ok(lines(f2).every((c) => c.args[0] === 'auth'), 'no mcp add without a profile');

  const r = w.run(['accounts', 'connector-add-web', '--all', '--to', B8, '--json'], envFor(f, dir));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const out = json(r);
  assert.equal(out.route, 'profile');
  assert.deepEqual(out.results.map((x) => [x.name, x.outcome]), [['Gmail', 'connected'], ['Docs', 'connected']]);
  const adds = lines(f).filter((c) => c.args[0] === 'mcp');
  assert.deepEqual(adds.map((c) => c.args.slice(0, 4)), [['mcp', 'add', '--web', 'Gmail'], ['mcp', 'add', '--web', 'Docs']]);
  assert.ok(adds.every((c) => c.configDir === dir), 'each add ran with CLAUDE_CONFIG_DIR of the profile');
  assert.ok(lines(f).filter((c) => c.configDir === null).every((c) => c.args[0] === 'auth'), 'the default login only answered auth status');
  const ph = lines(f + '.phases');
  assert.deepEqual(ph.map((p) => `${p.phase}:${p.name}`), ['start:Gmail', 'end:Gmail', 'start:Docs', 'end:Docs'], 'one claude child at a time: no overlap');
  const reg = JSON.parse(readFileSync(join(w.acc, 'web-adds.json'), 'utf8'));
  assert.deepEqual(Object.values(reg.adds).map((e) => [e.name, e.status, e.link]).sort(), [['Docs', 'connected', null], ['Gmail', 'connected', null]]);
  assert.ok(!readFileSync(join(w.acc, 'web-adds.json'), 'utf8').includes('claude.ai/customize'), 'no link is kept after the add ended');
  assert.equal(existsSync(join(w.acc, 'web-adds.json.tmp')), false);
});

/** `accounts ...` as an async child (the cworld run is synchronous) so a test can look while it works. */
function startRun(w, args, env) {
  const child = spawn(process.execPath, [CLI, 'accounts', ...args], {
    env: { ...process.env, USERPROFILE: w.home, HOME: w.home, APPDATA: join(w.home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(w.home, '.config'), CLAUDE_SESSION_SYNC_REMOTE: w.remote, SESSION_SYNC_TEST_APP_STATE: w.appFile, ...env },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
  return { child, done: new Promise((res) => child.on('close', (code) => res({ code, out, err }))) };
}

test('cli: while an add waits for the sign-in its link is in web-adds.json and a pending link item; a second add on the same folder is refused by the claim; when it ends the link is gone', async () => {
  const w = cliWorld(); const f = logFile();
  const dir = tmp('prof-cli'); const env = envFor(f, dir, { FAKE_WEB_DELAY_MS: '4000' });
  assert.equal(w.run(['accounts', 'cli-profile', 'add', dir], env).status, 0);
  const run = startRun(w, ['connector-add-web', '--all', '--to', B8, '--json'], env);
  const file = join(w.acc, 'web-adds.json');
  const waiting = () => { try { return Object.values(JSON.parse(readFileSync(file, 'utf8')).adds).find((e) => e.status === 'link' && e.link); } catch { return null; } };
  assert.ok(waitFor(() => !!waiting(), { timeoutMs: 20000, intervalMs: 100 }), 'the link appeared in web-adds.json while the add waited');
  const e = waiting();
  assert.equal(e.name, 'Gmail');
  assert.equal(e.link, 'https://claude.ai/customize/connectors?add=Gmail');
  assert.equal(e.acct.slice(0, 8), B8);

  const second = w.run(['accounts', 'connector-add-web', 'Docs', '--to', B8, '--json'], env);
  assert.equal(second.status, 2, second.stdout + second.stderr);
  assert.match(json(second).error, /another connector add is already running with .*two claude children never share one config folder/);
  assert.equal(lines(f).filter((c) => c.args[0] === 'mcp').length >= 1, true);
  assert.ok(!lines(f + '.phases').some((p) => p.name === 'Docs' && p.phase === 'start' && !lines(f + '.phases').some((q) => q.name === 'Gmail' && q.phase === 'end')), 'Docs never started before Gmail ended');

  const done = await run.done;
  assert.equal(done.code, 0, done.out + done.err);
  const after = JSON.parse(readFileSync(file, 'utf8')).adds;
  assert.deepEqual(Object.values(after).map((x) => [x.name, x.status, x.link]).sort(), [['Docs', 'connected', null], ['Gmail', 'connected', null]]);
  // the claim is released: a new add runs
  const again = w.run(['accounts', 'connector-add-web', '--all', '--to', B8, '--json'], envFor(f, dir));
  assert.equal(again.status, 0, again.stdout + again.stderr);
});

test('web-adds.json: a link is kept only while the status is link, expires after 15 minutes, and a finished add stays as history for a day; the per-folder claim is exclusive and released', () => {
  const r = makeRoot('prof-adds'); const t0 = r.ctx.now();
  recordWebAdd(r.ctx, { acct: CB, name: 'Gmail', status: 'link', link: 'https://claude.ai/customize/connectors?add=Gmail' });
  assert.deepEqual(pendingLinks(r.ctx).map((l) => [l.acct, l.name, l.link]), [[CB, 'Gmail', 'https://claude.ai/customize/connectors?add=Gmail']]);
  assert.equal(pendingLinks(r.ctx, t0 + LINK_FRESH_MS + 1).length, 0, 'a link nobody used in 15 minutes is not handed out');
  recordWebAdd(r.ctx, { acct: CB, name: 'Gmail', status: 'timed-out', link: 'https://claude.ai/should-not-stay' });
  assert.equal(pendingLinks(r.ctx).length, 0);
  const e = Object.values(readWebAdds(r.ctx).adds)[0];
  assert.deepEqual([e.status, e.link], ['timed-out', null]);
  assert.ok(!readFileSync(join(r.acc, 'web-adds.json'), 'utf8').includes('should-not-stay'));
  // history older than a day is dropped by the next write
  r.ctx.setNow(t0 + 25 * 3600 * 1000);
  recordWebAdd(r.ctx, { acct: CB, name: 'Docs', status: 'connected' });
  assert.deepEqual(Object.values(readWebAdds(r.ctx).adds).map((x) => x.name), ['Docs']);
  // the per-folder claim
  const dir = tmp('prof-claim');
  const c1 = claimProfileRun(r.ctx, dir);
  assert.equal(c1.ok, true);
  assert.match(claimProfileRun(r.ctx, dir).error, /already running/);
  c1.release();
  const c2 = claimProfileRun(r.ctx, dir);
  assert.equal(c2.ok, true, 'released: free again');
  c2.release();
});

/* ------------------------------------------------------------------ the home items */

const MIN = 60_000;
function homeWorld() {
  const r = makeRoot('prof-items');
  const acc = join(r.root, 'accounts'); mkdirSync(acc, { recursive: true });
  const ctx = { ...r.ctx, acc };
  addFolder(r.store, CA, OA); const fB = addFolder(r.store, CB, OB);
  putRecord(addFolder(r.store, CA, OA).path, 1); putRecord(fB.path, 2);
  const at = new Date(ctx.now() - 60 * MIN).toISOString();
  const c = (name, n, k) => ({ name, url: `https://${name.toLowerCase()}.example.test/mcp`, uuid: uuid(k, n) });
  writeFileSync(join(acc, 'connector-sets.json'), JSON.stringify({ v: 1, cursor: null, accounts: {
    [CA]: entry([c('Gmail', 1, 'e'), c('Drive', 2, 'e')], { eventAt: at, capturedAt: at }),
    [CB]: entry([c('Drive', 2, 'f'), c('Cal', 3, 'f')], { eventAt: at, capturedAt: at, org: OB }) } }));
  return { ...r, ctx, acc, now: ctx.now() };
}
const CFG = { accountLink: 'off', artifactShare: { enabled: true, emails: EMAILS }, connectorParity: { enabled: true, localEntries: [] } };

test('items: restore-connectors is also raised for a NON-active account with a registered profile (route web, same key shape); the waiter path spawns nothing; a link item needs the user and carries no link', async () => {
  const w = homeWorld(); const f = logFile();
  process.env.SESSION_SYNC_CLAUDE = FAKE; process.env.FAKE_WEB_LOG = f;
  const items = () => collectItems(w.ctx, { now: w.now, cfg: CFG, active: CB });
  assert.deepEqual(items().map((i) => i.key), [`restore:${CB.slice(0, 8)}:Gmail`], 'no profile: only the active account\'s item');
  const dirA = tmp('prof-a');
  prof({ [dirA]: { email: 'ay@example.test', org: OA } });
  assert.equal((await addProfile(w.ctx, dirA, { ...deps, known: [CA, CB] })).ok, true);
  const calls0 = lines(f).length;
  const got = items();
  const web = got.find((i) => i.route === 'web');
  assert.ok(web, JSON.stringify(got));
  assert.deepEqual([web.kind, web.key, web.account, web.needsUser], ['restore-connectors', `restore:${CA.slice(0, 8)}:Cal`, CA.slice(0, 8), false]);
  assert.match(web.summary, /connector-add-web --all --to aaaaaaaa/);
  assert.equal(got.find((i) => i.key === `restore:${CB.slice(0, 8)}:Gmail`).route, undefined, 'the active account\'s item is the pane route, unchanged');
  assert.equal(lines(f).length, calls0, 'collectItems started no claude child');
  // a profile of the ACTIVE account raises nothing extra
  assert.equal(collectItems(w.ctx, { now: w.now, cfg: CFG, active: CA }).filter((i) => i.route === 'web').length, 0);
  assert.equal(collectItems(w.ctx, { now: w.now, cfg: { ...CFG, connectorParity: { enabled: false } }, active: CB }).length, 0, 'parity off: nothing');

  // a waiting link: the item names the connector and account, the key and fingerprint do not hold the link
  recordWebAdd(w.ctx, { acct: CA, name: 'Cal', status: 'link', link: 'https://claude.ai/customize/connectors?add=Cal&secret=1' });
  const withLink = items();
  const li = withLink.find((i) => i.kind === 'connector-link');
  assert.ok(li);
  assert.equal(li.key, `connector-link:${CA.slice(0, 8)}:Cal`);
  assert.equal(li.needsUser, true);
  assert.ok(!JSON.stringify(li).includes('secret'), 'the link is not in the item');
  const fp1 = fingerprint(withLink);
  recordWebAdd(w.ctx, { acct: CA, name: 'Cal', status: 'link', link: 'https://claude.ai/customize/connectors?add=Cal&secret=2' });
  assert.equal(fingerprint(items()), fp1, 'a new link for the same add is not a new item');
  recordWebAdd(w.ctx, { acct: CA, name: 'Cal', status: 'connected' });
  assert.ok(!items().some((i) => i.kind === 'connector-link'), 'the item goes when the add ends');
  assert.equal(lines(f).length, calls0);
});

test('home check: a connector-link item carries its link (read from web-adds.json), the fingerprint does not change with it', () => {
  const w = cworld({ accounts: 1, config: { accountLink: 'off', home: { routing: true } } });
  const HOME_SID = uuid('d', 1);
  const env = { CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', CLAUDE_PLUGIN_OPTION_ACCOUNTLINK: 'off' };
  const run = (args) => { const r = w.run(['home', ...args, '--json'], env); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  run(['set', '--session', HOME_SID]);
  const put = (link, at = Date.now()) => { mkdirSync(w.acc, { recursive: true }); writeFileSync(join(w.acc, 'web-adds.json'), JSON.stringify({ v: 1, adds: { [`${CA.slice(0, 8)}:Gmail`]: { acct: CA, name: 'Gmail', status: 'link', link, at } } })); };
  put('https://claude.ai/customize/connectors?add=Gmail&n=1');
  const one = run(['check', '--session', HOME_SID]);
  const item = one.items.find((i) => i.kind === 'connector-link');
  assert.ok(item, JSON.stringify(one.items));
  assert.equal(item.key, `connector-link:${CA.slice(0, 8)}:Gmail`);
  assert.equal(item.needsUser, true);
  assert.equal(item.link, 'https://claude.ai/customize/connectors?add=Gmail&n=1');
  put('https://claude.ai/customize/connectors?add=Gmail&n=2');
  assert.equal(run(['check', '--session', HOME_SID]).fp, one.fp, 'the link is not part of the fingerprint');
  put('https://claude.ai/customize/connectors?add=Gmail&n=3', Date.now() - LINK_FRESH_MS - 5000);
  assert.ok(!run(['check', '--session', HOME_SID]).items.some((i) => i.kind === 'connector-link'), 'an old link is not handed out');
});

/* ------------------------------------------------------------------ review fixes (0.8.0): identity, claim TTL, CLI safety */

test('webRoute identity: a profile of the same org signed in as a different member, or logged out, is refused (an org-only match never routes); no email configured for the target changes nothing', async () => {
  const dirB = tmp('prof-id');
  const profiles = [{ dir: dirB, org8: OB.slice(0, 8), acct: CB, email: 'bee@example.test' }];
  const cliOther = { ok: true, email: 'me@gmail.test', orgId: OTHER_ORG, authMethod: 'claude.ai' };
  const target = { org: OB.slice(0, 8), email: null, acct: CB.slice(0, 8) };   // no configured email: the old org-only check passed here
  prof({ [dirB]: { email: 'colleague@example.test', org: OB } });
  const other = await webRoute(target, { cli: cliOther, profiles, claude: FAKE });
  assert.deepEqual([other.available, other.profile], [false, null]);
  assert.match(other.reason, /colleague@example\.test, not the registered bee@example\.test/);
  prof({});   // the folder is logged out
  const out = await webRoute(target, { cli: cliOther, profiles, claude: FAKE });
  assert.deepEqual([out.available, out.profile], [false, null]);
  assert.match(out.reason, /not signed in/);
  prof({ [dirB]: { email: 'BEE@example.test', org: OB } });   // case-insensitive email
  const same = await webRoute(target, { cli: cliOther, profiles, claude: FAKE });
  assert.deepEqual([same.available, same.profile], [true, dirB]);
  // a profile of another account in the same org is not asked at all; a registry entry with no email never routes
  const wrongAcct = await webRoute(target, { cli: cliOther, profiles: [{ dir: dirB, org8: OB.slice(0, 8), acct: CA, email: 'bee@example.test' }], claude: FAKE });
  assert.equal(wrongAcct.available, false);
  const noEmail = await webRoute(target, { cli: cliOther, profiles: [{ dir: dirB, org8: OB.slice(0, 8), acct: CB, email: null }], claude: FAKE });
  assert.equal(noEmail.available, false);
});

test('cli: a profile whose login changed after it was registered (or logged out) refuses connector-add-web --all --to: exit 2, no mcp add, no default-login add', () => {
  const dir = tmp('prof-chg');
  for (const [label, map] of [['same org, other member', { [dir]: { email: 'colleague@example.test', org: OB } }], ['logged out', {}]]) {
    const w = cliWorld(); const f = logFile();
    assert.equal(w.run(['accounts', 'cli-profile', 'add', dir], envFor(f, dir)).status, 0);
    const r = w.run(['accounts', 'connector-add-web', '--all', '--to', B8, '--json'], envFor(f, dir, { FAKE_WEB_PROFILES: JSON.stringify(map) }));
    assert.equal(r.status, 2, `${label}: ${r.stdout}${r.stderr}`);
    assert.match(json(r).error, /link adds are not available/);
    assert.ok(lines(f).every((c) => c.args[0] === 'auth'), `${label}: no mcp add ran`);
    assert.equal(existsSync(join(w.acc, 'web-adds.json')), false, `${label}: nothing was recorded`);
  }
});

test('cli: a failed add and a timed-out add clear their link in web-adds.json', () => {
  for (const [mode, status] of [['nolink', 'failed'], ['stopped', 'timed-out']]) {
    const w = cliWorld(); const f = logFile();
    const dir = tmp('prof-fail'); const env = envFor(f, dir, { FAKE_WEB_MODE: mode });
    assert.equal(w.run(['accounts', 'cli-profile', 'add', dir], env).status, 0);
    const r = w.run(['accounts', 'connector-add-web', 'Gmail', '--to', B8, '--json'], env);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    const raw = readFileSync(join(w.acc, 'web-adds.json'), 'utf8');
    assert.deepEqual(Object.values(JSON.parse(raw).adds).map((e) => [e.name, e.status, e.link]), [['Gmail', status, null]], mode);
    assert.ok(!raw.includes('claude.ai/customize'), `${mode}: no link stays`);
  }
});

test('cli: --all with every item skipped (no usable https url) exits 1 with ok:false', () => {
  const w = cliWorld(); const f = logFile();
  const sets = JSON.parse(readFileSync(join(w.acc, 'connector-sets.json'), 'utf8'));
  for (const c of sets.accounts[CA].connectors) c.url = 'http://insecure.example.test/mcp';
  writeFileSync(join(w.acc, 'connector-sets.json'), JSON.stringify(sets));
  const dir = tmp('prof-skip'); const env = envFor(f, dir);
  assert.equal(w.run(['accounts', 'cli-profile', 'add', dir], env).status, 0);
  const r = w.run(['accounts', 'connector-add-web', '--all', '--to', B8, '--json'], env);
  const out = json(r);
  assert.ok(out.results.length > 0 && out.results.every((x) => x.outcome === 'skipped'), JSON.stringify(out));
  assert.equal(out.ok, false);
  assert.equal(r.status, 1);
  assert.ok(lines(f).every((c) => c.args[0] === 'auth'));
});

test('claimProfileRun: a claim of a dead owner is taken over; an old claim of a live owner is taken over only past the TTL; touch() keeps a long run\'s claim fresh', () => {
  const MIN_ = 60_000; const r = makeRoot('prof-claim2'); const t0 = Date.parse('2026-12-01T10:00:00Z'); r.ctx.setNow(t0);
  const claimFile = () => join(r.acc, readdirSync(r.acc).find((n) => /^web-run-.*\.lock$/.test(n)));
  const dir = tmp('prof-claim2');
  // dead owner: taken over at once, though the claim is fresh
  const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
  const c0 = claimProfileRun(r.ctx, dir); assert.equal(c0.ok, true);
  writeFileSync(claimFile(), JSON.stringify({ pid: dead.pid, at: t0 }));
  const c1 = claimProfileRun(r.ctx, dir);
  assert.equal(c1.ok, true, 'the owner is gone: taken over');
  assert.equal(JSON.parse(readFileSync(claimFile(), 'utf8')).pid, process.pid);
  // live owner (this process), older than the TTL: taken over; younger: refused
  r.ctx.setNow(t0 + 11 * MIN_);
  assert.match(claimProfileRun(r.ctx, dir).error, /already running/, 'live and 11 minutes old: still held');
  r.ctx.setNow(t0 + 13 * MIN_);
  const c2 = claimProfileRun(r.ctx, dir);
  assert.equal(c2.ok, true, 'live but older than the 12 minute TTL, never touched: taken over');
  c2.release();
  // touch(): a long run that refreshes before each item is never taken over while it is alive
  const t1 = t0 + 20 * MIN_; r.ctx.setNow(t1);
  const c3 = claimProfileRun(r.ctx, dir); assert.equal(c3.ok, true);
  r.ctx.setNow(t1 + 10 * MIN_); c3.touch();
  r.ctx.setNow(t1 + 20 * MIN_);   // 20 minutes since the claim, 10 since the touch
  assert.match(claimProfileRun(r.ctx, dir).error, /already running/, 'touched 10 minutes ago: held');
  r.ctx.setNow(t1 + 23 * MIN_);
  assert.equal(claimProfileRun(r.ctx, dir).ok, true, 'not touched for 13 minutes: taken over');
});

test('withFileLock: a stale lock that cannot be removed does not spin forever (the wait bound holds)', () => {
  const d = tmp('prof-lock'); const lock = join(d, 'x.lock');
  const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
  writeFileSync(lock, JSON.stringify({ pid: dead.pid, at: 1 })); chmodSync(lock, 0o444);   // on Windows a read-only file cannot be unlinked: the old loop spun here forever
  let ran = false;
  withFileLock(lock, () => { ran = true; }, { waitMs: 100, ttlMs: 1000 });
  assert.equal(ran, true, 'fn ran once the bound was reached');
  try { chmodSync(lock, 0o666); } catch { /* gone */ }
});
