const test = require('node:test');
const assert = require('node:assert/strict');

const {
  calculateTierPricing,
  parseUsdtToE8,
  formatE8ToUsdt,
} = require('../src/utils/formatters');
const { StoreDatabase } = require('../src/db/database');
const { BinancePayService, sanitizeSubmittedTxId } = require('../src/services/binancePay');

function createMockFetch({ payTransactionsFn, depositsFn, serverTimeMs = 1765280000000 }) {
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
      const list = payTransactionsFn ? await payTransactionsFn(u.searchParams) : [];
      return {
        ok: true,
        status: 200,
        async json() {
          return { code: '000000', message: 'success', data: list, success: true };
        },
      };
    }
    if (u.pathname === '/sapi/v1/capital/deposit/hisrec') {
      const list = depositsFn ? await depositsFn(u.searchParams) : [];
      return {
        ok: true,
        status: 200,
        async json() {
          return list;
        },
      };
    }
    if (u.pathname === '/sapi/v1/capital/config/getall') {
      return {
        ok: true,
        status: 200,
        async json() {
          return [
            {
              coin: 'USDT',
              networkList: [
                { network: 'BSC', name: 'BNB Smart Chain (BEP20)', depositEnable: true, minConfirm: 1 },
                { network: 'TRX', name: 'Tron (TRC20)', depositEnable: true, minConfirm: 1 },
                { network: 'TON', name: 'The Open Network (TON)', depositEnable: true, minConfirm: 1, memoRegex: '^[0-9]+$' },
              ],
            },
          ];
        },
      };
    }
    if (u.pathname === '/sapi/v1/capital/deposit/address') {
      const net = u.searchParams.get('network');
      const addrMap = {
        TRX: { coin: 'USDT', address: 'TQ4PMaaTsdGW7wVoPdWPcZKBdZUVAbtjke', tag: '' },
        BSC: { coin: 'USDT', address: '0x66661573e634d704d741227816cb08c96bd55e24', tag: '' },
        TON: { coin: 'USDT', address: 'UQBchlVfpSqrgJTbKjhJTljo7urZhhVrXOur31OejPj72wbL', tag: '109283' },
      };
      return {
        ok: true,
        status: 200,
        async json() {
          return addrMap[net] || { coin: 'USDT', address: '0x00', tag: '' };
        },
      };
    }
    throw new Error(`Unexpected URL in mock fetch: ${url}`);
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

  // Selecting 0 or 1 account MUST be rejected!
  assert.throws(() => calculateTierPricing(0, settings));
  assert.throws(() => calculateTierPricing(1, settings), /Minimum order is 2 accounts/);

  const p2 = calculateTierPricing(2, settings);
  assert.equal(p2.isBulk, false);
  assert.equal(p2.unitPriceFormatted, '35.00');
  assert.equal(p2.totalFormatted, '70.00');

  const p4 = calculateTierPricing(4, settings);
  assert.equal(p4.isBulk, false);
  assert.equal(p4.totalFormatted, '140.00');
  assert.equal(p4.showBulkUpgradeTip, true);

  const p5 = calculateTierPricing(5, settings);
  assert.equal(p5.isBulk, true);
  assert.equal(p5.unitPriceFormatted, '22.00');
  assert.equal(p5.totalFormatted, '110.00');

  // Bulk 5-Unlimited works for 25 and 100 accounts at $22/acc!
  const p25 = calculateTierPricing(25, settings);
  assert.equal(p25.isBulk, true);
  assert.equal(p25.totalFormatted, '550.00');

  const p100 = calculateTierPricing(100, settings);
  assert.equal(p100.isBulk, true);
  assert.equal(p100.totalFormatted, '2200.00');
});

test('Explorer URL & TxHash sanitizer extracts clean hashes', () => {
  const bsc = sanitizeSubmittedTxId(
    'https://bscscan.com/tx/0x620138ce78a37753dab676dda87699f3666204eedc2158490485352e7fa147c0'
  );
  assert.equal(bsc.valid, true);
  assert.equal(
    bsc.cleaned,
    '0x620138ce78a37753dab676dda87699f3666204eedc2158490485352e7fa147c0'
  );

  const tron = sanitizeSubmittedTxId(
    'https://tronscan.org/#/transaction/9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b'
  );
  assert.equal(tron.valid, true);
  assert.equal(tron.cleaned, '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b');
});

test('All-Network USDT Deposit Addresses, Verification & Zero-Stock Wallet Balance Fallback', async () => {
  const db = new StoreDatabase(':memory:', {
    binance: { payId: '1278406017' },
  });

  db.upsertUser({ id: 5001, username: 'alice_buyer', first_name: 'Alice' });
  db.upsertUser({ id: 5002, username: 'bob_buyer', first_name: 'Bob' });

  const baseServerTime = 1765280000000;
  let mockPayTransactions = [];
  let mockDeposits = [];

  const binancePay = new BinancePayService({
    getCredentials: () => ({
      payId: '1278406017',
      apiKey: 'test_readonly_api_key',
      apiSecret: 'test_readonly_api_secret',
      baseUrl: 'https://api.binance.com',
      strictNoteMatch: false,
      enableOnchainDepositCheck: true,
    }),
    fetchImpl: createMockFetch({
      payTransactionsFn: async () => mockPayTransactions,
      depositsFn: async () => mockDeposits,
      serverTimeMs: baseServerTime,
    }),
  });

  // 1. Verify USDT Networks priority sorting (TRX first, BSC second, TON third)
  const nets = await binancePay.getUsdtDepositNetworks();
  assert.equal(nets.length, 3);
  assert.equal(nets[0].network, 'TRX');
  assert.equal(nets[1].network, 'BSC');
  assert.equal(nets[2].network, 'TON');

  const trcAddr = await binancePay.getUsdtDepositAddress('TRX');
  assert.equal(trcAddr.address, 'TQ4PMaaTsdGW7wVoPdWPcZKBdZUVAbtjke');

  // 2. Minimum Qty < 2 MUST fail in db.createOrder even directly
  assert.throws(
    () =>
      db.createOrder({
        telegramId: 5001,
        username: 'alice_buyer',
        productName: 'Gemini Ultra — 1 Month (20x Package)',
        quantity: 1,
        isBulk: false,
        unitPriceUsdt: '35.00',
        totalUsdt: '35.00',
        binanceNowMs: baseServerTime,
        expiryMinutes: 30,
        maxPendingPerUser: 2,
      }),
    (err) => err.code === 'MIN_QTY_VIOLATION'
  );

  // 3. ZERO STOCK in DB right now (0 accounts)! Customer MUST still be able to create & pay for an order!
  assert.equal(db.getAvailableStockCount(), 0);

  const zeroStockUsdtOrder = db.createOrder({
    telegramId: 5001,
    username: 'alice_buyer',
    productName: 'Gemini Ultra — 1 Month (20x Package)',
    quantity: 2,
    isBulk: false,
    unitPriceUsdt: '35.00',
    totalUsdt: '70.00',
    paymentMethod: 'USDT_CHAIN',
    paymentNetwork: 'TRX',
    paymentNetworkName: 'Tron (TRC20)',
    depositAddress: trcAddr.address,
    binanceNowMs: baseServerTime,
    expiryMinutes: 30,
    maxPendingPerUser: 2,
  });

  // Alice pays 70.00 USDT via TRC20 (status: 6 = credited on Binance!) and pastes Tronscan link!
  mockDeposits = [
    {
      id: '991122334455',
      amount: '70.00000000',
      coin: 'USDT',
      network: 'TRX',
      status: 6,
      address: 'TQ4PMaaTsdGW7wVoPdWPcZKBdZUVAbtjke',
      txId: '8f7e6d5c4b3a291807f6e5d4c3b2a1908f7e6d5c4b3a291807f6e5d4c3b2a190',
      insertTime: baseServerTime + 20_000,
      confirmTimes: '1/1',
    },
  ];

  const verifyUsdt = await binancePay.verifyOrderPayment({
    order: zeroStockUsdtOrder,
    rawSubmittedId:
      'https://tronscan.org/#/transaction/8f7e6d5c4b3a291807f6e5d4c3b2a1908f7e6d5c4b3a291807f6e5d4c3b2a190',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(verifyUsdt.verified, true);
  assert.equal(verifyUsdt.proof.source, 'USDT_TRX');

  // Settle when 0 stock exists -> MUST credit $70.00 USDT to Alice's Account Balance!
  const settledNoStock = db.settleVerifiedOrder({
    orderCode: zeroStockUsdtOrder.order_code,
    proof: verifyUsdt.proof,
  });
  assert.equal(settledNoStock.outcome, 'CREDITED_TO_BALANCE');
  assert.equal(settledNoStock.creditedUsdt, '70.00');
  assert.equal(settledNoStock.newWalletBalanceUsdt, '70.00');
  assert.equal(db.getUserWalletBalance(5001).balanceUsdt, '70.00');

  // Replay of that TRC20 TxID MUST be blocked!
  const replayAttempt = await binancePay.verifyOrderPayment({
    order: zeroStockUsdtOrder,
    rawSubmittedId: '8f7e6d5c4b3a291807f6e5d4c3b2a1908f7e6d5c4b3a291807f6e5d4c3b2a190',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(replayAttempt.verified, false);
  assert.equal(replayAttempt.code, 'DUPLICATE_TX');

  // If Alice tries to spend her $70 balance while stock is STILL 0, balance remains untouched ($70.00)!
  const earlyWalletBuy = db.purchaseWithWalletBalance({
    telegramId: 5001,
    username: 'alice_buyer',
    productName: 'Gemini Ultra — 1 Month (20x Package)',
    quantity: 2,
    isBulk: false,
    unitPriceUsdt: '35.00',
    totalUsdt: '70.00',
  });
  assert.equal(earlyWalletBuy.outcome, 'TECH_ISSUE_BALANCE_KEPT');
  assert.equal(db.getUserWalletBalance(5001).balanceUsdt, '70.00');

  // 4. Now Admin uploads 10 accounts into stock and fulfills Alice's order -> delivers 2 accounts & deducts $70 balance!
  db.addStockBulk(
    Array.from({ length: 10 }, (_, i) => `gemini_${i + 1}@gmail.com:Pass#${i + 1}`),
    8920052271
  );
  const fulfilled = db.fulfillAwaitingOrderFromStock(zeroStockUsdtOrder.order_code);
  assert.equal(fulfilled.order.status, 'COMPLETED');
  assert.equal(fulfilled.allCredentials.length, 2);
  assert.equal(db.getUserWalletBalance(5001).balanceUsdt, '0.00');
  assert.equal(db.getAvailableStockCount(), 8);

  // 5. Bob orders 5 accounts in Bulk ($110.00 USDT) via Binance ID Pay while 8 stock ARE available -> Instant Auto-Delivery!
  const bobBulkOrder = db.createOrder({
    telegramId: 5002,
    username: 'bob_buyer',
    productName: 'Gemini Ultra — 1 Month (20x Package)',
    quantity: 5,
    isBulk: true,
    unitPriceUsdt: '22.00',
    totalUsdt: '110.00',
    paymentMethod: 'BINANCE_PAY',
    binanceNowMs: baseServerTime + 30_000,
    expiryMinutes: 30,
    maxPendingPerUser: 2,
  });

  mockPayTransactions = [
    {
      orderType: 'C2C',
      orderId: '310000000000000888',
      transactionId: 'M_P_888888888888888',
      transactionTime: baseServerTime + 40_000,
      amount: '110.00000000',
      currency: 'USDT',
      receiverInfo: { binanceId: '1278406017' },
    },
  ];

  const bobVerify = await binancePay.verifyOrderPayment({
    order: bobBulkOrder,
    rawSubmittedId: '310000000000000888',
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

test('Bot Handlers, Broadcast Engine & Delivery Helpers wire up cleanly', async () => {
  const { Telegraf, Markup } = require('telegraf');
  const { registerUserHandlers } = require('../src/handlers/userHandlers');
  const { registerAdminHandlers } = require('../src/handlers/adminHandlers');
  const { executeBroadcast } = require('../src/services/broadcastService');
  const { copyTextButton } = require('../src/utils/deliveryHelper');

  const kb = Markup.inlineKeyboard([[copyTextButton('📋 Copy ID', '1278406017')]]);
  assert.deepEqual(kb.reply_markup.inline_keyboard[0][0], {
    text: '📋 Copy ID',
    copy_text: { text: '1278406017' },
  });

  const db = new StoreDatabase(':memory:', {
    binance: { payId: '1278406017' },
    supportUsername: 'GeminiSupport',
  });
  const binancePay = new BinancePayService({
    getCredentials: () => ({ payId: '1278406017', apiKey: 'k', apiSecret: 's' }),
  });

  const bot = new Telegraf('123456789:AAH_test_dummy_token_for_wiring_check');
  const sessions = new Map();
  const mockConfig = {
    adminIds: new Set([8920052271]),
    isAdmin: (id) => id === 8920052271,
    supportUsername: 'GeminiSupport',
    binance: { payId: '1278406017', payName: 'Gemini Store', apiKey: 'k', apiSecret: 's' },
    security: { orderExpiryMinutes: 30, maxPendingOrdersPerUser: 2, maxVerifyAttemptsPer10Min: 5 },
  };

  registerAdminHandlers({ bot, db, binancePay, config: mockConfig, sessions });
  registerUserHandlers({ bot, db, binancePay, config: mockConfig, sessions });

  const bcastStats = await executeBroadcast({
    telegram: { async copyMessage() { return true; } },
    sourceChatId: 8920052271,
    sourceMessageId: 1,
    userIds: [101, 202],
  });
  assert.equal(bcastStats.sent, 2);

  db.close();
});
