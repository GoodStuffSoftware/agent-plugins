/**
 * fixtures/applog.mjs - a fixture folder for the desktop app's main.log (the post-switch connector gate reads it).
 *
 * The folder is always created INSIDE the test sandbox (SESSION_SYNC_TEST_SANDBOX, made by sandbox-env.mjs), and `logDirIn` throws when a path is
 * anywhere else, so a test can never hand the gate the real %LOCALAPPDATA%/Claude/logs. The line shapes are copied from real main.log lines with the
 * times, ids and stack text replaced; the log's wall clock is the local zone, like the app's.
 */

import { mkdtempSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

const pad = (n, w = 2) => String(n).padStart(w, '0');

/** An epoch ms as the log's wall time `YYYY-MM-DD HH:MM:SS` in the local zone (or `zone`, an IANA name). */
export function wall(ms, zone) {
  if (!zone) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms));
  const g = (t) => parts.find((p) => p.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}:${g('second')}`;
}

/** The sandbox root; throws when a test runs without the preload. */
export function sandboxRoot() {
  const s = process.env.SESSION_SYNC_TEST_SANDBOX;
  if (!s) throw new Error('SESSION_SYNC_TEST_SANDBOX is not set: run the test with --import ./test/sandbox-env.mjs');
  return resolve(s);
}

/** `dir` when it is inside the sandbox, else throws (the guard every new test relies on). */
export function logDirIn(dir) {
  const root = sandboxRoot();
  const abs = resolve(dir);
  if (abs !== root && !abs.startsWith(root + sep)) throw new Error(`log folder ${abs} is outside the test sandbox ${root}`);
  return abs;
}

/** A new empty log folder inside the sandbox. */
export function makeLogDir(label = 'applog') {
  const base = join(sandboxRoot(), 'applogs');
  mkdirSync(base, { recursive: true });
  return logDirIn(mkdtempSync(join(base, `${label}-`)));
}

/* ------------------------------------------------------------------ line shapes (real formats, invented content) */

/** Any `[CCD]` line that is not a failure (the gate counts these as proof that the log is alive). */
export const ccdLine = (ms, text = 'LocalSessions.replaceRemoteMcpServers: sessionId=local_00000000-0000-4000-8000-000000000001, serverCount=9', zone) => `${wall(ms, zone)} [info] [CCD] ${text}`;
/** The local server manager's connect failure (one line; the real one carries a long stack after the reason). */
export const failedToConnect = (ms, server, why = 'Connection closed', zone) => `${wall(ms, zone)} [error] [LocalMcpServerManager] Failed to connect to ${server}: ${why} { code: 'CONNECTION_CLOSED', data: undefined, name: 'SdkError', stack: 'SdkError: ${why}\\n    at X._onclose (C:\\\\app\\\\x.js:1:1)' }`;
export const retryFailed = (ms, server, why = 'Connection closed', zone) => `${wall(ms, zone)} [error] [CCD] mcpRetryConnection: "${server}" failed: ${why}`;
export const reconnectFailed = (ms, server, why = 'Connection closed', zone) => `${wall(ms, zone)} [error] [CCD] mcpReconnect: "${server}" failed: ${why}`;
export const agentReconnectError = (ms, server, zone) => `${wall(ms, zone)} [info] [CCD] agent reconnect of "${server}" -> error`;
export const agentReconnectOk = (ms, server, zone) => `${wall(ms, zone)} [info] [CCD] agent reconnect of "${server}" -> ok`;
/** The app's partial-set announcement (the real line has an em dash between "failed" and "announcing"; the gate matches the part before it). */
export const partialSet = (ms, zone) => `${wall(ms, zone)} [info] [localMcpBridge] ensureAllConfiguredConnected failed - announcing partial/empty set { error: 'Error: ensureAllConfiguredConnected timed out after 10000ms' }`;
export const noise = (ms, zone) => `${wall(ms, zone)} [info] [Stop hook] Query completed for session local_00000000-0000-4000-8000-000000000002`;

/** Write `main.log` (and optionally `main1.log`) from line lists; lines are written in the order given (oldest first). */
export function writeLog(dir, lines, { name = 'main.log' } = {}) {
  writeFileSync(join(logDirIn(dir), name), lines.join('\n') + (lines.length ? '\n' : ''));
}
export function appendLog(dir, lines, { name = 'main.log' } = {}) {
  appendFileSync(join(logDirIn(dir), name), lines.join('\n') + '\n');
}
