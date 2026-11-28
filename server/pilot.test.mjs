import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './db.mjs';
import { createServer } from './index.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function boot() {
  const file = path.join(os.tmpdir(), 'hfy-' + process.pid + '-' + Math.random().toString(16).slice(2) + '.sqlite');
  const db = openDatabase(file);
  const server = createServer(db);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  return {
    port,
    file,
    close: () => new Promise((resolve) => server.close(() => {
      fs.rmSync(file, { force: true });
      resolve();
    }))
  };
}

async function call(port, pathname, options = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (options.token) headers.Authorization = 'Bearer ' + options.token;
  const res = await fetch('http://127.0.0.1:' + port + pathname, {
    method: options.method || 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function login(port, phone) {
  const res = await call(port, '/api/auth/login', { method: 'POST', body: { phone, code: '123456' } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return res.data;
}

test('health, manifest and service worker are served', async () => {
  const app = await boot();
  try {
    const health = await call(app.port, '/api/health');
    assert.equal(health.data.ok, true);
    const manifest = await fetch('http://127.0.0.1:' + app.port + '/manifest.webmanifest');
    assert.equal(manifest.status, 200);
    const sw = await (await fetch('http://127.0.0.1:' + app.port + '/sw.js')).text();
    assert.match(sw, /\/api\//);
    assert.match(sw, /networkFirst/);
    const icon = Buffer.from(await (await fetch('http://127.0.0.1:' + app.port + '/icons/icon-192.png')).arrayBuffer());
    assert.equal(icon.readUInt32BE(16), 192);
    assert.equal(fs.readFileSync(path.join(root, 'icons', 'icon-512.png')).readUInt32BE(16), 512);
  } finally {
    await app.close();
  }
});

test('customers and projects stay isolated', async () => {
  const app = await boot();
  try {
    const bad = await call(app.port, '/api/auth/login', { method: 'POST', body: { phone: '13800001111', code: '12' } });
    assert.equal(bad.status, 400);

    const chen = await login(app.port, '13800001111');
    const zhang = await login(app.port, '13900002222');
    const lin = await login(app.port, '13600006666');
    const gp = await login(app.port, '13800000000');
    assert.equal(chen.user.role, 'client');
    assert.equal(gp.user.role, 'gp');
    assert.equal(chen.user.orgId, 'hz');
    assert.equal(lin.user.orgId, 'nb');

    const created = await call(app.port, '/api/demands', {
      method: 'POST',
      token: chen.token,
      body: { text: '想要四房，靠近地铁和学区，预算500万' }
    });
    assert.equal(created.status, 201);
    assert.ok(created.data.demand.matches.some((item) => item.id === 'p1'));

    const zhangDemands = await call(app.port, '/api/demands', { token: zhang.token });
    assert.deepEqual(zhangDemands.data.demands, []);
    const chenDemands = await call(app.port, '/api/demands', { token: chen.token });
    assert.equal(chenDemands.data.demands.length, 1);
    const gpDemands = await call(app.port, '/api/demands', { token: gp.token });
    assert.equal(gpDemands.data.demands.length, 1);
    const linDemands = await call(app.port, '/api/demands', { token: lin.token });
    assert.deepEqual(linDemands.data.demands, []);

    const linProjects = await call(app.port, '/api/projects', { token: lin.token });
    assert.deepEqual(linProjects.data.projects.map((item) => item.id), ['n1']);
    const foreign = await call(app.port, '/api/listings?projectId=p1', { token: lin.token });
    assert.equal(foreign.status, 404);

    const listingDenied = await call(app.port, '/api/listings', {
      method: 'POST',
      token: chen.token,
      body: { projectId: 'p1', title: '客户不能建房源' }
    });
    assert.equal(listingDenied.status, 403);

    const added = await call(app.port, '/api/listings', {
      method: 'POST',
      token: gp.token,
      body: { projectId: 'p1', title: '翡翠湾 7 幢 901', building: '7幢', layout: '四房', area: 140, priceWan: 460 }
    });
    assert.equal(added.status, 201);
    const chenListings = await call(app.port, '/api/listings?projectId=p1', { token: chen.token });
    assert.ok(chenListings.data.listings.some((item) => item.title === '翡翠湾 7 幢 901'));

    const booked = await call(app.port, '/api/viewings', {
      method: 'POST',
      token: zhang.token,
      body: { projectId: 'p1', listingId: added.data.listing.id, slot: '2026-08-02 14:00', note: '周末看房' }
    });
    assert.equal(booked.status, 201);
    const chenViewings = await call(app.port, '/api/viewings', { token: chen.token });
    assert.deepEqual(chenViewings.data.viewings, []);
    const gpViewings = await call(app.port, '/api/viewings', { token: gp.token });
    assert.equal(gpViewings.data.viewings.length, 1);
    const confirmed = await call(app.port, '/api/viewings/' + booked.data.viewing.id, {
      method: 'PATCH',
      token: gp.token,
      body: { status: '已确认' }
    });
    assert.equal(confirmed.data.viewing.status, '已确认');

    const followDenied = await call(app.port, '/api/followups', {
      method: 'POST',
      token: chen.token,
      body: { userId: zhang.user.id, text: '客户不能写别人的跟进' }
    });
    assert.equal(followDenied.status, 403);
    const follow = await call(app.port, '/api/followups', {
      method: 'POST',
      token: gp.token,
      body: { userId: zhang.user.id, projectId: 'p1', kind: '电话', text: '已约周六带看 7 幢' }
    });
    assert.equal(follow.status, 201);
    const zhangFollows = await call(app.port, '/api/followups', { token: zhang.token });
    assert.equal(zhangFollows.data.followups.length, 1);
    const chenFollows = await call(app.port, '/api/followups', { token: chen.token });
    assert.deepEqual(chenFollows.data.followups, []);
    const nbGp = await login(app.port, '13600000000');
    const nbFollows = await call(app.port, '/api/followups', { token: nbGp.token });
    assert.deepEqual(nbFollows.data.followups, []);

    const review = await call(app.port, '/api/reviews', {
      method: 'POST',
      token: chen.token,
      body: { projectId: 'p1', score: 5, text: '工地直播看得到进度', stage: '透明建造' }
    });
    assert.equal(review.status, 201);
    const intent = await call(app.port, '/api/intents', {
      method: 'POST',
      token: chen.token,
      body: { projectId: 'p3', amount: 30, name: '陈建国' }
    });
    assert.equal(intent.status, 201);
    const design = await call(app.port, '/api/designs', {
      method: 'POST',
      token: chen.token,
      body: { projectId: 'p1', modules: { 户型结构: '四房两厅两卫' } }
    });
    assert.equal(design.status, 201);
    const zhangDesigns = await call(app.port, '/api/designs', { token: zhang.token });
    assert.deepEqual(zhangDesigns.data.designs, []);

    await call(app.port, '/api/auth/logout', { method: 'POST', token: chen.token });
    const me = await call(app.port, '/api/me', { token: chen.token });
    assert.equal(me.status, 401);
  } finally {
    await app.close();
  }
});
