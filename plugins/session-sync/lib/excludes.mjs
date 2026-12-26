/**
 * excludes.mjs — the one list of secret file patterns, and the glob matcher that
 * lets the incremental scan apply an rclone pattern the way rclone does.
 *
 * Full push and pull hand these patterns to rclone as `--exclude`. The
 * incremental push cannot (rclone refuses --exclude with --files-from), so its
 * scan matches the SAME strings through globToRegExp().
 */

/**
 * Files that never leave the machine and are never brought back, at any depth, in
 * every synced tree (~/.claude and the desktop session stores). The trailing `*`
 * covers backups and renamed copies: `.claude.json.backup.<n>`, `mcp.json.bak`,
 * `.deckhand-machine-oauth.json.spent-<date>`.
 */
export const SECRET_EXCLUDES = Object.freeze([
  '.credentials.json*',
  '.claude.json*',
  'mcp.json*',
  '.deckhand-bus-token*',
  '.deckhand-machine-oauth.json*',
  'agent-companion/secrets/**',
  'leak-fingerprint.key*',
  // Claude Code's per-process keys (machine-local). The `<pid>.json` files beside them keep syncing.
  'sessions/*.key*',
  // Files that connectors download (mail attachments, Drive files): projects/<project>/connector-downloads/
  'connector-downloads/**',
]);

/**
 * The owner's `extraExcludes` config value as a clean pattern list. A single
 * string counts as one pattern (never as a list of its characters). `dir/` means
 * the directory's whole content, written `dir/**` so both matchers agree.
 */
export function cleanExcludes(value) {
  const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
  return list
    .filter((p) => typeof p === 'string' && p.trim())
    .map((p) => p.trim())
    .map((p) => (p.endsWith('/') ? `${p}**` : p));
}

/**
 * cleanExcludes(), split into the patterns that compile (`patterns`) and the
 * malformed ones (`bad`). A bad one is left out of both matchers, so the caller
 * MUST report it: the files it was meant to keep private are not excluded.
 */
export function splitExcludes(value) {
  const patterns = [];
  const bad = [];
  for (const p of cleanExcludes(value)) {
    try { globToRegExp(p); patterns.push(p); } catch { bad.push(p); }
  }
  return { patterns, bad };
}

/** The log line for one malformed `extraExcludes` pattern. */
export const badExcludeWarning = (p) => `warning: extraExcludes pattern ${JSON.stringify(p)} is malformed and was SKIPPED; the files it should keep private are not excluded. Fix it in the config file.`;

/**
 * One rclone filter glob as a RegExp over a '/'-separated root-relative path.
 * A leading `/` anchors to the root, otherwise the pattern matches a whole tail
 * of the path; `*` and `?` stay inside one segment, `**` crosses them; `[...]`,
 * `{a,b}`, `{{regexp}}` and `\x` as in rclone. Case-sensitive, like rclone's
 * default. Throws on a malformed pattern: a pattern the owner added to keep a
 * file private must never be skipped silently.
 */
export function globToRegExp(glob) {
  const anchored = glob.startsWith('/');
  const g = anchored ? glob.slice(1) : glob;
  let re = '';
  let braces = 0;
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') { re += '.*'; i++; } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const end = g.indexOf(']', i + 2);
      if (end < 0) throw new Error(`invalid exclude pattern (unclosed [): ${glob}`);
      re += g.slice(i, end + 1);
      i = end;
    } else if (c === '{' && g[i + 1] === '{') {
      const end = g.indexOf('}}', i + 2);
      if (end < 0) throw new Error(`invalid exclude pattern (unclosed {{): ${glob}`);
      re += `(?:${g.slice(i + 2, end)})`;
      i = end + 1;
    } else if (c === '{') { braces++; re += '(?:'; }
    else if (c === '}' && braces) { braces--; re += ')'; }
    else if (c === ',' && braces) re += '|';
    else if (c === '\\' && i + 1 < g.length) re += `\\${g[++i]}`;
    else re += c.replace(/[.+^$()|{}\]\\]/, '\\$&');
  }
  if (braces) throw new Error(`invalid exclude pattern (unclosed {): ${glob}`);
  return new RegExp(`${anchored ? '^' : '(?:^|/)'}${re}$`);
}
