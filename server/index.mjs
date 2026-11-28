import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDatabase, publicUser, writeAudit } from './db.mjs';
import { hashPassword, passwordError, verifyPassword } from './passwords.mjs';
import { assignedCustomerIds, canSeeCustomer, canSeeLead, isAdmin, isTeam } from './access.mjs';
import { buildAnalytics } from './analytics.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
};

const STAGES = ['需求发现', '精准获地', '共创设计', '透明建造', '个性化交付', '评价验收', '持续运营'];

export function createServer(db) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        await handleApi(db, req, res, url);
        return;
      }
      serveStatic(req, res, url);
    } catch (err) {
      send(res, err.status || 500, { error: err.publicMessage || '服务异常' });
    }
  });
}

function send(res, status, body) {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(raw);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 100000) {
        const error = new Error('payload');
        error.status = 413;
        error.publicMessage = '内容过大';
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const error = new Error('json');
        error.status = 400;
        error.publicMessage = '请求不是合法的 JSON';
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function userFromRequest(db, req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return null;
  return db.prepare(`SELECT users.* FROM sessions
    JOIN users ON users.id = sessions.user_id
    WHERE sessions.token = ?`).get(token) || null;
}

function requireUser(db, req) {
  const user = userFromRequest(db, req);
  if (!user) {
    const error = new Error('auth');
    error.status = 401;
    error.publicMessage = '请先登录';
    throw error;
  }
  return user;
}

function requireAdmin(db, req) {
  const user = requireUser(db, req);
  if (!isAdmin(user)) {
    const error = new Error('admin');
    error.status = 403;
    error.publicMessage = '只有案场管理员可以做这件事';
    throw error;
  }
  return user;
}

function projectInOrg(db, orgId, projectId) {
  if (!projectId) return null;
  return db.prepare('SELECT * FROM projects WHERE id = ? AND org_id = ?').get(projectId, orgId) || null;
}

function requireProject(db, orgId, projectId) {
  const project = projectInOrg(db, orgId, projectId);
  if (!project) {
    const error = new Error('project');
    error.status = 404;
    error.publicMessage = '项目不在本案场';
    throw error;
  }
  return project;
}

function nid(prefix) {
  return prefix + crypto.randomBytes(6).toString('hex');
}

function analyzeDemand(db, orgId, text) {
  const tags = [];
  if (/四房|4房|四居/.test(text)) tags.push('四房以上');
  if (/三房|3房|三居/.test(text)) tags.push('三房两厅');
  if (/地铁|TOD|轨交/.test(text)) tags.push('TOD地铁房');
  if (/学区|学校|教育/.test(text)) tags.push('学区刚需');
  if (/江景|一线江|钱塘江/.test(text)) tags.push('一线江景');
  if (/低密|别墅|叠|联排|山/.test(text)) tags.push('低密改善');
  if (/改善/.test(text)) tags.push('改善型住房');
  if (/刚需|首套/.test(text)) tags.push('刚需首套');
  const budgetMatch = text.match(/(\d+)\s*万/);
  const budget = budgetMatch ? Number(budgetMatch[1]) : null;
  const projects = db.prepare('SELECT * FROM projects WHERE org_id = ?').all(orgId);
  const matches = projects.map((project) => {
    let score = 46;
    const reason = [];
    if (budget && budget >= project.min_invest / 10000) {
      score += 12;
      reason.push('预算覆盖起投');
    }
    if (tags.includes('TOD地铁房') && project.id === 'p3') {
      score += 24;
      reason.push('地铁上盖');
    }
    if (tags.includes('低密改善') && (project.id === 'p2' || project.id === 'n1')) {
      score += 24;
      reason.push('低密改善');
    }
    if ((tags.includes('四房以上') || tags.includes('学区刚需') || tags.includes('改善型住房')) && project.id === 'p1') {
      score += 18;
      reason.push('改善户型');
    }
    if (tags.includes('一线江景') && project.id === 'p2') {
      score += 10;
      reason.push('临江板块');
    }
    if (!reason.length) reason.push('本案场在售项目');
    return { id: project.id, name: project.name, score: Math.min(98, score), reason: reason[0] };
  }).sort((a, b) => b.score - a.score);
  return { tags, budget, matches };
}

function demandView(row, userName) {
  return {
    id: row.id,
    text: row.text,
    tags: JSON.parse(row.tags),
    budget: row.budget,
    matches: JSON.parse(row.matches),
    createdAt: row.created_at,
    name: userName || ''
  };
}

async function handleApi(db, req, res, url) {
  const method = req.method || 'GET';
  const parts = url.pathname.split('/').filter(Boolean);

  if (method === 'GET' && url.pathname === '/api/health') {
    send(res, 200, { ok: true, service: 'house-for-you-pilot' });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/auth/login') {
    const body = await readBody(req);
    if (body.code || body.method === 'wechat') {
      send(res, 401, { error: '请使用手机号和密码登录' });
      return;
    }
    const phone = String(body.phone || '');
    const password = String(body.password || '');
    if (!/^1\d{10}$/.test(phone) || !password) {
      send(res, 400, { error: '请输入手机号和密码' });
      return;
    }
    const user = db.prepare('SELECT * FROM users WHERE phone = ?').get(phone);
    if (!user || !verifyPassword(password, user.password_hash)) {
      send(res, 401, { error: '手机号或密码不正确' });
      return;
    }
    send(res, 200, { token: issueToken(db, user.id), user: publicUser(db, user) });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/auth/register') {
    const body = await readBody(req);
    const phone = String(body.phone || '');
    const password = String(body.password || '');
    const name = String(body.name || '').trim();
    if (!/^1\d{10}$/.test(phone)) {
      send(res, 400, { error: '请输入 11 位手机号' });
      return;
    }
    const problem = passwordError(password);
    if (problem) {
      send(res, 400, { error: problem });
      return;
    }
    if (name.length < 1) {
      send(res, 400, { error: '请填写姓名' });
      return;
    }
    if (db.prepare('SELECT id FROM users WHERE phone = ?').get(phone)) {
      send(res, 409, { error: '这个手机号已经有账号' });
      return;
    }
    const user = createClient(db, 'hz', phone, name.slice(0, 20), 'bronze', password);
    send(res, 201, { token: issueToken(db, user.id), user: publicUser(db, user) });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/auth/logout') {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    send(res, 200, { ok: true });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/me') {
    const user = requireUser(db, req);
    send(res, 200, { user: publicUser(db, user) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/projects') {
    const user = requireUser(db, req);
    const rows = db.prepare('SELECT * FROM projects WHERE org_id = ? ORDER BY id').all(user.org_id);
    send(res, 200, { projects: rows.map(projectView) });
    return;
  }

  if (method === 'GET' && parts[0] === 'api' && parts[1] === 'listings') {
    const user = requireUser(db, req);
    const projectId = url.searchParams.get('projectId');
    if (projectId) requireProject(db, user.org_id, projectId);
    const rows = projectId
      ? db.prepare('SELECT * FROM listings WHERE org_id = ? AND project_id = ? ORDER BY created_at').all(user.org_id, projectId)
      : db.prepare('SELECT * FROM listings WHERE org_id = ? ORDER BY created_at').all(user.org_id);
    send(res, 200, { listings: rows.map(listingView) });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/listings') {
    const gp = requireAdmin(db, req);
    const body = await readBody(req);
    const project = requireProject(db, gp.org_id, body.projectId);
    const title = String(body.title || '').trim();
    if (!title) {
      send(res, 400, { error: '请填写房源标题' });
      return;
    }
    const id = nid('l');
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO listings
      (id, org_id, project_id, title, building, layout, area, price_wan, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, gp.org_id, project.id, title.slice(0, 40),
      String(body.building || '').slice(0, 20),
      String(body.layout || '待定').slice(0, 20),
      Number(body.area) || 0,
      Number(body.priceWan) || 0,
      '在售',
      now
    );
    send(res, 201, { listing: listingView(db.prepare('SELECT * FROM listings WHERE id = ?').get(id)) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/demands') {
    const user = requireUser(db, req);
    const rows = rowsForActor(db, user, 'demands', `SELECT demands.*, users.name AS user_name FROM demands
      JOIN users ON users.id = demands.user_id`);
    if (rows === null) {
      send(res, 403, { error: '当前角色不能查看客户需求' });
      return;
    }
    send(res, 200, { demands: rows.map((row) => demandView(row, row.user_name)) });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/demands') {
    const user = requireUser(db, req);
    if (user.role !== 'client') {
      send(res, 403, { error: '请使用客户账号提交需求' });
      return;
    }
    const body = await readBody(req);
    const text = String(body.text || '').trim();
    if (text.length < 4) {
      send(res, 400, { error: '请再具体描述一下户型、地段或预算' });
      return;
    }
    const result = analyzeDemand(db, user.org_id, text);
    const id = nid('d');
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO demands (id, org_id, user_id, text, tags, budget, matches, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, user.org_id, user.id, text.slice(0, 500),
      JSON.stringify(result.tags), result.budget, JSON.stringify(result.matches), now
    );
    const row = db.prepare('SELECT * FROM demands WHERE id = ?').get(id);
    send(res, 201, { demand: demandView(row, user.name) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/reviews') {
    const user = requireUser(db, req);
    const rows = rowsForActor(db, user, 'reviews', `SELECT reviews.*, users.name AS user_name, projects.name AS project_name
      FROM reviews JOIN users ON users.id = reviews.user_id
      JOIN projects ON projects.id = reviews.project_id`);
    if (rows === null) {
      send(res, 403, { error: '当前角色不能查看客户评价' });
      return;
    }
    send(res, 200, { reviews: rows.map(reviewView) });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/reviews') {
    const user = requireUser(db, req);
    const body = await readBody(req);
    const project = requireProject(db, user.org_id, body.projectId);
    const score = Number(body.score);
    if (!(score >= 1 && score <= 5)) {
      send(res, 400, { error: '请选择 1 到 5 分' });
      return;
    }
    const id = nid('r');
    const now = new Date().toISOString();
    const stage = STAGES.includes(body.stage) ? body.stage : (STAGES[(project.stage || 1) - 1] || '需求发现');
    db.prepare(`INSERT INTO reviews (id, org_id, user_id, project_id, stage, score, text, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, user.org_id, user.id, project.id, stage, score,
      String(body.text || '阶段体验符合预期').slice(0, 300), now
    );
    const row = db.prepare(`SELECT reviews.*, users.name AS user_name, projects.name AS project_name
      FROM reviews JOIN users ON users.id = reviews.user_id
      JOIN projects ON projects.id = reviews.project_id WHERE reviews.id = ?`).get(id);
    send(res, 201, { review: reviewView(row) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/intents') {
    const user = requireUser(db, req);
    const rows = rowsForActor(db, user, 'intents', `SELECT intents.*, projects.name AS project_name FROM intents
      JOIN projects ON projects.id = intents.project_id`);
    if (rows === null) {
      send(res, 403, { error: '当前角色不能查看认购意向' });
      return;
    }
    send(res, 200, { intents: rows.map(intentView) });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/intents') {
    const user = requireUser(db, req);
    const body = await readBody(req);
    const project = requireProject(db, user.org_id, body.projectId);
    const amount = Number(body.amount);
    if (!(amount > 0)) {
      send(res, 400, { error: '请填写意向金额' });
      return;
    }
    const id = nid('i');
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO intents (id, org_id, user_id, project_id, amount, contact_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      id, user.org_id, user.id, project.id, amount,
      String(body.name || user.name).slice(0, 20), now
    );
    const row = db.prepare(`SELECT intents.*, projects.name AS project_name FROM intents
      JOIN projects ON projects.id = intents.project_id WHERE intents.id = ?`).get(id);
    send(res, 201, { intent: intentView(row) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/designs') {
    const user = requireUser(db, req);
    const rows = rowsForActor(db, user, 'designs', `SELECT designs.*, users.name AS user_name, projects.name AS project_name
      FROM designs JOIN users ON users.id = designs.user_id
      JOIN projects ON projects.id = designs.project_id`);
    if (rows === null) {
      send(res, 403, { error: '当前角色不能查看设计方案' });
      return;
    }
    send(res, 200, { designs: rows.map(designView) });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/designs') {
    const user = requireUser(db, req);
    const body = await readBody(req);
    const project = requireProject(db, user.org_id, body.projectId || 'p1');
    const modules = body.modules && typeof body.modules === 'object' ? body.modules : {};
    const id = nid('s');
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO designs (id, org_id, user_id, project_id, modules, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(id, user.org_id, user.id, project.id, JSON.stringify(modules), now);
    const row = db.prepare(`SELECT designs.*, users.name AS user_name, projects.name AS project_name
      FROM designs JOIN users ON users.id = designs.user_id
      JOIN projects ON projects.id = designs.project_id WHERE designs.id = ?`).get(id);
    send(res, 201, { design: designView(row) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/viewings') {
    const user = requireUser(db, req);
    const sql = `SELECT viewings.*, users.name AS user_name, projects.name AS project_name, listings.title AS listing_title
      FROM viewings JOIN users ON users.id = viewings.user_id
      JOIN projects ON projects.id = viewings.project_id
      LEFT JOIN listings ON listings.id = viewings.listing_id`;
    let rows;
    if (user.role === 'client') {
      rows = db.prepare(sql + ' WHERE viewings.user_id = ? ORDER BY viewings.created_at DESC').all(user.id);
    } else if (isAdmin(user) || user.role === 'reception') {
      rows = db.prepare(sql + ' WHERE viewings.org_id = ? ORDER BY viewings.created_at DESC').all(user.org_id);
    } else if (user.role === 'sales') {
      const ids = assignedCustomerIds(db, user);
      rows = db.prepare(sql + ' WHERE viewings.org_id = ? ORDER BY viewings.created_at DESC').all(user.org_id)
        .filter((row) => ids.includes(row.user_id));
    } else {
      send(res, 403, { error: '当前角色不能查看带看' });
      return;
    }
    send(res, 200, { viewings: rows.map(viewingView) });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/viewings') {
    const user = requireUser(db, req);
    const body = await readBody(req);
    const project = requireProject(db, user.org_id, body.projectId);
    let listingId = body.listingId || null;
    if (listingId) {
      const listing = db.prepare('SELECT * FROM listings WHERE id = ? AND org_id = ? AND project_id = ?').get(listingId, user.org_id, project.id);
      if (!listing) {
        send(res, 404, { error: '房源不在本案场' });
        return;
      }
    }
    const slot = String(body.slot || '').trim();
    if (!slot) {
      send(res, 400, { error: '请选择带看时间' });
      return;
    }
    const id = nid('v');
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO viewings
      (id, org_id, user_id, project_id, listing_id, slot, note, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, user.org_id, user.id, project.id, listingId, slot.slice(0, 40),
      String(body.note || '').slice(0, 200), '待确认', now
    );
    send(res, 201, { viewing: viewingById(db, id) });
    return;
  }

  if (method === 'PATCH' && parts[0] === 'api' && parts[1] === 'viewings' && parts[2]) {
    const user = requireUser(db, req);
    const row = db.prepare('SELECT * FROM viewings WHERE id = ?').get(parts[2]);
    if (!row || row.org_id !== user.org_id) {
      send(res, 404, { error: '找不到这条带看' });
      return;
    }
    const canManage = isAdmin(user) || user.role === 'reception' || (user.role === 'sales' && canSeeCustomer(db, user, row.user_id));
    if (!canManage && row.user_id !== user.id) {
      send(res, 404, { error: '找不到这条带看' });
      return;
    }
    const body = await readBody(req);
    const allowed = canManage ? ['待确认', '已确认', '已完成', '已取消'] : ['已取消'];
    if (!allowed.includes(body.status)) {
      send(res, 400, { error: '不能改成这个状态' });
      return;
    }
    db.prepare('UPDATE viewings SET status = ? WHERE id = ?').run(body.status, row.id);
    send(res, 200, { viewing: viewingById(db, row.id) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/followups') {
    const user = requireUser(db, req);
    const target = url.searchParams.get('userId');
    const base = `SELECT followups.*, users.name AS user_name, authors.name AS author_name
      FROM followups JOIN users ON users.id = followups.user_id
      JOIN users AS authors ON authors.id = followups.author_id`;
    let rows;
    if (user.role === 'client') {
      rows = db.prepare(base + ' WHERE followups.user_id = ? ORDER BY followups.created_at DESC').all(user.id);
    } else if (isAdmin(user)) {
      rows = target
        ? db.prepare(base + ' WHERE followups.org_id = ? AND followups.user_id = ? ORDER BY followups.created_at DESC').all(user.org_id, target)
        : db.prepare(base + ' WHERE followups.org_id = ? ORDER BY followups.created_at DESC').all(user.org_id);
    } else if (user.role === 'sales') {
      const ids = assignedCustomerIds(db, user);
      rows = db.prepare(base + ' WHERE followups.org_id = ? ORDER BY followups.created_at DESC').all(user.org_id)
        .filter((row) => ids.includes(row.user_id) && (!target || row.user_id === target));
    } else if (user.role === 'reception') {
      rows = db.prepare(base + ' WHERE followups.author_id = ? ORDER BY followups.created_at DESC').all(user.id);
    } else {
      send(res, 403, { error: '当前角色不能查看跟进' });
      return;
    }
    send(res, 200, { followups: rows.map(followView) });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/followups') {
    const gp = requireUser(db, req);
    if (gp.role === 'client' || gp.role === 'reception') {
      send(res, 403, { error: '当前角色不能写客户跟进' });
      return;
    }
    if (!isAdmin(gp) && gp.role !== 'sales') {
      send(res, 403, { error: '当前角色不能写客户跟进' });
      return;
    }
    const body = await readBody(req);
    const client = db.prepare('SELECT * FROM users WHERE id = ? AND org_id = ? AND role = ?').get(body.userId, gp.org_id, 'client');
    if (!client || !canSeeCustomer(db, gp, client.id)) {
      send(res, 404, { error: '客户不在你的可见范围' });
      return;
    }
    if (body.projectId) requireProject(db, gp.org_id, body.projectId);
    const text = String(body.text || '').trim();
    if (!text) {
      send(res, 400, { error: '请填写跟进内容' });
      return;
    }
    const id = nid('f');
    const now = new Date().toISOString();
    const kind = ['电话', '到访', '带看', '其他'].includes(body.kind) ? body.kind : '其他';
    db.prepare(`INSERT INTO followups
      (id, org_id, user_id, author_id, project_id, kind, text, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, gp.org_id, client.id, gp.id, body.projectId || null, kind, text.slice(0, 300), now
    );
    const row = db.prepare(`SELECT followups.*, users.name AS user_name, authors.name AS author_name
      FROM followups JOIN users ON users.id = followups.user_id
      JOIN users AS authors ON authors.id = followups.author_id
      WHERE followups.id = ?`).get(id);
    send(res, 201, { followup: followView(row) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/clients') {
    const actor = requireUser(db, req);
    if (actor.role === 'reception' || actor.role === 'client') {
      send(res, 403, { error: '当前角色不能查看客户名册' });
      return;
    }
    let rows = db.prepare(`SELECT * FROM users WHERE org_id = ? AND role = 'client' ORDER BY name`).all(actor.org_id);
    if (actor.role === 'sales') {
      const ids = new Set(assignedCustomerIds(db, actor));
      rows = rows.filter((row) => ids.has(row.id));
    } else if (!isAdmin(actor)) {
      send(res, 403, { error: '当前角色不能查看客户名册' });
      return;
    }
    send(res, 200, { clients: rows.map((row) => publicUser(db, row)) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/team/members') {
    const actor = requireUser(db, req);
    if (!isTeam(actor)) {
      send(res, 403, { error: '客户不能查看案场团队' });
      return;
    }
    const rows = isAdmin(actor)
      ? db.prepare(`SELECT * FROM users WHERE org_id = ? AND role != 'client' ORDER BY name`).all(actor.org_id)
      : db.prepare(`SELECT * FROM users WHERE org_id = ? AND role IN ('admin', 'gp', 'sales', 'reception') ORDER BY name`).all(actor.org_id);
    send(res, 200, {
      members: rows.map((row) => isAdmin(actor) ? publicUser(db, row) : { id: row.id, name: row.name, role: row.role, avatar: row.avatar })
    });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/team/members') {
    const admin = requireAdmin(db, req);
    const body = await readBody(req);
    const phone = String(body.phone || '');
    const name = String(body.name || '').trim();
    const role = String(body.role || '');
    const password = String(body.password || '');
    if (!/^1\d{10}$/.test(phone)) {
      send(res, 400, { error: '请输入 11 位手机号' });
      return;
    }
    if (!['admin', 'sales', 'reception', 'construction', 'supplier', 'lp'].includes(role)) {
      send(res, 400, { error: '角色只能是管理员、销售、案场接待、施工、材料供应或 LP' });
      return;
    }
    const problem = passwordError(password);
    if (problem || !name) {
      send(res, 400, { error: problem || '请填写姓名' });
      return;
    }
    if (db.prepare('SELECT id FROM users WHERE phone = ?').get(phone)) {
      send(res, 409, { error: '这个手机号已经有账号' });
      return;
    }
    const user = createClient(db, admin.org_id, phone, name.slice(0, 20), 'staff', password, role);
    send(res, 201, { user: publicUser(db, user) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/leads') {
    const actor = requireUser(db, req);
    if (!isTeam(actor)) {
      send(res, 403, { error: '客户不能查看线索' });
      return;
    }
    const rows = db.prepare('SELECT * FROM leads WHERE org_id = ? ORDER BY updated_at DESC').all(actor.org_id)
      .filter((lead) => canSeeLead(db, actor, lead));
    send(res, 200, { leads: rows.map(leadView) });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/leads') {
    const actor = requireUser(db, req);
    if (!isTeam(actor)) {
      send(res, 403, { error: '客户不能建立线索' });
      return;
    }
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    const phone = String(body.phone || '');
    if (!name || !/^1\d{10}$/.test(phone)) {
      send(res, 400, { error: '请填写线索姓名和 11 位手机号' });
      return;
    }
    if (body.projectId) requireProject(db, actor.org_id, body.projectId);
    let customerId = body.customerId || null;
    if (customerId && !canSeeCustomer(db, isAdmin(actor) ? actor : actor, customerId) && !isAdmin(actor)) {
      send(res, 404, { error: '客户不在你的可见范围' });
      return;
    }
    if (customerId) {
      const customer = db.prepare(`SELECT id FROM users WHERE id = ? AND org_id = ? AND role = 'client'`).get(customerId, actor.org_id);
      if (!customer) {
        send(res, 404, { error: '客户不在本案场' });
        return;
      }
    }
    const externalRef = String(body.externalRef || '').trim();
    if (externalRef) {
      const existing = db.prepare('SELECT * FROM leads WHERE org_id = ? AND external_ref = ?').get(actor.org_id, externalRef);
      if (existing) {
        send(res, 200, { lead: leadView(existing), idempotent: true });
        return;
      }
    }
    let assigneeId = null;
    let status = '新线索';
    if (actor.role === 'sales') {
      assigneeId = actor.id;
      status = '跟进中';
    } else if (isAdmin(actor) && body.assigneeId) {
      const member = teamMember(db, actor.org_id, body.assigneeId);
      if (!member) {
        send(res, 404, { error: '负责人不在本案场' });
        return;
      }
      assigneeId = member.id;
      status = '跟进中';
    }
    const id = nid('ld');
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO leads
      (id, org_id, name, phone, project_id, customer_id, source, status, assignee_id, created_by, external_ref, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, actor.org_id, name.slice(0, 20), phone, body.projectId || null, customerId,
      String(body.source || '到访').slice(0, 20), status, assigneeId, actor.id, externalRef || null, now, now
    );
    send(res, 201, { lead: leadView(db.prepare('SELECT * FROM leads WHERE id = ?').get(id)) });
    return;
  }

  if (method === 'PATCH' && parts[0] === 'api' && parts[1] === 'leads' && parts[2]) {
    const actor = requireUser(db, req);
    const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(parts[2]);
    if (!lead || !canSeeLead(db, actor, lead)) {
      send(res, 404, { error: '找不到这条线索' });
      return;
    }
    const body = await readBody(req);
    const statuses = ['新线索', '跟进中', '已成交'];
    let status = lead.status;
    let assigneeId = lead.assignee_id;
    if (body.status) {
      if (!statuses.includes(body.status)) {
        send(res, 400, { error: '线索状态无效' });
        return;
      }
      if (actor.role === 'reception') {
        send(res, 403, { error: '案场接待不能改线索状态' });
        return;
      }
      status = body.status;
    }
    if (body.assigneeId) {
      if (!isAdmin(actor)) {
        send(res, 403, { error: '只有管理员可以分配线索' });
        return;
      }
      const member = teamMember(db, actor.org_id, body.assigneeId);
      if (!member || member.role === 'reception') {
        send(res, 404, { error: '负责人不在本案场' });
        return;
      }
      assigneeId = member.id;
      if (status === '新线索') status = '跟进中';
    }
    if (body.customerId) {
      if (!isAdmin(actor) && actor.role !== 'sales') {
        send(res, 403, { error: '当前角色不能关联客户' });
        return;
      }
      const customer = db.prepare(`SELECT id FROM users WHERE id = ? AND org_id = ? AND role = 'client'`).get(body.customerId, actor.org_id);
      if (!customer) {
        send(res, 404, { error: '客户不在本案场' });
        return;
      }
      db.prepare('UPDATE leads SET customer_id = ? WHERE id = ?').run(customer.id, lead.id);
    }
    db.prepare('UPDATE leads SET status = ?, assignee_id = ?, updated_at = ? WHERE id = ?').run(status, assigneeId, new Date().toISOString(), lead.id);
    writeAudit(db, {
      orgId: actor.org_id,
      actorId: actor.id,
      entityType: 'lead',
      entityId: lead.id,
      action: 'update',
      summary: lead.name + ' → ' + status
    });
    send(res, 200, { lead: leadView(db.prepare('SELECT * FROM leads WHERE id = ?').get(lead.id)) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/notes') {
    const actor = requireUser(db, req);
    const targetType = url.searchParams.get('targetType');
    const targetId = url.searchParams.get('targetId');
    if (!assertNoteTarget(db, actor, targetType, targetId)) {
      send(res, 404, { error: '找不到要查看的记录' });
      return;
    }
    const rows = db.prepare(`SELECT notes.*, users.name AS author_name FROM notes
      JOIN users ON users.id = notes.author_id
      WHERE notes.org_id = ? AND notes.target_type = ? AND notes.target_id = ?
      ORDER BY notes.created_at`).all(actor.org_id, targetType, targetId);
    send(res, 200, { notes: rows.map(noteView) });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/notes') {
    const actor = requireUser(db, req);
    const body = await readBody(req);
    const text = String(body.text || '').trim();
    if (!text) {
      send(res, 400, { error: '请填写备注' });
      return;
    }
    if (!assertNoteTarget(db, actor, body.targetType, body.targetId)) {
      send(res, 404, { error: '找不到要备注的记录' });
      return;
    }
    const id = nid('nt');
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO notes (id, org_id, author_id, target_type, target_id, text, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, actor.org_id, actor.id, body.targetType, body.targetId, text.slice(0, 300), now);
    const row = db.prepare(`SELECT notes.*, users.name AS author_name FROM notes
      JOIN users ON users.id = notes.author_id WHERE notes.id = ?`).get(id);
    send(res, 201, { note: noteView(row) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/analytics') {
    const user = requireUser(db, req);
    const report = buildAnalytics(db, user);
    if (!report) {
      send(res, 403, { error: '当前角色没有分析视图' });
      return;
    }
    send(res, 200, { report });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/construction-logs') {
    const user = requireUser(db, req);
    let rows = [];
    if (isAdmin(user)) {
      rows = db.prepare('SELECT * FROM construction_logs WHERE org_id = ? ORDER BY created_at DESC').all(user.org_id);
    } else if (user.role === 'construction') {
      rows = db.prepare(`SELECT construction_logs.* FROM construction_logs
        JOIN project_members ON project_members.project_id = construction_logs.project_id
        WHERE project_members.user_id = ? AND project_members.duty = 'construction'
        ORDER BY construction_logs.created_at DESC`).all(user.id);
    } else {
      send(res, 403, { error: '施工记录不对当前角色开放' });
      return;
    }
    send(res, 200, { logs: rows.map(logView) });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/construction-logs') {
    const user = requireUser(db, req);
    if (user.role !== 'construction' && !isAdmin(user)) {
      send(res, 403, { error: '只有施工人员或管理员可以记施工日志' });
      return;
    }
    const body = await readBody(req);
    const project = requireProject(db, user.org_id, body.projectId);
    if (user.role === 'construction' && !hasDuty(db, user, project.id, 'construction')) {
      send(res, 404, { error: '你没有被派到这个项目' });
      return;
    }
    const title = String(body.title || '').trim();
    const text = String(body.body || '').trim();
    if (!title || !text) {
      send(res, 400, { error: '请填写标题和内容' });
      return;
    }
    const id = nid('lg');
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO construction_logs
      (id, org_id, project_id, author_id, title, body, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, user.org_id, project.id, user.id, title.slice(0, 40), text.slice(0, 500), now, now);
    writeAudit(db, { orgId: user.org_id, actorId: user.id, entityType: 'construction_log', entityId: id, action: 'create', summary: title });
    send(res, 201, { log: logView(db.prepare('SELECT * FROM construction_logs WHERE id = ?').get(id)) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/material-orders') {
    const user = requireUser(db, req);
    let rows = [];
    if (isAdmin(user)) {
      rows = db.prepare('SELECT * FROM material_orders WHERE org_id = ? ORDER BY created_at DESC').all(user.org_id);
    } else if (user.role === 'supplier') {
      rows = db.prepare('SELECT * FROM material_orders WHERE supplier_id = ? ORDER BY created_at DESC').all(user.id);
    } else if (user.role === 'construction') {
      rows = db.prepare(`SELECT material_orders.* FROM material_orders
        JOIN project_members ON project_members.project_id = material_orders.project_id
        WHERE project_members.user_id = ? AND project_members.duty = 'construction'`).all(user.id);
    } else {
      send(res, 403, { error: '材料订单不对当前角色开放' });
      return;
    }
    const hidePrice = user.role === 'construction';
    send(res, 200, { orders: rows.map((row) => orderView(row, hidePrice)) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/supplier-documents') {
    const user = requireUser(db, req);
    let rows = [];
    if (isAdmin(user)) {
      rows = db.prepare('SELECT * FROM supplier_documents WHERE org_id = ? ORDER BY created_at DESC').all(user.org_id);
    } else if (user.role === 'supplier') {
      rows = db.prepare('SELECT * FROM supplier_documents WHERE supplier_id = ? ORDER BY created_at DESC').all(user.id);
    } else {
      send(res, 403, { error: '供应文件不对当前角色开放' });
      return;
    }
    send(res, 200, { documents: rows.map(docView) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/lp/positions') {
    const user = requireUser(db, req);
    if (user.role !== 'lp' && !isAdmin(user)) {
      send(res, 403, { error: 'LP 持仓不对当前角色开放' });
      return;
    }
    const rows = user.role === 'lp'
      ? db.prepare(`SELECT lp_positions.*, projects.name AS project_name FROM lp_positions
          JOIN projects ON projects.id = lp_positions.project_id WHERE lp_positions.user_id = ?`).all(user.id)
      : db.prepare(`SELECT lp_positions.*, projects.name AS project_name FROM lp_positions
          JOIN projects ON projects.id = lp_positions.project_id WHERE lp_positions.org_id = ?`).all(user.org_id);
    send(res, 200, { positions: rows.map(positionView) });
    return;
  }

  send(res, 404, { error: '没有这个接口' });
}

function hasDuty(db, user, projectId, duty) {
  return !!db.prepare(`SELECT id FROM project_members
    WHERE user_id = ? AND project_id = ? AND duty = ? AND org_id = ?`).get(user.id, projectId, duty, user.org_id);
}

function logView(row) {
  return { id: row.id, projectId: row.project_id, title: row.title, body: row.body, createdAt: row.created_at };
}

function orderView(row, hidePrice) {
  const view = { id: row.id, projectId: row.project_id, title: row.title, quantity: row.quantity, status: row.status };
  if (!hidePrice) view.amountWan = row.amount_wan;
  return view;
}

function docView(row) {
  return { id: row.id, orderId: row.order_id, title: row.title, body: row.body, createdAt: row.created_at };
}

function positionView(row) {
  return { id: row.id, project: row.project_name, projectId: row.project_id, amountWan: row.amount_wan, shareBps: row.share_bps, status: row.status };
}

function rowsForActor(db, user, table, selectSql) {
  if (user.role === 'reception') return null;
  if (user.role === 'client') {
    return db.prepare(selectSql + ` WHERE ${table}.user_id = ? ORDER BY ${table}.created_at DESC`).all(user.id);
  }
  if (isAdmin(user)) {
    return db.prepare(selectSql + ` WHERE ${table}.org_id = ? ORDER BY ${table}.created_at DESC`).all(user.org_id);
  }
  if (user.role === 'sales') {
    const ids = new Set(assignedCustomerIds(db, user));
    return db.prepare(selectSql + ` WHERE ${table}.org_id = ? ORDER BY ${table}.created_at DESC`).all(user.org_id)
      .filter((row) => ids.has(row.user_id));
  }
  return null;
}

function teamMember(db, orgId, userId) {
  return db.prepare(`SELECT * FROM users WHERE id = ? AND org_id = ? AND role IN ('admin', 'gp', 'sales', 'reception')`).get(userId, orgId) || null;
}

function leadView(row) {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone.replace(/(\d{3})\d{4}(\d{4})/, '$1****$2'),
    projectId: row.project_id,
    customerId: row.customer_id,
    source: row.source,
    status: row.status,
    assigneeId: row.assignee_id,
    createdBy: row.created_by,
    externalRef: row.external_ref,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function noteView(row) {
  return {
    id: row.id,
    author: row.author_name,
    targetType: row.target_type,
    targetId: row.target_id,
    text: row.text,
    createdAt: row.created_at
  };
}

function assertNoteTarget(db, actor, targetType, targetId) {
  if (!isTeam(actor)) return false;
  if (targetType === 'listing') {
    const listing = db.prepare('SELECT id FROM listings WHERE id = ? AND org_id = ?').get(targetId, actor.org_id);
    return !!listing;
  }
  if (targetType === 'lead') {
    const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(targetId);
    return canSeeLead(db, actor, lead);
  }
  if (targetType === 'customer') {
    return canSeeCustomer(db, actor, targetId);
  }
  return false;
}

function createClient(db, orgId, phone, name, tier, password, role = 'client') {
  const id = nid('u');
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO users (id, org_id, phone, name, tier, role, avatar, points, password_hash, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 50, ?, ?)`).run(
    id, orgId, phone, name, tier, role, name.slice(0, 1), hashPassword(password), now
  );
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

function issueToken(db, userId) {
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)').run(token, userId, new Date().toISOString());
  return token;
}

function projectView(row) {
  return {
    id: row.id,
    name: row.name,
    location: row.location,
    stage: row.stage,
    minInvest: row.min_invest,
    unitPrice: row.unit_price,
    areaRange: row.area_range,
    csi: row.csi,
    description: row.description,
    icon: row.icon
  };
}

function listingView(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    building: row.building,
    layout: row.layout,
    area: row.area,
    priceWan: row.price_wan,
    status: row.status
  };
}

function reviewView(row) {
  return {
    id: row.id,
    user: row.user_name,
    project: row.project_name,
    projectId: row.project_id,
    stage: row.stage,
    score: row.score,
    text: row.text,
    date: row.created_at.slice(0, 10)
  };
}

function intentView(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    project: row.project_name,
    amount: row.amount,
    name: row.contact_name,
    at: row.created_at
  };
}

function designView(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    project: row.project_name,
    user: row.user_name,
    modules: JSON.parse(row.modules),
    savedAt: row.created_at
  };
}

function viewingView(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    project: row.project_name,
    listingId: row.listing_id,
    listingTitle: row.listing_title || '',
    user: row.user_name,
    slot: row.slot,
    note: row.note,
    status: row.status,
    createdAt: row.created_at
  };
}

function viewingById(db, id) {
  const row = db.prepare(`SELECT viewings.*, users.name AS user_name, projects.name AS project_name, listings.title AS listing_title
    FROM viewings JOIN users ON users.id = viewings.user_id
    JOIN projects ON projects.id = viewings.project_id
    LEFT JOIN listings ON listings.id = viewings.listing_id
    WHERE viewings.id = ?`).get(id);
  return viewingView(row);
}

function followView(row) {
  return {
    id: row.id,
    userId: row.user_id,
    user: row.user_name,
    author: row.author_name,
    projectId: row.project_id,
    kind: row.kind,
    text: row.text,
    createdAt: row.created_at
  };
}

function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(root, rel));
  if (!file.startsWith(root) || file.startsWith(path.join(root, 'data')) || file.includes(`${path.sep}.git${path.sep}`)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': types[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(buf);
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dbFile = process.env.PILOT_DB || path.join(root, 'data', 'pilot.sqlite');
  const db = openDatabase(dbFile);
  const port = Number(process.env.PORT || 8080);
  const server = createServer(db);
  server.listen(port, '127.0.0.1', () => {
    console.log('房找人试点服务: http://127.0.0.1:' + port + '/');
    console.log('客户端 http://127.0.0.1:' + port + '/app.html');
    console.log('管理后台 http://127.0.0.1:' + port + '/admin.html');
    console.log('数据库 ' + dbFile);
  });
}
