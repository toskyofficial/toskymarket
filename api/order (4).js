import crypto from 'node:crypto';
import https from 'node:https';
import { db, loadStore, saveStore } from './_lib.js';
import { getConfig, checkBuyer, createServer } from './_ptero.js';

// Malawali / Hero Payment Gateway
const PG_BASE = 'https://pay.malawalipayment.web.id/payment';
const getPgKey = () => (process.env.PG_API_KEY || 'HERO5TU1').trim();

// Pakai node:https agar tidak bentrok dengan undici/fetch di Vercel
function httpsGetJson(urlString, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      urlString,
      {
        timeout: timeoutMs,
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        }
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          let json = {};
          try {
            json = JSON.parse(body);
          } catch {
            return reject(new Error(`Non-JSON response (HTTP ${res.statusCode}): ${body.slice(0, 120)}`));
          }
          resolve({ statusCode: res.statusCode, data: json });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Timeout setelah ${timeoutMs}ms ke server payment gateway`));
    });

    req.on('error', (err) => {
      const code = err.code ? `[${err.code}] ` : '';
      reject(new Error(`${code}${err.message}`));
    });
  });
}

async function gateway(endpoint, params = {}) {
  const key = getPgKey();
  if (!key) throw new Error('PG_API_KEY belum diisi');
  const url = new URL(`${PG_BASE}/${endpoint}`);
  url.searchParams.set('apikey', key);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      url.searchParams.set(k, String(v));
    }
  }
  const { statusCode, data: d } = await httpsGetJson(url.toString(), 15000);
  if (statusCode < 200 || statusCode >= 300 || d.status === false || d.success === false) {
    throw new Error(d.message || d.error || `Gateway error ${statusCode}`);
  }
  return d.result || d.data || d;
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
      if (found.item && (found.item.stocks || []).length < n) {
        return res.status(400).json({ error: 'Stok tidak cukup, tersisa ' + (found.item.stocks || []).length + '.' });
      }
      const amount = found.price * n; // harga dihitung server
      if (amount < 1000) return res.status(400).json({ error: 'Minimal pembayaran Rp1.000' });

      let panel = null;
      if (found.panel) {
        const cfg = await getConfig();
        if (!cfg) return res.status(503).json({ error: 'Panel belum diatur admin.' });
        const user = String(req.body.username || '').trim().toLowerCase();
        panel = {
          user,
          email: String(req.body.email || '').trim().toLowerCase() || `${user}@toskystore.id`,
          name: String(req.body.serverName || '').trim().slice(0, 40) || `${user}-server`
        };
        await checkBuyer(cfg, panel);
      }

      const id = 'TSK-' + crypto.randomUUID();
      const t = await gateway('create', { amount });
      const idtrx = t.idtrx || t.ref || t.id || t.trx_id || id;
      const total = t.amount_to_pay || t.total || t.amount || t.amount_requested || amount;
      const qris = t.qris_url || t.qr_image || t.qris || t.qr || t.image || t.url;

      await db('trx', {
        method: 'POST',
        body: JSON.stringify({
          order_id: id,
          idtrx,
          product_id: productId,
          var_id: varId || null,
          qty: n,
          amount,
          title: `${found.title} x${n}`,
          ...(panel && { panel })
        })
      });

      return res.json({ orderId: id, amount: total, qris });
    }

    const q = `trx?order_id=eq.${encodeURIComponent(orderId || '')}`;
    const [t] = await db(q);
    if (!t) return res.status(404).json({ error: 'Transaksi tidak ditemukan' });

    if (action === 'cancel') {
      if (t.status === 'PENDING') {
        try {
          if (t.idtrx) await gateway('delete', { idtrx: t.idtrx });
        } catch (e) {
          console.error('Gagal hapus di gateway:', e.message);
        }
        await db(q + '&status=eq.PENDING', { method: 'PATCH', body: JSON.stringify({ status: 'CANCELLED' }) });
      }
      return res.json({ status: 'CANCELLED' });
    }

    if (t.status === 'PAID') {
      return res.json({ status: 'PAID', title: t.title, amount: t.amount, codes: t.codes || [] });
    }

    const g = await gateway('check', { idtrx: t.idtrx });
    const rawStatus = String(g.payment_status || g.status || '').toLowerCase();
    const isPaid = ['success', 'paid', 'lunas', 'settled', 'completed', 'berhasil'].includes(rawStatus);

    if (!isPaid) return res.json({ status: rawStatus.toUpperCase() || 'PENDING' });

    const claim = await db(q + '&status=neq.PAID', { method: 'PATCH', body: JSON.stringify({ status: 'PAID' }) });
    if (!claim.length) return res.json({ status: 'PROSES' });

    let codes = [];
    if (!String(t.product_id).startsWith('panel:')) {
      codes = await deliver(t);
    } else {
      // gagal membuat = codes kosong, pembeli diarahkan ke WA
      try {
        codes = await createServer(await getConfig(), t.product_id.slice(6), t.panel);
      } catch (e) {
        console.error(e.message);
      }
    }

    await db(q, { method: 'PATCH', body: JSON.stringify({ codes }) });
    res.json({ status: 'PAID', title: t.title, amount: t.amount, codes });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
}
