'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const NUM_RE = /^\d{10}$/;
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
const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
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

class Store {
  constructor(dataDir) {
    this.root = dataDir;
    this.dir = path.join(dataDir, 'orders');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  file(num) {
    return path.join(this.dir, `${num}.json`);
  }

  nums() {
    return fs.readdirSync(this.dir)
      .filter((f) => /^\d{10}\.json$/.test(f))
      .map((f) => f.slice(0, 10))
      .sort();
  }

  raw(num) {
    if (!NUM_RE.test(String(num))) return null;
    try {
      return JSON.parse(fs.readFileSync(this.file(num), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  read(num) {
    const rec = this.raw(num);
    if (rec && !rec.order && rec.state) {
      rec.order = orderFromLegacy(rec.state);
      delete rec.state;
    }
    return rec;
  }

  write(rec, flag) {
    const target = this.file(rec.num);
    if (flag === 'wx') {
      fs.writeFileSync(target, JSON.stringify(rec), { flag: 'wx' });
      return;
    }
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec));
    fs.renameSync(tmp, target);
  }

  nextNum(date) {
    const prefix = monthPrefix(date);
    const last = this.nums().filter((n) => n.startsWith(prefix)).pop();
    const seq = last ? Number(last.slice(6)) + 1 : 1;
    if (seq > 9999) throw new Error('Limite de pedidos do mês atingido');
    return prefix + String(seq).padStart(4, '0');
  }

  create(pin, order, date) {
    const num = this.nextNum(date);
    const salt = crypto.randomBytes(16).toString('hex');
    const now = date.toISOString();
    const rec = {
      num, salt, pinHash: hashPin(pin, salt), rev: 1, createdAt: now, updatedAt: now,
      order: { ...order, id: num },
    };
    this.write(rec, 'wx');
    return rec;
  }

  checkPin(rec, pin) {
    return safeEqual(hashPin(pin, rec.salt), rec.pinHash);
  }

  update(rec, rev, order, date) {
    if (rev !== rec.rev) return { conflict: true };
    rec.order = { ...order, id: rec.num };
    rec.rev += 1;
    rec.updatedAt = date.toISOString();
    this.write(rec);
    return { conflict: false };
  }

  all() {
    return this.nums().map((n) => this.read(n)).filter(Boolean);
  }

  catalogFile() {
    return path.join(this.root, 'catalog.json');
  }

  catalog(seed) {
    try {
      return JSON.parse(fs.readFileSync(this.catalogFile(), 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const legacy = this.nums().map((n) => this.raw(n)).filter((r) => r && r.state)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).pop();
    const catalog = legacy ? catalogFrom(legacy.state.coffees, legacy.state.prices) : clone(seed);
    const first = { rev: 1, updatedAt: new Date().toISOString(), catalog };
    this.writeCatalog(first);
    return first;
  }

  writeCatalog(rec) {
    const tmp = `${this.catalogFile()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec));
    fs.renameSync(tmp, this.catalogFile());
  }

  saveCatalog(current, rev, catalog, date) {
    if (rev !== current.rev) return { conflict: true };
    const next = { rev: current.rev + 1, updatedAt: date.toISOString(), catalog };
    this.writeCatalog(next);
    return { conflict: false, rev: next.rev };
  }
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = { Store, monthPrefix, localDate, safeEqual, NUM_RE };
