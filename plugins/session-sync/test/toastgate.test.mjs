/**
 * notifyMode 'needs-you' gates the alerts: the accountsToast and connectorToast paths
 * (lib/toastgate.mjs, used by lib/cli.mjs) and the progress notices (lib/accounts/progress.mjs).
 * Injected functions only: no alert, no PowerShell, nothing real is shown.
 */
import './sandbox-env.mjs';   // must stay the first import (guard: sandbox.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeToasts } from '../lib/toastgate.mjs';
import { createProgressUi } from '../lib/accounts/progress.mjs';

function toasts(cfg) {
  const sent = [];
  const t = makeToasts(() => cfg, (title, body, o) => sent.push({ title, body, o }));
  return { ...t, sent };
}

test('needs-you: accountsToast sends what needs the user and drops the routine ones', () => {
  const t = toasts({ notifications: true, notifyMode: 'needs-you' });
  t.accountsToast('Done', 'all synced');
  assert.equal(t.sent.length, 0, 'a routine toast is dropped');
  t.accountsToast('Restart Claude', 'restart please', { needsUser: true });
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].title, 'Restart Claude');
  assert.equal(t.sent[0].o.tag, 'accounts');
});

test('other modes: accountsToast keeps its rules', () => {
  const all = toasts({ notifications: true, notifyMode: 'all' });
  all.accountsToast('Done', 'x');
  all.accountsToast('Restart', 'x', { needsUser: true });
  assert.equal(all.sent.length, 2, 'all: both go out');
  const fail = toasts({ notifications: true, notifyMode: 'failures' });
  fail.accountsToast('Restart', 'x', { needsUser: true });
  assert.equal(fail.sent.length, 0, 'failures: a "done" toast stays off');
});

test('notifications:false silences both toast paths in every mode', () => {
  for (const notifyMode of ['all', 'needs-you']) {
    const t = toasts({ notifications: false, notifyMode });
    t.accountsToast('Restart', 'x', { needsUser: true });
    t.connectorToast('Connector', 'x');
    assert.equal(t.sent.length, 0, notifyMode);
  }
});

test('needs-you: connectorToast always goes out (a connector alert needs the user), persistent', () => {
  const t = toasts({ notifications: true, notifyMode: 'needs-you' });
  t.connectorToast('Connector down', 'sign in again');
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].o.persist, true);
  assert.equal(t.sent[0].o.tag, 'connectors');
});

test('needs-you: the progress start and an all-well end are not sent; a failed end is', () => {
  const sent = [];
  const mk = (routineQuiet) => createProgressUi({ platform: 'linux', env: {}, routineQuiet, notifyFn: (t, b, o) => sent.push({ t, b, o }) });
  const quiet = mk(true);
  quiet.start({});
  quiet.end({ status: 'ok' });
  assert.equal(sent.length, 0, 'routine ones stay quiet');
  quiet.end({ status: 'failed', headline: 'It failed' });
  assert.equal(sent.length, 1, 'a failed end goes out');
  assert.equal(sent[0].b, 'It failed');
  assert.equal(sent[0].o.persist, true);
  sent.length = 0;
  const loud = mk(false);
  loud.start({});
  loud.end({ status: 'ok' });
  assert.equal(sent.length, 2, 'without needs-you both routine notices go out');
});
