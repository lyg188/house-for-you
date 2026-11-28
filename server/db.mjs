import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEMO_PASSWORDS, hashPassword } from './passwords.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  tier TEXT NOT NULL,
  role TEXT NOT NULL,
  avatar TEXT NOT NULL,
  points INTEGER NOT NULL DEFAULT 0,
  password_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  location TEXT NOT NULL,
  stage INTEGER NOT NULL,
  min_invest INTEGER NOT NULL,
  unit_price INTEGER NOT NULL,
  area_range TEXT NOT NULL,
  csi REAL,
  description TEXT NOT NULL,
  icon TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS listings (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  building TEXT NOT NULL,
  layout TEXT NOT NULL,
  area REAL NOT NULL,
  price_wan INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS demands (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  text TEXT NOT NULL,
  tags TEXT NOT NULL,
  budget INTEGER,
  matches TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  score REAL NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS intents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  contact_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS designs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  modules TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS viewings (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  listing_id TEXT,
  slot TEXT NOT NULL,
  note TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS followups (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  project_id TEXT,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  project_id TEXT,
  customer_id TEXT,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  assignee_id TEXT,
  created_by TEXT NOT NULL,
  external_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS leads_org_ext ON leads(org_id, external_ref) WHERE external_ref IS NOT NULL;
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  actor_id TEXT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_org_time ON audit_events(org_id, created_at);
CREATE TABLE IF NOT EXISTS project_members (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  duty TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(project_id, user_id, duty)
);
CREATE TABLE IF NOT EXISTS lp_positions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  amount_wan INTEGER NOT NULL,
  share_bps INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS construction_logs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_logs_project ON construction_logs(org_id, project_id);
CREATE TABLE IF NOT EXISTS material_orders (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  title TEXT NOT NULL,
  quantity TEXT NOT NULL,
  amount_wan INTEGER,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_supplier ON material_orders(org_id, supplier_id);
CREATE TABLE IF NOT EXISTS supplier_documents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

export function openDatabase(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);
  ensureColumn(db, 'users', 'password_hash', "TEXT NOT NULL DEFAULT ''");
  const row = db.prepare('SELECT COUNT(*) AS n FROM orgs').get();
  if (!row.n) seed(db);
  backfillAccounts(db);
  return db;
}

function ensureColumn(db, table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((col) => col.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

function backfillAccounts(db) {
  db.prepare("UPDATE users SET role = 'admin' WHERE role = 'gp'").run();
  const update = db.prepare('UPDATE users SET password_hash = ? WHERE id = ?');
  for (const [phone, password] of Object.entries(DEMO_PASSWORDS)) {
    const user = db.prepare('SELECT id, password_hash FROM users WHERE phone = ?').get(phone);
    if (user && !user.password_hash) update.run(hashPassword(password), user.id);
  }
}

function seed(db) {
  const now = '2026-07-17T00:00:00.000Z';
  const insertOrg = db.prepare('INSERT INTO orgs (id, name) VALUES (?, ?)');
  insertOrg.run('hz', '房找人·杭州试点案场');
  insertOrg.run('nb', '房找人·宁波试点案场');

  const insertUser = db.prepare(`INSERT INTO users
    (id, org_id, phone, name, tier, role, avatar, points, password_hash, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const add = (id, org, phone, name, tier, role, avatar, points) => {
    insertUser.run(id, org, phone, name, tier, role, avatar, points, hashPassword(DEMO_PASSWORDS[phone]), now);
  };
  add('u-chen', 'hz', '13800001111', '陈建国', 'lp_partner', 'client', '陈', 8620);
  add('u-zhang', 'hz', '13900002222', '张丽华', 'gold', 'client', '张', 3250);
  add('u-wang', 'hz', '13700003333', '王磊', 'silver', 'client', '王', 1200);
  add('u-zhou', 'hz', '13800000000', '周志远', 'admin', 'admin', '周', 0);
  add('u-sales', 'hz', '13800000001', '李明', 'staff', 'sales', '李', 0);
  add('u-desk', 'hz', '13800000002', '王芳', 'staff', 'reception', '王', 0);
  add('u-lp', 'hz', '13800000004', '赵启明', 'lp', 'lp', '赵', 0);
  add('u-build', 'hz', '13800000005', '孙工', 'staff', 'construction', '孙', 0);
  add('u-supply', 'hz', '13800000006', '钱材', 'staff', 'supplier', '钱', 0);
  add('u-lin', 'nb', '13600006666', '林晓', 'gold', 'client', '林', 640);
  add('u-nb-gp', 'nb', '13600000000', '陈敏', 'admin', 'admin', '陈', 0);
  add('u-nb-build', 'nb', '13600000005', '吴工', 'staff', 'construction', '吴', 0);
  add('u-nb-supply', 'nb', '13600000006', '郑材', 'staff', 'supplier', '郑', 0);

  const insertProject = db.prepare(`INSERT INTO projects
    (id, org_id, name, location, stage, min_invest, unit_price, area_range, csi, description, icon)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertProject.run('p1', 'hz', '翡翠湾花园', '未来科技城', 4, 500000, 32000, '98-168㎡', 4.7, '未来科技城核心区，LP 共同参与。', '🏘️');
  insertProject.run('p2', 'hz', '云栖山居', '之江板块', 2, 800000, 45000, '120-220㎡', 4.3, '之江低密改善。', '🏔️');
  insertProject.run('p3', 'hz', '星耀城', '钱江世纪城', 1, 300000, 28000, '85-135㎡', null, '地铁上盖 TOD。', '🌆');
  insertProject.run('n1', 'nb', '甬江云庐', '东部新城', 3, 200000, 18000, '89-143㎡', 4.4, '宁波试点案场。', '🌊');

  const insertListing = db.prepare(`INSERT INTO listings
    (id, org_id, project_id, title, building, layout, area, price_wan, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertListing.run('l1', 'hz', 'p1', '翡翠湾 3 幢 1502', '3幢', '四房两厅两卫', 128, 410, '在售', now);
  insertListing.run('l2', 'hz', 'p1', '翡翠湾 5 幢 802', '5幢', '三房两厅两卫', 98, 320, '在售', now);
  insertListing.run('l3', 'hz', 'p2', '云栖山居 2 幢 101', '2幢', '叠墅', 180, 810, '在售', now);
  insertListing.run('l4', 'hz', 'p3', '星耀城 1 幢 1201', '1幢', '两房两厅', 89, 260, '在售', now);
  insertListing.run('l5', 'nb', 'n1', '甬江云庐 1 幢 501', '1幢', '三房两厅', 110, 198, '在售', now);

  const member = db.prepare(`INSERT INTO project_members (id, org_id, project_id, user_id, duty, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`);
  member.run('pm-hz-build', 'hz', 'p1', 'u-build', 'construction', now);
  member.run('pm-hz-supply', 'hz', 'p1', 'u-supply', 'supplier', now);
  member.run('pm-nb-build', 'nb', 'n1', 'u-nb-build', 'construction', now);
  member.run('pm-nb-supply', 'nb', 'n1', 'u-nb-supply', 'supplier', now);

  db.prepare(`INSERT INTO lp_positions
    (id, org_id, user_id, project_id, amount_wan, share_bps, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('pos-hz-1', 'hz', 'u-lp', 'p1', 100, 12, '持有', now, now);

  db.prepare(`INSERT INTO construction_logs
    (id, org_id, project_id, author_id, title, body, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'log-hz-1', 'hz', 'p1', 'u-build', '15F 钢筋隐蔽', '西单元箍筋间距需复检，未对客户公开。', now, now
  );
  db.prepare(`INSERT INTO construction_logs
    (id, org_id, project_id, author_id, title, body, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'log-nb-1', 'nb', 'n1', 'u-nb-build', '地下室防水', '宁波案场内部记录。', now, now
  );

  db.prepare(`INSERT INTO material_orders
    (id, org_id, project_id, supplier_id, title, quantity, amount_wan, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'order-hz-1', 'hz', 'p1', 'u-supply', '螺纹钢 HRB400', '120吨', 48, '在途', now, now
  );
  db.prepare(`INSERT INTO material_orders
    (id, org_id, project_id, supplier_id, title, quantity, amount_wan, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'order-nb-1', 'nb', 'n1', 'u-nb-supply', '防水卷材', '8000㎡', 16, '待发', now, now
  );
  db.prepare(`INSERT INTO supplier_documents
    (id, org_id, order_id, supplier_id, title, body, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    'doc-hz-1', 'hz', 'order-hz-1', 'u-supply', '螺纹钢采购合同', '单价与付款账期，仅供应方和管理员可见。', now
  );
}

export function writeAudit(db, event) {
  db.prepare(`INSERT INTO audit_events
    (id, org_id, actor_id, entity_type, entity_id, action, summary, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    event.id || ('aud' + crypto.randomBytes(6).toString('hex')),
    event.orgId,
    event.actorId || null,
    event.entityType,
    event.entityId,
    event.action,
    event.summary.slice(0, 200),
    event.createdAt || new Date().toISOString()
  );
}

export function maskPhone(phone) {
  return String(phone).replace(/(\d{3})\d{4}(\d{4})/, '$1****$2');
}

export function publicUser(db, user) {
  const org = db.prepare('SELECT name FROM orgs WHERE id = ?').get(user.org_id);
  return {
    id: user.id,
    orgId: user.org_id,
    orgName: org ? org.name : user.org_id,
    name: user.name,
    tier: user.tier,
    role: user.role,
    avatar: user.avatar,
    phoneMasked: maskPhone(user.phone),
    points: user.points,
    createdAt: user.created_at
  };
}
