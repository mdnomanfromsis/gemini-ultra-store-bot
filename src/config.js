const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

function parseAdminIds(raw) {
  if (!raw) return new Set();
  const ids = String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => Number(s))
    .filter((n) => Number.isInteger(n) && n > 0);
  return new Set(ids);
}

const adminIds = parseAdminIds(process.env.ADMIN_IDS);

const config = {
  botToken: (process.env.BOT_TOKEN || '').trim(),
  adminIds,
  isAdmin(userId) {
    return adminIds.has(Number(userId));
  },
  adminClaimSecret: (process.env.ADMIN_CLAIM_SECRET || '').trim(),
  supportUsername: (process.env.SUPPORT_USERNAME || '')
    .trim()
    .replace(/^@+/, ''),

  webhook: {
    port: Number(process.env.PORT || 0),
    domain: (process.env.WEBHOOK_DOMAIN || process.env.RENDER_EXTERNAL_URL || '')
      .trim()
      .replace(/\/+$/, ''),
    secret: (process.env.WEBHOOK_SECRET || '').trim(),
  },

  bybit: {
    apiKey: (process.env.BYBIT_API_KEY || '').trim(),
    apiSecret: (process.env.BYBIT_API_SECRET || '').trim(),
    baseUrl: (process.env.BYBIT_API_BASE_URL || 'https://api.bybit.com')
      .trim()
      .replace(/\/+$/, ''),
  },

  security: {
    orderExpiryMinutes: Math.max(
      5,
      Number.parseInt(process.env.ORDER_EXPIRY_MINUTES || '30', 10) || 30
    ),
    maxPendingOrdersPerUser: Math.max(
      1,
      Number.parseInt(process.env.MAX_PENDING_ORDERS_PER_USER || '2', 10) || 2
    ),
    maxVerifyAttemptsPer10Min: Math.max(
      2,
      Number.parseInt(process.env.MAX_VERIFY_ATTEMPTS_PER_10_MIN || '5', 10) || 5
    ),
  },

  dbPath: process.env.DB_PATH
    ? path.resolve(__dirname, '..', process.env.DB_PATH.trim())
    : fs.existsSync('/var/data')
      ? '/var/data/store.db'
      : path.resolve(__dirname, '..', './data/store.db'),
};

module.exports = config;
