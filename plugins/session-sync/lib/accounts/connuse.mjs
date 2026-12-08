/**
 * connuse.mjs - 0.5.30: which connectors a session USES, read from its own transcript by structure only.
 *
 * A tool_use block of an assistant line carries `"name":"mcp__<id>__<tool>"`. The `<id>` is a connector uuid (the app names the tools of a remote
 * connector after it), `claude_ai_<Name>`, or a plain server name. Only those `name` values are read (a regex over lines that are assistant records);
 * no message text is decoded, nothing is parsed as JSON, and nothing is stored but the set of ids.
 *
 * Cheap on purpose (it runs in a prompt hook): the first scan reads at most MAX_SCAN bytes from the tail, the result is cached per transcript
 * (size + mtime, in `accounts/connector-use/`), and a transcript that only grew is read from where the cache stopped.
 */

import { openSync, readSync, closeSync, fstatSync, existsSync, readdirSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeJsonAtomic } from './state.mjs';

/** Most bytes the first scan of one transcript reads (from the end). */
export const MAX_SCAN = 24 * 1024 * 1024;
const TOOL_RE = /"name":"mcp__([A-Za-z0-9_.:-]+?)__[A-Za-z0-9_.:-]+"/g;
const SAFE_ID = /^[0-9a-f-]{36}$/i;

function scanBuffer(buf, ids) {
  let start = 0;
  for (let i = 0; i <= buf.length; i++) {
    if (i !== buf.length && buf[i] !== 0x0a) continue;
    const line = buf.subarray(start, i); start = i + 1;
    if (line.length < 40 || !line.includes('"type":"assistant"') || !line.includes('"name":"mcp__')) continue;
    for (const m of line.toString('latin1').matchAll(TOOL_RE)) ids.add(m[1].toLowerCase());
  }
}

/**
 * The connector ids a transcript's tool calls used: Set of lower-cased `<id>` parts, or null when the file cannot be read.
 * o: { cacheDir }
 */
export function usedToolIds(file, o = {}) {
  if (!file) return null;
  let fd;
  try { fd = openSync(file, 'r'); } catch { return null; }
  try {
    const st = fstatSync(fd);
    const key = createHash('sha256').update(file).digest('hex').slice(0, 24);
    const cacheFile = o.cacheDir ? join(o.cacheDir, `${key}.json`) : null;
    let cache = null;
    if (cacheFile) { try { cache = JSON.parse(readFileSync(cacheFile, 'utf8')); } catch { /* no cache */ } }
    const ids = new Set();
    let from = Math.max(0, st.size - MAX_SCAN);
    if (cache && cache.v === 1 && Array.isArray(cache.ids) && Number.isFinite(cache.offset) && cache.offset <= st.size && cache.offset >= from) {
      if (cache.offset === st.size) return new Set(cache.ids);   // unchanged
      for (const x of cache.ids) ids.add(x);
      from = cache.offset;   // grown: only the new bytes
    }
    const len = st.size - from;
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) { const n = readSync(fd, buf, got, len - got, from + got); if (n <= 0) break; got += n; }
    scanBuffer(buf.subarray(0, got), ids);
    if (cacheFile) { try { mkdirSync(o.cacheDir, { recursive: true }); writeJsonAtomic(cacheFile, { v: 1, offset: from + got, mtimeMs: st.mtimeMs, ids: [...ids].slice(0, 500) }); } catch { /* a cache that did not write is only slower */ } }
    return ids;
  } catch { return null; } finally { try { closeSync(fd); } catch { /* ignore */ } }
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

/**
 * Which of `conns` ([{name, ids:[uuid...]}]) the used tool ids point at: ids match a uuid the connector is known by (old or new), or the id is a
 * `claude_ai_<Name>` / plain server name that equals the connector name. Returns the names, in order, once each.
 */
export function usedNames(ids, conns) {
  if (!ids || !ids.size) return [];
  const norms = new Set([...ids].map(normName));
  const out = [];
  for (const c of conns) {
    if (!c?.name || out.includes(c.name)) continue;
    const n = normName(c.name);
    if ((c.ids ?? []).some((u) => ids.has(String(u).toLowerCase())) || (n && norms.has(n))) out.push(c.name);
  }
  return out;
}
