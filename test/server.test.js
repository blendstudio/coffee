'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createServer } = require('../server');

async function start(date = '2026-12-07T15:00:00Z') {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coffee-'));
  const clock = { now: new Date(date) };
  const server = createServer({ dataDir, now: () => clock.now });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, p, { body, pin } = {}) => fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', ...(pin ? { 'x-pin': pin } : {}) },
    body: body && JSON.stringify(body),
  });
  return { server, call, clock };
}

const create = async (call, pin = '1234', title = 'Teste') => (await call('POST', '/api/orders', { body: { pin, title } })).json();

test('numera pedidos como ANOMESSEQ e reinicia a cada mês', async (t) => {
  const { server, call, clock } = await start();
  t.after(() => server.close());
  assert.strictEqual((await create(call)).num, '2026120001');
  assert.strictEqual((await create(call)).num, '2026120002');
  clock.now = new Date('2027-01-01T12:00:00Z');
  assert.strictEqual((await create(call)).num, '2027010001');
});

test('usa o mês de Brasília, não o de UTC', async (t) => {
  const { server, call } = await start('2027-01-01T01:00:00Z');
  t.after(() => server.close());
  assert.strictEqual((await create(call)).num, '2026120001');
});

test('exige PIN de 4 dígitos para criar', async (t) => {
  const { server, call } = await start();
  t.after(() => server.close());
  assert.strictEqual((await call('POST', '/api/orders', { body: { pin: '12a4' } })).status, 400);
});

test('só abre e salva com o PIN certo', async (t) => {
  const { server, call } = await start();
  t.after(() => server.close());
  const { num } = await create(call, '4321', 'Dezembro');
  assert.strictEqual((await call('GET', `/api/orders/${num}`, { pin: '0000' })).status, 401);
  const r = await call('GET', `/api/orders/${num}`, { pin: '4321' });
  assert.strictEqual(r.status, 200);
  const { rev, state } = await r.json();
  assert.strictEqual(state.orders[0].id, num);
  assert.strictEqual(state.orders[0].title, 'Dezembro');
  assert.strictEqual(state.orders[0].status, 'open');
  assert.strictEqual(state.prices.pix, '');

  state.orders[0].status = 'sent';
  state.orders[0].people.push({ id: 'p1', name: 'Ana', paid: false, delivered: true, items: [], members: [] });
  assert.strictEqual((await call('PUT', `/api/orders/${num}`, { pin: '0000', body: { rev, state } })).status, 401);
  const saved = await call('PUT', `/api/orders/${num}`, { pin: '4321', body: { rev, state } });
  assert.strictEqual(saved.status, 200);

  const list = await (await call('GET', '/api/orders')).json();
  assert.deepStrictEqual(list.map((o) => [o.num, o.status, o.people]), [[num, 'sent', 1]]);
  assert.ok(!('state' in list[0]));
});

test('recusa salvar sobre uma versão mais nova', async (t) => {
  const { server, call } = await start();
  t.after(() => server.close());
  const { num } = await create(call);
  const { rev, state } = await (await call('GET', `/api/orders/${num}`, { pin: '1234' })).json();
  state.orders[0].title = 'Primeiro';
  assert.strictEqual((await call('PUT', `/api/orders/${num}`, { pin: '1234', body: { rev, state } })).status, 200);
  state.orders[0].title = 'Segundo';
  const conflict = await call('PUT', `/api/orders/${num}`, { pin: '1234', body: { rev, state } });
  assert.strictEqual(conflict.status, 409);
  assert.strictEqual((await conflict.json()).state.orders[0].title, 'Primeiro');
});

test('bloqueia depois de muitas tentativas erradas', async (t) => {
  const { server, call } = await start();
  t.after(() => server.close());
  const { num } = await create(call);
  for (let i = 0; i < 8; i += 1) await call('GET', `/api/orders/${num}`, { pin: '0000' });
  assert.strictEqual((await call('GET', `/api/orders/${num}`, { pin: '1234' })).status, 429);
});

test('novo pedido herda cardápio e preços do último salvo, sem o Pix', async (t) => {
  const { server, call } = await start();
  t.after(() => server.close());
  const first = await create(call);
  const { rev, state } = await (await call('GET', `/api/orders/${first.num}`, { pin: '1234' })).json();
  state.prices.delivery = 12;
  state.prices.pix = 'Pix: 123';
  state.coffees = state.coffees.slice(0, 2);
  await call('PUT', `/api/orders/${first.num}`, { pin: '1234', body: { rev, state } });
  const second = await create(call);
  const s2 = (await (await call('GET', `/api/orders/${second.num}`, { pin: '1234' })).json()).state;
  assert.strictEqual(s2.prices.delivery, 12);
  assert.strictEqual(s2.prices.pix, '');
  assert.strictEqual(s2.coffees.length, 2);
  assert.deepStrictEqual(s2.orders[0].people, []);
});

test('serve a página do pedido em modo servidor e a versão local sem ele', async (t) => {
  const { server, call } = await start();
  t.after(() => server.close());
  const { num } = await create(call);
  const page = await (await call('GET', `/p/${num}`)).text();
  assert.match(page, new RegExp(`window.COFFEE_SERVER=\\{"num":"${num}"\\}</script><script id="main">`));
  assert.strictEqual((await call('GET', '/p/2026129999')).status, 404);
  const local = await call('GET', '/coffee.html');
  assert.match(local.headers.get('content-disposition'), /attachment/);
  assert.doesNotMatch(await local.text(), /window\.COFFEE_SERVER=/);
});
