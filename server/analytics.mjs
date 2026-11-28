function count(db, sql, ...args) {
  return db.prepare(sql).get(...args).n;
}

function memberProjects(db, userId) {
  return db.prepare(`SELECT projects.id, projects.name FROM project_members
    JOIN projects ON projects.id = project_members.project_id
    WHERE project_members.user_id = ?`).all(userId);
}

export function buildAnalytics(db, user) {
  if (user.role === 'client') {
    return {
      scope: 'self',
      role: 'client',
      demands: count(db, 'SELECT COUNT(*) AS n FROM demands WHERE user_id = ?', user.id),
      reviews: count(db, 'SELECT COUNT(*) AS n FROM reviews WHERE user_id = ?', user.id),
      viewings: count(db, 'SELECT COUNT(*) AS n FROM viewings WHERE user_id = ?', user.id)
    };
  }
  if (user.role === 'lp') {
    const positions = db.prepare(`SELECT lp_positions.amount_wan, lp_positions.status, projects.name AS project_name
      FROM lp_positions JOIN projects ON projects.id = lp_positions.project_id
      WHERE lp_positions.user_id = ?`).all(user.id);
    return {
      scope: 'self',
      role: 'lp',
      positions: positions.map((row) => ({ project: row.project_name, amountWan: row.amount_wan, status: row.status })),
      committedWan: positions.reduce((sum, row) => sum + row.amount_wan, 0)
    };
  }
  if (user.role === 'construction') {
    return {
      scope: 'projects',
      role: 'construction',
      projects: memberProjects(db, user.id).map((project) => ({
        id: project.id,
        name: project.name,
        logs: count(db, 'SELECT COUNT(*) AS n FROM construction_logs WHERE project_id = ?', project.id),
        deliveries: db.prepare(`SELECT title, quantity, status FROM material_orders WHERE project_id = ?`).all(project.id)
      }))
    };
  }
  if (user.role === 'supplier') {
    const orders = db.prepare(`SELECT id, title, quantity, amount_wan, status FROM material_orders WHERE supplier_id = ?`).all(user.id);
    return {
      scope: 'self',
      role: 'supplier',
      orders: orders.map((row) => ({ id: row.id, title: row.title, quantity: row.quantity, amountWan: row.amount_wan, status: row.status })),
      documents: count(db, 'SELECT COUNT(*) AS n FROM supplier_documents WHERE supplier_id = ?', user.id)
    };
  }
  if (user.role === 'sales') {
    const leads = db.prepare('SELECT status FROM leads WHERE org_id = ? AND assignee_id = ?').all(user.org_id, user.id);
    return {
      scope: 'assignment',
      role: 'sales',
      leads: tally(leads.map((row) => row.status)),
      customers: count(db, `SELECT COUNT(DISTINCT customer_id) AS n FROM leads
        WHERE org_id = ? AND assignee_id = ? AND customer_id IS NOT NULL`, user.org_id, user.id)
    };
  }
  if (user.role === 'reception') {
    return {
      scope: 'site',
      role: 'reception',
      newLeads: count(db, `SELECT COUNT(*) AS n FROM leads WHERE org_id = ? AND status = '新线索' AND assignee_id IS NULL`, user.org_id),
      viewings: tally(db.prepare('SELECT status FROM viewings WHERE org_id = ?').all(user.org_id).map((row) => row.status))
    };
  }
  if (user.role === 'admin' || user.role === 'gp') {
    return {
      scope: 'org',
      role: 'admin',
      orgId: user.org_id,
      customers: count(db, `SELECT COUNT(*) AS n FROM users WHERE org_id = ? AND role = 'client'`, user.org_id),
      leads: tally(db.prepare('SELECT status FROM leads WHERE org_id = ?').all(user.org_id).map((row) => row.status)),
      viewings: count(db, 'SELECT COUNT(*) AS n FROM viewings WHERE org_id = ?', user.org_id),
      demands: count(db, 'SELECT COUNT(*) AS n FROM demands WHERE org_id = ?', user.org_id),
      avgReview: db.prepare('SELECT ROUND(AVG(score), 2) AS n FROM reviews WHERE org_id = ?').get(user.org_id).n,
      listings: count(db, 'SELECT COUNT(*) AS n FROM listings WHERE org_id = ?', user.org_id),
      constructionLogs: count(db, 'SELECT COUNT(*) AS n FROM construction_logs WHERE org_id = ?', user.org_id),
      openMaterialOrders: count(db, `SELECT COUNT(*) AS n FROM material_orders WHERE org_id = ? AND status != '已完成'`, user.org_id),
      recentAudit: db.prepare(`SELECT action, summary, created_at FROM audit_events
        WHERE org_id = ? ORDER BY created_at DESC LIMIT 8`).all(user.org_id)
    };
  }
  return null;
}

function tally(statuses) {
  return statuses.reduce((bag, status) => {
    bag[status] = (bag[status] || 0) + 1;
    return bag;
  }, {});
}
