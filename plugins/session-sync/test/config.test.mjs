/**
 * Tests for remote validation.
 *
 * A typo in the remote means backups going nowhere while everything reports
 * success — the failure mode this plugin exists to avoid. Validation is the
 * cheapest place to catch it, so it is tested rather than assumed.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateRemote, DEFAULTS, connectorParitySettings, CONNECTOR_PARITY_DEFAULTS, homeSettings, HOME_DEFAULTS, commentsSettings, COMMENTS_DEFAULTS, fixerHoldSettings, FIXER_HOLD_DEFAULTS, rcTrimSettings, RC_TRIM_DEFAULTS } from '../lib/config.mjs';
import { cworld, cleanupWorlds } from './fixtures/cliworld.mjs';

test.after(() => cleanupWorlds());

test('accepts a normal remote:path', () => {
  const v = validateRemote('gdrive:Claude/live');
  assert.ok(v.ok);
  assert.equal(v.name, 'gdrive');
  assert.equal(v.path, 'Claude/live');
  assert.equal(v.warning, undefined);
});

test('accepts other backends and nested paths', () => {
  for (const r of ['s3:my-bucket/claude', 'r2:bucket/a/b/c', 'nas:/volume1/backups/claude', 'my-remote_2:x']) {
    assert.ok(validateRemote(r).ok, `should accept ${r}`);
  }
});

test('rejects a path with no remote name — the most likely typo', () => {
  const v = validateRemote('myfolder/backups');
  assert.equal(v.ok, false);
  assert.match(v.error, /remote name/i);
});

test('rejects empty and non-string values', () => {
  for (const bad of ['', '   ', null, undefined, 42, {}]) {
    assert.equal(validateRemote(bad).ok, false, `should reject ${JSON.stringify(bad)}`);
  }
});

test('rejects an invalid remote name', () => {
  assert.equal(validateRemote('my remote:path').ok, false, 'spaces are not valid in a remote name');
  assert.equal(validateRemote(':path').ok, false, 'a missing name is not valid');
});

test('rejects backslashes so Windows paths do not silently break', () => {
  const v = validateRemote('gdrive:Claude\\live');
  assert.equal(v.ok, false);
  assert.match(v.error, /forward slashes/i);
});

test('accepts a remote root but WARNS about mixing with other files', () => {
  const v = validateRemote('gdrive:');
  assert.ok(v.ok, 'root is legal');
  assert.ok(v.warning, 'but must warn');
  assert.match(v.warning, /ROOT/);
});

test('the default remote is itself valid', () => {
  assert.ok(validateRemote(DEFAULTS.remote).ok,
    'shipping a default that fails our own validation would be embarrassing');
});

test('accountLink: defaults to ask; the plugin option env var wins; an unknown value never enables linking', async () => {
  const { loadConfig, ACCOUNT_LINK_MODES } = await import('../lib/config.mjs');
  assert.equal(DEFAULTS.accountLink, 'ask');
  assert.deepEqual([...ACCOUNT_LINK_MODES], ['ask', 'auto', 'off']);
  const prior = process.env.CLAUDE_PLUGIN_OPTION_ACCOUNTLINK;
  try {
    process.env.CLAUDE_PLUGIN_OPTION_ACCOUNTLINK = ' AUTO ';
    assert.equal(loadConfig().accountLink, 'auto');
    process.env.CLAUDE_PLUGIN_OPTION_ACCOUNTLINK = 'off';
    assert.equal(loadConfig().accountLink, 'off');
    process.env.CLAUDE_PLUGIN_OPTION_ACCOUNTLINK = 'bogus';
    assert.notEqual(loadConfig().accountLink, 'bogus');
    assert.ok(ACCOUNT_LINK_MODES.includes(loadConfig().accountLink));
    delete process.env.CLAUDE_PLUGIN_OPTION_ACCOUNTLINK;
    assert.ok(ACCOUNT_LINK_MODES.includes(loadConfig().accountLink));
  } finally {
    if (prior === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_ACCOUNTLINK; else process.env.CLAUDE_PLUGIN_OPTION_ACCOUNTLINK = prior;
  }
});

test('rcRestore: defaults, a partial block keeps the other defaults, a bad value falls back, saveConfig merges the block', async () => {
  const { loadConfig, saveConfig, describeConfig, rcSettings, RC_DEFAULTS, CONFIG_FILE } = await import('../lib/config.mjs');
  assert.deepEqual({ ...DEFAULTS.rcRestore }, { enabled: true, days: 3, wake: true, quietReconnect: true, wakeMax: 4, logonTask: true, liveRelink: 'idle-only', liveMax: 10, liveEveryMs: 600000, spawnFix: 'auto' });
  assert.deepEqual({ ...RC_DEFAULTS }, { enabled: true, days: 3, wake: true, quietReconnect: true, wakeMax: 4, logonTask: true, liveRelink: 'idle-only', liveMax: 10, liveEveryMs: 600000, spawnFix: 'auto' });
  assert.deepEqual(describeConfig({ ...DEFAULTS, remoteFrom: 'default' }).rcRestore, { enabled: true, days: 3, wake: true, quietReconnect: true, wakeMax: 4, logonTask: true, liveRelink: 'idle-only', liveMax: 10, liveEveryMs: 600000, spawnFix: 'auto' });
  assert.deepEqual(rcSettings({ rcRestore: { wake: false } }), { enabled: true, days: 3, wake: false, quietReconnect: true, wakeMax: 4, logonTask: true, liveRelink: 'idle-only', liveMax: 10, liveEveryMs: 600000, spawnFix: 'auto' });
  assert.equal(rcSettings({ rcRestore: { spawnFix: 'off' } }).spawnFix, 'off');
  assert.equal(rcSettings({ rcRestore: { spawnFix: 'maybe' } }).spawnFix, 'auto');
  assert.equal(rcSettings({ rcRestore: { enabled: false } }).spawnFix, 'auto');
  assert.equal(rcSettings({ rcRestore: { days: 'x' } }).days, 3);
  assert.equal(rcSettings({ rcRestore: { days: 91 } }).days, 3);
  assert.equal(rcSettings({ rcRestore: { days: 1 } }).days, 1);
  // the file is under the test sandbox (test/sandbox-env.mjs): never the real one
  assert.ok(process.env.SESSION_SYNC_TEST_SANDBOX && CONFIG_FILE.startsWith(process.env.SESSION_SYNC_TEST_SANDBOX), CONFIG_FILE);
  const { existsSync, unlinkSync } = await import('node:fs');
  const had = existsSync(CONFIG_FILE);
  assert.equal(had, false, 'a sandbox with no config file yet');
  try {
    saveConfig({ rcRestore: { days: 5 } });
    saveConfig({ rcRestore: { wake: false } });
    assert.deepEqual(JSON.parse((await import('node:fs')).readFileSync(CONFIG_FILE, 'utf8')).rcRestore, { days: 5, wake: false });
    assert.deepEqual(loadConfig().rcRestore, { enabled: true, days: 5, wake: false, quietReconnect: true, wakeMax: 4, logonTask: true, liveRelink: 'idle-only', liveMax: 10, liveEveryMs: 600000, spawnFix: 'auto' });
  } finally { try { unlinkSync(CONFIG_FILE); } catch { /* none */ } }
});

/* ------------------------------------------------------------------ 0.5.21: connectorParity */

test('connectorParity: defaults when absent; a partial block keeps the other defaults; bad values fall back', () => {
  assert.deepEqual(connectorParitySettings({}), { enabled: true, busUrls: [...CONNECTOR_PARITY_DEFAULTS.busUrls], reconnectAfterSwitch: true, reconnectGate: 'evidence', autoRestore: false, staleDays: 7, localEntries: [] });
  assert.deepEqual(connectorParitySettings({ connectorParity: { localEntries: [{ name: 'bus', url: 'https://a.example.test/mcp', extra: 1 }, { name: 'bus', url: 'https://b.example.test/mcp' }, { name: 'agent-bus', url: 'https://c.example.test/mcp' }, { name: 'x', url: 'http://d.example.test' }, 5] } }).localEntries, [{ name: 'bus', url: 'https://a.example.test/mcp' }]);
  assert.deepEqual(connectorParitySettings(undefined), connectorParitySettings({}));
  assert.deepEqual(DEFAULTS.connectorParity, CONNECTOR_PARITY_DEFAULTS);
  assert.equal(CONNECTOR_PARITY_DEFAULTS.busUrls.length, 1);
  assert.match(CONNECTOR_PARITY_DEFAULTS.busUrls[0], /^https:\/\/[a-z0-9.-]+\/mcp$/, 'the built-in default is an https MCP URL');
  assert.deepEqual(connectorParitySettings({ connectorParity: { enabled: false } }), { enabled: false, busUrls: [...CONNECTOR_PARITY_DEFAULTS.busUrls], reconnectAfterSwitch: true, reconnectGate: 'evidence', autoRestore: false, staleDays: 7, localEntries: [] });
  assert.equal(connectorParitySettings({ connectorParity: { staleDays: 30 } }).staleDays, 30);
  for (const bad of [0, 91, 1.5, 'x', null, -3]) assert.equal(connectorParitySettings({ connectorParity: { staleDays: bad } }).staleDays, 7, `staleDays ${bad}`);
  assert.deepEqual(connectorParitySettings({ connectorParity: { busUrls: ['http://insecure.example.test', 'https://ok.example.test/mcp', 5, 'https://has space'] } }).busUrls, ['https://ok.example.test/mcp']);
  assert.deepEqual(connectorParitySettings({ connectorParity: { busUrls: [] } }).busUrls, [...CONNECTOR_PARITY_DEFAULTS.busUrls]);
  assert.deepEqual(connectorParitySettings({ connectorParity: 'nonsense' }), connectorParitySettings({}));
  assert.equal(connectorParitySettings({ connectorParity: { enabled: 'false' } }).enabled, true, 'only the boolean false switches it off');
});

test('connectorParity.autoRestore: default false, only the boolean true turns it on, and it survives loadConfig', async () => {  assert.equal(CONNECTOR_PARITY_DEFAULTS.autoRestore, false);  assert.equal(connectorParitySettings({}).autoRestore, false);  assert.equal(connectorParitySettings({ connectorParity: { autoRestore: true } }).autoRestore, true);  for (const bad of ['true', 1, 'yes', null, {}, false]) assert.equal(connectorParitySettings({ connectorParity: { autoRestore: bad } }).autoRestore, false, `autoRestore ${String(bad)}`);  assert.equal(connectorParitySettings({ connectorParity: { autoRestore: true } }).enabled, true, 'a partial block keeps the other defaults');  const { loadConfig, saveConfig, CONFIG_FILE } = await import('../lib/config.mjs');  const { unlinkSync } = await import('node:fs');  try {    saveConfig({ connectorParity: { autoRestore: true } });    assert.equal(loadConfig().connectorParity.autoRestore, true);  } finally { try { unlinkSync(CONFIG_FILE); } catch { /* none */ } }});test('home settings: defaults routing true, pollSec 60, waitMaxMin 480; bad values fall back; they survive loadConfig', async () => {  assert.deepEqual(HOME_DEFAULTS, { routing: true, pollSec: 60, waitMaxMin: 480 });  assert.deepEqual(homeSettings({}), HOME_DEFAULTS);  assert.deepEqual(homeSettings(undefined), HOME_DEFAULTS);  assert.deepEqual(DEFAULTS.home, HOME_DEFAULTS);  assert.deepEqual(homeSettings({ home: 'nonsense' }), HOME_DEFAULTS);  assert.equal(homeSettings({ home: { routing: false } }).routing, false);  assert.equal(homeSettings({ home: { routing: 'false' } }).routing, true, 'only the boolean false switches routing off');  assert.deepEqual(homeSettings({ home: { pollSec: 5 } }), { routing: true, pollSec: 5, waitMaxMin: 480 }, 'a partial block keeps the other defaults');  assert.deepEqual(homeSettings({ home: { waitMaxMin: 30 } }), { routing: true, pollSec: 60, waitMaxMin: 30 });  for (const bad of [0, -1, 1.5, 601, '60', null, NaN, {}]) assert.equal(homeSettings({ home: { pollSec: bad } }).pollSec, 60, `pollSec ${String(bad)}`);  for (const bad of [0, -1, 2.5, 1441, '480', null, NaN]) assert.equal(homeSettings({ home: { waitMaxMin: bad } }).waitMaxMin, 480, `waitMaxMin ${String(bad)}`);  assert.equal(homeSettings({ home: { pollSec: 600, waitMaxMin: 1440 } }).pollSec, 600, 'the limits are inclusive');  const { loadConfig, saveConfig, CONFIG_FILE } = await import('../lib/config.mjs');  const { unlinkSync } = await import('node:fs');  try {    assert.deepEqual(loadConfig().home, HOME_DEFAULTS);    saveConfig({ home: { routing: false, pollSec: 'x', waitMaxMin: 10 } });    assert.deepEqual(loadConfig().home, { routing: false, pollSec: 60, waitMaxMin: 10 });  } finally { try { unlinkSync(CONFIG_FILE); } catch { /* none */ } }});
test('cli: config connectorParity.* saves into a nested block that keeps the other keys, and refuses bad values', () => {
  const w = cworld({ config: { remote: 'nas:backup/live', connectorParity: { staleDays: 3 } } });
  const file = join(w.stateDir, 'config.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(w.run(['config', 'connectorParity.enabled', 'false']).status, 0);
  assert.deepEqual(read().connectorParity, { staleDays: 3, enabled: false });
  assert.equal(read().remote, 'nas:backup/live');
  assert.equal(w.run(['config', 'connectorParity.staleDays', '14']).status, 0);
  assert.deepEqual(read().connectorParity, { staleDays: 14, enabled: false });
  assert.equal(w.run(['config', 'connectorParity.busUrls', 'https://a.example.test/mcp,https://b.example.test/mcp']).status, 0);
  assert.deepEqual(read().connectorParity.busUrls, ['https://a.example.test/mcp', 'https://b.example.test/mcp']);
  assert.equal(w.run(['config', 'connectorParity.busUrls', 'https://c.example.test/mcp', 'https://d.example.test/mcp']).status, 0, 'urls separated by spaces');
  assert.deepEqual(read().connectorParity.busUrls, ['https://c.example.test/mcp', 'https://d.example.test/mcp']);
  const before = readFileSync(file, 'utf8');
  for (const args of [['connectorParity.staleDays', '0'], ['connectorParity.staleDays', '91'], ['connectorParity.staleDays', 'soon'], ['connectorParity.busUrls', 'http://insecure.example.test/mcp'], ['connectorParity.busUrls', 'not-a-url']]) {
    assert.equal(w.run(['config', ...args]).status, 2, args.join(' '));
  }
  assert.equal(readFileSync(file, 'utf8'), before, 'a refused value changes nothing');
  assert.equal(w.run(['config', 'connectorParity.enabled', 'true']).status, 0);
  assert.equal(read().connectorParity.enabled, true);
});

test('cli: config connectorParity.enabled needs a value (leaving it out must not turn the check off); config.json is untouched', () => {
  const w = cworld({ config: { remote: 'nas:backup/live' } });
  const file = join(w.stateDir, 'config.json');
  const before = readFileSync(file, 'utf8');
  assert.equal(w.run(['config', 'connectorParity.enabled']).status, 2, 'no value');
  assert.equal(w.run(['config', 'connectorParity.enabled', 'maybe']).status, 2, 'not a boolean word');
  assert.equal(readFileSync(file, 'utf8'), before, 'a refused call changes nothing');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).connectorParity, undefined);
});

/* ------------------------------------------------------------------ 0.11.0: reconnectGate and the quiet comment keys */

test('connectorParity.reconnectGate: evidence by default; always is accepted (any case); anything else falls back', () => {
  assert.equal(connectorParitySettings({}).reconnectGate, 'evidence');
  assert.equal(connectorParitySettings({ connectorParity: { reconnectGate: 'always' } }).reconnectGate, 'always');
  assert.equal(connectorParitySettings({ connectorParity: { reconnectGate: ' Always ' } }).reconnectGate, 'always');
  for (const bad of ['never', '', 5, null, true]) assert.equal(connectorParitySettings({ connectorParity: { reconnectGate: bad } }).reconnectGate, 'evidence', String(bad));
});

test('comments.quietMaxPollMin and batchAheadMin: defaults 240 and 15, range checks, quiet ceiling never below maxPollMin', () => {
  assert.deepEqual(commentsSettings({}), { relay: true, pollMin: 10, maxPollMin: 60, quietMaxPollMin: 240, batchAheadMin: 15 });
  assert.deepEqual({ ...COMMENTS_DEFAULTS }, { relay: true, pollMin: 10, maxPollMin: 60, quietMaxPollMin: 240, batchAheadMin: 15 });
  assert.equal(commentsSettings({ comments: { quietMaxPollMin: 600 } }).quietMaxPollMin, 600);
  assert.equal(commentsSettings({ comments: { quietMaxPollMin: 30 } }).quietMaxPollMin, 60, 'never below maxPollMin');
  assert.equal(commentsSettings({ comments: { maxPollMin: 300 } }).quietMaxPollMin, 300);
  for (const bad of [0, 1441, 1.5, 'x', null]) assert.equal(commentsSettings({ comments: { quietMaxPollMin: bad } }).quietMaxPollMin, 240, `quiet ${bad}`);
  assert.equal(commentsSettings({ comments: { batchAheadMin: 0 } }).batchAheadMin, 0, '0 turns batching off');
  assert.equal(commentsSettings({ comments: { batchAheadMin: 240 } }).batchAheadMin, 240);
  for (const bad of [-1, 241, 2.5, '5', null]) assert.equal(commentsSettings({ comments: { batchAheadMin: bad } }).batchAheadMin, 15, `batch ${bad}`);
});

/* ------------------------------------------------------------------ 0.12.0: fixerHold */

test('fixerHold: defaults (on, 60 minutes); a partial block keeps the other default; bad values fall back', () => {
  assert.deepEqual(fixerHoldSettings({}), { enabled: true, minutes: 60 });
  assert.deepEqual({ ...FIXER_HOLD_DEFAULTS }, { enabled: true, minutes: 60 });
  assert.deepEqual(DEFAULTS.fixerHold, FIXER_HOLD_DEFAULTS);
  assert.deepEqual(fixerHoldSettings({ fixerHold: { enabled: false } }), { enabled: false, minutes: 60 });
  assert.equal(fixerHoldSettings({ fixerHold: { minutes: 1440 } }).minutes, 1440);
  assert.equal(fixerHoldSettings({ fixerHold: { enabled: 'false' } }).enabled, true, 'only the boolean false switches it off');
  for (const bad of [0, 1441, 1.5, 'x', '', null, -1]) assert.equal(fixerHoldSettings({ fixerHold: { minutes: bad } }).minutes, 60, String(bad));
  assert.deepEqual(fixerHoldSettings({ fixerHold: 'nonsense' }), { enabled: true, minutes: 60 });
});

test('cli: config fixerHold.enabled and fixerHold.minutes save a nested block, and refuse blank and non-numeric values', () => {
  const w = cworld({ config: { remote: 'nas:backup/live' } });
  const read = () => JSON.parse(readFileSync(join(w.stateDir, 'config.json'), 'utf8'));
  assert.equal(w.run(['config', 'fixerHold.enabled', 'false']).status, 0);
  assert.deepEqual(read().fixerHold, { enabled: false });
  assert.equal(w.run(['config', 'fixerHold.minutes', '90']).status, 0);
  assert.deepEqual(read().fixerHold, { enabled: false, minutes: 90 });
  assert.equal(w.run(['config', 'fixerHold.enabled', 'true']).status, 0);
  assert.equal(read().fixerHold.enabled, true);
  for (const args of [['fixerHold.minutes', '0'], ['fixerHold.minutes', '1441'], ['fixerHold.minutes', '1.5'], ['fixerHold.minutes', 'soon'], ['fixerHold.minutes', ''], ['fixerHold.minutes', ' '], ['fixerHold.minutes'], ['fixerHold.enabled'], ['fixerHold.enabled', 'maybe']]) {
    assert.equal(w.run(['config', ...args]).status, 2, args.join(' '));
  }
  assert.deepEqual(read().fixerHold, { enabled: true, minutes: 90 }, 'a refused value changes nothing');
});

test('rcTrim: off by default, 85000 rows; only the boolean true turns it on; rows 50000-99000; bad values fall back', () => {
  assert.deepEqual(rcTrimSettings({}), { enabled: false, rows: 85000, holdReconnect: true, trimAtQuit: false, idleStop: false });
  assert.equal(rcTrimSettings({ rcTrim: { idleStop: true } }).idleStop, true);
  assert.equal(rcTrimSettings({ rcTrim: { idleStop: 'true' } }).idleStop, false);
  assert.equal(rcTrimSettings({ rcTrim: { trimAtQuit: true } }).trimAtQuit, true);
  assert.equal(rcTrimSettings({ rcTrim: { trimAtQuit: 'true' } }).trimAtQuit, false);
  assert.equal(rcTrimSettings({ rcTrim: { holdReconnect: false } }).holdReconnect, false);
  assert.equal(rcTrimSettings({ rcTrim: { holdReconnect: 'false' } }).holdReconnect, true, 'only the boolean false switches it off');
  assert.deepEqual(DEFAULTS.rcTrim, RC_TRIM_DEFAULTS);
  assert.equal(rcTrimSettings({ rcTrim: { enabled: true } }).enabled, true);
  assert.equal(rcTrimSettings({ rcTrim: { enabled: 'true' } }).enabled, false, 'only the boolean true switches it on');
  assert.equal(rcTrimSettings({ rcTrim: { rows: 50000 } }).rows, 50000);
  assert.equal(rcTrimSettings({ rcTrim: { rows: 99000 } }).rows, 99000);
  for (const bad of [49999, 99001, 1.5, 'x', null, -1]) assert.equal(rcTrimSettings({ rcTrim: { rows: bad } }).rows, 85000, String(bad));
  assert.deepEqual(rcTrimSettings({ rcTrim: 'nonsense' }), { enabled: false, rows: 85000, holdReconnect: true, trimAtQuit: false, idleStop: false });
});

test('cli: config rcTrim.enabled and rcTrim.rows save a nested block and refuse bad values', () => {
  const w = cworld({ config: { remote: 'nas:backup/live' } });
  const read = () => JSON.parse(readFileSync(join(w.stateDir, 'config.json'), 'utf8'));
  assert.equal(w.run(['config', 'rcTrim.enabled', 'true']).status, 0);
  assert.deepEqual(read().rcTrim, { enabled: true });
  assert.equal(w.run(['config', 'rcTrim.rows', '70000']).status, 0);
  assert.deepEqual(read().rcTrim, { enabled: true, rows: 70000 });
  for (const args of [['rcTrim.rows', '49999'], ['rcTrim.rows', '99001'], ['rcTrim.rows', 'many'], ['rcTrim.rows', ''], ['rcTrim.enabled', 'maybe']]) assert.equal(w.run(['config', ...args]).status, 2, args.join(' '));
  assert.deepEqual(read().rcTrim, { enabled: true, rows: 70000 }, 'a refused value changes nothing');
  assert.equal(JSON.parse(w.run(['config']).stdout).rcTrim.rows, 70000);
  assert.equal(w.run(['config', 'rcTrim.holdReconnect', 'false']).status, 0);
  assert.deepEqual(read().rcTrim, { enabled: true, rows: 70000, holdReconnect: false });
  assert.equal(w.run(['config', 'rcTrim.holdReconnect', 'maybe']).status, 2);
  assert.equal(w.run(['config', 'rcTrim.trimAtQuit', 'true']).status, 0);
  assert.equal(read().rcTrim.trimAtQuit, true);
  assert.equal(w.run(['config', 'rcTrim.idleStop', 'true']).status, 0);
  assert.equal(read().rcTrim.idleStop, true);
});
