import { db, hasCookie } from './_lib.js';
import { getConfig, ptero } from './_ptero.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!hasCookie(req, 'tsk_adm')) return res.status(401).json({ error: 'Sesi admin habis.' });
  try {
    const old = await getConfig();
    if (req.method === 'GET') {
      const { plta, ...safe } = old || {};
      return res.json({ ...safe, hasKey: !!plta }); // key tidak pernah dikirim balik
    }
    const b = req.body || {};
    const domain = new URL(String(b.domain).trim()).origin;
    if (!domain.startsWith('https://')) throw new Error('Domain harus https://');
    const plta = String(b.plta || '').trim() || (old?.domain === domain ? old.plta : '');
    if (!plta) throw new Error('Isi PLTA.');
    const cfg = { domain, plta, nest: Number(b.nest), egg: Number(b.egg), location: Number(b.location) };
    await ptero(cfg, `nests/${cfg.nest}/eggs/${cfg.egg}`); // tes koneksi
    await ptero(cfg, `locations/${cfg.location}`);
    if (old) await db('store_data?id=eq.2', { method: 'PATCH', body: JSON.stringify({ value: cfg }) });
    else await db('store_data', { method: 'POST', body: JSON.stringify({ id: 2, version: 1, value: cfg }) });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}
