/**
 * 0.6.0 home chat, leg B2: `lib/home-hook.mjs` (UserPromptSubmit) as as a child process, hook JSON on stdin.
 * Fixtures only: cworld is a sandbox home with a synthetic store; nothing of the live store or ~/.claude/session-sync is read.
 */
import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync, mkdirSync, unlinkSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { cworld, cleanupWorlds, A, HOME_HOOK } from './fixtures/cliworld.mjs';
import { uuid, recordId, putRecord } from './fixtures/store.mjs';

after(cleanupWorlds);

const HOME_SID = uuid('d', 1);       // cliSessionId of fixture record 1 ("A 1"): the session-sync chat
const SID2 = uuid('d', 2);           // record 2: an ordinary interactive session
const SID3 = uuid('e', 3);           // a session the store has no record of: not interactive
const NO_ENV = { CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', CLAUDE_PLUGIN_OPTION_ACCOUNTLINK: 'off' };

/** One account, no link question, so the only items are the ones a test makes; the app is signed in as account A. */
function world(config = {}) {
  const w = cworld({ accounts: 1, config: { accountLink: 'off', home: { routing: true }, ...config } });
  w.setApp({ running: false, signedIn: A });
  return w;
}
const cli = (w, args) => w.run(args, NO_ENV);
const setHome = (w) => { const r = cli(w, ['home', 'set', '--session', HOME_SID]); assert.equal(r.status, 0, r.stderr); };
const putGoLive = (w, id) => { mkdirSync(w.acc, { recursive: true }); writeFileSync(join(w.acc, 'go-live-result.json'), JSON.stringify({ id, status: 'ok', log: 'go-live.log' })); };
const putAlive = (w, at = Date.now()) => { mkdirSync(w.acc, { recursive: true }); writeFileSync(join(w.acc, 'home-alive.json'), JSON.stringify({ cliSessionId: HOME_SID, pid: process.pid, at })); };
const accFiles = (w, prefix) => (existsSync(w.acc) ? readdirSync(w.acc) : []).filter((n) => n.startsWith(prefix));
const clearStamps = (w) => { for (const n of accFiles(w, 'home-hook-')) unlinkSync(join(w.acc, n)); };

/** Run the hook once; returns the additionalContext text ('' when the hook printed nothing). A new evaluation window is opened first unless `keepStamp`. */
function hook(w, payload, { keepStamp = false } = {}) {
  if (!keepStamp) clearStamps(w);
  const r = w.run([], NO_ENV, { input: JSON.stringify(payload), entry: HOME_HOOK });
  assert.equal(r.status, 0, r.stderr);
  if (!r.stdout.trim()) return '';
  const o = JSON.parse(r.stdout);
  assert.equal(o.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  return o.hookSpecificOutput.additionalContext;
}
const prompt = (sid, text = 'please continue') => ({ session_id: sid, prompt: text });

test('relay: the home is set but its waiter is not running: one silent send_message instruction per item set, naming the home local id', () => {
  const w = world();
  setHome(w);
  putGoLive(w, 'gl1');
  const t = hook(w, prompt(SID2));
  assert.match(t, /mcp__ccd_session_mgmt__send_message/);
  assert.ok(t.includes(recordId(1)), 'names the home local id');
  assert.match(t, /\[A 1\]\(#local_/, 'the fallback sentence links the home chat');
  assert.match(t, /say nothing to the user/i);
  assert.match(t, /go-live/);
  assert.ok(!/—/.test(t), 'no em dash');
  assert.equal(accFiles(w, 'home-relay-').length, 1);
  assert.equal(hook(w, prompt(SID2)), '', 'the same item set is relayed once');
  putGoLive(w, 'gl2');
  assert.match(hook(w, prompt(SID2)), /send_message/, 'a new item set is relayed again');
  assert.equal(accFiles(w, 'home-relay-').length, 2);
});

test('offer: no home set: one start_session card per item set and at most one per 24 h; the text asks for at most one sentence', () => {
  const w = world();
  putGoLive(w, 'gl1');
  const t = hook(w, prompt(SID2));
  assert.match(t, /mcp__ccd_session__start_session/);
  assert.match(t, /own_initiative/);
  assert.match(t, /fresh/);
  assert.match(t, /"Session-sync"/);
  assert.match(t, /Run the session-sync home skill: become this machine's session-sync chat and handle the open items/);
  assert.match(t, /at most one sentence/);
  assert.match(t, /prompt "Run the session-sync home skill/, 'the card has a prompt');
  assert.match(t, /background "session-sync keeps one chat per machine/, 'the card has a background');
  assert.match(t, /make this the session-sync chat/, 'the no-tool fallback line');
  assert.ok(!/—/.test(t), 'no em dash');
  assert.equal(accFiles(w, 'home-offer-').filter((n) => n !== 'home-offer-last').length, 1);
  assert.ok(existsSync(join(w.acc, 'home-offer-last')));
  assert.equal(hook(w, prompt(SID2)), '', 'the same item set is offered once');
  putGoLive(w, 'gl2');
  assert.equal(hook(w, prompt(SID2)), '', 'a new item set within 24 h is not offered');
  const old = new Date(Date.now() - 25 * 3600 * 1000);
  utimesSync(join(w.acc, 'home-offer-last'), old, old);
  assert.match(hook(w, prompt(SID2)), /start_session/, 'after 24 h the new item set is offered');
});

test('offer: a home that is archived counts as no live home', () => {
  const w = world();
  setHome(w);
  putRecord(w.fA.path, 1, { title: 'A 1', isArchived: true });
  putGoLive(w, 'gl1');
  assert.match(hook(w, prompt(SID2)), /start_session/);
});

test('nothing when the waiter is running (fresh heartbeat of a live process); a stale heartbeat relays', () => {
  const w = world();
  setHome(w);
  putGoLive(w, 'gl1');
  putAlive(w);
  assert.equal(hook(w, prompt(SID2)), '');
  assert.equal(accFiles(w, 'home-relay-').length, 0, 'no claim is spent while the waiter runs');
  putAlive(w, Date.now() - 10 * 60 * 1000);
  assert.match(hook(w, prompt(SID2)), /send_message/);
});

test('nothing for the home itself, a session the app does not list as interactive, or with routing false', () => {
  const w = world();
  setHome(w);
  putGoLive(w, 'gl1');
  assert.equal(hook(w, prompt(HOME_SID)), '');
  assert.equal(hook(w, prompt(SID3)), '', 'no record in the store');
  putRecord(w.fA.path, 2, { title: 'A 2', isArchived: true });
  assert.equal(hook(w, prompt(SID2)), '', 'archived');
  putRecord(w.fA.path, 2, { title: 'A 2', scheduledTaskId: 'task-1' });
  assert.equal(hook(w, prompt(SID2)), '', 'scheduled task');
  assert.equal(accFiles(w, 'home-relay-').length, 0);

  const legacy = world({ home: { routing: false } });
  putGoLive(legacy, 'gl1');
  assert.equal(hook(legacy, prompt(SID2)), '');
  assert.equal(accFiles(legacy, 'home-offer-').length, 0);
});

test('pruning: relay and offer claims and reports older than 7 days go when a session is evaluated; fresh ones and home-offer-last stay', () => {
  const w = world();
  mkdirSync(join(w.acc, 'session-reports'), { recursive: true });
  const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  const mk = (rel, aged) => { const p = join(w.acc, rel); writeFileSync(p, ''); if (aged) utimesSync(p, old, old); return p; };
  const gone = [mk('home-relay-oldoldoldoldold1', true), mk('home-offer-oldoldoldoldold2', true), mk(join('session-reports', `${uuid('f', 1)}.json`), true)];
  const kept = [mk('home-relay-newnewnewnewnew1', false), mk('home-offer-last', true), mk(join('session-reports', `${uuid('f', 2)}.json`), false)];
  hook(w, prompt(SID2));
  for (const p of gone) assert.equal(existsSync(p), false, p);
  for (const p of kept) assert.equal(existsSync(p), true, p);
});

test('nothing within 5 minutes of the last evaluation of the same session', () => {
  const w = world();
  setHome(w);
  assert.equal(hook(w, prompt(SID2)), '', 'no items yet: nothing, but the session is stamped');
  assert.equal(accFiles(w, 'home-hook-').length, 1);
  putGoLive(w, 'gl1');
  assert.equal(hook(w, prompt(SID2), { keepStamp: true }), '', 'inside the window the new item is not looked at');
  assert.equal(accFiles(w, 'home-relay-').length, 0);
  const old = new Date(Date.now() - 6 * 60 * 1000);
  for (const n of accFiles(w, 'home-hook-')) utimesSync(join(w.acc, n), old, old);
  assert.match(hook(w, prompt(SID2), { keepStamp: true }), /send_message/, 'after the window it is');
});

test('nothing for an empty prompt, a slash command, a missing session id, empty or invalid stdin, or items the home has acknowledged', () => {
  const w = world();
  setHome(w);
  putGoLive(w, 'gl1');
  assert.equal(hook(w, prompt(SID2, '   ')), '');
  assert.equal(hook(w, prompt(SID2, '/clear')), '');
  assert.equal(hook(w, { prompt: 'hello' }), '');
  assert.equal(w.run([], NO_ENV, { input: '', entry: HOME_HOOK }).stdout, '');
  assert.equal(w.run([], NO_ENV, { input: 'not json', entry: HOME_HOOK }).status, 0);
  assert.equal(accFiles(w, 'home-relay-').length, 0);
  const ack = cli(w, ['home', 'ack', '--all']);
  assert.equal(ack.status, 0, ack.stderr);
  assert.equal(hook(w, prompt(SID2)), '', 'acknowledged');
  assert.equal(accFiles(w, 'home-relay-').length, 0);
});
