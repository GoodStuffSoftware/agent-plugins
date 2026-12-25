/**
 * cliflags.mjs - which flags each `accounts` subcommand takes. A flag that is not listed is refused (exit 2) before anything runs, and
 * `--help` / `-h` prints the usage line and does nothing else: a typed flag must never turn into a real run (0.14.1).
 * The internal helpers launch-detached, golive-run and rc-turn-end-run are not listed: the plugin builds their arguments itself.
 */
const T = {
  ready: ['--to --live --checkpoint --no-fix --no-hold', '[--to <acct>] [--live] [--checkpoint] [--no-fix] [--no-hold]'],
  status: ['--all --remote --live', '[--all] [--remote] [--live]'],
  answer: ['', 'yes|no'],
  link: ['--now --from-hook', '[--now]'],
  rectify: ['--from-hook --dry-run --no-remote', '[--dry-run] [--no-remote]'],
  unlink: ['--when-app-exits', '[--when-app-exits]'],
  rollback: ['--exact --dry-run', '[--exact] [--dry-run]'],
  'go-live': ['--yes --no-relaunch --quit-app', '[--yes] [--no-relaunch] [--quit-app]'],
  'rc-repair': ['--stop-cli --at-turn-end --dry-run --force --verify', '<id> [--stop-cli | --at-turn-end] [--dry-run] [--force] [--verify]'],
  'rc-sweep': ['--before --dry-run', '[--before <iso>] [--dry-run]'],
  'rc-trim': ['--dry-run --id', '[--dry-run] [--id <id>]'],
  'rc-identity': ['--to --apply --days', '[--to <acct>] [--apply] [--days <n>]'],
  'rc-spawn-fix': ['--dry-run', '[--dry-run]'],
  'rc-restore': ['--if-app-stopped --live --all --dry-run', '--if-app-stopped | install-logon-task | uninstall-logon-task | --live [--all] [--dry-run]'],
  'connector-check': ['--since --dry-run --background', '[--since <iso>] [--dry-run] [--background]'],
  connectors: ['--backfill --restore-plan --to', '[--backfill] | --restore-plan [--to <acct>]'],
  'connector-add-web': ['--to --all', '<name> | --all [--to <acct>]'],
  'connector-waive': ['--account --reason --remove --list', '<name|url> [--account <acct>] [--reason <text>] | --remove <name|url> | --list'],
  'connector-approve': ['--account --org-name --provider --standing --no-standing --list --remove', '[--account <acct>] [--standing | --no-standing] [--org-name <name>] [--provider <name>=<email>] | --list | --remove'],
  'connector-stale': ['--days --all', '[--days <n>] [--all]'],
  'cli-profile': ['', 'add <folder> | remove <folder> | list | check'],
  'cli-identity': ['--profile --dry-run', 'status | capture [--profile <folder>] | align [--dry-run]'],
  'after-switch': ['--done --apply --session', '[--apply] [--session <cliId>] [--done]'],
  'bus-failures': ['--since', '[--since <iso>]'],
  plugins: ['--dry-run --account', '[mirror [--dry-run] | restore <plugin> [--account <id>]]'],
  'local-entry': ['--dry-run', 'add <name> <https url> | remove <name> | list | apply [--dry-run] | off'],
  wait: ['--reason', '[--reason <why>]'],
};

/** Flags whose next word is their value. Every other flag is a switch. */
const VALUE = {
  ready: '--to', 'rc-sweep': '--before', 'rc-trim': '--id', 'rc-identity': '--to --days', 'connector-check': '--since', connectors: '--to',
  'connector-add-web': '--to', 'connector-waive': '--account --reason --remove', 'connector-approve': '--account --org-name --provider',
  'connector-stale': '--days', 'cli-identity': '--profile', 'after-switch': '--session', 'bus-failures': '--since', plugins: '--account', wait: '--reason',
};

/**
 * The only flags that may also be written `--flag=value`: the dispatcher reads that form for these. It matches every other flag as an exact word, so
 * `--dry-run=true` would not be seen and the real command would run.
 */
const EQUALS = { ready: '--to', 'connector-waive': '--account --reason --remove', 'connector-approve': '--account --org-name --provider' };

/**
 * What one mode of a subcommand reads: its flags and how many words that are neither a flag nor a flag's value it takes, the mode word included.
 * A flag another mode reads is refused too: `local-entry off --dry-run` would otherwise run the real `off`. A subcommand not listed here has one
 * mode: every flag of its T row and no words. `w` is the first word, `has` asks whether a flag was typed.
 */
const m = (flags, count, name = '') => ({ flags, count, name });
const MODES = {
  answer: () => m('', 1),
  'rc-repair': (w, has) => (has('--verify') ? m('--verify --dry-run', 1, ' --verify') : m('--stop-cli --at-turn-end --dry-run --force', 1)),
  'rc-restore': (w, has) => (w ? m('', 1, ` ${w}`) : has('--live') ? m('--live --all --dry-run', 0, ' --live') : m('--if-app-stopped', 0, ' --if-app-stopped')),
  'connector-check': (w, has) => (has('--background') ? m('--background', 0, ' --background') : m('--since --dry-run', 0)),
  connectors: (w, has) => (has('--restore-plan') ? m('--restore-plan --to', 0, ' --restore-plan') : m('--backfill', 0)),
  'connector-add-web': (w, has) => (has('--all') ? m('--all --to', 0, ' --all') : m('--to', 1, ' <name>')),
  'connector-waive': (w, has) => (has('--list') ? m('--list', 0, ' --list') : has('--remove') ? m('--remove --account', 0, ' --remove') : m('--account --reason', 1)),
  'connector-approve': (w, has) => (has('--list') ? m('--list', 0, ' --list') : has('--remove') ? m('--remove --account --provider', 0, ' --remove') : m('--account --org-name --provider --standing --no-standing', 0)),
  'cli-profile': (w) => m('', w === 'add' || w === 'remove' ? 2 : 1, w ? ` ${w}` : ''),
  'cli-identity': (w) => m(w === 'capture' ? '--profile' : w === 'align' ? '--dry-run' : '', 1, w ? ` ${w}` : ''),
  plugins: (w) => (w === 'mirror' ? m('--dry-run', 1, ' mirror') : w === 'restore' ? m('--account', 2, ' restore') : m('', 1, w ? ` ${w}` : '')),
  'local-entry': (w) => m(w === 'apply' ? '--dry-run' : '', w === 'add' ? 3 : w === 'remove' ? 2 : 1, w ? ` ${w}` : ''),
};

/** A word that reads as a flag typed without its dashes (`dry-run`, `help`, `all`): it must never be taken as a name and run a real step. */
function flagLike(word, known) {
  const bare = word.replace(/^\p{Pd}+/u, '').replace(/[_ ]/g, '-').toLowerCase();
  return bare.replaceAll('-', '') === 'dryrun' || bare === 'help' || known.has(`--${bare}`);
}

/** Helpers the plugin starts itself: their arguments are not checked, but `--help` must not run them. */
const INTERNAL = ['launch-detached', 'golive-run', 'rc-turn-end-run'];

const words = (s) => new Set((s ?? '').split(' ').filter(Boolean));

/** null = run it; else { code: 0 (help) | 2 (unknown flag, `=value` on a switch or stray word), text }. A subcommand that is not listed is left to the dispatcher. */
export function checkFlags(sub, args) {
  const help = args.includes('--help') || args.includes('-h');
  if (!Object.hasOwn(T, sub)) return help && INTERNAL.includes(sub) ? { code: 0, text: `Usage: accounts ${sub} (internal helper; nothing was run)` } : null;
  const [flags, synopsis] = T[sub];
  const usage = `Usage: accounts ${sub} ${synopsis} [--json]`;
  if (help) return { code: 0, text: usage };
  const refuse = (why) => ({ code: 2, text: `accounts ${sub}: ${why}\n${usage}` });
  const known = new Set([...words(flags), '--json']);
  const value = words(VALUE[sub]);
  const equals = words(EQUALS[sub]);
  const typed = [];
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-')) {
      const name = a.split('=')[0];
      if (!known.has(name)) return refuse(`unknown flag ${name}`);
      if (name !== a && !equals.has(name)) return refuse(value.has(name) ? `write ${name} <value>, not ${name}=<value>` : `${name} takes no =value`);
      typed.push(name);
    } else if (!value.has(args[i - 1])) pos.push(a);
    else if (args[i - 1] !== '--reason' && flagLike(a, new Set())) return refuse(`unexpected argument ${a}`);
  }
  const mode = MODES[sub]?.(pos[0], (f) => typed.includes(f)) ?? m(flags, 0);
  const read = words(mode.flags);
  const stray = typed.find((f) => f !== '--json' && !read.has(f));
  if (stray) return refuse(`${stray} does not work with "${sub}${mode.name}"`);
  if (pos.length > mode.count) return refuse(`unexpected argument ${pos[mode.count]}`);
  const slip = pos.find((w) => flagLike(w, known));
  if (slip !== undefined) return refuse(`unexpected argument ${slip} (flags start with --)`);
  return null;
}
