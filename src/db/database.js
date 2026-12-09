const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { parseUsdtToE8, formatE8ToUsdt } = require('../utils/formatters');

class StoreDatabase {
  constructor(dbPath, defaultConfig = {}) {
    this.dbPath = dbPath;
    this.defaultConfig = defaultConfig;

    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    this._settingsCache = new Map();
    this._initPragmas();
    this._initSchema();
    this._loadSettingsCache();
    this._seedDefaults();
  }

  _loadSettingsCache() {
    this._settingsCache.clear();
    const rows = this.db.prepare('SELECT key, value FROM settings').all();
    for (const r of rows) {
      this._settingsCache.set(r.key, r.value);
    }
  }

  _initPragmas() {
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        telegram_id INTEGER PRIMARY KEY,
        username TEXT,
        first_name TEXT,
        last_name TEXT,
        is_banned INTEGER NOT NULL DEFAULT 0,
        total_orders INTEGER NOT NULL DEFAULT 0,
        total_spent_e8 TEXT NOT NULL DEFAULT '0',
        created_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stock_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        credentials TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'AVAILABLE',
        sold_order_code TEXT,
        buyer_telegram_id INTEGER,
        added_by INTEGER,
        created_at INTEGER NOT NULL,
        sold_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_stock_status ON stock_items(status);

      CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_code TEXT NOT NULL UNIQUE,
        telegram_id INTEGER NOT NULL,
        username TEXT,
        product_name TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        is_bulk INTEGER NOT NULL DEFAULT 0,
        unit_price_usdt TEXT NOT NULL,
        total_usdt TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        delivered_credentials_json TEXT,
        shortfall_qty INTEGER NOT NULL DEFAULT 0,
        binance_order_id TEXT,
        binance_tx_id TEXT,
        created_at_ms INTEGER NOT NULL,
        binance_created_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        completed_at_ms INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_orders_user_status ON orders(telegram_id, status);
      CREATE INDEX IF NOT EXISTS idx_orders_status_expiry ON orders(status, expires_at_ms);

      CREATE TABLE IF NOT EXISTS verified_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_code TEXT NOT NULL UNIQUE,
        telegram_id INTEGER NOT NULL,
        source TEXT NOT NULL,
        binance_order_id TEXT NOT NULL UNIQUE,
        binance_transaction_id TEXT NOT NULL UNIQUE,
        submitted_key TEXT NOT NULL UNIQUE,
        submitted_raw TEXT NOT NULL,
        amount_usdt TEXT NOT NULL,
        amount_e8 TEXT NOT NULL,
        currency TEXT NOT NULL,
        transaction_time_ms INTEGER NOT NULL,
        payer_name TEXT,
        note TEXT,
        integrity_hash TEXT NOT NULL UNIQUE,
        raw_payload TEXT NOT NULL,
        verified_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS security_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        telegram_id INTEGER NOT NULL,
        username TEXT,
        order_code TEXT,
        event_type TEXT NOT NULL,
        submitted_input TEXT,
        details TEXT,
        created_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_security_user_time ON security_logs(telegram_id, created_at_ms);
    `);
  }

  _seedDefaults() {
    const now = Date.now();
    const defaults = {
      product_name: 'Gemini Ultra — 1 Month (20x Package)',
      product_description:
        '✨ Google Gemini Ultra 1-Month Subscription (20x Usage Tier)\n' +
        '⚡ 100% Automated Instant Delivery after Binance Pay Verification\n' +
        '🔒 Private Access • High Speed • Full Term Warranty',
      single_price_usdt: '35.00',
      bulk_price_usdt: '22.00',
      bulk_min_qty: '5',
      min_order_qty: '1',
      max_order_qty: '20',
      binance_pay_id: this.defaultConfig?.binance?.payId || '',
      binance_pay_name: this.defaultConfig?.binance?.payName || 'Gemini Ultra Store',
      support_username: this.defaultConfig?.supportUsername || '',
      strict_note_match: this.defaultConfig?.binance?.strictNoteMatch ? 'true' : 'false',
      enable_onchain_deposit: this.defaultConfig?.binance?.enableOnchainDepositCheck
        ? 'true'
        : 'false',
      store_active: 'true',
    };

    const insertStmt = this.db.prepare(
      'INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)'
    );

    for (const [key, val] of Object.entries(defaults)) {
      insertStmt.run(key, String(val ?? ''), now);
    }

    this._loadSettingsCache();

    // Sync non-empty .env overrides if DB still has empty placeholder for payId / support
    if (this.defaultConfig?.binance?.payId && !this.getSetting('binance_pay_id')) {
      this.setSetting('binance_pay_id', this.defaultConfig.binance.payId);
    }
    if (this.defaultConfig?.supportUsername && !this.getSetting('support_username')) {
      this.setSetting('support_username', this.defaultConfig.supportUsername);
    }
  }

  /**
   * Executes a synchronous callback inside an atomic SQLite IMMEDIATE transaction.
   */
  runInTransaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch (_) {}
      throw err;
    }
  }

  close() {
    this.db.close();
  }

  // ==========================================
  // SETTINGS (IN-MEMORY WRITE-THROUGH CACHE)
  // ==========================================
  getSetting(key, fallback = '') {
    if (this._settingsCache.has(key)) {
      return this._settingsCache.get(key);
    }
    return fallback;
  }

  getAllSettings() {
    const map = {};
    for (const [k, v] of this._settingsCache.entries()) {
      map[k] = v;
    }
    return map;
  }

  setSetting(key, value) {
    const k = String(key);
    const v = String(value ?? '');
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(k, v, Date.now());
    this._settingsCache.set(k, v);
  }

  getDynamicAdminIds() {
    const raw = this.getSetting('dynamic_admin_ids', '');
    if (!raw) return [];
    return raw
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
  }

  addDynamicAdmin(telegramId) {
    const id = Number(telegramId);
    if (!Number.isInteger(id) || id <= 0) return;
    const set = new Set(this.getDynamicAdminIds());
    set.add(id);
    this.setSetting('dynamic_admin_ids', [...set].join(','));
  }

  // ==========================================
  // USERS
  // ==========================================
  upsertUser(tgUser) {
    if (!tgUser || !tgUser.id) return null;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO users (telegram_id, username, first_name, last_name, created_at, last_active_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(telegram_id) DO UPDATE SET
           username = excluded.username,
           first_name = excluded.first_name,
           last_name = excluded.last_name,
           last_active_at = excluded.last_active_at`
      )
      .run(
        Number(tgUser.id),
        tgUser.username ?? null,
        tgUser.first_name ?? null,
        tgUser.last_name ?? null,
        now,
        now
      );

    return this.getUser(tgUser.id);
  }

  getUser(telegramId) {
    const row = this.db
      .prepare('SELECT * FROM users WHERE telegram_id = ?')
      .get(Number(telegramId));
    return row ? { ...row } : null;
  }

  setUserBan(telegramId, banned) {
    const res = this.db
      .prepare('UPDATE users SET is_banned = ? WHERE telegram_id = ?')
      .run(banned ? 1 : 0, Number(telegramId));
    return Number(res.changes) > 0;
  }

  getAllActiveUserIds() {
    const rows = this.db
      .prepare('SELECT telegram_id FROM users WHERE is_banned = 0 ORDER BY created_at ASC')
      .all();
    return rows.map((r) => Number(r.telegram_id));
  }

  getUserCount() {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM users').get();
    return Number(row?.cnt || 0);
  }

  // ==========================================
  // STOCK MANAGEMENT
  // ==========================================
  getAvailableStockCount() {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM stock_items WHERE status = 'AVAILABLE'")
      .get();
    return Number(row?.cnt || 0);
  }

  getStockStats() {
    const available = this.getAvailableStockCount();
    const soldRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM stock_items WHERE status = 'SOLD'")
      .get();
    return {
      available,
      sold: Number(soldRow?.cnt || 0),
    };
  }

  addStockBulk(lines, addedByTelegramId) {
    const now = Date.now();
    const cleanedLines = lines
      .map((l) => String(l).trim())
      .filter(Boolean);

    let added = 0;
    let duplicates = 0;

    const stmt = this.db.prepare(
      'INSERT OR IGNORE INTO stock_items (credentials, status, added_by, created_at) VALUES (?, ?, ?, ?)'
    );

    this.runInTransaction(() => {
      for (const item of cleanedLines) {
        const res = stmt.run(item, 'AVAILABLE', Number(addedByTelegramId || 0), now);
        if (Number(res.changes) > 0) {
          added += 1;
        } else {
          duplicates += 1;
        }
      }
    });

    return { added, duplicates, totalSubmitted: cleanedLines.length };
  }

  listAvailableStock(limit = 30) {
    return this.db
      .prepare(
        "SELECT id, credentials, created_at FROM stock_items WHERE status = 'AVAILABLE' ORDER BY id ASC LIMIT ?"
      )
      .all(Number(limit))
      .map((r) => ({ ...r }));
  }

  deleteAvailableStockById(stockId) {
    const res = this.db
      .prepare("DELETE FROM stock_items WHERE id = ? AND status = 'AVAILABLE'")
      .run(Number(stockId));
    return Number(res.changes) > 0;
  }

  clearAllAvailableStock() {
    const res = this.db
      .prepare("DELETE FROM stock_items WHERE status = 'AVAILABLE'")
      .run();
    return Number(res.changes);
  }

  // ==========================================
  // ORDERS & ATOMIC PAYMENT SETTLEMENT
  // ==========================================
  generateUniqueOrderCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    for (let attempt = 0; attempt < 20; attempt++) {
      let suffix = '';
      const bytes = crypto.randomBytes(6);
      for (let i = 0; i < 6; i++) {
        suffix += alphabet[bytes[i] % alphabet.length];
      }
      const code = `GS-${suffix}`;
      const exists = this.db
        .prepare('SELECT 1 FROM orders WHERE order_code = ?')
        .get(code);
      if (!exists) return code;
    }
    return `GS-${Date.now().toString(36).toUpperCase()}`;
  }

  expireStaleOrders() {
    const now = Date.now();
    const res = this.db
      .prepare(
        "UPDATE orders SET status = 'EXPIRED' WHERE status = 'PENDING' AND expires_at_ms <= ?"
      )
      .run(now);
    return Number(res.changes);
  }

  getUserPendingOrders(telegramId) {
    this.expireStaleOrders();
    return this.db
      .prepare(
        "SELECT * FROM orders WHERE telegram_id = ? AND status = 'PENDING' ORDER BY created_at_ms DESC"
      )
      .all(Number(telegramId))
      .map((r) => ({ ...r }));
  }

  getUserRecentOrders(telegramId, limit = 10) {
    this.expireStaleOrders();
    return this.db
      .prepare(
        'SELECT * FROM orders WHERE telegram_id = ? ORDER BY created_at_ms DESC LIMIT ?'
      )
      .all(Number(telegramId), Number(limit))
      .map((r) => ({ ...r }));
  }

  getOrderByCode(orderCode) {
    if (!orderCode) return null;
    this.expireStaleOrders();
    const row = this.db
      .prepare('SELECT * FROM orders WHERE order_code = ?')
      .get(String(orderCode).trim().toUpperCase());
    return row ? { ...row } : null;
  }

  createOrder({
    telegramId,
    username,
    productName,
    quantity,
    isBulk,
    unitPriceUsdt,
    totalUsdt,
    binanceNowMs,
    expiryMinutes,
    maxPendingPerUser,
  }) {
    return this.runInTransaction(() => {
      this.expireStaleOrders();

      const pendingCountRow = this.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM orders WHERE telegram_id = ? AND status = 'PENDING'"
        )
        .get(Number(telegramId));

      if (Number(pendingCountRow?.cnt || 0) >= Number(maxPendingPerUser)) {
        const err = new Error(
          `You already have ${maxPendingPerUser} pending order(s). Please pay or cancel an existing pending order first.`
        );
        err.code = 'TOO_MANY_PENDING_ORDERS';
        throw err;
      }

      const available = this.getAvailableStockCount();
      if (available < Number(quantity)) {
        const err = new Error(
          available === 0
            ? 'Out of stock right now! Please check back soon or contact Support.'
            : `Only ${available} account(s) currently in stock. Please choose ${available} or fewer.`
        );
        err.code = 'INSUFFICIENT_STOCK';
        throw err;
      }

      const now = Date.now();
      const orderCode = this.generateUniqueOrderCode();
      const expiresAtMs = now + Number(expiryMinutes) * 60 * 1000;

      this.db
        .prepare(
          `INSERT INTO orders (
            order_code, telegram_id, username, product_name, quantity, is_bulk,
            unit_price_usdt, total_usdt, status, created_at_ms, binance_created_ms, expires_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`
        )
        .run(
          orderCode,
          Number(telegramId),
          username ?? null,
          String(productName),
          Number(quantity),
          isBulk ? 1 : 0,
          String(unitPriceUsdt),
          String(totalUsdt),
          now,
          Number(binanceNowMs || now),
          expiresAtMs
        );

      return this.getOrderByCode(orderCode);
    });
  }

  cancelPendingOrder(orderCode, telegramId) {
    const res = this.db
      .prepare(
        "UPDATE orders SET status = 'CANCELLED' WHERE order_code = ? AND telegram_id = ? AND status = 'PENDING'"
      )
      .run(String(orderCode).toUpperCase(), Number(telegramId));
    return Number(res.changes) > 0;
  }

  isTxKeyUsed(lookupKey) {
    if (!lookupKey) return false;
    const key = String(lookupKey).trim().toUpperCase();
    const row = this.db
      .prepare(
        `SELECT 1 FROM verified_payments
         WHERE binance_order_id = ? OR binance_transaction_id = ? OR submitted_key = ?
         LIMIT 1`
      )
      .get(key, key, key);
    return Boolean(row);
  }

  getVerifiedPaymentByAnyId(lookupKey) {
    const key = String(lookupKey || '').trim().toUpperCase();
    const row = this.db
      .prepare(
        `SELECT * FROM verified_payments
         WHERE binance_order_id = ? OR binance_transaction_id = ? OR submitted_key = ? OR order_code = ?
         LIMIT 1`
      )
      .get(key, key, key, key);
    return row ? { ...row } : null;
  }

  /**
   * Atomically records verified Binance payment, prevents double-spend via 5 UNIQUE constraints,
   * allocates stock items, and updates user lifetime stats.
   */
  settleVerifiedOrder({ orderCode, proof }) {
    return this.runInTransaction(() => {
      const orderRow = this.db
        .prepare('SELECT * FROM orders WHERE order_code = ?')
        .get(String(orderCode).toUpperCase());

      if (!orderRow) {
        const err = new Error('Order not found.');
        err.code = 'ORDER_NOT_FOUND';
        throw err;
      }

      if (orderRow.status === 'COMPLETED' || orderRow.status === 'PAID_AWAITING_STOCK') {
        const err = new Error('This order has already been paid and processed.');
        err.code = 'ORDER_ALREADY_SETTLED';
        throw err;
      }

      const now = Date.now();

      // 1. Insert verified payment proof (throws UNIQUE constraint error if ANY key was ever used!)
      try {
        this.db
          .prepare(
            `INSERT INTO verified_payments (
              order_code, telegram_id, source, binance_order_id, binance_transaction_id,
              submitted_key, submitted_raw, amount_usdt, amount_e8, currency,
              transaction_time_ms, payer_name, note, integrity_hash, raw_payload, verified_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            orderRow.order_code,
            Number(orderRow.telegram_id),
            proof.source,
            proof.binanceOrderId,
            proof.binanceTransactionId,
            proof.submittedKey,
            proof.submittedRaw,
            proof.amountUsdt,
            proof.amountE8,
            proof.currency,
            Number(proof.transactionTimeMs),
            proof.payerName ?? null,
            proof.note ?? null,
            proof.integrityHash,
            proof.rawPayload,
            now
          );
      } catch (dbErr) {
        if (String(dbErr.message || '').includes('UNIQUE constraint failed')) {
          const dupErr = new Error('Duplicate payment detected at database lock layer.');
          dupErr.code = 'DUPLICATE_TX';
          throw dupErr;
        }
        throw dbErr;
      }

      // 2. Allocate available stock items atomically
      const stockRows = this.db
        .prepare(
          "SELECT id, credentials FROM stock_items WHERE status = 'AVAILABLE' ORDER BY id ASC LIMIT ?"
        )
        .all(Number(orderRow.quantity));

      const markSoldStmt = this.db.prepare(
        "UPDATE stock_items SET status = 'SOLD', sold_order_code = ?, buyer_telegram_id = ?, sold_at = ? WHERE id = ? AND status = 'AVAILABLE'"
      );

      const deliveredCredentials = [];
      for (const item of stockRows) {
        const res = markSoldStmt.run(
          orderRow.order_code,
          Number(orderRow.telegram_id),
          now,
          Number(item.id)
        );
        if (Number(res.changes) === 1) {
          deliveredCredentials.push(item.credentials);
        }
      }

      const shortfallQty = Math.max(0, Number(orderRow.quantity) - deliveredCredentials.length);
      const finalStatus = shortfallQty === 0 ? 'COMPLETED' : 'PAID_AWAITING_STOCK';

      // 3. Update order record
      this.db
        .prepare(
          `UPDATE orders
           SET status = ?,
               delivered_credentials_json = ?,
               shortfall_qty = ?,
               binance_order_id = ?,
               binance_tx_id = ?,
               completed_at_ms = ?
           WHERE order_code = ?`
        )
        .run(
          finalStatus,
          JSON.stringify(deliveredCredentials),
          shortfallQty,
          proof.binanceOrderId,
          proof.binanceTransactionId,
          now,
          orderRow.order_code
        );

      // 4. Update user lifetime spend & order counter
      const userRow = this.db
        .prepare('SELECT total_spent_e8, total_orders FROM users WHERE telegram_id = ?')
        .get(Number(orderRow.telegram_id));

      if (userRow) {
        const prevE8 = BigInt(userRow.total_spent_e8 || '0');
        const addedE8 = parseUsdtToE8(proof.amountUsdt);
        this.db
          .prepare(
            'UPDATE users SET total_orders = total_orders + 1, total_spent_e8 = ? WHERE telegram_id = ?'
          )
          .run((prevE8 + addedE8).toString(), Number(orderRow.telegram_id));
      }

      return {
        order: {
          ...orderRow,
          status: finalStatus,
          shortfall_qty: shortfallQty,
          binance_order_id: proof.binanceOrderId,
          binance_tx_id: proof.binanceTransactionId,
          completed_at_ms: now,
        },
        deliveredCredentials,
        shortfallQty,
      };
    });
  }

  /**
   * Allows Admin to fulfill remaining shortfall accounts on a PAID_AWAITING_STOCK order once restocked.
   */
  fulfillAwaitingOrderFromStock(orderCode) {
    return this.runInTransaction(() => {
      const orderRow = this.db
        .prepare('SELECT * FROM orders WHERE order_code = ?')
        .get(String(orderCode).toUpperCase());

      if (!orderRow || orderRow.status !== 'PAID_AWAITING_STOCK') {
        throw new Error('Order is not awaiting stock fulfillment.');
      }

      const needed = Number(orderRow.shortfall_qty || 0);
      const stockRows = this.db
        .prepare(
          "SELECT id, credentials FROM stock_items WHERE status = 'AVAILABLE' ORDER BY id ASC LIMIT ?"
        )
        .all(needed);

      if (stockRows.length < needed) {
        throw new Error(
          `Not enough stock yet. Need ${needed} more account(s), currently available: ${stockRows.length}.`
        );
      }

      const now = Date.now();
      const markSoldStmt = this.db.prepare(
        "UPDATE stock_items SET status = 'SOLD', sold_order_code = ?, buyer_telegram_id = ?, sold_at = ? WHERE id = ? AND status = 'AVAILABLE'"
      );

      const existing = JSON.parse(orderRow.delivered_credentials_json || '[]');
      const newlyDelivered = [];

      for (const item of stockRows) {
        markSoldStmt.run(orderRow.order_code, Number(orderRow.telegram_id), now, Number(item.id));
        existing.push(item.credentials);
        newlyDelivered.push(item.credentials);
      }

      this.db
        .prepare(
          `UPDATE orders
           SET status = 'COMPLETED',
               delivered_credentials_json = ?,
               shortfall_qty = 0,
               completed_at_ms = ?
           WHERE order_code = ?`
        )
        .run(JSON.stringify(existing), now, orderRow.order_code);

      return {
        order: this.getOrderByCode(orderRow.order_code),
        allCredentials: existing,
        newlyDelivered,
      };
    });
  }

  // ==========================================
  // SECURITY LOGS & ANALYTICS
  // ==========================================
  logSecurityEvent({ telegramId, username, orderCode, eventType, submittedInput, details }) {
    this.db
      .prepare(
        `INSERT INTO security_logs (
          telegram_id, username, order_code, event_type, submitted_input, details, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        Number(telegramId),
        username ?? null,
        orderCode ?? null,
        String(eventType),
        submittedInput ? String(submittedInput).slice(0, 150) : null,
        details ? String(details).slice(0, 500) : null,
        Date.now()
      );
  }

  countRecentVerifyFailures(telegramId, windowMs = 10 * 60 * 1000) {
    const since = Date.now() - windowMs;
    const row = this.db
      .prepare(
        'SELECT COUNT(*) AS cnt FROM security_logs WHERE telegram_id = ? AND created_at_ms >= ?'
      )
      .get(Number(telegramId), since);
    return Number(row?.cnt || 0);
  }

  getRecentSecurityLogs(limit = 15) {
    return this.db
      .prepare('SELECT * FROM security_logs ORDER BY created_at_ms DESC LIMIT ?')
      .all(Number(limit))
      .map((r) => ({ ...r }));
  }

  getRecentOrders(limit = 15) {
    this.expireStaleOrders();
    return this.db
      .prepare('SELECT * FROM orders ORDER BY created_at_ms DESC LIMIT ?')
      .all(Number(limit))
      .map((r) => ({ ...r }));
  }

  getDashboardStats() {
    this.expireStaleOrders();
    const users = this.getUserCount();
    const stock = this.getStockStats();
    const completedOrdersRow = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(quantity), 0) AS units FROM orders WHERE status IN ('COMPLETED', 'PAID_AWAITING_STOCK')"
      )
      .get();
    const pendingOrdersRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM orders WHERE status = 'PENDING'")
      .get();
    const awaitingStockRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM orders WHERE status = 'PAID_AWAITING_STOCK'")
      .get();
    const payments = this.db
      .prepare('SELECT amount_e8 FROM verified_payments')
      .all();

    let totalRevenueE8 = 0n;
    for (const p of payments) {
      totalRevenueE8 += BigInt(p.amount_e8 || '0');
    }

    const flaggedRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM security_logs')
      .get();

    return {
      totalUsers: users,
      availableStock: stock.available,
      soldStock: stock.sold,
      completedOrders: Number(completedOrdersRow?.cnt || 0),
      unitsSold: Number(completedOrdersRow?.units || 0),
      pendingOrders: Number(pendingOrdersRow?.cnt || 0),
      awaitingStockOrders: Number(awaitingStockRow?.cnt || 0),
      totalRevenueUsdt: formatE8ToUsdt(totalRevenueE8, 2),
      securityFlags: Number(flaggedRow?.cnt || 0),
    };
  }
}

module.exports = { StoreDatabase };
