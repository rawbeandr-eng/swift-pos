API.require('pos');
let REG = localStorage.getItem('sp_register') || '1';
let products = [], settings = {}, cart = [], cat = 'All', method = 'cash', lastSaleId = Number(localStorage.getItem('sp_last_sale')) || null;
const holdKey = () => 'sp_holds_' + REG;
let holds = JSON.parse(localStorage.getItem(holdKey()) || '[]');
const socket = io({ auth: { token: API.token } });

$('who').textContent = API.user.name;
$('btn-admin').hidden = !API.canAny(ADMIN_PERMS);
$('reg-label').textContent = 'Register ' + REG;
socket.on('connect', () => { $('conn').textContent = 'Live'; $('conn').style.color = 'var(--green)'; broadcast(); });
socket.on('disconnect', () => { $('conn').textContent = 'Offline'; $('conn').style.color = 'var(--red)'; });

async function load() {
  await attempt(async () => {
    [products, settings] = await Promise.all([API.get('/products'), API.get('/settings')]);
    window.CUR = settings.currency || '$';
    renderCats(); renderGrid(); renderCart(); renderHoldCount();
  });
}

// ---------- Catalog ----------
function filtered() {
  const q = $('search').value.trim().toLowerCase();
  return products.filter(p => (cat === 'All' || p.category === cat) &&
    (!q || p.name.toLowerCase().includes(q) || (p.sku || '').toLowerCase().includes(q)));
}
function renderCats() {
  const cats = ['All', ...new Set(products.map(p => p.category))];
  $('cats').innerHTML = cats.map(c => `<button class="cat ${c === cat ? 'on' : ''}" data-c="${esc(c)}">${esc(c)}</button>`).join('');
}
function renderGrid() {
  const list = filtered();
  $('grid').innerHTML = list.length ? list.map(p => `
    <button class="pcard" data-id="${p.id}">
      <span class="e" aria-hidden="true">${esc(p.emoji || '📦')}</span>
      <span class="n">${esc(p.name)}</span>
      <span class="p">${money(p.price)}</span>
      <span class="s ${p.stock <= p.low_stock ? 'low' : ''}">${p.stock} in stock</span>
    </button>`).join('') : `<div class="empty">No products match. Check the spelling or add the item in the back office.</div>`;
}
$('cats').onclick = e => { const b = e.target.closest('.cat'); if (b) { cat = b.dataset.c; renderCats(); renderGrid(); } };
$('grid').onclick = e => { const b = e.target.closest('.pcard'); if (b) addProduct(products.find(p => p.id === Number(b.dataset.id))); };
$('search').oninput = renderGrid;
$('search').onkeydown = e => {
  if (e.key !== 'Enter') return;
  const q = $('search').value.trim();
  if (!q) return;
  const exact = products.find(p => p.sku && p.sku.toLowerCase() === q.toLowerCase());
  const list = filtered();
  const hit = exact || (list.length === 1 ? list[0] : null);
  if (hit) { addProduct(hit); $('search').value = ''; renderGrid(); }
  else toast(list.length ? 'Several matches. Tap the right product.' : `No product with code "${q}".`, 'e');
};

// ---------- Cart ----------
function addProduct(p, qty = 1) {
  if (!p) return;
  const line = cart.find(i => i.product_id === p.id);
  if (line) line.qty += qty; else cart.push({ key: 'p' + p.id, product_id: p.id, name: p.name, price: p.price, taxable: p.taxable, emoji: p.emoji, qty });
  if (p.stock - (line ? line.qty : qty) < 0) toast(`${p.name}: stock count is now below zero. Recount when you can.`, 'e');
  renderCart();
}
$('btn-custom').onclick = async () => {
  const v = await formModal('Custom item', [
    { k: 'name', label: 'Description', value: 'Custom item' },
    { k: 'price', label: 'Price', type: 'number', step: '0.01', min: '0.01', required: true, inputmode: 'decimal' },
    { k: 'qty', label: 'Quantity', type: 'number', value: 1, min: '1', step: '1' },
  ], {}, 'Add to sale');
  if (v) { cart.push({ key: 'c' + Date.now(), product_id: null, name: v.name || 'Custom item', price: r2(v.price), taxable: 1, emoji: '🏷️', qty: Number(v.qty) || 1 }); renderCart(); }
};

function totals() {
  const subtotal = r2(cart.reduce((a, i) => a + r2(i.qty * i.price), 0));
  const dv = Number($('disc-v').value) || 0;
  const discount = r2(Math.min(Math.max($('disc-t').value === 'fixed' ? dv : subtotal * dv / 100, 0), subtotal));
  const taxable = cart.filter(i => i.taxable).reduce((a, i) => a + i.qty * i.price, 0);
  const tax = r2(taxable * (subtotal ? 1 - discount / subtotal : 0) * (Number(settings.tax_rate) || 0) / 100);
  return { subtotal, discount, tax, total: r2(subtotal - discount + tax) };
}

function renderCart() {
  $('count').textContent = cart.reduce((a, i) => a + i.qty, 0);
  $('cart').innerHTML = cart.length ? cart.map((i, idx) => `
    <div class="ci">
      <div><div class="n">${esc(i.emoji || '')} ${esc(i.name)}</div><div class="u num">${money(i.price)} each</div></div>
      <div class="qty"><button data-q="${idx}" data-d="-1" aria-label="Decrease">−</button><span>${i.qty}</span><button data-q="${idx}" data-d="1" aria-label="Increase">+</button></div>
      <strong class="num">${money(i.qty * i.price)}</strong>
    </div>`).join('') : `<div class="empty">Scan or tap a product to start a sale.</div>`;
  const t = totals();
  $('t-sub').textContent = money(t.subtotal);
  $('t-disc').textContent = '-' + money(t.discount);
  $('t-tax-l').textContent = `${settings.tax_label || 'Tax'} (${settings.tax_rate || 0}%)`;
  $('t-tax').textContent = money(t.tax);
  $('t-total').textContent = money(t.total);
  $('btn-pay').disabled = !cart.length;
  broadcast();
}
$('cart').onclick = e => {
  const b = e.target.closest('[data-q]');
  if (!b) return;
  const i = cart[b.dataset.q];
  i.qty += Number(b.dataset.d);
  if (i.qty <= 0) cart.splice(b.dataset.q, 1);
  renderCart();
};
$('disc-v').oninput = $('disc-t').onchange = renderCart;
$('btn-void').onclick = () => { const i = cart.pop(); if (i) { toast(`Removed ${i.name}`); renderCart(); } };
$('btn-clear').onclick = async () => { if (cart.length && await confirmBox('Clear this sale?', 'All items will be removed.', 'Clear sale')) resetSale(); };
function resetSale() { cart = []; $('disc-v').value = ''; $('note').value = ''; renderCart(); $('search').focus(); }

// Live sync to the customer-facing display for this register.
function broadcast() {
  const t = totals();
  socket.emit('cart:update', {
    register: REG, currency: window.CUR, taxLabel: `${settings.tax_label || 'Tax'} (${settings.tax_rate || 0}%)`, ...t,
    items: cart.map(i => ({ name: i.name, emoji: i.emoji, qty: i.qty, price: i.price, line: r2(i.qty * i.price) })),
  });
}

// ---------- Holds (kept on this device) ----------
function saveHolds() { localStorage.setItem(holdKey(), JSON.stringify(holds)); renderHoldCount(); }
function renderHoldCount() { $('hold-count').textContent = holds.length; }
$('btn-hold').onclick = () => {
  if (!cart.length) return toast('Nothing to hold yet.');
  holds.push({ at: new Date().toISOString(), cart, note: $('note').value });
  saveHolds(); resetSale(); toast('Sale held', 's');
};
$('btn-holds').onclick = async () => {
  if (!holds.length) return toast('No held sales on this register.');
  const opts = holds.map((h, i) => [i, `${new Date(h.at).toLocaleTimeString()}: ${h.cart.length} lines, ${money(h.cart.reduce((a, x) => a + x.qty * x.price, 0))}`]);
  const v = await formModal('Resume a held sale', [{ k: 'i', label: 'Held sale', type: 'select', options: opts }], {}, 'Resume');
  if (!v) return;
  if (cart.length) { holds.push({ at: new Date().toISOString(), cart, note: $('note').value }); toast('Current sale was held so nothing is lost.'); }
  const h = holds.splice(Number(v.i), 1)[0];
  cart = h.cart; $('note').value = h.note || '';
  saveHolds(); renderCart();
};

// ---------- Payment ----------
function openPay() {
  if (!cart.length) return;
  const { total } = totals();
  $('pay-total').textContent = money(total);
  $('tendered').value = total.toFixed(2);
  const notes = [...new Set([total, Math.ceil(total), Math.ceil(total / 5) * 5, Math.ceil(total / 10) * 10, Math.ceil(total / 20) * 20, 50, 100])]
    .filter(n => n >= total).slice(0, 6);
  $('quick').innerHTML = notes.map(n => `<button class="btn sm" data-amt="${n}">${n === total ? 'Exact' : money(n)}</button>`).join('');
  setMethod('cash');
  $('pay').hidden = false;
  calcChange();
  $('tendered').select();
}
function setMethod(m) {
  method = m;
  document.querySelectorAll('.method').forEach(b => b.classList.toggle('on', b.dataset.m === m));
  $('cash-box').hidden = m !== 'cash'; $('card-box').hidden = m === 'cash';
}
function calcChange() { $('change').textContent = money(Math.max(0, (Number($('tendered').value) || 0) - totals().total)); }
document.querySelectorAll('.method').forEach(b => { b.onclick = () => setMethod(b.dataset.m); });
$('quick').onclick = e => { const b = e.target.closest('[data-amt]'); if (b) { $('tendered').value = Number(b.dataset.amt).toFixed(2); calcChange(); } };
$('tendered').oninput = calcChange;
$('tendered').onkeydown = e => { if (e.key === 'Enter') completeSale(); };
$('pay-cancel').onclick = () => { $('pay').hidden = true; };
$('btn-pay').onclick = openPay;
$('pay-ok').onclick = completeSale;

async function completeSale() {
  $('pay-ok').disabled = true;
  const res = await attempt(() => API.post('/sales', {
    register: REG, method, note: $('note').value,
    tendered: method === 'cash' ? Number($('tendered').value) : undefined,
    discount: { type: $('disc-t').value, value: Number($('disc-v').value) || 0 },
    items: cart.map(i => (i.product_id ? { product_id: i.product_id, qty: i.qty } : { name: i.name, price: i.price, qty: i.qty })),
  }));
  $('pay-ok').disabled = false;
  if (!res) return;
  $('pay').hidden = true;
  lastSaleId = res.sale.id; localStorage.setItem('sp_last_sale', lastSaleId);
  res.items.forEach(i => { const p = products.find(x => x.id === i.product_id); if (p) p.stock -= i.qty; });
  resetSale(); renderGrid();
  if (settings.auto_print === '1') return printReceipt(lastSaleId);
  const v = await formModal(`Change due ${money(res.sale.change_due)}`, [{ type: 'note', html: `Sale ${esc(res.sale.receipt_no)} is complete.` }], {}, 'Print receipt');
  if (v) printReceipt(lastSaleId);
}

function printReceipt(id) {
  if (settings.printer_ip) return attempt(() => API.post(`/sales/${id}/print`), 'Sent to receipt printer');
  window.open(`/receipt.html?id=${id}&autoprint=1`, 'sp_receipt', 'popup,width=420,height=720');
}
$('btn-last').onclick = () => (lastSaleId ? window.open(`/receipt.html?id=${lastSaleId}`, 'sp_receipt', 'popup,width=420,height=720') : toast('No sale on this device yet.'));

// ---------- Misc ----------
$('btn-display').onclick = () => window.open(`/display.html?register=${encodeURIComponent(REG)}`, 'sp_display_' + REG, 'popup,width=1024,height=700');
$('reg-label').onclick = async () => {
  const v = await formModal('Register number for this device', [{ k: 'reg', label: 'Register', value: REG, required: true, pattern: '[A-Za-z0-9-]{1,20}' },
    { type: 'note', html: 'Each register pairs with the customer display opened with the same number.' }], {}, 'Save');
  if (!v) return;
  REG = v.reg; localStorage.setItem('sp_register', REG); holds = JSON.parse(localStorage.getItem(holdKey()) || '[]');
  $('reg-label').textContent = 'Register ' + REG; renderHoldCount(); broadcast();
};
document.addEventListener('keydown', e => {
  if (e.key === 'F2') { e.preventDefault(); $('search').focus(); }
  if (e.key === 'F12') { e.preventDefault(); openPay(); }
  if (e.key === 'Escape' && !$('pay').hidden) $('pay').hidden = true;
});

load();
