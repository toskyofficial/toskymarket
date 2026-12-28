import crypto from 'node:crypto';
import { db, loadStore, saveStore } from './_lib.js';
import { getConfig, checkBuyer, createServer } from './_ptero.js';

// FNZ Payment Gateway: https://fnzpay.fizzcloud.my.id/docs
async function gateway(path, body) {
  const key = (process.env.PG_API_KEY || '').trim();
  if (!key) throw new Error('PG_API_KEY belum diisi');
  const r = await fetch('https://fnzpay.fizzcloud.my.id/api/v1/transactions' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.status || !d.data) throw new Error(d.message || 'Gateway error ' + r.status);
  return d.data;
}
function pick(store, productId, varId) {
  if (String(productId).startsWith('panel:')) {
    const plan = store.plans.find((x) => x.id === productId.slice(6));
    return plan && { price: plan.price, title: 'Panel ' + plan.label, panel: true };
  }
  const p = store.products.find((x) => x.id === productId);
  if (!p) return null;
  if (!p.variants?.length) return { price: p.price, title: p.name, item: p };
  const v = p.variants.find((x) => x.id === varId);
  return v && { price: v.price, title: `${p.name} (${v.label})`, item: v };
}
// Ambil stok sekali saja setelah lunas
async function deliver(t) {
  for (let i = 0; i < 5; i++) {
    const row = await loadStore();
    const found = pick(row.value, t.product_id, t.var_id);
    if (!found?.item || (found.item.stocks || []).length < t.qty) return [];
    const codes = found.item.stocks.splice(0, t.qty);
    if (await saveStore(row.value, row.version)) return codes;
  }
  return [];
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const { action, productId, varId, qty, orderId } = req.body || {};
    if (action === 'create') {
      const n = Math.min(50, Math.max(1, parseInt(qty, 10) || 1));
      const found = pick((await loadStore()).value, productId, varId);
      if (!found) return res.status(404).json({ error: 'Produk tidak ditemukan' });
      if (found.item && (found.item.stocks || []).length < n) return res.status(400).json({ error: 'Stok tidak cukup, tersisa ' + (found.item.stocks || []).length + '.' });
      const amount = found.price * n; // harga dihitung server
      if (amount < 1000) return res.status(400).json({ error: 'Minimal pembayaran Rp1.000' });
      let panel = null;
      if (found.panel) {
        const cfg = await getConfig();
        if (!cfg) return res.status(503).json({ error: 'Panel belum diatur admin.' });
        const user = String(req.body.username || '').trim().toLowerCase();
        panel = { user, email: String(req.body.email || '').trim().toLowerCase() || `${user}@toskystore.id`, name: String(req.body.serverName || '').trim().slice(0, 40) || `${user}-server` };
        await checkBuyer(cfg, panel);
      }
      const id = 'TSK-' + crypto.randomUUID();
      const t = await gateway('', { nominal: amount, merchant_ref: id, keterangan: found.title });
      await db('trx', { method: 'POST', body: JSON.stringify({ order_id: id, idtrx: t.ref, product_id: productId, var_id: varId || null, qty: n, amount, title: `${found.title} x${n}`, ...(panel && { panel }) }) });
      return res.json({ orderId: id, amount: t.total, qris: t.qr_image });
    }
    const q = `trx?order_id=eq.${encodeURIComponent(orderId || '')}`;
    const [t] = await db(q);
    if (!t) return res.status(404).json({ error: 'Transaksi tidak ditemukan' });
    if (action === 'cancel') {
      // gateway tidak punya endpoint batal: cukup ditandai di toko
      if (t.status === 'PENDING') {
        await db(q + '&status=eq.PENDING', { method: 'PATCH', body: JSON.stringify({ status: 'CANCELLED' }) });
      }
      return res.json({ status: 'CANCELLED' });
    }
    if (t.status === 'PAID') return res.json({ status: 'PAID', title: t.title, amount: t.amount, codes: t.codes || [] });
    const g = await gateway('/' + encodeURIComponent(t.idtrx));
    if (g.status !== 'success') return res.json({ status: String(g.status).toUpperCase() });
    const claim = await db(q + '&status=neq.PAID', { method: 'PATCH', body: JSON.stringify({ status: 'PAID' }) });
    if (!claim.length) return res.json({ status: 'PROSES' });
    let codes = [];
    if (!String(t.product_id).startsWith('panel:')) codes = await deliver(t);
    else {
      // gagal membuat = codes kosong, pembeli diarahkan ke WA
      try { codes = await createServer(await getConfig(), t.product_id.slice(6), t.panel); } catch (e) { console.error(e.message); }
    }
    await db(q, { method: 'PATCH', body: JSON.stringify({ codes }) });
    res.json({ status: 'PAID', title: t.title, amount: t.amount, codes });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
}
