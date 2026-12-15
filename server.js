'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  Store, localDate, safeEqual, USER_RE,
} = require('./store');
const { applyOps, addEvent } = require('./rules');

const MAX_BODY = 2 * 1024 * 1024;
const MAX_FAILS = 8;
const LOCK_MS = 15 * 60 * 1000;
const SESSION_DAYS = 180;
const STATE_RE = /(<script type="application\/json" id="state">)[\s\S]*?(<\/script>)/;

function readApp() {
  const html = fs.readFileSync(path.join(__dirname, 'coffee.html'), 'utf8');
  const seed = JSON.parse(html.match(/<script type="application\/json" id="state">([\s\S]*?)<\/script>/)[1]);
  return { html, seed };
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const validCatalog = (c) => isObj(c) && Array.isArray(c.coffees) && isObj(c.prices)
  && Array.isArray(c.prices.p250) && Array.isArray(c.prices.t250);
const b64u = (s) => Buffer.from(s).toString('base64url');

function createServer({ dataDir, now = () => new Date(), adminPin = process.env.ADMIN_PIN || '' }) {
  const store = new Store(dataDir);
  const app = readApp();
  const secret = store.secret();
  let catalog = store.catalog(app.seed.catalog);
  const fails = new Map();

  function locked(key) {
    const f = fails.get(key);
    return f && f.count >= MAX_FAILS && now() - f.since < LOCK_MS;
  }

  function attempt(key, ok) {
    if (locked(key)) return 429;
    if (ok()) {
      fails.delete(key);
      return 0;
    }
    const f = fails.get(key);
    if (!f || now() - f.since >= LOCK_MS) fails.set(key, { count: 1, since: now() });
    else f.count += 1;
    return 401;
  }

  const checkAdmin = (req) => (adminPin ? attempt('admin', () => safeEqual(req.headers['x-admin-pin'] || '', adminPin)) : 403);

  // ---- sessão: cookie assinado (id do usuário, versão da senha, validade) ----
  const sign = (data) => crypto.createHmac('sha256', secret).update(data).digest('base64url');
  function sessionCookie(req, u) {
    const exp = now().getTime() + SESSION_DAYS * 86400000;
    const data = b64u(JSON.stringify({ u: u.id, pv: u.pv, exp }));
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return `sid=${data}.${sign(data)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`;
  }
  function currentUser(req) {
    const m = String(req.headers.cookie || '').match(/(?:^|;\s*)sid=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)/);
    if (!m || !safeEqual(sign(m[1]), m[2])) return null;
    try {
      const s = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
      const u = store.userById(s.u);
      return u && u.pv === s.pv && s.exp > now().getTime() ? u : null;
    } catch (e) {
      return null;
    }
  }
  const pub = (u) => u && { id: u.id, user: u.user, name: u.name, pix: u.pix };
  const who = (u) => u && { user: u.user, name: u.name };

  function page(boot) {
    const script = `<script>window.COFFEE_SERVER=${JSON.stringify(boot).replace(/</g, '\\u003c')}</script>`;
    return app.html.replace('<script id="main">', `${script}<script id="main">`);
  }

  function localFile() {
    const state = { rev: Date.now(), sample: false, catalog: catalog.catalog, orders: [], history: [] };
    return app.html.replace(STATE_RE, (m, open, close) => open + JSON.stringify(state).replace(/</g, '\\u003c') + close);
  }

  function newOrder(title) {
    return {
      id: '', status: 'open', title: title || 'Novo pedido', date: localDate(now()),
      people: [], place: '', address: '', contact: '', obs: '', split: false,
      delivery: catalog.catalog.prices.delivery ?? 8, deliveryMode: 'split', share: 'sep',
    };
  }

  function orderView(rec, u) {
    const ids = new Set([rec.owner, ...rec.members, ...rec.events.map((e) => e.by), ...rec.order.people.map((p) => p.owner)].filter(Boolean));
    const users = {};
    for (const id of ids) users[id] = who(store.userById(id));
    const owner = store.userById(rec.owner);
    return {
      id: rec.id, num: rec.num, rev: rec.rev, role: rec.owner === u.id ? 'owner' : 'member', owner: rec.owner,
      pix: owner ? owner.pix : '', users, order: rec.order, events: rec.events,
    };
  }

  function summary(rec, u) {
    const o = rec.order;
    const people = (o.people || []).reduce((n, p) => n + 1 + (p.members || []).length, 0);
    return {
      id: rec.id, num: rec.num, title: o.title || '', status: o.status || 'open', date: o.date || '',
      people, role: rec.owner === u.id ? 'owner' : 'member', owner: who(store.userById(rec.owner)), updatedAt: rec.updatedAt,
    };
  }

  function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, {
      'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin', ...extra,
    });
    res.end(data);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(Object.assign(e, { status: 400 })); }
      });
      req.on('error', reject);
    });
  }

  const DENIED = { 401: 'PIN errado.', 403: 'Edição do cardápio desligada: falta configurar o ADMIN_PIN.', 429: 'Muitas tentativas. Espere alguns minutos.' };
  const NEED_LOGIN = { error: 'Entre na sua conta.' };

  async function route(req, res) {
    const p = new URL(req.url, 'http://x').pathname;
    const html = 'text/html; charset=utf-8';
    const u = currentUser(req);

    // Requisições que mudam algo precisam ser JSON do próprio site (sem formulário de outro site).
    if (req.method !== 'GET' && req.method !== 'HEAD' && p.startsWith('/api/')
      && !String(req.headers['content-type'] || '').startsWith('application/json')) {
      return send(res, 415, { error: 'Requisição inválida.' });
    }

    if (req.method === 'GET' && p === '/') return send(res, 200, page({ page: 'home', me: pub(u) }), html);
    if (req.method === 'GET' && p === '/healthz') return send(res, 200, { ok: true });
    if (req.method === 'GET' && p === '/coffee.html') {
      return send(res, 200, localFile(), html, { 'content-disposition': 'attachment; filename="Pedido de cafe.html"' });
    }
    const pg = p.match(/^\/order\/([^/]+)$/);
    if (req.method === 'GET' && pg) {
      if (!store.get(pg[1])) return send(res, 404, '<!doctype html><meta charset="utf-8"><p>Pedido não encontrado. <a href="/">Voltar</a></p>', html);
      return send(res, 200, page({ page: 'order', id: pg[1], me: pub(u) }), html);
    }
    const lg = p.match(/^\/p\/(\d{10})$/);
    if (req.method === 'GET' && lg) {
      const rec = store.byNum(lg[1]);
      if (rec && u && rec.members.includes(u.id)) return send(res, 302, '', html, { location: `/order/${rec.id}` });
      return send(res, 200, page({ page: 'legacy', num: lg[1], me: pub(u) }), html);
    }

    // ---- conta ----
    if (p === '/api/signup' && req.method === 'POST') {
      const b = await readJson(req);
      const user = String(b.user || '').trim().toLowerCase();
      const name = String(b.name || '').trim();
      if (!USER_RE.test(user)) return send(res, 400, { error: 'O apelido precisa ter de 3 a 20 letras minúsculas, números, ponto, hífen ou _.' });
      if (!name) return send(res, 400, { error: 'Diga o seu nome.' });
      if (String(b.password || '').length < 6) return send(res, 400, { error: 'A senha precisa ter pelo menos 6 caracteres.' });
      if (store.userByName(user)) return send(res, 409, { error: 'Esse apelido já existe. Escolha outro.' });
      const nu = store.createUser({ user, name, password: String(b.password) }, now());
      return send(res, 201, { me: pub(nu) }, undefined, { 'set-cookie': sessionCookie(req, nu) });
    }
    if (p === '/api/login' && req.method === 'POST') {
      const b = await readJson(req);
      const cand = store.userByName(b.user);
      const key = `login:${String(b.user || '').trim().toLowerCase()}`;
      const r = attempt(key, () => !!cand && store.checkPassword(cand, String(b.password || '')));
      if (r === 429) return send(res, 429, { error: DENIED[429] });
      if (r) return send(res, 401, { error: 'Apelido ou senha errados.' });
      return send(res, 200, { me: pub(cand) }, undefined, { 'set-cookie': sessionCookie(req, cand) });
    }
    if (p === '/api/logout' && req.method === 'POST') {
      return send(res, 200, { ok: true }, undefined, { 'set-cookie': 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
    }
    if (p === '/api/me') {
      if (!u) return send(res, 401, NEED_LOGIN);
      if (req.method === 'GET') return send(res, 200, { me: pub(u) });
      if (req.method === 'PUT') {
        const b = await readJson(req);
        if (b.newPassword != null) {
          if (!store.checkPassword(u, String(b.password || ''))) return send(res, 401, { error: 'A senha atual não confere.' });
          if (String(b.newPassword).length < 6) return send(res, 400, { error: 'A nova senha precisa ter pelo menos 6 caracteres.' });
          store.setPassword(u, String(b.newPassword));
          return send(res, 200, { me: pub(u) }, undefined, { 'set-cookie': sessionCookie(req, u) });
        }
        if (b.name != null) {
          const name = String(b.name).trim().slice(0, 60);
          if (!name) return send(res, 400, { error: 'Diga o seu nome.' });
          u.name = name;
        }
        if (b.pix != null) u.pix = String(b.pix).trim().slice(0, 200);
        store.saveUsers();
        return send(res, 200, { me: pub(u) });
      }
    }

    // ---- cardápio e preços ----
    if (p === '/api/catalog' && req.method === 'GET') return send(res, 200, catalog);
    if (p === '/api/catalog' && req.method === 'PUT') {
      const denied = checkAdmin(req);
      if (denied) return send(res, denied, { error: DENIED[denied] });
      const body = await readJson(req);
      if (!validCatalog(body.catalog)) return send(res, 400, { error: 'Cardápio inválido.' });
      const r = store.saveCatalog(catalog, body.rev, body.catalog, now());
      if (r.conflict) return send(res, 409, catalog);
      catalog = store.catalog();
      return send(res, 200, { rev: catalog.rev });
    }
    if (p === '/api/admin' && req.method === 'GET') {
      const denied = checkAdmin(req);
      return denied ? send(res, denied, { error: DENIED[denied] }) : send(res, 200, { ok: true });
    }

    // ---- pedidos ----
    if (p.startsWith('/api/orders') || p.startsWith('/api/legacy')) {
      if (!u) return send(res, 401, NEED_LOGIN);
    }
    if (p === '/api/orders' && req.method === 'GET') {
      return send(res, 200, store.mine(u.id).map((r) => summary(r, u)).sort((a, b) => b.num.localeCompare(a.num)));
    }
    if (p === '/api/orders' && req.method === 'POST') {
      const body = await readJson(req);
      const rec = store.create(u.id, newOrder(String(body.title || '').trim().slice(0, 120)), now());
      return send(res, 201, { id: rec.id, num: rec.num });
    }
    const leg = p.match(/^\/api\/legacy\/(\d{10})$/);
    if (leg && req.method === 'POST') {
      const rec = store.byNum(leg[1]);
      if (!rec) return send(res, 404, { error: 'Pedido não encontrado.' });
      const body = await readJson(req);
      const r = attempt(rec.num, () => store.checkPin(rec, String(body.pin || '')));
      if (r) return send(res, r, { error: r === 401 ? 'PIN errado.' : DENIED[r] });
      if (!rec.owner) {
        rec.owner = u.id;
        addEvent(rec, { type: 'adopt', by: u.id }, now());
      }
      if (!rec.members.includes(u.id)) rec.members.push(u.id);
      store.touch(rec, now());
      return send(res, 200, { id: rec.id });
    }

    const api = p.match(/^\/api\/orders\/([^/]+)(?:\/(join|chat))?$/);
    if (api) {
      const rec = store.get(api[1]);
      if (!rec) return send(res, 404, { error: 'Pedido não encontrado.' });
      const member = rec.members.includes(u.id);
      if (api[2] === 'join' && req.method === 'POST') {
        if (!member) {
          if (rec.order.status !== 'open') return send(res, 409, { error: 'Este pedido já foi feito: não dá mais para entrar.' });
          rec.members.push(u.id);
          addEvent(rec, { type: 'join', by: u.id }, now());
          store.touch(rec, now());
        }
        return send(res, 200, orderView(rec, u));
      }
      if (!member) {
        if (req.method !== 'GET' || api[2]) return send(res, 403, { error: 'Entre no pedido primeiro.' });
        const o = rec.order;
        return send(res, 200, {
          role: 'guest',
          preview: {
            title: o.title, place: o.place || '', address: o.address || '', status: o.status, date: o.date,
            owner: who(store.userById(rec.owner)), people: o.people.length,
          },
        });
      }
      if (api[2] === 'chat' && req.method === 'POST') {
        const body = await readJson(req);
        const text = String(body.text || '').trim().slice(0, 1000);
        if (!text) return send(res, 400, { error: 'Mensagem vazia.' });
        addEvent(rec, { type: 'msg', by: u.id, text }, now());
        store.touch(rec, now());
        return send(res, 200, orderView(rec, u));
      }
      if (!api[2] && req.method === 'GET') return send(res, 200, orderView(rec, u));
      if (!api[2] && req.method === 'PUT') {
        const body = await readJson(req);
        const { errors, changed } = applyOps(rec, u.id, body.ops, { catalog: catalog.catalog, now: now(), localDate });
        if (changed) store.touch(rec, now());
        return send(res, 200, { ...orderView(rec, u), errors });
      }
      if (!api[2] && req.method === 'DELETE') {
        if (rec.owner !== u.id) return send(res, 403, { error: 'Só quem criou o pedido pode excluir.' });
        store.remove(rec);
        return send(res, 200, { ok: true });
      }
    }

    return send(res, 404, { error: 'Não encontrado.' });
  }

  return http.createServer((req, res) => {
    route(req, res).catch((e) => {
      if (!res.headersSent) send(res, e.status || 500, { error: e.status ? 'Requisição inválida.' : 'Erro no servidor.' });
      if (!e.status) console.error(e);
    });
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
  createServer({ dataDir }).listen(port, () => console.log(`coffee em http://localhost:${port} (dados em ${dataDir})`));
}

module.exports = { createServer };
