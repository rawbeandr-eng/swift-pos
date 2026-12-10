const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const bwipjs = require('bwip-js');
const db = require('./db');
const { all, get, run, tx } = db;
const { auth, sign, permsFor } = require('./auth');
const { buildReceipt, printNetwork } = require('./receipt');
const { carts, regId } = require('./realtime');

const r2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const fail = (status, message) => Object.assign(new Error(message), { status, expose: true });
// Wrap handlers: returned values are sent as JSON, thrown/rejected errors go to the error handler.
const h = fn => (req, res, next) => {
  try {
    Promise.resolve(fn(req, res)).then(v => { if (v !== undefined && !res.headersSent) res.json(v); }).catch(next);
  } catch (e) { next(e); }
};
const lanUrls = port => Object.values(os.networkInterfaces()).flat()
  .filter(i => i && i.family === 'IPv4' && !i.internal).map(i => `http://${i.address}:${port}`);

// Simple brute-force guard for passwords and PINs: 5 misses per IP -> 60 s lockout.
const attempts = new Map();
const guard = ip => { const a = attempts.get(ip); if (a?.until > Date.now()) throw fail(429, 'Too many failed attempts. Wait a minute and try again.'); };
const miss = ip => { const a = attempts.get(ip) || { n: 0 }; if (++a.n >= 5) { a.until = Date.now() + 60000; a.n = 0; } attempts.set(ip, a); };

function range(q) {
  const start = new Date(); start.setHours(0, 0, 0, 0);
  return { from: q.from || start.toISOString(), to: q.to || new Date(Date.now() + 864e5).toISOString() };
}

const upload = multer({
  storage: multer.diskStorage({
    destination: db.UPLOAD_DIR,
    filename: (req, f, cb) => cb(null, crypto.randomBytes(8).toString('hex') + path.extname(f.originalname).toLowerCase()),
  }),
  limits: { fileSize: 60 * 1024 * 1024 },
  fileFilter: (req, f, cb) => cb(null, /^(image|video)\//.test(f.mimetype)),
});

const publicUser = u => ({ id: u.id, name: u.name, username: u.username, role: u.role, permissions: permsFor(u.role), mustChange: !!u.must_change });
function loadSale(id) {
  const sale = get('SELECT * FROM sales WHERE id=?', [id]);
  if (!sale) throw fail(404, 'Sale not found.');
  return { sale, items: all('SELECT * FROM sale_items WHERE sale_id=? ORDER BY id', [id]) };
}
function validPin(pin) { if (!/^\d{4,8}$/.test(String(pin))) throw fail(400, 'PIN must be 4 to 8 digits.'); return db.hashPin(pin); }
function weekKey(iso) { const d = new Date(iso); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d.toDateString(); }

module.exports = function routes(io) {
  const api = express.Router();

  // ---------- Public (no sign-in) ----------
  api.get('/public/display', h(() => {
    const s = db.getSettings();
    return {
      settings: { store_name: s.store_name, currency: s.currency, display_welcome: s.display_welcome, display_thanks: s.display_thanks, slide_seconds: s.slide_seconds, receipt_logo: s.receipt_logo },
      media: all('SELECT id, filename, mime, duration FROM media WHERE active=1 ORDER BY sort, id'),
    };
  }));
  api.get('/public/info', h(req => ({ store: db.getSetting('store_name'), urls: lanUrls(req.socket.localPort) })));
  api.get('/barcode', h(async (req, res) => {
    const text = String(req.query.text || '').slice(0, 120);
    if (!text) throw fail(400, 'Missing text.');
    const qr = req.query.type !== 'code128';
    const png = await bwipjs.toBuffer(qr ? { bcid: 'qrcode', text, scale: 4 } : { bcid: 'code128', text, scale: 2, height: 10, includetext: false });
    res.type('png').set('Cache-Control', 'max-age=86400').send(png);
  }));

  // ---------- Auth ----------
  api.post('/auth/login', h(req => {
    guard(req.ip);
    const u = get('SELECT * FROM users WHERE username=? AND active=1', [String(req.body.username || '').trim().toLowerCase()]);
    if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) { miss(req.ip); throw fail(401, 'Username or password is incorrect.'); }
    attempts.delete(req.ip);
    return { token: sign(u), user: publicUser(u) };
  }));
  api.get('/auth/me', auth(), h(req => publicUser(get('SELECT * FROM users WHERE id=?', [req.user.id]))));
  api.post('/auth/password', auth(), h(req => {
    const u = get('SELECT * FROM users WHERE id=?', [req.user.id]);
    const { current = '', next = '' } = req.body;
    if (!bcrypt.compareSync(String(current), u.password_hash)) throw fail(400, 'Current password is incorrect.');
    if (String(next).length < 6) throw fail(400, 'New password must be at least 6 characters.');
    run('UPDATE users SET password_hash=?, must_change=0 WHERE id=?', [bcrypt.hashSync(String(next), 10), u.id]);
    return { ok: true };
  }));

  // ---------- Products ----------
  api.get('/products', auth('pos', 'products'), h(req =>
    all(`SELECT * FROM products ${req.query.all ? '' : 'WHERE active=1'} ORDER BY category, name`)));
  const productFields = b => [String(b.name || '').trim(), String(b.sku || '').trim() || null, String(b.category || 'General').trim(),
    r2(b.price), r2(b.cost || 0), Number(b.stock) || 0, Number(b.low_stock ?? 5), b.taxable === false || b.taxable === 0 || b.taxable === '0' ? 0 : 1,
    String(b.emoji || '📦').slice(0, 8), b.active === false || b.active === 0 || b.active === '0' ? 0 : 1];
  api.post('/products', auth('products'), h(req => {
    const f = productFields(req.body);
    if (!f[0]) throw fail(400, 'Product name is required.');
    const { id } = run('INSERT INTO products(name,sku,category,price,cost,stock,low_stock,taxable,emoji,active) VALUES(?,?,?,?,?,?,?,?,?,?)', f);
    return get('SELECT * FROM products WHERE id=?', [id]);
  }));
  api.post('/products/import', auth('products'), h(req => {
    const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
    let added = 0, updated = 0;
    tx(() => rows.forEach(r => {
      const f = productFields(r);
      if (!f[0]) return;
      const existing = f[1] && get('SELECT id FROM products WHERE sku=?', [f[1]]);
      if (existing) { run('UPDATE products SET name=?,category=?,price=?,stock=? WHERE id=?', [f[0], f[2], f[3], f[5], existing.id]); updated++; }
      else { run('INSERT INTO products(name,sku,category,price,cost,stock,low_stock,taxable,emoji,active) VALUES(?,?,?,?,?,?,?,?,?,?)', f); added++; }
    }));
    return { added, updated };
  }));
  api.put('/products/:id', auth('products'), h(req => {
    const cur = get('SELECT * FROM products WHERE id=?', [req.params.id]);
    if (!cur) throw fail(404, 'Product not found.');
    const f = productFields({ ...cur, ...req.body });
    run('UPDATE products SET name=?,sku=?,category=?,price=?,cost=?,stock=?,low_stock=?,taxable=?,emoji=?,active=? WHERE id=?', [...f, cur.id]);
    return get('SELECT * FROM products WHERE id=?', [cur.id]);
  }));
  api.delete('/products/:id', auth('products'), h(req => { run('DELETE FROM products WHERE id=?', [req.params.id]); return { ok: true }; }));

  // ---------- Sales ----------
  api.post('/sales', auth('pos'), h(req => {
    const { items = [], discount = {}, method = 'cash', tendered, note = '' } = req.body;
    const register = regId(req.body.register);
    if (!Array.isArray(items) || !items.length) throw fail(400, 'Add at least one item.');
    if (!['cash', 'card', 'mobile', 'other'].includes(method)) throw fail(400, 'Choose a payment method.');
    const s = db.getSettings();

    const id = tx(() => {
      // Prices always come from the database, never from the client.
      const lines = items.map(it => {
        const qty = Number(it.qty);
        if (!(qty > 0)) throw fail(400, 'Quantities must be greater than zero.');
        if (it.product_id) {
          const p = get('SELECT * FROM products WHERE id=? AND active=1', [it.product_id]);
          if (!p) throw fail(400, 'An item in the cart is no longer for sale. Remove it and try again.');
          return { product_id: p.id, name: p.name, sku: p.sku, qty, price: p.price, taxable: p.taxable };
        }
        const price = r2(it.price);
        if (!(price > 0)) throw fail(400, 'Custom items need a price above zero.');
        return { product_id: null, name: String(it.name || 'Custom item').slice(0, 80), sku: '', qty, price, taxable: 1 };
      });
      lines.forEach(l => { l.line_total = r2(l.qty * l.price); });
      const subtotal = r2(lines.reduce((a, l) => a + l.line_total, 0));
      const dv = Number(discount.value) || 0;
      const disc = r2(Math.min(Math.max(discount.type === 'fixed' ? dv : subtotal * dv / 100, 0), subtotal));
      const taxable = lines.filter(l => l.taxable).reduce((a, l) => a + l.line_total, 0);
      const tax = r2(taxable * (subtotal ? 1 - disc / subtotal : 0) * (Number(s.tax_rate) || 0) / 100);
      const total = r2(subtotal - disc + tax);
      const paid = method === 'cash' ? r2(tendered ?? total) : total;
      if (paid < total) throw fail(400, 'Cash tendered is less than the total.');

      const sale = run(`INSERT INTO sales(user_id,cashier,register_id,subtotal,discount,tax,total,method,tendered,change_due,note,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, [req.user.id, req.user.name, register, subtotal, disc, tax, total, method, paid, r2(paid - total), String(note).slice(0, 200), new Date().toISOString()]);
      run('UPDATE sales SET receipt_no=? WHERE id=?', ['R' + String(sale.id).padStart(6, '0'), sale.id]);
      lines.forEach(l => {
        run('INSERT INTO sale_items(sale_id,product_id,name,sku,qty,price,line_total,taxable) VALUES(?,?,?,?,?,?,?,?)',
          [sale.id, l.product_id, l.name, l.sku, l.qty, l.price, l.line_total, l.taxable]);
        if (l.product_id) run('UPDATE products SET stock=stock-? WHERE id=?', [l.qty, l.product_id]);
      });
      return sale.id;
    });

    const out = loadSale(id);
    carts.set(register, { items: [] });
    io.to('display:' + register).emit('sale:complete', { total: out.sale.total, tendered: out.sale.tendered, change: out.sale.change_due, method });
    io.to('admin').emit('sale:new', out.sale);
    if (s.printer_ip && s.auto_print === '1') printNetwork(buildReceipt(out.sale, out.items, s), s.printer_ip, s.printer_port).catch(e => console.warn(e.message));
    return out;
  }));
  api.get('/sales', auth('sales', 'reports'), h(req => {
    const { from, to } = range(req.query);
    return all('SELECT * FROM sales WHERE created_at>=? AND created_at<? ORDER BY id DESC LIMIT ?', [from, to, Math.min(Number(req.query.limit) || 500, 5000)]);
  }));
  api.get('/sales/:id', auth('pos', 'sales', 'reports'), h(req => loadSale(req.params.id)));
  api.post('/sales/:id/void', auth('sales'), h(req => {
    const { sale, items } = loadSale(req.params.id);
    if (sale.status !== 'completed') throw fail(409, 'This sale is already void.');
    tx(() => {
      items.forEach(i => { if (i.product_id) run('UPDATE products SET stock=stock+? WHERE id=?', [i.qty, i.product_id]); });
      run("UPDATE sales SET status='void' WHERE id=?", [sale.id]);
    });
    return loadSale(sale.id);
  }));
  api.post('/sales/:id/print', auth('pos', 'sales'), h(async req => {
    const s = db.getSettings();
    if (!s.printer_ip) throw fail(400, 'Add a network printer IP in Settings → Printing first.');
    const { sale, items } = loadSale(req.params.id);
    await printNetwork(buildReceipt(sale, items, s), s.printer_ip, s.printer_port);
    return { ok: true };
  }));
  api.get('/sales/:id/escpos', auth('pos', 'sales'), h((req, res) => {
    const { sale, items } = loadSale(req.params.id);
    res.type('application/octet-stream').attachment(`${sale.receipt_no}.bin`).send(buildReceipt(sale, items, db.getSettings()));
  }));

  // ---------- Reports ----------
  api.get('/reports/summary', auth('reports'), h(req => {
    const { from, to } = range(req.query), p = [from, to];
    const w = "status='completed' AND created_at>=? AND created_at<?";
    return {
      totals: get(`SELECT COUNT(*) count, COALESCE(SUM(total),0) total, COALESCE(SUM(tax),0) tax, COALESCE(SUM(discount),0) discount FROM sales WHERE ${w}`, p),
      byMethod: all(`SELECT method, COUNT(*) count, SUM(total) total FROM sales WHERE ${w} GROUP BY method ORDER BY total DESC`, p),
      byCashier: all(`SELECT cashier, COUNT(*) count, SUM(total) total FROM sales WHERE ${w} GROUP BY cashier ORDER BY total DESC`, p),
      top: all(`SELECT i.name, SUM(i.qty) qty, SUM(i.line_total) revenue FROM sale_items i JOIN sales s ON s.id=i.sale_id
                WHERE s.status='completed' AND s.created_at>=? AND s.created_at<? GROUP BY i.name ORDER BY revenue DESC LIMIT 10`, p),
      lowStock: all('SELECT id, name, emoji, stock, low_stock FROM products WHERE active=1 AND stock<=low_stock ORDER BY stock LIMIT 25'),
    };
  }));

  // ---------- Users & roles ----------
  api.get('/users', auth('users', 'timeclock'), h(() =>
    all('SELECT id,name,username,role,hourly_rate,active,must_change,(pin_hash IS NOT NULL) has_pin,created_at FROM users ORDER BY active DESC, name')));
  api.post('/users', auth('users'), h(req => {
    const b = req.body, username = String(b.username || '').trim().toLowerCase();
    if (!b.name || !username) throw fail(400, 'Name and username are required.');
    if (String(b.password || '').length < 6) throw fail(400, 'Password must be at least 6 characters.');
    if (!get('SELECT name FROM roles WHERE name=?', [b.role])) throw fail(400, 'Choose a valid role.');
    const { id } = run('INSERT INTO users(name,username,password_hash,pin_hash,role,hourly_rate,must_change) VALUES(?,?,?,?,?,?,1)',
      [String(b.name).trim(), username, bcrypt.hashSync(String(b.password), 10), b.pin ? validPin(b.pin) : null, b.role, r2(b.hourly_rate || 0)]);
    return { id };
  }));
  api.put('/users/:id', auth('users'), h(req => {
    const u = get('SELECT * FROM users WHERE id=?', [req.params.id]);
    if (!u) throw fail(404, 'Employee not found.');
    const b = req.body, self = u.id === req.user.id;
    const role = b.role ?? u.role, active = b.active === undefined ? u.active : (b.active && b.active !== '0' ? 1 : 0);
    if (!get('SELECT name FROM roles WHERE name=?', [role])) throw fail(400, 'Choose a valid role.');
    if (self && (!active || !permsFor(role).includes('users'))) throw fail(400, "You can't deactivate yourself or remove your own admin access.");
    run('UPDATE users SET name=?, role=?, hourly_rate=?, active=? WHERE id=?', [String(b.name ?? u.name).trim(), role, r2(b.hourly_rate ?? u.hourly_rate), active, u.id]);
    if (b.password) {
      if (String(b.password).length < 6) throw fail(400, 'Password must be at least 6 characters.');
      run('UPDATE users SET password_hash=?, must_change=? WHERE id=?', [bcrypt.hashSync(String(b.password), 10), self ? 0 : 1, u.id]);
    }
    if (b.pin !== undefined) run('UPDATE users SET pin_hash=? WHERE id=?', [b.pin === '' ? null : validPin(b.pin), u.id]);
    return { ok: true };
  }));
  api.delete('/users/:id', auth('users'), h(req => {
    const id = Number(req.params.id);
    if (id === req.user.id) throw fail(400, "You can't delete your own account.");
    if (get('SELECT id FROM time_entries WHERE user_id=? LIMIT 1', [id])) throw fail(409, 'This employee has time-clock history. Deactivate them instead to keep payroll records.');
    run('DELETE FROM users WHERE id=?', [id]);
    return { ok: true };
  }));
  api.get('/roles', auth('users'), h(() => ({
    permissions: db.PERMISSIONS,
    roles: all('SELECT * FROM roles ORDER BY name').map(r => ({ name: r.name, permissions: JSON.parse(r.permissions) })),
  })));
  const cleanPerms = p => (Array.isArray(p) ? p : []).filter(x => db.PERMISSIONS.includes(x));
  api.post('/roles', auth('users'), h(req => {
    const name = String(req.body.name || '').trim().toLowerCase();
    if (!/^[a-z0-9_-]{2,30}$/.test(name)) throw fail(400, 'Role names use 2–30 letters, numbers, - or _.');
    run('INSERT INTO roles(name,permissions) VALUES(?,?)', [name, JSON.stringify(cleanPerms(req.body.permissions))]);
    return { ok: true };
  }));
  api.put('/roles/:name', auth('users'), h(req => {
    if (req.params.name === 'admin') throw fail(400, 'The admin role always has every permission.');
    run('UPDATE roles SET permissions=? WHERE name=?', [JSON.stringify(cleanPerms(req.body.permissions)), req.params.name]);
    return { ok: true };
  }));
  api.delete('/roles/:name', auth('users'), h(req => {
    if (['admin', 'manager', 'cashier'].includes(req.params.name)) throw fail(400, 'Built-in roles can be edited but not deleted.');
    if (get('SELECT id FROM users WHERE role=? LIMIT 1', [req.params.name])) throw fail(409, 'Move employees off this role before deleting it.');
    run('DELETE FROM roles WHERE name=?', [req.params.name]);
    return { ok: true };
  }));

  // ---------- Time clock & payroll ----------
  api.post('/timeclock/punch', h(req => {
    guard(req.ip);
    const pin = String(req.body.pin || '');
    const u = /^\d{4,8}$/.test(pin) && get('SELECT id, name FROM users WHERE pin_hash=? AND active=1', [db.hashPin(pin)]);
    if (!u) { miss(req.ip); throw fail(401, 'PIN not recognized.'); }
    attempts.delete(req.ip);
    const open = get('SELECT * FROM time_entries WHERE user_id=? AND clock_out IS NULL ORDER BY id DESC LIMIT 1', [u.id]);
    const now = new Date().toISOString();
    const weekStart = new Date(); weekStart.setHours(0, 0, 0, 0); weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
    const weekMinutes = () => all('SELECT clock_in, clock_out FROM time_entries WHERE user_id=? AND clock_in>=?', [u.id, weekStart.toISOString()])
      .reduce((a, e) => a + (new Date(e.clock_out || now) - new Date(e.clock_in)) / 60000, 0);
    if (req.body.action === 'in') {
      if (open) throw fail(409, `${u.name} is already clocked in (since ${new Date(open.clock_in).toLocaleTimeString()}).`);
      run('INSERT INTO time_entries(user_id, clock_in) VALUES(?,?)', [u.id, now]);
      return { action: 'in', name: u.name, time: now, weekMinutes: Math.round(weekMinutes()) };
    }
    if (req.body.action === 'out') {
      if (!open) throw fail(409, `${u.name} isn't clocked in.`);
      run('UPDATE time_entries SET clock_out=? WHERE id=?', [now, open.id]);
      return { action: 'out', name: u.name, time: now, clockIn: open.clock_in, minutes: Math.round((new Date(now) - new Date(open.clock_in)) / 60000), weekMinutes: Math.round(weekMinutes()) };
    }
    throw fail(400, 'Choose clock in or clock out.');
  }));
  api.get('/timeclock/entries', auth('timeclock'), h(req => {
    const { from, to } = range(req.query);
    return all(`SELECT t.*, u.name FROM time_entries t JOIN users u ON u.id=t.user_id
                WHERE (t.clock_in>=? AND t.clock_in<?) OR t.clock_out IS NULL ORDER BY t.clock_in DESC`, [from, to]);
  }));
  const checkTimes = (i, o) => {
    if (isNaN(Date.parse(i)) || (o && isNaN(Date.parse(o)))) throw fail(400, 'Enter valid dates and times.');
    if (o && new Date(o) <= new Date(i)) throw fail(400, 'Clock-out must be after clock-in.');
  };
  api.post('/timeclock/entries', auth('timeclock'), h(req => {
    const { user_id, clock_in, clock_out } = req.body;
    checkTimes(clock_in, clock_out);
    return run('INSERT INTO time_entries(user_id,clock_in,clock_out) VALUES(?,?,?)', [user_id, clock_in, clock_out || null]);
  }));
  api.put('/timeclock/entries/:id', auth('timeclock'), h(req => {
    const { clock_in, clock_out } = req.body;
    checkTimes(clock_in, clock_out);
    run('UPDATE time_entries SET clock_in=?, clock_out=? WHERE id=?', [clock_in, clock_out || null, req.params.id]);
    return { ok: true };
  }));
  api.delete('/timeclock/entries/:id', auth('timeclock'), h(req => { run('DELETE FROM time_entries WHERE id=?', [req.params.id]); return { ok: true }; }));
  api.get('/timeclock/payroll', auth('timeclock'), h(req => {
    const { from, to } = range(req.query);
    const otAfter = Number(db.getSetting('overtime_after')) || 40;
    const byUser = {};
    for (const e of all(`SELECT t.*, u.name, u.hourly_rate FROM time_entries t JOIN users u ON u.id=t.user_id
                         WHERE t.clock_in>=? AND t.clock_in<? ORDER BY t.clock_in`, [from, to])) {
      const hrs = Math.max(0, (new Date(e.clock_out || Date.now()) - new Date(e.clock_in)) / 36e5);
      const u = (byUser[e.user_id] ||= { user_id: e.user_id, name: e.name, rate: e.hourly_rate, hours: 0, shifts: 0, open: 0, weeks: {} });
      u.hours += hrs; u.shifts++; if (!e.clock_out) u.open++;
      const wk = weekKey(e.clock_in); u.weeks[wk] = (u.weeks[wk] || 0) + hrs;
    }
    return Object.values(byUser).map(u => {
      const overtime = Object.values(u.weeks).reduce((a, x) => a + Math.max(0, x - otAfter), 0);
      const regular = u.hours - overtime;
      return { user_id: u.user_id, name: u.name, rate: u.rate, shifts: u.shifts, open: u.open, hours: r2(u.hours), regular: r2(regular), overtime: r2(overtime), pay: r2(regular * u.rate + overtime * u.rate * 1.5) };
    });
  }));

  // ---------- Settings, backup ----------
  api.get('/settings', auth(), h(() => db.getSettings()));
  api.put('/settings', auth('settings'), h(req => {
    tx(() => Object.keys(db.DEFAULT_SETTINGS).forEach(k => {
      if (k !== 'receipt_logo' && req.body[k] !== undefined) db.setSetting(k, String(req.body[k]).slice(0, 1000));
    }));
    io.emit('media:changed');
    return db.getSettings();
  }));
  api.post('/settings/logo', auth('settings'), upload.single('file'), h(req => {
    if (!req.file || !/^image\/(png|jpeg)$/.test(req.file.mimetype)) throw fail(400, 'Upload a PNG (best for thermal printers) or JPG logo.');
    db.setSetting('receipt_logo', req.file.filename);
    return { receipt_logo: req.file.filename };
  }));
  api.get('/backup', auth('settings'), h((req, res) => {
    db.saveNow();
    res.download(db.DB_FILE, `swiftpos-backup-${new Date().toISOString().slice(0, 10)}.sqlite`);
  }));

  // ---------- Customer-display media ----------
  api.get('/media', auth('media'), h(() => all('SELECT * FROM media ORDER BY sort, id')));
  api.post('/media', auth('media'), upload.array('files', 20), h(req => {
    if (!req.files?.length) throw fail(400, 'Choose image or video files to upload.');
    const maxSort = get('SELECT COALESCE(MAX(sort),0) m FROM media').m;
    req.files.forEach((f, i) => run('INSERT INTO media(filename,original,mime,duration,sort) VALUES(?,?,?,?,?)',
      [f.filename, f.originalname, f.mimetype, Number(req.body.duration) || 0, maxSort + i + 1]));
    io.emit('media:changed');
    return { added: req.files.length };
  }));
  api.put('/media/:id', auth('media'), h(req => {
    const m = get('SELECT * FROM media WHERE id=?', [req.params.id]);
    if (!m) throw fail(404, 'Slide not found.');
    run('UPDATE media SET duration=?, sort=?, active=? WHERE id=?', [Number(req.body.duration ?? m.duration) || 0, Number(req.body.sort ?? m.sort) || 0, req.body.active === undefined ? m.active : (req.body.active ? 1 : 0), m.id]);
    io.emit('media:changed');
    return { ok: true };
  }));
  api.delete('/media/:id', auth('media'), h(req => {
    const m = get('SELECT * FROM media WHERE id=?', [req.params.id]);
    if (m) { fs.rm(path.join(db.UPLOAD_DIR, path.basename(m.filename)), { force: true }, () => {}); run('DELETE FROM media WHERE id=?', [m.id]); }
    io.emit('media:changed');
    return { ok: true };
  }));

  return api;
};
