/**
 * winalert.mjs - Windows desktop alerts through the user's ONE shared alert sender.
 *
 * SELF-CONTAINED ON PURPOSE: node built-ins only, no import from the rest of
 * session-sync. This module does not build toasts, register names or copy icons:
 * a shared sender script does all of that (how an alert looks, which name it is
 * sent under, the fallback). Here we only run it and record what happened.
 *
 * The script is called as
 *   powershell.exe -NoProfile -NonInteractive -File <script> "<text>" -App "<name>" -Title "<title>"
 * with an argument array (no shell string) and prints
 *   "shown (as <name>)"        and exits 0   -> shown
 *   "not shown: <reasons>"     and exits 1   -> not shown
 * Anything else counts as not shown, with the reason. If the script file does not
 * exist (a machine without the shared sender) nothing is sent: "not shown: shared
 * sender not installed".
 *
 * Exports:
 *   showAlert({ script, app, title, text, logFile }, deps) -> Promise<{ shown, as, reason }>
 *   appendLine(file, line)                                 one log line, trimmed when big, never throws
 *   flushAlerts()                                          resolves when every alert started so far has ended (call before process.exit)
 *   SHOW_TIMEOUT_MS, NOT_INSTALLED
 */

import { spawn } from 'node:child_process';
import { appendFileSync, statSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { platform } from 'node:os';

export const SHOW_TIMEOUT_MS = 15000;
const pending = new Set();
/** Resolves when every alert started so far has ended (bounded by the 15 s limit each). A CLI that exits right after notify() awaits this first. */
export async function flushAlerts() { await Promise.allSettled([...pending]); }

export const NOT_INSTALLED = 'shared sender not installed';

/** The argv for powershell.exe: an array, so no quoting of text or title is ever needed. */
export function senderArgs({ script, app, title, text }) {
  return ['-NoProfile', '-NonInteractive', '-File', String(script), String(text), '-App', String(app), '-Title', String(title)];
}

/**
 * Show one alert through the shared sender. Never throws and never rejects; the
 * returned promise resolves when the sender ends (callers may ignore it). Writes
 * one line to `logFile` (when given): shown as which name, or not shown and why.
 * @param {{script: string, app: string, title: string, text: string, logFile?: string}} a
 * @param {{spawnFn?: Function, platformFn?: Function, existsFn?: Function, timeoutMs?: number}} deps  test-only injection points
 * @returns {Promise<{shown: boolean, as: string|null, reason: string}>}
 */
export function showAlert(a, deps) {
  const p = showAlertImpl(a, deps);
  pending.add(p);
  p.finally(() => pending.delete(p));
  return p;
}

function showAlertImpl({ script, app, title, text, logFile = '' }, { spawnFn = spawn, platformFn = platform, existsFn = existsSync, timeoutMs = SHOW_TIMEOUT_MS } = {}) {
  const short = String(title).slice(0, 70);
  const finish = (r) => {
    if (logFile) appendLine(logFile, r.shown ? `alert shown (as ${r.as}): ${short}` : `alert NOT shown (${r.reason}): ${short}`);
    return r;
  };
  const fail = (reason) => Promise.resolve(finish({ shown: false, as: null, reason }));
  if (platformFn() !== 'win32') return Promise.resolve({ shown: false, as: null, reason: 'not Windows' });
  try {
    if (!script || !existsFn(script)) return fail(NOT_INSTALLED);
    // Not detached: a detached powershell.exe ignores windowsHide and shows a console.
    const c = spawnFn('powershell.exe', senderArgs({ script, app, title, text }), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    return new Promise((resolve) => {
      let out = ''; let err = '';
      let done = false;
      const end = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(finish(r)); } };
      // not unref'd: this timer is what settles the promise when the child never closes, and it must keep the loop alive until then
      const timer = setTimeout(() => { try { c.kill?.(); } catch { /* gone */ } end({ shown: false, as: null, reason: 'timed out' }); }, timeoutMs);
      c.stdout?.on?.('data', (d) => { out += d; });
      c.stderr?.on?.('data', (d) => { if (err.length < 2000) err += d; });
      c.on?.('error', (e) => end({ shown: false, as: null, reason: `could not start PowerShell: ${e?.message ?? e}` }));
      c.on?.('close', (code) => end(parseSenderResult(out, code, err)));
      c.unref?.();
    });
  } catch (e) { return fail(`could not start PowerShell: ${e?.message ?? e}`); }
}

/** stdout + exit code of the shared sender -> { shown, as, reason }. Only the documented pair counts as an answer. */
export function parseSenderResult(out, code, stderr = '') {
  const text = String(out ?? '').trim();
  const shown = /^shown \(as (.+)\)\s*$/m.exec(text);
  if (code === 0 && shown) return { shown: true, as: shown[1].trim(), reason: '' };
  const e = String(stderr ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean)?.slice(0, 200);
  const withErr = (r) => (e ? `${r} (stderr: ${e})` : r);

  const not = /^not shown: (.*)$/m.exec(text);
  if (code === 1 && not) return { shown: false, as: null, reason: withErr(not[1].trim().slice(0, 300)) };
  const first = text.split(/\r?\n/)[0].slice(0, 200);
  return { shown: false, as: null, reason: withErr(`unexpected answer from the shared sender (exit ${code}${first ? `: ${first}` : ''})`) };
}

/** One line to a small log, trimmed to its newest ~100 KB when it passes 200 KB. Never throws. */
export function appendLine(file, line, { now = () => new Date() } = {}) {
  try {
    try {
      if (statSync(file).size > 200 * 1024) {
        const t = readFileSync(file, 'utf8');
        writeFileSync(file, t.slice(t.length - 100 * 1024).replace(/^[^\n]*\n/, ''));
      }
    } catch { /* no file yet */ }
    appendFileSync(file, `${now().toISOString()}  ${line}\n`);
  } catch { /* a log line is never worth a failure */ }
}
