/**
 * notify.mjs - desktop notifications, best-effort and never fatal.
 *
 * A sync that fails silently is worse than one that fails loudly, so the sync
 * says what it is doing. But a missing notifier must never break a backup:
 * every path here swallows its own errors.
 *
 * The Windows part (registering the sender in the real registry, showing the
 * alert) lives in winalert.mjs, which imports nothing from session-sync. This
 * file is the thin wrapper session-sync calls, plus the session-sync rules
 * around it: the display name, the icon copy, the marker, the alert log.
 */

import { spawn } from 'node:child_process';
import { homedir, platform } from 'node:os';
import { join, extname } from 'node:path';
import { existsSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { registerSender, showAlert, appendLine, REGISTER_TIMEOUT_MS as WIN_REGISTER_TIMEOUT_MS } from './winalert.mjs';

export const SENDER_ID = 'Claude.SessionSync';
export const DEFAULT_SENDER_NAME = 'Claude Session Sync';
/** Where every Windows alert leaves one line: shown as which name, or not shown and why. */
export const ALERT_LOG = join(homedir(), '.claude', 'session-sync', 'alerts.log');

let senderName = DEFAULT_SENDER_NAME;
/** Set once at startup from the config (`senderName`). Blank or non-text keeps the default. */
export function configureNotify({ senderName: n } = {}) {
  senderName = typeof n === 'string' && n.trim() ? n.trim().slice(0, 100) : DEFAULT_SENDER_NAME;
}

/**
 * @param {string} title
 * @param {string} body
 * @param {{persist?: boolean, urgent?: boolean, tag?: string}} opts
 *   urgent  - the user must act: shown as an urgent alert with one button on Windows (gets through over a full-screen app).
 *   persist - stay on screen until dismissed. Use for FAILURES and for
 *             "please wait" messages; a default toast vanishes in ~5s, which
 *             is too fast to read a "restoring, don't type yet" warning.
 *   tag     - reuse the same tag for the start and finish of one operation so
 *             the finish REPLACES the start instead of stacking two toasts.
 * @param {{platformFn?: Function, showFn?: Function, spawnFn?: Function, logFile?: string}} deps  test-only
 */
export function notify(title, body, { persist = false, urgent = false, tag = 'session-sync' } = {}, { platformFn = platform, showFn = showAlert, spawnFn = spawn, logFile = ALERT_LOG } = {}) {
  try {
    const p = platformFn();
    if (p === 'win32') {
      // The PowerShell child writes its own log line (shown as which name, or why not); this promise is only for tests.
      return showFn({ id: SENDER_ID, appName: senderName, title, text: body, tag, persist, urgent, logFile });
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

/**
 * Register a branded notification sender on Windows so alerts read
 * "Claude Session Sync" instead of "Windows PowerShell".
 * Reversible, no admin. Undo (writes the real registry, like the register):
 *   node -e "import('./lib/winalert.mjs').then(m => console.log(m.unregisterSender({ id: 'Claude.SessionSync' })))"
 *
 * Writes the REAL registry through the CIM class StdRegProv (see winalert.mjs
 * for why `HKCU:` from the app's own process is a private copy that Windows
 * never reads) and reports success only when the name read back there.
 *
 * DELIBERATELY SYNCHRONOUS (spawnSync), unlike every alert. This is a
 * rare setup step (the caller gates it behind its own marker file), so a
 * single blocking PowerShell call is a fair price for correctness.
 * Fire-and-forget was tried first and measurably failed: when the calling
 * process exits within milliseconds of spawning it (routine, since a
 * hook-triggered push hands off to a background worker and returns almost
 * immediately, see cli.mjs's spawnDetachedSelf) the non-detached
 * powershell.exe did not survive long enough to write the key.
 *
 * BOUNDED, because synchronous and unbounded is a session-start hazard: a
 * powershell.exe that hangs (AV intercepting a fresh launch, a prompt that
 * -ExecutionPolicy Bypass does not suppress) would block the hook until its own
 * timeout with zero backup happening. `timeout` caps that at REGISTER_TIMEOUT_MS;
 * on timeout spawnSync kills the child and the call is treated like any other
 * failure: not registered, alerts merely go out under PowerShell's name. The
 * caller also holds off retrying for an hour after a failure. Cosmetic
 * branding must never cost a backup.
 *
 * `spawnFn`/`platformFn` are test-only injection points.
 */
export const REGISTER_TIMEOUT_MS = WIN_REGISTER_TIMEOUT_MS;

/** @returns {{ok: boolean, reason: string}} */
export function registerWindowsSenderDetailed(displayName = DEFAULT_SENDER_NAME, iconPath = null, deps = {}) {
  return registerSender({ id: SENDER_ID, name: displayName, icon: iconPath }, deps);
}

export function registerWindowsSender(displayName = DEFAULT_SENDER_NAME, iconPath = null, deps = {}) {
  return registerWindowsSenderDetailed(displayName, iconPath, deps).ok;
}

// ---- the marker: what was registered, so a changed name or icon registers again ------------------------------------------

export const REGISTER_RETRY_MS = 60 * 60 * 1000;   // after a failed registration, wait this long before trying again

function iconSig(file) {
  try { const s = statSync(file); return `${s.size}:${Math.floor(s.mtimeMs)}`; } catch { return ''; }
}

/** What the marker must say for the current registration to count as up to date. */
export function senderWanted({ name, iconSource }) {
  return { id: SENDER_ID, name, icon: iconSource || '', iconSig: iconSource ? iconSig(iconSource) : '' };
}

/** Does this marker text (JSON) describe exactly `want`? The old marker was a bare timestamp, which never matches. */
export function markerMatches(text, want) {
  let m;
  try { m = JSON.parse(text); } catch { return null; }
  if (!m || typeof m !== 'object') return null;
  if (m.id !== want.id || m.name !== want.name || m.icon !== want.icon || m.iconSig !== want.iconSig) return null;
  return m;
}

/**
 * Make sure the sender is registered in the real registry with the wanted name and icon. Windows only. Never throws.
 * @param {{stateDir: string, markerFile: string, name?: string, iconSetting?: string, defaultIcon?: string}} o
 *   iconSetting - the config `senderIcon` (a file path; blank = the plugin's own icon)
 *   defaultIcon - the plugin's own icon file
 * @param {{platformFn?: Function, registerFn?: Function, now?: Function}} deps  test-only
 * @returns {{action: 'skipped'|'current'|'held'|'registered'|'failed', reason: string}}
 */
export function ensureSender({ stateDir, markerFile, name = senderName, iconSetting = '', defaultIcon = '' }, { platformFn = platform, registerFn = registerWindowsSenderDetailed, now = Date.now } = {}) {
  if (platformFn() !== 'win32') return { action: 'skipped', reason: 'not Windows' };
  try {
    const wantedName = String(name || '').trim() || DEFAULT_SENDER_NAME;
    const chosen = String(iconSetting || '').trim() || defaultIcon || '';
    const iconSource = chosen && existsSync(chosen) ? chosen : '';
    const want = senderWanted({ name: wantedName, iconSource });
    let text = null;
    try { text = readFileSync(markerFile, 'utf8'); } catch { /* no marker yet */ }
    const have = text == null ? null : markerMatches(text, want);
    if (have?.ok) return { action: 'current', reason: '' };
    if (have && !have.ok && now() - Date.parse(have.at) < REGISTER_RETRY_MS) return { action: 'held', reason: have.reason || 'the last try failed' };

    // The icon goes to a stable place in the state folder, never a plugin version folder or worktree that can be deleted.
    let icon = null;
    let iconNote = '';
    if (iconSource) {
      try {
        mkdirSync(stateDir, { recursive: true });
        icon = join(stateDir, `sender-icon${extname(iconSource) || '.ico'}`);
        copyFileSync(iconSource, icon);
      } catch (e) { icon = null; iconNote = ` (icon not copied: ${e?.message ?? e})`; }
    } else if (chosen) iconNote = ` (icon file ${chosen} not found)`;

    const r = registerFn(wantedName, icon);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(markerFile, JSON.stringify({ ...want, ok: r.ok, reason: r.reason || '', at: new Date(now()).toISOString(), storedIcon: icon || '' }));
    return r.ok ? { action: 'registered', reason: iconNote.trim() } : { action: 'failed', reason: `${r.reason}${iconNote}` };
  } catch (e) { return { action: 'failed', reason: String(e?.message ?? e) }; }
}
