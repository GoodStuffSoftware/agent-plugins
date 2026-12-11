/**
 * afterswitch.mjs - 0.5.26: the post-switch report. When the waiter records an account switch, every post-switch step that needs no session tool and no
 * browser is looked at once and the result is written to ONE new state file, accounts/post-switch.json:
 *
 *   { v: 1, sw: <switch ms>, to: <8 hex>|null, from: <8 hex>|null, builtAt: <ms>, stage: 'early'|'final', steps: { restore, sets, stale, localEntries,
 *     sweep, rcIdentity, artifacts, connectorCheck, plugins } }
 *
 * `early` is written when the switch is first seen (the app's connector set is usually still short then); `final` once the sign-in has settled
 * (SETTLE_MS plus 30 s after the switch). The file is rewritten in place for a newer switch; state.json and switch-history.json are only read.
 * `accounts after-switch` (cli.mjs) builds the same report live (adds the Remote Control name check and the bus failure count, which spawn processes or
 * scan sessions, so the waiter does not run them) and the after-switch skill finishes the steps only a session can do.
 * Names and counts only: no url, id of a connector, token or header is written. Every step is its own try/catch: one failing step never loses the rest.
 */

import { accPath, readJson, writeJsonAtomic } from './state.mjs';
import { newestSwitchMs, afterSwitchDoneAt } from './restore-due.mjs';
import { restorePlan, readSets, readStaleMarker, SETTLE_MS } from './connsets.mjs';
import { readRecord as readLocal } from './localentries.mjs';
import { readSweepDone } from './rclinks.mjs';
import { readIdentityDone } from './transcript-identity.mjs';
import { readConnectorMarker, flagsFile, reconcileFlags } from './connectors.mjs';
import { readEntries, QUEUE_DIR, emailOf, readShareState } from '../artifacts.mjs';
import { signedInNow } from './appstate.mjs';
import { loadConfig } from '../config.mjs';
import { planPlugins } from './pluginmirror.mjs';

export const postSwitchFile = (ctx) => accPath(ctx, 'post-switch.json');
/** The final report waits this long past the sign-in's settle time (the connector set of a new sign-in lands in steps). */
export const FINAL_AFTER_MS = SETTLE_MS + 30 * 1000;
const id8 = (s) => (s ? String(s).slice(0, 8) : null);
const attempt = (fn, fallback) => { try { return fn(); } catch (e) { return { ...fallback, error: String(e?.message ?? e).slice(0, 200) }; } };

export function readPostSwitch(ctx) {
  const j = readJson(postSwitchFile(ctx), null);
  return j && j.v === 1 && Number.isFinite(j.sw) && j.steps && typeof j.steps === 'object' ? j : null;
}

/**
 * Build the report for the newest switch. o: { now, live, queueDir, busUrls (live only) }. Never throws; null when no switch is recorded.
 * @returns {Promise<null|{v:1, sw:number, to:string|null, from:string|null, builtAt:number, stage:string, steps:object}>}
 */
export async function buildReport(ctx, o = {}) {
  const now = o.now ?? ctx.now();
  const sw = newestSwitchMs(ctx.acc);
  if (!sw) return null;
  let to = null; let from = null;
  try {
    // read only: rclinks.switchHistory may seed and write the file
    const raw = readJson(accPath(ctx, 'switch-history.json'), []);
    const l = (Array.isArray(raw) ? raw : []).map((e) => ({ at: typeof e?.at === 'number' ? e.at : Date.parse(e?.at), acct: String(e?.acct ?? '').toLowerCase() })).filter((e) => Number.isFinite(e.at) && e.acct).sort((a, b) => a.at - b.at);
    to = id8(l[l.length - 1]?.acct); from = id8(l[l.length - 2]?.acct);
  } catch { /* unknown */ }
  const steps = {};
  steps.restore = attempt(() => {
    // the same email and share state as the CLI's restore plan, so `possible`, `browser` and `reason` mean the same here (the address itself is not kept)
    let email = null; let shareState = null;
    try { const a = signedInNow(ctx); email = a ? emailOf(loadConfig().artifactShare?.emails ?? {}, a) : null; } catch { email = null; }
    try { shareState = readShareState(o.queueDir ?? QUEUE_DIR); } catch { shareState = null; }
    const p = restorePlan(ctx, { now, email, shareState });
    return { known: p.known, parity: p.parity, possible: p.possible, browser: p.browser, reason: p.reason, missing: p.items.map((x) => x.name) };
  }, { known: false });
  steps.sets = attempt(() => ({ accounts: Object.entries(readSets(ctx).accounts).map(([a, e]) => ({ acct: id8(a), count: e.connectors.length, names: [...new Set(e.connectors.map((x) => x.name).filter(Boolean))].slice(0, 40), settled: !!e.settled, withheld: !!e.withheld, eventAt: e.eventAt ?? null })) }), { accounts: [] });
  steps.stale = attempt(() => {
    const m = readStaleMarker(ctx);
    if (!m) return { marker: false };
    return { marker: true, computed: !!m.stale, count: m.stale?.count ?? null, known: m.stale?.known ?? null, sessionCount: (m.stale?.sessions ?? []).length };
  }, { marker: false });
  steps.localEntries = attempt(() => {
    const r = readLocal(ctx);
    // held = turned off because the account has a connector at the same url: not a fault, so never listed as needing sign-in
    const held = [...new Set([...Object.entries(r.entries).filter(([, e]) => e.held).map(([k]) => k), ...(r.last?.entries ?? []).filter((x) => x.state === 'held').map((x) => x.name)])];
    return { entries: Object.keys(r.entries), held, checkedAt: r.last?.at || null, error: r.last?.error ?? null, notOk: (r.last?.entries ?? []).filter((x) => !held.includes(x.name) && /fail|error|unreach|auth/i.test(`${x.state} ${x.auth ?? ''}`)).map((x) => x.name) };
  }, { entries: [] });
  steps.sweep = attempt(() => { const d = readSweepDone(ctx); return { recorded: !!d, forSwitch: !!d && Math.abs(d.at - sw) < 5 * 60 * 1000, firstDoneAt: d?.firstDoneAt ?? null, secondDoneAt: d?.secondDoneAt ?? null }; }, { recorded: false });
  steps.rcIdentity = attempt(() => { const d = readIdentityDone(ctx); const ran = !!d && Math.abs(d.at - sw) < 5 * 60 * 1000 && d.doneAt !== null; return { recorded: ran, rewritten: ran ? d.changedFiles : 0, running: ran ? d.running.length : 0 }; }, { recorded: false, rewritten: 0, running: 0 });
  steps.artifacts = attempt(() => {
    const e = readEntries(o.queueDir ?? QUEUE_DIR);
    return { pending: e.filter((x) => x.status === 'pending').length, open: e.filter((x) => ['pending', 'invited', 'accepted'].includes(x.status)).length };
  }, { pending: 0, open: 0 });
  steps.connectorCheck = attempt(() => {
    const m = readConnectorMarker(ctx);
    const f = reconcileFlags(ctx) ?? readJson(flagsFile(ctx), null);   // 0.9.1: re-judged against the settled set and waivers, nothing written
    const open = f && Date.parse(f.switchAt) === Date.parse(m?.switchAt ?? '') ? Object.entries(f.tasks ?? {}) : [];
    const name = ([id, t]) => t.displayName || id;
    const flagged = open.filter(([, t]) => !t.unconfirmed).map(name);
    const unconfirmed = open.filter(([, t]) => t.unconfirmed).map(name);
    return { marker: !!m, forSwitch: !!m && Math.abs(Date.parse(m.switchAt) - sw) < 5 * 60 * 1000, checkedTasks: Object.keys(m?.checked ?? {}).length, flagged, unconfirmed };
  }, { marker: false });
  steps.plugins = attempt(() => {   // 0.5.27: plugins one account has and another lacks, and app copies that lag the CLI install (read only; `accounts plugins mirror` fixes the lag)
    const plan = planPlugins(ctx, {});   // no addresses: the report holds names and counts only (the CLI view adds the address)
    return { accounts: plan.accounts.length, behind: plan.accounts.flatMap((a) => a.plugins.filter((p) => p.state === 'behind').map((p) => `${p.plugin} in ${id8(a.acct)}`)), mirror: plan.settings.enabled, gaps: plan.gaps.map((g) => ({ plugin: g.plugin, haveIn: g.haveIn.map(id8), missingIn: id8(g.missingIn), closes: g.closes, text: g.text })) };
  }, { accounts: 0, behind: [], gaps: [] });
  if (o.live) {
    steps.rcNames = await (async () => {
      try { const { rcNameStatus } = await import('./rcrepair.mjs'); const r = await rcNameStatus(ctx, { now }); return { checked: r.checked, randomNamed: r.randomNamedCount, queued: r.queuedCount, staleLeft: r.staleLeft, spawnPending: r.spawnPending, attention: r.sweepAttention ?? r.attention, attentionWhy: r.sweepWhy ?? r.attentionWhy, suppressed: r.suppressedCount ?? 0, titleSuspect: r.titleSuspectCount ?? 0 }; } catch (e) { return { checked: false, error: String(e?.message ?? e).slice(0, 200) }; }
    })();
    steps.bus = await (async () => {
      try { const { busFailures } = await import('./busfail.mjs'); const r = busFailures(ctx, { since: sw, busUrls: o.busUrls ?? [], now }); return { sessions: r.sessions.length, reason: r.reason }; } catch (e) { return { sessions: null, error: String(e?.message ?? e).slice(0, 200) }; }
    })();
  }
  const settledAt = sw + FINAL_AFTER_MS;
  return { v: 1, sw, to, from, builtAt: now, stage: now >= settledAt ? 'final' : 'early', steps };
}

/**
 * The waiter's call (every loop while the app runs; cheap when nothing is owed): write the early report when the switch has none, and the final one
 * once FINAL_AFTER_MS has passed. Returns the stage written, or null. Never throws.
 */
export async function afterSwitchStep(ctx, o = {}) {
  try {
    const now = o.now ?? ctx.now();
    const sw = newestSwitchMs(ctx.acc);
    if (!sw) return null;
    const cur = readPostSwitch(ctx);
    if (cur && cur.sw === sw && (cur.stage === 'final' || now < sw + FINAL_AFTER_MS)) return null;
    const rep = await buildReport(ctx, { now, queueDir: o.queueDir });
    if (!rep) return null;
    writeJsonAtomic(postSwitchFile(ctx), rep);
    return rep.stage;
  } catch { return null; }
}

/** One line per step for the CLI and the skill. */
export function formatReport(rep) {
  if (!rep) return ['after-switch: no account switch is recorded (switch-history.json has fewer than two entries); nothing to check'];
  const s = rep.steps;
  const out = [`switch at ${new Date(rep.sw).toISOString()}: ${rep.from ?? '?'} -> ${rep.to ?? '?'} (report ${rep.stage}, built ${new Date(rep.builtAt).toISOString()})`];
  if (s.restore) out.push(`restore plan: ${!s.restore.known ? `unknown (${s.restore.reason ?? s.restore.error ?? 'no data'})` : s.restore.parity ? 'level with the other account(s)' : `${s.restore.missing.length} connector(s) to add: ${s.restore.missing.join(', ')} (${s.restore.browser ?? 'no browser'}${s.restore.possible ? '' : ', not possible yet'})`}`);
  if (s.sets) out.push(`connector sets: ${s.sets.accounts.map((a) => `${a.acct} has ${a.count}${a.settled ? '' : ' (not settled)'}`).join('; ') || 'none captured'}`);
  if (s.stale) out.push(`stale sessions: ${!s.stale.marker ? 'no marker' : !s.stale.computed ? 'not computed yet (the set has not settled)' : `${s.stale.count} out of date`}`);
  if (s.localEntries) out.push(`local connector entries: ${s.localEntries.entries.length ? `${s.localEntries.entries.join(', ')}${s.localEntries.held.length ? `; held (account connector in use): ${s.localEntries.held.join(', ')}` : ''}${s.localEntries.notOk.length ? `; needs sign-in or not ok: ${s.localEntries.notOk.join(', ')}` : ''}` : 'none managed'}`);
  if (s.sweep) out.push(`switch sweep (Remote Control links): ${s.sweep.forSwitch ? (s.sweep.firstDoneAt ? 'first pass done' : 'started, not finished') : 'not recorded for this switch'}`);
  if (s.rcIdentity) out.push(`conversation identity (history on the claude.ai link): ${s.rcIdentity.recorded ? `${s.rcIdentity.rewritten} conversation(s) rewritten, ${s.rcIdentity.running} running CLI(s) left` : 'not recorded for this switch'}`);
  if (s.artifacts) out.push(`artifact queue: ${s.artifacts.pending} pending, ${s.artifacts.open} open`);
  if (s.connectorCheck) out.push(`scheduled-task connector check: ${s.connectorCheck.forSwitch ? `${s.connectorCheck.checkedTasks} task(s) checked${s.connectorCheck.flagged.length ? `; flagged: ${s.connectorCheck.flagged.join(', ')}` : ''}${s.connectorCheck.unconfirmed?.length ? `; unconfirmed (the account's connector list had not settled; re-judged at each home check): ${s.connectorCheck.unconfirmed.join(', ')}` : ''}` : 'not recorded for this switch'}`);
  if (s.plugins) out.push(`plugins across accounts: ${s.plugins.gaps.length || s.plugins.behind.length ? [...s.plugins.gaps.map((g) => `${g.plugin} is in ${g.haveIn.join(', ')} but not in ${g.missingIn} (${g.text})`), ...(s.plugins.behind.length ? [`app copies behind the CLI install: ${s.plugins.behind.join(', ')}${s.plugins.mirror ? ' (the waiter mirrors them; or run accounts plugins mirror)' : ' (mirror is off)'}`] : [])].join('; ') : 'every account has the same plugins, copies current'}`);
  if (s.rcNames) out.push(`Remote Control names: ${s.rcNames.checked ? `${s.rcNames.randomNamed} random-named, ${s.rcNames.queued} queued, ${s.rcNames.staleLeft} stale links left${s.rcNames.attention ? `; ATTENTION: ${s.rcNames.attentionWhy}` : ''}${s.rcNames.suppressed > 0 ? `; ${s.rcNames.suppressed} session(s) connected as "Chat on <host>" (see accounts status)` : ''}${s.rcNames.titleSuspect > 0 ? `; ${s.rcNames.titleSuspect} session(s) with a Remote Control title not from the session (link minted without history; see accounts status)` : ''}` : `not checked (${s.rcNames.error ?? 'unknown'})`}`);
  if (s.bus) out.push(`bus failures since the switch: ${s.bus.sessions ?? 'unknown'}`);
  return out;
}

export { afterSwitchDoneAt };
