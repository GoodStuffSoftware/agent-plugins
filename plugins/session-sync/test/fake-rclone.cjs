/**
 * fake-rclone.cjs - a stand-in for rclone in the shared-start-check tests. It never touches the
 * network. It is loaded two ways:
 *   - Windows: node.exe is copied to <dir>/rclone.exe and the CLI runs with NODE_OPTIONS=--require <this file>.
 *     Node loads this file first, answers as rclone and exits before it would try to open "copyto" as a script.
 *     The preload does nothing in any process whose executable is not named rclone*, so the CLI itself is unaffected.
 *   - elsewhere: a shell script named rclone runs `node <this file> <args>`.
 *
 * Control files in the folder named by FAKE_RCLONE_DIR:
 *   mode.txt      ok | fail | missing | garbled | hang   (a read of the marker file; default ok)
 *                 hang waits for release.txt to exist, then answers as ok
 *   marker.txt    the marker text to serve (for example "othermachine|2099-01-01T00:00:00.000Z")
 *   calls.log     one line appended per marker read: "<epoch ms> <pid> read"
 *   pull.txt      fail = every command other than the marker read exits 1 (a pull that fails)
 * Every other rclone command (copy, sync, ...) succeeds and does nothing, unless pull.txt says fail.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const asExe = /^rclone/i.test(path.basename(process.execPath));
const asScript = path.basename(process.argv[1] || '') === 'fake-rclone.cjs';

if (asExe || asScript) {
  // Node turns a first argument that is not an option (here "copyto") into an absolute script path,
  // so in the exe form its basename is the real first argument.
  const args = asExe ? [path.basename(process.argv[1] || ''), ...process.argv.slice(2)] : process.argv.slice(2);
  const dir = process.env.FAKE_RCLONE_DIR;
  const read = (name, dflt = '') => { try { return fs.readFileSync(path.join(dir, name), 'utf8').trim(); } catch { return dflt; } };
  const finish = (code) => process.exit(code);

  if (args[0] === 'copyto' && /\.last-push$/.test(String(args[1] || ''))) {
    try { fs.appendFileSync(path.join(dir, 'calls.log'), `${Date.now()} ${process.pid} read\n`); } catch { /* ignore */ }
    const answer = () => {
      const mode = read('mode.txt', 'ok');
      if (mode === 'fail') return finish(1);
      if (mode === 'missing') return finish(3);
      try {
        const body = mode === 'garbled' ? 'no-separator-here' : read('marker.txt', '');
        if (!body) return finish(3);
        fs.writeFileSync(args[2], body);
      } catch { return finish(1); }
      return finish(0);
    };
    if (read('mode.txt', 'ok') === 'hang') {
      // Blocking wait: in the preload form node would otherwise go on to open "copyto" as a script.
      const t0 = Date.now();
      const nap = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(path.join(dir, 'release.txt')) && Date.now() - t0 < 60000) Atomics.wait(nap, 0, 0, 50);
      answer();
    } else answer();
  } else {
    finish(read('pull.txt') === 'fail' ? 1 : 0);
  }
}
