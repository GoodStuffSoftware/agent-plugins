/**
 * 0.5.30: connuse.mjs direct tests: complete vs partial last line, cache reuse, a shrunk or replaced file, subagent transcripts, the claude_ai_ name
 * sanitising and the plugin form. Fixtures in temp roots; structure only.
 */

import './sandbox-env.mjs';   // must stay the first import: a run without --import must still never touch ~/.claude/session-sync (guard: sandbox.test.mjs)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, mkdirSync, readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { usedToolIds, usedNames, sanitizeName } from '../lib/accounts/connuse.mjs';

const roots = [];
afterEach(() => { for (const d of roots.splice(0)) try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'connuse-')); roots.push(d); return d; };
const line = (tools) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: tools.map((name, i) => ({ type: 'tool_use', id: `t${i}`, name, input: {} })) } });
const OLD = '12345678-aaaa-bbbb-cccc-1234567890ab';

test('a complete last line counts; the cache resumes at the last newline', () => {
  const d = tmp(); const f = join(d, 's.jsonl'); const cache = join(d, 'cache');
  writeFileSync(f, line([`mcp__${OLD}__search`]) + '\n');
  assert.deepEqual([...usedToolIds(f, { cacheDir: cache })], [OLD]);
  assert.equal(readdirSync(cache).filter((x) => x.endsWith('.json')).length, 1);
  assert.equal(readdirSync(cache).filter((x) => !x.endsWith('.json')).length, 0, 'no .bak or tmp left behind');
});

test('a partial last line is not skipped for good: the line is read whole once it is finished', () => {
  const d = tmp(); const f = join(d, 's.jsonl'); const cache = join(d, 'cache');
  const full = line(['mcp__claude_ai_Gmail__search']);
  writeFileSync(f, line(['mcp__claude_ai_Drive__list']) + '\n' + full.slice(0, 50));
  const first = usedToolIds(f, { cacheDir: cache });
  assert.ok(first.has('claude_ai_drive'));
  assert.ok(!first.has('claude_ai_gmail'), 'the half line has no closed tool name yet');
  appendFileSync(f, full.slice(50) + '\n');
  const second = usedToolIds(f, { cacheDir: cache });
  assert.ok(second.has('claude_ai_gmail') && second.has('claude_ai_drive'));
});

test('a cache hit returns the stored ids without reading; a grown file adds the new ones', () => {
  const d = tmp(); const f = join(d, 's.jsonl'); const cache = join(d, 'cache');
  writeFileSync(f, line(['mcp__claude_ai_Drive__list']) + '\n');
  usedToolIds(f, { cacheDir: cache });
  assert.deepEqual([...usedToolIds(f, { cacheDir: cache })], ['claude_ai_drive']);
  appendFileSync(f, line(['mcp__claude_ai_Gmail__search']) + '\n');
  assert.deepEqual([...usedToolIds(f, { cacheDir: cache })].sort(), ['claude_ai_drive', 'claude_ai_gmail']);
});

test('a size below the stored offset resets the entry (the file was replaced)', () => {
  const d = tmp(); const f = join(d, 's.jsonl'); const cache = join(d, 'cache');
  writeFileSync(f, line(['mcp__claude_ai_Drive__list']) + '\n' + line(['mcp__claude_ai_Drive__list']) + '\n');
  usedToolIds(f, { cacheDir: cache });
  writeFileSync(f, line(['mcp__claude_ai_Gmail__search']) + '\n');
  assert.deepEqual([...usedToolIds(f, { cacheDir: cache })], ['claude_ai_gmail']);
});

test('an mtime that goes backwards resets the entry even when the file is not smaller', () => {
  const d = tmp(); const f = join(d, 's.jsonl'); const cache = join(d, 'cache');
  writeFileSync(f, line(['mcp__claude_ai_Drive__list']) + '\n');
  usedToolIds(f, { cacheDir: cache });
  writeFileSync(f, line(['mcp__claude_ai_Gmail__list']) + '\n' + line(['mcp__claude_ai_Gmail__list']) + '\n');
  const past = new Date(Date.now() - 3600_000);
  utimesSync(f, past, past);
  assert.deepEqual([...usedToolIds(f, { cacheDir: cache })], ['claude_ai_gmail']);
});

test('tool names in subagent transcripts count for the lead session', () => {
  const d = tmp(); const f = join(d, 'abc.jsonl'); const cache = join(d, 'cache');
  writeFileSync(f, line(['Bash']) + '\n');
  assert.deepEqual([...usedToolIds(f, { cacheDir: cache })], []);
  mkdirSync(join(d, 'abc', 'subagents'), { recursive: true });
  writeFileSync(join(d, 'abc', 'subagents', 'agent-1.jsonl'), line(['mcp__claude_ai_Gmail__search']) + '\n');
  assert.deepEqual([...usedToolIds(f, { cacheDir: cache })], ['claude_ai_gmail']);
});

test('unreadable or missing transcripts give null; message text is never read', () => {
  const d = tmp();
  assert.equal(usedToolIds(join(d, 'none.jsonl')), null);
  assert.equal(usedToolIds(null), null);
  const f = join(d, 's.jsonl');
  writeFileSync(f, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'see "name":"mcp__claude_ai_Gmail__x" here' }, { type: 'tool_use', name: 'Read' }] } }) + '\n');
  assert.deepEqual([...usedToolIds(f)], []);
});

test('claude_ai_ names are matched after the sanitising Claude Code applies, including a name that holds __', () => {
  assert.equal(sanitizeName('Gmail (work)'), 'gmail__work_');
  const d = tmp(); const f = join(d, 's.jsonl');
  writeFileSync(f, line(['mcp__claude_ai_Gmail__work___search', 'mcp__claude_ai_Google_Drive__list']) + '\n');
  const ids = usedToolIds(f);
  assert.ok(ids.has('claude_ai_gmail__work_'));
  assert.deepEqual(usedNames(ids, [{ name: 'Gmail (work)', ids: [] }, { name: 'Google Drive', ids: [] }, { name: 'Calendar', ids: [] }]), ['Gmail (work)', 'Google Drive']);
});

test('a uuid id matches the connector that held it, old or new; an unrelated one does not', () => {
  const ids = new Set([OLD]);
  assert.deepEqual(usedNames(ids, [{ name: 'Gmail', ids: [OLD.toUpperCase()] }, { name: 'Drive', ids: ['99999999-aaaa-bbbb-cccc-1234567890ab'] }]), ['Gmail']);
  assert.deepEqual(usedNames(new Set(), [{ name: 'Gmail', ids: [OLD] }]), []);
});

test('plugin-style server names (mcp__plugin_<plugin>_<server>__tool) match the connector row', () => {
  const d = tmp(); const f = join(d, 's.jsonl');
  writeFileSync(f, line(['mcp__plugin_example-bus_agent-bus__agent_list']) + '\n');
  const ids = usedToolIds(f);
  assert.ok(ids.has('plugin_example-bus_agent-bus'));
  assert.deepEqual(usedNames(ids, [{ name: 'example-bus', ids: [] }, { name: 'agent-bus', ids: [] }, { name: 'Gmail', ids: [] }]), ['example-bus', 'agent-bus']);
});
