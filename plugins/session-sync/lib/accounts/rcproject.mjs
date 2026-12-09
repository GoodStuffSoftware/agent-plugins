/**
 * rcproject.mjs - per-account projection of a live Remote Control spawn (0.9.0).
 *
 * A session started from claude.ai or the phone under account X carries a live `remoteControlSpawn` and X's `cse_` bridge ids. The account
 * link keeps a copy of the record in every account folder, so account Y's folder holds the same live spawn, and the app resumes it under Y
 * and stops it ("policy"). The app reads records only when it loads a folder, so the copy that sits in Y's folder when Y loads is what
 * decides it. This module keeps that copy a PROJECTION of X's: its own inode, `detachedAt` set to one fixed value per session and spawn
 * (the ledger), the foreign bridge ids left out. X's own copies are never edited here. The rectify engine writes (rectify.mjs); this module
 * only decides what each folder's copy should hold.
 *
 * Ownership comes from the spawn's id alone (rcspawn.mjs spawnDecision): a bridge id nobody can date is kept, never removed, and never
 * makes the decision undated. A session already projected (a ledger entry) is never handed back to plain linking, which would relink across
 * classes (the owner's free copy onto the projection's inode, or the projection onto the owner's live one): when the plan cannot be made
 * for any reason other than "the spawn is no longer live", `plan` answers { held: why } and the engine leaves the group untouched. The one
 * exception is a spawn no account of the group can date: while the ledger names the owner of that very spawn, every other account is foreign
 * to it, so the group is projected, not held for good (the owner may have left the group).
 *
 * Ledger `accounts/rc-spawn-proj.json`: { version: 1, sessions: { <sessionId>: { spawnId, at, orig, removed, owner, since } } }.
 * `removed` is per account: { <acct>: [ids] }, the ids that account's projection leaves out (an array, the first shape, applies to every account).
 */

import { readFileSync } from 'node:fs';
import { accPath, readJson, writeJsonAtomic, detectFormat, serializeJson } from './state.mjs';
import { makeForeign } from './rclinks.mjs';
import { spawnFixMode, spawnDecision, liveSpawn, roundTrips } from './rcspawn.mjs';
import { findTranscript, defaultProjects } from './rcrestore.mjs';

export const projFile = (ctx) => accPath(ctx, 'rc-spawn-proj.json');

/** Counts the full reads of a winner record by `plan` (like rectify's summaryStats): a record with no live spawn and no ledger entry costs none. */
export const projectStats = { reads: 0 };

const parseText = (text) => JSON.parse(text.replace(/^\uFEFF/, ''));
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Semantic equality: objects ignore key order, arrays do not. */
export function sameRecord(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameRecord(x, b[i]));
  }
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && sameRecord(a[k], b[k]));
  }
  return false;
}

/**
 * The ids the projection of account `acct` left out. The array shape (the first ledger version) applies to every account; the per-account
 * shape names the account's own list; an account with no list of its own (the owner's copy, or no account given) gets every list: a copy
 * that carries the projection's marker anywhere else is a projection that leaked, and all that was left out is put back.
 */
export function removedOf(entry, acct) {
  const r = entry?.removed;
  if (Array.isArray(r)) return r;
  if (!isObj(r)) return [];
  if (acct && Array.isArray(r[acct])) return r[acct];
  return [...new Set(Object.values(r).filter(Array.isArray).flat())];
}

/** The record as a projection holds it: spawn detached at `entry.at`, the ids `dec.removeIds` gone. Never mutates the input. */
export function project(rec, dec, entry) {
  const out = { ...rec, remoteControlSpawn: { ...rec.remoteControlSpawn, detachedAt: entry.at } };
  if (Array.isArray(rec.bridgeSessionIds)) out.bridgeSessionIds = rec.bridgeSessionIds.filter((id) => !dec.removeIds.includes(id));
  return out;
}

export function isProjected(rec, entry) {
  const s = rec?.remoteControlSpawn;
  return !!entry && isObj(s) && s.detachedAt === entry.at && s.ccrSessionId === entry.spawnId;
}

/**
 * The owner's record back from a projection: the spawn live again; the removed ids that were there are restored in place, ids added since stay.
 * `acct`: the account of the folder the projection sits in (its own removed list, see removedOf).
 */
export function unproject(rec, entry, acct) {
  if (!isProjected(rec, entry)) return rec;
  const { detachedAt: _gone, ...spawn } = rec.remoteControlSpawn;
  const out = { ...rec, remoteControlSpawn: spawn };
  if (Array.isArray(rec.bridgeSessionIds)) {
    const cur = rec.bridgeSessionIds;
    const removed = removedOf(entry, acct);
    out.bridgeSessionIds = [...entry.orig.filter((id) => removed.includes(id) || cur.includes(id)), ...cur.filter((id) => !entry.orig.includes(id))];
  }
  return out;
}

/**
 * One projector per pass. `plan(p)` takes rectify's plan for one record ({id, entries, W, summary, unparseable, oversize}) and returns
 *   null: nothing to project (the spawn is not live, or the session was never projected): plain rectify;
 *   { held: why }: a projected session whose plan cannot be made now: the engine leaves the group exactly as it is and owes it;
 *   { expected: Map<folderKey, {cls:'owner'|'proj', obj, text}>, wClass, wRec, entry }.
 * `finish(presentIds, {dryRun})` writes the ledger.
 * o: { group, projects, rcLog, now (ms fn), spawnFix | settings }. null when rcRestore.spawnFix is off.
 */
export function makeProjector(ctx, o = {}) {
  if (spawnFixMode(o) === 'off') return null;
  const acctOf = new Map((o.group ?? []).map((f) => [f.key, String(f.acct).toLowerCase()]));
  const projects = o.projects ?? defaultProjects();
  const now = o.now ?? (() => ctx.now());
  const fcs = new Map();
  const fcOf = (acct) => { if (!fcs.has(acct)) fcs.set(acct, makeForeign(ctx, acct, { rcLog: o.rcLog })); return fcs.get(acct); };
  const led = readJson(projFile(ctx), null);
  const sessions = led?.version === 1 && isObj(led.sessions) ? structuredClone(led.sessions) : {};
  let dirty = false;
  const report = { projected: [], undated: [], format: [], held: [] };
  const drop = (id) => { if (sessions[id]) { delete sessions[id]; dirty = true; } };

  function plan(p) {
    const { id, W } = p;
    // The one way out for a group this module cannot plan now: a session never projected is left to plain rectify (and listed under `list`);
    // one that is projected is HELD, because plain linking would relink across classes (see the header).
    const stop = (list, why) => {
      if (sessions[id]) { report.held.push({ id, why }); return { held: why }; }
      if (list) report[list].push(id);
      return null;
    };
    if (p.unparseable) return stop(null, 'unreadable');
    if (p.oversize) return stop(null, 'oversize');
    const sm = p.summary?.ok ? p.summary : null;
    // a record with no Remote Control field at all (the summary rectify caches) cannot hold a spawn: no read, and no ledger entry kept for it
    if (sm && !sm.bound.includes('remoteControl*')) { drop(id); return null; }
    // the winner holds no live spawn and the session was never projected: nothing to read (a detached-only record costs a cache hit, not a read)
    if (sm?.rc && !sm.rc.live && !sessions[id]) return null;
    if (sm?.rc && sm.rc.live && typeof sm.rc.id !== 'string' && !sessions[id]) return stop('undated', 'no spawn id');
    let text; let rec;
    projectStats.reads++;
    try { text = readFileSync(W.path, 'utf8'); rec = parseText(text); } catch { return stop(null, 'unreadable'); }
    if (!isObj(rec)) return stop(null, 'unreadable');
    let ent = sessions[id];
    const wAcct = acctOf.get(W.folder) ?? null;
    const U = ent && isProjected(rec, ent) ? unproject(rec, ent, wAcct) : rec;
    const skip = U.isArchived === true || U.movedToCloud || (U.backend && U.backend.kind && U.backend.kind !== 'local');
    if (!liveSpawn(U) || skip) { drop(id); return null; }   // the spawn is no longer live: the one case that hands a projected session back to plain rectify
    // a spawn without a string id can never be recognized as projected (isProjected compares it): never projected, so never written
    const liveId = U.remoteControlSpawn.ccrSessionId;
    if (typeof liveId !== 'string') return stop('undated', 'no spawn id');
    const tp = findTranscript(projects, U);
    const decs = new Map();
    for (const key of acctOf.keys()) {
      const acct = acctOf.get(key);
      if (!decs.has(acct)) decs.set(acct, spawnDecision(U, fcOf(acct), tp, acct));
    }
    // Ownership belongs to the spawn, not to a folder's account: when one account decides `own`, an account that cannot date the spawn
    // itself (its link ledger does not hold the id yet, or the switch history ends on the other account) is a foreign copy of it. It takes
    // the owner's decision as its own, so one pass already projects. Read-only: nothing is written while planning.
    const owner = [...decs.entries()].find(([, d]) => d?.kind === 'own')?.[0] ?? null;
    const ownedBy = (acct) => [...new Set((Array.isArray(U.bridgeSessionIds) ? U.bridgeSessionIds : [])
      .filter((x) => typeof x === 'string' && x.startsWith('cse_') && (x === liveId || (acct && fcOf(acct).classify(x, tp) === 'own'))))];
    if (owner) {
      for (const [acct, d] of decs) if (d?.kind === 'undated') decs.set(acct, { kind: 'foreign', spawnId: liveId, removeIds: ownedBy(owner) });
    } else if (ent && ent.spawnId === liveId && (ent.owner === null || typeof ent.owner === 'string')) {
      // No account of the group dates itself as the owner, but the ledger already names it for this very spawn (an owner that left the group, or
      // one that can no longer date it): every account but that owner is foreign to the spawn, so the others are projected instead of the group
      // held for good (a projected copy unprojects to a live spawn, so a held group's spawn could never end). The owner itself, if it is still
      // in the group and cannot date the spawn, stays undated: the group is held until its own copy changes.
      const led = ent.owner === null ? null : ent.owner.toLowerCase();
      for (const [acct, d] of decs) if (d?.kind === 'undated' && acct !== led) decs.set(acct, { kind: 'foreign', spawnId: liveId, removeIds: ownedBy(led) });
    }
    const kinds = [...decs.values()];
    if (kinds.some((d) => d?.kind === 'undated')) return stop('undated', 'undated');
    const foreign = [...decs.entries()].filter(([, d]) => d?.kind === 'foreign');
    // no account of the group is foreign to the spawn (one account, or the others left the group): nothing to project, whatever the ledger says
    if (!foreign.length) { drop(id); return null; }
    if (!roundTrips(text)) return stop('format', 'format');
    const removedNow = Object.fromEntries(foreign.map(([acct, d]) => [acct, [...new Set(d.removeIds)]]));
    const orig = Array.isArray(U.bridgeSessionIds) ? [...U.bridgeSessionIds] : [];
    if (!ent || ent.spawnId !== liveId) {
      ent = sessions[id] = { spawnId: liveId, at: now(), orig, removed: removedNow, owner, since: now() };
      dirty = true;
    } else {
      const have = Array.isArray(ent.removed) ? Object.fromEntries(foreign.map(([acct]) => [acct, ent.removed])) : (isObj(ent.removed) ? ent.removed : {});
      if (U === rec) {
        // the winner is the owner's own content: the ledger follows it (what unproject restores must be the owner's latest ids and order)
        if (!sameRecord(orig, ent.orig) || !sameRecord(removedNow, have)) { ent.orig = orig; ent.removed = removedNow; dirty = true; }
      } else {
        const merged = { ...have };
        for (const [acct, ids] of Object.entries(removedNow)) merged[acct] = [...new Set([...(have[acct] ?? []), ...ids])];
        if (!sameRecord(merged, have)) { ent.removed = merged; dirty = true; }
      }
    }
    const fmt = detectFormat(text);
    const expected = new Map();
    for (const [key, acct] of acctOf) {
      const dec = decs.get(acct);
      const obj = dec.kind === 'foreign' ? project(U, dec, ent) : U;
      expected.set(key, { cls: dec.kind === 'foreign' ? 'proj' : 'owner', obj, text: serializeJson(obj, fmt) });
    }
    report.projected.push(id);
    return { expected, wClass: isProjected(rec, ent) ? 'proj' : 'owner', wRec: rec, entry: ent };
  }

  function finish(presentIds, { dryRun = false } = {}) {
    for (const id of Object.keys(sessions)) if (!presentIds.has(id)) drop(id);
    if (dryRun) return;
    if (dirty) { try { writeJsonAtomic(projFile(ctx), { version: 1, sessions }); dirty = false; } catch { /* the next pass writes it again */ } }
    for (const fc of fcs.values()) fc.flush();   // a link first seen now keeps the account it was dated to (a cache; never throws)
  }

  return { plan, finish, report, sessions };
}
