'use strict';

require('dotenv').config();
const express = require('express');
const cors = require('cors');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const PRINTPAY_API_KEY = process.env.PRINTPAY_API_KEY;
const PRINTPAY_BASE_URL = 'https://printpay.co.ke/api';
const STK_ENDPOINT = `${PRINTPAY_BASE_URL}/stk_push`;

// Public frontend is hosted separately. Restrict origins here when its domain is known.
app.use(cors({ origin: '*', methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Content-Type'] }));
app.use(express.json({ limit: '32kb' }));
app.use(express.urlencoded({ extended: false, limit: '32kb' }));

function normalizeKenyanPhone(value) {
  const input = String(value || '').replace(/[\s-]/g, '');
  if (/^0[17]\d{8}$/.test(input)) return `254${input.slice(1)}`;
  if (/^[17]\d{8}$/.test(input)) return `254${input}`;
  if (/^254[17]\d{8}$/.test(input)) return input;
  return null;
}

function sendProviderError(res, error) {
  const providerResponse = error.response;
  if (providerResponse) {
    return res.status(providerResponse.status >= 400 && providerResponse.status <= 599 ? providerResponse.status : 502).json({
      ok: false,
      source: 'PrintPay',
      http_status: providerResponse.status,
      error: providerResponse.data,
      message: providerResponse.data?.message || providerResponse.data?.error || 'PrintPay rejected the request.'
    });
  }
  return res.status(502).json({
    ok: false,
    source: 'backend',
    message: error.name === 'AbortError' ? 'PrintPay request timed out.' : error.message,
    error: error.message
  });
}

async function printPayRequest(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const raw = await response.text();
    let data;
    try { data = raw ? JSON.parse(raw) : {}; } catch { data = { raw_response: raw }; }
    if (!response.ok) {
      const error = new Error(data?.message || data?.error || `PrintPay HTTP ${response.status}`);
      error.response = { status: response.status, data };
      throw error;
    }
    return data;
  } finally {
    clearTimeout(timeout);
  }
}

app.get('/health', (_req, res) => res.json({ ok: true, service: 'PrintPay C2B collection backend' }));

app.post('/api/payments/stk', async (req, res) => {
  if (!PRINTPAY_API_KEY) {
    return res.status(500).json({ ok: false, message: 'Backend configuration error: PRINTPAY_API_KEY is not set.' });
  }

  const phone_number = normalizeKenyanPhone(req.body.phone_number || req.body.phone);
  const amount = Number(req.body.amount);
  if (!phone_number) return res.status(400).json({ ok: false, message: 'Enter a valid Kenyan M-Pesa number: 07XXXXXXXX, 01XXXXXXXX, 7XXXXXXXX or 254XXXXXXXXX.' });
  if (!Number.isSafeInteger(amount) || amount < 1) return res.status(400).json({ ok: false, message: 'Amount must be a whole number of at least KES 1.' });

  const form = new URLSearchParams({
    x_api_key: PRINTPAY_API_KEY,
    phone_number,
    amount: String(amount)
  });

  try {
    const data = await printPayRequest(STK_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString()
    });
    return res.status(200).json({ ok: true, source: 'PrintPay', data });
  } catch (error) {
    console.error('PrintPay STK error:', error.response?.data || error.message);
    return sendProviderError(res, error);
  }
});

app.get('/api/payments/status/:checkoutId', async (req, res) => {
  if (!PRINTPAY_API_KEY) return res.status(500).json({ ok: false, message: 'Backend configuration error: PRINTPAY_API_KEY is not set.' });
  const checkoutId = String(req.params.checkoutId || '').trim();
  if (!checkoutId || checkoutId.length > 180) return res.status(400).json({ ok: false, message: 'A valid checkout ID is required.' });

  try {
    const url = new URL(STK_ENDPOINT);
    url.searchParams.set('check_status', checkoutId);
    const data = await printPayRequest(url.toString(), { method: 'GET' });
    return res.json({ ok: true, source: 'PrintPay', data });
  } catch (error) {
    console.error('PrintPay status error:', error.response?.data || error.message);
    return sendProviderError(res, error);
  }
});

// Callback receiver for merchant configuration. The docs show an illustrative payload
// but do not specify a signature scheme. Therefore callbacks are acknowledged for delivery
// only; the frontend confirms payment using PrintPay's documented status endpoint.
app.post('/api/printpay/callback', (req, res) => {
  console.log('PrintPay callback received:', JSON.stringify(req.body));
  return res.status(200).json({ received: true, verification: 'Use the PrintPay status endpoint for authoritative payment confirmation.' });
});

app.use((err, _req, res, _next) => {
  console.error('Backend error:', err);
  res.status(400).json({ ok: false, message: err.message || 'Invalid request.' });
});

app.listen(PORT, () => console.log(`PrintPay C2B backend listening on port ${PORT}`));
