#!/usr/bin/env node
// 三轮干净库回归：每轮新的 sqlite，不沿用上一轮登录态。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rounds = 3;
const findings = [];

for (let round = 1; round <= rounds; round++) {
  const notes = [];
  const db = path.join(os.tmpdir(), `hfy-round-${round}-${process.pid}.sqlite`);
  const port = 8700 + round;
  fs.rmSync(db, { force: true });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.mjs'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), PILOT_DB: db },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  try {
    await wait(`http://127.0.0.1:${port}/api/health`);
    await walk(port, notes);
    notes.push('本轮流程通过');
  } catch (err) {
    notes.push('失败: ' + err.message);
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(db, { force: true });
  }
  findings.push({ round, notes });
  console.log('第' + round + '轮');
  for (const line of notes) console.log(' - ' + line);
}

if (findings.some((item) => item.notes.some((line) => line.startsWith('失败')))) process.exit(1);

async function walk(port, notes) {
  const base = `http://127.0.0.1:${port}`;
  const manifest = await (await fetch(base + '/manifest.webmanifest')).json();
  if (manifest.display !== 'standalone' || manifest.start_url !== 'app.html') throw new Error('PWA manifest 不正确');
  const sw = await (await fetch(base + '/sw.js')).text();
  if (!sw.includes('/api/')) throw new Error('Service Worker 没有跳过接口');
  const page = await (await fetch(base + '/app.html')).text();
  if (!page.includes('loginPassword') || !page.includes('manifest.webmanifest')) throw new Error('客户端登录或安装入口缺失');
  notes.push('安装面：manifest、Service Worker、密码登录入口都在');

  const wrong = await api(base, '/api/auth/login', { method: 'POST', body: { phone: '13800001111', password: '123456' } });
  if (wrong.status !== 401) throw new Error('错误密码没有被拒绝');
  const anon = await api(base, '/api/leads');
  if (anon.status !== 401) throw new Error('未登录仍能看线索');
  notes.push('错误密码和未登录被拒绝');

  const chen = await login(base, '13800001111', 'Chen-138-hz');
  const zhang = await login(base, '13900002222', 'Zhang-139-hz');
  const admin = await login(base, '13800000000', 'Zhou-gp-hz');
  const sales = await login(base, '13800000001', 'Sales-hz-01');
  const desk = await login(base, '13800000002', 'Desk-hz-02');
  const nb = await login(base, '13600000000', 'Chen-gp-nb');
  const again = await login(base, '13800001111', 'Chen-138-hz');
  if ((await api(base, '/api/me', { token: chen.token })).status !== 200) throw new Error('并发登录后旧令牌失效');
  if ((await api(base, '/api/me', { token: again.token })).status !== 200) throw new Error('第二个令牌无效');
  notes.push('两个客户、管理员、销售、接待和宁波管理员都能登录，并发令牌有效');

  await api(base, '/api/demands', { method: 'POST', token: chen.token, body: { text: '四房学区预算500万' } });
  const zhangDemands = await api(base, '/api/demands', { token: zhang.token });
  if (zhangDemands.data.demands.length !== 0) throw new Error('另一个客户看到了需求');
  const nbDemands = await api(base, '/api/demands', { token: nb.token });
  if (nbDemands.data.demands.length !== 0) throw new Error('宁波案场看到了杭州需求');
  notes.push('客户之间、案场之间的需求隔离');

  const invite = await api(base, '/api/team/members', {
    method: 'POST',
    token: admin.token,
    body: { phone: '13800000077', name: '回归销售', role: 'sales', password: 'Round-sales-77' }
  });
  if (invite.status !== 201) throw new Error('邀请失败 ' + JSON.stringify(invite.data));
  const invited = await login(base, '13800000077', 'Round-sales-77');
  const lead = await api(base, '/api/leads', {
    method: 'POST',
    token: desk.token,
    body: { name: '周日到访', phone: '13700003333', source: '案场', projectId: 'p1' }
  });
  if (lead.status !== 201 || lead.data.lead.status !== '新线索') throw new Error('接待没能建立新线索');
  const hidden = await api(base, '/api/leads', { token: sales.token });
  if ((hidden.data.leads || []).some((item) => item.id === lead.data.lead.id)) throw new Error('未分配线索对销售可见');
  const assigned = await api(base, '/api/leads/' + lead.data.lead.id, {
    method: 'PATCH',
    token: admin.token,
    body: { assigneeId: sales.user.id, customerId: chen.user.id, status: '跟进中' }
  });
  if (assigned.data.lead.status !== '跟进中') throw new Error('分配后状态不对');
  const seen = await api(base, '/api/leads', { token: sales.token });
  if (seen.data.leads.length !== 1) throw new Error('销售没有只看到分给自己的线索');
  const other = await api(base, '/api/leads', { token: invited.token });
  if (other.data.leads.length !== 0) throw new Error('另一名销售看到了别人的线索');
  const note = await api(base, '/api/notes', {
    method: 'POST',
    token: sales.token,
    body: { targetType: 'lead', targetId: lead.data.lead.id, text: '周末方便看房' }
  });
  if (note.status !== 201) throw new Error('备注失败');
  const emptyNote = await api(base, '/api/notes', { method: 'POST', token: sales.token, body: { targetType: 'lead', targetId: lead.data.lead.id, text: '  ' } });
  if (emptyNote.status !== 400) throw new Error('空备注没有被拒绝');
  const cross = await api(base, '/api/leads/' + lead.data.lead.id, { method: 'PATCH', token: nb.token, body: { status: '已成交' } });
  if (cross.status !== 404) throw new Error('宁波管理员改到了杭州线索');
  const deskPrivate = await api(base, '/api/intents', { token: desk.token });
  if (deskPrivate.status !== 403) throw new Error('接待看到了认购意向');
  const lp = await login(base, '13800000004', 'Lp-hz-04');
  const build = await login(base, '13800000005', 'Build-hz-05');
  const leaked = await api(base, '/api/construction-logs', { token: lp.token });
  if (leaked.status !== 403) throw new Error('LP 看到了施工记录');
  const prices = await api(base, '/api/material-orders', { token: build.token });
  if (prices.data.orders.some((item) => item.amountWan !== undefined)) throw new Error('施工人员看到了材料金额');
  const report = await api(base, '/api/analytics', { token: admin.token });
  if (!(report.data.report.constructionLogs >= 1)) throw new Error('经营分析没有读到数据库');
  notes.push('邀请、分配、状态、备注、角色范围和内部资料隔离都符合预期');
}

async function login(base, phone, password) {
  const res = await api(base, '/api/auth/login', { method: 'POST', body: { phone, password } });
  if (res.status !== 200) throw new Error('登录失败 ' + phone + ' ' + JSON.stringify(res.data));
  return res.data;
}

async function api(base, pathname, options = {}) {
  const res = await fetch(base + pathname, {
    method: options.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(options.token ? { Authorization: 'Bearer ' + options.token } : {})
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function wait(url) {
  for (let i = 0; i < 40; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch (err) {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('服务没有起来');
}
