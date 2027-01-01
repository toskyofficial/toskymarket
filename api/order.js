const https = require('node:https');
const crypto = require('node:crypto');
const E = process.env;
const PG = E.PG_BASE_URL || 'https://pay.malawalipayment.web.id/payment';

function http(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...headers } }, res => {
      let s = '';
      res.on('data', c => (s += c));
      res.on('end', () => {
        if (res.statusCode >= 300) return reject(new Error('HTTP ' + res.statusCode + ' ' + s.slice(0, 150)));
        try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error('Respons bukan JSON')); }
      });
    });
    req.setTimeout(15000, () => req.destroy(new Error('ETIMEDOUT')));
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

const db = (path, method, body) => http(E.SUPABASE_URL + '/rest/v1/' + path, {
  method, body,
  headers: {
    apikey: E.SUPABASE_SECRET_KEY, Prefer: 'return=representation',
    ...(E.SUPABASE_SECRET_KEY.startsWith('eyJ') && { Authorization: 'Bearer ' + E.SUPABASE_SECRET_KEY })
  }
});

const pg = (act, q) => http(`${PG}/${act}?${new URLSearchParams({ apikey: E.PG_API_KEY, ...q })}`);
const secret = () => crypto.createHash('sha256').update(E.ENCRYPTION_KEY || '').digest();
function enc(v) {
  if (!E.ENCRYPTION_KEY) throw new Error('ENCRYPTION_KEY belum diisi');
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', secret(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(v)), c.final()]);
  return [iv, c.getAuthTag(), data].map(x => x.toString('base64')).join('.');
}
function dec(s) {
  const [iv, tag, data] = s.split('.').map(x => Buffer.from(x, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', secret(), iv, { authTagLength: 16 });
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(data), d.final()]));
}

async function config() {
  const [row] = await db('settings?key=eq.ptero');
  return row ? dec(row.value.data) : { url: E.PTERO_URL, key: E.PTERO_KEY, nest: E.PTERO_NEST, node1: E.PTERO_EGG, location: E.PTERO_LOCATION };
}

const ptero = (C, path, body) => http(C.url.replace(/\/$/, '') + '/api/application/' + path, {
  method: body ? 'POST' : 'GET', body, headers: { Authorization: 'Bearer ' + C.key }
});

// Rate limiter berbasis Supabase (tahan cold start serverless)
function getIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
}
async function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const [row] = await db(`rate_limits?key=eq.${encodeURIComponent(key)}`);
  if (!row || new Date(row.reset_at).getTime() <= now) {
    const reset_at = new Date(now + windowMs).toISOString();
    if (!row) await db('rate_limits', 'POST', { key, count: 1, reset_at }).catch(() => {});
    else await db(`rate_limits?key=eq.${encodeURIComponent(key)}`, 'PATCH', { count: 1, reset_at });
    return;
  }
  if (row.count >= max) throw new Error('Terlalu banyak percobaan. Coba beberapa saat lagi.');
  await db(`rate_limits?key=eq.${encodeURIComponent(key)}`, 'PATCH', { count: row.count + 1 });
}

async function createPanel(o, ram) {
  const C = await config(), eggId = C[o.egg || 'node1'];
  if (!eggId) throw new Error('Egg belum diatur');
  const egg = (await ptero(C, `nests/${C.nest}/eggs/${eggId}?include=variables`)).attributes;
  const password = crypto.randomBytes(9).toString('base64url');
  const username = o.buyer + crypto.randomBytes(2).toString('hex');
  const user = (await ptero(C, 'users', { username, password, email: o.email || username + '@buyer.local', first_name: o.buyer, last_name: 'Panel' })).attributes;
  await ptero(C, 'servers', {
    name: o.server, user: user.id, egg: Number(eggId), docker_image: egg.docker_image, startup: egg.startup,
    environment: Object.fromEntries(egg.relationships.variables.data.map(v => [v.attributes.env_variable, v.attributes.default_value])),
    limits: { memory: ram, swap: 0, disk: ram, io: 500, cpu: Math.round(ram / 1024 * 40) },
    feature_limits: { databases: 1, backups: 1, allocations: 1 },
    deploy: { locations: [Number(C.location)], dedicated_ip: false, port_range: [] }
  });
  return `Panel: ${C.url}\nUsername: ${username}\nPassword: ${password}`;
}

async function claimStock(id) {
  for (let i = 0; i < 5; i++) {
    const [p] = await db(`products?id=eq.${id}&select=stock,version`);
    if (!p.stock.length) break;
    const [item, ...rest] = p.stock;
    const ok = await db(`products?id=eq.${id}&version=eq.${p.version}`, 'PATCH', { stock: rest, version: p.version + 1 });
    if (ok.length) return item;
  }
  throw new Error('Stok habis');
}

async function applyVoucher(code, basePrice) {
  const c = String(code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  if (!c) return { code: '', discount: 0, final: basePrice };
  for (let i = 0; i < 4; i++) {
    const [v] = await db(`vouchers?code=eq.${encodeURIComponent(c)}&active=is.true`);
    if (!v) throw new Error('Voucher tidak ditemukan atau nonaktif');
    if (v.expires && new Date(v.expires).getTime() < Date.now()) throw new Error('Voucher sudah kedaluwarsa');
    if (v.quota > 0 && v.used >= v.quota) throw new Error('Kuota voucher habis');
    const discount = v.type === 'percent' ? Math.floor(basePrice * v.value / 100) : v.value;
    const final = Math.max(1000, basePrice - discount);
    const locked = await db(`vouchers?code=eq.${encodeURIComponent(c)}&used=eq.${v.used}`, 'PATCH', { used: v.used + 1 });
    if (locked.length) return { code: c, discount: basePrice - final, final };
  }
  throw new Error('Voucher sedang digunakan, coba lagi');
}

async function releaseVoucher(code) {
  if (!code) return;
  const [v] = await db(`vouchers?code=eq.${encodeURIComponent(code)}`);
  if (v && v.used > 0) await db(`vouchers?code=eq.${encodeURIComponent(code)}&used=eq.${v.used}`, 'PATCH', { used: v.used - 1 });
}

async function deliver(o, allowStale = false) {
  const nowIso = new Date().toISOString();
  let lock;
  if (allowStale && o.status === 'PROCESSING') {
    const staleBefore = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    [lock] = await db(`orders?id=eq.${o.id}&status=eq.PROCESSING&locked_at=lt.${staleBefore}`, 'PATCH', { locked_at: nowIso });
  } else {
    [lock] = await db(`orders?id=eq.${o.id}&status=eq.PENDING`, 'PATCH', { status: 'PROCESSING', locked_at: nowIso });
  }
  if (!lock) return (await db(`orders?id=eq.${o.id}`))[0];
  let status = 'PAID', result;
  try {
    const [p] = await db(`products?id=eq.${o.product_id}&select=ram,variants`);
    let ram = p?.ram || 0;
    if (o.variant && Array.isArray(p?.variants)) {
      const vr = p.variants.find(x => x.name === o.variant);
      if (vr && vr.ram !== undefined) ram = Number(vr.ram) || 0;
    }
    result = o.type === 'digital' ? await claimStock(o.product_id)
      : o.type === 'panel' ? await createPanel(o, ram)
      : `Role kamu aktif untuk nama ${o.buyer}`;
  } catch (e) {
    console.error(o.id, e.message);
    status = 'FAILED';
    result = 'Pembayaran diterima, tetapi pengiriman gagal. Hubungi admin.';
  }
  return (await db(`orders?id=eq.${o.id}`, 'PATCH', { status, result }))[0];
}

const view = o => ({
  id: o.id, name: o.name, variant: o.variant || '', status: o.status,
  amount: o.amount, discount: o.discount || 0, voucher_code: o.voucher_code || '',
  qris: o.qris, expires: o.expires, result: o.result
});

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const [s] = await db('settings?key=eq.store');
    const store = { ...s.value, wa: s.value.wa || E.WA_NUMBER || '' };
    if (req.method === 'GET') {
      const [products, roles, reviews] = await Promise.all([
        db('products?active=is.true&order=id'),
        db('orders?type=eq.role&status=eq.PAID&select=buyer,name&order=created.desc&limit=50'),
        db('reviews?approved=is.true&select=product_id,buyer,rating,comment,created&order=created.desc&limit=100').catch(() => [])
      ]);
      return res.json({
        store, roles, reviews,
        products: products.map(({ stock, version, ...p }) => ({
          ...p, stock: p.type === 'digital' ? stock.length : null,
          variants: Array.isArray(p.variants) ? p.variants : []
        }))
      });
    }
    if (req.method !== 'POST') return res.status(405).end();
    const b = req.body || {};

    if (b.action === 'create') {
      await rateLimit(`order:${getIp(req)}`, 60, 5 * 60 * 1000);
      if (store.maintenance) throw new Error(store.message);
      const [p] = await db(`products?id=eq.${Number(b.product)}&active=is.true`);
      if (!p) throw new Error('Produk tidak ditemukan');
      if (p.type === 'digital' && !p.stock.length) throw new Error('Stok habis');
      const buyer = String(b.buyer || '').toLowerCase();
      if (!/^[a-z0-9]{3,20}$/.test(buyer)) throw new Error('Username 3-20 huruf atau angka');

      let basePrice = p.price, variantName = '';
      if (b.variant && Array.isArray(p.variants) && p.variants.length) {
        const vr = p.variants.find(x => x.name === b.variant);
        if (!vr) throw new Error('Varian tidak ditemukan');
        basePrice = Number(vr.price);
        variantName = vr.name;
      }

      const v = await applyVoucher(b.voucher, basePrice);
      const d = (await pg('create', { amount: v.final })).result;
      if (!d?.idtrx) {
        await releaseVoucher(v.code);
        throw new Error('Gateway tidak mengembalikan transaksi');
      }
      const [o] = await db('orders', 'POST', {
        id: 'TS' + crypto.randomBytes(12).toString('hex'), product_id: p.id, type: p.type,
        name: variantName ? `${p.name} (${variantName})` : p.name, variant: variantName, buyer,
        voucher_code: v.code, discount: v.discount,
        egg: ['node1', 'python', 'node2'].includes(b.egg) ? b.egg : 'node1',
        email: String(b.email || '').slice(0, 100), server: String(b.server || buyer).slice(0, 40),
        idtrx: d.idtrx, amount: d.amount_to_pay, qris: d.qris_url, expires: new Date(Date.now() + 300000).toISOString()
      });
      return res.json(view(o));
    }

    if (b.action === 'review') {
      if (!/^TS[a-f0-9]{24}$/.test(b.id)) throw new Error('ID order tidak valid');
      const [o] = await db(`orders?id=eq.${b.id}`);
      if (!o || o.status !== 'PAID') throw new Error('Ulasan hanya untuk order PAID');
      const rating = Math.min(5, Math.max(1, parseInt(b.rating, 10) || 5));
      const comment = String(b.comment || '').trim().slice(0, 300);
      if (comment.length < 3) throw new Error('Ulasan minimal 3 karakter');
      await db('reviews', 'POST', { order_id: o.id, product_id: o.product_id, buyer: o.buyer, rating, comment, approved: false });
      return res.json({ ok: true });
    }

    if (!/^TS[a-f0-9]{24}$/.test(b.id)) throw new Error('ID order tidak valid');
    let [o] = await db(`orders?id=eq.${b.id}`);
    if (!o) throw new Error('Order tidak ditemukan');
    if (o.status === 'PENDING') {
      const r = (await pg('check', { idtrx: o.idtrx })).result || {};
      const paid = /^(success|paid|lunas|settled|completed|berhasil)$/i.test(r.payment_status || r.status || '');
      if (paid) o = await deliver(o);
      else if (b.action === 'cancel') {
        await pg('delete', { idtrx: o.idtrx });
        [o] = await db(`orders?id=eq.${o.id}&status=eq.PENDING`, 'PATCH', { status: 'CANCELLED' });
        await releaseVoucher(o.voucher_code);
      }
    } else if (o.status === 'PROCESSING' && o.locked_at && Date.now() - new Date(o.locked_at).getTime() > 5 * 60 * 1000) {
      o = await deliver(o, true);
    }
    res.json(view(o));
  } catch (e) {
    res.status(400).json({ error: e.message.replace(/apikey=[^&\s]+/g, 'apikey=***') });
  }
};

module.exports.lib = { db, pg, ptero, enc, config, rateLimit, getIp };
