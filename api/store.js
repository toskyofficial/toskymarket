import { loadStore, saveStore, hasCookie } from './_lib.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const admin = hasCookie(req, 'tsk_adm');
    const row = await loadStore();
    if (req.method === 'POST') {
      if (!admin) return res.status(401).json({ error: 'Sesi admin habis.' });
      const { value, version } = req.body || {};
      if (!value || !Array.isArray(value.products)) return res.status(400).json({ error: 'Data tidak valid' });
      if (!(await saveStore(value, Number(version)))) return res.status(409).json({ error: 'Data berubah (ada penjualan). Muat ulang halaman.' });
      return res.json({ version: Number(version) + 1 });
    }
    const value = row.value;
    if (!admin) {
      // Pengunjung hanya tahu jumlah stok, bukan isinya
      const hide = (x) => { x.stocks = (x.stocks || []).map(() => ''); };
      value.products.forEach((p) => { hide(p); (p.variants || []).forEach(hide); });
    }
    res.json({ value, version: row.version });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}
