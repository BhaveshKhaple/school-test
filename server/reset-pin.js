'use strict';
/* Clears a forgotten teacher PIN or password. Tests, students and results stay. */
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { openStore } = require('./store.js');
const { PORT } = require('./http.js');

const dir = process.env.SCHOOL_TEST_DATA || path.join(__dirname, '..', 'data');
const store = openStore(dir);
const probe = net.connect(PORT, '127.0.0.1');
probe.on('connect', () => {
  probe.destroy();
  console.log('\n  School Test is still running. Close its window first, then run this again.\n');
  process.exitCode = 1;
});
probe.on('error', () => {
  const meta = store.loadAll().meta;
  if (!meta) return console.log('\n  No teacher PIN has been set yet.\n');
  store.write('meta', Object.assign({}, meta, { pin: null }));
  store.remove('sessions');
  fs.rmSync(path.join(dir, 'setup-code.txt'), { force: true }); /* online, the next start makes a new one */
  return console.log(process.env.SCHOOL_TEST_ONLINE ? 'The teacher password is cleared.' : '\n  The teacher PIN is cleared. Start School Test and choose a new one on this computer.\n');
});
