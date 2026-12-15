'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createServer } = require('../server');

async function start({ date = '2026-12-07T15:00:00Z', adminPin = '9876', dataDir } = {}) {
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'coffee-'));
  const clock = { now: new Date(date) };
  const server = createServer({ dataDir: dir, now: () => clock.now, adminPin });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, p, { body, cookie, admin, type } = {}) => fetch(base + p, {
    method,
    redirect: 'manual',
    headers: {
      'content-type': type || 'application/json', ...(cookie ? { cookie } : {}), ...(admin != null ? { 'x-admin-pin': admin } : {}),
    },
    body: body && JSON.stringify(body),
  });
  async function signup(user, name = user) {
    const r = await call('POST', '/api/signup', { body: { user, name, password: 'segredo1' } });
    assert.strictEqual(r.status, 201, await r.clone().text());
    const cookie = r.headers.get('set-cookie').split(';')[0];
    return { cookie, me: (await r.json()).me };
  }
  const as = (who) => ({
    get: async (p) => { const r = await call('GET', p, { cookie: who.cookie }); return { status: r.status, body: await r.json() }; },
    send: async (m, p, body) => { const r = await call(m, p, { cookie: who.cookie, body }); return { status: r.status, body: await r.json() }; },
  });
  return { server, call, clock, dir, signup, as };
}

async function orderWithParticipant(env) {
  const ana = await env.signup('ana', 'Ana');
  const bia = await env.signup('bia', 'Bia');
  const A = env.as(ana);
  const B = env.as(bia);
  const { body: { id } } = await A.send('POST', '/api/orders', { title: 'Dezembro' });
  await B.send('POST', `/api/orders/${id}/join`, {});
  return { ana, bia, A, B, id };
}

const card = (id, owner, name, qty = 1) => ({
  id, code: '', owner, name, items: [{ id: 'i' + id, coffee: 'arara', size: '250', grind: 'Grão', qty }], members: [],
});

test('cadastro, login e sessão', async (t) => {
  const env = await start();
  t.after(() => env.server.close());
  assert.strictEqual((await env.call('POST', '/api/signup', { body: { user: 'A', name: 'x', password: 'segredo1' } })).status, 400);
  assert.strictEqual((await env.call('POST', '/api/signup', { body: { user: 'ana', name: 'Ana', password: '123' } })).status, 400);
  const ana = await env.signup('ana', 'Ana');
  assert.strictEqual(ana.me.user, 'ana');
  assert.ok(!('hash' in ana.me) && !('salt' in ana.me));
  assert.strictEqual((await env.call('POST', '/api/signup', { body: { user: 'Ana', name: 'Outra', password: 'segredo1' } })).status, 409);
  assert.strictEqual((await env.call('POST', '/api/login', { body: { user: 'ana', password: 'errada1' } })).status, 401);
  const ok = await env.call('POST', '/api/login', { body: { user: ' ANA ', password: 'segredo1' } });
  assert.strictEqual(ok.status, 200);
  assert.match(ok.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/);
  assert.strictEqual((await env.call('GET', '/api/me')).status, 401);
  assert.strictEqual((await env.call('GET', '/api/me', { cookie: 'sid=abc.def' })).status, 401);
  const A = env.as(ana);
  assert.strictEqual((await A.send('PUT', '/api/me', { pix: 'ana@pix.com', name: 'Ana Paula' })).body.me.pix, 'ana@pix.com');
  // trocar a senha derruba as sessões antigas
  assert.strictEqual((await A.send('PUT', '/api/me', { password: 'errada', newPassword: 'novasenha' })).status, 401);
  assert.strictEqual((await A.send('PUT', '/api/me', { password: 'segredo1', newPassword: 'novasenha' })).status, 200);
  assert.strictEqual((await A.get('/api/me')).status, 401);
  assert.strictEqual((await env.call('POST', '/api/login', { body: { user: 'ana', password: 'novasenha' } })).status, 200);
});

test('bloqueia o login depois de muitas senhas erradas', async (t) => {
  const env = await start();
  t.after(() => env.server.close());
  await env.signup('ana');
  for (let i = 0; i < 8; i++) await env.call('POST', '/api/login', { body: { user: 'ana', password: 'x' } });
  assert.strictEqual((await env.call('POST', '/api/login', { body: { user: 'ana', password: 'segredo1' } })).status, 429);
});

test('recusa mudanças que não são JSON (formulário de outro site)', async (t) => {
  const env = await start();
  t.after(() => env.server.close());
  const ana = await env.signup('ana');
  assert.strictEqual((await env.call('POST', '/api/orders', { cookie: ana.cookie, type: 'text/plain', body: { title: 'x' } })).status, 415);
});

test('numera pedidos como ANOMESSEQ, usa UUID no link e mostra só os pedidos de quem participa', async (t) => {
  const env = await start();
  t.after(() => env.server.close());
  const A = env.as(await env.signup('ana'));
  const C = env.as(await env.signup('caio'));
  const a1 = (await A.send('POST', '/api/orders', { title: 'Um' })).body;
  assert.strictEqual(a1.num, '2026120001');
  assert.match(a1.id, /^[0-9a-f-]{36}$/);
  env.clock.now = new Date('2027-01-01T01:00:00Z'); // ainda dezembro em Brasília
  assert.strictEqual((await C.send('POST', '/api/orders', { title: 'Dois' })).body.num, '2026120002');
  env.clock.now = new Date('2027-01-01T12:00:00Z');
  assert.strictEqual((await C.send('POST', '/api/orders', {})).body.num, '2027010001');
  const mine = (await A.get('/api/orders')).body;
  assert.deepStrictEqual(mine.map((o) => [o.title, o.role]), [['Um', 'owner']]);
  assert.strictEqual((await env.call('GET', '/api/orders')).status, 401);
  assert.strictEqual((await A.get(`/api/orders/${crypto.randomUUID()}`)).status, 404);
  assert.strictEqual((await A.get('/api/orders/2026120001')).status, 404);
});

test('quem tem o link vê um resumo, entra e passa a ver o pedido', async (t) => {
  const env = await start();
  t.after(() => env.server.close());
  const A = env.as(await env.signup('ana', 'Ana'));
  const B = env.as(await env.signup('bia', 'Bia'));
  const { id } = (await A.send('POST', '/api/orders', { title: 'Dezembro' })).body;
  const order = (await A.get(`/api/orders/${id}`)).body;
  assert.strictEqual(order.role, 'owner');
  assert.strictEqual(order.order.delivery, 8);
  const guest = (await B.get(`/api/orders/${id}`)).body;
  assert.strictEqual(guest.role, 'guest');
  assert.strictEqual(guest.preview.owner.name, 'Ana');
  assert.ok(!guest.order);
  assert.strictEqual((await B.send('PUT', `/api/orders/${id}`, { ops: [] })).status, 403);
  assert.strictEqual((await B.send('POST', `/api/orders/${id}/chat`, { text: 'oi' })).status, 403);
  const joined = (await B.send('POST', `/api/orders/${id}/join`, {})).body;
  assert.strictEqual(joined.role, 'member');
  assert.strictEqual(joined.events.at(-1).type, 'join');
  assert.deepStrictEqual((await B.get('/api/orders')).body.map((o) => o.role), ['member']);
});

test('participante mexe só no próprio card; o dono mexe em tudo e a mudança aparece para o participante', async (t) => {
  const env = await start();
  t.after(() => env.server.close());
  const { A, B, id, ana, bia } = await orderWithParticipant(env);
  const url = `/api/orders/${id}`;
  // dono cria o próprio card e um card de alguém sem conta
  let r = await A.send('PUT', url, { ops: [{ op: 'card', card: card('a1', ana.me.id, 'Ana') }, { op: 'card', card: card('x1', null, 'Caio') }] });
  assert.deepStrictEqual(r.body.errors, []);
  assert.deepStrictEqual(r.body.order.people.map((p) => p.owner), [ana.me.id, null]);
  // participante: cria o dele; não pode criar outro, nem mexer no da Ana, nem nos dados do pedido
  r = await B.send('PUT', url, { ops: [{ op: 'card', card: { ...card('b1', 'qualquer', 'Bia'), paid: true } }] });
  assert.deepStrictEqual(r.body.errors, []);
  const b1 = r.body.order.people.find((p) => p.id === 'b1');
  assert.strictEqual(b1.owner, bia.me.id);
  assert.strictEqual(b1.paid, false);
  r = await B.send('PUT', url, {
    ops: [{ op: 'card', card: card('b2', null, 'Outra') }, { op: 'card', card: card('a1', null, 'Ana', 9) }, { op: 'meta', fields: { delivery: 0 } }, { op: 'del', id: 'x1' }],
  });
  assert.strictEqual(r.body.errors.length, 3);
  assert.strictEqual(r.body.order.people.length, 3);
  assert.strictEqual(r.body.order.people[0].items[0].qty, 1);
  assert.strictEqual(r.body.order.delivery, 8);
  // participante muda o próprio card (e não consegue se marcar como pago)
  r = await B.send('PUT', url, { ops: [{ op: 'card', card: { ...card('b1', null, 'Bia', 2), paid: true } }] });
  assert.strictEqual(r.body.order.people[2].items[0].qty, 2);
  assert.strictEqual(r.body.order.people[2].paid, false);
  // dono muda o card da Bia e o frete
  r = await A.send('PUT', url, { ops: [{ op: 'card', card: { ...card('b1', null, 'Bia', 1), paid: true } }, { op: 'meta', fields: { delivery: 10, place: 'Escritório' } }] });
  const nb = r.body.order.people[2];
  assert.deepStrictEqual([nb.owner, nb.paid, nb.items[0].qty], [bia.me.id, true, 1]);
  assert.strictEqual(r.body.order.delivery, 10);
  const seen = (await B.get(url)).body;
  const edit = seen.events.filter((e) => e.type === 'edit' && e.target === bia.me.id && e.by === ana.me.id).pop();
  assert.deepStrictEqual(edit.before, ['2× Arara 250g grão']);
  assert.deepStrictEqual(edit.after, ['1× Arara 250g grão']);
  assert.ok(seen.events.some((e) => e.type === 'meta' && e.field === 'delivery' && e.from === 8 && e.to === 10));
  assert.strictEqual(seen.users[ana.me.id].name, 'Ana');
  // participante assume o card sem conta? não: já tem um. Um terceiro sim.
  assert.strictEqual((await B.send('PUT', url, { ops: [{ op: 'claim', id: 'x1' }] })).body.errors.length, 1);
  const caio = await env.signup('caio', 'Caio');
  const Cc = env.as(caio);
  await Cc.send('POST', `${url}/join`, {});
  r = await Cc.send('PUT', url, { ops: [{ op: 'claim', id: 'x1' }] });
  assert.strictEqual(r.body.order.people[1].owner, caio.me.id);
  // participante remove o próprio card
  r = await B.send('PUT', url, { ops: [{ op: 'del', id: 'b1' }] });
  assert.ok(!r.body.order.people.some((p) => p.id === 'b1'));
});

test('várias mudanças seguidas no mesmo card viram um evento só', async (t) => {
  const env = await start();
  t.after(() => env.server.close());
  const { B, id } = await orderWithParticipant(env);
  const url = `/api/orders/${id}`;
  await B.send('PUT', url, { ops: [{ op: 'card', card: card('b1', null, 'Bia', 1) }] });
  await B.send('PUT', url, { ops: [{ op: 'card', card: card('b1', null, 'Bia', 2) }] });
  await B.send('PUT', url, { ops: [{ op: 'card', card: card('b1', null, 'Bia', 3) }] });
  const ev = (await B.get(url)).body.events.filter((e) => e.type === 'edit');
  assert.strictEqual(ev.length, 1);
  assert.ok(ev[0].created);
  assert.deepStrictEqual(ev[0].after, ['3× Arara 250g grão']);
  env.clock.now = new Date('2026-12-07T15:10:00Z');
  await B.send('PUT', url, { ops: [{ op: 'card', card: card('b1', null, 'Bia', 4) }] });
  await B.send('PUT', url, { ops: [{ op: 'card', card: card('b1', null, 'Bia', 3) }] }); // desfez: some do histórico
  assert.strictEqual((await B.get(url)).body.events.filter((e) => e.type === 'edit').length, 1);
});

test('pedido feito: ninguém muda itens; o dono só marca pagamento e entrega', async (t) => {
  const env = await start();
  t.after(() => env.server.close());
  const { A, B, id, ana } = await orderWithParticipant(env);
  const url = `/api/orders/${id}`;
  await A.send('PUT', url, { ops: [{ op: 'card', card: card('a1', ana.me.id, 'Ana') }] });
  await B.send('PUT', url, { ops: [{ op: 'card', card: card('b1', null, 'Bia') }] });
  let r = await A.send('PUT', url, { ops: [{ op: 'meta', fields: { status: 'sent' } }] });
  assert.ok(r.body.order.frozen && r.body.order.frozen.coffees.length > 0);
  r = await B.send('PUT', url, { ops: [{ op: 'card', card: card('b1', null, 'Bia', 5) }] });
  assert.strictEqual(r.body.errors.length, 1);
  r = await A.send('PUT', url, { ops: [{ op: 'card', card: { ...card('b1', null, 'Bia', 5), paid: true, delivered: true } }, { op: 'meta', fields: { delivery: 1 } }, { op: 'del', id: 'a1' }] });
  const b1 = r.body.order.people.find((p) => p.id === 'b1');
  assert.deepStrictEqual([b1.items[0].qty, b1.paid, b1.delivered], [1, true, true]);
  assert.strictEqual(r.body.order.delivery, 8);
  assert.strictEqual(r.body.order.people.length, 2);
  assert.strictEqual(r.body.errors.length, 2);
  assert.strictEqual((await env.as(await env.signup('caio')).send('POST', `${url}/join`, {})).status, 409);
  r = await A.send('PUT', url, { ops: [{ op: 'meta', fields: { status: 'open' } }] });
  assert.ok(!r.body.order.frozen);
});

test('conversa do pedido e exclusão só pelo dono', async (t) => {
  const env = await start();
  t.after(() => env.server.close());
  const { A, B, id, bia } = await orderWithParticipant(env);
  const url = `/api/orders/${id}`;
  assert.strictEqual((await B.send('POST', `${url}/chat`, { text: '  ' })).status, 400);
  const r = await B.send('POST', `${url}/chat`, { text: 'Entrega na portaria?' });
  assert.deepStrictEqual([r.body.events.at(-1).type, r.body.events.at(-1).by, r.body.events.at(-1).text], ['msg', bia.me.id, 'Entrega na portaria?']);
  assert.strictEqual((await A.get(url)).body.events.at(-1).text, 'Entrega na portaria?');
  assert.strictEqual((await B.send('DELETE', url)).status, 403);
  assert.strictEqual((await A.send('DELETE', url)).status, 200);
  assert.strictEqual((await A.get(url)).status, 404);
});

test('catálogo é público para ler e só o admin edita', async (t) => {
  const env = await start();
  t.after(() => env.server.close());
  const { call } = env;
  const { rev, catalog } = await (await call('GET', '/api/catalog')).json();
  assert.ok(catalog.coffees.length > 0);
  assert.ok(!('pix' in catalog.prices) && !('deliveryMode' in catalog.prices));
  catalog.prices.delivery = 12;
  catalog.coffees = catalog.coffees.slice(0, 2);
  assert.strictEqual((await call('PUT', '/api/catalog', { body: { rev, catalog } })).status, 401);
  assert.strictEqual((await call('GET', '/api/admin', { admin: '0000' })).status, 401);
  assert.strictEqual((await call('GET', '/api/admin', { admin: '9876' })).status, 200);
  assert.strictEqual((await call('PUT', '/api/catalog', { admin: '9876', body: { rev, catalog } })).status, 200);
  assert.strictEqual((await call('PUT', '/api/catalog', { admin: '9876', body: { rev, catalog } })).status, 409);
  assert.strictEqual((await (await call('GET', '/api/catalog')).json()).catalog.coffees.length, 2);
  const A = env.as(await env.signup('ana'));
  const { id } = (await A.send('POST', '/api/orders', {})).body;
  assert.strictEqual((await A.get(`/api/orders/${id}`)).body.order.delivery, 12);
});

test('sem ADMIN_PIN configurado, ninguém edita o catálogo', async (t) => {
  const { server, call } = await start({ adminPin: '' });
  t.after(() => server.close());
  const { rev, catalog } = await (await call('GET', '/api/catalog')).json();
  assert.strictEqual((await call('PUT', '/api/catalog', { admin: '', body: { rev, catalog } })).status, 403);
  assert.strictEqual((await call('GET', '/api/admin', { admin: 'x' })).status, 403);
});

test('pedidos antigos (número + PIN) ganham UUID e viram de quem abrir com o PIN', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coffee-'));
  fs.mkdirSync(path.join(dataDir, 'orders'));
  const coffees = [{ id: 'arara', name: 'Arara', available: true }];
  const prices = {
    p250: [35.99, 59.89, 85.99, 99.99], t250: [{ min: 5, kg: 96 }], p500: 50.99, p1k: 95.99, p2k: 189,
    bulkKg: 92.5, bulkMin: 5, delivery: 10, deliveryMode: 'each', split: 'all', pix: 'Pix: abc',
  };
  const legacy = (num, status, updatedAt, withState) => {
    const order = { id: num, status, title: 'Texanos', people: [{ id: 'p1', name: 'Ana', items: [], members: [] }] };
    return {
      num, salt: 'aa', pinHash: crypto.scryptSync('1234', 'aa', 32).toString('hex'), rev: 3, createdAt: updatedAt, updatedAt,
      ...(withState ? { state: { coffees, prices, orders: [order] } } : { order: { ...order, delivery: 7 } }),
    };
  };
  fs.writeFileSync(path.join(dataDir, 'orders', '2026120001.json'), JSON.stringify(legacy('2026120001', 'open', '2026-12-07T20:43:48.885Z', true)));
  fs.writeFileSync(path.join(dataDir, 'orders', '2026120002.json'), JSON.stringify(legacy('2026120002', 'sent', '2026-12-07T10:00:00.000Z', true)));
  fs.writeFileSync(path.join(dataDir, 'orders', '2026120003.json'), JSON.stringify(legacy('2026120003', 'open', '2026-12-07T11:00:00.000Z', false)));
  const env = await start({ dataDir });
  t.after(() => env.server.close());

  const files = fs.readdirSync(path.join(dataDir, 'orders'));
  assert.strictEqual(files.length, 3);
  assert.ok(files.every((f) => /^[0-9a-f-]{36}\.json$/.test(f)));
  const { catalog } = await (await env.call('GET', '/api/catalog')).json();
  assert.deepStrictEqual(catalog.coffees, coffees);
  assert.ok(!('pix' in catalog.prices));

  const ana = await env.signup('ana');
  const A = env.as(ana);
  assert.strictEqual((await A.send('POST', '/api/legacy/2026120001', { pin: '0000' })).status, 401);
  assert.strictEqual((await A.send('POST', '/api/legacy/2026129999', { pin: '1234' })).status, 404);
  const { id } = (await A.send('POST', '/api/legacy/2026120001', { pin: '1234' })).body;
  const open = (await A.get(`/api/orders/${id}`)).body;
  assert.deepStrictEqual([open.role, open.num, open.order.title, open.order.people[0].name], ['owner', '2026120001', 'Texanos', 'Ana']);
  assert.deepStrictEqual([open.order.delivery, open.order.deliveryMode, open.order.share], [10, 'each', 'all']);
  // segundo a abrir com o PIN entra como participante
  const B = env.as(await env.signup('bia'));
  const again = (await B.send('POST', '/api/legacy/2026120001', { pin: '1234' })).body;
  assert.strictEqual(again.id, id);
  assert.strictEqual((await B.get(`/api/orders/${id}`)).body.role, 'member');
  // /p/<número> leva direto ao pedido de quem já participa
  const redir = await env.call('GET', '/p/2026120001', { cookie: ana.cookie });
  assert.strictEqual(redir.status, 302);
  assert.strictEqual(redir.headers.get('location'), `/order/${id}`);
  const sent = (await A.send('POST', '/api/legacy/2026120002', { pin: '1234' })).body;
  assert.deepStrictEqual((await A.get(`/api/orders/${sent.id}`)).body.order.frozen.coffees, coffees);
  // novos pedidos continuam a numeração
  assert.strictEqual((await A.send('POST', '/api/orders', {})).body.num, '2026120004');
  for (let i = 0; i < 8; i++) await A.send('POST', '/api/legacy/2026120003', { pin: '9999' });
  assert.strictEqual((await A.send('POST', '/api/legacy/2026120003', { pin: '1234' })).status, 429);
});

test('serve as páginas em modo servidor e a versão local com o catálogo atual', async (t) => {
  const env = await start();
  t.after(() => env.server.close());
  const ana = await env.signup('ana', 'Ana');
  const { id } = (await env.as(ana).send('POST', '/api/orders', {})).body;
  assert.match(await (await env.call('GET', '/')).text(), /window\.COFFEE_SERVER=\{"page":"home","me":null\}<\/script><script id="main">/);
  const home = await (await env.call('GET', '/', { cookie: ana.cookie })).text();
  assert.match(home, /"me":\{"id":"[^"]+","user":"ana","name":"Ana","pix":""\}/);
  assert.match(await (await env.call('GET', `/order/${id}`)).text(), new RegExp(`window.COFFEE_SERVER=\\{"page":"order","id":"${id}"`));
  assert.strictEqual((await env.call('GET', `/order/${crypto.randomUUID()}`)).status, 404);
  const local = await env.call('GET', '/coffee.html');
  assert.match(local.headers.get('content-disposition'), /attachment/);
  const html = await local.text();
  assert.doesNotMatch(html, /window\.COFFEE_SERVER=/);
  const state = JSON.parse(html.match(/<script type="application\/json" id="state">([\s\S]*?)<\/script>/)[1]);
  assert.strictEqual(state.sample, false);
  assert.deepStrictEqual(state.orders, []);
  assert.ok(state.catalog.coffees.length > 0);
});
