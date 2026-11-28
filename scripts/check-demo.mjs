#!/usr/bin/env node
// 静态检查：关键流程函数还在，占位文案没有回来。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const app = read('app.html');
const admin = read('admin.html');
const pkg = JSON.parse(read('package.json'));
const errors = [];

function need(text, needle, label) {
  if (!text.includes(needle)) errors.push(label + ' 缺少 ' + needle);
}

need(app, 'function submitDemand', '客户端');
need(app, 'function openInvestIntent', '客户端');
need(app, 'function openStageReview', '客户端');
need(app, 'function saveCurrentDesign', '客户端');
need(app, 'function openSetting', '客户端');
need(app, 'function copyInviteLink', '客户端');
need(app, 'onclick="openSetting(', '客户端设置');
need(admin, 'function handleAdminAction', '后台');
need(admin, 'data-admin="project-detail"', '后台项目');
need(admin, 'data-admin="lp-detail"', '后台 LP');
need(admin, 'function clientInboxCard', '后台需求收件箱');
need(admin, 'hf_client_demands', '后台');
need(admin, 'hf_client_reviews', '后台');
need(admin, 'hf_invest_intents', '后台');
need(admin, '案场作业', '后台');
need(app, 'manifest.webmanifest', '客户端');
need(app, "serviceWorker.register('sw.js')", '客户端');
need(app, 'id="loginPassword"', '客户端密码');
need(admin, '团队协作', '后台协作');
need(read('server/index.mjs'), 'verifyPassword', '登录');
if (!fs.existsSync(path.join(root, 'server/SALES_SYNC.md'))) errors.push('缺少销售系统对接说明');
need(read('sw.js'), "url.pathname.includes('/api/')", 'Service Worker');
need(read('shared/pilot.js'), 'api/health', '试点客户端');
for (const file of ['manifest.webmanifest', 'sw.js', 'server/index.mjs', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png']) {
  if (!fs.existsSync(path.join(root, file))) errors.push('缺少 ' + file);
}

for (const [name, text] of [['app.html', app], ['admin.html', admin], ['index.html', read('index.html')]]) {
  if (text.includes('功能开发中') || text.includes('敬请期待')) errors.push(name + ' 仍有占位文案');
}

if (!pkg.scripts || !pkg.scripts.dev) errors.push('package.json 缺少 dev 脚本');
if (pkg.dependencies && Object.keys(pkg.dependencies).length) errors.push('演示不需要运行时依赖');
if (fs.existsSync(path.join(root, 'vite.config.js'))) errors.push('vite.config.js 会让 npm run dev 指向不存在的 React 入口');

if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log('demo check ok');
