/**
 * notify.mjs - desktop notifications, best-effort and never fatal.
 *
 * A sync that fails silently is worse than one that fails loudly, so the sync
 * says what it is doing. But a missing notifier must never break a backup:
 * every path here swallows its own errors.
 *
 * On Windows the alert is sent by the user's ONE shared alert sender script
 * (config `alertSender`), run by winalert.mjs under the name in config `alertApp`.
 * Session-sync registers nothing and builds no toast itself: the shared tools
 * own the name, the icon and how an alert looks. Every Windows call leaves one
 * line in alerts.log (shown as which name, or not shown and why).
 */

import { spawn } from 'node:child_process';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { showAlert, appendLine, flushAlerts } from './winalert.mjs';

export { flushAlerts };

/** Where every Windows alert leaves one line: shown as which name, or not shown and why. */
export const ALERT_LOG = join(homedir(), '.claude', 'session-sync', 'alerts.log');
export const DEFAULT_ALERT_SENDER = join(homedir(), '.claude', 'tools', 'tell-me-when-alert.ps1');
export const DEFAULT_ALERT_APP = 'Session Sync';

let alertSender = DEFAULT_ALERT_SENDER;
let alertApp = DEFAULT_ALERT_APP;
/** Set once at startup from the config (`alertSender`, `alertApp`). Blank or non-text keeps the default. */
export function configureNotify({ alertSender: s, alertApp: a } = {}) {
  alertSender = typeof s === 'string' && s.trim() ? s.trim() : DEFAULT_ALERT_SENDER;
  alertApp = typeof a === 'string' && a.trim() ? a.trim().slice(0, 100) : DEFAULT_ALERT_APP;
}

/**
 * @param {string} title
 * @param {string} body
 * @param {{persist?: boolean, tag?: string}} opts
 *   persist - stay on screen until dismissed (macOS and Linux). Use for FAILURES and for
 *             "please wait" messages; a default toast vanishes in ~5s.
 *   tag     - kept for callers; the shared Windows sender decides how an alert looks.
 * @param {{platformFn?: Function, showFn?: Function, spawnFn?: Function, logFile?: string}} deps  test-only
 */
export function notify(title, body, { persist = false } = {}, { platformFn = platform, showFn = showAlert, spawnFn = spawn, logFile = ALERT_LOG } = {}) {
  try {
    const p = platformFn();
    if (p === 'win32') {
      // showAlert writes its own log line (shown as which name, or why not); the promise is only for tests.
      return showFn({ script: alertSender, app: alertApp, title, text: body, logFile });
    }
    if (p === 'darwin') { macToast(title, body, spawnFn); appendLine(logFile, `alert sent to osascript (the system gives no answer): ${String(title).slice(0, 70)}`); return; }
    linuxToast(title, body, persist, spawnFn);
    appendLine(logFile, `alert sent to notify-send (the system gives no answer): ${String(title).slice(0, 70)}`);
  } catch { /* notifications are never worth failing a sync over */ }
}

function macToast(title, body, spawnFn) {
  const esc = (s) => String(s).replace(/"/g, '\\"');
  detach('osascript', ['-e', `display notification "${esc(body)}" with title "${esc(title)}"`], spawnFn);
}

function linuxToast(title, body, persist, spawnFn) {
  const args = ['-a', 'Claude Session Sync'];
  if (persist) args.push('-u', 'critical');   // critical stays until dismissed
  detach('notify-send', [...args, title, body], spawnFn);
}

function detach(cmd, args, spawnFn = spawn) {
  const c = spawnFn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
  c.on('error', () => {});   // notifier missing (headless, no notify-send) - fine
  c.unref();
}
