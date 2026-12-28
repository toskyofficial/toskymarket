import { same, cookie, hasCookie } from './_lib.js';

export default async function handler(req, res) {
  if (req.method === 'DELETE') {
    res.setHeader('Set-Cookie', 'tsk_adm=; Path=/; Max-Age=0');
    return res.json({ ok: true });
  }
  if (req.method === 'GET') return res.json({ admin: hasCookie(req, 'tsk_adm'), trusted: hasCookie(req, 'tsk_dev') });
  const { ADMIN_USERNAME, ADMIN_KEY } = process.env;
  if (!ADMIN_USERNAME || !ADMIN_KEY || ADMIN_KEY.length < 12) return res.status(503).json({ error: 'Isi ADMIN_USERNAME dan ADMIN_KEY (min. 12 karakter) di Vercel.' });
  const { username = '', key = '' } = req.body || {};
  if (!same(username, ADMIN_USERNAME) || !(hasCookie(req, 'tsk_dev') || same(key, ADMIN_KEY))) {
    await new Promise((r) => setTimeout(r, 1500));
    return res.status(401).json({ error: 'Username atau kunci salah.' });
  }
  res.setHeader('Set-Cookie', [cookie('tsk_dev', 31536000), cookie('tsk_adm', 43200)]);
  res.json({ ok: true });
}
