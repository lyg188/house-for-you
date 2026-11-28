import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';

/** 本地试点账号的已知密码。只用于演示，不是生产密钥。 */
export const DEMO_PASSWORDS = {
  '13800001111': 'Chen-138-hz',
  '13900002222': 'Zhang-139-hz',
  '13700003333': 'Wang-137-hz',
  '13800000000': 'Zhou-gp-hz',
  '13800000001': 'Sales-hz-01',
  '13800000002': 'Desk-hz-02',
  '13800000004': 'Lp-hz-04',
  '13800000005': 'Build-hz-05',
  '13800000006': 'Supply-hz-06',
  '13600006666': 'Lin-136-nb',
  '13600000000': 'Chen-gp-nb',
  '13600000005': 'Build-nb-05',
  '13600000006': 'Supply-nb-06'
};

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(String(password), salt, 32).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !String(stored).startsWith('scrypt$')) return false;
  const parts = String(stored).split('$');
  if (parts.length !== 3) return false;
  const salt = parts[1];
  const expected = Buffer.from(parts[2], 'hex');
  const actual = scryptSync(String(password), salt, 32);
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

export function passwordError(password) {
  const value = String(password || '');
  if (value.length < 8 || value.length > 64) return '密码需要 8 到 64 位';
  if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) return '密码需要同时包含字母和数字';
  return '';
}
