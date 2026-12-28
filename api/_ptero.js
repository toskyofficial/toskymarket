import crypto from 'node:crypto';
import { db } from './_lib.js';

export async function getConfig() {
  const [row] = await db('store_data?id=eq.2');
  return row?.value || null;
}
export async function ptero(cfg, path, body) {
  const r = await fetch(`${cfg.domain}/api/application/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${cfg.plta}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.errors?.[0]?.detail || 'Panel menolak (' + r.status + ')');
  return d;
}
export async function checkBuyer(cfg, { user, email }) {
  if (!/^[a-z0-9][a-z0-9_.-]{1,22}[a-z0-9]$/.test(user)) throw new Error('Username 3-24 karakter: huruf kecil, angka, titik, strip.');
  for (const [field, val] of [['username', user], ['email', email]]) {
    const d = await ptero(cfg, `users?filter[${field}]=${encodeURIComponent(val)}`);
    if (d.data.some((x) => x.attributes[field].toLowerCase() === val)) throw new Error(`${field} sudah dipakai, ganti yang lain.`);
  }
}
export async function createServer(cfg, planId, { user, email, name }) {
  const password = crypto.randomBytes(9).toString('base64url');
  const gb = parseInt(planId, 10) || 0; // 0 = unlimited
  const egg = (await ptero(cfg, `nests/${cfg.nest}/eggs/${cfg.egg}?include=variables`)).attributes;
  const environment = {};
  egg.relationships.variables.data.forEach(({ attributes: v }) => { environment[v.env_variable] = v.default_value; });
  const u = (await ptero(cfg, 'users', { username: user, email, first_name: user, last_name: 'toskystore', password })).attributes;
  await ptero(cfg, 'servers', {
    name, user: u.id, egg: cfg.egg, docker_image: egg.docker_image, startup: egg.startup, environment,
    limits: { memory: gb * 1024, swap: 0, disk: gb * 1024, io: 500, cpu: gb * 40 },
    feature_limits: { databases: 1, backups: 1, allocations: 1 },
    deploy: { locations: [cfg.location], dedicated_ip: false, port_range: [] }
  });
  return ['Login: ' + cfg.domain, 'Username: ' + user, 'Email: ' + email, 'Password: ' + password, 'Server: ' + name];
}
