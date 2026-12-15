'use strict';

// Quem pode mudar o quê num pedido online, e o histórico que cada mudança deixa.
// O cliente manda uma lista de operações; cada uma é conferida aqui contra o papel de quem mandou.

const STATUS = ['open', 'sent', 'awaiting_reply', 'awaiting_shipment', 'received'];
const SZ = { 250: '250g', 500: '500g', 1000: '1kg' };
const GRINDS = ['Grão', 'Moído'];
const META = ['title', 'date', 'place', 'address', 'contact', 'obs', 'delivery', 'deliveryMode', 'share', 'split', 'status'];
const MAX_EVENTS = 400;
const MERGE_MS = 3 * 60 * 1000;

const str = (v, n) => String(v ?? '').slice(0, n);
const clone = (v) => JSON.parse(JSON.stringify(v));
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function cleanItems(arr) {
  return (Array.isArray(arr) ? arr : []).slice(0, 60).filter(isObj).map((it) => ({
    id: str(it.id, 20) || Math.random().toString(36).slice(2, 9),
    coffee: str(it.coffee, 20),
    size: SZ[it.size] ? String(it.size) : '250',
    grind: GRINDS.includes(it.grind) ? it.grind : 'Grão',
    qty: Math.max(1, Math.min(99, parseInt(it.qty, 10) || 1)),
  }));
}

function cleanCard(c) {
  return {
    id: str(c.id, 20),
    code: /^[A-Z0-9]{4,8}$/.test(String(c.code || '')) ? c.code : '',
    owner: typeof c.owner === 'string' ? str(c.owner, 40) : null,
    name: str(c.name, 80),
    paid: !!c.paid,
    delivered: !!c.delivered,
    items: cleanItems(c.items),
    members: (Array.isArray(c.members) ? c.members : []).slice(0, 30).filter(isObj).map((m) => ({
      id: str(m.id, 20) || Math.random().toString(36).slice(2, 9),
      name: str(m.name, 80),
      payer: m.payer === 'self' ? 'self' : 'resp',
      paid: !!m.paid,
      delivered: !!m.delivered,
      items: cleanItems(m.items),
    })),
  };
}

function cleanMeta(k, v) {
  if (k === 'delivery') { const x = parseFloat(v); return Number.isFinite(x) && x >= 0 && x < 100000 ? x : null; }
  if (k === 'deliveryMode') return v === 'each' ? 'each' : 'split';
  if (k === 'share') return v === 'all' ? 'all' : 'sep';
  if (k === 'split') return !!v;
  if (k === 'status') return STATUS.includes(v) ? v : null;
  if (k === 'date') return /^\d{4}-\d\d-\d\d$/.test(String(v)) || v === '' ? String(v) : null;
  return str(v, k === 'obs' ? 300 : k === 'title' ? 120 : 200);
}

// Linhas legíveis de um card ("2× Arara 250g grão", "Bia: 1× ..."), para o histórico.
function cardLines(card, coffees) {
  const name = (id) => (coffees.find((c) => c.id === id) || {}).name || 'café removido';
  const one = (it) => `${it.qty}× ${name(it.coffee)} ${SZ[it.size]} ${it.grind.toLowerCase()}`;
  const out = card.items.map(one);
  for (const m of card.members) for (const it of m.items) out.push(`${m.name || 'Sem nome'}: ${one(it)}`);
  return out;
}

function addEvent(rec, ev, now) {
  ev.at = now.toISOString();
  const last = rec.events[rec.events.length - 1];
  if (ev.key && last && last.key === ev.key && now - new Date(last.at) < MERGE_MS) {
    // Várias mudanças seguidas da mesma pessoa no mesmo card/campo viram um evento só.
    const merged = {
      ...last, ...ev, before: last.before, from: last.from, oldName: last.oldName, created: !!(last.created || ev.created),
    };
    if (!merged.created) delete merged.created;
    const same = ev.type === 'edit' ? JSON.stringify([...merged.before].sort()) === JSON.stringify([...merged.after].sort()) && merged.name === merged.oldName
      : ev.type === 'meta' || ev.type === 'status' ? JSON.stringify(merged.from) === JSON.stringify(merged.to) : false;
    if ((merged.created && merged.removed) || (same && !merged.created && !merged.removed)) rec.events.pop();
    else rec.events[rec.events.length - 1] = merged;
  } else {
    rec.events.push(ev);
  }
  if (rec.events.length > MAX_EVENTS) rec.events.splice(0, rec.events.length - MAX_EVENTS);
}

const keepMarks = (to, from) => {
  to.paid = from.paid; to.delivered = from.delivered;
  for (const m of to.members) {
    const om = from.members.find((x) => x.id === m.id);
    m.paid = om ? om.paid : false; m.delivered = om ? om.delivered : false;
  }
};

/**
 * Aplica as operações de `uid` no registro do pedido.
 * ops: {op:'meta', fields} | {op:'card', card} | {op:'del', id} | {op:'claim', id}
 * Devolve a lista de recusas (texto); o que foi aceito já está em rec.
 */
function applyOps(rec, uid, ops, { catalog, now, localDate }) {
  const o = rec.order;
  const owner = rec.owner === uid;
  const errors = [];
  const refuse = (t) => { if (!errors.includes(t)) errors.push(t); };
  const coffees = () => (o.frozen || catalog).coffees || [];
  let changed = false;

  for (const op of (Array.isArray(ops) ? ops : []).slice(0, 300)) {
    if (!isObj(op)) continue;
    const open = o.status === 'open';

    if (op.op === 'meta') {
      if (!owner) { refuse('Só quem criou o pedido muda os dados dele.'); continue; }
      const f = isObj(op.fields) ? op.fields : {};
      for (const k of META) {
        if (!(k in f)) continue;
        const v = cleanMeta(k, f[k]);
        if (v === null || JSON.stringify(v) === JSON.stringify(o[k])) continue;
        if (!open && k !== 'status') { refuse('O pedido já foi feito: os dados estão travados. Volte o status para “Em aberto” para mudar.'); continue; }
        if (k === 'status') {
          addEvent(rec, { type: 'status', by: uid, key: `${uid}|status`, from: o.status, to: v }, now);
          if (v === 'open') { delete o.frozen; delete o.closedAt; } else if (o.status === 'open') { o.frozen = clone(catalog); o.closedAt = localDate(now); }
        } else if (['place', 'address', 'delivery', 'deliveryMode', 'share', 'title'].includes(k)) {
          addEvent(rec, { type: 'meta', by: uid, key: `${uid}|${k}`, field: k, from: o[k] ?? '', to: v }, now);
        }
        o[k] = v;
        changed = true;
      }
      continue;
    }

    if (op.op === 'card') {
      if (!isObj(op.card)) continue;
      const c = cleanCard(op.card);
      if (!c.id) continue;
      const old = o.people.find((p) => p.id === c.id);
      if (!open) {
        // Pedido feito: só o dono marca quem pagou e quem recebeu.
        if (owner && old) {
          old.paid = c.paid; old.delivered = c.delivered;
          for (const m of old.members) { const nm = c.members.find((x) => x.id === m.id); if (nm) { m.paid = nm.paid; m.delivered = nm.delivered; } }
          changed = true;
        } else refuse('O pedido já foi feito: ninguém muda mais os itens.');
        continue;
      }
      if (old) {
        if (!owner && old.owner !== uid) { refuse('Você só pode mudar o seu próprio pedido.'); continue; }
        c.owner = old.owner;
        if (!c.code) c.code = old.code;
        if (!owner) keepMarks(c, old);
        const before = cardLines(old, coffees());
        const after = cardLines(c, coffees());
        if (JSON.stringify(before) !== JSON.stringify(after) || c.name !== old.name) {
          addEvent(rec, { type: 'edit', by: uid, key: `${uid}|card|${c.id}`, target: old.owner, card: c.id, oldName: old.name, name: c.name, before, after }, now);
        }
        o.people[o.people.indexOf(old)] = c;
      } else {
        if (owner) {
          if (c.owner !== uid || o.people.some((p) => p.owner === uid)) c.owner = null;
        } else {
          if (o.people.some((p) => p.owner === uid)) { refuse('Você já tem um card neste pedido.'); continue; }
          c.owner = uid;
          c.paid = false; c.delivered = false;
          for (const m of c.members) { m.paid = false; m.delivered = false; }
        }
        o.people.push(c);
        addEvent(rec, { type: 'edit', by: uid, key: `${uid}|card|${c.id}`, target: c.owner, card: c.id, created: true, oldName: c.name, name: c.name, before: [], after: cardLines(c, coffees()) }, now);
      }
      changed = true;
      continue;
    }

    if (op.op === 'del') {
      const old = o.people.find((p) => p.id === op.id);
      if (!old) continue;
      if (!open) { refuse('O pedido já foi feito: ninguém muda mais os itens.'); continue; }
      if (!owner && old.owner !== uid) { refuse('Você só pode mudar o seu próprio pedido.'); continue; }
      o.people.splice(o.people.indexOf(old), 1);
      addEvent(rec, { type: 'edit', by: uid, key: `${uid}|card|${old.id}`, target: old.owner, card: old.id, removed: true, oldName: old.name, name: old.name, before: cardLines(old, coffees()), after: [] }, now);
      changed = true;
      continue;
    }

    if (op.op === 'claim') {
      const old = o.people.find((p) => p.id === op.id);
      if (!old) continue;
      if (!open) { refuse('O pedido já foi feito: ninguém muda mais os itens.'); continue; }
      if (old.owner) { refuse('Esse card já é de outra pessoa.'); continue; }
      if (o.people.some((p) => p.owner === uid)) { refuse('Você já tem um card neste pedido.'); continue; }
      old.owner = uid;
      addEvent(rec, { type: 'claim', by: uid, card: old.id, name: old.name }, now);
      changed = true;
    }
  }
  return { errors, changed };
}

module.exports = { applyOps, addEvent, cleanCard, cardLines, STATUS, META };
