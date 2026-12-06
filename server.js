// MiiLand server (port 3000): one website for the game, MNID sign-up and login, and live multiplayer over WebSocket.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
const store = require('./store');

const PORT = +process.env.PORT || 3000;
const INDEX = path.join(__dirname, 'public', 'index.html');
const MAX_PLAYERS = 50;
const ASSETS = { '/music.mp3': ['music.mp3', 'audio/mpeg'], '/miiverse.m4a': ['miiverse.m4a', 'audio/mp4'], '/mnid-logo.webp': ['mnid-logo.webp', 'image/webp'] };
const CTRL = /[\u0000-\u001f\u007f]/g;
const sessions = new Map(); // login token -> { user, exp }
setInterval(() => { const n = Date.now(); for (const [k, v] of sessions) if (v.exp < n) sessions.delete(k); }, 600e3).unref();

const server = http.createServer(async (req, res) => {
  const h = { 'X-Content-Type-Options': 'nosniff' };
  const url = req.url.split('?')[0];
  let m;
  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    return fs.readFile(INDEX, (e, d) => {
      if (e) { res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('Missing file: public/index.html - put the game page in a folder named public next to server.js'); }
      res.writeHead(200, { ...h, 'Content-Type': 'text/html; charset=utf-8' }); res.end(d);
    });
  }
  if (req.method === 'GET' && ASSETS[url]) { // background music, with Range support so it can loop/seek
    const [fn, ct] = ASSETS[url], f = path.join(__dirname, 'public', fn);
    return fs.stat(f, (e, st) => {
      if (e) { res.writeHead(404, h); return res.end(); }
      const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      let a = 0, b = st.size - 1;
      if (r) { if (r[1] !== '') a = +r[1]; if (r[2] !== '') b = Math.min(+r[2], st.size - 1); if (r[1] === '' && r[2] !== '') { a = Math.max(0, st.size - +r[2]); b = st.size - 1; } }
      if (a > b || a >= st.size) { res.writeHead(416, { ...h, 'Content-Range': 'bytes */' + st.size }); return res.end(); }
      res.writeHead(r ? 206 : 200, { ...h, 'Content-Type': ct, 'Accept-Ranges': 'bytes', 'Content-Length': b - a + 1, ...(r ? { 'Content-Range': `bytes ${a}-${b}/${st.size}` } : {}) });
      fs.createReadStream(f, { start: a, end: b }).pipe(res);
    });
  }
  if (req.method === 'GET' && (m = url.match(/^\/models\/([a-f0-9]{16})\.glb$/))) {
    const f = path.join(store.MODELS, m[1] + '.glb');
    return fs.stat(f, (e, s) => {
      if (e) { res.writeHead(404, h); return res.end(); }
      res.writeHead(200, { ...h, 'Content-Type': 'model/gltf-binary', 'Content-Length': s.size, 'Cache-Control': 'public, max-age=86400, immutable' });
      fs.createReadStream(f).pipe(res);
    });
  }
  if (req.method === 'POST' && url === '/login') {
    if (store.tooMany('l:' + store.clientIp(req), 10, 60000)) return store.json(res, 429, { error: 'Too many tries. Wait a minute.' });
    let o;
    try { o = JSON.parse((await store.readBody(req, 2048)).toString()); } catch { return store.json(res, 400, { error: 'Bad request.' }); }
    if (!o || typeof o !== 'object') return store.json(res, 400, { error: 'Bad request.' });
    const user = store.cleanUser(o.username), acct = await store.verify(user, o.password);
    if (!acct) return store.json(res, 401, { error: 'Wrong @user or password.' });
    const token = crypto.randomBytes(24).toString('hex');
    sessions.set(token, { user, exp: Date.now() + 12 * 3600e3 });
    return store.json(res, 200, { token, nickname: acct.nickname, model: '/models/' + acct.model + '.glb' });
  }
  if (req.method === 'GET' && url === '/api/check') {
    if (store.tooMany('c:' + store.clientIp(req), 60, 60000)) return store.json(res, 429, { error: 'Slow down.' });
    const u = store.cleanUser(new URLSearchParams(req.url.split('?')[1] || '').get('u'));
    const e = store.nameError(u);
    return store.json(res, 200, e ? { ok: false, error: e } : { ok: true });
  }
  if (req.method === 'POST' && url === '/api/register') {
    if (store.tooMany('r:' + store.clientIp(req), 10, 3600e3)) return store.json(res, 429, { error: 'Too many sign-ups from here. Try again later.' });
    let o;
    try { o = JSON.parse((await store.readBody(req, 30 * 1024 * 1024)).toString()); }
    catch (e) { return store.json(res, (e && e.status) || 400, { error: 'Bad request (is the model under 20 MB?).' }); }
    if (!o || typeof o !== 'object') return store.json(res, 400, { error: 'Bad request.' });
    const r = await store.create(String(o.username || ''), String(o.password || ''), String(o.nickname || ''), String(o.glb || ''));
    if (r.error) return store.json(res, r.status || 400, { error: r.error });
    return store.json(res, 200, { ok: true, username: r.username });
  }
  res.writeHead(404, h); res.end('Not found');
});

const wss = new WebSocketServer({ server, maxPayload: 4096 });
const players = new Map();
let dirty = false, seq = 0, nextId = 0;
const num = (v, lo, hi) => Number.isFinite(+v) ? Math.max(lo, Math.min(hi, +v)) : 0;

wss.on('connection', ws => {
  if (players.size >= MAX_PLAYERS) return ws.close(1013, 'Server full');
  const id = ++nextId;
  const me = { ws, t: Date.now(), c: 0, s: 0, user: null, p: { n: null, u: null, x: 0, z: 7, r: 0, m: 0, y: 0, say: null } };
  const p = me.p;
  players.set(id, me);
  const authTimer = setTimeout(() => { if (!me.user) ws.close(4001, 'Link your MNID first'); }, 5000);
  ws.on('message', d => {
    const now = Date.now();
    if (now - me.t > 1000) { me.t = now; me.c = 0; }
    if (++me.c > 40) return; // flood guard
    let o; try { o = JSON.parse(d); } catch { return; }
    if (!o || typeof o !== 'object') return;
    if (!me.user) { // the first message must carry a valid login token
      const s = typeof o.token === 'string' ? sessions.get(o.token) : null;
      const a = s && s.exp > now ? store.get(s.user) : null;
      if (!a) return ws.close(4001, 'Please link your MNID again');
      for (const [i, v] of players) if (i !== id && v.user === s.user) { v.ws.close(4002, 'Signed in elsewhere'); players.delete(i); }
      me.user = s.user; p.n = a.nickname; p.u = '/models/' + a.model + '.glb';
      clearTimeout(authTimer); dirty = true; return;
    }
    if ('x' in o) p.x = num(o.x, -60, 60);
    if ('z' in o) p.z = num(o.z, -60, 60);
    if ('r' in o) p.r = num(o.r, -7, 7);
    if ('m' in o) p.m = o.m ? 1 : 0;
    if ('y' in o) p.y = num(o.y, 0, 6);
    if (o.say && typeof o.say === 'object' && now - me.s > 400) {
      me.s = now;
      const t = String(o.say.t || '').replace(CTRL, '').slice(0, 80);
      const s = Number.isInteger(o.say.s) && o.say.s >= 0 && o.say.s < 5 ? o.say.s : -1;
      if (t || s >= 0) {
        const k = ++seq; p.say = { t, s, k };
        setTimeout(() => { if (p.say && p.say.k === k) { p.say = null; dirty = true; } }, 7000);
      }
    }
    dirty = true;
  });
  ws.on('close', () => { clearTimeout(authTimer); if (players.get(id) === me) players.delete(id); dirty = true; });
  ws.on('error', () => {});
});

setInterval(() => { // broadcast the world ~15x/second
  if (!dirty) return; dirty = false;
  const live = [...players].filter(([, v]) => v.p.n !== null);
  for (const [id, v] of players) {
    if (v.ws.readyState !== 1) continue;
    v.ws.send(JSON.stringify({ peers: live.filter(([i]) => i !== id).map(([i, q]) => ({ id: i, p: q.p })) }));
  }
}, 66);

server.listen(PORT, () => console.log(`MiiLand running at http://localhost:${PORT}`));
