'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Store, localDate, NUM_RE } = require('./store');

const MAX_BODY = 2 * 1024 * 1024;
const MAX_FAILS = 8;
const LOCK_MS = 15 * 60 * 1000;

function readApp() {
  const html = fs.readFileSync(path.join(__dirname, 'coffee.html'), 'utf8');
  const seed = JSON.parse(html.match(/<script type="application\/json" id="state">([\s\S]*?)<\/script>/)[1]);
  return { html, seed };
}

function summary(rec) {
  const o = rec.state.orders[0];
  const people = (o.people || []).reduce((n, p) => n + 1 + (p.members || []).length, 0);
  return {
    num: rec.num, title: o.title || '', status: o.status || 'open', date: o.date || '',
    people, updatedAt: rec.updatedAt,
  };
}

function validState(state) {
  return state && typeof state === 'object'
    && Array.isArray(state.orders) && state.orders.length === 1
    && state.orders[0] && typeof state.orders[0] === 'object' && Array.isArray(state.orders[0].people)
    && Array.isArray(state.coffees) && state.prices && typeof state.prices === 'object';
}

function createServer({ dataDir, now = () => new Date() }) {
  const store = new Store(dataDir);
  const app = readApp();
  const home = fs.readFileSync(path.join(__dirname, 'public', 'home.html'), 'utf8');
  const fails = new Map();

  function newState(title) {
    const latest = store.all().sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).pop();
    const base = latest ? latest.state : app.seed;
    const prices = { ...JSON.parse(JSON.stringify(base.prices)), pix: '' };
    return {
      rev: 0, sample: false, coffees: JSON.parse(JSON.stringify(base.coffees)), prices, history: [],
      orders: [{
        id: '', status: 'open', title: title || 'Novo pedido', date: localDate(now()),
        people: [], address: '', contact: '', obs: '', split: false,
      }],
    };
  }

  function locked(num) {
    const f = fails.get(num);
    return f && f.count >= MAX_FAILS && now() - f.since < LOCK_MS;
  }

  function authorize(req, rec) {
    if (locked(rec.num)) return 429;
    if (store.checkPin(rec, req.headers['x-pin'] || '')) {
      fails.delete(rec.num);
      return 0;
    }
    const f = fails.get(rec.num);
    if (!f || now() - f.since >= LOCK_MS) fails.set(rec.num, { count: 1, since: now() });
    else f.count += 1;
    return 401;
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

  async function route(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const html = 'text/html; charset=utf-8';

    if (req.method === 'GET' && p === '/') return send(res, 200, home, html);
    if (req.method === 'GET' && p === '/healthz') return send(res, 200, { ok: true });
    if (req.method === 'GET' && p === '/coffee.html') {
      return send(res, 200, app.html, html, { 'content-disposition': 'attachment; filename="Pedido de cafe.html"' });
    }

    const page = p.match(/^\/p\/([^/]+)$/);
    if (req.method === 'GET' && page) {
      if (!store.read(page[1])) return send(res, 404, '<!doctype html><meta charset="utf-8"><p>Pedido não encontrado. <a href="/">Voltar</a></p>', html);
      const boot = `<script>window.COFFEE_SERVER=${JSON.stringify({ num: page[1] })}</script>`;
      return send(res, 200, app.html.replace('<script id="main">', `${boot}<script id="main">`), html);
    }

    if (p === '/api/orders' && req.method === 'GET') {
      const list = store.all().map(summary).sort((a, b) => b.num.localeCompare(a.num));
      return send(res, 200, list);
    }
    if (p === '/api/orders' && req.method === 'POST') {
      const body = await readJson(req);
      if (!/^\d{4}$/.test(String(body.pin || ''))) return send(res, 400, { error: 'O PIN precisa ter 4 dígitos.' });
      const title = String(body.title || '').trim().slice(0, 120);
      const rec = store.create(body.pin, newState(title), now());
      return send(res, 201, { num: rec.num });
    }

    const api = p.match(/^\/api\/orders\/([^/]+)$/);
    if (api) {
      if (!NUM_RE.test(api[1])) return send(res, 404, { error: 'Pedido não encontrado.' });
      const rec = store.read(api[1]);
      if (!rec) return send(res, 404, { error: 'Pedido não encontrado.' });
      const denied = authorize(req, rec);
      if (denied) return send(res, denied, { error: denied === 429 ? 'Muitas tentativas.' : 'PIN errado.' });
      if (req.method === 'GET') return send(res, 200, { rev: rec.rev, state: rec.state });
      if (req.method === 'PUT') {
        const body = await readJson(req);
        if (!validState(body.state)) return send(res, 400, { error: 'Pedido inválido.' });
        const r = store.update(rec, body.rev, body.state, now());
        if (r.conflict) return send(res, 409, { rev: rec.rev, state: rec.state });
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
