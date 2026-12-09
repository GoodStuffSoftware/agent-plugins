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
 * Ledger `accounts/rc-spawn-proj.json`: { version: 1, sessions: { <sessionId>: { spawnId, at, orig, removed, owner, since } } }.
 */

import { readFileSync } from 'node:fs';
import { accPath, readJson, writeJsonAtomic, detectFormat, serializeJson } from './state.mjs';
import { makeForeign } from './rclinks.mjs';
import { spawnFixMode, spawnDecision, liveSpawn, roundTrips } from './rcspawn.mjs';
import { findTranscript, defaultProjects } from './rcrestore.mjs';

export const projFile = (ctx) => accPath(ctx, 'rc-spawn-proj.json');

const parseText = (text) => JSON.parse(text.replace(/^﻿/, ''));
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

/** The owner's record back from a projection: the spawn live again; the removed ids that were there are restored in place, ids added since stay. */
export function unproject(rec, entry) {
  if (!isProjected(rec, entry)) return rec;
  const { detachedAt: _gone, ...spawn } = rec.remoteControlSpawn;
  const out = { ...rec, remoteControlSpawn: spawn };
  if (Array.isArray(rec.bridgeSessionIds)) {
    const cur = rec.bridgeSessionIds;
    out.bridgeSessionIds = [...entry.orig.filter((id) => entry.removed.includes(id) || cur.includes(id)), ...cur.filter((id) => !entry.orig.includes(id))];
  }
  return out;
}

/**
 * One projector per pass. `plan(p)` takes rectify's plan for one record ({id, entries, W}) and returns null (nothing to project: plain
 * rectify) or { expected: Map<folderKey, {cls:'owner'|'proj', obj, text}>, wClass, entry }. `finish(presentIds, {dryRun})` writes the ledger.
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
  const report = { projected: [], undated: [], format: [] };
  const drop = (id) => { if (sessions[id]) { delete sessions[id]; dirty = true; } };

  function plan(p) {
    const { id, W } = p;
    // a record with no Remote Control field at all (the summary rectify caches) cannot hold a spawn: no read, and no ledger entry kept for it
    if (p.summary?.bound && !p.summary.bound.includes('remoteControl*')) { drop(id); return null; }
    let text; let rec;
    try { text = readFileSync(W.path, 'utf8'); rec = parseText(text); } catch { return null; }
    if (!isObj(rec)) return null;
    let ent = sessions[id];
    const U = ent && isProjected(rec, ent) ? unproject(rec, ent) : rec;
    const skip = U.isArchived === true || U.movedToCloud || (U.backend && U.backend.kind && U.backend.kind !== 'local');
    if (!liveSpawn(U) || skip) { drop(id); return null; }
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
    const liveId = U.remoteControlSpawn.ccrSessionId;
    if (owner && typeof liveId === 'string') {
      const ownIds = (Array.isArray(U.bridgeSessionIds) ? U.bridgeSessionIds : [])
        .filter((x) => typeof x === 'string' && x.startsWith('cse_') && (x === liveId || fcOf(owner).classify(x, tp) === 'own'));
      for (const [acct, d] of decs) if (d?.kind === 'undated') decs.set(acct, { kind: 'foreign', spawnId: liveId, removeIds: [...new Set(ownIds)] });
    }
    const kinds = [...decs.values()];
    if (kinds.some((d) => d?.kind === 'undated')) { report.undated.push(id); return null; }
    const foreign = kinds.filter((d) => d?.kind === 'foreign');
    if (!foreign.length) return null;
    if (!roundTrips(text)) { report.format.push(id); return null; }
    const spawnId = foreign[0].spawnId;
    const removed = [...new Set(foreign.flatMap((d) => d.removeIds))];
    if (!ent || ent.spawnId !== spawnId) {
      ent = sessions[id] = { spawnId, at: now(), orig: Array.isArray(U.bridgeSessionIds) ? [...U.bridgeSessionIds] : [], removed, owner, since: now() };
      dirty = true;
    } else if (U === rec) {
      // the winner is the owner's own content: the ledger follows it (what unproject restores must be the owner's latest ids and order)
      const orig = Array.isArray(U.bridgeSessionIds) ? [...U.bridgeSessionIds] : [];
      if (!sameRecord(orig, ent.orig) || !sameRecord(removed, ent.removed)) { ent.orig = orig; ent.removed = removed; dirty = true; }
    } else if (removed.some((x) => !ent.removed.includes(x))) { ent.removed = [...new Set([...ent.removed, ...removed])]; dirty = true; }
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
