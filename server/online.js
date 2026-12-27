'use strict';
/* Starts School Test for the internet. Runs in the container, behind a web server that does HTTPS. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { startServer, PORT } = require('./http.js');
const { openStore } = require('./store.js');

const dataDir = process.env.SCHOOL_TEST_DATA || '/data';
const proxies = Math.max(1, Math.floor(Number(process.env.SCHOOL_TEST_PROXIES)) || 1);
const codeFile = path.join(dataDir, 'setup-code.txt');

/* The code stays in its file until it has been used, so a restart does not change it. */
function setupCode() {
  try { return fs.readFileSync(codeFile, 'utf8').trim(); } catch { return ''; }
}

(async () => {
  const meta = openStore(dataDir).loadAll().meta;
  const ready = !!(meta && meta.pin && meta.pin.password);
  if (ready) fs.rmSync(codeFile, { force: true });
  else if (!setupCode()) fs.writeFileSync(codeFile, crypto.randomBytes(10).toString('hex').toUpperCase().replace(/(.{5})(?=.)/g, '$1-') + '\n', { mode: 0o600 });

  await startServer({ dataDir, publicDir: path.join(__dirname, 'public'), port: Number(process.env.PORT) || PORT, online: { proxies, setupCode, onSetup: () => fs.rmSync(codeFile, { force: true }) } });
  console.log('School Test is running.' + (ready ? '' : ' It is not set up yet. To see the setup code, run: ./school-test.sh setup-code'));
})().catch((e) => {
  console.error('School Test could not start: ' + e.message);
  process.exit(1);
});

/* Everything is on disk before a request is answered, so stopping at once loses nothing. */
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
