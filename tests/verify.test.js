const test = require('node:test');
const assert = require('node:assert/strict');

const {
  calculateTierPricing,
  parseUsdtToE8,
  formatE8ToUsdt,
} = require('../src/utils/formatters');
const { StoreDatabase } = require('../src/db/database');
const { BinancePayService } = require('../src/services/binancePay');

function createMockFetch(payTransactionsFn, serverTimeMs = 1765280000000) {
  return async (url) => {
    const u = new URL(url);
    if (u.pathname === '/api/v3/time') {
      return {
        ok: true,
        status: 200,
        async json() {
          return { serverTime: serverTimeMs };
        },
      };
    }
    if (u.pathname === '/sapi/v1/pay/transactions') {
      const list = await payTransactionsFn(u.searchParams);
      return {
        ok: true,
        status: 200,
        async json() {
          return { code: '000000', message: 'success', data: list, success: true };
        },
      };
    }
    throw new Error(`Unexpected URL in mock fetch: ${url}`);
  };
}

test('Tiered Pricing: $35 single (1-4) and $22 bulk (5-20)', () => {
  const settings = {
    single_price_usdt: '35.00',
    bulk_price_usdt: '22.00',
    bulk_min_qty: 5,
    min_order_qty: 1,
    max_order_qty: 20,
  };

  const p1 = calculateTierPricing(1, settings);
  assert.equal(p1.isBulk, false);
  assert.equal(p1.unitPriceFormatted, '35.00');
  assert.equal(p1.totalFormatted, '35.00');
  assert.equal(p1.showBulkUpgradeTip, false);

  const p4 = calculateTierPricing(4, settings);
  assert.equal(p4.isBulk, false);
  assert.equal(p4.totalFormatted, '140.00');
  // 4 * $35 = $140 >= 5 * $22 ($110), so smart bulk upgrade tip triggers!
  assert.equal(p4.showBulkUpgradeTip, true);

  const p5 = calculateTierPricing(5, settings);
  assert.equal(p5.isBulk, true);
  assert.equal(p5.unitPriceFormatted, '22.00');
  assert.equal(p5.totalFormatted, '110.00');
  assert.equal(p5.savingsFormatted, '65.00');

  const p20 = calculateTierPricing(20, settings);
  assert.equal(p20.isBulk, true);
  assert.equal(p20.unitPriceFormatted, '22.00');
  assert.equal(p20.totalFormatted, '440.00');
  assert.equal(p20.savingsFormatted, '260.00');

  assert.throws(() => calculateTierPricing(0, settings));
  assert.throws(() => calculateTierPricing(21, settings));
});

test('Exact BigInt 1e8 USDT arithmetic avoids floating-point bugs', () => {
  const a = parseUsdtToE8('35.00000000');
  const b = parseUsdtToE8('22');
  assert.equal(a, 3_500_000_000n);
  assert.equal(b, 2_200_000_000n);
  assert.equal(formatE8ToUsdt(b * 5n, 2), '110.00');
});

test('High-Security Binance Pay Verification & Anti-Fraud Suite', async () => {
  const db = new StoreDatabase(':memory:', {
    binance: { payId: '998877665' },
  });

  // Seed 15 Gemini Ultra accounts into stock
  const seedLines = Array.from(
    { length: 15 },
    (_, i) => `gemini_ultra_${i + 1}@gmail.com:StrongPass#${i + 1}`
  );
  const stockAddRes = db.addStockBulk(seedLines, 1001);
  assert.equal(stockAddRes.added, 15);
  assert.equal(db.getAvailableStockCount(), 15);

  // Duplicate stock upload protection
  const dupStockRes = db.addStockBulk([seedLines[0], 'brand_new@gmail.com:Pass99'], 1001);
  assert.equal(dupStockRes.added, 1);
  assert.equal(dupStockRes.duplicates, 1);
  assert.equal(db.getAvailableStockCount(), 16);

  db.upsertUser({ id: 5001, username: 'alice_buyer', first_name: 'Alice' });
  db.upsertUser({ id: 5002, username: 'mallory_attacker', first_name: 'Mallory' });

  const baseServerTime = 1765280000000;
  let mockTransactions = [];

  const binancePay = new BinancePayService({
    getCredentials: () => ({
      payId: '998877665',
      apiKey: 'test_readonly_api_key',
      apiSecret: 'test_readonly_api_secret',
      baseUrl: 'https://api.binance.com',
      strictNoteMatch: false,
      enableOnchainDepositCheck: false,
    }),
    fetchImpl: createMockFetch(async () => mockTransactions, baseServerTime),
  });

  // 1. Create a 5-account Bulk Order ($110.00 USDT)
  const bulkOrder = db.createOrder({
    telegramId: 5001,
    username: 'alice_buyer',
    productName: 'Gemini Ultra — 1 Month (20x Package)',
    quantity: 5,
    isBulk: true,
    unitPriceUsdt: '22.00',
    totalUsdt: '110.00',
    binanceNowMs: baseServerTime,
    expiryMinutes: 30,
    maxPendingPerUser: 2,
  });

  assert.equal(bulkOrder.total_usdt, '110.00');

  // Attack A: Wrong currency (110 TRX instead of 110 USDT)
  mockTransactions = [
    {
      orderType: 'C2C',
      orderId: '310000000000000001',
      transactionId: 'M_P_111111111111111',
      transactionTime: baseServerTime + 10_000,
      amount: '110.00000000',
      currency: 'TRX',
      receiverInfo: { binanceId: '998877665' },
      note: bulkOrder.order_code,
    },
  ];
  const wrongCurrRes = await binancePay.verifyOrderPayment({
    order: bulkOrder,
    rawSubmittedId: '310000000000000001',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(wrongCurrRes.verified, false);
  assert.equal(wrongCurrRes.code, 'WRONG_CURRENCY');

  // Attack B: Outgoing negative payment (-110.00 USDT)
  mockTransactions = [
    {
      orderType: 'C2C',
      orderId: '310000000000000002',
      transactionId: 'M_P_222222222222222',
      transactionTime: baseServerTime + 10_000,
      amount: '-110.00000000',
      currency: 'USDT',
      receiverInfo: { binanceId: '998877665' },
    },
  ];
  const outgoingRes = await binancePay.verifyOrderPayment({
    order: bulkOrder,
    rawSubmittedId: '310000000000000002',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(outgoingRes.verified, false);
  assert.equal(outgoingRes.code, 'OUTGOING_TX');

  // Attack C: Underpayment (109.99 USDT instead of 110.00 USDT)
  mockTransactions = [
    {
      orderType: 'C2C',
      orderId: '310000000000000003',
      transactionId: 'M_P_333333333333333',
      transactionTime: baseServerTime + 10_000,
      amount: '109.99000000',
      currency: 'USDT',
      receiverInfo: { binanceId: '998877665' },
    },
  ];
  const underpaidRes = await binancePay.verifyOrderPayment({
    order: bulkOrder,
    rawSubmittedId: '310000000000000003',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(underpaidRes.verified, false);
  assert.equal(underpaidRes.code, 'UNDERPAID');

  // Attack D: Stale / Old payment made 15 minutes BEFORE order creation
  mockTransactions = [
    {
      orderType: 'C2C',
      orderId: '310000000000000004',
      transactionId: 'M_P_444444444444444',
      transactionTime: baseServerTime - 15 * 60 * 1000,
      amount: '110.00000000',
      currency: 'USDT',
      receiverInfo: { binanceId: '998877665' },
    },
  ];
  const staleRes = await binancePay.verifyOrderPayment({
    order: bulkOrder,
    rawSubmittedId: '310000000000000004',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(staleRes.verified, false);
  assert.equal(staleRes.code, 'STALE_TX');

  // Attack E: Cross-order memo spoofing (Note belongs to GS-ABCDEF)
  mockTransactions = [
    {
      orderType: 'C2C',
      orderId: '310000000000000005',
      transactionId: 'M_P_555555555555555',
      transactionTime: baseServerTime + 10_000,
      amount: '110.00000000',
      currency: 'USDT',
      receiverInfo: { binanceId: '998877665' },
      note: 'Order GS-ABCDEF',
    },
  ];
  const spoofNoteRes = await binancePay.verifyOrderPayment({
    order: bulkOrder,
    rawSubmittedId: '310000000000000005',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(spoofNoteRes.verified, false);
  assert.equal(spoofNoteRes.code, 'CROSS_ORDER_NOTE_MISMATCH');

  // Attack F: Wrong receiver Binance Pay ID
  mockTransactions = [
    {
      orderType: 'C2C',
      orderId: '310000000000000006',
      transactionId: 'M_P_666666666666666',
      transactionTime: baseServerTime + 10_000,
      amount: '110.00000000',
      currency: 'USDT',
      receiverInfo: { binanceId: '111111111' },
    },
  ];
  const wrongReceiverRes = await binancePay.verifyOrderPayment({
    order: bulkOrder,
    rawSubmittedId: '310000000000000006',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(wrongReceiverRes.verified, false);
  assert.equal(wrongReceiverRes.code, 'WRONG_RECEIVER');

  // Valid Bulk Payment ($110.00 USDT) with label prefix "Order ID: 310000000000000777"
  mockTransactions = [
    {
      orderType: 'C2C',
      orderId: '310000000000000777',
      transactionId: 'M_P_777777777777777',
      transactionTime: baseServerTime + 15_000,
      amount: '110.00000000',
      currency: 'USDT',
      payerInfo: { name: 'Alice' },
      receiverInfo: { binanceId: '998877665' },
      note: bulkOrder.order_code,
    },
  ];

  const validRes = await binancePay.verifyOrderPayment({
    order: bulkOrder,
    rawSubmittedId: 'Order ID: 310000000000000777',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(validRes.verified, true);

  const settled = db.settleVerifiedOrder({
    orderCode: bulkOrder.order_code,
    proof: validRes.proof,
  });
  assert.equal(settled.order.status, 'COMPLETED');
  assert.equal(settled.deliveredCredentials.length, 5);
  assert.equal(new Set(settled.deliveredCredentials).size, 5);
  assert.equal(db.getAvailableStockCount(), 11);

  // Attack G: Mallory creates another order and tries to replay Alice's orderId OR Alice's M_P_ transactionId!
  const attackerOrder = db.createOrder({
    telegramId: 5002,
    username: 'mallory_attacker',
    productName: 'Gemini Ultra — 1 Month (20x Package)',
    quantity: 1,
    isBulk: false,
    unitPriceUsdt: '35.00',
    totalUsdt: '35.00',
    binanceNowMs: baseServerTime + 10_000,
    expiryMinutes: 30,
    maxPendingPerUser: 2,
  });

  // G1: Replay exact orderId
  const replayOrderIdRes = await binancePay.verifyOrderPayment({
    order: attackerOrder,
    rawSubmittedId: '310000000000000777',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(replayOrderIdRes.verified, false);
  assert.equal(replayOrderIdRes.code, 'DUPLICATE_TX');

  // G2: Cross-ID replay using the internal M_P_ transactionId of Alice's payment!
  const replayTxIdRes = await binancePay.verifyOrderPayment({
    order: attackerOrder,
    rawSubmittedId: 'M_P_777777777777777',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(replayTxIdRes.verified, false);
  assert.equal(replayTxIdRes.code, 'DUPLICATE_TX');

  // Attack H: Simultaneous Colluding Race Condition (Order 1 submits orderId, Order 2 submits M_P_ txId at exact same time!)
  const raceOrderA = attackerOrder;
  const raceOrderB = db.createOrder({
    telegramId: 5001,
    username: 'alice_buyer',
    productName: 'Gemini Ultra — 1 Month (20x Package)',
    quantity: 1,
    isBulk: false,
    unitPriceUsdt: '35.00',
    totalUsdt: '35.00',
    binanceNowMs: baseServerTime + 20_000,
    expiryMinutes: 30,
    maxPendingPerUser: 2,
  });

  mockTransactions = [
    {
      orderType: 'C2C',
      orderId: '310000000000000999',
      transactionId: 'M_P_999999999999999',
      transactionTime: baseServerTime + 25_000,
      amount: '35.00000000',
      currency: 'USDT',
      receiverInfo: { binanceId: '998877665' },
    },
  ];

  const [vA, vB] = await Promise.all([
    binancePay.verifyOrderPayment({
      order: raceOrderA,
      rawSubmittedId: '310000000000000999',
      isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
    }),
    binancePay.verifyOrderPayment({
      order: raceOrderB,
      rawSubmittedId: 'M_P_999999999999999',
      isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
    }),
  ]);

  assert.equal(vA.verified, true);
  assert.equal(vB.verified, true);

  // First settlement commits atomically
  const firstCommit = db.settleVerifiedOrder({
    orderCode: raceOrderA.order_code,
    proof: vA.proof,
  });
  assert.equal(firstCommit.order.status, 'COMPLETED');

  // Second settlement MUST throw DUPLICATE_TX at SQLite UNIQUE constraint layer and leak 0 stock!
  const stockBeforeSecond = db.getAvailableStockCount();
  assert.throws(
    () =>
      db.settleVerifiedOrder({
        orderCode: raceOrderB.order_code,
        proof: vB.proof,
      }),
    (err) => err.code === 'DUPLICATE_TX'
  );
  assert.equal(db.getAvailableStockCount(), stockBeforeSecond);

  const stats = db.getDashboardStats();
  assert.equal(stats.totalRevenueUsdt, '145.00'); // $110 + $35
  assert.equal(stats.unitsSold, 6); // 5 + 1

  db.close();
});

test('Bot Handlers, Broadcast Engine & Delivery Helpers wire up cleanly', async () => {
  const { Telegraf } = require('telegraf');
  const { registerUserHandlers } = require('../src/handlers/userHandlers');
  const { registerAdminHandlers } = require('../src/handlers/adminHandlers');
  const { executeBroadcast } = require('../src/services/broadcastService');
  const { buildDeliveryTxtBuffer } = require('../src/utils/deliveryHelper');

  const db = new StoreDatabase(':memory:', {
    binance: { payId: '123456789' },
    supportUsername: 'GeminiSupport',
  });
  const binancePay = new BinancePayService({
    getCredentials: () => ({
      payId: '123456789',
      apiKey: 'k',
      apiSecret: 's',
    }),
  });

  const bot = new Telegraf('123456789:AAH_test_dummy_token_for_wiring_check');
  const sessions = new Map();
  const mockConfig = {
    adminIds: new Set([999]),
    isAdmin: (id) => id === 999,
    supportUsername: 'GeminiSupport',
    binance: { payId: '123456789', payName: 'Gemini Store', apiKey: 'k', apiSecret: 's' },
    security: { orderExpiryMinutes: 30, maxPendingOrdersPerUser: 2, maxVerifyAttemptsPer10Min: 5 },
  };

  const adminRouter = registerAdminHandlers({ bot, db, binancePay, config: mockConfig, sessions });
  const userRouter = registerUserHandlers({ bot, db, binancePay, config: mockConfig, sessions });

  assert.equal(typeof adminRouter.handleAdminSessionMessage, 'function');
  assert.equal(typeof userRouter.handleUserSessionText, 'function');

  // Verify .txt bulk export builder
  const txt = buildDeliveryTxtBuffer(
    {
      order_code: 'GS-TEST01',
      product_name: 'Gemini Ultra — 1 Month (20x Package)',
      total_usdt: '110.00',
      binance_order_id: '3100001',
      completed_at_ms: Date.now(),
    },
    ['acc1@gmail.com:p1', 'acc2@gmail.com:p2']
  );
  assert.equal(txt.filename, 'Gemini_Ultra_GS-TEST01.txt');
  assert.ok(txt.buffer.toString('utf8').includes('acc1@gmail.com:p1'));

  // Verify broadcast stats accounting (delivered vs blocked 403)
  const bcastStats = await executeBroadcast({
    telegram: {
      async copyMessage(targetId) {
        if (targetId === 202) {
          const err = new Error('Forbidden: bot was blocked by the user');
          err.response = { error_code: 403 };
          throw err;
        }
        return true;
      },
    },
    sourceChatId: 999,
    sourceMessageId: 1,
    userIds: [101, 202, 303],
  });
  assert.equal(bcastStats.total, 3);
  assert.equal(bcastStats.sent, 2);
  assert.equal(bcastStats.blocked, 1);
  assert.equal(bcastStats.failed, 0);

  db.close();
});

