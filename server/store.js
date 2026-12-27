'use strict';
/* One small JSON file per test, student and attempt. Each write goes to a temporary
   file first and is then renamed, so a power cut cannot leave half a file behind. */
const fs = require('node:fs');
const path = require('node:path');

const KEY = /^[a-z]+(-[0-9a-f]{12}){0,2}$/;

function openStore(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = (key) => {
    if (!KEY.test(key)) throw new Error('Bad storage key: ' + key);
    return path.join(dir, key + '.json');
  };

  /* Antivirus and backup programs on Windows can hold a file for a moment. */
  const retry = (action) => {
    for (let i = 0; ; i++) {
      try { return action(); } catch (e) {
        if (i >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (i + 1));
      }
    }
  };

  return {
    loadAll() {
      const all = {};
      for (const name of fs.readdirSync(dir)) {
        const key = name.slice(0, -5);
        if (!name.endsWith('.json') || !KEY.test(key)) continue;
        try { all[key] = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch (e) {
          throw new Error(`The data file ${path.join(dir, name)} cannot be read (${e.message}). Move it out of the folder and start again.`);
        }
      }
      return all;
    },
    write(key, value) {
      const target = file(key), temp = target + '.tmp';
      retry(() => {
        const fd = fs.openSync(temp, 'w');
        try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      });
      retry(() => fs.renameSync(temp, target));
    },
    remove(key) { retry(() => fs.rmSync(file(key), { force: true })); },
  };
}

module.exports = { openStore };
