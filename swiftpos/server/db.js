// Embedded SQLite (sql.js / WebAssembly): no native build, works in Node and Electron alike.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const initSqlJs = require('sql.js');
const bcrypt = require('bcryptjs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'swiftpos.sqlite');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');

const PERMISSIONS = ['pos', 'products', 'sales', 'reports', 'users', 'timeclock', 'media', 'settings'];
const DEFAULT_ROLES = {
  admin: PERMISSIONS,
  manager: ['pos', 'products', 'sales', 'reports', 'timeclock', 'media'],
  cashier: ['pos'],
};

const DEFAULT_SETTINGS = {
  store_name: 'SwiftPOS Pro', store_address: '123 Main Street, Your City', store_phone: '(555) 123-4567',
  currency: '$', tax_rate: '10', tax_label: 'Sales Tax',
  receipt_header: 'Thank you for shopping with us!',
  receipt_footer: 'Returns accepted within 30 days with this receipt.',
  receipt_width: '80', receipt_font: '12', receipt_logo: '', show_logo: '1', receipt_code: 'qrcode',
  printer_ip: '', printer_port: '9100', open_drawer: '1', auto_print: '0', desktop_printer: '',
  display_welcome: 'Welcome! Your items will appear here.', display_thanks: 'Thank you! See you again soon.',
  slide_seconds: '6', overtime_after: '40',
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS roles (name TEXT PRIMARY KEY, permissions TEXT NOT NULL DEFAULT '[]');
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL, pin_hash TEXT UNIQUE, role TEXT NOT NULL DEFAULT 'cashier',
  hourly_rate REAL DEFAULT 0, active INTEGER DEFAULT 1, must_change INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, sku TEXT UNIQUE, category TEXT DEFAULT 'General',
  price REAL NOT NULL DEFAULT 0, cost REAL DEFAULT 0, stock REAL DEFAULT 0, low_stock REAL DEFAULT 5,
  taxable INTEGER DEFAULT 1, emoji TEXT DEFAULT '📦', active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_no TEXT UNIQUE, user_id INTEGER, cashier TEXT, register_id TEXT,
  subtotal REAL, discount REAL, tax REAL, total REAL, method TEXT, tendered REAL, change_due REAL,
  note TEXT, status TEXT DEFAULT 'completed', created_at TEXT);
CREATE TABLE IF NOT EXISTS sale_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, sale_id INTEGER NOT NULL, product_id INTEGER, name TEXT, sku TEXT,
  qty REAL, price REAL, line_total REAL, taxable INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS time_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, clock_in TEXT NOT NULL, clock_out TEXT);
CREATE TABLE IF NOT EXISTS media (
  id INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT, original TEXT, mime TEXT,
  duration INTEGER DEFAULT 0, sort INTEGER DEFAULT 0, active INTEGER DEFAULT 1);
CREATE INDEX IF NOT EXISTS idx_sales_created ON sales(created_at);
CREATE INDEX IF NOT EXISTS idx_items_sale ON sale_items(sale_id);
CREATE INDEX IF NOT EXISTS idx_time_user ON time_entries(user_id, clock_in);
`;

const SAMPLE_PRODUCTS = [
  ['Organic Milk 1L', '1001', 'Grocery', 3.99, 24, '🥛'], ['Sourdough Bread', '1002', 'Bakery', 4.5, 12, '🍞'],
  ['Avocado', '1003', 'Produce', 1.5, 45, '🥑'], ['Espresso Beans 500g', '1004', 'Beverages', 12.99, 8, '☕'],
  ['Dark Chocolate 85%', '1005', 'Snacks', 2.99, 30, '🍫'], ['Organic Eggs (Dozen)', '1006', 'Grocery', 5.49, 18, '🥚'],
  ['Orange Juice 1L', '1007', 'Beverages', 4.25, 15, '🍊'], ['Whole Wheat Pasta', '1008', 'Grocery', 2.49, 40, '🍝'],
];

let db, saveTimer;
const clean = (p = []) => p.map(v => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));

function all(sql, params) {
  const stmt = db.prepare(sql);
  stmt.bind(clean(params));
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}
const get = (sql, params) => all(sql, params)[0];
function run(sql, params) {
  db.run(sql, clean(params));
  const changes = db.getRowsModified();
  const id = db.exec('SELECT last_insert_rowid()')[0].values[0][0];
  scheduleSave();
  return { id, changes };
}
function tx(fn) {
  db.run('BEGIN');
  try { const out = fn(); db.run('COMMIT'); scheduleSave(); return out; }
  catch (e) { db.run('ROLLBACK'); throw e; }
}
function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 250); }
function saveNow() {
  clearTimeout(saveTimer);
  if (!db) return;
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, Buffer.from(db.export()));
  fs.renameSync(tmp, DB_FILE); // atomic replace so a crash never leaves a half-written file
}

const getSetting = k => get('SELECT value FROM settings WHERE key=?', [k])?.value;
function getSettings() {
  const out = {};
  all('SELECT key, value FROM settings').forEach(r => { if (r.key !== 'secret') out[r.key] = r.value; });
  return out;
}
const setSetting = (k, v) => run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [k, String(v)]);
// PINs use a keyed HMAC so they can be looked up (PIN-only clock-in) and kept unique, without storing them in plain text.
const hashPin = pin => crypto.createHmac('sha256', getSetting('secret')).update(String(pin)).digest('hex');

async function init() {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const SQL = await initSqlJs();
  db = fs.existsSync(DB_FILE) ? new SQL.Database(fs.readFileSync(DB_FILE)) : new SQL.Database();
  db.exec(SCHEMA);
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) run('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)', [k, v]);
  if (!getSetting('secret')) setSetting('secret', crypto.randomBytes(32).toString('hex'));
  for (const [name, perms] of Object.entries(DEFAULT_ROLES)) run('INSERT OR IGNORE INTO roles(name,permissions) VALUES(?,?)', [name, JSON.stringify(perms)]);
  run('UPDATE roles SET permissions=? WHERE name=?', [JSON.stringify(PERMISSIONS), 'admin']); // admin always has everything
  if (!get('SELECT id FROM users LIMIT 1')) {
    run('INSERT INTO users(name,username,password_hash,role,must_change) VALUES(?,?,?,?,1)',
      ['Administrator', 'admin', bcrypt.hashSync('admin123', 10), 'admin']);
  }
  if (!get('SELECT id FROM products LIMIT 1')) {
    SAMPLE_PRODUCTS.forEach(p => run('INSERT INTO products(name,sku,category,price,stock,emoji) VALUES(?,?,?,?,?,?)', p));
  }
  saveNow();
}

module.exports = {
  init, all, get, run, tx, saveNow, getSetting, getSettings, setSetting, hashPin,
  DATA_DIR, DB_FILE, UPLOAD_DIR, PERMISSIONS, DEFAULT_SETTINGS,
};
