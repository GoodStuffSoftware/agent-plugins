// A fake `claude` for the --web tests (0.5.25; 0.8.0 adds CLI profiles). Env: FAKE_WEB_LOG (file: one JSON line per call), FAKE_WEB_ORG, FAKE_WEB_EMAIL,
// FAKE_WEB_MODE (connected | exit-link | hang | nolink | stopped). Only `auth status --json` and `mcp add --web <name> <url>` succeed; any other command is
// logged and fails. 0.8.0: every call logs the CLAUDE_CONFIG_DIR it ran with (null when unset). FAKE_WEB_PROFILES (JSON: {"<dir>": {"email", "org", "authMethod"}})
// makes `auth status` answer per CLAUDE_CONFIG_DIR: a dir in the map answers as that login, any other dir is not signed in (like an empty folder); with no
// CLAUDE_CONFIG_DIR the FAKE_WEB_EMAIL / FAKE_WEB_ORG login answers. A `mcp add` also logs its start and end times to FAKE_WEB_LOG.phases (so a test can show two never overlap).
import { appendFileSync } from 'node:fs';
const a = process.argv.slice(2);
const log = (o, ext = '') => { if (process.env.FAKE_WEB_LOG) appendFileSync(process.env.FAKE_WEB_LOG + ext, JSON.stringify(o) + '\n'); };
const dir = process.env.CLAUDE_CONFIG_DIR ?? null;
log({ args: a, configDir: dir, stdinTTY: !!process.stdin.isTTY, stdoutTTY: !!process.stdout.isTTY, stderrTTY: !!process.stderr.isTTY, t: Date.now() });
const profiles = process.env.FAKE_WEB_PROFILES ? JSON.parse(process.env.FAKE_WEB_PROFILES) : null;
if (a[0] === 'auth' && a[1] === 'status' && a.includes('--json')) {
  let login = { email: process.env.FAKE_WEB_EMAIL ?? 'bee@example.test', orgId: process.env.FAKE_WEB_ORG, authMethod: 'claude.ai' };
  if (dir && profiles) login = profiles[dir] ? { email: profiles[dir].email, orgId: profiles[dir].org, authMethod: profiles[dir].authMethod ?? 'claude.ai' } : null;
  if (!login) { console.log(JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' })); process.exit(0); }
  console.log(JSON.stringify({ loggedIn: true, authMethod: login.authMethod, apiProvider: 'firstParty', email: login.email, orgId: login.orgId, orgName: 'LEAK-ORG-NAME', subscriptionType: 'max', token: 'LEAK-TOKEN-1' }));
  process.exit(0);
}
if (a[0] === 'mcp' && a[1] === 'add' && a[2] === '--web') {
  const mode = process.env.FAKE_WEB_MODE ?? 'connected';
  log({ phase: 'start', name: a[3], configDir: dir, t: Date.now() }, '.phases');
  process.on('exit', () => log({ phase: 'end', name: a[3], configDir: dir, t: Date.now() }, '.phases'));
  if (mode === 'nolink') { console.log('nothing to do'); process.exit(0); }
  console.log(`Open https://claude.ai/customize/connectors?add=${encodeURIComponent(a[3])}. to connect ${a[3]}`);
  if (mode === 'exit-link') process.exit(0);
  if (mode === 'stopped') { console.log('Stopped waiting after 10 minutes'); process.exit(0); }
  if (mode === 'hang') setTimeout(() => process.exit(0), 60000);
  else setTimeout(() => { console.log(`${a[3]} is now connected`); process.exit(0); }, Number(process.env.FAKE_WEB_DELAY_MS ?? 300));
} else { console.error('refused by the fake'); process.exit(9); }
