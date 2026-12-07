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

class Store {
  constructor(dataDir) {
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

  read(num) {
    if (!NUM_RE.test(String(num))) return null;
    try {
      return JSON.parse(fs.readFileSync(this.file(num), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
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

  create(pin, state, date) {
    const num = this.nextNum(date);
    const salt = crypto.randomBytes(16).toString('hex');
    const now = date.toISOString();
    const rec = {
      num, salt, pinHash: hashPin(pin, salt), rev: 1, createdAt: now, updatedAt: now,
      state: withNum(state, num),
    };
    this.write(rec, 'wx');
    return rec;
  }

  checkPin(rec, pin) {
    const a = Buffer.from(hashPin(pin, rec.salt), 'hex');
    const b = Buffer.from(rec.pinHash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  update(rec, rev, state, date) {
    if (rev !== rec.rev) return { conflict: true };
    rec.state = withNum(state, rec.num);
    rec.rev += 1;
    rec.updatedAt = date.toISOString();
    this.write(rec);
    return { conflict: false };
  }

  all() {
    return this.nums().map((n) => this.read(n)).filter(Boolean);
  }
}

function withNum(state, num) {
  const order = state.orders[0];
  order.id = num;
  return { ...state, orders: [order], cur: num, sample: false };
}

module.exports = { Store, monthPrefix, localDate, NUM_RE };
