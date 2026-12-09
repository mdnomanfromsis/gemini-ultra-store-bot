const E8 = 100_000_000n;

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Parses a decimal string or number (up to 8 decimal places) into exact BigInt 1e8 units.
 * Throws Error on invalid format.
 */
function parseUsdtToE8(input) {
  if (typeof input === 'bigint') return input;
  if (input === null || input === undefined) {
    throw new Error('Invalid amount: empty');
  }
  const str = String(input).trim();
  const match = str.match(/^([+-])?(\d+)(?:\.(\d+))?$/);
  if (!match) {
    throw new Error(`Invalid decimal amount: "${str}"`);
  }
  const sign = match[1] === '-' ? -1n : 1n;
  const whole = BigInt(match[2]);
  const fracRaw = (match[3] || '').slice(0, 8).padEnd(8, '0');
  const frac = BigInt(fracRaw);
  return sign * (whole * E8 + frac);
}

/**
 * Formats BigInt 1e8 units to readable USDT string (e.g. "35.00").
 */
function formatE8ToUsdt(valueE8, minDecimals = 2) {
  const val = BigInt(valueE8);
  const negative = val < 0n;
  const abs = negative ? -val : val;
  const whole = abs / E8;
  let fracStr = (abs % E8).toString().padStart(8, '0');
  fracStr = fracStr.replace(/0+$/, '');
  if (fracStr.length < minDecimals) {
    fracStr = fracStr.padEnd(minDecimals, '0');
  }
  const prefix = negative ? '-' : '';
  return fracStr.length > 0 ? `${prefix}${whole}.${fracStr}` : `${prefix}${whole}`;
}

/**
 * Calculates tiered pricing for Gemini Ultra 1-Month (20x) package.
 * Enforces minimum 2 accounts: 2-4 accounts = $35 USDT/acc, 5-20 accounts = $22 USDT/acc.
 */
function calculateTierPricing(quantity, settings = {}) {
  const qty = Number(quantity);
  const minQty = Math.max(2, Number(settings.min_order_qty ?? 2));
  const maxQty = Math.max(minQty, Number(settings.max_order_qty ?? UNLIMITED_QTY));
  const bulkMinQty = Number(settings.bulk_min_qty ?? 5);
  const singlePriceStr = String(settings.single_price_usdt ?? '35.00');
  const bulkPriceStr = String(settings.bulk_price_usdt ?? '22.00');

  if (!Number.isInteger(qty) || qty < minQty || qty > maxQty) {
    throw new Error(
      isUnlimitedQty(maxQty)
        ? `Minimum order is ${minQty} accounts.`
        : `Minimum order is ${minQty} accounts (allowed range: ${minQty}–${maxQty}).`
    );
  }

  const singleE8 = parseUsdtToE8(singlePriceStr);
  const bulkE8 = parseUsdtToE8(bulkPriceStr);
  const isBulk = qty >= bulkMinQty;
  const unitPriceE8 = isBulk ? bulkE8 : singleE8;
  const totalE8 = unitPriceE8 * BigInt(qty);
  const regularTotalE8 = singleE8 * BigInt(qty);
  const savingsE8 = regularTotalE8 > totalE8 ? regularTotalE8 - totalE8 : 0n;

  const bulkMinTotalE8 = bulkE8 * BigInt(bulkMinQty);
  const showBulkUpgradeTip = !isBulk && totalE8 >= bulkMinTotalE8;

  return {
    quantity: qty,
    isBulk,
    bulkMinQty,
    maxQty,
    unitPriceE8,
    totalE8,
    savingsE8,
    unitPriceFormatted: formatE8ToUsdt(unitPriceE8, 2),
    totalFormatted: formatE8ToUsdt(totalE8, 2),
    savingsFormatted: formatE8ToUsdt(savingsE8, 2),
    bulkMinTotalFormatted: formatE8ToUsdt(bulkMinTotalE8, 2),
    bulkPriceFormatted: formatE8ToUsdt(bulkE8, 2),
    singlePriceFormatted: formatE8ToUsdt(singleE8, 2),
    showBulkUpgradeTip,
  };
}

/** Max order quantity treated as "Unlimited" in the storefront UI. */
const UNLIMITED_QTY = 100000;

function isUnlimitedQty(maxQty) {
  return Number(maxQty) >= 1000;
}

/** Human readable upper bound: "Unlimited" when the cap is effectively removed. */
function formatQtyUpper(maxQty) {
  return isUnlimitedQty(maxQty) ? 'Unlimited' : String(maxQty);
}

/** e.g. "5+" for unlimited tiers, "5 – 20" for capped tiers. */
function formatQtyRange(minQty, maxQty) {
  return isUnlimitedQty(maxQty) ? `${minQty}+` : `${minQty} – ${maxQty}`;
}

function formatTimestampUtc(ms) {
  if (!ms) return 'N/A';
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return 'N/A';
  return d.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

function formatRemainingTime(expiresAtMs) {
  const diffMs = Number(expiresAtMs) - Date.now();
  if (diffMs <= 0) return 'Expired';
  const mins = Math.floor(diffMs / 60000);
  const secs = Math.floor((diffMs % 60000) / 1000);
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

module.exports = {
  E8,
  UNLIMITED_QTY,
  isUnlimitedQty,
  formatQtyUpper,
  formatQtyRange,
  escapeHtml,
  parseUsdtToE8,
  formatE8ToUsdt,
  calculateTierPricing,
  formatTimestampUtc,
  formatRemainingTime,
};
