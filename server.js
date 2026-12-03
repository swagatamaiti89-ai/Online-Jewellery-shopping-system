require('dotenv').config();
/**
 * Online Jewellery Shopping System - backend prototype
 * Stack: Node.js + Express + MongoDB (Mongoose)
 *
 * Modules (matching the SRS / DFD processes):
 *   0.1 User registration & login      0.4 Order management
 *   0.2 Product management & search    0.5 Payment management (MOCK gateway)
 *   0.3 Shopping cart management       0.6 Inventory management
 */
const express = require('express');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/jewellery_shop';
const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-me';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@aurelia.test';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const LOW_STOCK = 5;

/* ------------------------------------------------------------------ */
/* Models                                                              */
/* ------------------------------------------------------------------ */
const User = mongoose.model('User', new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  phone: { type: String, required: true },
  address: { type: String, required: true },
  passwordHash: { type: String, required: true },
  role: { type: String, enum: ['customer', 'admin'], default: 'customer' },
}, { timestamps: true }));

const Product = mongoose.model('Product', new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  category: { type: String, required: true, trim: true },
  price: { type: Number, required: true, min: 0 },
  description: { type: String, default: '' },
  image: { type: String, default: '' }, // optional URL; frontend draws artwork if empty
  stock: { type: Number, required: true, min: 0, default: 0 },
}, { timestamps: true }));

const Cart = mongoose.model('Cart', new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', unique: true, required: true },
  items: [{
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
    qty: { type: Number, min: 1 },
  }],
}, { timestamps: true }));

const Order = mongoose.model('Order', new mongoose.Schema({
  orderId: { type: String, unique: true, required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  items: [{ product: mongoose.Schema.Types.ObjectId, name: String, price: Number, qty: Number }],
  total: { type: Number, required: true },
  delivery: { name: String, phone: String, address: String },
  status: { type: String, enum: ['Placed', 'Processing', 'Shipped', 'Delivered', 'Cancelled'], default: 'Placed' },
  payment: {
    method: String,
    status: { type: String, enum: ['Paid', 'Pending (COD)', 'Failed'] },
    txnRef: String,
  },
}, { timestamps: true }));

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (status, error, extra = {}) => Object.assign(new Error(error), { status, extra });
const money = n => Math.round(n * 100) / 100;
const isId = id => mongoose.isValidObjectId(id);
const publicUser = u => ({ id: u._id, name: u.name, email: u.email, phone: u.phone, address: u.address, role: u.role });
const sign = u => jwt.sign({ id: u._id, role: u.role }, JWT_SECRET, { expiresIn: '8h' });

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Please log in to continue.' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Your session has expired. Please log in again.' });
  }
}
function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Administrator access only.' });
  next();
}

function pickProduct(body) {
  const p = {};
  for (const k of ['name', 'category', 'description', 'image']) if (body[k] !== undefined) p[k] = String(body[k]).trim();
  if (body.price !== undefined) p.price = Number(body.price);
  if (body.stock !== undefined) p.stock = Math.floor(Number(body.stock));
  if (p.price !== undefined && !(p.price >= 0)) throw fail(400, 'Price must be a number of 0 or more.');
  if (p.stock !== undefined && !(p.stock >= 0)) throw fail(400, 'Stock must be a whole number of 0 or more.');
  return p;
}

/* ------------------------------------------------------------------ */
/* MOCK payment gateway (module 0.5) - no real money, no real provider */
/*   card : 13-19 digits; a number ending in 0000 is declined          */
/*   upi  : must contain "@"; "fail@upi" is declined                   */
/*   cod  : no gateway call, payment stays pending                     */
/* Card numbers are checked here and NEVER stored.                     */
/* ------------------------------------------------------------------ */
async function mockGateway({ method, cardNumber, upiId }, amount) {
  await new Promise(r => setTimeout(r, 600)); // simulate network latency
  const txnRef = 'TXN-' + crypto.randomBytes(5).toString('hex').toUpperCase();
  if (method === 'card') {
    const digits = String(cardNumber || '').replace(/\s+/g, '');
    if (!/^\d{13,19}$/.test(digits)) return { ok: false, message: 'Enter a valid card number (13–19 digits).' };
    if (digits.endsWith('0000')) return { ok: false, message: 'Card declined by the bank (simulated).' };
  } else if (method === 'upi') {
    const id = String(upiId || '').trim();
    if (!/^[\w.\-]+@[\w.\-]+$/.test(id)) return { ok: false, message: 'Enter a valid UPI ID, like name@bank.' };
    if (id.toLowerCase() === 'fail@upi') return { ok: false, message: 'UPI payment failed (simulated).' };
  } else {
    return { ok: false, message: 'Unsupported payment method.' };
  }
  return { ok: true, txnRef, amount };
}

/* ------------------------------------------------------------------ */
/* App                                                                 */
/* ------------------------------------------------------------------ */
const app = express();
app.use(cors());
app.use(express.json({ limit: '100kb' }));

// Serve only the frontend file (keeps server.js private)
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const api = express.Router();
app.use('/api', api);

/* ---------- 0.1 Registration & login ---------- */
api.post('/auth/register', wrap(async (req, res) => {
  const { name, email, phone, password, address } = req.body || {};
  if (!name || !String(name).trim()) throw fail(400, 'Enter your name.');
  if (!/^\S+@\S+\.\S+$/.test(email || '')) throw fail(400, 'Enter a valid email address.');
  if (!/^\+?\d{10,13}$/.test(String(phone || '').replace(/[\s-]/g, ''))) throw fail(400, 'Enter a valid phone number (10–13 digits).');
  if (!password || String(password).length < 6) throw fail(400, 'Password must be at least 6 characters.');
  if (!address || !String(address).trim()) throw fail(400, 'Enter your delivery address.');
  if (await User.exists({ email: String(email).toLowerCase() })) throw fail(409, 'An account with this email already exists.');
  const user = await User.create({
    name: String(name).trim(), email, phone: String(phone).replace(/[\s-]/g, ''),
    address: String(address).trim(), passwordHash: await bcrypt.hash(String(password), 10), role: 'customer',
  });
  res.status(201).json({ token: sign(user), user: publicUser(user) });
}));

api.post('/auth/login', wrap(async (req, res) => {
  const { email, password } = req.body || {};
  const user = await User.findOne({ email: String(email || '').toLowerCase() });
  if (!user || !(await bcrypt.compare(String(password || ''), user.passwordHash))) throw fail(401, 'Email or password is incorrect.');
  res.json({ token: sign(user), user: publicUser(user) });
}));

api.get('/auth/me', auth, wrap(async (req, res) => {
  const user = await User.findById(req.user.id);
  if (!user) throw fail(401, 'Account not found. Please log in again.');
  res.json({ user: publicUser(user) });
}));
// Logout is client-side (discard the token); JWTs are stateless in this prototype.

/* ---------- 0.2 Products & search ---------- */
api.get('/products', wrap(async (req, res) => {
  const { q, category } = req.query;
  const filter = {};
  if (category && category !== 'All') filter.category = category;
  if (q && String(q).trim()) {
    const rx = new RegExp(String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ name: rx }, { description: rx }, { category: rx }];
  }
  const [products, categories] = await Promise.all([
    Product.find(filter).sort({ createdAt: -1 }),
    Product.distinct('category'),
  ]);
  res.json({ products, categories: categories.sort() });
}));

api.get('/products/:id', wrap(async (req, res) => {
  const p = isId(req.params.id) && await Product.findById(req.params.id);
  if (!p) throw fail(404, 'Product not found.');
  res.json(p);
}));

api.post('/products', auth, adminOnly, wrap(async (req, res) => {
  res.status(201).json(await Product.create(pickProduct(req.body || {})));
}));

api.put('/products/:id', auth, adminOnly, wrap(async (req, res) => {
  const p = isId(req.params.id) && await Product.findByIdAndUpdate(req.params.id, pickProduct(req.body || {}), { new: true, runValidators: true });
  if (!p) throw fail(404, 'Product not found.');
  res.json(p);
}));

api.delete('/products/:id', auth, adminOnly, wrap(async (req, res) => {
  const p = isId(req.params.id) && await Product.findByIdAndDelete(req.params.id);
  if (!p) throw fail(404, 'Product not found.');
  await Cart.updateMany({}, { $pull: { items: { product: p._id } } });
  res.json({ deleted: true });
}));

/* ---------- 0.3 Shopping cart ---------- */
async function cartView(userId) {
  const cart = await Cart.findOne({ user: userId }).populate('items.product');
  const items = (cart ? cart.items : []).filter(i => i.product).map(i => ({ product: i.product, qty: i.qty }));
  const total = money(items.reduce((s, i) => s + i.product.price * i.qty, 0));
  return { items, total };
}

api.get('/cart', auth, wrap(async (req, res) => res.json(await cartView(req.user.id))));

// Add: increases quantity by qty (default 1)
api.post('/cart/items', auth, wrap(async (req, res) => {
  const { productId } = req.body || {};
  const add = Math.floor(Number(req.body.qty || 1));
  if (!(add >= 1)) throw fail(400, 'Quantity must be at least 1.');
  const p = isId(productId) && await Product.findById(productId);
  if (!p) throw fail(404, 'Product not found.');
  const cart = (await Cart.findOne({ user: req.user.id })) || new Cart({ user: req.user.id, items: [] });
  const line = cart.items.find(i => String(i.product) === String(p._id));
  const next = (line ? line.qty : 0) + add;
  if (p.stock < 1) throw fail(409, `${p.name} is out of stock.`);
  if (next > p.stock) throw fail(409, `Only ${p.stock} of ${p.name} available.`);
  if (line) line.qty = next; else cart.items.push({ product: p._id, qty: next });
  await cart.save();
  res.json(await cartView(req.user.id));
}));

// Set quantity (0 removes the line)
api.put('/cart/items/:productId', auth, wrap(async (req, res) => {
  const qty = Math.floor(Number(req.body.qty));
  if (!(qty >= 0)) throw fail(400, 'Quantity must be 0 or more.');
  const cart = await Cart.findOne({ user: req.user.id });
  const line = cart && cart.items.find(i => String(i.product) === req.params.productId);
  if (!line) throw fail(404, 'That item is not in your cart.');
  if (qty === 0) {
    cart.items = cart.items.filter(i => i !== line);
  } else {
    const p = await Product.findById(req.params.productId);
    if (!p) throw fail(404, 'Product no longer exists.');
    if (qty > p.stock) throw fail(409, `Only ${p.stock} of ${p.name} available.`);
    line.qty = qty;
  }
  await cart.save();
  res.json(await cartView(req.user.id));
}));

api.delete('/cart/items/:productId', auth, wrap(async (req, res) => {
  await Cart.updateOne({ user: req.user.id }, { $pull: { items: { product: req.params.productId } } });
  res.json(await cartView(req.user.id));
}));

/* ---------- 0.4 Orders (+ 0.5 payment, 0.6 stock deduction) ---------- */
const newOrderId = () => 'ORD-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();

async function restock(lines) {
  for (const l of lines) await Product.updateOne({ _id: l.product }, { $inc: { stock: l.qty } });
}

api.post('/orders', auth, wrap(async (req, res) => {
  const { delivery = {}, payment = {} } = req.body || {};
  if (!delivery.name || !delivery.address || !/^\+?\d{10,13}$/.test(String(delivery.phone || '').replace(/[\s-]/g, '')))
    throw fail(400, 'Confirm your delivery name, phone and address before paying.');
  if (!['card', 'upi', 'cod'].includes(payment.method)) throw fail(400, 'Choose a payment method.');

  // 1. Validate cart against current catalogue + stock
  const { items, total } = await cartView(req.user.id);
  if (!items.length) throw fail(400, 'Your cart is empty.');
  const problems = items.filter(i => i.product.stock < i.qty)
    .map(i => i.product.stock === 0 ? `${i.product.name} is out of stock.` : `Only ${i.product.stock} of ${i.product.name} available.`);
  if (problems.length) throw fail(409, problems.join(' '), { problems });

  // 2. Reserve stock atomically per product (prevents overselling)
  const reserved = [];
  for (const i of items) {
    const r = await Product.updateOne({ _id: i.product._id, stock: { $gte: i.qty } }, { $inc: { stock: -i.qty } });
    if (r.modifiedCount !== 1) {
      await restock(reserved);
      throw fail(409, `${i.product.name} just sold out or has too little stock. Update your cart and try again.`);
    }
    reserved.push({ product: i.product._id, qty: i.qty });
  }

  // 3. Payment (mock). On failure, release stock and create NO order.
  let pay;
  if (payment.method === 'cod') {
    pay = { method: 'cod', status: 'Pending (COD)', txnRef: 'COD-' + crypto.randomBytes(4).toString('hex').toUpperCase() };
  } else {
    const g = await mockGateway(payment, total);
    if (!g.ok) {
      await restock(reserved);
      throw fail(402, g.message, { paymentStatus: 'Failed' });
    }
    pay = { method: payment.method, status: 'Paid', txnRef: g.txnRef };
  }

  // 4. Save order, clear cart
  try {
    const order = await Order.create({
      orderId: newOrderId(), user: req.user.id, total,
      items: items.map(i => ({ product: i.product._id, name: i.product.name, price: i.product.price, qty: i.qty })),
      delivery: { name: String(delivery.name).trim(), phone: String(delivery.phone).trim(), address: String(delivery.address).trim() },
      payment: pay,
    });
    await Cart.updateOne({ user: req.user.id }, { $set: { items: [] } });
    res.status(201).json(order);
  } catch (e) {
    await restock(reserved);
    throw e;
  }
}));

api.get('/orders', auth, wrap(async (req, res) => {
  res.json(await Order.find({ user: req.user.id }).sort({ createdAt: -1 }));
}));

api.get('/orders/:id', auth, wrap(async (req, res) => {
  const o = await Order.findOne({ orderId: req.params.id });
  if (!o || (String(o.user) !== req.user.id && req.user.role !== 'admin')) throw fail(404, 'Order not found.');
  res.json(o);
}));

/* ---------- Admin: orders ---------- */
api.get('/admin/orders', auth, adminOnly, wrap(async (req, res) => {
  res.json(await Order.find().populate('user', 'name email').sort({ createdAt: -1 }));
}));

api.put('/admin/orders/:orderId/status', auth, adminOnly, wrap(async (req, res) => {
  const { status } = req.body || {};
  if (!Order.schema.path('status').enumValues.includes(status)) throw fail(400, 'Unknown order status.');
  const o = await Order.findOne({ orderId: req.params.orderId });
  if (!o) throw fail(404, 'Order not found.');
  if (o.status === 'Cancelled' && status !== 'Cancelled') throw fail(409, 'A cancelled order cannot be reopened.');
  if (status === 'Cancelled' && o.status !== 'Cancelled') await restock(o.items); // return stock
  o.status = status;
  await o.save();
  res.json(o);
}));

/* ---------- 0.6 Admin: inventory ---------- */
api.get('/admin/inventory', auth, adminOnly, wrap(async (req, res) => {
  const products = await Product.find().sort({ stock: 1, name: 1 });
  res.json({ threshold: LOW_STOCK, products: products.map(p => ({ ...p.toObject(), lowStock: p.stock <= LOW_STOCK })) });
}));

api.patch('/admin/products/:id/stock', auth, adminOnly, wrap(async (req, res) => {
  const stock = Math.floor(Number(req.body.stock));
  if (!(stock >= 0)) throw fail(400, 'Stock must be a whole number of 0 or more.');
  const p = isId(req.params.id) && await Product.findByIdAndUpdate(req.params.id, { stock }, { new: true });
  if (!p) throw fail(404, 'Product not found.');
  res.json(p);
}));

/* ---------- Errors ---------- */
api.use((req, res) => res.status(404).json({ error: 'Unknown API route.' }));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err.name === 'ValidationError') return res.status(400).json({ error: Object.values(err.errors).map(e => e.message).join(' ') });
  if (err.status) return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server. Please try again.' });
});

/* ------------------------------------------------------------------ */
/* Seed data + start                                                   */
/* ------------------------------------------------------------------ */
async function seed() {
  if (!(await User.exists({ role: 'admin' }))) {
    await User.create({
      name: 'Store Admin', email: ADMIN_EMAIL, phone: '9000000000', address: 'Admin office',
      passwordHash: await bcrypt.hash(ADMIN_PASSWORD, 10), role: 'admin',
    });
    console.log(`Seeded admin account: ${ADMIN_EMAIL} / ${ADMIN_PASSWORD}`);
  }
  if ((await Product.countDocuments()) === 0) {
    await Product.insertMany([
      { name: 'Solitaire Diamond Ring', category: 'Rings', price: 48500, stock: 6, description: '18k white gold band with a 0.5 ct round brilliant diamond.' },
      { name: 'Emerald Cocktail Ring', category: 'Rings', price: 32900, stock: 3, description: 'Oval Zambian emerald framed by a halo of small diamonds, 18k yellow gold.' },
      { name: 'Pearl Strand Necklace', category: 'Necklaces', price: 18200, stock: 10, description: 'Freshwater pearls, hand-knotted, with a sterling silver clasp.' },
      { name: 'Ruby Pendant Chain', category: 'Necklaces', price: 26700, stock: 4, description: 'Pigeon-blood ruby pendant on a fine 22k gold chain, 18 inches.' },
      { name: 'Sapphire Drop Earrings', category: 'Earrings', price: 21400, stock: 8, description: 'Blue sapphire teardrops hanging from diamond-set studs.' },
      { name: 'Gold Hoop Earrings', category: 'Earrings', price: 9800, stock: 15, description: 'Classic 22k gold hoops, lightweight and hallmarked.' },
      { name: 'Tennis Bracelet', category: 'Bracelets', price: 54000, stock: 2, description: 'A continuous line of round diamonds set in 18k white gold.' },
      { name: 'Rose Gold Bangle', category: 'Bracelets', price: 15600, stock: 0, description: 'Polished 18k rose gold bangle with a hidden clasp.' },
    ]);
    console.log('Seeded sample products.');
  }
}

mongoose.connect(MONGO_URI)
  .then(async () => {
    console.log('Connected to MongoDB:', MONGO_URI);
    await seed();
    app.listen(PORT, () => console.log(`Server running at http://localhost:${PORT}`));
  })
  .catch(err => {
    console.error('Could not connect to MongoDB. Is it running?\n', err.message);
    process.exit(1);
  });
