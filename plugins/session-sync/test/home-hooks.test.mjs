/**
 * 0.6.0 home chat, leg C1: the real hook entry points as child processes with the hook JSON on stdin.
 *   SessionStart       cli.mjs auto-pull --from-hook
 *   UserPromptSubmit   home-hook.mjs, artifact-hook.mjs wake, artifact-hook.mjs restore
 * Fixtures only: cworld is a sandbox home with a synthetic store; nothing of the live store or ~/.claude/session-sync is read.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cworld, cleanupWorlds, A, B, HOME_HOOK } from './fixtures/cliworld.mjs';
import { uuid, putRecord } from './fixtures/store.mjs';

after(cleanupWorlds);

const ARTIFACT_HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'artifact-hook.mjs');
const HOME_SID = uuid('d', 1);       // cliSessionId of fixture record 1 ("A 1"): the session-sync chat
const SID2 = uuid('d', 2);           // record 2: an ordinary interactive session
const NO_ENV = { CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', CLAUDE_PLUGIN_OPTION_ACCOUNTLINK: 'off' };
const MIN = 60 * 1000;

/** One account, app signed in as A. `routing`: true (home chat), false (legacy). */
function world({ routing = true, config = {} } = {}) {
  const w = cworld({ accounts: 1, config: { accountLink: 'off', home: { routing }, ...config } });
  w.setApp({ running: false, signedIn: A });
  return w;
}
const putGoLive = (w, id = 'gl1') => { mkdirSync(w.acc, { recursive: true }); writeFileSync(join(w.acc, 'go-live-result.json'), JSON.stringify({ id, status: 'ok', log: 'go-live.log' })); };
const setHome = (w) => { const r = w.run(['home', 'set', '--session', HOME_SID], NO_ENV); assert.equal(r.status, 0, r.stderr); };
const accFiles = (w, prefix) => (existsSync(w.acc) ? readdirSync(w.acc) : []).filter((n) => n.startsWith(prefix));

/** The text a hook printed under hookSpecificOutput.additionalContext ('' when it printed nothing). */
function contextOf(r, event) {
  assert.equal(r.status, 0, r.stderr);
  if (!r.stdout.trim()) return '';
  const o = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(o.hookSpecificOutput.hookEventName, event);
  return o.hookSpecificOutput.additionalContext;
}
const input = (sid, extra = {}) => JSON.stringify({ session_id: sid, prompt: 'please continue', ...extra });

const sessionStart = (w, sid) => contextOf(w.run(['auto-pull', '--from-hook'], NO_ENV, { input: sid === undefined ? '' : JSON.stringify({ session_id: sid, hook_event_name: 'SessionStart', source: 'startup' }) }), 'SessionStart');
const homeHook = (w, sid) => contextOf(w.run([], NO_ENV, { input: input(sid), entry: HOME_HOOK }), 'UserPromptSubmit');
/** artifact-hook.mjs wake|restore in the world's sandbox home. */
function artifactHook(w, mode, sid) {
  const r = spawnSync(process.execPath, [ARTIFACT_HOOK, mode], {
    env: { ...process.env, USERPROFILE: w.home, HOME: w.home, APPDATA: join(w.home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(w.home, '.config'),
      CLAUDE_SESSION_SYNC_REMOTE: w.remote, SESSION_SYNC_TEST_APP_STATE: w.appFile, ...NO_ENV },
    input: input(sid), encoding: 'utf8', timeout: 30000, windowsHide: true,
  });
  return contextOf(r, 'UserPromptSubmit');
}

/* ------------------------------------ SessionStart ------------------------------------ */

test('SessionStart: other mode prints nothing user-facing even with a go-live result waiting; home mode prints the banner and the item text; legacy is unchanged', () => {
  // other: a home is set, this session is not it
  const o = world();
  setHome(o);
  putGoLive(o);
  assert.equal(sessionStart(o, SID2), '', 'other mode says nothing');
  assert.equal(existsSync(join(o.acc, 'go-live-told')) || accFiles(o, 'go-live-told').length > 0, false, 'the go-live claim is not spent by a silent session');

  // home: this session is the home
  const h = world();
  setHome(h);
  putGoLive(h);
  const t = sessionStart(h, HOME_SID);
  assert.match(t, /You are this machine's session-sync chat/);
  assert.match(t, /Open items: \d+/);
  assert.match(t, /home wait --session /);
  assert.match(t, /run_in_background/);
  assert.match(t, /go-live|go live|Go-live/i, 'the home gets the item text too');
  assert.ok(!/—/.test(t), 'no em dash');

  // legacy: every session gets the item text and no banner
  const l = world({ routing: false });
  putGoLive(l);
  const lt = sessionStart(l, SID2);
  assert.match(lt, /go-live|go live/i);
  assert.ok(!/session-sync chat/.test(lt), 'no banner in legacy mode');
});

test('SessionStart: empty stdin still works (an unknown session counts as other when a home exists, legacy when routing is off)', () => {
  const l = world({ routing: false });
  putGoLive(l);
  assert.match(sessionStart(l, undefined), /go-live|go live/i);
  const o = world();
  setHome(o);
  putGoLive(o);
  assert.equal(sessionStart(o, undefined), '');
});

/* ------------------------------------ UserPromptSubmit: home-hook ------------------------------------ */

test('home-hook: relay text in other mode when the home is not running and items are open; offer text when no home is set; nothing without items', () => {
  const none = world();
  setHome(none);
  assert.equal(homeHook(none, SID2), '', 'no items: nothing');

  const w = world();
  setHome(w);
  putGoLive(w);
  const relay = homeHook(w, SID2);
  assert.match(relay, /mcp__ccd_session_mgmt__send_message/);
  assert.match(relay, /say nothing to the user/i);
  assert.match(relay, /session_id `local_/);
  assert.match(relay, /and message `/);

  const o = world();
  putGoLive(o);
  const offer = homeHook(o, SID2);
  assert.match(offer, /mcp__ccd_session__start_session/);
  assert.match(offer, /Run the session-sync home skill/);

  const noItemsNoHome = world();
  assert.equal(homeHook(noItemsNoHome, SID2), '', 'no home and no items: no card');
});

test('home-hook: legacy mode prints nothing', () => {
  const l = world({ routing: false });
  putGoLive(l);
  assert.equal(homeHook(l, SID2), '');
});

/* ------------------------------------ UserPromptSubmit: artifact-hook ------------------------------------ */

/** A pending artifact owned by A that a session of account B could share: the queue entry, linked state and both emails the wake needs. */
function arrangeArtifact(w) {
  const dir = join(w.stateDir, 'artifact-queue');
  mkdirSync(dir, { recursive: true });
  const id = 'abcdef12-3456-4789-abcd-ef1234567890';
  const e = { id, url: `https://claude.ai/artifact/${id}`, title: 't', ownerAccount: A, createdAt: new Date(Date.now() - 10 * MIN).toISOString(), sessionId: 's', status: 'pending' };
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(e));
  return { dir, id };
}

test('artifact-hook wake: silent in other mode', () => {
  const w = world({ config: { artifactShare: { enabled: true, emails: { [A]: 'a@example.test', [B]: 'b@example.test' } } } });
  w.putState((s) => { s.linked = true; });
  setHome(w);
  arrangeArtifact(w);
  assert.equal(artifactHook(w, 'wake', SID2), '');
});

test('artifact-hook restore: other mode gives no after-switch nudge, and any reconnect text is the silent one; home and legacy modes nudge', () => {
  const sw = Date.now() - 5 * MIN;
  const arrange = (w) => {
    mkdirSync(w.acc, { recursive: true });
    writeFileSync(join(w.acc, 'switch-history.json'), JSON.stringify([{ at: new Date(sw - 600 * MIN).toISOString(), acct: B }, { at: new Date(sw).toISOString(), acct: A }]));
  };
  const o = world();
  setHome(o);
  arrange(o);
  const other = artifactHook(o, 'restore', SID2);
  assert.ok(!/after-switch/.test(other), 'no nudge to run the after-switch skill');
  if (other) {
    assert.match(other, /silently/i);
    assert.ok(!/\/mcp/.test(other), 'no sign-in wording for the user');
  }

  const h = world();
  setHome(h);
  arrange(h);
  assert.match(artifactHook(h, 'restore', HOME_SID), /after-switch/, 'the home is nudged');

  const l = world({ routing: false });
  arrange(l);
  assert.match(artifactHook(l, 'restore', SID2), /after-switch/, 'legacy: every session is nudged as before');
});

/* ------------------------------------ SessionStart matcher clear: re-adopt ------------------------------------ */

const NEW_SID = uuid('e', 7);
const homeJson = (w) => JSON.parse(readFileSync(join(w.acc, 'home.json'), 'utf8'));
const clearHook = (w, sid) => { const r = w.run(['clear'], NO_ENV, { input: JSON.stringify({ session_id: sid, hook_event_name: 'SessionStart', source: 'clear' }), entry: HOME_HOOK }); assert.equal(r.status, 0, r.stderr); return r.stdout; };

test('clear re-adopt: the record of the new session id carries the home local id: home.json follows (local id and title kept); silent', () => {
  const w = world();
  setHome(w);
  const before = homeJson(w);
  assert.equal(before.cliSessionId, HOME_SID);
  assert.ok(before.localId);
  putRecord(w.fA.path, 1, { cliSessionId: NEW_SID });          // /clear: the same chat (same record) gets a new CLI session id
  assert.equal(clearHook(w, NEW_SID), '', 'prints nothing');
  const after = homeJson(w);
  assert.equal(after.cliSessionId, NEW_SID);
  assert.equal(after.localId, before.localId);
  assert.equal(after.title, before.title);
});

test('clear re-adopt: a different chat, an unknown id, the same id, no home, bad input: home.json untouched, silent, exit 0', () => {
  const w = world();
  setHome(w);
  const raw = readFileSync(join(w.acc, 'home.json'), 'utf8');
  putRecord(w.fA.path, 2, { cliSessionId: NEW_SID });          // record 2 is another chat
  assert.equal(clearHook(w, NEW_SID), '');
  assert.equal(clearHook(w, uuid('e', 8)), '', 'no record');
  assert.equal(clearHook(w, HOME_SID), '', 'unchanged id');
  assert.equal(readFileSync(join(w.acc, 'home.json'), 'utf8'), raw);
  const r = w.run(['clear'], NO_ENV, { input: 'not json', entry: HOME_HOOK });
  assert.equal(r.status, 0); assert.equal(r.stdout, '');
  const n = world();                                           // no home set: nothing to follow, nothing written
  putRecord(n.fA.path, 1, { cliSessionId: NEW_SID });
  assert.equal(clearHook(n, NEW_SID), '');
  assert.equal(existsSync(join(n.acc, 'home.json')), false);
});

/* ------------------------------------ re-adopt at UserPromptSubmit; relay claim after the takes ------------------------------------ */

test('clear re-adopt at the first prompt: the record already exists and names the home local id: home.json follows, no relay text; a different chat is relayed and home.json stays', () => {
  const w = world();
  setHome(w);
  putGoLive(w);
  const before = homeJson(w);
  putRecord(w.fA.path, 1, { cliSessionId: NEW_SID });          // the record gained the new id after SessionStart ran
  assert.equal(homeHook(w, NEW_SID), '', 'silent: no relay to the home about itself');
  const after = homeJson(w);
  assert.equal(after.cliSessionId, NEW_SID);
  assert.equal(after.localId, before.localId);
  assert.equal(after.title, before.title);

  const o = world();
  setHome(o);
  putGoLive(o);
  const raw = readFileSync(join(o.acc, 'home.json'), 'utf8');
  putRecord(o.fA.path, 2, { cliSessionId: NEW_SID });          // record 2 is another chat
  assert.match(homeHook(o, NEW_SID), /send_message/, 'an ordinary session still gets the relay');
  assert.equal(readFileSync(join(o.acc, 'home.json'), 'utf8'), raw, 'home.json is not re-pointed');
});

test('relay claim: after the home runs check (it takes the go-live text), no other session relays the remainder; a genuinely new item still relays', () => {
  const ctl = world();                                         // control: without a check the remainder IS relayed
  setHome(ctl);
  putGoLive(ctl);
  ctl.run(['home', 'report', '--session', SID2, '--failed', 'beta'], NO_ENV);
  assert.match(homeHook(ctl, SID2), /send_message/);

  const w = world();
  setHome(w);
  putGoLive(w);
  w.run(['home', 'report', '--session', SID2, '--failed', 'beta'], NO_ENV);
  const c = w.run(['home', 'check', '--session', HOME_SID], NO_ENV);
  assert.equal(c.status, 0, c.stderr);
  assert.equal(homeHook(w, SID2), '', 'the remainder (the report) was claimed by the check');
  for (const n of accFiles(w, 'home-hook-')) unlinkSync(join(w.acc, n));   // lift the 5 minute stamp
  w.run(['home', 'report', '--session', SID2, '--needs-auth', 'Gmail'], NO_ENV);   // a genuinely new item set
  assert.match(homeHook(w, SID2), /send_message/, 'a new set relays');
});

/* ------------------------------------ config keys ------------------------------------ */

test('config home.routing, home.pollSec, home.waitMaxMin and connectorParity.autoRestore save into their blocks and refuse bad values', () => {
  const w = cworld({ config: { remote: 'nas:backup/live', home: { routing: true } } });
  const file = join(w.stateDir, 'config.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(w.run(['config', 'home.routing', 'false']).status, 0);
  assert.equal(read().home.routing, false);
  assert.equal(w.run(['config', 'home.pollSec', '15']).status, 0);
  assert.equal(w.run(['config', 'home.waitMaxMin', '30']).status, 0);
  assert.equal(w.run(['config', 'connectorParity.autoRestore', 'true']).status, 0);
  const c = read();
  assert.deepEqual(c.home, { routing: false, pollSec: 15, waitMaxMin: 30 });
  assert.equal(c.connectorParity.autoRestore, true);
  assert.equal(c.remote, 'nas:backup/live', 'other keys kept');
  assert.equal(JSON.parse(w.run(['config']).stdout).home.pollSec, 15);
  for (const [k, v] of [['home.routing', 'maybe'], ['home.pollSec', '0'], ['home.pollSec', '601'], ['home.waitMaxMin', '1.5'], ['home.waitMaxMin', '1441'], ['connectorParity.autoRestore', 'x']]) {
    assert.equal(w.run(['config', k, v]).status, 2, `${k} ${v} is refused`);
  }
  assert.deepEqual(read().home, { routing: false, pollSec: 15, waitMaxMin: 30 }, 'a refused value saves nothing');
});

// keep the imports honest when a test above is edited
void unlinkSync;
