'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const NUM_RE = /^\d{10}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const USER_RE = /^[a-z0-9._-]{3,20}$/;
const TIME_ZONE = 'America/Sao_Paulo';

function localParts(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type).value;
  return { year: get('year'), month: get('month'), day: get('day') };
}

const monthPrefix = (date) => { const p = localParts(date); return p.year + p.month; };
const localDate = (date) => { const p = localParts(date); return `${p.year}-${p.month}-${p.day}`; };
const hashSecret = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
const clone = (v) => JSON.parse(JSON.stringify(v));

const ORDER_PRICE_KEYS = ['deliveryMode', 'split', 'pix'];

function catalogFrom(coffees, prices) {
  const p = clone(prices || {});
  for (const k of ORDER_PRICE_KEYS) delete p[k];
  return { coffees: clone(coffees || []), prices: p };
}

function orderFromLegacy(state) {
  const order = clone(state.orders[0]);
  const p = state.prices || {};
  if (order.delivery == null) order.delivery = p.delivery ?? 8;
  if (!order.deliveryMode) order.deliveryMode = p.deliveryMode || 'split';
  if (!order.share) order.share = p.split === 'all' ? 'all' : 'sep';
  if (order.pix == null) order.pix = p.pix || '';
  if ((order.status || 'open') !== 'open' && !order.frozen) order.frozen = catalogFrom(state.coffees, state.prices);
  return order;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function writeAtomic(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

class Store {
  constructor(dataDir) {
    this.root = dataDir;
    this.dir = path.join(dataDir, 'orders');
    fs.mkdirSync(this.dir, { recursive: true });
    this.orders = new Map();
    this.legacyStates = [];
    this.loadOrders();
    this.users = this.readJson('users.json')?.users || [];
  }

  readJson(name) {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.root, name), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  // Carrega todos os pedidos em memória. Os do formato antigo (<número>.json, com PIN)
  // ganham um UUID e passam a ser <uuid>.json, ainda sem dono: quem abrir com o PIN vira dono.
  loadOrders() {
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      const file = path.join(this.dir, f);
      const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (/^\d{10}\.json$/.test(f)) {
        if (rec.state) {
          this.legacyStates.push({ state: rec.state, updatedAt: rec.updatedAt || '' });
          rec.order = orderFromLegacy(rec.state);
          delete rec.state;
        }
        rec.id = crypto.randomUUID();
        rec.order.id = rec.id;
        rec.owner = null;
        rec.members = [];
        rec.events = [];
        this.save(rec);
        fs.unlinkSync(file);
      }
      if (UUID_RE.test(rec.id || '')) this.orders.set(rec.id, rec);
    }
  }

  save(rec) {
    writeAtomic(path.join(this.dir, `${rec.id}.json`), rec);
    this.orders.set(rec.id, rec);
  }

  get(id) {
    return UUID_RE.test(String(id)) ? this.orders.get(id) || null : null;
  }

  byNum(num) {
    if (!NUM_RE.test(String(num))) return null;
    for (const rec of this.orders.values()) if (rec.num === num) return rec;
    return null;
  }

  nextNum(date) {
    const prefix = monthPrefix(date);
    let last = 0;
    for (const rec of this.orders.values()) {
      if (rec.num && rec.num.startsWith(prefix)) last = Math.max(last, Number(rec.num.slice(6)));
    }
    if (last + 1 > 9999) throw new Error('Limite de pedidos do mês atingido');
    return prefix + String(last + 1).padStart(4, '0');
  }

  create(ownerId, order, date) {
    const id = crypto.randomUUID();
    const now = date.toISOString();
    const rec = {
      id, num: this.nextNum(date), owner: ownerId, members: [ownerId], rev: 1, createdAt: now, updatedAt: now,
      order: { ...order, id }, events: [],
    };
    this.save(rec);
    return rec;
  }

  touch(rec, date) {
    rec.rev += 1;
    rec.updatedAt = date.toISOString();
    this.save(rec);
  }

  remove(rec) {
    fs.rmSync(path.join(this.dir, `${rec.id}.json`), { force: true });
    this.orders.delete(rec.id);
  }

  mine(userId) {
    return [...this.orders.values()].filter((r) => r.members.includes(userId));
  }

  checkPin(rec, pin) {
    return !!rec.pinHash && safeEqual(hashSecret(pin, rec.salt), rec.pinHash);
  }

  // ---- usuários ----
  saveUsers() {
    writeAtomic(path.join(this.root, 'users.json'), { users: this.users });
  }

  userById(id) {
    return this.users.find((u) => u.id === id) || null;
  }

  userByName(user) {
    const u = String(user || '').trim().toLowerCase();
    return this.users.find((x) => x.user === u) || null;
  }

  createUser({ user, name, password }, date) {
    const salt = crypto.randomBytes(16).toString('hex');
    const u = {
      id: crypto.randomUUID(), user: String(user).trim().toLowerCase(), name: String(name).trim().slice(0, 60),
      salt, hash: hashSecret(password, salt), pv: 1, pix: '', createdAt: date.toISOString(),
    };
    this.users.push(u);
    this.saveUsers();
    return u;
  }

  checkPassword(u, password) {
    return safeEqual(hashSecret(password, u.salt), u.hash);
  }

  setPassword(u, password) {
    u.salt = crypto.randomBytes(16).toString('hex');
    u.hash = hashSecret(password, u.salt);
    u.pv += 1;
    this.saveUsers();
  }

  // Chave para assinar os cookies de sessão; fica no disco para sobreviver a deploys.
  secret() {
    if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
    const file = path.join(this.root, 'secret');
    try {
      return fs.readFileSync(file, 'utf8').trim();
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const s = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, s, { mode: 0o600 });
    return s;
  }

  // ---- cardápio e preços ----
  catalogFile() {
    return path.join(this.root, 'catalog.json');
  }

  catalog(seed) {
    const cur = this.readJson('catalog.json');
    if (cur) return cur;
    const legacy = this.legacyStates.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).pop();
    const catalog = legacy ? catalogFrom(legacy.state.coffees, legacy.state.prices) : clone(seed);
    const first = { rev: 1, updatedAt: new Date().toISOString(), catalog };
    writeAtomic(this.catalogFile(), first);
    return first;
  }

  saveCatalog(current, rev, catalog, date) {
    if (rev !== current.rev) return { conflict: true };
    const next = { rev: current.rev + 1, updatedAt: date.toISOString(), catalog };
    writeAtomic(this.catalogFile(), next);
    return { conflict: false, rev: next.rev };
  }
}

module.exports = {
  Store, monthPrefix, localDate, safeEqual, NUM_RE, UUID_RE, USER_RE,
};
