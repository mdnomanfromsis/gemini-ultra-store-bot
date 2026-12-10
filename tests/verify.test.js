const test = require('node:test');
const assert = require('node:assert/strict');

const { calculateTierPricing } = require('../src/utils/formatters');
const { StoreDatabase } = require('../src/db/database');
const {
  BybitPayService,
  isExcludedBybitChain,
  sanitizeSubmittedTxId,
} = require('../src/services/bybitPay');

function createMockBybitFetch({ depositsFn, serverTimeSec = 1765280000 }) {
  return async (url) => {
    const u = new URL(url);
    if (u.pathname === '/v5/market/time') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            retCode: 0,
            retMsg: 'OK',
            result: { timeSecond: String(serverTimeSec) },
            time: serverTimeSec * 1000,
          };
        },
      };
    }
    if (u.pathname === '/v5/user/query-api') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            retCode: 0,
            retMsg: '',
            result: { userID: 241960310, readOnly: 1 },
          };
        },
      };
    }
    if (u.pathname === '/v5/asset/coin/query-info') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            retCode: 0,
            retMsg: 'success',
            result: {
              rows: [
                {
                  coin: 'USDT',
                  chains: [
                    { chain: 'BSC', chainType: 'BNB Smart Chain', chainDeposit: '1', confirmation: '60' },
                    { chain: 'TRX', chainType: 'TRX', chainDeposit: '1', confirmation: '20' },
                    { chain: 'TON', chainType: 'TON', chainDeposit: '1', confirmation: '1' },
                    { chain: 'OP.E', chainType: 'OP Mainnet(bridged)', chainDeposit: '1', confirmation: '30' },
                    { chain: 'BERA', chainType: 'Berachain', chainDeposit: '0', confirmation: '12' },
                  ],
                },
              ],
            },
          };
        },
      };
    }
    if (u.pathname === '/v5/asset/deposit/query-address') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            retCode: 0,
            retMsg: 'success',
            result: {
              coin: 'USDT',
              chains: [
                { chain: 'BSC', chainType: 'BSC (BEP20)', addressDeposit: '0x9f0d23e23e5387c9f06b841d32c30f160bbb97ec', tagDeposit: '' },
                { chain: 'TRX', chainType: 'TRON (TRC20)', addressDeposit: 'THHB3ba12CpThEYmeoN1KefL6j8mQKNe2g', tagDeposit: '' },
                { chain: 'TON', chainType: 'TON', addressDeposit: 'UQATy94H1y9rj63njZxJQ0xyh_gfNdkIV1UwlnV1voEFFUaC', tagDeposit: '' },
                { chain: 'OP.E', chainType: 'OP Mainnet(bridged)', addressDeposit: '0x9f0d23e23e5387c9f06b841d32c30f160bbb97ec', tagDeposit: '' },
              ],
            },
          };
        },
      };
    }
    if (u.pathname === '/v5/asset/deposit/query-record') {
      const list = depositsFn ? await depositsFn(u.searchParams) : [];
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            retCode: 0,
            retMsg: 'success',
            result: { rows: list, nextPageCursor: '' },
          };
        },
      };
    }
    throw new Error(`Unexpected URL in mock Bybit fetch: ${url}`);
  };
}

test('Minimum Quantity >= 2 & Tiered Pricing: $35 (2-4) and $22 bulk (5-Unlimited)', () => {
  const settings = {
    single_price_usdt: '35.00',
    bulk_price_usdt: '22.00',
    bulk_min_qty: 5,
    min_order_qty: 2,
    max_order_qty: 100000,
  };

  assert.throws(() => calculateTierPricing(0, settings));
  assert.throws(() => calculateTierPricing(1, settings), /Minimum order is 2 accounts/);

  const p2 = calculateTierPricing(2, settings);
  assert.equal(p2.isBulk, false);
  assert.equal(p2.totalFormatted, '70.00');

  const p4 = calculateTierPricing(4, settings);
  assert.equal(p4.showBulkUpgradeTip, true);
  assert.equal(p4.totalFormatted, '140.00');

  const p5 = calculateTierPricing(5, settings);
  assert.equal(p5.isBulk, true);
  assert.equal(p5.totalFormatted, '110.00');
});

test('Explorer URL & TxHash sanitizer + BSC exclusion check', () => {
  const tron = sanitizeSubmittedTxId(
    'https://tronscan.org/#/transaction/9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b'
  );
  assert.equal(tron.valid, true);
  assert.equal(tron.cleaned, '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b');

  assert.equal(isExcludedBybitChain('BSC', 'BSC (BEP20)'), true);
  assert.equal(isExcludedBybitChain('BEP20'), true);
  assert.equal(isExcludedBybitChain('TRX', 'TRON (TRC20)'), false);
  assert.equal(isExcludedBybitChain('TON', 'TON'), false);
  assert.equal(isExcludedBybitChain('OP.E', 'OP Mainnet(bridged)'), false);
});

test('Bybit V5 USDT Networks (BSC Skipped), Deposit Verification & Zero-Stock Wallet Fallback', async () => {
  const db = new StoreDatabase(':memory:', {});
  db.upsertUser({ id: 5001, username: 'alice_buyer', first_name: 'Alice' });
  db.upsertUser({ id: 5002, username: 'bob_buyer', first_name: 'Bob' });

  const baseServerTimeMs = 1765280000 * 1000;
  let mockDeposits = [];

  const bybitPay = new BybitPayService({
    getCredentials: () => ({
      apiKey: 'test_bybit_readonly_key',
      apiSecret: 'test_bybit_readonly_secret',
      baseUrl: 'https://api.bybit.com',
    }),
    fetchImpl: createMockBybitFetch({
      depositsFn: async () => mockDeposits,
      serverTimeSec: 1765280000,
    }),
  });

  // 1. BSC MUST be skipped; TRX, TON, OP.E MUST be active
  const nets = await bybitPay.getUsdtDepositNetworks();
  assert.deepEqual(
    nets.map((n) => n.network),
    ['TRX', 'TON', 'OP.E']
  );
  assert.ok(!nets.some((n) => n.network === 'BSC'));

  await assert.rejects(() => bybitPay.getUsdtDepositAddress('BSC'), /BSC \(BEP20\) network is disabled/);

  const trcAddr = await bybitPay.getUsdtDepositAddress('TRX');
  assert.equal(trcAddr.address, 'THHB3ba12CpThEYmeoN1KefL6j8mQKNe2g');

  // 2. Zero stock order -> verify Bybit status=1 (pending) vs status=3 (confirmed)
  const zeroStockOrder = db.createOrder({
    telegramId: 5001,
    username: 'alice_buyer',
    productName: 'Gemini Ultra — 1 Month (20x Package)',
    quantity: 2,
    isBulk: false,
    unitPriceUsdt: '35.00',
    totalUsdt: '70.00',
    paymentMethod: 'USDT_CHAIN',
    paymentNetwork: 'TRX',
    paymentNetworkName: 'TRON (TRC20)',
    depositAddress: trcAddr.address,
    exchangeNowMs: baseServerTimeMs,
    expiryMinutes: 30,
    maxPendingPerUser: 2,
  });

  // Status 1 on Bybit = toBeConfirmed (must NOT deliver yet!)
  mockDeposits = [
    {
      id: 'bybit_dep_1001',
      coin: 'USDT',
      chain: 'TRX',
      amount: '70.00',
      txID: '8f7e6d5c4b3a291807f6e5d4c3b2a1908f7e6d5c4b3a291807f6e5d4c3b2a190',
      status: 1,
      toAddress: 'THHB3ba12CpThEYmeoN1KefL6j8mQKNe2g',
      confirmations: '5',
      successAt: String(baseServerTimeMs + 15_000),
    },
  ];
  const pendingCheck = await bybitPay.verifyOrderPayment({
    order: zeroStockOrder,
    rawSubmittedId: '8f7e6d5c4b3a291807f6e5d4c3b2a1908f7e6d5c4b3a291807f6e5d4c3b2a190',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(pendingCheck.verified, false);
  assert.equal(pendingCheck.code, 'DEPOSIT_PENDING');

  // Status 3 on Bybit = finalized success!
  mockDeposits[0].status = 3;
  mockDeposits[0].confirmations = '20';

  const confirmedCheck = await bybitPay.verifyOrderPayment({
    order: zeroStockOrder,
    rawSubmittedId:
      'https://tronscan.org/#/transaction/8f7e6d5c4b3a291807f6e5d4c3b2a1908f7e6d5c4b3a291807f6e5d4c3b2a190',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(confirmedCheck.verified, true);
  assert.equal(confirmedCheck.proof.source, 'BYBIT_USDT_TRX');

  const settledNoStock = db.settleVerifiedOrder({
    orderCode: zeroStockOrder.order_code,
    proof: confirmedCheck.proof,
  });
  assert.equal(settledNoStock.outcome, 'CREDITED_TO_BALANCE');
  assert.equal(db.getUserWalletBalance(5001).balanceUsdt, '70.00');

  // Replay MUST be blocked
  const replay = await bybitPay.verifyOrderPayment({
    order: zeroStockOrder,
    rawSubmittedId: '8f7e6d5c4b3a291807f6e5d4c3b2a1908f7e6d5c4b3a291807f6e5d4c3b2a190',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(replay.verified, false);
  assert.equal(replay.code, 'DUPLICATE_TX');

  // Admin uploads 10 stock & fulfills Alice + Bob buys 5 bulk ($110) via TON
  db.addStockBulk(
    Array.from({ length: 10 }, (_, i) => `gemini_${i + 1}@gmail.com:Pass#${i + 1}`),
    8920052271
  );
  const fulfilled = db.fulfillAwaitingOrderFromStock(zeroStockOrder.order_code);
  assert.equal(fulfilled.order.status, 'COMPLETED');
  assert.equal(db.getUserWalletBalance(5001).balanceUsdt, '0.00');
  assert.equal(db.getAvailableStockCount(), 8);

  const tonAddr = await bybitPay.getUsdtDepositAddress('TON');
  const bobBulkOrder = db.createOrder({
    telegramId: 5002,
    username: 'bob_buyer',
    productName: 'Gemini Ultra — 1 Month (20x Package)',
    quantity: 5,
    isBulk: true,
    unitPriceUsdt: '22.00',
    totalUsdt: '110.00',
    paymentMethod: 'USDT_CHAIN',
    paymentNetwork: 'TON',
    paymentNetworkName: 'TON',
    depositAddress: tonAddr.address,
    exchangeNowMs: baseServerTimeMs + 30_000,
    expiryMinutes: 30,
    maxPendingPerUser: 2,
  });

  mockDeposits = [
    {
      id: 'bybit_dep_2002',
      coin: 'USDT',
      chain: 'TON',
      amount: '110.00',
      txID: 'ton_tx_hash_998877665544332211',
      status: 3,
      toAddress: tonAddr.address,
      confirmations: '1',
      successAt: String(baseServerTimeMs + 40_000),
    },
  ];

  const bobVerify = await bybitPay.verifyOrderPayment({
    order: bobBulkOrder,
    rawSubmittedId: 'ton_tx_hash_998877665544332211',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(bobVerify.verified, true);

  const bobSettled = db.settleVerifiedOrder({
    orderCode: bobBulkOrder.order_code,
    proof: bobVerify.proof,
  });
  assert.equal(bobSettled.outcome, 'DELIVERED');
  assert.equal(bobSettled.deliveredCredentials.length, 5);
  assert.equal(db.getAvailableStockCount(), 3);

  db.close();
});

test('Bot Handlers, Broadcast Engine & Bybit Admin Helpers wire up cleanly', async () => {
  const { Telegraf, Markup } = require('telegraf');
  const { registerUserHandlers } = require('../src/handlers/userHandlers');
  const { registerAdminHandlers } = require('../src/handlers/adminHandlers');
  const { executeBroadcast } = require('../src/services/broadcastService');
  const { copyTextButton } = require('../src/utils/deliveryHelper');

  const kb = Markup.inlineKeyboard([[copyTextButton('📋 Copy Address', 'THHB3ba12CpThEYmeoN1KefL6j8mQKNe2g')]]);
  assert.deepEqual(kb.reply_markup.inline_keyboard[0][0], {
    text: '📋 Copy Address',
    copy_text: { text: 'THHB3ba12CpThEYmeoN1KefL6j8mQKNe2g' },
  });

  const db = new StoreDatabase(':memory:', {
    supportUsername: 'GeminiSupport',
  });
  const bybitPay = new BybitPayService({
    getCredentials: () => ({ apiKey: 'k', apiSecret: 's', baseUrl: 'https://api.bybit.com' }),
  });

  const bot = new Telegraf('123456789:AAH_test_dummy_token_for_wiring_check');
  const sessions = new Map();
  const mockConfig = {
    adminIds: new Set([8920052271]),
    isAdmin: (id) => id === 8920052271,
    supportUsername: 'GeminiSupport',
    bybit: { apiKey: 'k', apiSecret: 's', baseUrl: 'https://api.bybit.com' },
    security: { orderExpiryMinutes: 30, maxPendingOrdersPerUser: 2, maxVerifyAttemptsPer10Min: 5 },
  };

  registerAdminHandlers({ bot, db, bybitPay, config: mockConfig, sessions });
  registerUserHandlers({ bot, db, bybitPay, config: mockConfig, sessions });

  const bcastStats = await executeBroadcast({
    telegram: { async copyMessage() { return true; } },
    sourceChatId: 8920052271,
    sourceMessageId: 1,
    userIds: [101, 202],
  });
  assert.equal(bcastStats.sent, 2);

  db.close();
});
