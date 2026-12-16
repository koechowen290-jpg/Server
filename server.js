'use strict';

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const crypto = require('node:crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const LIPA_API_KEY = process.env.LIPA_API_KEY;
const CALLBACK_SECRET = process.env.LIPA_CALLBACK_SECRET || '';
const LIPA_BASE_URL = 'https://lipaharakaapis.co.ke/api.php?action=';
const CHANNEL_ID = '16'; // Lipa Haraka example channel; change only if your merchant dashboard specifies another.
// Replace this with your deployed HTTPS backend callback URL before going live.
const CALLBACK_URL = 'https://server-2nmp.onrender.com/api/webhooks/lipaharaka';

// Temporary in-memory status store. Use a persistent database for production deployments.
const payments = new Map();

app.disable('x-powered-by');
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: '*', methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Content-Type', 'X-Signature'] }));
app.use(express.json({ limit: '32kb', verify: (req, res, buf) => { req.rawBody = Buffer.from(buf); } }));
app.use(express.urlencoded({ extended: false, limit: '32kb' }));
app.use(rateLimit({ windowMs: 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false }));

function sendError(res, status, message, details = null, code = null) {
  return res.status(status).json({ ok: false, error: message, providerError: details, code });
}

function normalizePhone(value) {
  let phone = String(value || '').replace(/[\s-]/g, '');
  if (/^0[17]\d{8}$/.test(phone)) phone = `254${phone.slice(1)}`;
  if (/^\+254[17]\d{8}$/.test(phone)) phone = phone.slice(1);
  return /^254[17]\d{8}$/.test(phone) ? phone : null;
}

function validatePayment(body, minAmount = 1) {
  const phone = normalizePhone(body.phone);
  const amount = Number(body.amount);
  if (!phone) return { error: 'Enter a valid Kenyan M-Pesa number (07XXXXXXXX, 01XXXXXXXX or 254XXXXXXXXX).' };
  if (!Number.isSafeInteger(amount) || amount < minAmount || amount > 250000) {
    return { error: `Amount must be a whole KES value between ${minAmount} and 250,000.` };
  }
  return { phone, amount };
}

async function lipaPost(action, fields) {
  const body = new URLSearchParams({ api_key: LIPA_API_KEY, ...fields });
  let response;
  let raw;
  try {
    response = await fetch(`${LIPA_BASE_URL}${encodeURIComponent(action)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'PaymentCollectionSite/1.0' },
      body,
      signal: AbortSignal.timeout(30000)
    });
    raw = await response.text();
  } catch (error) {
    const err = new Error(error.name === 'TimeoutError' ? 'Lipa Haraka request timed out after 30 seconds.' : `Could not reach Lipa Haraka: ${error.message}`);
    err.status = 504;
    err.providerError = error.message;
    throw err;
  }
  let data;
  try { data = JSON.parse(raw); }
  catch { data = { ok: false, message: raw || `Lipa Haraka returned HTTP ${response.status} with an empty response.` }; }
  if (!response.ok || !(data.ok === true || data.ok === 1 || data.ok === '1')) {
    const err = new Error(data.message || data.detail || `Lipa Haraka returned HTTP ${response.status}.`);
    err.status = response.status >= 400 ? response.status : 502;
    err.providerError = data;
    err.code = data.message || null;
    throw err;
  }
  return data;
}

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'Lipa Haraka payment gateway', timestamp: new Date().toISOString() }));

app.post('/api/stk', async (req, res) => {
  if (!LIPA_API_KEY) return sendError(res, 500, 'Backend is missing its Lipa Haraka API key. Set LIPA_API_KEY.');
  const valid = validatePayment(req.body, 1);
  if (valid.error) return sendError(res, 400, valid.error);
  try {
    const result = await lipaPost('api_stk', {
      phone: valid.phone,
      amount: String(valid.amount),
      channel_id: CHANNEL_ID,
      callback_url: CALLBACK_URL,
      ...(CALLBACK_SECRET ? { callback_secret: CALLBACK_SECRET } : {})
    });
    const checkoutId = result.provider?.CheckoutRequestID;
    if (!checkoutId) return sendError(res, 502, 'Lipa Haraka accepted the request but did not return provider.CheckoutRequestID.', result);
    payments.set(checkoutId, {
      type: 'stk', status: 'pending', phone: valid.phone, amount: valid.amount,
      paymentId: result.payment_id ?? null, checkoutRequestId: checkoutId,
      merchantRequestId: result.provider?.MerchantRequestID ?? null,
      message: result.provider?.CustomerMessage || result.message || 'STK prompt sent. Complete the request on your phone.',
      provider: result.provider, createdAt: new Date().toISOString(), receipt: null, resultDesc: null
    });
    return res.status(200).json({ ok: true, status: 'pending', message: result.provider?.CustomerMessage || result.message || 'STK Push initiated', phone: valid.phone, amount: valid.amount, checkoutRequestId: checkoutId, paymentId: result.payment_id ?? null, provider: result.provider });
  } catch (error) {
    return sendError(res, error.status || 502, error.message, error.providerError || null, error.code || null);
  }
});

// Wallet deposit is a separate Lipa Haraka collection endpoint and requires merchant approval.
app.post('/api/wallet-deposit', async (req, res) => {
  if (!LIPA_API_KEY) return sendError(res, 500, 'Backend is missing its Lipa Haraka API key. Set LIPA_API_KEY.');
  const valid = validatePayment(req.body, 10);
  if (valid.error) return sendError(res, 400, valid.error);
  try {
    const reference = `DEP-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const result = await lipaPost('api_wallet_deposit', { phone: valid.phone, amount: String(valid.amount), callback_url: CALLBACK_URL, reference });
    const checkoutId = result.checkout_request_id || result.provider?.CheckoutRequestID || result.transaction_id?.toString();
    if (checkoutId) payments.set(String(checkoutId), { type: 'wallet_deposit', status: 'pending', phone: valid.phone, amount: valid.amount, checkoutRequestId: String(checkoutId), reference, message: result.message || 'Wallet deposit initiated.', provider: result, createdAt: new Date().toISOString(), receipt: null, resultDesc: null });
    return res.status(200).json({ ok: true, status: result.status || 'pending', message: result.message || 'Wallet deposit initiated.', phone: valid.phone, amount: valid.amount, reference, checkoutRequestId: checkoutId || null, transactionId: result.transaction_id || null, provider: result });
  } catch (error) {
    return sendError(res, error.status || 502, error.message, error.providerError || null, error.code || null);
  }
});

app.get('/api/payments/:checkoutId', (req, res) => {
  const payment = payments.get(req.params.checkoutId);
  if (!payment) return sendError(res, 404, 'Payment status is not available in this server session. The callback may not have arrived, or the server may have restarted.', null, 'PAYMENT_NOT_FOUND');
  return res.json({ ok: true, ...payment });
});

app.post('/api/webhooks/lipaharaka', (req, res) => {
  const raw = req.rawBody || Buffer.from('');
  // Lipa Haraka documents X-Signature for payment.updated (STK) callbacks.
  // Its wallet-deposit callback section does not document a signature header.
  if (CALLBACK_SECRET && req.body?.event === 'payment.updated') {
    const expected = crypto.createHmac('sha256', CALLBACK_SECRET).update(raw).digest('hex');
    const received = String(req.get('X-Signature') || '').toLowerCase();
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(received, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return sendError(res, 401, 'Invalid Lipa Haraka callback signature.', null, 'INVALID_SIGNATURE');
  }
  const data = req.body;
  if (!data || typeof data !== 'object') return sendError(res, 400, 'Invalid callback JSON payload.');

  // STK C2B callback documented by Lipa Haraka.
  if (data.event === 'payment.updated') {
    const id = String(data.checkout_request_id || '');
    if (!id || !['completed', 'failed', 'cancelled'].includes(data.status)) return sendError(res, 400, 'Invalid STK callback: checkout_request_id or status is missing.');
    const existing = payments.get(id) || { type: 'stk', checkoutRequestId: id };
    payments.set(id, { ...existing, status: data.status, paymentId: data.payment_id ?? existing.paymentId ?? null, amount: data.amount ?? existing.amount ?? null, phone: data.phone ?? existing.phone ?? null, receipt: data.receipt ?? null, resultDesc: data.result_desc || '', message: data.result_desc || `Payment ${data.status}.`, callback: data, updatedAt: new Date().toISOString() });
    return res.status(200).json({ ok: true });
  }

  // Wallet-deposit callback documented as JSON with wallet_deposit.completed / wallet_deposit.failed.
  if (typeof data.event === 'string' && data.event.startsWith('wallet_deposit.')) {
    const id = String(data.checkout_request_id || data.transaction_id || '');
    if (!id) return sendError(res, 400, 'Wallet deposit callback is missing its transaction identifier.');
    const status = data.status === 'success' || data.event.endsWith('.completed') ? 'completed' : 'failed';
    const existing = payments.get(id) || { type: 'wallet_deposit', checkoutRequestId: id };
    payments.set(id, { ...existing, status, phone: data.phone ?? existing.phone ?? null, amount: data.amount ?? existing.amount ?? null, receipt: data.mpesa_receipt ?? data.receipt ?? null, resultDesc: data.message || '', message: data.message || `Wallet deposit ${status}.`, callback: data, updatedAt: new Date().toISOString() });
    return res.status(200).json({ ok: true });
  }
  return sendError(res, 400, `Unsupported callback event: ${String(data.event || 'missing event')}`);
});

app.use((err, req, res, next) => {
  console.error('[SERVER_ERROR]', err);
  return sendError(res, 500, err.message || 'Unexpected server error.');
});

app.listen(PORT, () => console.log(`Payment backend listening on port ${PORT}`));
