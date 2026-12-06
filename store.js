// Shared account storage used by both the game server (port 3000) and the MNID website (port 5000).
const fs = require('fs'), path = require('path'), crypto = require('crypto'), { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);
const DATA = path.join(__dirname, 'data');
const MODELS = path.join(DATA, 'models');
const FILE = path.join(DATA, 'accounts.json');
const CTRL = /[\u0000-\u001f\u007f]/g;
fs.mkdirSync(MODELS, { recursive: true });

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
function load() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; } }
function save(a) { const t = FILE + '.tmp'; fs.writeFileSync(t, JSON.stringify(a, null, 1)); fs.renameSync(t, FILE); }
const hash = async (pw, salt) => (await scrypt(pw, salt, 64)).toString('hex');
const cleanUser = u => String(u || '').trim().toLowerCase().replace(/^@/, '');

function nameError(u) {
  if (!/^[a-z][a-z0-9_]{2,15}$/.test(u)) return 'Use 3-16 letters, numbers or _ and start with a letter.';
  if (has(load(), u)) return 'That @user is already taken.';
  return null;
}
function get(user) { const a = load(); return has(a, user) ? a[user] : null; }

async function create(userRaw, pw, nickRaw, glbB64) {
  const user = cleanUser(userRaw);
  let e = nameError(user); if (e) return { error: e, status: 409 };
  if (pw.length < 6 || pw.length > 72) return { error: 'Password must be 6-72 characters.' };
  const nick = String(nickRaw || '').replace(CTRL, '').trim().slice(0, 16);
  if (!nick) return { error: 'Please enter a nickname.' };
  const glb = Buffer.from(String(glbB64 || ''), 'base64');
  if (glb.length < 20 || glb.length > 20 * 1024 * 1024 || glb.toString('latin1', 0, 4) !== 'glTF') return { error: 'That file is not a valid .glb model.' };
  const salt = crypto.randomBytes(16).toString('hex'), h = await hash(pw, salt);
  const accts = load(); // re-check right before writing (another sign-up may have finished meanwhile)
  if (has(accts, user)) return { error: 'That @user is already taken.', status: 409 };
  if (Object.keys(accts).length >= 2000) return { error: 'Sign-ups are full.' };
  const model = crypto.randomBytes(8).toString('hex');
  fs.writeFileSync(path.join(MODELS, model + '.glb'), glb);
  accts[user] = { salt, hash: h, nickname: nick, model, created: Date.now() };
  save(accts);
  return { username: user };
}

async function verify(userRaw, pw) {
  const user = cleanUser(userRaw), a = get(user);
  const salt = a ? a.salt : '00'.repeat(16), h = await hash(String(pw || '').slice(0, 72), salt);
  if (!a) return null;
  const x = Buffer.from(h, 'hex'), y = Buffer.from(a.hash, 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y) ? a : null;
}

function readBody(req, max) {
  return new Promise((ok, no) => {
    const ch = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > max) { no({ status: 413 }); req.destroy(); return; } ch.push(c); });
    req.on('end', () => ok(Buffer.concat(ch)));
    req.on('error', () => no({ status: 400 }));
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
const hits = new Map();
function tooMany(key, max, ms) { const now = Date.now(), a = (hits.get(key) || []).filter(t => now - t < ms); a.push(now); hits.set(key, a); return a.length > max; }
setInterval(() => hits.clear(), 3600e3).unref();
const clientIp = req => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;

module.exports = { MODELS, nameError, get, create, verify, readBody, json, tooMany, clientIp, cleanUser };
