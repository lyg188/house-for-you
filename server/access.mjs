export function isAdmin(user) {
  return !!user && (user.role === 'admin' || user.role === 'gp');
}

export function isTeam(user) {
  return isAdmin(user) || user.role === 'sales' || user.role === 'reception';
}

export function assignedCustomerIds(db, user) {
  return db.prepare(`SELECT customer_id FROM leads
    WHERE org_id = ? AND assignee_id = ? AND customer_id IS NOT NULL`).all(user.org_id, user.id)
    .map((row) => row.customer_id);
}

export function canSeeCustomer(db, actor, customerId) {
  if (!actor || !customerId) return false;
  if (actor.role === 'client') return actor.id === customerId;
  if (actor.role === 'reception') return false;
  if (isAdmin(actor)) {
    const row = db.prepare(`SELECT id FROM users WHERE id = ? AND org_id = ? AND role = 'client'`).get(customerId, actor.org_id);
    return !!row;
  }
  if (actor.role === 'sales') return assignedCustomerIds(db, actor).includes(customerId);
  return false;
}

export function canSeeLead(db, actor, lead) {
  if (!actor || !lead || lead.org_id !== actor.org_id) return false;
  if (isAdmin(actor)) return true;
  if (actor.role === 'sales') return lead.assignee_id === actor.id;
  if (actor.role === 'reception') {
    if (lead.created_by === actor.id) return lead.status !== '已成交';
    return lead.status === '新线索' && !lead.assignee_id;
  }
  return false;
}
