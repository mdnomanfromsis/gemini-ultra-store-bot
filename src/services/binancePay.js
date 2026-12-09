const crypto = require('node:crypto');
const { parseUsdtToE8, formatE8ToUsdt } = require('../utils/formatters');

function normalizeLookupKey(raw) {
  if (!raw) return '';
  return String(raw).replace(/\s+/g, '').trim().toUpperCase();
}

function sanitizeSubmittedTxId(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') {
    return { valid: false, reason: 'Please enter a valid Binance Pay Order ID or Transaction ID.' };
  }

  let cleaned = rawInput
    .trim()
    .replace(
      /^(?:binance\s*pay\s*)?(?:order\s*id|transaction\s*id|trx\s*id|tx\s*id|txid|order|id)\s*[:#\-]?\s*/i,
      ''
    )
    .trim();

  // Collapse multiple internal spaces
  cleaned = cleaned.replace(/\s+/g, ' ');

  if (cleaned.length < 6 || cleaned.length > 100) {
    return {
      valid: false,
      reason: 'Invalid ID length. Please copy the exact Order ID (e.g. 18-19 digits) from your Binance Pay receipt.',
    };
  }

  if (!/^[A-Za-z0-9_\- ]+$/.test(cleaned)) {
    return {
      valid: false,
      reason: 'Invalid characters detected. Only letters, numbers, hyphens, and underscores are allowed.',
    };
  }

  return {
    valid: true,
    cleaned,
    lookupKey: normalizeLookupKey(cleaned),
  };
}

class BinancePayService {
  constructor(options = {}) {
    this.getCredentials = options.getCredentials;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.timeOffsetMs = 0;
    this.lastTimeSyncAt = 0;

    // Concurrency locks to defeat race-condition double-spend attacks
    this.inFlightTxKeys = new Set();
    this.inFlightOrderCodes = new Set();
  }

  getBinanceNowMs() {
    return Date.now() + this.timeOffsetMs;
  }

  async syncServerTime(force = false) {
    const now = Date.now();
    if (!force && this.lastTimeSyncAt > 0 && now - this.lastTimeSyncAt < 300_000) {
      return this.timeOffsetMs;
    }

    const creds = this.getCredentials();
    const baseUrl = creds.baseUrl || 'https://api.binance.com';

    try {
      const response = await this.fetchImpl(`${baseUrl}/api/v3/time`, {
        method: 'GET',
        signal: AbortSignal.timeout(8000),
      });
      if (response.ok) {
        const data = await response.json();
        if (data && typeof data.serverTime === 'number') {
          this.timeOffsetMs = data.serverTime - Date.now();
          this.lastTimeSyncAt = Date.now();
        }
      }
    } catch (_) {
      // Keep previous offset on transient network failure
    }
    return this.timeOffsetMs;
  }

  signQuery(queryString, apiSecret) {
    return crypto.createHmac('sha256', apiSecret).update(queryString).digest('hex');
  }

  async signedGet(endpoint, params = {}, retriedTimeSync = false) {
    const creds = this.getCredentials();
    if (!creds.apiKey || !creds.apiSecret) {
      const err = new Error('Binance API credentials are not configured yet.');
      err.code = 'BINANCE_NOT_CONFIGURED';
      throw err;
    }

    await this.syncServerTime(false);

    const baseUrl = creds.baseUrl || 'https://api.binance.com';
    const searchParams = new URLSearchParams();

    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') {
        searchParams.append(key, String(value));
      }
    }

    searchParams.append('recvWindow', '15000');
    searchParams.append('timestamp', String(this.getBinanceNowMs()));

    const queryString = searchParams.toString();
    const signature = this.signQuery(queryString, creds.apiSecret);
    const url = `${baseUrl}${endpoint}?${queryString}&signature=${signature}`;

    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: {
        'X-MBX-APIKEY': creds.apiKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12000),
    });

    let payload;
    try {
      payload = await response.json();
    } catch (_) {
      const err = new Error(`Invalid response from Binance API (HTTP ${response.status}).`);
      err.code = 'BINANCE_HTTP_ERROR';
      throw err;
    }

    // Automatic recovery if local Windows clock drifted (-1021)
    if (payload && Number(payload.code) === -1021 && !retriedTimeSync) {
      await this.syncServerTime(true);
      return this.signedGet(endpoint, params, true);
    }

    if (!response.ok || (payload && typeof payload.code === 'number' && payload.code < 0)) {
      const err = new Error(payload?.msg || `Binance API error (HTTP ${response.status})`);
      err.code = 'BINANCE_API_ERROR';
      err.binanceCode = payload?.code;
      throw err;
    }

    return payload;
  }

  /**
   * Diagnostic check for Admin Panel ("Test Binance API")
   */
  async testConnection() {
    const started = Date.now();
    await this.syncServerTime(true);
    const res = await this.signedGet('/sapi/v1/pay/transactions', { limit: 5 });
    const latencyMs = Date.now() - started;

    if (res?.code !== '000000' && !Array.isArray(res?.data)) {
      throw new Error(res?.message || 'Unexpected response from Binance Pay History endpoint.');
    }

    return {
      ok: true,
      latencyMs,
      clockOffsetMs: this.timeOffsetMs,
      recentTxCount: Array.isArray(res.data) ? res.data.length : 0,
    };
  }

  /**
   * High-security payment verification against Binance Pay (/sapi/v1/pay/transactions)
   * and optional on-chain USDT deposits (/sapi/v1/capital/deposit/hisrec).
   */
  async verifyOrderPayment({ order, rawSubmittedId, isTxAlreadyUsed }) {
    const parsed = sanitizeSubmittedTxId(rawSubmittedId);
    if (!parsed.valid) {
      return {
        verified: false,
        code: 'INVALID_FORMAT',
        userMessage: `❌ ${parsed.reason}`,
      };
    }

    const { cleaned, lookupKey } = parsed;
    const orderCode = String(order.order_code);

    // Concurrency mutex lock
    if (this.inFlightTxKeys.has(lookupKey) || this.inFlightOrderCodes.has(orderCode)) {
      return {
        verified: false,
        code: 'IN_FLIGHT_LOCK',
        userMessage: '⏳ This transaction or order is currently being verified. Please wait a few seconds.',
      };
    }

    this.inFlightTxKeys.add(lookupKey);
    this.inFlightOrderCodes.add(orderCode);

    try {
      // 1. Pre-flight local duplicate check before network request
      if (isTxAlreadyUsed(lookupKey)) {
        return {
          verified: false,
          code: 'DUPLICATE_TX',
          isSecurityFlag: true,
          userMessage: '🚫 Duplicate Transaction ID! This payment has already been used and claimed.',
        };
      }

      const creds = this.getCredentials();
      const expectedE8 = parseUsdtToE8(order.total_usdt);
      const minAllowedTimeMs = Math.max(0, Number(order.binance_created_ms) - 60_000);
      const queryStartTimeMs = Math.max(0, Number(order.binance_created_ms) - 300_000);

      // 2. Query Binance Pay Trade History
      const payHistory = await this.signedGet('/sapi/v1/pay/transactions', {
        startTime: queryStartTimeMs,
        limit: 100,
      });

      const payList = Array.isArray(payHistory?.data) ? payHistory.data : [];

      let matchedPayTx = payList.find((tx) => {
        const oKey = normalizeLookupKey(tx.orderId);
        const tKey = normalizeLookupKey(tx.transactionId);
        return (oKey && oKey === lookupKey) || (tKey && tKey === lookupKey);
      });

      // Fallback broader lookback (last 24h) ONLY so we can accurately tell if the user submitted an OLD/STALE payment vs non-existent ID
      if (!matchedPayTx) {
        const lookback24h = Math.max(0, this.getBinanceNowMs() - 24 * 60 * 60 * 1000);
        if (lookback24h < queryStartTimeMs) {
          const widerHistory = await this.signedGet('/sapi/v1/pay/transactions', {
            startTime: lookback24h,
            limit: 100,
          });
          const widerList = Array.isArray(widerHistory?.data) ? widerHistory.data : [];
          matchedPayTx = widerList.find((tx) => {
            const oKey = normalizeLookupKey(tx.orderId);
            const tKey = normalizeLookupKey(tx.transactionId);
            return (oKey && oKey === lookupKey) || (tKey && tKey === lookupKey);
          });
        }
      }

      if (matchedPayTx) {
        return this._validateMatchedBinancePayTx({
          tx: matchedPayTx,
          cleanedInput: cleaned,
          lookupKey,
          order,
          expectedE8,
          minAllowedTimeMs,
          creds,
          isTxAlreadyUsed,
        });
      }

      // 3. Optional On-chain / Internal USDT Deposit History Fallback
      if (creds.enableOnchainDepositCheck) {
        const deposits = await this.signedGet('/sapi/v1/capital/deposit/hisrec', {
          coin: 'USDT',
          startTime: queryStartTimeMs,
          limit: 100,
        });

        if (Array.isArray(deposits)) {
          const matchedDep = deposits.find((dep) => {
            const rawTxId = String(dep.txId || '').trim();
            const strippedInternal = rawTxId.replace(/^Internal\s+transfer\s+/i, '').trim();
            return (
              normalizeLookupKey(rawTxId) === lookupKey ||
              (strippedInternal && normalizeLookupKey(strippedInternal) === lookupKey)
            );
          });

          if (matchedDep) {
            return this._validateMatchedOnchainDeposit({
              dep: matchedDep,
              cleanedInput: cleaned,
              lookupKey,
              order,
              expectedE8,
              minAllowedTimeMs,
              isTxAlreadyUsed,
            });
          }
        }
      }

      return {
        verified: false,
        code: 'TX_NOT_FOUND',
        userMessage:
          '❌ Transaction not found in Binance Pay history yet.\n\n' +
          '• Make sure you sent <b>USDT</b> via <b>Binance Pay ID</b> to the exact ID shown.\n' +
          '• Copy the numeric <b>Order ID</b> from your Binance Pay receipt.\n' +
          '• If you just paid a few seconds ago, wait 10–15 seconds and try again.',
      };
    } finally {
      this.inFlightTxKeys.delete(lookupKey);
      this.inFlightOrderCodes.delete(orderCode);
    }
  }

  _validateMatchedBinancePayTx({
    tx,
    cleanedInput,
    lookupKey,
    order,
    expectedE8,
    minAllowedTimeMs,
    creds,
    isTxAlreadyUsed,
  }) {
    const canonicalOrderId = normalizeLookupKey(tx.orderId);
    const canonicalTransactionId = normalizeLookupKey(tx.transactionId);

    // A. Multi-key duplicate check (blocks submitting orderId once and M_P_ transactionId next!)
    if (
      (canonicalOrderId && isTxAlreadyUsed(canonicalOrderId)) ||
      (canonicalTransactionId && isTxAlreadyUsed(canonicalTransactionId)) ||
      isTxAlreadyUsed(lookupKey)
    ) {
      return {
        verified: false,
        code: 'DUPLICATE_TX',
        isSecurityFlag: true,
        userMessage: '🚫 Duplicate Transaction! This Binance Pay payment has already been claimed on another order.',
      };
    }

    // B. Direction check: Positive amount means incoming funds received by merchant
    let amountE8;
    try {
      amountE8 = parseUsdtToE8(tx.amount);
    } catch (_) {
      return {
        verified: false,
        code: 'INVALID_TX_AMOUNT',
        isSecurityFlag: true,
        userMessage: '❌ Unable to parse transaction amount from Binance response.',
      };
    }

    if (amountE8 <= 0n) {
      return {
        verified: false,
        code: 'OUTGOING_TX',
        isSecurityFlag: true,
        userMessage: '🚫 Invalid transaction direction: this is an outgoing transfer, not a received payment.',
      };
    }

    // C. Receiver Binance ID match (when provided by API)
    const expectedPayId = String(creds.payId || '').trim();
    const receiverBinanceId = tx.receiverInfo?.binanceId
      ? String(tx.receiverInfo.binanceId).trim()
      : '';
    if (expectedPayId && receiverBinanceId && receiverBinanceId !== expectedPayId) {
      return {
        verified: false,
        code: 'WRONG_RECEIVER',
        isSecurityFlag: true,
        userMessage: '🚫 Payment receiver ID does not match our official Binance Pay ID.',
      };
    }

    // D. Strict Currency check (MUST be USDT)
    const currency = String(tx.currency || '').trim().toUpperCase();
    if (currency !== 'USDT') {
      return {
        verified: false,
        code: 'WRONG_CURRENCY',
        isSecurityFlag: true,
        userMessage: `🚫 Wrong currency detected (<b>${currency || 'UNKNOWN'}</b>). Only <b>USDT</b> payments are accepted.`,
      };
    }

    // E. Timestamp freshness / anti-replay check
    const txTimeMs = Number(tx.transactionTime || 0);
    if (!txTimeMs || txTimeMs < minAllowedTimeMs) {
      return {
        verified: false,
        code: 'STALE_TX',
        isSecurityFlag: true,
        userMessage:
          '🚫 This payment was made <b>before</b> your current order was created. Old payments cannot be reused.',
      };
    }

    // F. Note / Order Reference cross-order spoofing check
    const note = String(tx.note || '').trim();
    const embeddedCodeMatch = note.match(/\b(GS-[A-Z0-9]{6,12})\b/i);
    if (
      embeddedCodeMatch &&
      embeddedCodeMatch[1].toUpperCase() !== String(order.order_code).toUpperCase()
    ) {
      return {
        verified: false,
        code: 'CROSS_ORDER_NOTE_MISMATCH',
        isSecurityFlag: true,
        userMessage: '🚫 This payment memo belongs to a different order reference code.',
      };
    }

    if (creds.strictNoteMatch) {
      if (!note.toUpperCase().includes(String(order.order_code).toUpperCase())) {
        return {
          verified: false,
          code: 'MISSING_REQUIRED_NOTE',
          userMessage: `❌ Payment Note/Memo is missing your Order Reference Code (<code>${order.order_code}</code>). Please contact Support with your receipt.`,
        };
      }
    }

    // G. Exact / Minimum USDT amount verification
    if (amountE8 < expectedE8) {
      return {
        verified: false,
        code: 'UNDERPAID',
        isSecurityFlag: true,
        userMessage:
          `🚫 Underpayment detected!\n` +
          `• Required: <b>${formatE8ToUsdt(expectedE8)} USDT</b>\n` +
          `• Received: <b>${formatE8ToUsdt(amountE8)} USDT</b>\n\n` +
          `Please contact Customer Support for assistance.`,
      };
    }

    const finalOrderKey = canonicalOrderId || `PAY_ORD_${lookupKey}`;
    const finalTxKey = canonicalTransactionId || `PAY_TX_${lookupKey}`;
    const integrityHash = crypto
      .createHash('sha256')
      .update(`${finalOrderKey}|${finalTxKey}|${amountE8.toString()}|USDT|${order.order_code}`)
      .digest('hex');

    return {
      verified: true,
      proof: {
        source: 'BINANCE_PAY',
        binanceOrderId: finalOrderKey,
        binanceTransactionId: finalTxKey,
        submittedKey: lookupKey,
        submittedRaw: cleanedInput,
        amountUsdt: formatE8ToUsdt(amountE8, 2),
        amountE8: amountE8.toString(),
        currency: 'USDT',
        transactionTimeMs: txTimeMs,
        payerName:
          tx.payerInfo?.name ||
          (tx.payerInfo?.binanceId ? `UID:${tx.payerInfo.binanceId}` : 'Binance User'),
        note,
        integrityHash,
        rawPayload: JSON.stringify(tx),
      },
    };
  }

  _validateMatchedOnchainDeposit({
    dep,
    cleanedInput,
    lookupKey,
    order,
    expectedE8,
    minAllowedTimeMs,
    isTxAlreadyUsed,
  }) {
    const depIdKey = normalizeLookupKey(`DEP_${dep.id || lookupKey}`);
    const depTxKey = normalizeLookupKey(dep.txId || lookupKey);

    if (isTxAlreadyUsed(depIdKey) || isTxAlreadyUsed(depTxKey) || isTxAlreadyUsed(lookupKey)) {
      return {
        verified: false,
        code: 'DUPLICATE_TX',
        isSecurityFlag: true,
        userMessage: '🚫 Duplicate Deposit TxID! This deposit has already been claimed.',
      };
    }

    const coin = String(dep.coin || '').trim().toUpperCase();
    if (coin !== 'USDT') {
      return {
        verified: false,
        code: 'WRONG_CURRENCY',
        isSecurityFlag: true,
        userMessage: `🚫 Wrong coin (${coin}). Only USDT is accepted.`,
      };
    }

    // status: 1 = success/credited in Binance Deposit History
    if (Number(dep.status) !== 1) {
      return {
        verified: false,
        code: 'DEPOSIT_PENDING',
        userMessage:
          '⏳ Your USDT deposit is detected on Binance but still confirming on-chain. Please try again in 1–2 minutes once credited.',
      };
    }

    const insertTimeMs = Number(dep.insertTime || 0);
    if (!insertTimeMs || insertTimeMs < minAllowedTimeMs) {
      return {
        verified: false,
        code: 'STALE_TX',
        isSecurityFlag: true,
        userMessage: '🚫 This deposit occurred before your order was created and cannot be reused.',
      };
    }

    const amountE8 = parseUsdtToE8(dep.amount);
    if (amountE8 < expectedE8) {
      return {
        verified: false,
        code: 'UNDERPAID',
        isSecurityFlag: true,
        userMessage:
          `🚫 Underpayment detected! Expected <b>${formatE8ToUsdt(expectedE8)} USDT</b>, received <b>${formatE8ToUsdt(amountE8)} USDT</b>.`,
      };
    }

    const integrityHash = crypto
      .createHash('sha256')
      .update(`${depIdKey}|${depTxKey}|${amountE8.toString()}|USDT|${order.order_code}`)
      .digest('hex');

    return {
      verified: true,
      proof: {
        source: 'BINANCE_DEPOSIT',
        binanceOrderId: depIdKey,
        binanceTransactionId: depTxKey,
        submittedKey: lookupKey,
        submittedRaw: cleanedInput,
        amountUsdt: formatE8ToUsdt(amountE8, 2),
        amountE8: amountE8.toString(),
        currency: 'USDT',
        transactionTimeMs: insertTimeMs,
        payerName: dep.network ? `Network:${dep.network}` : 'On-Chain',
        note: '',
        integrityHash,
        rawPayload: JSON.stringify(dep),
      },
    };
  }
}

module.exports = {
  BinancePayService,
  normalizeLookupKey,
  sanitizeSubmittedTxId,
};
