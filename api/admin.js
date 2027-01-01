const crypto = require('node:crypto');
const { db, pg, ptero, enc, config, rateLimit, getIp } = require('./order.js').lib;
const E = process.env;
const sign = v => crypto.createHmac('sha256', E.ADMIN_KEY).update(v).digest('hex');
const same = (a, b) => crypto.timingSafeEqual(Buffer.from(sign(a)), Buffer.from(sign(b)));
const cookie = (v, age) => `adm=${v}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;
const upsert = async (key, value) => {
  const done = await db(`settings?key=eq.${key}`, 'PATCH', { value });
  if (!done.length) await db('settings', 'POST', { key, value });
};

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method !== 'POST') return res.status(405).end();
    if (!E.ADMIN_KEY || E.ADMIN_KEY.length < 16) throw new Error('ADMIN_KEY minimal 16 karakter');
    const b = req.body || {};
    if (b.action === 'login') {
      await rateLimit(`admin:${getIp(req)}`, 10, 15 * 60 * 1000);
      if (!same(String(b.key), E.ADMIN_KEY)) {
        await new Promise(r => setTimeout(r, 1500));
        return res.status(401).json({ error: 'Kunci salah' });
      }
      const exp = String(Date.now() + 28800000);
      res.setHeader('Set-Cookie', cookie(exp + '.' + sign(exp), 28800));
      return res.json({ ok: true });
    }
    const [, exp, mac] = /(?:^|; )adm=(\d+)\.([a-f0-9]+)/.exec(req.headers.cookie || '') || [];
    if (!exp || Number(exp) < Date.now() || !same(mac, sign(exp))) return res.status(401).json({ error: 'Silakan login' });
    const id = Number(b.id) || 0;

    if (b.action === 'logout') res.setHeader('Set-Cookie', cookie('', 0));
    else if (b.action === 'data') {
      const q = String(b.q || '').replace(/[^a-zA-Z0-9]/g, '');
      const [s, products, orders, vouchers, reviews] = await Promise.all([
        db('settings?key=eq.store'),
        db('products?active=is.true&order=id'),
        db(`orders?order=created.desc&limit=100${q ? `&id=ilike.*${q}*` : ''}&select=id,name,buyer,status,amount,locked_at`),
        db('vouchers?order=created.desc').catch(() => []),
        db('reviews?order=created.desc&limit=100').catch(() => [])
      ]);
      return res.json({
        store: s[0].value, orders, vouchers, reviews,
        products: products.map(p => ({ ...p, stock: p.stock.length }))
      });
    } else if (b.action === 'store') await upsert('store', b.store);
    else if (b.action === 'ptero') {
      const c = b.config;
      if (!/^https:\/\//.test(c.url) || !/^ptla_/.test(c.key)) throw new Error('Domain harus https dan key diawali ptla_');
      c.url = c.url.replace(/\/+$/, '');
      await ptero(c, `locations/${Number(c.location)}`);
      for (const egg of [c.node1, c.python, c.node2].filter(Boolean)) await ptero(c, `nests/${Number(c.nest)}/eggs/${Number(egg)}`);
      await upsert('ptero', { data: enc(c) });
    } else if (b.action === 'product') {
      const { type, name, category, description } = b.product;
      let variants = [];
      if (b.product.variants) {
        variants = typeof b.product.variants === 'string' ? JSON.parse(b.product.variants || '[]') : b.product.variants;
      }
      const row = {
        type: ['digital', 'panel', 'role'].includes(type) ? type : 'digital',
        name, category, description: String(description || ''),
        price: Number(b.product.price), ram: Number(b.product.ram) || 0, variants
      };
      await db(id ? `products?id=eq.${id}` : 'products', id ? 'PATCH' : 'POST', row);
    } else if (b.action === 'delete') await db(`products?id=eq.${id}`, 'PATCH', { active: false });
    else if (b.action === 'stock') {
      const lines = String(b.lines).split('\n').map(x => x.trim()).filter(Boolean);
      let ok = [];
      for (let i = 0; i < 5 && !ok.length; i++) {
        const [p] = await db(`products?id=eq.${id}&select=stock,version`);
        ok = await db(`products?id=eq.${id}&version=eq.${p.version}`, 'PATCH', { stock: p.stock.concat(lines), version: p.version + 1 });
      }
      if (!ok.length) throw new Error('Stok sedang berubah, coba lagi');
    } else if (b.action === 'voucher') {
      const v = b.voucher || {};
      const code = String(v.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
      if (!code) throw new Error('Kode voucher wajib diisi');
      const row = {
        code, type: v.type === 'percent' ? 'percent' : 'fixed',
        value: Math.max(1, Number(v.value) || 0), quota: Math.max(0, Number(v.quota) || 0),
        expires: v.expires ? new Date(v.expires).toISOString() : null, active: v.active !== false
      };
      const done = await db(`vouchers?code=eq.${encodeURIComponent(code)}`, 'PATCH', row);
      if (!done.length) await db('vouchers', 'POST', row);
    } else if (b.action === 'voucher_del') {
      await db(`vouchers?code=eq.${encodeURIComponent(String(b.code || ''))}`, 'DELETE');
    } else if (b.action === 'review_ok') {
      await db(`reviews?id=eq.${id}`, 'PATCH', { approved: !!b.approved });
    } else if (b.action === 'review_del') {
      await db(`reviews?id=eq.${id}`, 'DELETE');
    } else if (b.action === 'retry') {
      const oid = String(b.order).replace(/\W/g, '');
      const stale = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      await db(`orders?id=eq.${oid}&status=eq.FAILED`, 'PATCH', { status: 'PENDING', locked_at: null });
      await db(`orders?id=eq.${oid}&status=eq.PROCESSING&locked_at=lt.${stale}`, 'PATCH', { status: 'PENDING', locked_at: null });
    } else if (b.action === 'mutasi') return res.json(await pg('mutasi-user', { limit: 10 }));
    else throw new Error('Aksi tidak dikenal');
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message.replace(/apikey=[^&\s]+/g, 'apikey=***') });
  }
};
