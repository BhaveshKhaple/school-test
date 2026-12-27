'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('./core.js');
const { openStore } = require('./store.js');

const PORT = 4747;
const MAX_BODY = 1024 * 1024;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.ttf': 'font/ttf' };

function isLoopback(ip) { return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'; }
/* The address bar must also say this computer, so another website cannot pose as it. */
function isLocalHost(host) { return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host || ''); }
/* Browsers name the website a request comes from; any page open on this computer could send one here. */
function isLocalOrigin(origin) { return !origin || isLocalHost(origin.replace(/^https?:\/\//i, '')); }

/* Who is asking, when a web server in front passes requests on. Each web server adds the address it saw at the end of
   X-Forwarded-For, so only the last ones can be trusted; anything before them was typed by the visitor. */
function clientIp(req, proxies) {
  const list = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  const ip = (list[list.length - proxies] || req.socket.remoteAddress || '').replace(/^::ffff:(?=\d+\.)/, '');
  /* One home or phone has a whole IPv6 block to itself, so count the block. */
  if (!ip.includes(':')) return ip.slice(0, 45);
  const [head, tail] = ip.split('::').map((x) => x.split(':').filter(Boolean));
  return (tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head).slice(0, 4).join(':').slice(0, 45);
}

/* True while key has been used at most `max` times in the current minute. */
function perMinute(now) {
  let minute = 0, seen = new Map();
  return (key, max) => {
    const m = Math.floor(now() / 60000);
    if (m !== minute) { minute = m; seen = new Map(); }
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    return n <= max;
  };
}

/* Resolves to an http.Server that is already listening.
   online: { proxies, setupCode() } for a server on the internet behind a web server that does HTTPS. */
function startServer({ dataDir, publicDir, port = PORT, host, now = Date.now, online = null }) {
  const allow = perMinute(now);
  const app = core.create(Object.assign({
    now,
    randomHex: (n) => crypto.randomBytes(n).toString('hex'),
    hashPin: (pin, salt) => crypto.scryptSync(String(pin), Buffer.from(salt, 'hex'), 32).toString('hex'),
    hashToken: (token) => crypto.createHash('sha256').update(token).digest('hex'),
    setupCode: () => (online ? online.setupCode() : ''),
  }, openStore(dataDir)), { online: !!online });
  const always = online ? { 'Strict-Transport-Security': 'max-age=31536000', 'Referrer-Policy': 'no-referrer' } : {};

  function json(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, { ...always, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(text);
  }

  function api(req, res, pathname) {
    const socketIp = req.socket.remoteAddress || '';
    const ip = online ? clientIp(req, online.proxies) : socketIp;
    const auth = /^Bearer ([0-9a-f]+)$/.exec(req.headers.authorization || '');
    /* A whole class can share one address, so these are high. They stop programs, not students. */
    if (online && (!allow('all|' + ip, 4000) || (/\/(login|setup)\/*($|\?)/.test(pathname) && !allow('in|' + ip, 150)))) {
      req.resume();
      return json(res, 429, { error: 'busy', message: 'Too many requests. Wait a minute and try again.' });
    }
    const max = online && !(auth && app.knows(auth[1])) ? 8 * 1024 : MAX_BODY;
    const chunks = [];
    let size = 0, tooBig = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { tooBig = true; chunks.length = 0; } else chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) return json(res, 413, { error: 'too_big', message: 'That is too much text to send at once.' });
      let body = {};
      if (size) {
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return json(res, 400, { error: 'bad_json', message: 'The request could not be read.' }); }
      }
      const out = app.handle({ method: req.method, path: pathname, body, token: auth ? auth[1] : null, ip, local: !online && isLoopback(socketIp) && isLocalHost(req.headers.host) && isLocalOrigin(req.headers.origin) });
      if (online && online.onSetup && out.status === 200 && /^\/api\/teacher\/setup\/*$/.test(pathname)) online.onSetup();
      return json(res, out.status, out.body);
    });
  }

  /* The same app, built for a web browser, for a teacher who prefers the computer. */
  function page(req, res, pathname) {
    const root = path.resolve(publicDir);
    let file = path.resolve(root, '.' + pathname);
    if (pathname.includes('\0') || (file !== root && !file.startsWith(root + path.sep))) return json(res, 404, { error: 'not_found', message: 'Not found.' });
    if (!path.extname(file)) file = path.join(root, 'index.html');
    fs.readFile(file, (err, data) => {
      if (err) return json(res, 404, { error: 'not_found', message: 'Not found.' });
      res.writeHead(200, {
        ...always,
        'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; frame-ancestors 'none'",
      });
      return res.end(req.method === 'HEAD' ? undefined : data);
    });
  }

  const server = http.createServer((req, res) => {
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { return json(res, 400, { error: 'bad_url', message: 'Not found.' }); }
    if (online) {
      if (pathname === '/healthz') return json(res, 200, { ok: true });
      /* The web server in front says whether the visitor came over HTTPS. */
      if (String(req.headers['x-forwarded-proto'] || '').split(',').pop().trim() !== 'https') {
        const to = req.headers.host;
        if ((req.method === 'GET' || req.method === 'HEAD') && !pathname.startsWith('/api/') && /^[a-z0-9.-]+(:\d+)?$/i.test(to || '')) {
          res.writeHead(301, { Location: 'https://' + to.replace(/:\d+$/, '') + '/' });
          return res.end();
        }
        return json(res, 403, { error: 'https', message: 'School Test only works over https.' });
      }
    }
    if (pathname.startsWith('/api/')) return api(req, res, pathname);
    if ((req.method === 'GET' || req.method === 'HEAD') && publicDir) return page(req, res, pathname);
    return json(res, 404, { error: 'not_found', message: 'Not found.' });
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(server); });
  });
}

module.exports = { startServer, PORT };
