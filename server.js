// ИИ Сериалы — сервер: Mini App, админ-панель, оплата Telegram Stars, загрузка видео.
// Node.js 18+, без зависимостей.
//
// Запуск:
//   BOT_TOKEN=123:ABC ADMIN_PASSWORD=секрет PUBLIC_URL=https://ваш-домен node server.js
// При запуске сервер сам ставит вебхук бота на PUBLIC_URL/webhook.
//   Mini App:  PUBLIC_URL/         (эту ссылку указать в @BotFather → /newapp)
//   Админка:   PUBLIC_URL/admin
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { autocut } = require('./cutter');
const { execFile } = require('child_process');
const run = (bin, args) => new Promise((ok, no) => execFile(bin, args, { maxBuffer: 256 << 20 }, (e, out, err) => e ? no(new Error((err || e.message).slice(-300))) : ok(out)));

const TOKEN = process.env.BOT_TOKEN || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const PORT = process.env.PORT || 3000;
const DIR = __dirname;
const DATA = process.env.DATA_DIR || path.join(DIR, 'data');
const UPLOADS = path.join(DATA, 'uploads');
fs.mkdirSync(UPLOADS, { recursive: true });
// незавершённые загрузки старше суток — удаляем
for (const f of fs.readdirSync(UPLOADS)) if (f.startsWith('.part-')) { const p = path.join(UPLOADS, f); try { if (Date.now() - fs.statSync(p).mtimeMs > 864e5) fs.unlinkSync(p); } catch (e) {} }

/* ---------- хранилище (JSON-файл; для большой нагрузки замените на БД) ---------- */
const DB_FILE = path.join(DATA, 'db.json');
const DEFAULT = {
  settings: {
    free: 5,
    kzt: 8.7,      // ≈ тенге, которые покупатель платит за 1 ⭐ (подсказки в приложении)
    net: 5.9,      // ≈ тенге, которые вы получаете за 1 ⭐ после комиссий
    plans: {      // ≈ 1 990 ₸ / 3 990 ₸ / 9 990 ₸ — ниже мировых 9.99 в неделю
      series: { title: 'Весь сериал', price: 229 },
      week: { title: 'Все сериалы — 7 дней', price: 459, days: 7 },
      month: { title: 'Все сериалы — месяц', price: 1148, days: 30 }
    },
    top: []
  },
  catalog: [],     // {id,t,g,d,m,c:[a,b],poster,video:[],n,hot,fresh,published,likes,created}
  users: {},       // id -> {id,first_name,username,first,last,bought:[],vip}
  payments: []     // {id,user,plan,series,amount,date,refunded}
};
let db = DEFAULT;
try { db = Object.assign({}, DEFAULT, JSON.parse(fs.readFileSync(DB_FILE))); } catch (e) {}
let saveT, dbv = 0, BOT = '';
// секрет для подписи ссылок на видео: хранится в базе, не в настройках (настройки видит админка)
if (!db.secret) db.secret = crypto.randomBytes(24).toString('hex');
const saveDb = () => { dbv++; clearTimeout(saveT); saveT = setTimeout(() => fs.writeFile(DB_FILE + '.tmp', JSON.stringify(db), () => fs.rename(DB_FILE + '.tmp', DB_FILE, () => {})), 300); };

const tg = (method, body) => fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
}).then(r => r.json()).catch(e => ({ ok: false, description: String(e) }));

/* ---------- проверка initData из Telegram ---------- */
function userFrom(initData) {
  const p = new URLSearchParams(initData || '');
  const hash = p.get('hash'); p.delete('hash');
  const data = [...p.entries()].sort().map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  const check = crypto.createHmac('sha256', secret).update(data).digest('hex');
  if (!hash || check !== hash) return null;
  if (Date.now() / 1000 - Number(p.get('auth_date') || 0) > 86400) return null;
  try { return JSON.parse(p.get('user')); } catch (e) { return null; }
}
function touchUser(u) {
  const rec = db.users[u.id] || (db.users[u.id] = { id: u.id, first: Date.now(), bought: [], vip: 0 });
  rec.first_name = u.first_name || rec.first_name || '';
  rec.username = u.username || rec.username || '';
  rec.last = Date.now();
  saveDb();
  return rec;
}
const isAdmin = req => {
  const h = (req.headers.authorization || '').replace(/^Bearer /, '');
  if (!ADMIN_PASSWORD) return true; // пароль не задан — админка открыта
  if (!h) return false;
  const a = Buffer.from(h), b = Buffer.from(ADMIN_PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/* ---------- ответы ---------- */
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const TYPES = { '.html': 'text/html; charset=utf-8', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
function sendFile(req, res, file, extra = {}) {
  fs.stat(file, (err, s) => {
    if (err || !s.isFile()) return json(res, 404, { error: 'not found' });
    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (range) { // видео отдаём кусками — нужно для iPhone и перемотки
      const start = range[1] ? +range[1] : 0, end = range[2] ? Math.min(+range[2], s.size - 1) : s.size - 1;
      res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${s.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, ...extra });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': s.size, 'Accept-Ranges': 'bytes', 'Cache-Control': type.startsWith('text/html') ? 'no-cache' : 'public, max-age=604800', ...extra });
    fs.createReadStream(file).pipe(res);
  });
}
/* ---------- защита видео: серии отдаются только по подписанной ссылке на 3 часа ---------- */
const sign = (f, e) => crypto.createHmac('sha256', db.secret).update(f + '|' + e).digest('base64url').slice(0, 32);
const signed = f => { const e = Math.floor(Date.now() / 1000) + 3 * 3600; return `/v/${encodeURIComponent(f)}?e=${e}&s=${sign(f, e)}`; };
let epCache = { v: -1, set: null };
const epFiles = () => { if (epCache.v !== dbv) { const set = new Set(); db.catalog.forEach(s => (s.video || []).forEach(u => { const f = fileOf(u); if (f) set.add(f); })); epCache = { v: dbv, set }; } return epCache.set; };
// каталог для зрителя: без ссылок на файлы серий
function publicCat() {
  const T = !!db.settings.test;
  const catalog = db.catalog.filter(s => T || s.published !== false).map(s => {
    const { video, info, src, ...rest } = s;
    const n = (video || []).length || s.n || 0;
    const eps = (video || []).map(u => { const i = (info || {})[u] || {}; return { dur: i.dur, in: i.in, out: i.out }; });
    return { ...rest, n, eps };
  }).filter(s => s.n > 0);
  const S = db.settings;
  return { catalog, plans: S.plans, free: T ? 99999 : S.free, top: S.top, kzt: S.kzt || 8.7, logo: S.logo === 'none' ? '' : (S.logo || '/logo.png'), logoBox: S.logoBox,
    bot: BOT, app: S.app || '', support: S.support || '', tg: !!TOKEN };
}
// Mini App: каталог вшит прямо в страницу (без второго запроса), сжатие gzip
let htmlCache = {};
function sendIndex(req, res) {
  const built = path.join(DIR, 'dist', 'index.html'), file = fs.existsSync(built) ? built : path.join(DIR, 'index.html');
  const key = fs.statSync(file).mtimeMs + ':' + dbv;
  if (htmlCache.key !== key) {
    const boot = JSON.stringify(publicCat()).replace(/</g, '\\u003c');
    const html = fs.readFileSync(file, 'utf8').replace(/<script id="?boot"?[^>]*>[^<]*<\/script>/, () => `<script id="boot" type="application/json">${boot}</script>`);
    htmlCache = { key, raw: Buffer.from(html), gz: zlib.gzipSync(html, { level: 9 }) };
  }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || ''), body = gz ? htmlCache.gz : htmlCache.raw;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
  res.end(body);
}
const readBody = req => new Promise(ok => { let b = ''; req.on('data', c => { b += c; if (b.length > 2e6) req.destroy(); }); req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch (e) { ok({}); } }); });

/* ---------- файлы сериалов: что на диске принадлежит сериалу ---------- */
const fileOf = u => (typeof u === 'string' && u.startsWith('/uploads/')) ? path.basename(u) : null;
function refs(s) {
  const out = new Set();
  [...(s.video || []), s.poster, s.trailer].forEach(u => { const f = fileOf(u); if (f) out.add(f); });
  return out;
}
// удаляет файлы, если на них больше никто не ссылается (ни другой сериал, ни логотип)
function removeFiles(names, keepCatalog) {
  const used = new Set(); keepCatalog.forEach(s => refs(s).forEach(f => used.add(f)));
  const lf = fileOf(db.settings.logo); if (lf) used.add(lf);
  let n = 0, bytes = 0;
  for (const f of names) { if (used.has(f)) continue; const p = path.join(UPLOADS, f); try { bytes += fs.statSync(p).size; fs.unlinkSync(p); n++; } catch (e) {} }
  return { files: n, bytes };
}

/* ---------- автонарезка: очередь, по одной задаче (кодирование нагружает процессор) ---------- */
const jobs = {};
let queue = Promise.resolve();
async function splitParts(src, parts, prefix, onp) {
  const kf = (await run('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', src]))
    .split('\n').filter(l => l.includes(',K')).map(l => +l.split(',')[0]).sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const { start, end } = parts[i]; let k0 = 0; for (const k of kf) { if (k <= start + 1e-3) k0 = k; else break; }
    const file = `${prefix}-${String(i + 1).padStart(3, '0')}.mp4`;
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', k0.toFixed(3), '-i', src, '-t', (end - k0).toFixed(3), '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', path.join(UPLOADS, file)]);
    out.push({ file, dur: +(end - start).toFixed(1), in: +(start - k0).toFixed(3), out: +(end - k0).toFixed(3) });
    onp(`Нарезка: серия ${i + 1} из ${parts.length}`, (i + 1) / parts.length);
  }
  return out;
}
function startCut(o) {
  const job = { id: crypto.randomBytes(6).toString('hex'), series: o.series, state: 'queued', stage: 'В очереди', progress: 0, created: Date.now() };
  jobs[job.id] = job;
  queue = queue.then(async () => {
    if (job.state === 'cancelled') return;
    job.state = 'run';
    const src = path.join(UPLOADS, path.basename(o.file));
    try {
      const prefix = o.series + '-' + Date.now().toString(36), onp = (stage, f) => { job.stage = stage; job.progress = f; };
      const r = o.parts ? { episodes: await splitParts(src, o.parts, prefix, onp) } : await autocut(src, { target: o.target, format: o.format, trailer: o.trailer, poster: o.poster, outDir: UPLOADS, prefix }, onp);
      const s = db.catalog.find(x => x.id === o.series);
      if (s) {
        if (o.parts) { const old = [...(s.video || [])]; s.video = []; s.info = {}; removeFiles(old.map(fileOf).filter(Boolean), db.catalog); }   // разметка заменяет серии целиком
        s.video = s.video || []; s.info = s.info || {};
        r.episodes.forEach(e => { const u = '/uploads/' + e.file; s.video.push(u); s.info[u] = e.in != null ? { dur: e.dur, in: e.in, out: e.out } : { dur: e.dur, hook: e.hook }; });
        if (r.trailer) s.trailer = '/uploads/' + r.trailer;
        if (r.poster) s.poster = '/uploads/' + r.poster;
        s.n = s.video.length; saveDb();
      } else {
        removeFiles([...r.episodes.map(e => e.file), r.trailer, r.poster].filter(Boolean), db.catalog);
      }
      if (o.removeSource) fs.unlink(src, () => {});
      Object.assign(job, { state: 'done', stage: 'Готово', progress: 1, result: { episodes: r.episodes.length, trailer: !!r.trailer, poster: !!r.poster, duration: r.duration } });
    } catch (e) { Object.assign(job, { state: 'error', stage: 'Ошибка', error: e.message }); console.error(e); }
  });
  return job;
}

/* ---------- статистика для админки ---------- */
function stats() {
  const now = Date.now(), day = 864e5, paid = db.payments.filter(p => !p.refunded);
  const sum = (arr) => arr.reduce((a, p) => a + p.amount, 0);
  const days = Array.from({ length: 14 }, (_, i) => {
    const d = new Date(now - (13 - i) * day); d.setHours(0, 0, 0, 0);
    const from = d.getTime(), to = from + day;
    return { date: from, stars: sum(paid.filter(p => p.date >= from && p.date < to)) };
  });
  const users = Object.values(db.users);
  const byPlan = {}; paid.forEach(p => byPlan[p.plan] = (byPlan[p.plan] || 0) + p.amount);
  const bySeries = {}; paid.filter(p => p.series).forEach(p => bySeries[p.series] = (bySeries[p.series] || 0) + p.amount);
  return {
    revenue: sum(paid), revenue7: sum(paid.filter(p => p.date > now - 7 * day)), today: days[13].stars,
    payments: paid.length, users: users.length, new7: users.filter(u => u.first > now - 7 * day).length,
    active: users.filter(u => u.last > now - day).length, subs: users.filter(u => u.vip > now).length,
    buyers: new Set(paid.map(p => p.user)).size, days, byPlan, bySeries
  };
}

/* ---------- маршруты ---------- */
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    // страницы
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return sendIndex(req, res);
    if (req.method === 'GET' && (p === '/admin' || p === '/admin.html')) return sendFile(req, res, path.join(DIR, 'admin.html'));
    if (req.method === 'GET' && p === '/logo.png') return sendFile(req, res, path.join(DIR, 'logo.png'));
    if (req.method === 'GET' && p.startsWith('/uploads/')) { // постеры, трейлеры, логотип — открыто; серии — только через /v/
      const f = path.basename(decodeURIComponent(p));
      if (f.startsWith('.') || epFiles().has(f)) return json(res, 403, { error: 'forbidden' });
      return sendFile(req, res, path.join(UPLOADS, f));
    }
    if (req.method === 'GET' && p.startsWith('/v/')) {
      const f = path.basename(decodeURIComponent(p.slice(3))), e = +url.searchParams.get('e'), s = url.searchParams.get('s') || '';
      const ok = e > Date.now() / 1000 && s.length === 32 && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(sign(f, e)));
      // ссылку нельзя открыть отдельной вкладкой браузера — только внутри плеера
      if (!ok || req.headers['sec-fetch-dest'] === 'document') return json(res, 403, { error: 'forbidden' });
      return sendFile(req, res, path.join(UPLOADS, f), { 'Cache-Control': 'private, max-age=3600', 'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff' });
    }
    // ссылки на серии: только тем, кому серия доступна (бесплатная, куплен сериал или безлимит)
    if (p === '/api/play' && req.method === 'POST') {
      const j = await readBody(req), s = db.catalog.find(x => x.id === j.id && (db.settings.test || x.published !== false));
      if (!s) return json(res, 404, { error: 'not found' });
      let rec = null;
      if (TOKEN) { const u = userFrom(j.initData); if (!u) return json(res, 403, { error: 'bad initData' }); rec = db.users[u.id]; }
      const full = !!db.settings.test || rec && ((rec.bought || []).includes(s.id) || (rec.vip || 0) > Date.now()), free = db.settings.free ?? 5;
      const urls = {}; let locked = false;
      for (const i of [].concat(j.eps || []).slice(0, 4)) {
        const k = +i; if (!(k >= 0 && k < (s.video || []).length)) continue;
        if (k >= free && !full) { locked = true; continue; }
        const v = s.video[k], f = fileOf(v); urls[k] = f ? signed(f) : v;
      }
      return json(res, 200, { urls, locked });
    }

    // публичный каталог для Mini App
    if (p === '/api/catalog') return json(res, 200, publicCat());

    // Mini App: кто я и что куплено
    if (p === '/api/access' && req.method === 'POST') {
      const j = await readBody(req), u = userFrom(j.initData);
      if (!u) return json(res, 403, { error: 'bad initData' });
      const rec = touchUser(u);
      return json(res, 200, { bought: rec.bought, vip: rec.vip });
    }

    // Mini App: создать счёт в Stars
    if (p === '/api/invoice' && req.method === 'POST') {
      const j = await readBody(req), u = userFrom(j.initData);
      if (!u) return json(res, 403, { error: 'bad initData' });
      const plan = db.settings.plans[j.plan] ? j.plan : null;
      if (!plan) return json(res, 400, { error: 'bad plan' });
      const s = plan === 'series' ? db.catalog.find(x => x.id === j.seriesId) : null;
      if (plan === 'series' && !s) return json(res, 400, { error: 'no series' });
      const P = db.settings.plans[plan];
      const r = await tg('createInvoiceLink', {
        title: s ? `«${s.t}» целиком` : P.title,
        description: s ? `Все серии сериала «${s.t}» навсегда` : `Безлимит на все сериалы — ${P.days} дн.`,
        payload: JSON.stringify({ u: u.id, plan, s: s ? s.id : null }),
        currency: 'XTR', prices: [{ label: P.title, amount: P.price }]
      });
      return json(res, r.ok ? 200 : 500, { link: r.result, error: r.description });
    }

    // вебхук бота
    if (p === '/webhook' && req.method === 'POST') {
      const j = await readBody(req);
      if (j.pre_checkout_query) await tg('answerPreCheckoutQuery', { pre_checkout_query_id: j.pre_checkout_query.id, ok: true });
      const m = j.message;
      if (m && m.from) touchUser(m.from);
      if (m && m.successful_payment) {
        const sp = m.successful_payment, pl = JSON.parse(sp.invoice_payload);
        const rec = db.users[pl.u] || touchUser(m.from);
        const P = db.settings.plans[pl.plan];
        if (P && P.days) rec.vip = Math.max(Date.now(), rec.vip || 0) + P.days * 864e5;
        else if (pl.s && !rec.bought.includes(pl.s)) rec.bought.push(pl.s);
        db.payments.unshift({ id: sp.telegram_payment_charge_id, user: pl.u, plan: pl.plan, series: pl.s, amount: sp.total_amount, date: Date.now() });
        saveDb();
      }
      if (m && m.text && m.text.startsWith('/start')) {
        await tg('sendMessage', {
          chat_id: m.chat.id,
          text: 'Короткие ИИ-сериалы прямо в Telegram. Первые серии — бесплатно!',
          reply_markup: { inline_keyboard: [[{ text: '▶️ Смотреть', web_app: { url: PUBLIC_URL + '/' } }]] }
        });
      }
      return json(res, 200, { ok: true });
    }

    /* ---------- админка ---------- */
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin(req)) return json(res, 401, { error: 'Неверный пароль' });
      const a = p.slice(11);

      if (a === 'login') return json(res, 200, { ok: true, open: !ADMIN_PASSWORD });
      if (a === 'stats') return json(res, 200, stats());
      if (a === 'catalog' && req.method === 'GET') { // missing — файлы, которых нет на диске (например, загружены до подключения диска)
        const missing = []; db.catalog.forEach(s => [...(s.video || []), s.poster, s.trailer, ...Object.values(s.src || {})].forEach(u => { const f = fileOf(u); if (f && !fs.existsSync(path.join(UPLOADS, f))) missing.push(u); }));
        return json(res, 200, { catalog: db.catalog, settings: db.settings, missing: [...new Set(missing)] });
      }
      if (a === 'catalog' && req.method === 'PUT') {
        const j = await readBody(req);
        if (!Array.isArray(j.catalog)) return json(res, 400, { error: 'bad catalog' });
        const next = j.catalog.map(s => ({ ...s, n: (s.video || []).length || s.n || 0 }));
        next.forEach(s => { // служебный список импорта: оставляем только файлы, которые реально используются
          if (!s.src) return; const used = new Set([...(s.video || []), s.poster, s.trailer]);
          for (const k of Object.keys(s.src)) if (!used.has(s.src[k])) delete s.src[k];
          if (s.info) for (const u of Object.keys(s.info)) if (!(s.video || []).includes(u)) delete s.info[u];
        });
        const ids = new Set(next.map(s => s.id));
        db.catalog.filter(s => !ids.has(s.id)).forEach(s => next.push(s));   // удаляют только явно, через DELETE
        const gone = new Set();
        for (const old of db.catalog) { const nw = next.find(s => s.id === old.id); if (nw) { const keep = refs(nw); refs(old).forEach(f => { if (!keep.has(f)) gone.add(f); }); } }
        db.catalog = next; const r = removeFiles(gone, db.catalog);
        saveDb(); return json(res, 200, { ok: true, removed: r });
      }
      if (a === 'settings' && req.method === 'PUT') {
        const j = await readBody(req);
        db.settings = Object.assign(db.settings, j.settings || {});
        saveDb(); return json(res, 200, { ok: true });
      }
      if (a === 'upload') { // загрузка частями: ?id=…&offset=…&last=1, тело запроса = кусок файла
        const ext = (path.extname(url.searchParams.get('name') || '') || '.mp4').toLowerCase();
        if (!TYPES[ext] || ext === '.html') { req.resume(); return json(res, 400, { error: 'Только видео или картинки' }); }
        const id = (url.searchParams.get('id') || '').replace(/[^\w-]/g, '').slice(0, 40);
        const part = path.join(UPLOADS, '.part-' + (id || crypto.randomBytes(8).toString('hex')));
        const size = () => { try { return fs.statSync(part).size; } catch (e) { return 0; } };
        if (req.method === 'GET') return json(res, 200, { size: size() });           // для докачки после обрыва
        if (req.method !== 'PUT') return json(res, 405, {});
        const offset = +url.searchParams.get('offset') || 0, last = !id || url.searchParams.get('last') === '1';
        if (offset !== size()) { req.resume(); return json(res, 409, { error: 'offset', size: size() }); }
        const out = fs.createWriteStream(part, { flags: 'a' });
        req.pipe(out);
        req.on('aborted', () => out.end());
        out.on('error', e => json(res, 500, { error: String(e) }));
        out.on('finish', () => {
          if (!last) return json(res, 200, { size: size() });
          const name = Date.now().toString(36) + crypto.randomBytes(4).toString('hex') + ext;
          fs.rename(part, path.join(UPLOADS, name), e => e ? json(res, 500, { error: String(e) }) : json(res, 200, { url: '/uploads/' + name }));
        });
        return;
      }
      if (a === 'autocut' && req.method === 'POST') {
        const j = await readBody(req);
        if (!db.catalog.some(x => x.id === j.series)) return json(res, 400, { error: 'Сначала сохраните сериал' });
        if (!/^\/uploads\/[\w.-]+$/.test(j.file || '') || !fs.existsSync(path.join(UPLOADS, path.basename(j.file)))) return json(res, 400, { error: 'Файл не найден' });
        const job = startCut({ series: j.series, file: j.file, target: Math.max(30, Math.min(300, +j.target || 90)), format: ['crop', 'blur', 'keep'].includes(j.format) ? j.format : 'crop', trailer: j.trailer !== false, poster: !!j.poster, removeSource: j.removeSource !== false });
        return json(res, 200, { job });
      }
      if (a === 'split' && req.method === 'POST') { // целое видео + разметка serii.json → серии (без перекодирования, быстро)
        const j = await readBody(req);
        if (!db.catalog.some(x => x.id === j.series)) return json(res, 400, { error: 'Сначала сохраните сериал' });
        if (!/^\/uploads\/[\w.-]+$/.test(j.file || '') || !fs.existsSync(path.join(UPLOADS, path.basename(j.file)))) return json(res, 400, { error: 'Файл не найден' });
        const parts = (Array.isArray(j.parts) ? j.parts : []).map(p => ({ start: +p.start, end: +p.end })).filter(p => p.start >= 0 && p.end > p.start + 1).slice(0, 500);
        if (!parts.length) return json(res, 400, { error: 'Пустая разметка' });
        const job = startCut({ series: j.series, file: j.file, parts, removeSource: j.removeSource !== false });
        return json(res, 200, { job });
      }
      if (a.startsWith('series/') && req.method === 'DELETE') { // удалить сериал полностью: из каталога и все его файлы с диска
        const id = decodeURIComponent(a.slice(7)), s = db.catalog.find(x => x.id === id);
        if (!s) return json(res, 404, { error: 'Сериал не найден' });
        db.catalog = db.catalog.filter(x => x.id !== id);
        db.settings.top = (db.settings.top || []).filter(x => x !== id);
        Object.values(jobs).forEach(jb => { if (jb.series === id && jb.state === 'queued') jb.state = 'cancelled'; });
        const r = removeFiles(refs(s), db.catalog);
        saveDb(); return json(res, 200, { ok: true, ...r });
      }
      if (a === 'jobs') return json(res, 200, { jobs: Object.values(jobs).sort((x, y) => y.created - x.created).slice(0, 30) });
      if (a.startsWith('jobs/')) { const job = jobs[a.slice(5)]; return job ? json(res, 200, { job }) : json(res, 404, { error: 'Задача не найдена' }); }
      if (a === 'users') {
        const spent = {}; db.payments.filter(x => !x.refunded).forEach(x => spent[x.user] = (spent[x.user] || 0) + x.amount);
        return json(res, 200, { users: Object.values(db.users).map(u => ({ ...u, spent: spent[u.id] || 0 })).sort((x, y) => y.last - x.last) });
      }
      if (a === 'payments') return json(res, 200, { payments: db.payments.map(x => ({ ...x, name: (db.users[x.user] || {}).first_name || '', username: (db.users[x.user] || {}).username || '' })) });
      if (a === 'grant' && req.method === 'POST') { // выдать доступ вручную
        const j = await readBody(req), u = db.users[j.user];
        if (!u) return json(res, 404, { error: 'Нет такого пользователя' });
        if (j.days) u.vip = Math.max(Date.now(), u.vip || 0) + j.days * 864e5;
        if (j.series && !u.bought.includes(j.series)) u.bought.push(j.series);
        if (j.revoke) { u.vip = 0; u.bought = []; }
        saveDb(); return json(res, 200, { ok: true, user: u });
      }
      if (a === 'refund' && req.method === 'POST') {
        const j = await readBody(req), pay = db.payments.find(x => x.id === j.id);
        if (!pay || pay.refunded) return json(res, 400, { error: 'Платёж не найден или уже возвращён' });
        const r = await tg('refundStarPayment', { user_id: pay.user, telegram_payment_charge_id: pay.id });
        if (!r.ok) return json(res, 500, { error: r.description });
        pay.refunded = Date.now();
        const u = db.users[pay.user];
        if (u) { const P = db.settings.plans[pay.plan]; if (P && P.days) u.vip = Math.max(0, u.vip - P.days * 864e5); else u.bought = u.bought.filter(x => x !== pay.series); }
        saveDb(); return json(res, 200, { ok: true });
      }
      if (a === 'broadcast' && req.method === 'POST') { // рассылка всем пользователям
        const j = await readBody(req); if (!j.text) return json(res, 400, { error: 'Пустой текст' });
        const ids = Object.keys(db.users); let sent = 0;
        for (const id of ids) {
          const r = await tg('sendMessage', { chat_id: id, text: j.text, reply_markup: j.button ? { inline_keyboard: [[{ text: j.button, web_app: { url: PUBLIC_URL + '/' + (j.series ? '?s=' + j.series : '') } }]] } : undefined });
          if (r.ok) sent++;
          await new Promise(ok => setTimeout(ok, 40)); // лимит Telegram ~30 сообщений/сек
        }
        return json(res, 200, { sent, total: ids.length });
      }
      return json(res, 404, { error: 'unknown' });
    }
    json(res, 404, { error: 'not found' });
  } catch (e) { console.error(e); json(res, 500, { error: 'server error' }); }
}).listen(PORT, async () => {
  console.log('Сервер на порту ' + PORT);
  if (TOKEN) tg('getMe', {}).then(r => { if (r.ok) { BOT = r.result.username; dbv++; } });
  if (!ADMIN_PASSWORD) console.warn('ВНИМАНИЕ: ADMIN_PASSWORD не задан — админка открыта всем, кто знает ссылку');
  if (TOKEN && PUBLIC_URL) {
    const r = await tg('setWebhook', { url: PUBLIC_URL + '/webhook', allowed_updates: ['message', 'pre_checkout_query'] });
    console.log('Вебхук:', r.ok ? 'установлен' : r.description);
  }
});
