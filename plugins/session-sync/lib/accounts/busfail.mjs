/**
 * busfail.mjs - `accounts bus-failures [--since <iso>] [--json]` (0.5.21 leg B): which sessions made Deckhand bus calls that failed since an
 * account switch (the connector id changed, so a session still on the old id had its bus calls rejected).
 *
 * The bus connector's uuids are the uuids, in every captured connector set and in the connector snapshot of every session record, of a connector whose
 * URL normalizes to one of `connectorParity.busUrls`. A session's transcript is streamed; from lines stamped at or after `since` only these are read:
 * the `tool_use` {id, name} of a tool named `mcp__<bus uuid>__*`, and the `tool_result` {tool_use_id, is_error} of such a call. For a failed call
 * (is_error true) the only thing taken from its text is an HTTP status number (4xx or 5xx) matched by a regex. No transcript text, tool input,
 * argument or result text is kept, printed or logged. The plugin sends nothing: the skill messages the listed sessions.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { listFolders, UUID } from './folders.mjs';
import { normUrl, clean } from './lists.mjs';
import { readSets } from './connsets.mjs';
import { switchHistory } from './rclinks.mjs';
import { streamLines, findTranscript } from './connectors.mjs';
import { claudeHome } from '../paths.mjs';

/** A transcript is read up to this much (like the pre-switch scan of the connector check). */
export const TRANSCRIPT_CAP = 256 * 1024 * 1024;
const STATUS = /\b(?:HTTP|status)[\s:=]*([45]\d\d)\b/i;
const BUS_TOOL = new RegExp(`^mcp__(${UUID.source.replace(/^\^|\$$/g, '')})__`, 'i');
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** The bus connector's uuids from the captured sets and the records' snapshots. `records`: [{rec}] as read by the caller. */
function busUuids(sets, records, busUrls) {
  const keys = new Set(busUrls.map((u) => normUrl(u)).filter(Boolean));
  const out = new Set();
  const take = (c) => {
    if (!isObj(c) || typeof c.uuid !== 'string' || !UUID.test(c.uuid) || typeof c.url !== 'string') return;
    const k = normUrl(c.url);
    if (k && keys.has(k)) out.add(c.uuid.toLowerCase());
  };
  for (const e of Object.values(sets.accounts)) for (const c of e.connectors) take(c);
  for (const r of records) if (Array.isArray(r.rec.remoteMcpServersConfig)) for (const c of r.rec.remoteMcpServersConfig) take(c);
  return out;
}

/**
 * @param {object} ctx
 * @param {{since?:number, busUrls:string[], projects?:string, now?:number}} o  `since` in ms; default: the last switch recorded
 * @returns {{since:string|null, busUuids:number, sessions:[{id,title,failed,first,last,codes:number[]}], reason:string|null}}
 */
export function busFailures(ctx, o = {}) {
  const now = o.now ?? ctx.now();
  let since = o.since;
  if (!Number.isFinite(since)) {
    const { list } = switchHistory(ctx, { rcLog: null });
    since = list.length ? list[list.length - 1].at : null;
  }
  if (!Number.isFinite(since)) return { since: null, busUuids: 0, sessions: [], reason: 'no account switch is recorded; give --since <iso date-time>' };
  const projects = o.projects ?? join(claudeHome(), 'projects');
  // one parsed copy per session id (the newest file), all folders
  const best = new Map();
  for (const f of ctx.store ? listFolders(ctx.store) : []) {
    let names; try { names = readdirSync(f.path); } catch { continue; }
    for (const n of names) {
      const m = /^(local_[0-9a-f-]{36})\.json$/i.exec(n);
      if (!m) continue;
      const p = join(f.path, n);
      let mt; try { mt = statSync(p).mtimeMs; } catch { continue; }
      const id = m[1].toLowerCase();
      if (!best.has(id) || mt > best.get(id).mt) best.set(id, { id, p, mt });
    }
  }
  const records = [];
  for (const b of best.values()) {
    let rec; try { rec = JSON.parse(readFileSync(b.p, 'utf8')); } catch { continue; }
    if (isObj(rec)) records.push({ id: b.id, rec });
  }
  const bus = busUuids(readSets(ctx), records, o.busUrls ?? []);
  if (!bus.size) return { since: new Date(since).toISOString(), busUuids: 0, sessions: [], reason: 'no connector with a bus URL is known (captured sets or session records); check connectorParity.busUrls' };
  const sessions = []; const done = new Set();
  for (const { id, rec } of records) {
    const file = findTranscript(projects, rec);
    if (!file || done.has(file)) continue;
    done.add(file);
    let mt; try { mt = statSync(file).mtimeMs; } catch { continue; }
    if (mt <= since) continue;
    const calls = new Set();        // tool_use ids of bus calls
    const stamps = [];
    const codes = new Set();
    let failed = 0;
    streamLines(file, (line) => {
      const useLine = line.includes('"tool_use"') && line.includes('mcp__');
      const resLine = line.includes('"tool_result"');
      if (!useLine && !resLine) return false;
      if (!useLine) { let hit = false; for (const id of calls) if (line.includes(id)) { hit = true; break; } if (!hit) return false; }   // a result line is parsed only when it names a bus call
      let o2; try { o2 = JSON.parse(line); } catch { return false; }
      const content = o2?.message?.content;
      if (!Array.isArray(content)) return false;
      const ts = Date.parse(o2.timestamp ?? '');
      for (const b of content) {
        if (!isObj(b)) continue;
        if (b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
          const m = BUS_TOOL.exec(b.name);
          if (m && bus.has(m[1].toLowerCase())) calls.add(b.id);
        } else if (b.type === 'tool_result' && b.is_error === true && calls.has(b.tool_use_id) && Number.isFinite(ts) && ts >= since) {
          failed += 1; stamps.push(ts);
          const text = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((x) => (isObj(x) && typeof x.text === 'string' ? x.text : '')).join(' ') : '';
          const code = STATUS.exec(text);
          if (code) codes.add(Number(code[1]));
        }
      }
      return false;
    }, TRANSCRIPT_CAP);
    if (!failed) continue;
    sessions.push({ id, title: clean(rec.title, 60), failed, first: new Date(Math.min(...stamps)).toISOString(), last: new Date(Math.max(...stamps)).toISOString(), codes: [...codes].sort((a, b) => a - b) });
  }
  sessions.sort((a, b) => (a.first < b.first ? -1 : a.first > b.first ? 1 : a.id < b.id ? -1 : 1));
  return { since: new Date(since).toISOString(), busUuids: bus.size, sessions, reason: null };
}

export function formatBusFailures(r) {
  if (r.reason) return [`bus-failures: ${r.reason}`];
  const out = [`${r.sessions.length} session(s) with failed bus calls since ${r.since}`];
  for (const s of r.sessions) out.push(`${s.id.slice(0, 14)}  ${s.title || '(untitled)'}  failed bus calls: ${s.failed}${s.codes.length ? ` (${s.codes.join(', ')})` : ''} ${s.first}..${s.last}`);
  return out;
}
