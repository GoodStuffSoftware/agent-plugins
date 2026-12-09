/**
 * webadd.mjs - 0.5.25: the `claude mcp add --web` route for restoring connectors, guarded by account.
 *
 * `claude mcp add --web <name> <url>` adds a connector to the claude.ai account the CLI is signed in to (docs: code.claude.com/docs/en/mcp, "Add a
 * connector from your terminal"). It has no account or org option. The CLI's own login can differ from the desktop app's (measured 2026-12-03: it did),
 * and then a --web add would land on the wrong account. So the route is offered only when `claude auth status --json` says the CLI's org is the
 * target account's org.
 *
 * Only email, orgId and authMethod are read from `auth status`; nothing else is kept, stored or printed. The commands run hidden with piped stdio
 * (stdin too, and BROWSER=none; the docs say the CLI usually opens a browser, so whether piped stdio stops that is NOT verified against the real CLI). The link is handed to the caller; this module never opens it.
 * `claude mcp login`, `mcp get`, `auth login` and `auth logout` are never run. The binary is found like local entries do (SESSION_SYNC_CLAUDE overrides).
 */

import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { claudeCommand, runClaude, SAFE_ARG, SAFE_SHIM } from './localentries.mjs';
import { readSets, ownOrgOf } from './connsets.mjs';
import { readProfiles } from './cliprofiles.mjs';

export const WEB_TIMEOUT_MS = 11 * 60 * 1000;   // the CLI itself polls up to 10 minutes
const id8 = (s) => (s ? String(s).slice(0, 8) : null);
const lower = (s) => String(s ?? '').toLowerCase();

/** The CLI's own account: { ok, email, orgId, authMethod } or { ok:false, error }. Nothing else from the output is kept. */
export async function cliAccount(o = {}) {
  const r = await runClaude(['auth', 'status', '--json'], { claude: o.claude, claudePath: o.claudePath, timeoutMs: o.timeoutMs ?? 15000, configDir: o.configDir });
  if (!r.ok) return { ok: false, error: r.error ?? (r.status !== null ? `exit ${r.status}` : 'no answer') };
  let j;
  try { j = JSON.parse(r.stdout); } catch { return { ok: false, error: 'the answer was not JSON' }; }
  if (!j || typeof j !== 'object') return { ok: false, error: 'the answer was not an object' };
  if (j.loggedIn === false) return { ok: false, error: 'the claude CLI is not signed in' };
  const str = (v) => (typeof v === 'string' && v ? v.slice(0, 200) : null);
  return { ok: true, email: str(j.email), orgId: str(j.orgId), authMethod: str(j.authMethod) };
}

/**
 * The `web` object of the restore plan: { available, cliEmail, cliOrg (8 characters), reason }. available only when the CLI's org is the target's org.
 * target = { org (the target account's org, 8 or more characters, or null), email, acct }; o.cli = an already read cliAccount() result.
 */
export async function webRoute(target = {}, o = {}) {
  const def = await webRouteOne(target, o);
  if (def.available) return { ...def, profile: null };
  // 0.8.0: the default CLI is not the target: try the registered CLI profiles (CLAUDE_CONFIG_DIR folders) that belong to it, live (auth status in that folder)
  // identity: the profile must be registered for this very account (acct) and carry the registered email; an org-only match is never enough (another member of the same org)
  const want = (p) => !!(target.acct && p.acct && p.email && lower(p.acct).slice(0, 8) === lower(target.acct).slice(0, 8));
  let note = '';
  for (const p of (o.profiles ?? []).filter(want)) {
    const r = await webRouteOne(target, { ...o, cli: undefined, configDir: p.dir });
    if (r.available && r.cliEmail && lower(r.cliEmail) === lower(p.email)) return { ...r, profile: p.dir, reason: `CLI profile ${p.dir}: ${r.reason}` };
    note = r.available ? `; CLI profile ${p.dir}: signed in as ${r.cliEmail ?? 'another login'}, not the registered ${p.email}, so a --web add would land on another account` : `; CLI profile ${p.dir}: ${r.reason}`;
  }
  return { ...def, profile: null, reason: def.reason + note };
}

async function webRouteOne(target, o) {
  const cli = o.cli ?? await cliAccount(o);
  const base = { available: false, cliEmail: null, cliOrg: null, reason: '' };
  if (!cli.ok) return { ...base, reason: `the claude CLI's account could not be read (${cli.error}); use the pane route` };
  const out = { ...base, cliEmail: cli.email ?? null, cliOrg: id8(cli.orgId) };
  if (!target.org) return { ...out, reason: 'the target account\'s org is not known, so a link add cannot be checked against it' };
  if (!cli.orgId) return { ...out, reason: 'the claude CLI did not report an org, so a link add cannot be checked' };
  if (cli.authMethod && lower(cli.authMethod) !== 'claude.ai') return { ...out, reason: `the claude CLI login is not a claude.ai sign-in (${cli.authMethod}), so connectors would not load there` };
  if (target.email && cli.email && lower(cli.email) !== lower(target.email)) {
    return { ...out, reason: `the claude CLI is signed in as ${cli.email} (org ${id8(cli.orgId)}), not as the target account (${target.email}), so a --web add would land on that other account` };
  }
  if (lower(cli.orgId).slice(0, 8) !== lower(target.org).slice(0, 8)) {
    return { ...out, reason: `the claude CLI is signed in as ${cli.email ?? 'another account'} (org ${id8(cli.orgId)}), not as the target account${target.email ? ` (${target.email})` : ''}, so a --web add would land on that other account` };
  }
  return { ...out, available: true, reason: `the claude CLI is signed in as the target account${cli.email ? ` (${cli.email})` : ''}` };
}

/** The `web` object for an account id (its org from the captured set, else the app's own folder) for `ready` and `status`. Never throws. */
export async function webForAccount(ctx, acct, o = {}) {
  let org = null;
  try { org = ownOrgOf(ctx, lower(acct)) ?? (readSets(ctx).accounts[lower(acct)]?.org); } catch { org = null; }
  let profiles = [];
  try { profiles = readProfiles(ctx).profiles; } catch { profiles = []; }
  try { return await webRoute({ org, email: o.email ?? null, acct: id8(acct) }, { ...o, profiles }); } catch (e) { return { available: false, cliEmail: null, cliOrg: null, profile: null, reason: `not checked: ${String(e?.message ?? e).slice(0, 100)}` }; }
}

/** One line for `accounts ready` and `accounts status`. */
export const webLine = (w) => `link adds (claude mcp add --web): ${w.available ? (w.profile ? 'available through a CLI profile' : 'available') : 'not available'} (${w.reason})`;

/** The https url of an item when it is usable for a link add: https, no user info, no fragment. null otherwise. */
export function usableUrl(u) {
  try {
    const x = new URL(String(u ?? ''));
    if (x.protocol !== 'https:' || x.username || x.password || x.hash || !x.hostname) return null;
    return x.href;
  } catch { return null; }
}

/** The first https link in command output (ANSI codes removed, trailing punctuation trimmed), or null. */
export function firstLink(text) {
  const m = /https:\/\/[^\s"'<>\x00-\x1f]+/.exec(String(text).replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''));
  return m ? m[0].replace(/[.,;:)\]}]+$/, '') : null;
}

/**
 * Pick the plan item to add: it must be in the current restore plan (missing), with a usable https url, and the route must be available.
 * @returns {{ok:true, name, url} | {ok:false, error}}
 */
export function pickItem(plan, web, name) {
  if (!web?.available) return { ok: false, error: `link adds are not available: ${web?.reason ?? 'unknown'}` };
  const it = (plan?.items ?? []).find((x) => lower(x.name) === lower(name));
  if (!it) return { ok: false, error: `"${name}" is not missing from the restore plan (accounts connectors --restore-plan)` };
  const url = usableUrl(it.url);
  if (!url) return { ok: false, error: `"${name}" has no usable https url in the plan; add it in the browser pane instead` };
  return { ok: true, name: it.name, url };
}

/**
 * `claude mcp add --web <name> <url>`, all stdio piped, hidden. onLink(url) is called once, as soon as the first https link appears. Resolves when the
 * child ends: { outcome: 'connected' | 'exited-after-link' | 'timed-out' | 'failed', link, status, error }. Never rejects, never opens the link.
 * 'connected' = exit 0 and the output says connected; 'exited-after-link' = exit 0 with a link and no such word (the CLI did not wait: finish at the link).
 */
export function addWeb({ name, url }, o = {}) {
  return new Promise((resolve) => {
    const c = claudeCommand({ claude: o.claude, claudePath: o.claudePath });
    const done0 = { outcome: 'failed', link: null, status: null, error: null };
    if (!c) return resolve({ ...done0, error: 'no claude command (SESSION_SYNC_CLAUDE is empty)' });
    const args = ['mcp', 'add', '--web', name, url];
    let argv = [...c.pre, ...args];
    // BROWSER=none: best effort so a CLI that honours it does not launch a browser; the docs say --web usually opens one, so this is not verified against the real CLI.
    const opts = { windowsHide: true, cwd: o.cwd ?? homedir(), stdio: ['pipe', 'pipe', 'pipe'], env: { ...(o.env ?? process.env), ...(o.configDir ? { CLAUDE_CONFIG_DIR: String(o.configDir) } : {}), BROWSER: 'none' } };
    if (c.shim) {
      if (!SAFE_SHIM.test(c.shim) || args.some((a) => !SAFE_ARG.test(a))) return resolve({ ...done0, error: 'refused: the claude shim path or an argument holds a character that is not safe for cmd.exe' });
      argv = ['/d', '/s', '/c', `"${[c.shim, ...args].map((a) => `"${a}"`).join(' ')}"`];
      opts.windowsVerbatimArguments = true;
    }
    let child; let text = ''; let link = null; let done = false; let timer = null; let timedOut = false;
    const end = (r) => {
      if (done) return; done = true; clearTimeout(timer);
      const said = /\b(?:now |already )?connected\b/i.test(text.replace(/\bnot (?:yet )?connected\b/gi, ''));
      const stopped = /stopped waiting|timed out|did not (?:finish|complete)/i.test(text);
      const outcome = (r.timedOut || stopped) ? 'timed-out' : r.status === 0 ? (said ? 'connected' : link ? 'exited-after-link' : 'failed') : 'failed';
      resolve({ ...done0, link, outcome, status: r.status ?? null, error: r.error ?? (outcome === 'failed' ? (r.status === 0 ? 'ended with no link and no sign of a connection' : `exit ${r.status}`) : null) });
    };
    const take = (d) => {
      if (text.length < 200_000) text += d;
      if (!link) { link = firstLink(text); if (link) { try { o.onLink?.(link); } catch { /* the caller's problem */ } } }
    };
    try { child = spawn(c.cmd, argv, opts); } catch (e) { return resolve({ ...done0, error: String(e?.message ?? e).slice(0, 160) }); }
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.stdin.on('error', () => { /* the child closed its input */ });
    child.on('error', (e) => end({ error: String(e?.message ?? e).slice(0, 160) }));
    child.on('close', (code) => end({ status: code, timedOut }));
    timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch { /* gone */ } end({ timedOut: true }); }, o.timeoutMs ?? WEB_TIMEOUT_MS);
    timer.unref?.();
  });
}
