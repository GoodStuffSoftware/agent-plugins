/**
 * backup-alert.mjs: a failed backup alerts only when no push has succeeded for a while, then at most once a day.
 * Pure function over a temp file and an injected clock; nothing is shown and ~/.claude is never touched.
 */
import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordPushOutcome, backupAlertHours, BACKUP_ALERT_DEFAULT_HOURS } from '../lib/backup-alert.mjs';
import { notifyRoutine } from '../lib/sync.mjs';

const H = 3600000;
const T0 = Date.parse('2026-12-01T00:00:00Z');
const tmp = () => join(mkdtempSync(join(tmpdir(), 'ss-health-')), 'backup-health.json');

test('ten failed pushes with a success between each give no alert', () => {
  const file = tmp();
  let alerts = 0;
  let t = T0;
  recordPushOutcome({ file, ok: true, now: t });
  for (let i = 0; i < 10; i++) {
    t += 2 * H;
    if (recordPushOutcome({ file, ok: false, now: t }).alert) alerts++;
    t += 60000;
    recordPushOutcome({ file, ok: true, now: t });
  }
  assert.equal(alerts, 0);
});

test('many failures inside 24 h give no alert; 24 h without a success gives exactly one, then none until 24 h later', () => {
  const file = tmp();
  recordPushOutcome({ file, ok: true, now: T0 });
  let alerts = [];
  for (let h = 1; h <= 72; h++) if (recordPushOutcome({ file, ok: false, now: T0 + h * H }).alert) alerts.push(h);
  // first at 24 h; the next only 24 h after that alert (48 h would be 24 h later: allowed at exactly 48), then 72
  assert.deepEqual(alerts, [24, 48, 72]);
  const file2 = tmp();
  recordPushOutcome({ file: file2, ok: true, now: T0 });
  const hourly = [];
  for (let m = 0; m < 24 * 60; m += 10) if (recordPushOutcome({ file: file2, ok: false, now: T0 + 24 * H + m * 60000 }).alert) hourly.push(m);
  assert.deepEqual(hourly, [0], 'retries every 10 minutes for the 24 h after the threshold give one alert, not one per attempt');
});

test('a success resets the rule: the next 24 h gap alerts again', () => {
  const file = tmp();
  recordPushOutcome({ file, ok: true, now: T0 });
  assert.equal(recordPushOutcome({ file, ok: false, now: T0 + 25 * H }).alert, true);
  recordPushOutcome({ file, ok: true, now: T0 + 26 * H });
  assert.equal(recordPushOutcome({ file, ok: false, now: T0 + 27 * H }).alert, false);
  assert.equal(recordPushOutcome({ file, ok: false, now: T0 + 51 * H }).alert, true);
});

test('with no record the clock starts at the first outcome, or at the seed file (the last good push)', () => {
  const a = tmp();
  assert.equal(recordPushOutcome({ file: a, ok: false, now: T0 }).alert, false, 'a first-ever failure is not 24 h of failure');
  const b = tmp();
  const seed = join(mkdtempSync(join(tmpdir(), 'ss-seed-')), 'last-push.txt');
  writeFileSync(seed, new Date(T0 - 30 * H).toISOString());
  assert.equal(recordPushOutcome({ file: b, ok: false, now: T0, seedFile: seed }).alert, true, 'the last good push was 30 h ago');
});

test('the threshold is configurable and bad values fall back to 24 h', () => {
  const file = tmp();
  recordPushOutcome({ file, ok: true, now: T0 });
  assert.equal(recordPushOutcome({ file, ok: false, now: T0 + 3 * H, afterMs: 2 * H }).alert, true);
  assert.equal(backupAlertHours(6), 6);
  for (const bad of [0, -1, 'x', null, undefined, 9999]) assert.equal(backupAlertHours(bad), BACKUP_ALERT_DEFAULT_HOURS);
});

test('an unwritable record never throws and still answers', () => {
  const r = recordPushOutcome({ file: join(tmpdir(), 'ss-no\0bad', 'x.json'), ok: false, now: T0 });
  assert.equal(typeof r.alert, 'boolean');
});

test("notifyMode 'needs-you' shows no routine alert, like 'failures'", () => {
  let n = 0;
  const marker = join(mkdtempSync(join(tmpdir(), 'ss-marker-')), 'm');
  assert.equal(notifyRoutine('needs-you', 't', 'b', {}, { markerFile: marker, notifyFn: () => { n++; } }), false);
  assert.equal(n, 0);
});

test('a quiet run shows nothing, so it does not use up the daily alert', () => {
  const file = tmp();
  recordPushOutcome({ file, ok: true, now: T0 });
  const q = recordPushOutcome({ file, ok: false, now: T0 + 30 * H, quiet: true });
  assert.equal(q.alert, false);
  const real = recordPushOutcome({ file, ok: false, now: T0 + 31 * H });
  assert.equal(real.alert, true, 'the next real run still gets its alert');
});
