/**
 * connrestore.mjs - 0.5.22 automatic connector restore: the wake, the due rule and the saved answers.
 *
 * After a switch the signed-in account may lack connectors the other account has (connsets.mjs). The `restore-connectors` skill adds them in the
 * app's browser pane; this module makes the plugin ask for that by itself, the way the artifact share does (artifacts.mjs `wake`):
 *
 *   restoreWake  (UserPromptSubmit, `artifact-hook.mjs restore`)  when the app's account has a restore plan this session can act on, ONE interactive
 *                                                                 session per account per 30 minutes gets a one-time instruction to run the skill.
 *   saved answers (`accounts connector-approve`)                  `accounts.<acct>.restore` in accounts/connector-sets.json: approvedAt, standing,
 *                                                                 orgName, providers, and the per-item wake counters. state.json and
 *                                                                 switch-history.json are only read (switch-history.json) or not touched.
 *
 * Per item wake budget (the artifacts rule): each instruction counts against every item it names; the next wake for an item waits 30 min, 1 h, 2 h;
 * after MAX_WAKES (4) the item is parked and waits for the user. An item revives (counters reset) when the account's captured set changes or a
 * newer switch to the account is recorded.
 *
 * Cheap on purpose: with every account level (the common case) a prompt costs one read of connector-sets.json and one of connector-waivers.json.
 * Names are printed, never URLs or ids; no token, header or credential is read.
 */

import { mkdirSync, closeSync, openSync, statSync, utimesSync, unlinkSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { accPath } from './state.mjs';
import { withSetsLock, readSets, writeSets, readWaivers, diffSets, connectorKey, restoreInfo, normRestore, resolveWaiverAccount } from './connsets.mjs';
import { switchHistory } from './rclinks.mjs';
import { dueKey, writeRestoreQuiet } from './restore-due.mjs';
import { CLAIM_MS, QUEUE_DIR, MAX_WAKES, isParked, inBackoff, takeClaim, readShareState, emailOf, activeAccount } from '../artifacts.mjs';

/** A session the app does not list as interactive is not asked again for this long (the artifacts rule). */
const NOINT_MS = 5 * 60 * 1000;
const lower = (s) => (typeof s === 'string' ? s.toLowerCase() : '');
const h16 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const claimPath = (ctx, acct) => accPath(ctx, `restore-claim-${h16(lower(acct))}`);

/* ------------------------------------------------------------------ saved answers */

const PROVIDER_RE = /^[a-z][a-z0-9-]{0,30}$/;
const EMAIL_RE = /^[^\s@,;<>()"']{1,100}@[^\s@,;<>()"']{1,100}\.[^\s@,;<>()"']{2,40}$/;
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]/;

/** `google=me@example.test` to {provider, email}; throws a plain sentence on anything else. */
export function parseProvider(text) {
  const s = String(text ?? '');
  const i = s.indexOf('=');
  const provider = i > 0 ? s.slice(0, i).trim().toLowerCase() : '';
  const email = i > 0 ? s.slice(i + 1).trim() : '';
  if (!PROVIDER_RE.test(provider)) throw new Error(`--provider needs <name>=<email> with a lower-case name (letters, digits, dashes), got "${s.slice(0, 40)}"`);
  if (!EMAIL_RE.test(email)) throw new Error(`--provider ${provider}: "${email.slice(0, 40)}" is not an email address`);
  return { provider, email };
}

/** An org name as typed (or the word "single"); throws on empty, too long or control characters. */
export function parseOrgName(text) {
  const s = String(text ?? '').trim();
  if (!s) throw new Error('--org-name needs a name (or the word "single" when the account has one org)');
  if (s.length > 80) throw new Error('--org-name is longer than 80 characters');
  if (CTRL_RE.test(s)) throw new Error('--org-name holds a control character');
  return s;
}

/** The target account for a command: a full id or a prefix from `--account`, else the app's signed-in account. Throws when it cannot be told or has no captured set. */
function targetOf(ctx, account, sets, signedIn) {
  const full = account === undefined || account === null ? lower(signedIn ?? '') : resolveWaiverAccount(ctx, account, sets);
  if (!full || full === '*') throw new Error('no account to act on: name one with --account <id> (no signed-in account is known)');
  if (!sets.accounts[full]) throw new Error(`account ${full.slice(0, 8)} has no captured connector set yet (it is captured while that account is signed in); nothing to attach answers to`);
  return full;
}

/**
 * Save answers for an account: merged over the ones already saved. `standing` true or false is stored as given; undefined leaves it alone.
 * o: { account, signedIn, standing, orgName, providers: [{provider, email}], now }. Returns {account, restore (the saved view)}.
 */
export function approveRestore(ctx, o = {}) {
  return withSetsLock(ctx, () => approveUnlocked(ctx, o));
}
function approveUnlocked(ctx, o) {
  const sets = readSets(ctx);
  const acct = targetOf(ctx, o.account, sets, o.signedIn);
  const cur = sets.accounts[acct].restore ?? { approvedAt: null, standing: false, orgName: null, providers: {}, items: {} };
  const next = { ...cur, providers: { ...cur.providers }, approvedAt: new Date(o.now ?? ctx.now()).toISOString() };
  if (o.standing !== undefined) next.standing = !!o.standing;
  if (o.orgName !== undefined) next.orgName = parseOrgName(o.orgName);
  for (const p of o.providers ?? []) next.providers[p.provider] = p.email;
  sets.accounts[acct] = { ...sets.accounts[acct], restore: normRestore(next) };
  writeSets(ctx, sets);
  return { account: acct, restore: view(sets.accounts[acct].restore) };
}

/**
 * Forget saved answers: all of them for the account, or one provider's with `provider`. The wake counters stay. Returns {account, removed}.
 */
export function removeRestoreAnswers(ctx, o = {}) {
  return withSetsLock(ctx, () => removeUnlocked(ctx, o));
}
function removeUnlocked(ctx, o) {
  const sets = readSets(ctx);
  const acct = targetOf(ctx, o.account, sets, o.signedIn);
  const cur = sets.accounts[acct].restore;
  if (o.provider !== undefined && !PROVIDER_RE.test(String(o.provider).trim().toLowerCase())) throw new Error(`--provider "${String(o.provider).slice(0, 40)}" is not a provider name`);
  if (!cur) return { account: acct, removed: false };
  let next; let removed;
  if (o.provider !== undefined) {
    const p = String(o.provider).trim().toLowerCase();
    if (!PROVIDER_RE.test(p)) throw new Error(`--provider "${String(o.provider).slice(0, 40)}" is not a provider name`);
    removed = Object.hasOwn(cur.providers, p);
    const providers = { ...cur.providers }; delete providers[p];
    next = { ...cur, providers };
  } else {
    removed = !!(cur.approvedAt || cur.standing || cur.orgName || Object.keys(cur.providers).length);
    next = { ...cur, approvedAt: null, standing: false, orgName: null, providers: {} };
  }
  sets.accounts[acct] = { ...sets.accounts[acct], restore: normRestore(next) };
  if (removed) writeSets(ctx, sets);
  return { account: acct, removed };
}

const view = (r) => (r ? { approvedAt: r.approvedAt, standing: r.standing, orgName: r.orgName, providers: { ...r.providers } } : null);

/** Every account's saved answers: [{account (8 characters), approvedAt, standing, orgName, providers}]. Accounts with nothing saved are left out. */
export function listRestoreAnswers(ctx) {
  const out = [];
  for (const [a, e] of Object.entries(readSets(ctx).accounts)) {
    const r = e.restore;
    if (r && (r.approvedAt || r.standing || r.orgName || Object.keys(r.providers).length)) out.push({ account: a.slice(0, 8), ...view(r) });
  }
  return out;
}

/* ------------------------------------------------------------------ the wake */

/** The newest recorded switch to `acct` in switch-history.json (ms; 0 when none or only a seed). Read only, never reads the app's log. */
function latestSwitchTo(ctx, acct) {
  try {
    const { list } = switchHistory(ctx, { acct, rcLog: null });
    let at = 0;
    for (const e of list) if (e.acct === acct && e.at > at) at = e.at;
    return at;
  } catch { return 0; }
}

const sigOfSet = (set) => h16((set?.connectors ?? []).map(connectorKey).sort().join('\n')).slice(0, 12);

/** The counters an item counts with now: reset when the account's set changed or a newer switch to it was recorded. */
function effective(state, setSig, switchAt) {
  if (!state) return { wakes: 0, lastWakeAt: null };
  if (state.setSig !== setSig || switchAt > (state.switchAt || 0)) return { wakes: 0, lastWakeAt: null };
  return { wakes: state.wakes, lastWakeAt: state.lastWakeAt };
}

/** What `acct` lacks that another account has (waived left out): the union over the other accounts, [{name, url, key}]. */
function missingFor(sets, waivers, acct) {
  const mine = sets.accounts[acct];
  const out = new Map();
  if (!mine) return [];
  for (const [a, e] of Object.entries(sets.accounts)) {
    if (a === acct) continue;
    for (const c of diffSets(e, mine, waivers, acct).missing) { const k = connectorKey(c); if (!out.has(k)) out.set(k, { name: c.name, url: c.url ?? null, key: k }); }
  }
  return [...out.values()];
}

/**
 * Decide whether this prompt's session should be told to restore connectors, and take the claim if so.
 * Due when: the feature is on; the app's account has a settled, complete captured set and at least one other account has a set; that account lacks
 * connectors (waived left out); at least one of them has wake budget left; the email of the account is configured (artifactShare.emails) and the org is
 * known; and the app's browser pane is registered as signed in as that email. A plan the session cannot act on never wakes: the two first-time
 * questions (the org name when the account has several orgs, the provider account at a consent screen) are asked BY the woken session, so a missing
 * answer to them does not hold the wake back, while a missing email, org id or pane does.
 * o: { ctx, cfg, now, sets, active, shareState, sessionKey, sessionCheck }. `active` is looked up with activeAccount() when not given;
 * `sessionCheck(active)` (async, optional) says whether the prompting session may take the claim (interactive sessions only).
 * @returns {Promise<{act:boolean, reason:string, due?:object[], text?:string}>}
 */
export async function restoreWake(o = {}) {
  const key = dueKey(o.ctx.acc);   // taken before anything is read: a file that changes meanwhile makes the marker stale, never wrong
  const d = await restoreDecide(o);
  // Decisions only the saved files and the clock can change leave a marker, so the hook's next prompt exits before loading this module (restore-due.mjs).
  if (!d.act && ['level', 'no-sets', 'parked'].includes(d.reason)) writeRestoreQuiet(o.ctx.acc, key, null);
  else if (!d.act && d.reason === 'backoff' && Number.isFinite(d.until)) writeRestoreQuiet(o.ctx.acc, key, d.until);
  return d;
}

async function restoreDecide(o) {
  const ctx = o.ctx;
  const now = o.now ?? ctx.now();
  if (o.cfg?.connectorParity?.enabled === false) return { act: false, reason: 'disabled' };
  const sets = o.sets ?? readSets(ctx);
  const accts = Object.keys(sets.accounts);
  if (accts.length < 2) return { act: false, reason: 'no-sets' };
  const waivers = readWaivers(ctx);
  // the cheap exit first: no account lacks anything, so the app's own account is never looked up
  if (!accts.some((a) => missingFor(sets, waivers, a).length)) return { act: false, reason: 'level' };
  const active = lower(o.active !== undefined ? o.active : await activeAccount());
  const mine = active ? sets.accounts[active] : null;
  if (!mine) return { act: false, reason: 'no-active-set' };
  if (!mine.settled || mine.withheld) return { act: false, reason: 'unconfirmed-set' };        // a short capture would list connectors the account has
  const missing = missingFor(sets, waivers, active);
  if (!missing.length) return { act: false, reason: 'level' };

  const switchAt = latestSwitchTo(ctx, active);
  const setSig = sigOfSet(mine);
  const saved = mine.restore ?? null;
  const budget = (m) => ({ ...effective(saved?.items?.[m.key], setSig, switchAt) });
  const due = missing.filter((m) => { const b = budget(m); return !isParked(b) && !inBackoff(b, now); });
  const claim = claimPath(ctx, active);
  if (!due.length) {
    if (missing.every((m) => isParked(budget(m)))) return { act: false, reason: 'parked' };
    // when the first backed-off connector is due again (the earliest end of a backoff; parked ones never end it)
    let until = Infinity;
    for (const m of missing) {
      const b = budget(m);
      if (!isParked(b) && b.wakes > 0) { const t = Date.parse(b.lastWakeAt ?? ''); if (Number.isFinite(t)) until = Math.min(until, t + CLAIM_MS * 2 ** (b.wakes - 1)); }
    }
    return { act: false, reason: 'backoff', until: Number.isFinite(until) ? until : undefined };
  }
  try { if (now - statSync(claim).mtimeMs < CLAIM_MS) return { act: false, reason: 'claimed' }; } catch { /* not taken yet */ }

  const emails = o.cfg?.artifactShare?.emails ?? {};
  const email = emailOf(emails, active);
  const shareState = o.shareState ?? readShareState(QUEUE_DIR);
  const info = restoreInfo({ target: active, email, org: mine.org, missing: due, shareState, ctx });
  if (!info.possible) return { act: false, reason: 'cannot-act' };
  if (info.browser !== 'pane') return { act: false, reason: 'no-browser-pane' };

  // Only a session the app knows as an interactive one (the browser tools live there) may take it: never a terminal run, a headless or a scheduled session.
  if (o.sessionCheck) {
    const memo = o.sessionKey ? accPath(ctx, `restore-noint-${h16(`${active} ${o.sessionKey}`)}`) : null;
    try { if (memo && now - statSync(memo).mtimeMs < NOINT_MS) return { act: false, reason: 'not-interactive' }; } catch { /* no memo */ }
    if (!(await o.sessionCheck(active))) {
      if (memo) {
        try {
          mkdirSync(accPath(ctx), { recursive: true });
          closeSync(openSync(memo, 'w')); utimesSync(memo, now / 1000, now / 1000);
          for (const n of readdirSync(accPath(ctx))) if (n.startsWith('restore-noint-')) { try { if (now - statSync(accPath(ctx, n)).mtimeMs > CLAIM_MS) unlinkSync(accPath(ctx, n)); } catch { /* gone */ } }
        } catch { /* ignore */ }
      }
      return { act: false, reason: 'not-interactive' };
    }
  }
  try { mkdirSync(accPath(ctx), { recursive: true }); } catch { /* the claim create reports it */ }
  if (!takeClaim(claim, now)) return { act: false, reason: 'claimed' };
  stampWakes(ctx, active, due, missing, { now, setSig, switchAt });
  return { act: true, reason: 'claimed-now', due, text: restoreInstruction({ due, active, email, saved, switchAt, missing, budgetOf: budget }) };
}

/** Count one instruction against each due item (re-reads the file; best effort: a failed write never breaks the prompt, the claim still rate-limits). */
function stampWakes(ctx, active, due, missing, { now, setSig, switchAt }) {
  try { withSetsLock(ctx, () => stampUnlocked(ctx, active, due, missing, { now, setSig, switchAt })); } catch { /* not counted this time */ }
}
function stampUnlocked(ctx, active, due, missing, { now, setSig, switchAt }) {
  {
    const sets = readSets(ctx);
    const e = sets.accounts[active];
    if (!e) return;
    const cur = e.restore ?? { approvedAt: null, standing: false, orgName: null, providers: {}, items: {} };
    const keep = new Set(missing.map((m) => m.key));
    const items = {};
    for (const [k, v] of Object.entries(cur.items)) if (keep.has(k)) items[k] = v;
    for (const d of due) {
      const b = effective(items[d.key], setSig, switchAt);
      items[d.key] = { name: d.name, wakes: b.wakes + 1, lastWakeAt: new Date(now).toISOString(), setSig, switchAt };
    }
    sets.accounts[active] = { ...e, restore: normRestore({ ...cur, items }) };
    writeSets(ctx, sets);
  }
}

/**
 * The one-time instruction. Names only, no URLs or ids. With a standing approval (or one given since the last switch) the session does not ask;
 * otherwise it asks once, then saves the answers with `connector-approve`. A provider account is never assumed: a configured email may be
 * offered in the question as a suggestion only.
 */
export function restoreInstruction({ due, active, email, saved, switchAt, missing, budgetOf }) {
  const n = due.length;
  const names = due.slice(0, 8).map((d) => d.name || '(unnamed)').join(', ') + (n > 8 ? `, and ${n - 8} more` : '');
  const lastReminder = due.some((d) => (budgetOf(d).wakes || 0) + 1 >= MAX_WAKES);
  const approvedNow = !!saved && (saved.standing || (saved.approvedAt && Date.parse(saved.approvedAt) >= switchAt));
  const answers = [];
  if (saved?.orgName) answers.push(`org name "${saved.orgName}"`);
  for (const [k, v] of Object.entries(saved?.providers ?? {})) answers.push(`${k} account ${v}`);
  const lines = [
    `session-sync: account ${active.slice(0, 8)}${email ? ` (${email})` : ''} is missing ${n} connector${n === 1 ? '' : 's'} that your other account has: ${names}${lastReminder ? ' (last reminder)' : ''}.`,
    'Run the session-sync restore-connectors skill (skills/restore-connectors): read the plan with `accounts connectors --restore-plan --json`, then hand the work to ONE background browser subagent for the app\'s browser pane. Do not open any browser window yourself, and never launch Chrome.',
  ];
  if (saved?.standing) lines.push(`A standing approval is saved: do NOT ask the user; run step 3 of the skill now with the saved answers (${answers.length ? answers.join('; ') : 'no org name or provider account saved: stop at every provider consent screen, and with more than one org listed stop at the org switcher'}).`);
  else if (approvedNow) lines.push(`The user approved this switch on ${saved.approvedAt}: do not ask again; run step 3 of the skill with the saved answers (${answers.length ? answers.join('; ') : 'none saved: stop at every provider consent screen'}).`);
  else {
    const suggest = email ? ` A suggestion only, never to be applied without the user's yes: ${email} is the configured email of this account.` : '';
    lines.push(`No approval is saved for this switch: ask the user ONCE (skill step 2), including the org name if the account has more than one org and the provider account to allow at a consent screen.${suggest} Then save the answers: \`accounts connector-approve\` (add --standing when the user says always; --org-name <name>; --provider google=<email>).`);
  }
  const rest = missing.length - n;
  if (rest > 0) lines.push(`${rest} more connector${rest === 1 ? ' is' : 's are'} waiting on their own reminder budget.`);
  lines.push('If the user is busy, mention it in one line and carry on with their request first. A hard stop in the skill (password, code, consent screen) is handed to the user, never worked around. To stop these reminders for good: `accounts connector-waive <name>`.');
  return lines.join('\n');
}
