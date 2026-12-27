'use strict';
/* Writes a backup of everything to the output: node server/backup.js > backup.json */
const path = require('node:path');
const { backupOf } = require('./core.js');
const { openStore } = require('./store.js');

const all = openStore(process.env.SCHOOL_TEST_DATA || path.join(__dirname, '..', 'data')).loadAll();
const kind = (name) => Object.fromEntries(Object.entries(all).filter(([k]) => k.startsWith(name)));
process.stdout.write(JSON.stringify(backupOf({ meta: all.meta, students: kind('student-'), tests: kind('test-'), attempts: kind('attempt-') })) + '\n');
