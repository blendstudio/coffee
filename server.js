'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Store, localDate, safeEqual, NUM_RE } = require('./store');

const MAX_BODY = 2 * 1024 * 1024;
const MAX_FAILS = 8;
const LOCK_MS = 15 * 60 * 1000;
const STATE_RE = /(<script type="application\/json" id="state">)[\s\S]*?(<\/script>)/;

function readApp() {
  const html = fs.readFileSync(path.join(__dirname, 'coffee.html'), 'utf8');
  const seed = JSON.parse(html.match(/<script type="application\/json" id="state">([\s\S]*?)<\/script>/)[1]);
  return { html, seed };
}

function summary(rec) {
  const o = rec.order;
  const people = (o.people || []).reduce((n, p) => n + 1 + (p.members || []).length, 0);
  return {
    num: rec.num, title: o.title || '', status: o.status || 'open', date: o.date || '',
    people, updatedAt: rec.updatedAt,
  };
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const validOrder = (o) => isObj(o) && Array.isArray(o.people);
const validCatalog = (c) => isObj(c) && Array.isArray(c.coffees) && isObj(c.prices)
  && Array.isArray(c.prices.p250) && Array.isArray(c.prices.t250);

function createServer({ dataDir, now = () => new Date(), adminPin = process.env.ADMIN_PIN || '' }) {
  const store = new Store(dataDir);
  const app = readApp();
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

  const checkOrder = (req, rec) => attempt(rec.num, () => store.checkPin(rec, req.headers['x-pin'] || ''));
  const checkAdmin = (req) => (adminPin ? attempt('admin', () => safeEqual(req.headers['x-admin-pin'] || '', adminPin)) : 403);

  function page(boot) {
    const script = `<script>window.COFFEE_SERVER=${JSON.stringify(boot)}</script>`;
    return app.html.replace('<script id="main">', `${script}<script id="main">`);
  }

  function localFile() {
    const state = { rev: Date.now(), sample: false, catalog: catalog.catalog, orders: [], history: [] };
    return app.html.replace(STATE_RE, (m, open, close) => open + JSON.stringify(state).replace(/</g, '\\u003c') + close);
  }

  function newOrder(title) {
    return {
      id: '', status: 'open', title: title || 'Novo pedido', date: localDate(now()),
      people: [], address: '', contact: '', obs: '', split: false,
      delivery: catalog.catalog.prices.delivery ?? 8, deliveryMode: 'split', share: 'sep', pix: '',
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

  const DENIED = { 401: 'PIN errado.', 403: 'Edição do cardápio desligada: falta configurar o ADMIN_PIN.', 429: 'Muitas tentativas.' };

  async function route(req, res) {
    const p = new URL(req.url, 'http://x').pathname;
    const html = 'text/html; charset=utf-8';

    if (req.method === 'GET' && p === '/') return send(res, 200, page({ page: 'home' }), html);
    if (req.method === 'GET' && p === '/healthz') return send(res, 200, { ok: true });
    if (req.method === 'GET' && p === '/coffee.html') {
      return send(res, 200, localFile(), html, { 'content-disposition': 'attachment; filename="Pedido de cafe.html"' });
    }

    const pg = p.match(/^\/p\/([^/]+)$/);
    if (req.method === 'GET' && pg) {
      if (!store.read(pg[1])) return send(res, 404, '<!doctype html><meta charset="utf-8"><p>Pedido não encontrado. <a href="/">Voltar</a></p>', html);
      return send(res, 200, page({ page: 'order', num: pg[1] }), html);
    }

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

    if (p === '/api/orders' && req.method === 'GET') {
      return send(res, 200, store.all().map(summary).sort((a, b) => b.num.localeCompare(a.num)));
    }
    if (p === '/api/orders' && req.method === 'POST') {
      const body = await readJson(req);
      if (!/^\d{4}$/.test(String(body.pin || ''))) return send(res, 400, { error: 'O PIN precisa ter 4 dígitos.' });
      const rec = store.create(body.pin, newOrder(String(body.title || '').trim().slice(0, 120)), now());
      return send(res, 201, { num: rec.num });
    }

    const api = p.match(/^\/api\/orders\/([^/]+)$/);
    if (api) {
      const rec = NUM_RE.test(api[1]) && store.read(api[1]);
      if (!rec) return send(res, 404, { error: 'Pedido não encontrado.' });
      const denied = checkOrder(req, rec);
      if (denied) return send(res, denied, { error: DENIED[denied] });
      if (req.method === 'GET') return send(res, 200, { rev: rec.rev, order: rec.order });
      if (req.method === 'PUT') {
        const body = await readJson(req);
        if (!validOrder(body.order)) return send(res, 400, { error: 'Pedido inválido.' });
        const r = store.update(rec, body.rev, body.order, now());
        if (r.conflict) return send(res, 409, { rev: rec.rev, order: rec.order });
        return send(res, 200, { rev: rec.rev });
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
