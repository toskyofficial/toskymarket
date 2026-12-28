import crypto from 'node:crypto';
import seed from './_seed.js';

const env = process.env;
export async function db(path, opt = {}) {
  const key = env.SUPABASE_SECRET_KEY;
  if (!env.SUPABASE_URL || !key) throw new Error('Env Supabase belum diisi');
  const headers = { apikey: key, 'Content-Type': 'application/json', Prefer: 'return=representation' };
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, { ...opt, headers });
  if (!r.ok) throw new Error('Database error ' + r.status);
  return r.json();
}
export async function loadStore() {
  let [row] = await db('store_data?id=eq.1');
  if (!row) [row] = await db('store_data', { method: 'POST', body: JSON.stringify({ id: 1, version: 1, value: seed }) });
  return row;
}
// Simpan hanya jika belum diubah orang lain (cegah stok terjual dua kali)
export async function saveStore(value, version) {
  const rows = await db(`store_data?id=eq.1&version=eq.${version}`, { method: 'PATCH', body: JSON.stringify({ value, version: version + 1 }) });
  return rows.length > 0;
}
const hmac = (s) => crypto.createHmac('sha256', env.ADMIN_KEY).update(s).digest('hex');
export const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
export function cookie(name, seconds) {
  const exp = Date.now() + seconds * 1000;
  return `${name}=${exp}.${hmac(name + exp)}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Strict`;
}
export function hasCookie(req, name) {
  if (!env.ADMIN_KEY) return false;
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|; )${name}=(\\d+)\\.([a-f0-9]+)`));
  return !!m && Number(m[1]) > Date.now() && same(m[2], hmac(name + m[1]));
}
