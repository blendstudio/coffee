'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createServer } = require('../server');

async function start({ date = '2026-12-07T15:00:00Z', adminPin = '9876', dataDir } = {}) {
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'coffee-'));
  const clock = { now: new Date(date) };
  const server = createServer({ dataDir: dir, now: () => clock.now, adminPin });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, p, { body, pin, admin } = {}) => fetch(base + p, {
    method,
    headers: {
      'content-type': 'application/json', ...(pin ? { 'x-pin': pin } : {}), ...(admin ? { 'x-admin-pin': admin } : {}),
    },
    body: body && JSON.stringify(body),
  });
  return { server, call, clock, dir };
}

const create = async (call, pin = '1234', title = 'Teste') => (await call('POST', '/api/orders', { body: { pin, title } })).json();
const getOrder = async (call, num, pin = '1234') => (await call('GET', `/api/orders/${num}`, { pin })).json();

test('numera pedidos como ANOMESSEQ e reinicia a cada mês', async (t) => {
  const { server, call, clock } = await start();
  t.after(() => server.close());
  assert.strictEqual((await create(call)).num, '2026120001');
  assert.strictEqual((await create(call)).num, '2026120002');
  clock.now = new Date('2027-01-01T12:00:00Z');
  assert.strictEqual((await create(call)).num, '2027010001');
});

test('usa o mês de Brasília, não o de UTC', async (t) => {
  const { server, call } = await start({ date: '2027-01-01T01:00:00Z' });
  t.after(() => server.close());
  assert.strictEqual((await create(call)).num, '2026120001');
});

test('exige PIN de 4 dígitos para criar', async (t) => {
  const { server, call } = await start();
  t.after(() => server.close());
  assert.strictEqual((await call('POST', '/api/orders', { body: { pin: '12a4' } })).status, 400);
});

test('pedido novo vem com o frete padrão do catálogo e sem pessoas', async (t) => {
  const { server, call } = await start();
  t.after(() => server.close());
  const { num } = await create(call, '4321', 'Dezembro');
  const { order } = await getOrder(call, num, '4321');
  assert.strictEqual(order.id, num);
  assert.strictEqual(order.title, 'Dezembro');
  assert.strictEqual(order.status, 'open');
  assert.strictEqual(order.delivery, 8);
  assert.deepStrictEqual(order.people, []);
  assert.ok(!('coffees' in order) && !('prices' in order));
});

test('só abre e salva o pedido com o PIN certo', async (t) => {
  const { server, call } = await start();
  t.after(() => server.close());
  const { num } = await create(call, '4321');
  assert.strictEqual((await call('GET', `/api/orders/${num}`, { pin: '0000' })).status, 401);
  const { rev, order } = await getOrder(call, num, '4321');
  order.status = 'sent';
  order.people.push({ id: 'p1', name: 'Ana', paid: false, delivered: true, items: [], members: [] });
  assert.strictEqual((await call('PUT', `/api/orders/${num}`, { pin: '0000', body: { rev, order } })).status, 401);
  assert.strictEqual((await call('PUT', `/api/orders/${num}`, { pin: '4321', body: { rev, order } })).status, 200);
  const list = await (await call('GET', '/api/orders')).json();
  assert.deepStrictEqual(list.map((o) => [o.num, o.status, o.people]), [[num, 'sent', 1]]);
  assert.ok(!('order' in list[0]));
});

test('recusa salvar o pedido sobre uma versão mais nova', async (t) => {
  const { server, call } = await start();
  t.after(() => server.close());
  const { num } = await create(call);
  const { rev, order } = await getOrder(call, num);
  order.title = 'Primeiro';
  assert.strictEqual((await call('PUT', `/api/orders/${num}`, { pin: '1234', body: { rev, order } })).status, 200);
  order.title = 'Segundo';
  const conflict = await call('PUT', `/api/orders/${num}`, { pin: '1234', body: { rev, order } });
  assert.strictEqual(conflict.status, 409);
  assert.strictEqual((await conflict.json()).order.title, 'Primeiro');
});

test('bloqueia o pedido depois de muitas tentativas erradas', async (t) => {
  const { server, call } = await start();
  t.after(() => server.close());
  const { num } = await create(call);
  for (let i = 0; i < 8; i += 1) await call('GET', `/api/orders/${num}`, { pin: '0000' });
  assert.strictEqual((await call('GET', `/api/orders/${num}`, { pin: '1234' })).status, 429);
});

test('catálogo é público para ler e só o admin edita', async (t) => {
  const { server, call } = await start();
  t.after(() => server.close());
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
  const after = (await (await call('GET', '/api/catalog')).json()).catalog;
  assert.strictEqual(after.coffees.length, 2);
  const { num } = await create(call);
  assert.strictEqual((await getOrder(call, num)).order.delivery, 12);
});

test('sem ADMIN_PIN configurado, ninguém edita o catálogo', async (t) => {
  const { server, call } = await start({ adminPin: '' });
  t.after(() => server.close());
  const { rev, catalog } = await (await call('GET', '/api/catalog')).json();
  assert.strictEqual((await call('PUT', '/api/catalog', { admin: '', body: { rev, catalog } })).status, 403);
  assert.strictEqual((await call('GET', '/api/admin', { admin: 'x' })).status, 403);
});

test('converte pedidos do formato antigo e monta o catálogo a partir deles', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coffee-'));
  fs.mkdirSync(path.join(dataDir, 'orders'));
  const coffees = [{ id: 'arara', name: 'Arara', available: true }];
  const prices = {
    p250: [35.99, 59.89, 85.99, 99.99], t250: [{ min: 5, kg: 96 }], p500: 50.99, p1k: 95.99, p2k: 189,
    bulkKg: 92.5, bulkMin: 5, delivery: 10, deliveryMode: 'each', split: 'all', pix: 'Pix: abc',
  };
  const legacy = (num, status, updatedAt) => ({
    num, salt: 'aa', pinHash: require('crypto').scryptSync('1234', 'aa', 32).toString('hex'), rev: 3,
    createdAt: updatedAt, updatedAt,
    state: { coffees, prices, orders: [{ id: num, status, title: 'Texanos', people: [{ id: 'p1', name: 'Ana', items: [], members: [] }] }] },
  });
  fs.writeFileSync(path.join(dataDir, 'orders', '2026120001.json'), JSON.stringify(legacy('2026120001', 'open', '2026-12-07T20:43:48.885Z')));
  fs.writeFileSync(path.join(dataDir, 'orders', '2026120002.json'), JSON.stringify(legacy('2026120002', 'sent', '2026-12-07T10:00:00.000Z')));
  const { server, call } = await start({ dataDir });
  t.after(() => server.close());

  const { catalog } = await (await call('GET', '/api/catalog')).json();
  assert.deepStrictEqual(catalog.coffees, coffees);
  assert.strictEqual(catalog.prices.delivery, 10);
  assert.ok(!('pix' in catalog.prices));

  const open = await getOrder(call, '2026120001');
  assert.strictEqual(open.rev, 3);
  assert.strictEqual(open.order.title, 'Texanos');
  assert.strictEqual(open.order.people[0].name, 'Ana');
  assert.deepStrictEqual([open.order.delivery, open.order.deliveryMode, open.order.share, open.order.pix], [10, 'each', 'all', 'Pix: abc']);
  assert.ok(!open.order.frozen);
  const sent = await getOrder(call, '2026120002');
  assert.deepStrictEqual(sent.order.frozen.coffees, coffees);
  assert.ok(!('pix' in sent.order.frozen.prices));

  assert.strictEqual((await call('PUT', '/api/orders/2026120001', { pin: '1234', body: { rev: 3, order: open.order } })).status, 200);
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'orders', '2026120001.json'), 'utf8'));
  assert.ok(stored.order && !stored.state);
});

test('serve a página inicial e a do pedido em modo servidor, e a versão local com o catálogo atual', async (t) => {
  const { server, call } = await start();
  t.after(() => server.close());
  const { num } = await create(call);
  assert.match(await (await call('GET', '/')).text(), /window\.COFFEE_SERVER=\{"page":"home"\}<\/script><script id="main">/);
  assert.match(await (await call('GET', `/p/${num}`)).text(), new RegExp(`window.COFFEE_SERVER=\\{"page":"order","num":"${num}"\\}`));
  assert.strictEqual((await call('GET', '/p/2026129999')).status, 404);
  const local = await call('GET', '/coffee.html');
  assert.match(local.headers.get('content-disposition'), /attachment/);
  const html = await local.text();
  assert.doesNotMatch(html, /window\.COFFEE_SERVER=/);
  const state = JSON.parse(html.match(/<script type="application\/json" id="state">([\s\S]*?)<\/script>/)[1]);
  assert.strictEqual(state.sample, false);
  assert.deepStrictEqual(state.orders, []);
  assert.ok(state.catalog.coffees.length > 0);
});
