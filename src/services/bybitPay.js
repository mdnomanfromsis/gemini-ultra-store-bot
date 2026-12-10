const crypto = require('node:crypto');
const { parseUsdtToE8, formatE8ToUsdt } = require('../utils/formatters');

// Priority order for Bybit USDT networks (BSC / BEP20 is intentionally excluded)
const NETWORK_PRIORITY = [
  'TRX',
  'TON',
  'SOL',
  'ARBI',
  'MATIC',
  'APTOS',
  'ETH',
  'OP',
  'OP.E',
  'CAVAX',
  'MANTLE',
  'CELO',
  'PLASMA',
  'MONAD',
  'HYPEREVM',
];

const NETWORK_SHORT_LABELS = {
  TRX: '🟢 TRC20 (Tron)',
  TON: '🔵 TON Network',
  SOL: '🟣 Solana (SOL)',
  ARBI: '🔷 Arbitrum One',
  MATIC: '🟣 Polygon PoS',
  APTOS: '⚪ Aptos (APT)',
  ETH: '🔵 Ethereum (ERC20)',
  OP: '🔴 OP Mainnet (USDT0)',
  'OP.E': '🔴 OP Mainnet (Bridged)',
  CAVAX: '🔺 AVAX C-Chain',
  MANTLE: '🟡 Mantle Network',
  CELO: '🟢 CELO',
  PLASMA: '⚡ Plasma',
  MONAD: '🟣 Monad',
  HYPEREVM: '⚡ HyperEVM',
};

function isExcludedBybitChain(chain, chainType = '') {
  const c = String(chain || '').trim().toUpperCase();
  const ct = String(chainType || '').trim().toUpperCase();
  if (!c) return true;
  if (c === 'BSC' || c === 'BEP20' || c === 'BNB' || c === 'OPBNB') return true;
  if (ct.includes('BSC') || ct.includes('BEP20') || ct.includes('BNB SMART CHAIN')) return true;
  return false;
}

function normalizeLookupKey(raw) {
  if (!raw) return '';
  return String(raw).replace(/\s+/g, '').trim().toUpperCase();
}

function sanitizeSubmittedTxId(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') {
    return {
      valid: false,
      reason: 'Please enter a valid USDT Transaction Hash (TxID) or block explorer link.',
    };
  }

  let cleaned = rawInput.trim();

  // Extract transaction hash if buyer pasted a blockchain explorer URL (Tronscan, Etherscan, Arbiscan, Solscan, Tonviewer, etc.)
  const urlHashMatch = cleaned.match(
    /(?:\/tx\/|\/transaction\/|\/extrinsic\/|\/txs\/|\/txn\/)([A-Za-z0-9_\-+=/%]{10,140})/i
  );
  if (urlHashMatch && urlHashMatch[1]) {
    try {
      cleaned = decodeURIComponent(urlHashMatch[1]).split(/[?#]/)[0].trim();
    } catch (_) {
      cleaned = urlHashMatch[1].split(/[?#]/)[0].trim();
    }
  }

  cleaned = cleaned
    .replace(
      /^(?:bybit\s*)?(?:transaction\s*hash|transaction\s*id|tx\s*hash|txhash|trx\s*id|tx\s*id|txid|hash|id)\s*[:#\-]?\s*/i,
      ''
    )
    .trim();

  cleaned = cleaned.replace(/\s+/g, ' ');

  if (cleaned.length < 8 || cleaned.length > 140) {
    return {
      valid: false,
      reason:
        'Invalid Transaction Hash (TxID) length. Please copy the exact blockchain TxID from your withdrawal receipt.',
    };
  }

  if (!/^[A-Za-z0-9_\-+=/ ]+$/.test(cleaned)) {
    return {
      valid: false,
      reason: 'Invalid characters detected in Transaction Hash (TxID).',
    };
  }

  return {
    valid: true,
    cleaned,
    lookupKey: normalizeLookupKey(cleaned),
  };
}

class BybitPayService {
  constructor(options = {}) {
    this.getCredentials = options.getCredentials;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.timeOffsetMs = 0;
    this.lastTimeSyncAt = 0;

    // In-memory caches for instant 0ms Bybit USDT network & deposit address display
    this.networksCache = null;
    this.networksCacheAt = 0;
    this.depositAddressCache = new Map();

    // Concurrency locks to prevent race-condition double-spend attempts
    this.inFlightTxKeys = new Set();
    this.inFlightOrderCodes = new Set();
  }

  getExchangeNowMs() {
    return Date.now() + this.timeOffsetMs;
  }

  async syncServerTime(force = false) {
    const now = Date.now();
    if (!force && this.lastTimeSyncAt > 0 && now - this.lastTimeSyncAt < 300_000) {
      return this.timeOffsetMs;
    }

    const creds = this.getCredentials();
    const baseUrl = creds.baseUrl || 'https://api.bybit.com';

    try {
      const response = await this.fetchImpl(`${baseUrl}/v5/market/time`, {
        method: 'GET',
        signal: AbortSignal.timeout(8000),
      });
      if (response.ok) {
        const data = await response.json();
        const serverMs =
          data?.result?.timeNano
            ? Math.floor(Number(BigInt(data.result.timeNano) / 1000000n))
            : data?.result?.timeSecond
              ? Number(data.result.timeSecond) * 1000
              : typeof data?.time === 'number'
                ? data.time
                : 0;
        if (serverMs > 0) {
          this.timeOffsetMs = serverMs - Date.now();
          this.lastTimeSyncAt = Date.now();
        }
      }
    } catch (_) {}
    return this.timeOffsetMs;
  }

  signRequest(timestamp, apiKey, recvWindow, queryString, apiSecret) {
    const payload = `${timestamp}${apiKey}${recvWindow}${queryString}`;
    return crypto.createHmac('sha256', apiSecret).update(payload).digest('hex');
  }

  async signedGet(endpoint, params = {}, retriedTimeSync = false) {
    const creds = this.getCredentials();
    if (!creds.apiKey || !creds.apiSecret) {
      const err = new Error('Bybit API credentials are not configured yet.');
      err.code = 'BYBIT_NOT_CONFIGURED';
      throw err;
    }

    await this.syncServerTime(false);

    const baseUrl = creds.baseUrl || 'https://api.bybit.com';
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') {
        searchParams.append(key, String(value));
      }
    }

    const queryString = searchParams.toString();
    const timestamp = String(this.getExchangeNowMs());
    const recvWindow = '20000';
    const signature = this.signRequest(
      timestamp,
      creds.apiKey,
      recvWindow,
      queryString,
      creds.apiSecret
    );

    const url = `${baseUrl}${endpoint}${queryString ? `?${queryString}` : ''}`;
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: {
        'X-BAPI-API-KEY': creds.apiKey,
        'X-BAPI-TIMESTAMP': timestamp,
        'X-BAPI-SIGN': signature,
        'X-BAPI-RECV-WINDOW': recvWindow,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12000),
    });

    let payload;
    try {
      payload = await response.json();
    } catch (_) {
      const err = new Error(`Invalid response from Bybit API (HTTP ${response.status}).`);
      err.code = 'BYBIT_HTTP_ERROR';
      throw err;
    }

    // Bybit 10002 = invalid request timestamp / recv_window drift -> resync clock & retry once
    if (payload && Number(payload.retCode) === 10002 && !retriedTimeSync) {
      await this.syncServerTime(true);
      return this.signedGet(endpoint, params, true);
    }

    if (!response.ok || (payload && typeof payload.retCode === 'number' && payload.retCode !== 0)) {
      const err = new Error(
        payload?.retMsg || `Bybit API error (HTTP ${response.status}, code ${payload?.retCode})`
      );
      err.code = 'BYBIT_API_ERROR';
      err.bybitCode = payload?.retCode;
      throw err;
    }

    return payload;
  }

  /**
   * Dynamically loads all active Bybit USDT deposit networks & addresses,
   * STRICTLY SKIPPING BSC (BEP20) and Bybit ID as configured.
   */
  async getUsdtDepositNetworks(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && this.networksCache && now - this.networksCacheAt < 15 * 60 * 1000) {
      return this.networksCache;
    }

    const [coinInfoRes, addrRes] = await Promise.all([
      this.signedGet('/v5/asset/coin/query-info', { coin: 'USDT' }),
      this.signedGet('/v5/asset/deposit/query-address', { coin: 'USDT' }),
    ]);

    const infoChains = coinInfoRes?.result?.rows?.[0]?.chains || [];
    const addrChains = addrRes?.result?.chains || [];

    const infoByChain = new Map();
    for (const c of infoChains) {
      const code = String(c.chain || '').trim().toUpperCase();
      if (code) infoByChain.set(code, c);
    }

    const addrByChain = new Map();
    for (const a of addrChains) {
      const code = String(a.chain || '').trim().toUpperCase();
      if (code && a.addressDeposit) {
        addrByChain.set(code, a);
      }
    }

    const activeNets = [];
    for (const [code, addrEntry] of addrByChain.entries()) {
      const meta = infoByChain.get(code);
      const chainTypeName = addrEntry.chainType || meta?.chainType || code;

      // Strictly skip BSC / BEP20 network
      if (isExcludedBybitChain(code, chainTypeName)) {
        continue;
      }

      // If coin/query-info explicitly reports deposits disabled ('0'), skip it
      if (meta && String(meta.chainDeposit) === '0') {
        continue;
      }

      const tag = String(addrEntry.tagDeposit || '').trim();
      const buttonLabel = NETWORK_SHORT_LABELS[code] || `💠 ${chainTypeName}`;
      const minConfirm = Number(meta?.confirmation || 1) || 1;

      const netObj = {
        network: code,
        name: chainTypeName,
        buttonLabel,
        minConfirm,
        requiresMemo: Boolean(tag),
      };
      activeNets.push(netObj);

      // Populate deposit address cache simultaneously for 0ms invoice creation!
      this.depositAddressCache.set(code, {
        cachedAt: now,
        data: {
          network: code,
          networkName: chainTypeName,
          buttonLabel,
          minConfirm,
          address: String(addrEntry.addressDeposit).trim(),
          tag,
        },
      });
    }

    if (activeNets.length === 0) {
      throw new Error('No active USDT deposit networks returned by Bybit.');
    }

    activeNets.sort((a, b) => {
      const idxA = NETWORK_PRIORITY.indexOf(a.network);
      const idxB = NETWORK_PRIORITY.indexOf(b.network);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a.name.localeCompare(b.name);
    });

    this.networksCache = activeNets;
    this.networksCacheAt = now;
    return activeNets;
  }

  /**
   * Returns the Bybit USDT deposit address (& memo/tag if required) for a chosen non-BSC network.
   */
  async getUsdtDepositAddress(networkCode) {
    const code = String(networkCode || '').trim().toUpperCase();
    if (isExcludedBybitChain(code)) {
      throw new Error('USDT BSC (BEP20) network is disabled. Please select another USDT network.');
    }

    const now = Date.now();
    const cached = this.depositAddressCache.get(code);
    if (cached && now - cached.cachedAt < 30 * 60 * 1000) {
      return cached.data;
    }

    const nets = await this.getUsdtDepositNetworks(true);
    const netMeta = nets.find((n) => n.network === code);
    if (!netMeta) {
      throw new Error(`USDT deposits on network "${code}" are currently unavailable.`);
    }

    const refreshed = this.depositAddressCache.get(code);
    if (refreshed && refreshed.data?.address) {
      return refreshed.data;
    }

    const singleRes = await this.signedGet('/v5/asset/deposit/query-address', {
      coin: 'USDT',
      chainType: code,
    });
    const chainEntry = (singleRes?.result?.chains || []).find(
      (c) => String(c.chain || '').toUpperCase() === code && c.addressDeposit
    );
    if (!chainEntry) {
      throw new Error(`No Bybit USDT deposit address available for ${netMeta.name}.`);
    }

    const data = {
      network: code,
      networkName: netMeta.name,
      buttonLabel: netMeta.buttonLabel,
      minConfirm: netMeta.minConfirm,
      address: String(chainEntry.addressDeposit).trim(),
      tag: String(chainEntry.tagDeposit || '').trim(),
    };
    this.depositAddressCache.set(code, { data, cachedAt: now });
    return data;
  }

  async prewarmUsdtNetworks() {
    try {
      const creds = this.getCredentials();
      if (!creds.apiKey || !creds.apiSecret) return;
      await this.getUsdtDepositNetworks(true);
    } catch (_) {}
  }

  async testConnection() {
    const started = Date.now();
    await this.syncServerTime(true);
    const [apiInfo, depRes, nets] = await Promise.all([
      this.signedGet('/v5/user/query-api').catch(() => null),
      this.signedGet('/v5/asset/deposit/query-record', { coin: 'USDT', limit: '10' }),
      this.getUsdtDepositNetworks(true),
    ]);
    const latencyMs = Date.now() - started;
    const rows = Array.isArray(depRes?.result?.rows) ? depRes.result.rows : [];

    return {
      ok: true,
      latencyMs,
      clockOffsetMs: this.timeOffsetMs,
      bybitUid: apiInfo?.result?.userID ? String(apiInfo.result.userID) : 'Connected',
      readOnly: apiInfo?.result?.readOnly === 1,
      recentDepositCount: rows.length,
      usdtNetworkCount: nets.length,
    };
  }

  _findMatchingDeposit(rows, lookupKey) {
    if (!Array.isArray(rows)) return null;
    return rows.find((dep) => {
      const txId = String(dep.txID || dep.txId || '').trim();
      const id = String(dep.id || '').trim();
      return (
        (txId && normalizeLookupKey(txId) === lookupKey) ||
        (id && normalizeLookupKey(id) === lookupKey)
      );
    });
  }

  /**
   * Verifies an on-chain Bybit USDT deposit via GET /v5/asset/deposit/query-record.
   * Bybit ID internal transfers and BSC (BEP20) deposits are excluded.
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
      if (isTxAlreadyUsed(lookupKey)) {
        return {
          verified: false,
          code: 'DUPLICATE_TX',
          isSecurityFlag: true,
          userMessage: '🚫 Duplicate Transaction Hash (TxID)! This payment has already been used and claimed.',
        };
      }

      const expectedE8 = parseUsdtToE8(order.total_usdt);
      const createdRefMs = Number(order.binance_created_ms || order.created_at_ms || Date.now());
      const minAllowedTimeMs = Math.max(0, createdRefMs - 60_000);
      const queryStartTimeMs = Math.max(0, createdRefMs - 300_000);
      const lookback24h = Math.max(0, this.getExchangeNowMs() - 24 * 60 * 60 * 1000);

      // 1) Direct TxID lookup on Bybit V5
      let matchedDep = null;
      const directRes = await this.signedGet('/v5/asset/deposit/query-record', {
        coin: 'USDT',
        txID: cleaned,
        limit: '20',
      });
      matchedDep = this._findMatchingDeposit(directRes?.result?.rows, lookupKey);

      // 2) Fallback time-window scan (handles EVM hex casing differences or explorer-formatted hashes)
      if (!matchedDep) {
        const recentRes = await this.signedGet('/v5/asset/deposit/query-record', {
          coin: 'USDT',
          startTime: String(queryStartTimeMs),
          limit: '50',
        });
        matchedDep = this._findMatchingDeposit(recentRes?.result?.rows, lookupKey);
      }

      if (!matchedDep && lookback24h < queryStartTimeMs) {
        const widerRes = await this.signedGet('/v5/asset/deposit/query-record', {
          coin: 'USDT',
          startTime: String(lookback24h),
          limit: '50',
        });
        matchedDep = this._findMatchingDeposit(widerRes?.result?.rows, lookupKey);
      }

      if (matchedDep) {
        return this._validateMatchedBybitDeposit({
          dep: matchedDep,
          cleanedInput: cleaned,
          lookupKey,
          order,
          expectedE8,
          minAllowedTimeMs,
          isTxAlreadyUsed,
        });
      }

      return {
        verified: false,
        code: 'TX_NOT_FOUND',
        userMessage:
          `❌ <b>USDT Deposit Not Found on Bybit Yet</b>\n\n` +
          `• Network selected: <b>${order.payment_network_name || order.payment_network || 'USDT'}</b>\n` +
          `• Make sure your withdrawal succeeded and sent exact <b>USDT</b> to the shown deposit address.\n` +
          `• Paste your blockchain <b>Transaction Hash (TxID)</b> (on-chain deposits usually take 30–90 seconds to appear).`,
      };
    } finally {
      this.inFlightTxKeys.delete(lookupKey);
      this.inFlightOrderCodes.delete(orderCode);
    }
  }

  _validateMatchedBybitDeposit({
    dep,
    cleanedInput,
    lookupKey,
    order,
    expectedE8,
    minAllowedTimeMs,
    isTxAlreadyUsed,
  }) {
    const rawTxId = String(dep.txID || dep.txId || lookupKey).trim();
    const depIdKey = normalizeLookupKey(`BYBIT_DEP_${dep.id || rawTxId}`);
    const depTxKey = normalizeLookupKey(rawTxId);

    if (isTxAlreadyUsed(depIdKey) || isTxAlreadyUsed(depTxKey) || isTxAlreadyUsed(lookupKey)) {
      return {
        verified: false,
        code: 'DUPLICATE_TX',
        isSecurityFlag: true,
        userMessage: '🚫 Duplicate USDT Deposit TxID! This transaction has already been claimed.',
      };
    }

    const coin = String(dep.coin || '').trim().toUpperCase();
    if (coin !== 'USDT') {
      return {
        verified: false,
        code: 'WRONG_CURRENCY',
        isSecurityFlag: true,
        userMessage: `🚫 Wrong token (${coin || 'UNKNOWN'}). Only <b>USDT</b> deposits are accepted.`,
      };
    }

    const depChain = String(dep.chain || '').trim().toUpperCase();
    if (isExcludedBybitChain(depChain)) {
      return {
        verified: false,
        code: 'EXCLUDED_NETWORK_BSC',
        isSecurityFlag: true,
        userMessage:
          '🚫 <b>USDT BSC (BEP20) network is not supported</b> in this store. Please contact Customer Support for assistance.',
      };
    }

    if (order.deposit_address && dep.toAddress) {
      const expectedAddr = String(order.deposit_address).trim().toLowerCase();
      const actualAddr = String(dep.toAddress).trim().toLowerCase();
      if (expectedAddr && actualAddr && expectedAddr !== actualAddr) {
        return {
          verified: false,
          code: 'WRONG_RECEIVER',
          isSecurityFlag: true,
          userMessage: '🚫 Deposit destination address does not match the invoice wallet address.',
        };
      }
    }

    // Bybit V5 Deposit Status:
    // 1 = toBeConfirmed, 2 = processing, 10011 = pending credit to funding pool
    // 3 = success (finalized), 10012 = credited to funding pool successfully
    const depStatus = Number(dep.status);
    if (depStatus === 1 || depStatus === 2 || depStatus === 10011) {
      const confInfo = dep.confirmations ? ` (${dep.confirmations} confirmations)` : '';
      return {
        verified: false,
        code: 'DEPOSIT_PENDING',
        userMessage:
          `⏳ <b>USDT Deposit Detected on ${depChain || 'Blockchain'}${confInfo}!</b>\n\n` +
          `Waiting for final network block confirmations. Please wait ~30–60 seconds and submit/retry again.`,
      };
    }

    if (depStatus !== 3 && depStatus !== 10012) {
      return {
        verified: false,
        code: 'DEPOSIT_FAILED_STATUS',
        userMessage: `❌ This deposit has an uncredited status (${depStatus}). Please contact Customer Support.`,
      };
    }

    let successTimeMs = Number(dep.successAt || 0);
    if (successTimeMs > 0 && successTimeMs < 1_000_000_000_000) {
      successTimeMs *= 1000;
    }
    if (!successTimeMs) {
      successTimeMs = this.getExchangeNowMs();
    }

    if (successTimeMs < minAllowedTimeMs) {
      return {
        verified: false,
        code: 'STALE_TX',
        isSecurityFlag: true,
        userMessage: '🚫 This USDT deposit occurred before your order was created and cannot be reused.',
      };
    }

    const amountE8 = parseUsdtToE8(dep.amount);
    if (amountE8 < expectedE8) {
      return {
        verified: false,
        code: 'UNDERPAID',
        isSecurityFlag: true,
        userMessage:
          `🚫 Underpayment detected (check withdrawal network fees)!\n` +
          `• Required: <b>${formatE8ToUsdt(expectedE8)} USDT</b>\n` +
          `• Received: <b>${formatE8ToUsdt(amountE8)} USDT</b>\n\n` +
          `Please contact Customer Support for assistance.`,
      };
    }

    const integrityHash = crypto
      .createHash('sha256')
      .update(`${depIdKey}|${depTxKey}|${amountE8.toString()}|USDT|${order.order_code}`)
      .digest('hex');

    return {
      verified: true,
      proof: {
        source: `BYBIT_USDT_${depChain || 'CHAIN'}`,
        binanceOrderId: depIdKey,
        binanceTransactionId: depTxKey,
        submittedKey: lookupKey,
        submittedRaw: cleanedInput,
        amountUsdt: formatE8ToUsdt(amountE8, 2),
        amountE8: amountE8.toString(),
        currency: 'USDT',
        transactionTimeMs: successTimeMs,
        payerName: depChain ? `Bybit Network: ${depChain}` : 'Bybit On-Chain USDT',
        note: dep.toAddress || '',
        integrityHash,
        rawPayload: JSON.stringify(dep),
      },
    };
  }
}

module.exports = {
  BybitPayService,
  isExcludedBybitChain,
  normalizeLookupKey,
  sanitizeSubmittedTxId,
};
