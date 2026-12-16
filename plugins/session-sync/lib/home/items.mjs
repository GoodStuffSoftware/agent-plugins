/**
 * home/items.mjs - what is waiting for the session-sync home chat (0.6.0).
 *
 *   collectItems(ctx, {now, active, cfg}) -> [{kind, key, summary, needsUser}]   PURE: no claim, no write, no spawn
 *   fingerprint(items)                    -> 16 hex of sha256 over the sorted keys
 *
 * Each source has a read-only peek next to its take (artifacts.peek, connrestore.restorePeek, connectors.peekConnectorReport,
 * localentries.peekLocalEntryNotice, golive.peekGoLiveReport, restore-due.afterSwitchOpen) and shares its logic with the take; the
 * link question and the restart notice live in cli.mjs, so their pure halves are here (askDue, restartPending) and cli.mjs calls them.
 * `active` is the app's signed-in account (lower case), passed in so the whole collection stays synchronous.
 *
 * Kinds and keys: after-switch `after-switch:<switchMs>`, artifacts `artifact:<id>:<status>`, restore-connectors `restore:<acct8>:<names>`,
 * task-connectors `taskconn:<switchMs>:<taskId>` (0.9.1: `taskconn:<switchMs>:<taskId>:unconfirmed` while the new account's connector list has not settled), local-entry `localentry:<name>`, go-live `golive:<id>-<status>`, link-ask `linkask:<pairhash>`,
 * restart `restart:<acct8>`, session-report `sessrep:<sid>:<hash>`,
 * connector-link `connector-link:<acct8>:<name>` (0.8.0: a `connector-add-web` is waiting for a sign-in; needsUser; the link is read from accounts/web-adds.json by `home check`),
 * restore-connectors also for a NON-active account with a registered CLI profile (0.8.0; same key, plus `route: 'web'`),
 * comments-due `comments-due:<window>` (0.7.0: one window per comments.pollMin minutes while an artifact is due for a comment sweep, so the waiter exits `new`
 * once per window and `home ack` covers that window only; 0.9.7: none due means no item; 0.9.8: owned or not, every entry is swept).
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { loadConfig } from '../config.mjs';
import { accPath, loadState } from '../accounts/state.mjs';
import { listFolders, accountsOf, groupOf, pendingPairs } from '../accounts/folders.mjs';
import { lockfilePresent } from '../accounts/appstate.mjs';
import { afterSwitchOpen } from '../accounts/restore-due.mjs';
import { restorePeek, pluginCli } from '../accounts/connrestore.mjs';
import { readPostSwitch, digestLines } from '../accounts/afterswitch.mjs';
import { peekConnectorReport } from '../accounts/connectors.mjs';
import { peekLocalEntryNotice } from '../accounts/localentries.mjs';
import { peekGoLiveReport } from '../accounts/golive.mjs';
import { peek as peekArtifacts } from '../artifacts.mjs';
import { readReports } from './state.mjs';
import { readRegistry, dueEntries, windowOf, settingsOf } from './comments.mjs';
import { readProfiles, pendingLinks } from '../accounts/cliprofiles.mjs';

const lower = (s) => String(s ?? '').toLowerCase();
const h = (s, n = 16) => createHash('sha256').update(s).digest('hex').slice(0, n);
const DAY7 = 7 * 24 * 3600 * 1000;

/**
 * 0.11.0: what the home chat does with each item kind, in one place (`home run` prints it; the home skill's item table is checked against these keys).
 * `command`: the one plugin command to run (null: none, `<...>` marks a value from the item); `skill`: the skill to load only when needed; `app`: needs a tool only
 * the app's session has; `user`: goes to the user. Text is short on purpose: the skill holds the long form.
 */
export const ITEM_ACTIONS = Object.freeze({
  'after-switch': { command: 'accounts after-switch --apply --session <sid>', skill: 'after-switch', app: false, user: false, how: 'run the command and report its digest as it is; load the after-switch skill only when `next` is not empty' },
  artifacts: { command: 'artifacts pending --json', skill: 'share-artifacts', app: true, user: false, how: 'run the share-artifacts skill; an invited entry that needs the user\'s link goes to the user' },
  'restore-connectors': { command: 'accounts connectors --restore-plan', skill: 'restore-connectors', app: true, user: false, how: 'run the restore-connectors skill; with `route: "web"` run `accounts connector-add-web --all --to <account>` in the background' },
  'task-connectors': { command: 'accounts connectors --restore-plan', skill: 'restore-connectors', app: true, user: false, how: 'run the restore-connectors skill; a key ending in `:unconfirmed` needs no action (the next check re-judges it)' },
  'connector-link': { command: null, skill: 'restore-connectors', app: true, user: true, how: 'hand `item.link` to one background browser subagent; only a hard stop goes to the user' },
  'local-entry': { command: null, skill: null, app: false, user: true, how: 'tell the user in one line (type /mcp in a new session)' },
  'go-live': { command: null, skill: null, app: false, user: true, how: 'tell the user in one line (the text from `home check` has the wording)' },
  'link-ask': { command: 'accounts answer yes|no', skill: null, app: false, user: true, how: 'ask the user; answer only when they say so' },
  restart: { command: null, skill: null, app: false, user: true, how: 'tell the user in one line: Claude needs one restart' },
  'session-report': { command: 'home report --session <sid>', skill: 'restore-connectors', app: true, user: false, how: 'repair the named connectors in reconnect mode; hard stops go to the user' },
  'comments-due': { command: 'comments list', skill: null, app: true, user: false, how: 'run the comment sweep; say nothing unless a send failed' },
});

/** `ask-claim-<pairhash>-<YYYYMMDD>` hash of the pending pairs (cli.mjs claimAsk uses it too). */
export const askPairHash = (pend) => createHash('sha1').update(pend.join(',')).digest('hex').slice(0, 10);
export const askDayStamp = (now) => new Date(now).toISOString().slice(0, 10).replace(/-/g, '');

/** Is a link question due: some pending pair was asked fewer than 3 times and not within 7 days. Pure. */
export function askDue(state, pend, now) {
  return pend.some((k) => {
    const p = state.pairs?.[k];
    return (p?.askCount ?? 0) < 3 && (!p?.askedAt || now - Date.parse(p.askedAt) > DAY7);
  });
}

/** The accounts of `group` that joined a linked group and have no restart notice yet (a new org of a known account needs none). Read only. */
export function restartPending(ctx, state, group) {
  const known = new Set((state.group ?? []).map((k) => String(k).split('/')[0]));
  return [...new Set(group.filter((f) => !known.has(f.acct)).map((f) => f.acct))].filter((a) => !existsSync(accPath(ctx, `restart-notice-${a.slice(0, 8)}`)));
}

export function fingerprint(items) {
  return h(items.map((i) => i.key).sort().join('\n'));
}

function safe(fn, into) { try { fn(into); } catch { /* one source never blocks the rest */ } }

export function collectItems(ctx, o = {}) {
  const now = o.now ?? ctx.now();
  const cfg = o.cfg ?? loadConfig();
  const active = typeof o.active === 'string' ? o.active.toLowerCase() : null;
  const S = dirname(ctx.acc);
  const out = [];
  const add = (kind, key, summary, needsUser = false, extra = {}) => out.push({ kind, key, summary, needsUser, ...extra });
  const parity = cfg.connectorParity?.enabled !== false;

  if (parity) safe(() => {
    const sw = afterSwitchOpen(ctx.acc, now);
    if (!sw) return;
    // 0.11.0: the summary is the digest (afterswitch.mjs digestLines) of the waiter's report for this switch; the command is the one `--apply` line
    let summary = 'the post-switch check has not been run';
    try { const rep = readPostSwitch(ctx); if (rep && rep.sw === sw) summary = digestLines(rep).join(' '); } catch { /* the plain line */ }
    add('after-switch', `after-switch:${sw}`, summary, false, { command: `node "${pluginCli()}" accounts after-switch --apply` });
  });
  safe(() => {
    for (const e of peekArtifacts({ dir: join(S, 'artifact-queue'), stateDir: S, cfg, active, now })) {
      add('artifacts', `artifact:${e.id}:${e.status}`, `artifact "${e.title}" (${e.status === 'invited' ? 'to accept' : 'to send'})`, e.needsUser);
    }
  });
  if (parity) safe(() => {
    if (!active) return;
    const miss = restorePeek({ ctx, cfg, active });
    if (miss.length) add('restore-connectors', `restore:${active.slice(0, 8)}:${miss.map((m) => m.name).sort().join(',')}`, `account ${active.slice(0, 8)} is missing ${miss.length} connector(s): ${miss.map((m) => m.name).join(', ')}`);
  });
  // 0.8.0: an account other than the app's that has a registered CLI profile: its missing connectors are added over the CLI profile route (no ask: registering
  // the profile is the consent). Cached files only (the profile registry and the connector sets): no claude child is ever started here.
  if (parity) safe(() => {
    const seen = new Set();
    for (const p of readProfiles(ctx).profiles) {
      const acct = lower(p.acct);
      if (!acct || acct === active || seen.has(acct)) continue;
      seen.add(acct);
      const miss = restorePeek({ ctx, cfg, active: acct });
      if (miss.length) add('restore-connectors', `restore:${acct.slice(0, 8)}:${miss.map((m) => m.name).sort().join(',')}`, `account ${acct.slice(0, 8)} is missing ${miss.length} connector(s): ${miss.map((m) => m.name).join(', ')} (CLI profile route: run connector-add-web --all --to ${acct.slice(0, 8)})`, false, { route: 'web', account: acct.slice(0, 8) });
    }
  });
  // 0.8.0: a link add is waiting for a person's sign-in; the link itself is read from accounts/web-adds.json by `home check`, never put in the key
  safe(() => { for (const l of pendingLinks(ctx, now)) add('connector-link', `connector-link:${l.acct.slice(0, 8)}:${l.name}`, `connect ${l.name} for account ${l.acct.slice(0, 8)}: a sign-in link is waiting (the home hands it to the browser worker; only a hard stop goes to the user)`, true); });
  if (parity) safe(() => { for (const t of peekConnectorReport(ctx)) add('task-connectors', t.key, t.unconfirmed ? `scheduled task ${t.id} may use a connector missing on the new account (unconfirmed: the account's connector list has not settled yet; the next home check re-judges it)` : `scheduled task ${t.id} uses a connector missing on the new account`); });
  if (parity && cfg.connectorParity?.localEntries?.length) safe(() => { for (const e of peekLocalEntryNotice(ctx)) add('local-entry', `localentry:${e.name}`, `local connector ${e.name} needs a sign-in (type /mcp in a new session)`, true); });
  safe(() => { const g = peekGoLiveReport(ctx); if (g) add('go-live', `golive:${g.key}`, g.summary, g.status !== 'ok'); });
  safe(() => {
    if (!ctx.store || cfg.accountLink === 'off' || cfg.accountLink === 'auto') return;
    const accts = accountsOf(listFolders(ctx.store));
    if (accts.length < 2) return;
    const state = loadState(ctx);
    const pend = pendingPairs(state, accts);
    if (!pend.length || !askDue(state, pend, now)) return;
    if (existsSync(accPath(ctx, `ask-claim-${askPairHash(pend)}-${askDayStamp(now)}`))) return;
    add('link-ask', `linkask:${askPairHash(pend)}`, `ask the user whether to share conversations across ${accts.length} claude.ai accounts`, true);
  });
  safe(() => {
    if (!ctx.store || cfg.accountLink === 'off') return;
    const folders = listFolders(ctx.store);
    if (accountsOf(folders).length < 2) return;
    const state = loadState(ctx);
    if (!state.linked || !lockfilePresent(ctx)) return;
    const group = groupOf(state, folders);
    if (group.length < 2) return;
    for (const a of restartPending(ctx, state, group)) add('restart', `restart:${a.slice(0, 8)}`, `account ${a.slice(0, 8)} joined the linked accounts: Claude needs one restart`, true);
  });
  safe(() => {
    for (const r of readReports(ctx)) {
      const lists = [r.needsAuth ?? [], r.failed ?? [], r.missing ?? []];
      const names = [...new Set(lists.flat())];
      if (!names.length) continue;
      add('session-report', `sessrep:${r.sid}:${h(JSON.stringify(lists), 8)}`, `session ${r.title ? `"${r.title}"` : r.sid.slice(0, 8)} still lacks connectors: ${names.join(', ')}`, (r.needsAuth ?? []).length > 0);
    }
  });
  safe(() => {
    const reg = readRegistry(ctx);
    const due = dueEntries(reg, now, cfg, active);
    if (due.length) add('comments-due', `comments-due:${windowOf(now, settingsOf(cfg).pollMin)}`, `${due.length} artifact${due.length === 1 ? '' : 's'} due for a comment sweep`);
  });
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
