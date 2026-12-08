/**
 * connuse.mjs - 0.5.30: which connectors a session USES, read from its own transcript by structure only.
 *
 * A tool_use block of an assistant line carries `"name":"mcp__<server>__<tool>"`. The `<server>` is a connector uuid (the app names the tools of a remote
 * connector after it), `claude_ai_<Name>` (the name sanitised the way Claude Code does: every character outside letters, digits, `_` and `-` becomes `_`,
 * so "Gmail (work)" gives `claude_ai_Gmail__work_`), `plugin_<plugin>_<server>`, or a plain server name. Only those `name` values are read (a regex over
 * lines that are assistant records); no message text is decoded, nothing is parsed as JSON, and nothing is stored but a set of ids. A server name can hold
 * `__` itself, so every prefix of the name that ends before a `__` is kept as an id (the match then does not depend on where the tool part starts).
 *
 * Cheap on purpose (it runs in a prompt hook): the first scan reads at most MAX_SCAN bytes from the tail, the result is cached per transcript
 * (size + mtime, in `accounts/connector-use/`), and a transcript that only grew is read from where the cache stopped (the last complete line). The
 * transcripts of the session's subagents (`<session>/subagents/*.jsonl`) count too, each bounded the same way.
 */

import { openSync, readSync, closeSync, fstatSync, existsSync, readdirSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

/** Most bytes the first scan of one transcript reads (from the end). */
export const MAX_SCAN = 24 * 1024 * 1024;
/** Most subagent transcripts read for one session (newest names last in the listing; the rest are ignored). */
export const MAX_SUBAGENTS = 100;
/** Most ids kept per transcript. */
const MAX_IDS = 1000;
const TOOL_RE = /"name":"mcp__([A-Za-z0-9_.:-]+)"/g;
const SAFE_ID = /^[0-9a-f-]{36}$/i;

function addIds(rest, ids) {
  const r = rest.toLowerCase();
  for (let i = 1; i < r.length - 1; i++) if (r[i] === '_' && r[i + 1] === '_') ids.add(r.slice(0, i));
}

function scanBuffer(buf, ids) {
  let start = 0;
  for (let i = 0; i <= buf.length; i++) {
    if (i !== buf.length && buf[i] !== 0x0a) continue;
    const line = buf.subarray(start, i); start = i + 1;
    if (line.length < 40 || !line.includes('"type":"assistant"') || !line.includes('"name":"mcp__')) continue;
    for (const m of line.toString('latin1').matchAll(TOOL_RE)) addIds(m[1], ids);
  }
}

function writeCache(cacheDir, cacheFile, obj) {
  const tmp = `${cacheFile}.${process.pid}.tmp`;
  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(tmp, JSON.stringify(obj));
    renameSync(tmp, cacheFile);
  } catch { try { unlinkSync(tmp); } catch { /* ignore */ } /* a cache that did not write is only slower */ }
}

/** One transcript file: Set of ids, or null when the file cannot be read. */
function scanFile(file, cacheDir) {
  let fd;
  try { fd = openSync(file, 'r'); } catch { return null; }
  try {
    const st = fstatSync(fd);
    const key = createHash('sha256').update(file).digest('hex').slice(0, 24);
    const cacheFile = cacheDir ? join(cacheDir, `${key}.json`) : null;
    let cache = null;
    if (cacheFile) { try { cache = JSON.parse(readFileSync(cacheFile, 'utf8')); } catch { /* no cache */ } }
    const ids = new Set();
    let from = Math.max(0, st.size - MAX_SCAN);
    let fresh = true;
    // a size below the stored offset or an mtime going backwards means the file was replaced: the entry is dropped
    const usable = cache && cache.v === 1 && Array.isArray(cache.ids) && Number.isFinite(cache.offset) && cache.offset <= st.size && cache.offset >= from
      && !(Number.isFinite(cache.mtimeMs) && st.mtimeMs < cache.mtimeMs);
    if (usable) {
      if (cache.offset === st.size) return new Set(cache.ids);   // unchanged
      for (const x of cache.ids) ids.add(x);
      from = cache.offset; fresh = false;   // grown: only the new bytes
    }
    const len = st.size - from;
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) { const n = readSync(fd, buf, got, len - got, from + got); if (n <= 0) break; got += n; }
    let data = buf.subarray(0, got);
    let base = from;
    if (fresh && from > 0) { const nl = data.indexOf(0x0a); const skip = nl < 0 ? data.length : nl + 1; data = data.subarray(skip); base += skip; }   // a first scan cut mid-file starts at a line
    scanBuffer(data, ids);   // the unfinished last line is read too (a closed name in it is a real name) ...
    const nl = data.lastIndexOf(0x0a);
    const offset = base + (nl < 0 ? 0 : nl + 1);   // ... but the cache resumes at the last complete line, so a line being appended is read whole next time
    if (cacheFile) {
      const list = [...ids].slice(0, MAX_IDS);
      const same = usable && cache.offset === offset && cache.ids.length === list.length;
      if (!same) writeCache(cacheDir, cacheFile, { v: 1, offset, mtimeMs: st.mtimeMs, ids: list });
    }
    return ids;
  } catch { return null; } finally { try { closeSync(fd); } catch { /* ignore */ } }
}

/**
 * The connector ids a session's tool calls used: Set of lower-cased server ids (and their `__` prefixes), or null when the transcript cannot be read.
 * Subagent transcripts next to it are included. o: { cacheDir }
 */
export function usedToolIds(file, o = {}) {
  if (!file) return null;
  const ids = scanFile(file, o.cacheDir);
  if (!ids) return null;
  try {
    const dir = join(file.replace(/\.jsonl$/i, ''), 'subagents');
    if (existsSync(dir)) {
      for (const n of readdirSync(dir).filter((x) => /\.jsonl$/i.test(x)).slice(0, MAX_SUBAGENTS)) {
        const sub = scanFile(join(dir, n), o.cacheDir);
        if (sub) for (const x of sub) ids.add(x);
      }
    }
  } catch { /* subagents are a bonus: the main transcript's answer stands */ }
  return ids;
}

/** `<projects>/<project key>/<cliSessionId>.jsonl` for a session record: the derived key first, then every project folder (the rcrestore.mjs rule, without its imports). */
export function transcriptFor(projects, rec) {
  const id = rec?.cliSessionId;
  if (!projects || !SAFE_ID.test(id ?? '')) return null;
  const key = typeof rec.cwd === 'string' ? rec.cwd.replace(/[^a-zA-Z0-9]/g, '-') : null;
  if (key) { const p = join(projects, key, `${id}.jsonl`); if (existsSync(p)) return p; }
  let dirs; try { dirs = readdirSync(projects); } catch { return null; }
  for (const d of dirs) { const p = join(projects, d, `${id}.jsonl`); if (existsSync(p)) return p; }
  return null;
}

/** A connector name reduced for comparison with a tool id: no `claude_ai_` prefix, lower case, letters and digits only. */
export const normName = (s) => String(s ?? '').toLowerCase().replace(/^claude[_ ]ai[_ ]/, '').replace(/[^a-z0-9]/g, '');

/** A server name as Claude Code puts it into a tool name: every character outside letters, digits, `_` and `-` becomes `_` (lower case here). */
export const sanitizeName = (s) => String(s ?? '').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();

/**
 * Which of `conns` ([{name, ids:[uuid...]}]) the used tool ids point at: ids match a uuid the connector is known by (old or new), the sanitised
 * `claude_ai_<Name>` or plain server name, or a plugin-style `plugin_<plugin>_<server>` id whose plugin or server part is the connector name.
 * Returns the names, in order, once each.
 */
export function usedNames(ids, conns) {
  if (!ids || !ids.size) return [];
  const list = [...ids];
  const norms = new Set(list.map(normName));
  const plugins = list.filter((i) => i.startsWith('plugin_')).map((i) => normName(i.slice(7)));
  const out = [];
  for (const c of conns) {
    if (!c?.name || out.includes(c.name)) continue;
    const n = normName(c.name);
    const s = sanitizeName(c.name);
    const hit = (c.ids ?? []).some((u) => ids.has(String(u).toLowerCase()))
      || ids.has(`claude_ai_${s}`) || ids.has(s)
      || (n && norms.has(n))
      || (n.length >= 3 && plugins.some((p) => p.startsWith(n) || p.endsWith(n)));
    if (hit) out.push(c.name);
  }
  return out;
}
