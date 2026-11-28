#!/usr/bin/env node
// 用本机 Chrome 点一遍主流程。没有 Chrome 时直接跳过。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const port = 8099;
const origin = 'http://127.0.0.1:' + port;
const chromeBins = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
const bin = chromeBins.find(name => {
  const paths = (process.env.PATH || '').split(':');
  return paths.some(dir => fs.existsSync(path.join(dir, name)));
});
if (!bin) {
  console.log('skip e2e: no chrome');
  process.exit(0);
}

const dbFile = path.join(os.tmpdir(), 'hfy-e2e-' + process.pid + '.sqlite');
const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.mjs'], {
  env: { ...process.env, PORT: String(port), PILOT_DB: dbFile },
  stdio: ['ignore', 'pipe', 'pipe']
});
await waitFor(origin + '/api/health');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hfy-chrome-'));
const chrome = spawn(bin, [
  '--headless=new',
  '--disable-gpu',
  '--no-sandbox',
  '--remote-debugging-port=9222',
  '--remote-allow-origins=*',
  '--user-data-dir=' + profile,
  'about:blank'
], { stdio: 'ignore' });

let failed = false;
try {
  await waitFor('http://127.0.0.1:9222/json/version');
  const browser = await (await fetch('http://127.0.0.1:9222/json/version')).json();
  const ws = new WebSocket(browser.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    ws.send(JSON.stringify(payload));
  });

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  await send('Runtime.enable', {}, sessionId);

  async function open(url) {
    await send('Page.navigate', { url }, sessionId);
    for (let i = 0; i < 30; i++) {
      const state = await evalJs('document.readyState + " " + location.href');
      if (String(state).startsWith('complete') && String(state).includes(url)) break;
      await sleep(100);
    }
  }
  async function evalJs(expression) {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    }, sessionId);
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception?.description || ''));
    }
    return result.result?.value;
  }

  await open(origin + '/');
  const home = await evalJs('({title:document.title, app:!!document.querySelector("a[href=\\"app.html\\"]"), admin:!!document.querySelector("a[href=\\"admin.html\\"]")})');
  assert(home.app && home.admin, '门户入口缺失 ' + JSON.stringify(home));

  await open(origin + '/app.html');
  const demand = await evalJs(`(async function(){
    await Pilot.probe();
    const user = await Pilot.login('13800001111','Chen-138-hz');
    applySession(toClientUser(user));
    openSub('demand');
    document.getElementById('demandText').value = '想要四房，靠近地铁和学区，预算500万';
    await submitDemand();
    const text = document.getElementById('demandResult').innerText;
    const remote = await Pilot.request('api/demands');
    const reg = await navigator.serviceWorker.getRegistration();
    return { text, hasScore: text.includes('分'), count: remote.demands.length, manifest: !!document.querySelector('link[rel=manifest]'), sw: !!reg };
  })()`);
  assert(demand.hasScore && demand.count === 1 && demand.manifest && demand.sw, '需求或 PWA 失败 ' + JSON.stringify(demand));

  const live = await evalJs(`(function(){
    closeSub('demand');
    openProjectDetail('p1');
    openLive('p1');
    const before = document.getElementById('liveStage').innerText;
    switchCam('地库防水');
    const after = document.getElementById('liveStage').innerText;
    document.getElementById('appSheet').remove();
    return { before: before.includes('1号楼'), after: after.includes('地库防水') };
  })()`);
  assert(live.before && live.after, '直播切换失败 ' + JSON.stringify(live));

  const intent = await evalJs(`(async function(){
    openInvestIntent('p3');
    document.getElementById('intentName').value = '测试客户';
    document.getElementById('intentAmount').value = '30';
    await submitInvestIntent('p3');
    const remote = await Pilot.request('api/intents');
    return remote.intents.length;
  })()`);
  assert(intent === 1, '认购意向未保存');

  const review = await evalJs(`(async function(){
    openStageReview('p1');
    document.getElementById('reviewText').value = '工地直播看得到进度';
    await submitStageReview('p1');
    const remote = await Pilot.request('api/reviews');
    return remote.reviews[0] && remote.reviews[0].score;
  })()`);
  assert(review === 5, '评价未保存');

  const design = await evalJs(`(async function(){
    switchTab('cocreate');
    await saveCurrentDesign();
    const remote = await Pilot.request('api/designs');
    rotatePreview();
    const tr = document.getElementById('previewModel').style.transform;
    voteOption(0, '现代玻璃幕墙');
    return { n: remote.designs.length, tr, voted: selectedVotes[0] };
  })()`);
  assert(design.n === 1 && design.tr.includes('rotate') && design.voted === '现代玻璃幕墙', '共创失败 ' + JSON.stringify(design));

  const settings = await evalJs(`(function(){
    switchTab('me');
    showLoginModal('login');
    document.getElementById('loginPhone').value = '13800001111';
    document.getElementById('loginPassword').value = 'Chen-138-hz';
    doLogin('login');
    openSub('settings');
    const n = document.querySelectorAll('#sub-settings [onclick*="openSetting"]').length;
    openSetting('about');
    const about = document.getElementById('appSheet').innerText;
    return { n, about: about.includes('返回门户'), name: currentUser && currentUser.name };
  })()`);
  assert(settings.n === 7 && settings.about && settings.name === '陈建国', '设置或登录失败 ' + JSON.stringify(settings));

  await open(origin + '/admin.html');
  const admin = await evalJs(`(async function(){
    await Pilot.probe();
    await Pilot.login('13800000000','Zhou-gp-hz');
    goAdminPage('demand');
    await hydrateAdminLive('demand');
    const inbox = document.getElementById('contentArea').innerText;
    goAdminPage('projects');
    const before = projects.find(p => p.id==='p1').stage;
    handleAdminAction('project-next', { dataset: { id: 'p1' } });
    const after = projects.find(p => p.id==='p1').stage;
    goAdminPage('evaluation');
    await hydrateAdminLive('evaluation');
    const csi = document.getElementById('contentArea').innerText;
    goAdminPage('lp');
    await hydrateAdminLive('lp');
    const lp = document.getElementById('contentArea').innerText;
    goAdminPage('field');
    await hydrateAdminLive('field');
    const field = document.getElementById('contentArea').innerText;
    goAdminPage('collab');
    const btn = document.querySelector('[data-action="approve-change"]');
    const id = btn && btn.dataset.id;
    if (btn) handleCollabAction('approve-change', btn);
    const status = drawingChanges.find(x => x.id === id).status;
    return { inbox: inbox.includes('四房'), stage: [before, after], csi: csi.includes('工地直播看得到进度'), lp: lp.includes('测试客户'), field: field.includes('翡翠湾 3 幢 1502'), status };
  })()`);
  assert(admin.inbox && admin.stage[1] === admin.stage[0] + 1 && admin.csi && admin.lp && admin.field && admin.status === '已实施', '后台流程失败 ' + JSON.stringify(admin));

  const modal = await evalJs(`(function(){
    handleAdminAction('project-stage', { dataset: { id: 'p2' } });
    const html = document.getElementById('modalFooter').innerHTML;
    document.getElementById('globalModal').style.display = 'none';
    handleAdminAction('toggle', { dataset: { key: 'qa' }, classList: { toggle(){}, contains(){ return false; } } });
    return { html, qa: adminSettings.qa };
  })()`);
  assert(modal.html.includes('推进到下一阶段') && modal.qa === true, '阶段弹窗或开关失败 ' + JSON.stringify(modal));

  console.log('e2e ok');
  ws.close();
} catch (err) {
  failed = true;
  console.error(err);
} finally {
  chrome.kill('SIGKILL');
  server.kill('SIGKILL');
  fs.rmSync(profile, { recursive: true, force: true });
  fs.rmSync(dbFile, { force: true });
}
process.exit(failed ? 1 : 0);

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function waitFor(url) {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch (e) {}
    await sleep(150);
  }
  throw new Error('timeout ' + url);
}
