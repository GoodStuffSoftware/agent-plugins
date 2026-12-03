// A fake `claude` for the 0.5.25 --web tests. Env: FAKE_WEB_LOG (file: one JSON line per call), FAKE_WEB_ORG, FAKE_WEB_EMAIL, FAKE_WEB_MODE
// (connected | exit-link | hang | nolink). Only `auth status --json` and `mcp add --web <name> <url>` succeed; any other command is logged and fails.
import { appendFileSync } from 'node:fs';
const a = process.argv.slice(2);
const log = (o) => { if (process.env.FAKE_WEB_LOG) appendFileSync(process.env.FAKE_WEB_LOG, JSON.stringify(o) + '\n'); };
log({ args: a, stdinTTY: !!process.stdin.isTTY, stdoutTTY: !!process.stdout.isTTY, stderrTTY: !!process.stderr.isTTY });
if (a[0] === 'auth' && a[1] === 'status' && a.includes('--json')) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: process.env.FAKE_WEB_EMAIL ?? 'bee@example.test', orgId: process.env.FAKE_WEB_ORG, orgName: 'LEAK-ORG-NAME', subscriptionType: 'max', token: 'LEAK-TOKEN-1' }));
  process.exit(0);
}
if (a[0] === 'mcp' && a[1] === 'add' && a[2] === '--web') {
  const mode = process.env.FAKE_WEB_MODE ?? 'connected';
  if (mode === 'nolink') { console.log('nothing to do'); process.exit(0); }
  console.log(`Open https://claude.ai/customize/connectors?add=${encodeURIComponent(a[3])}. to connect ${a[3]}`);
  if (mode === 'exit-link') process.exit(0);
  if (mode === 'stopped') { console.log('Stopped waiting after 10 minutes'); process.exit(0); }
  if (mode === 'hang') setTimeout(() => process.exit(0), 60000);
  else setTimeout(() => { console.log(`${a[3]} is now connected`); process.exit(0); }, 300);
} else { console.error('refused by the fake'); process.exit(9); }
