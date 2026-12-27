'use strict';
/* Puts a backup back: node server/restore.js < backup.json
   School Test must be stopped. The data that was there is first saved beside it, and the teacher's sign-in stays as it is. */
const fs = require('node:fs');
const path = require('node:path');
const { backupOf } = require('./core.js');
const { openStore } = require('./store.js');

const dir = process.env.SCHOOL_TEST_DATA || path.join(__dirname, '..', 'data');
const ID = /^[0-9a-f]{12}$/;
let b;
try { b = JSON.parse(fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '')); } catch { b = null; }
const lists = b && b.app === 'school-test-backup' && [b.students, b.tests, b.attempts].every(Array.isArray);
if (!lists || ![...b.students, ...b.tests].every((x) => x && ID.test(x.id)) || !b.attempts.every((x) => x && ID.test(x.testId) && ID.test(x.studentId))) {
  console.error('This is not a School Test backup. Nothing was changed.');
  process.exit(1);
}

const store = openStore(dir), now = store.loadAll();
const kind = (name) => Object.fromEntries(Object.entries(now).filter(([k]) => k.startsWith(name)));
const kept = path.join(dir, `before-restore-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(kept, JSON.stringify(backupOf({ meta: now.meta, students: kind('student-'), tests: kind('test-'), attempts: kind('attempt-') })), { mode: 0o600 });

const next = {};
if (b.meta || now.meta) next.meta = Object.assign({}, now.meta, b.meta, { pin: now.meta ? now.meta.pin : null });
for (const x of b.students) next[`student-${x.id}`] = Object.assign({}, x, { tokens: [] });
for (const x of b.tests) next[`test-${x.id}`] = x;
for (const x of b.attempts) next[`attempt-${x.testId}-${x.studentId}`] = x;
for (const [key, value] of Object.entries(next)) store.write(key, value);
for (const key of Object.keys(now)) if (key !== 'sessions' && !next[key]) store.remove(key);
console.log(`Restored ${b.tests.length} tests, ${b.students.length} students and ${b.attempts.length} results. What was there before is in ${path.basename(kept)}.`);
