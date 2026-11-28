import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './db.mjs';
import { createServer } from './index.mjs';
import { DEMO_PASSWORDS } from './passwords.mjs';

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
  const res = await call(port, '/api/auth/login', { method: 'POST', body: { phone, password: DEMO_PASSWORDS[phone] } });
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
    const bad = await call(app.port, '/api/auth/login', { method: 'POST', body: { phone: '13800001111', password: '123456' } });
    assert.equal(bad.status, 401);
    const legacy = await call(app.port, '/api/auth/login', { method: 'POST', body: { phone: '13800001111', code: '123456' } });
    assert.equal(legacy.status, 401);
    const unknown = await call(app.port, '/api/auth/login', { method: 'POST', body: { phone: '13100000000', password: 'NoSuch-01' } });
    assert.equal(unknown.status, 401);
    const ghost = await call(app.port, '/api/demands', { token: 'not-a-token' });
    assert.equal(ghost.status, 401);

    const chen = await login(app.port, '13800001111');
    const zhang = await login(app.port, '13900002222');
    const lin = await login(app.port, '13600006666');
    const gp = await login(app.port, '13800000000');
    assert.equal(chen.user.role, 'client');
    assert.equal(gp.user.role, 'admin');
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

    const again = await login(app.port, '13800001111');
    const meStill = await call(app.port, '/api/me', { token: chen.token });
    assert.equal(meStill.status, 200);
    await call(app.port, '/api/auth/logout', { method: 'POST', token: chen.token });
    const me = await call(app.port, '/api/me', { token: chen.token });
    assert.equal(me.status, 401);
    const otherSession = await call(app.port, '/api/me', { token: again.token });
    assert.equal(otherSession.status, 200);
  } finally {
    await app.close();
  }
});

test('team roles stay inside their site and assignment', async () => {
  const app = await boot();
  try {
    const admin = await login(app.port, '13800000000');
    const sales = await login(app.port, '13800000001');
    const desk = await login(app.port, '13800000002');
    const chen = await login(app.port, '13800001111');
    const nb = await login(app.port, '13600000000');

    const invite = await call(app.port, '/api/team/members', {
      method: 'POST',
      token: admin.token,
      body: { phone: '13800000009', name: '赵销售', role: 'sales', password: 'Zhao-sales-09' }
    });
    assert.equal(invite.status, 201);
    const invited = await call(app.port, '/api/auth/login', { method: 'POST', body: { phone: '13800000009', password: 'Zhao-sales-09' } });
    assert.equal(invited.status, 200);
    assert.equal(invited.data.user.role, 'sales');
    const clientInvite = await call(app.port, '/api/team/members', {
      method: 'POST',
      token: chen.token,
      body: { phone: '13800000008', name: '不该成功', role: 'sales', password: 'Nope-0008' }
    });
    assert.equal(clientInvite.status, 403);

    const lead = await call(app.port, '/api/leads', {
      method: 'POST',
      token: desk.token,
      body: { name: '到访客户', phone: '13700003333', source: '案场', projectId: 'p1' }
    });
    assert.equal(lead.status, 201);
    assert.equal(lead.data.lead.status, '新线索');
    const salesBefore = await call(app.port, '/api/leads', { token: sales.token });
    assert.equal(salesBefore.data.leads.find((item) => item.id === lead.data.lead.id), undefined);

    const assigned = await call(app.port, '/api/leads/' + lead.data.lead.id, {
      method: 'PATCH',
      token: admin.token,
      body: { assigneeId: sales.user.id, customerId: chen.user.id, status: '跟进中' }
    });
    assert.equal(assigned.status, 200);
    assert.equal(assigned.data.lead.status, '跟进中');
    const salesAfter = await call(app.port, '/api/leads', { token: sales.token });
    assert.equal(salesAfter.data.leads.length, 1);

    await call(app.port, '/api/demands', { method: 'POST', token: chen.token, body: { text: '四房学区预算500万' } });
    const salesDemands = await call(app.port, '/api/demands', { token: sales.token });
    assert.equal(salesDemands.data.demands.length, 1);
    const deskDemands = await call(app.port, '/api/demands', { token: desk.token });
    assert.equal(deskDemands.status, 403);
    const otherSales = await call(app.port, '/api/demands', { token: invited.data.token });
    assert.deepEqual(otherSales.data.demands, []);

    const closed = await call(app.port, '/api/leads/' + lead.data.lead.id, {
      method: 'PATCH',
      token: sales.token,
      body: { status: '已成交' }
    });
    assert.equal(closed.data.lead.status, '已成交');
    const deskStill = await call(app.port, '/api/leads', { token: desk.token });
    assert.equal(deskStill.data.leads.find((item) => item.id === lead.data.lead.id), undefined);
    const deskPatch = await call(app.port, '/api/leads/' + lead.data.lead.id, {
      method: 'PATCH',
      token: desk.token,
      body: { status: '新线索' }
    });
    assert.equal(deskPatch.status, 404);

    const note = await call(app.port, '/api/notes', {
      method: 'POST',
      token: sales.token,
      body: { targetType: 'lead', targetId: lead.data.lead.id, text: '客户在意学区' }
    });
    assert.equal(note.status, 201);
    const listingNote = await call(app.port, '/api/notes', {
      method: 'POST',
      token: desk.token,
      body: { targetType: 'listing', targetId: 'l1', text: '样板间钥匙在前台' }
    });
    assert.equal(listingNote.status, 201);
    const cross = await call(app.port, '/api/notes', {
      method: 'POST',
      token: nb.token,
      body: { targetType: 'listing', targetId: 'l1', text: '不该写到杭州房源' }
    });
    assert.equal(cross.status, 404);
    const nbLead = await call(app.port, '/api/leads', {
      method: 'POST',
      token: nb.token,
      body: { name: '宁波客户', phone: '13600006666', projectId: 'p1' }
    });
    assert.equal(nbLead.status, 404);
    const repeat = await call(app.port, '/api/leads', {
      method: 'POST',
      token: admin.token,
      body: { name: '重复', phone: '13700003333', externalRef: 'crm-100', projectId: 'p1' }
    });
    const repeatAgain = await call(app.port, '/api/leads', {
      method: 'POST',
      token: admin.token,
      body: { name: '重复', phone: '13700003333', externalRef: 'crm-100', projectId: 'p1' }
    });
    assert.equal(repeatAgain.data.idempotent, true);
    assert.equal(repeatAgain.data.lead.id, repeat.data.lead.id);

    const empty = await call(app.port, '/api/leads', { token: invited.data.token });
    assert.deepEqual(empty.data.leads, []);
    const badStatus = await call(app.port, '/api/leads/' + lead.data.lead.id, {
      method: 'PATCH',
      token: admin.token,
      body: { status: '随便写' }
    });
    assert.equal(badStatus.status, 400);
  } finally {
    await app.close();
  }
});

test('internal materials stay inside the role and the site', async () => {
  const app = await boot();
  try {
    const client = await login(app.port, '13800001111');
    const lp = await login(app.port, '13800000004');
    const build = await login(app.port, '13800000005');
    const supply = await login(app.port, '13800000006');
    const admin = await login(app.port, '13800000000');
    const nbBuild = await login(app.port, '13600000005');
    const sales = await login(app.port, '13800000001');

    for (const token of [client.token, lp.token, supply.token, sales.token]) {
      const logs = await call(app.port, '/api/construction-logs', { token });
      assert.equal(logs.status, 403);
    }
    for (const token of [client.token, lp.token, sales.token, build.token]) {
      const docs = await call(app.port, '/api/supplier-documents', { token });
      assert.equal(docs.status, 403);
    }
    const clientOrders = await call(app.port, '/api/material-orders', { token: client.token });
    assert.equal(clientOrders.status, 403);
    const lpOrders = await call(app.port, '/api/material-orders', { token: lp.token });
    assert.equal(lpOrders.status, 403);
    const lpNotes = await call(app.port, '/api/notes?targetType=listing&targetId=l1', { token: lp.token });
    assert.equal(lpNotes.status, 404);

    const ownLogs = await call(app.port, '/api/construction-logs', { token: build.token });
    assert.equal(ownLogs.status, 200);
    assert.equal(ownLogs.data.logs.length, 1);
    assert.match(ownLogs.data.logs[0].body, /未对客户公开/);
    const deliveries = await call(app.port, '/api/material-orders', { token: build.token });
    assert.equal(deliveries.status, 200);
    assert.equal(deliveries.data.orders[0].amountWan, undefined);
    const buildDocs = await call(app.port, '/api/supplier-documents', { token: build.token });
    assert.equal(buildDocs.status, 403);
    const buildPositions = await call(app.port, '/api/lp/positions', { token: build.token });
    assert.equal(buildPositions.status, 403);

    const supplyLogs = await call(app.port, '/api/construction-logs', { token: supply.token });
    assert.equal(supplyLogs.status, 403);
    const supplyOrders = await call(app.port, '/api/material-orders', { token: supply.token });
    assert.equal(supplyOrders.data.orders.length, 1);
    assert.equal(supplyOrders.data.orders[0].amountWan, 48);
    const nbOrders = await call(app.port, '/api/material-orders', { token: nbBuild.token });
    assert.ok(!nbOrders.data.orders.some((item) => item.title.includes('螺纹钢')));
    const nbLogs = await call(app.port, '/api/construction-logs', { token: nbBuild.token });
    assert.ok(!nbLogs.data.logs.some((item) => item.title.includes('15F')));

    const positions = await call(app.port, '/api/lp/positions', { token: lp.token });
    assert.equal(positions.status, 200);
    assert.equal(positions.data.positions[0].project, '翡翠湾花园');
    const clientPositions = await call(app.port, '/api/lp/positions', { token: client.token });
    assert.equal(clientPositions.status, 403);

    const adminReport = await call(app.port, '/api/analytics', { token: admin.token });
    assert.equal(adminReport.data.report.scope, 'org');
    assert.ok(adminReport.data.report.constructionLogs >= 1);
    const clientReport = await call(app.port, '/api/analytics', { token: client.token });
    assert.equal(clientReport.data.report.constructionLogs, undefined);
    assert.equal(clientReport.data.report.openMaterialOrders, undefined);
    const lpReport = await call(app.port, '/api/analytics', { token: lp.token });
    assert.equal(lpReport.data.report.role, 'lp');
    assert.equal(lpReport.data.report.constructionLogs, undefined);
    const buildReport = await call(app.port, '/api/analytics', { token: build.token });
    assert.equal(JSON.stringify(buildReport.data.report).includes('amountWan'), false);
  } finally {
    await app.close();
  }
});
