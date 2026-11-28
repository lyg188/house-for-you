import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDatabase, publicUser } from './db.mjs';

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

function requireGp(db, req) {
  const user = requireUser(db, req);
  if (user.role !== 'gp') {
    const error = new Error('gp');
    error.status = 403;
    error.publicMessage = '只有本案场 GP 可以做这件事';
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
    if (body.method === 'wechat') {
      const existing = db.prepare('SELECT * FROM users WHERE phone = ?').get('wxdemo00001');
      const user = existing || createClient(db, 'hz', 'wxdemo00001', body.name || '微信用户', 'bronze');
      send(res, 200, { token: issueToken(db, user.id), user: publicUser(db, user) });
      return;
    }
    const phone = String(body.phone || '');
    const code = String(body.code || '');
    if (!/^1\d{10}$/.test(phone)) {
      send(res, 400, { error: '请输入 11 位手机号' });
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      send(res, 400, { error: '验证码应为 6 位数字' });
      return;
    }
    let user = db.prepare('SELECT * FROM users WHERE phone = ?').get(phone);
    if (!user) {
      const name = String(body.name || '').trim() || ('用户' + phone.slice(-4));
      user = createClient(db, 'hz', phone, name.slice(0, 20), 'bronze');
    }
    send(res, 200, { token: issueToken(db, user.id), user: publicUser(db, user) });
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
    const gp = requireGp(db, req);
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
    const rows = user.role === 'gp'
      ? db.prepare(`SELECT demands.*, users.name AS user_name FROM demands
          JOIN users ON users.id = demands.user_id
          WHERE demands.org_id = ? ORDER BY demands.created_at DESC`).all(user.org_id)
      : db.prepare(`SELECT demands.*, users.name AS user_name FROM demands
          JOIN users ON users.id = demands.user_id
          WHERE demands.user_id = ? ORDER BY demands.created_at DESC`).all(user.id);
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
    const rows = user.role === 'gp'
      ? db.prepare(`SELECT reviews.*, users.name AS user_name, projects.name AS project_name
          FROM reviews JOIN users ON users.id = reviews.user_id
          JOIN projects ON projects.id = reviews.project_id
          WHERE reviews.org_id = ? ORDER BY reviews.created_at DESC`).all(user.org_id)
      : db.prepare(`SELECT reviews.*, users.name AS user_name, projects.name AS project_name
          FROM reviews JOIN users ON users.id = reviews.user_id
          JOIN projects ON projects.id = reviews.project_id
          WHERE reviews.user_id = ? ORDER BY reviews.created_at DESC`).all(user.id);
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
    const rows = user.role === 'gp'
      ? db.prepare(`SELECT intents.*, projects.name AS project_name FROM intents
          JOIN projects ON projects.id = intents.project_id
          WHERE intents.org_id = ? ORDER BY intents.created_at DESC`).all(user.org_id)
      : db.prepare(`SELECT intents.*, projects.name AS project_name FROM intents
          JOIN projects ON projects.id = intents.project_id
          WHERE intents.user_id = ? ORDER BY intents.created_at DESC`).all(user.id);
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
    const rows = user.role === 'gp'
      ? db.prepare(`SELECT designs.*, users.name AS user_name, projects.name AS project_name
          FROM designs JOIN users ON users.id = designs.user_id
          JOIN projects ON projects.id = designs.project_id
          WHERE designs.org_id = ? ORDER BY designs.created_at DESC`).all(user.org_id)
      : db.prepare(`SELECT designs.*, users.name AS user_name, projects.name AS project_name
          FROM designs JOIN users ON users.id = designs.user_id
          JOIN projects ON projects.id = designs.project_id
          WHERE designs.user_id = ? ORDER BY designs.created_at DESC`).all(user.id);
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
    const rows = user.role === 'gp'
      ? db.prepare(`SELECT viewings.*, users.name AS user_name, projects.name AS project_name, listings.title AS listing_title
          FROM viewings JOIN users ON users.id = viewings.user_id
          JOIN projects ON projects.id = viewings.project_id
          LEFT JOIN listings ON listings.id = viewings.listing_id
          WHERE viewings.org_id = ? ORDER BY viewings.created_at DESC`).all(user.org_id)
      : db.prepare(`SELECT viewings.*, users.name AS user_name, projects.name AS project_name, listings.title AS listing_title
          FROM viewings JOIN users ON users.id = viewings.user_id
          JOIN projects ON projects.id = viewings.project_id
          LEFT JOIN listings ON listings.id = viewings.listing_id
          WHERE viewings.user_id = ? ORDER BY viewings.created_at DESC`).all(user.id);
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
    if (user.role !== 'gp' && row.user_id !== user.id) {
      send(res, 403, { error: '不能修改别人的带看' });
      return;
    }
    const body = await readBody(req);
    const allowed = user.role === 'gp' ? ['待确认', '已确认', '已完成', '已取消'] : ['已取消'];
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
    let rows;
    if (user.role === 'gp') {
      rows = target
        ? db.prepare(`SELECT followups.*, users.name AS user_name, authors.name AS author_name
            FROM followups JOIN users ON users.id = followups.user_id
            JOIN users AS authors ON authors.id = followups.author_id
            WHERE followups.org_id = ? AND followups.user_id = ? ORDER BY followups.created_at DESC`).all(user.org_id, target)
        : db.prepare(`SELECT followups.*, users.name AS user_name, authors.name AS author_name
            FROM followups JOIN users ON users.id = followups.user_id
            JOIN users AS authors ON authors.id = followups.author_id
            WHERE followups.org_id = ? ORDER BY followups.created_at DESC`).all(user.org_id);
    } else {
      rows = db.prepare(`SELECT followups.*, users.name AS user_name, authors.name AS author_name
        FROM followups JOIN users ON users.id = followups.user_id
        JOIN users AS authors ON authors.id = followups.author_id
        WHERE followups.user_id = ? ORDER BY followups.created_at DESC`).all(user.id);
    }
    send(res, 200, { followups: rows.map(followView) });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/followups') {
    const gp = requireGp(db, req);
    const body = await readBody(req);
    const client = db.prepare('SELECT * FROM users WHERE id = ? AND org_id = ? AND role = ?').get(body.userId, gp.org_id, 'client');
    if (!client) {
      send(res, 404, { error: '客户不在本案场' });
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
    const gp = requireGp(db, req);
    const rows = db.prepare(`SELECT * FROM users WHERE org_id = ? AND role = 'client' ORDER BY name`).all(gp.org_id);
    send(res, 200, { clients: rows.map((row) => publicUser(db, row)) });
    return;
  }

  send(res, 404, { error: '没有这个接口' });
}

function createClient(db, orgId, phone, name, tier) {
  const id = nid('u');
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO users (id, org_id, phone, name, tier, role, avatar, points, created_at)
    VALUES (?, ?, ?, ?, ?, 'client', ?, 50, ?)`).run(id, orgId, phone, name, tier, name.slice(0, 1), now);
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
