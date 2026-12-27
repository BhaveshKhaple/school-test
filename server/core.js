/*
 * School Test: every rule of the app (tests, attempts, marking), with no network
 * or disk code in it. server/http.js calls handle() for each request.
 *
 * env must provide:
 *   now()                 milliseconds since 1970
 *   randomHex(bytes)      cryptographically random hex string
 *   hashPin(pin, saltHex) slow hash of a PIN or password, as hex
 *   hashToken(token)      quick hash of a sign-in token, as hex; only hashes are stored
 *   loadAll()             { key: object, ... }
 *   write(key, object)    store durably before returning
 *   remove(key)
 *   setupCode()           online only: the code that proves who is setting up owns the server
 *
 * options.online is for a server on the internet: the teacher has a password in place of a PIN,
 * the first set-up needs the setup code, and students need the class code and the teacher's OK.
 */
'use strict';

var MAX_QUESTIONS = 200;
var LATE_AFTER_MS = 30 * 1000;
var DAY = 24 * 60 * 60 * 1000;
var TEACHER_HOURS = 12;
var STUDENT_DAYS = 30;
var FORGET_TRIES_MS = 60 * 60 * 1000, SHARED_MS = 10 * 60 * 1000;
var MAX_STUDENTS = 3000, MAX_WAITING = 300, MAX_TESTS = 2000;
var ID = /^[0-9a-f]{12}$/;

function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
function str(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/\u0000/g, '').trim().slice(0, max).trim();
}
function copy(o) { return JSON.parse(JSON.stringify(o)); }

function HttpError(status, code, message, extra) {
  this.status = status; this.code = code; this.message = message; this.extra = extra;
}
function fail(status, code, message, extra) { throw new HttpError(status, code, message, extra); }

/* Typed answers match when they differ only in case, spacing, a final full stop or the
   invisible joiners that some keyboards add to Devanagari. */
function normal(s) {
  s = String(s);
  if (s.normalize) s = s.normalize('NFC');
  return s.toLowerCase().replace(/[\u200b-\u200f\u2060\ufeff]/g, '').replace(/[\s\u00a0]+/g, ' ').trim().replace(/[.\u0964]$/, '').trim();
}

function isRight(q, value) {
  var i;
  if (value === undefined || value === null || value === '') return false;
  if (q.type === 'text') {
    for (i = 0; i < q.accepted.length; i++) if (normal(q.accepted[i]) === normal(value)) return true;
    return false;
  }
  return value === q.correct;
}

/* Everything except the teacher's password and who is signed in, so a stolen copy opens nothing by itself. */
function backupOf(data) {
  var meta = data.meta ? Object.assign({}, data.meta, { pin: null }) : null, out = { app: 'school-test-backup', v: 1, students: [], tests: [], attempts: [] }, k;
  if (meta) out.meta = meta;
  for (k in data.students) out.students.push(Object.assign({}, data.students[k], { tokens: [] }));
  for (k in data.tests) out.tests.push(data.tests[k]);
  for (k in data.attempts) out.attempts.push(data.attempts[k]);
  return out;
}

function create(env, options) {
  var online = !!(options && options.online);
  var meta = null, students = {}, tests = {}, attempts = {};
  var teacherTokens = {}, studentTokens = {}, tries = {}, swept = 0, hashed = { minute: 0, n: 0 }; /* tokens are kept as hash: end time, and hash: student id */

  function now() { return Number(env.now()); }
  function rnd(n) { return String(env.randomHex(n)); }
  function put(key, obj) { env.write(key, obj); }

  (function load() {
    var all = env.loadAll(), k, o, i;
    for (k in all) {
      if (!has(all, k)) continue;
      o = all[k];
      if (k === 'meta') meta = o;
      else if (k === 'sessions') teacherTokens = o.teacher;
      else if (k.indexOf('student-') === 0) students[o.id] = o;
      else if (k.indexOf('test-') === 0) tests[o.id] = o;
      else if (k.indexOf('attempt-') === 0) attempts[o.testId + '-' + o.studentId] = o;
    }
    for (k in students) {
      /* The first version kept the tokens themselves. */
      i = students[k].tokens.some(function (x) { return typeof x === 'string'; });
      students[k].tokens = students[k].tokens.map(function (x) { return typeof x === 'string' ? { hash: String(env.hashToken(x)), until: now() + STUDENT_DAYS * DAY } : x; });
      if (i) put('student-' + k, students[k]);
      for (i = 0; i < students[k].tokens.length; i++) studentTokens[students[k].tokens[i].hash] = k;
    }
    if (online && meta && !meta.classCode) { meta.classCode = newCode(); meta.join = 'ask'; put('meta', meta); }
  })();

  /* A PIN from a computer at school is too weak for the internet, so going online asks for a password first. */
  function ready() { return !!(meta && meta.pin && !!meta.pin.password === online); }
  function newId(pool) { var id; do { id = rnd(6); } while (has(pool, id)); return id; }
  function newDigits(n) { var out = '', b; while (out.length < n) { b = parseInt(rnd(1), 16); if (b < 250) out += b % 10; } return out; }
  function newCode() { var abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789', out = '', b; while (out.length < 6) { b = parseInt(rnd(1), 16); if (b < abc.length * 8) out += abc.charAt(b % abc.length); } return out; }
  function plainCode(c) { return typeof c === 'string' ? c.toUpperCase().replace(/[^A-Z0-9]/g, '') : ''; }
  function secret(pin) { var salt = rnd(16); return { salt: salt, hash: String(env.hashPin(pin, salt)) }; }
  function matches(pin, s) { return String(env.hashPin(pin, s.salt)) === s.hash; }

  /* Five wrong PINs, then a wait that doubles each time (30 s up to 10 min). An hour without a wrong try starts afresh.
     Online, limits that a whole school shares through one address are gentler: a flat 30 s, counted over 10 minutes. */
  function checkWait(key) {
    var t = tries[key];
    if (t && t.until > now()) {
      var s = Math.ceil((t.until - now()) / 1000);
      fail(429, 'wait', 'Too many wrong tries. Try again in ' + (s > 90 ? Math.ceil(s / 60) + ' minutes.' : s + ' seconds.'));
    }
  }
  function wrong(key, limit) {
    var t = tries[key], k, shared = online && limit;
    if (!t || (shared ? now() - t.first > SHARED_MS : now() - t.last > FORGET_TRIES_MS)) {
      if (!t && now() - swept > 60000) { swept = now(); for (k in tries) if (now() - tries[k].last > FORGET_TRIES_MS) delete tries[k]; }
      t = tries[key] = { n: 0, until: 0, first: now() };
    }
    t.n++; t.last = now();
    limit = limit || 5;
    if (t.n >= limit) t.until = now() + (shared ? 30 : Math.min(600, 30 * Math.pow(2, t.n - limit))) * 1000;
  }

  /* Checking a password is slow on purpose, so strangers guessing from many addresses at once must not take all the time. */
  function teacherHash() {
    var m = Math.floor(now() / 60000);
    if (!online) return;
    if (hashed.minute !== m) hashed = { minute: m, n: 0 };
    if (++hashed.n > 60) fail(429, 'busy', 'Too many people are trying to sign in as the teacher. Wait a minute and try again.');
  }

  function pinOk(pin, min) { return typeof pin === 'string' && /^\d+$/.test(pin) && pin.length >= min && pin.length <= 12; }

  /* What the teacher signs in with: a password online, a PIN on a computer at school. */
  function teacherSecret(v) {
    if (online) {
      if (typeof v !== 'string' || v.trim().length < 10 || v.length > 200) fail(400, 'pin', 'Choose a password of 10 or more characters.');
      if (/^(.)\1*$/.test(v) || /^\d+$/.test(v)) fail(400, 'pin', 'Choose a password that is not only numbers or one repeated character.');
      return Object.assign(secret(v), { password: true });
    }
    if (!pinOk(v, 6)) fail(400, 'pin', 'Choose a PIN of 6 or more digits.');
    return secret(v);
  }
  var WORD = online ? 'password' : 'PIN';

  /* ---------- tests ---------- */

  function cleanQuestion(q, pool) {
    q = q || {};
    var type = q.type === 'text' || q.type === 'truefalse' ? q.type : 'choice';
    var out = {
      id: typeof q.id === 'string' && ID.test(q.id) && !has(pool, q.id) ? q.id : newId(pool),
      type: type, text: str(q.text, 2000),
      marks: Math.min(100, Math.max(1, Math.round(Number(q.marks)) || 1))
    };
    pool[out.id] = 1;
    var i, list;
    if (type === 'text') {
      out.accepted = [];
      list = q.accepted instanceof Array ? q.accepted : [];
      for (i = 0; i < list.length && out.accepted.length < 20; i++) if (str(list[i], 300)) out.accepted.push(str(list[i], 300));
    } else {
      out.options = [];
      list = type === 'truefalse' ? ['True', 'False'] : (q.options instanceof Array ? q.options : []);
      for (i = 0; i < list.length && i < 6; i++) out.options.push(str(list[i], 500));
      out.correct = typeof q.correct === 'number' && q.correct >= 0 && q.correct < out.options.length && q.correct % 1 === 0 ? q.correct : null;
    }
    return out;
  }

  function cleanTest(b, into) {
    var qs = b.questions instanceof Array ? b.questions : [], pool = {}, i;
    if (qs.length > MAX_QUESTIONS) fail(400, 'too_many', 'A test can have up to ' + MAX_QUESTIONS + ' questions.');
    into.title = str(b.title, 150) || 'Untitled test';
    into.subject = str(b.subject, 80);
    into.instructions = str(b.instructions, 2000);
    into.minutes = Math.min(600, Math.max(0, Math.round(Number(b.minutes)) || 0));
    into.answers = b.answers === 'closed' ? 'closed' : 'now';
    into.questions = [];
    for (i = 0; i < qs.length; i++) into.questions.push(cleanQuestion(qs[i], pool));
    return into;
  }

  function problems(t) {
    var out = [], i, j, q, n, seen;
    if (!t.questions.length) out.push({ q: null, text: 'Add at least one question.' });
    for (i = 0; i < t.questions.length; i++) {
      q = t.questions[i]; n = i + 1;
      if (!q.text) out.push({ q: q.id, text: 'Question ' + n + ' has no question text.' });
      if (q.type === 'text') {
        if (!q.accepted.length) out.push({ q: q.id, text: 'Question ' + n + ' has no correct answer.' });
        continue;
      }
      if (q.options.length < 2) out.push({ q: q.id, text: 'Question ' + n + ' needs at least two options.' });
      seen = {};
      for (j = 0; j < q.options.length; j++) {
        if (!q.options[j]) { out.push({ q: q.id, text: 'Question ' + n + ' has an empty option.' }); break; }
        if (has(seen, 'o' + q.options[j])) { out.push({ q: q.id, text: 'Question ' + n + ' has the same option twice.' }); break; }
        seen['o' + q.options[j]] = 1;
      }
      if (q.correct === null) out.push({ q: q.id, text: 'Question ' + n + ' has no correct answer marked.' });
    }
    return out;
  }

  function total(t) { var n = 0, i; for (i = 0; i < t.questions.length; i++) n += t.questions[i].marks; return n; }
  function attemptsOf(testId) { var out = [], k; for (k in attempts) if (attempts[k].testId === testId) out.push(attempts[k]); return out; }
  function getTest(id) { return has(tests, id) ? tests[id] : fail(404, 'no_test', 'This test is no longer there.'); }
  /* Changes are made on a copy that takes effect only once it is on disk, so nothing is
     ever reported as saved that a restart would lose. */
  function getAttempt(t, sid) { var k = t.id + '-' + sid; return has(attempts, k) ? copy(attempts[k]) : null; }
  function saveTest(t) { put('test-' + t.id, t); tests[t.id] = t; }
  function saveAttempt(a) { var k = a.testId + '-' + a.studentId; put('attempt-' + k, a); attempts[k] = a; }

  /* Once someone has started, only the answer key, marks and wording around the questions may change. */
  function sameShape(a, b) {
    var i;
    if (a.questions.length !== b.questions.length) return false;
    for (i = 0; i < a.questions.length; i++) {
      var x = a.questions[i], y = b.questions[i];
      if (x.id !== y.id || x.type !== y.type || x.text !== y.text) return false;
      if (JSON.stringify(x.options || null) !== JSON.stringify(y.options || null)) return false;
    }
    return true;
  }

  /* ---------- marking: always worked out here, from the current answer key ---------- */

  function mark(t, a) {
    var score = 0, i, q, items = [];
    for (i = 0; i < t.questions.length; i++) {
      q = t.questions[i];
      var v = has(a.answers, q.id) ? a.answers[q.id] : null, right = isRight(q, v);
      if (right) score += q.marks;
      var item = { id: q.id, type: q.type, text: q.text, marks: q.marks, yours: v, right: right };
      if (q.type === 'text') item.accepted = q.accepted; else { item.options = q.options; item.correct = q.correct; }
      items.push(item);
    }
    var max = total(t);
    return { score: score, total: max, percent: max ? Math.round(score * 100 / max) : 0, items: items };
  }

  function takeAnswers(t, a, b) {
    var given = b && b.answers && typeof b.answers === 'object' ? b.answers : null, i, q, v, out = {};
    if (!given) return;
    var rev = Math.floor(Number(b.rev)) || 0;
    if (rev < a.rev) return; /* an older save that arrived late */
    for (i = 0; i < t.questions.length; i++) {
      q = t.questions[i];
      if (!has(given, q.id)) continue;
      v = given[q.id];
      if (q.type === 'text') { if (typeof v === 'string' && str(v, 500)) out[q.id] = str(v, 500); }
      else if (typeof v === 'number' && v % 1 === 0 && v >= 0 && v < q.options.length) out[q.id] = v;
    }
    a.answers = out; a.rev = rev;
  }

  function finish(a, auto) {
    a.submittedAt = now(); a.auto = !!auto;
    var over = a.endsAt ? a.submittedAt - a.endsAt : 0;
    if (!auto) a.lateSec = over > LATE_AFTER_MS ? Math.round(over / 1000) : 0; /* collected: keep what late saves recorded */
  }

  function shown(t) { return t.answers === 'now' || t.state === 'closed'; }

  /* ---------- student side ---------- */

  function studentTest(t, a) {
    var out = {
      id: t.id, title: t.title, subject: t.subject, instructions: t.instructions, minutes: t.minutes,
      count: t.questions.length, total: total(t), open: t.state === 'open',
      status: !a ? 'new' : a.submittedAt ? 'done' : 'doing'
    };
    if (a) { out.startedAt = a.startedAt; out.endsAt = a.endsAt; }
    if (a && a.submittedAt) {
      out.submittedAt = a.submittedAt; out.resultReady = shown(t);
      /* No score yet for a collected test: this student may still have newer answers to send. */
      if (out.resultReady && !(a.auto && !a.resultSeenAt)) { var m = mark(t, a); out.score = m.score; out.percent = m.percent; }
    }
    return out;
  }

  /* What a student gets while the test is on. The answer key never goes in here. */
  function paper(t, a) {
    var qs = [], i, q, o;
    for (i = 0; i < t.questions.length; i++) {
      q = t.questions[i];
      o = { id: q.id, type: q.type, text: q.text, marks: q.marks };
      if (q.type !== 'text') o.options = q.options;
      qs.push(o);
    }
    return { test: studentTest(t, a), questions: qs, answers: a.answers, rev: a.rev, startedAt: a.startedAt, endsAt: a.endsAt, now: now() };
  }

  function studentLogin(b, ip) {
    var roll = str(b.roll, 30), name = str(b.name, 80), pin = b.pin, rollKey = normal(roll), k, s = null, all = 0, waiting = 0;
    /* One roll number, and one address trying many. Online a whole class can share one address, so that limit is higher,
       and tries on a roll number count together from everywhere. */
    var key = 's|' + (online ? '' : ip + '|') + rollKey, device = 'd|' + ip, deviceLimit = online ? 200 : 15;
    if (!ready()) fail(503, 'not_ready', 'The teacher has not finished setting up yet.');
    if (online) {
      checkWait(device);
      if (plainCode(b.code) !== meta.classCode) { wrong(device, deviceLimit); fail(403, 'class_code', 'That class code is not right. Ask your teacher for it.'); }
    }
    if (!roll) fail(400, 'roll', 'Enter your roll number.');
    for (k in students) { all++; if (students[k].waiting) waiting++; if (students[k].rollKey === rollKey) s = students[k]; }
    if (s) {
      checkWait(key); checkWait(device);
      if (!pinOk(pin, 4) || !s.pin || !matches(pin, s.pin)) { wrong(key); wrong(device, deviceLimit); fail(403, 'wrong_pin', 'That PIN does not match roll number ' + s.roll + '. If you forgot it, ask your teacher for a new one.'); }
    } else {
      if (!pinOk(pin, online ? 6 : 4)) fail(400, 'pin', 'Choose a PIN of ' + (online ? 6 : 4) + ' or more digits.');
      if (online && (/^(\d)\1*$/.test(pin) || '01234567890123'.indexOf(pin) >= 0 || '98765432109876'.indexOf(pin) >= 0)) fail(400, 'pin', 'That PIN is too easy to guess. Choose another one.');
      if (!name) fail(400, 'name', 'This is your first time, so enter your name too.');
      if (online && meta.join === 'closed') fail(403, 'join_closed', 'Your teacher is not letting new students join now. Check your roll number, or ask your teacher.');
      if (all >= MAX_STUDENTS || waiting >= MAX_WAITING) fail(403, 'full', 'No more students can join now. Ask your teacher.');
      s = { id: newId(students), roll: roll, rollKey: rollKey, name: name, pin: secret(pin), tokens: [], createdAt: now() };
      if (online && meta.join !== 'open') s.waiting = true;
    }
    delete tries[key];
    var token = rnd(24), hash = String(env.hashToken(token)), next = Object.assign({}, s), gone;
    next.tokens = s.tokens.filter(function (x) { return x.until > now(); }).concat({ hash: hash, until: now() + STUDENT_DAYS * DAY }).slice(-5);
    put('student-' + s.id, next);
    gone = s.tokens; students[s.id] = next;
    gone.forEach(function (x) { delete studentTokens[x.hash]; });
    next.tokens.forEach(function (x) { studentTokens[x.hash] = next.id; });
    return { token: token, student: { roll: s.roll, name: s.name }, school: meta.school };
  }

  function studentOf(token) {
    var hash = token ? String(env.hashToken(token)) : '', s = hash && has(studentTokens, hash) ? students[studentTokens[hash]] : null;
    return s && s.tokens.some(function (x) { return x.hash === hash && x.until > now(); }) ? { s: s, hash: hash } : null;
  }

  function studentRoute(m, p, b, token, ip) {
    if (m === 'POST' && p[0] === 'login' && p.length === 1) return studentLogin(b, ip);
    var who = ready() && studentOf(token);
    if (!who) fail(401, 'login', 'Please sign in again.');
    var s = who.s, sid = s.id, t, a, k, out;

    if (m === 'POST' && p[0] === 'logout') {
      delete studentTokens[who.hash];
      s.tokens = s.tokens.filter(function (x) { return x.hash !== who.hash; });
      put('student-' + s.id, s);
      return {};
    }
    if (p[0] !== 'tests') fail(404, 'not_found', 'Not found.');
    if (s.waiting) {
      if (m === 'GET' && p.length === 1) return { waiting: true, tests: [], student: { roll: s.roll, name: s.name }, school: meta.school, now: now() };
      fail(403, 'waiting', 'Your teacher has not let you in yet.');
    }
    if (m === 'GET' && p.length === 1) {
      out = [];
      for (k in tests) {
        t = tests[k]; a = getAttempt(t, sid);
        if (t.state === 'open' || a) out.push(studentTest(t, a));
      }
      out.sort(function (x, y) { return (y.submittedAt || 0) - (x.submittedAt || 0) || (tests[y.id].openedAt || 0) - (tests[x.id].openedAt || 0); });
      return { tests: out, student: { roll: s.roll, name: s.name }, school: meta.school, now: now() };
    }
    t = getTest(p[1]); a = getAttempt(t, sid);

    if (m === 'POST' && p[2] === 'start') {
      if (!a) {
        if (t.state !== 'open') fail(409, 'closed', 'This test is closed.');
        a = { testId: t.id, studentId: sid, startedAt: now(), endsAt: null, answers: {}, rev: 0, submittedAt: null, auto: false, lateSec: 0, resultSeenAt: null };
        if (t.minutes) a.endsAt = a.startedAt + t.minutes * 60000;
        saveAttempt(a);
      }
      if (a.submittedAt) fail(409, 'submitted', 'You have already handed in this test.');
      return paper(t, a);
    }
    if (!a) fail(409, 'not_started', 'Start the test first.');
    /* A phone that was offline must not hand its old answers into a new attempt the teacher allowed. */
    if (m === 'POST' && b.startedAt && b.startedAt !== a.startedAt) fail(409, 'not_started', 'This test was started again.');

    if (m === 'POST' && p[2] === 'save') {
      if (a.submittedAt) fail(409, 'submitted', 'This test has already been handed in.');
      k = JSON.stringify(a.answers); takeAnswers(t, a, b);
      if (a.endsAt && now() > a.endsAt + LATE_AFTER_MS && JSON.stringify(a.answers) !== k) a.lateSec = Math.round((now() - a.endsAt) / 1000);
      saveAttempt(a);
      return { rev: a.rev, now: now(), endsAt: a.endsAt };
    }
    if (m === 'POST' && p[2] === 'submit') {
      if (!a.submittedAt) {
        takeAnswers(t, a, b); finish(a, false); saveAttempt(a);
      } else if (a.auto && !a.resultSeenAt && b && Number(b.rev) > a.rev) {
        /* The test was collected while this student was offline. Keep the newer answers and flag them as late. */
        var was = a.submittedAt;
        takeAnswers(t, a, b);
        a.submittedAt = now(); a.auto = false;
        a.lateSec = Math.max(1, Math.round((a.submittedAt - (a.endsAt ? Math.min(a.endsAt, was) : was)) / 1000));
        saveAttempt(a);
      }
      return { test: studentTest(t, a) };
    }
    if (m === 'GET' && p[2] === 'result') {
      if (!a.submittedAt) fail(409, 'not_submitted', 'Hand in the test to see your result.');
      if (!shown(t)) return { held: true, test: studentTest(t, a) };
      if (!a.resultSeenAt) { a.resultSeenAt = now(); saveAttempt(a); }
      return { test: studentTest(t, a), result: mark(t, a) };
    }
    return fail(404, 'not_found', 'Not found.');
  }

  /* ---------- teacher side ---------- */

  function saveSessions(next) { put('sessions', { teacher: next }); teacherTokens = next; }
  function newTeacherToken(others) {
    var t = rnd(24), next = {}, k;
    for (k in others) if (others[k] > now()) next[k] = others[k];
    next[String(env.hashToken(t))] = now() + TEACHER_HOURS * 3600000;
    saveSessions(next);
    return t;
  }

  function teacherTest(t, mine) {
    var list = mine || attemptsOf(t.id), i, done = 0;
    for (i = 0; i < list.length; i++) if (list[i].submittedAt) done++;
    return { id: t.id, title: t.title, subject: t.subject, minutes: t.minutes, state: t.state, answers: t.answers, count: t.questions.length, total: total(t),
      doing: list.length - done, done: done, createdAt: t.createdAt, openedAt: t.openedAt, closedAt: t.closedAt };
  }

  function row(t, a) {
    var s = students[a.studentId] || { roll: '?', name: 'Removed student' }, m = mark(t, a);
    return { studentId: a.studentId, roll: s.roll, name: s.name, startedAt: a.startedAt, endsAt: a.endsAt, submittedAt: a.submittedAt, auto: a.auto, lateSec: a.lateSec,
      timeUp: !a.submittedAt && !!a.endsAt && now() > a.endsAt + LATE_AFTER_MS, answered: Object.keys(a.answers).length,
      score: a.submittedAt ? m.score : null, total: m.total, percent: a.submittedAt ? m.percent : null };
  }
  function byRoll(x, y) {
    var a = parseInt(x.roll, 10), b = parseInt(y.roll, 10);
    if (!isNaN(a) && !isNaN(b) && a !== b) return a - b;
    return x.roll < y.roll ? -1 : x.roll > y.roll ? 1 : 0;
  }

  function results(t) {
    var list = attemptsOf(t.id), rows = [], stats = [], i, j, sum = 0, n = 0;
    for (i = 0; i < t.questions.length; i++) stats.push({ id: t.questions[i].id, text: t.questions[i].text, right: 0, of: 0 });
    for (i = 0; i < list.length; i++) {
      var r = row(t, list[i]); rows.push(r);
      if (!r.submittedAt) continue;
      n++; sum += r.percent;
      for (j = 0; j < t.questions.length; j++) {
        stats[j].of++;
        if (isRight(t.questions[j], list[i].answers[t.questions[j].id])) stats[j].right++;
      }
    }
    rows.sort(byRoll);
    return { test: teacherTest(t), rows: rows, questions: stats, average: n ? Math.round(sum / n) : null };
  }

  function teacherRoute(m, p, b, token, ip, local) {
    var t, a, k, list, i, s, key = 't|' + ip, limit = online ? 20 : 5, hash = token ? String(env.hashToken(token)) : '', next;
    if (p[0] === 'status' && m === 'GET') return { ready: ready(), school: meta ? meta.school : '', local: local, online: online };
    if (p[0] === 'setup' && m === 'POST') {
      /* A stranger must not be able to claim the teacher view first. At school only the computer itself may do this;
         online it takes the setup code, which only the owner of the server can read. */
      if (ready()) fail(409, 'ready', 'The teacher ' + WORD + ' is already set.');
      if (online) {
        checkWait('setup|' + ip);
        if (!plainCode(b.code) || plainCode(b.code) !== plainCode(env.setupCode())) { wrong('setup|' + ip); fail(403, 'setup_code', 'That setup code is not right.'); }
      } else if (!local) fail(403, 'computer_only', 'Set the teacher PIN on the computer that runs School Test.');
      if (!str(b.school, 80)) fail(400, 'school', 'Enter your school or class name.');
      next = Object.assign({ v: 1, createdAt: now() }, meta, { school: str(b.school, 80), pin: teacherSecret(b.pin) });
      if (online && !next.classCode) { next.classCode = newCode(); next.join = 'ask'; }
      put('meta', next); meta = next;
      delete tries['setup|' + ip];
      return { token: newTeacherToken({}), school: meta.school };
    }
    if (!ready()) fail(409, 'setup', online ? 'School Test is not set up yet.' : 'Set the teacher PIN on the computer that runs School Test.');
    if (p[0] === 'login' && m === 'POST') {
      checkWait(key); teacherHash();
      if (typeof b.pin !== 'string' || b.pin.length > 200 || !matches(b.pin, meta.pin)) { wrong(key, limit); checkWait(key); fail(403, 'wrong_pin', 'That ' + WORD + ' is not right.'); }
      delete tries[key];
      return { token: newTeacherToken(teacherTokens), school: meta.school };
    }
    if (!hash || !has(teacherTokens, hash) || teacherTokens[hash] < now()) fail(401, 'login', 'Enter the teacher ' + WORD + '.');
    if (p[0] === 'logout' && m === 'POST') { next = Object.assign({}, teacherTokens); delete next[hash]; saveSessions(next); return {}; }
    if (p[0] === 'pin' && m === 'POST') {
      checkWait(key);
      if (typeof b.old !== 'string' || b.old.length > 200 || !matches(b.old, meta.pin)) { wrong(key, limit); fail(403, 'wrong_pin', 'The current ' + WORD + ' is not right.'); }
      next = Object.assign({}, meta, { pin: teacherSecret(b.pin) });
      delete tries[key];
      saveSessions({}); /* other devices must enter the new one */
      put('meta', next); meta = next;
      return { token: newTeacherToken({}) };
    }
    if (p[0] === 'school' && m === 'POST') {
      if (!str(b.school, 80)) fail(400, 'school', 'Enter your school or class name.');
      next = Object.assign({}, meta, { school: str(b.school, 80) });
      put('meta', next); meta = next;
      return { school: meta.school };
    }
    if (p[0] === 'backup' && m === 'GET') return backupOf({ meta: meta, students: students, tests: tests, attempts: attempts });
    if (p[0] === 'join' && m === 'POST' && online) {
      next = Object.assign({}, meta);
      if (b.newCode === true) next.classCode = newCode();
      if (b.join === 'ask' || b.join === 'open' || b.join === 'closed') next.join = b.join;
      put('meta', next); meta = next;
      return { classCode: meta.classCode, join: meta.join };
    }

    if (p[0] === 'students') {
      if (m === 'GET' && p.length === 1) {
        list = [];
        for (k in students) list.push({ id: k, roll: students[k].roll, name: students[k].name, waiting: !!students[k].waiting });
        return Object.assign({ students: list.sort(byRoll) }, online ? { classCode: meta.classCode, join: meta.join } : {});
      }
      s = has(students, p[1]) ? students[p[1]] : fail(404, 'no_student', 'This student is no longer there.');
      if (m === 'POST' && p[2] === 'reset-pin') {
        /* The teacher passes the new PIN on. Letting the next person choose one would hand the roll number to anyone. */
        k = newDigits(6);
        signOut(s); s.pin = secret(k); put('student-' + s.id, s);
        for (i in tries) if (i === 's|' + s.rollKey || (i.indexOf('s|') === 0 && i.slice(-s.rollKey.length - 1) === '|' + s.rollKey)) delete tries[i];
        return { pin: k };
      }
      if (m === 'POST' && p[2] === 'approve') { next = Object.assign({}, s); delete next.waiting; put('student-' + s.id, next); students[s.id] = next; return {}; }
      if (m === 'DELETE' && p.length === 2) {
        signOut(s);
        for (k in attempts) if (attempts[k].studentId === s.id) { env.remove('attempt-' + k); delete attempts[k]; }
        env.remove('student-' + s.id); delete students[s.id];
        return {};
      }
    }

    if (p[0] === 'tests') {
      if (p.length === 1 && m === 'GET') {
        list = [];
        next = {};
        for (k in attempts) (next[attempts[k].testId] = next[attempts[k].testId] || []).push(attempts[k]);
        for (k in tests) list.push(teacherTest(tests[k], next[k] || []));
        list.sort(function (x, y) { return y.createdAt - x.createdAt; });
        return { tests: list, school: meta.school };
      }
      if (p.length === 1 && m === 'POST') {
        if (Object.keys(tests).length >= MAX_TESTS) fail(400, 'too_many', 'Delete some old tests first.');
        t = cleanTest(b, { id: newId(tests), state: 'draft', createdAt: now(), openedAt: null, closedAt: null });
        saveTest(t);
        return { test: t, problems: problems(t) };
      }
      t = getTest(p[1]);
      if (p.length === 2 && m === 'GET') return { test: t, locked: attemptsOf(t.id).length > 0, problems: problems(t) };
      if (p.length === 2 && m === 'PUT') {
        var edited = cleanTest(b, copy(t));
        if (attemptsOf(t.id).length && !sameShape(t, edited)) fail(409, 'locked', 'Students have started this test, so its questions and options can no longer change. You can still correct the answers and marks.');
        if (t.state !== 'draft' && problems(edited).length) fail(400, 'problems', problems(edited)[0].text, { problems: problems(edited) });
        saveTest(edited);
        return { test: edited, problems: problems(edited) };
      }
      if (p.length === 2 && m === 'DELETE') {
        list = attemptsOf(t.id);
        env.remove('test-' + t.id); delete tests[t.id];
        for (i = 0; i < list.length; i++) { k = list[i].testId + '-' + list[i].studentId; env.remove('attempt-' + k); delete attempts[k]; }
        return {};
      }
      if (p[2] === 'open' && m === 'POST') {
        if (problems(t).length) fail(400, 'problems', problems(t)[0].text, { problems: problems(t) });
        t = copy(t); t.state = 'open'; t.openedAt = now(); t.closedAt = null; saveTest(t);
        return { test: teacherTest(t) };
      }
      if (p[2] === 'close' && m === 'POST') {
        if (t.state !== 'open') fail(409, 'not_open', 'This test is not open.');
        /* Collect first: if the power goes halfway the test is still open and can be closed again. */
        list = attemptsOf(t.id);
        for (i = 0; i < list.length; i++) if (!list[i].submittedAt) { a = copy(list[i]); finish(a, true); saveAttempt(a); }
        t = copy(t); t.state = 'closed'; t.closedAt = now(); saveTest(t);
        return { test: teacherTest(t) };
      }
      if (p[2] === 'results' && m === 'GET') return results(t);
      if (p[2] === 'attempts' && p[3]) {
        a = getAttempt(t, p[3]) || fail(404, 'no_attempt', 'This student has not taken the test.');
        if (m === 'GET' && p.length === 4) return { row: row(t, a), test: teacherTest(t), result: mark(t, a) };
        if (m === 'POST' && p[4] === 'collect') { if (!a.submittedAt) { finish(a, true); saveAttempt(a); } return {}; }
        if (m === 'DELETE' && p.length === 4) { env.remove('attempt-' + t.id + '-' + a.studentId); delete attempts[t.id + '-' + a.studentId]; return {}; }
      }
    }
    return fail(404, 'not_found', 'Not found.');
  }
  function signOut(s) { var i; for (i = 0; i < s.tokens.length; i++) delete studentTokens[s.tokens[i].hash]; s.tokens = []; }

  function route(req) {
    var path = String(req.path || '').split('?')[0], p = path.split('/').filter(function (x) { return x; });
    var m = String(req.method || 'GET').toUpperCase(), b = req.body && typeof req.body === 'object' ? req.body : {};
    if (p[0] !== 'api') fail(404, 'not_found', 'Not found.');
    if (p[1] === 'hello' && m === 'GET') return { app: 'school-test', v: 2, ready: ready(), online: online, school: meta ? meta.school : '' };
    if (p[1] === 'student') return studentRoute(m, p.slice(2), b, req.token, String(req.ip || ''));
    if (p[1] === 'teacher') return teacherRoute(m, p.slice(2), b, req.token, String(req.ip || ''), req.local === true);
    return fail(404, 'not_found', 'Not found.');
  }

  /* { method, path, body, token, ip, local } in, { status, body } out. Never throws. */
  function handle(req) {
    try {
      return { status: 200, body: route(req) };
    } catch (e) {
      if (!(e instanceof HttpError)) {
        console.error(e);
        return { status: 500, body: { error: 'server', message: 'Something went wrong in School Test. Try again.' } };
      }
      return { status: e.status, body: Object.assign({ error: e.code, message: e.message }, e.extra) };
    }
  }

  /* Is this someone who is signed in and let in? Others may only send small requests. */
  function knows(token) {
    var h = token ? String(env.hashToken(token)) : '', who = studentOf(token);
    return !!h && ((has(teacherTokens, h) && teacherTokens[h] > now()) || !!(who && !who.s.waiting));
  }

  return { handle: handle, knows: knows };
}

module.exports = { create: create, backupOf: backupOf };
