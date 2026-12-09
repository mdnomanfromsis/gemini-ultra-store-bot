const { Markup } = require('telegraf');
const {
  escapeHtml,
  calculateTierPricing,
  formatRemainingTime,
  formatTimestampUtc,
  formatQtyUpper,
  formatQtyRange,
  isUnlimitedQty,
  UNLIMITED_QTY,
} = require('../utils/formatters');
const {
  cleanSupportUsername,
  copyTextButton,
  getSupportInlineButton,
  buildMainReplyKeyboard,
  buildDeliveryTxtBuffer,
  sendDeliveredAccountsToChat,
  notifyAllAdmins,
} = require('../utils/deliveryHelper');

async function safeReplyOrEdit(ctx, html, keyboardMarkup, forceNewMessage = false) {
  const extra = {
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...(keyboardMarkup || {}),
  };

  if (!forceNewMessage && ctx.callbackQuery && ctx.callbackQuery.message) {
    try {
      return await ctx.editMessageText(html, extra);
    } catch (err) {
      if (String(err?.description || '').includes('message is not modified')) {
        return null;
      }
    }
  }
  return ctx.reply(html, extra);
}

function registerUserHandlers({ bot, db, binancePay, config, sessions }) {
  function getStoreViewSettings() {
    const s = db.getAllSettings();
    const minQty = Math.max(2, Number(s.min_order_qty || 2));
    const bulkMinQty = Math.max(minQty + 1, Number(s.bulk_min_qty || 5));
    const maxQty = Math.max(bulkMinQty, Number(s.max_order_qty || UNLIMITED_QTY));
    return {
      product_name: s.product_name || 'Gemini Ultra — 1 Month (20x Package)',
      product_description: s.product_description || '',
      single_price_usdt: s.single_price_usdt || '35.00',
      bulk_price_usdt: s.bulk_price_usdt || '22.00',
      bulk_min_qty: bulkMinQty,
      min_order_qty: minQty,
      max_order_qty: maxQty,
      binance_pay_id: s.binance_pay_id || config.binance.payId || '',
      binance_pay_name: s.binance_pay_name || config.binance.payName || 'Gemini Ultra Store',
      support_username: s.support_username || config.supportUsername || '',
      store_active: s.store_active !== 'false',
    };
  }

  /** Neat & clean quote-box price range block used across Home, Quantity & Pricing screens. */
  function buildPriceRangeBlock(s) {
    const stdMax = Math.max(s.min_order_qty, s.bulk_min_qty - 1);
    const upperLabel = isUnlimitedQty(s.max_order_qty)
      ? 'Unlimited'
      : `${s.max_order_qty} Accounts`;
    return (
      `<blockquote>` +
      `📌 <b>Minimum Select:</b> ${s.min_order_qty} Accounts\n` +
      `💵 <b>${s.min_order_qty} – ${stdMax} Accounts:</b> $${escapeHtml(s.single_price_usdt)} USDT / acc\n` +
      `🔥 <b>${s.bulk_min_qty} – ${upperLabel}:</b> $${escapeHtml(s.bulk_price_usdt)} USDT / acc` +
      `</blockquote>`
    );
  }

  function renderHomePayload(userId) {
    const s = getStoreViewSettings();
    const wallet = db.getUserWalletBalance(userId);

    const walletBanner =
      wallet.balanceE8 > 0n
        ? `<blockquote>👛 <b>Account Balance:</b> <b>$${escapeHtml(wallet.balanceUsdt)} USDT</b></blockquote>\n`
        : '';

    const statusBanner = !s.store_active
      ? `\n<blockquote>⚠️ <b>Notice:</b> Store checkout is temporarily paused.</blockquote>\n`
      : '';

    const html =
      `💎 <b>GEMINI ULTRA OFFICIAL STORE</b>\n` +
      `✨ <b>${escapeHtml(s.product_name)}</b>\n` +
      `──────────────────────\n` +
      `✅ <b>YOUR PLAN</b>\n` +
      `<blockquote>«20x higher usage limits than Pro plan\n` +
      `30 TB Google Storage &amp; early innovations\n` +
      `Google Flow &amp; Google Flow Music\n` +
      `Google Search (Gemini 4 Carbon, Nano Banana 3)\n` +
      `Gemini in Gmail, Docs, Vids &amp; Android Studio\n` +
      `Gemini Notebook &amp; Google Antigravity (Opus 5.5)\n` +
      `Google AI Studio &amp; Project Genie (Genie 3)\n` +
      `Developer Program Premium &amp; Colab (1,000 CU/mo)\n` +
      `YouTube Premium • Family &amp; Home Premium»</blockquote>\n\n` +
      `💰 <b>PRICING &amp; ORDER RULES</b>\n` +
      `${buildPriceRangeBlock(s)}\n` +
      `${walletBanner}` +
      `<blockquote>⚡ <i>Instant 24/7 Auto-Delivery • Binance Pay &amp; USDT (All Networks)</i></blockquote>` +
      `${statusBanner}`;

    const inlineRows = [
      [Markup.button.callback('🛒 Buy Gemini Ultra (20x)', 'menu:buy')],
      [
        Markup.button.callback('✨ Full Plan Features', 'menu:features'),
        Markup.button.callback('📊 Pricing Tiers', 'menu:pricing'),
      ],
      [
        Markup.button.callback(`💰 My Balance ($${wallet.balanceUsdt})`, 'menu:balance'),
        Markup.button.callback('📦 My Orders', 'menu:orders'),
      ],
      [getSupportInlineButton(s.support_username, '💬 Customer Support')],
    ];

    return {
      html,
      keyboard: Markup.inlineKeyboard(inlineRows),
    };
  }

  function renderQuantityPickerPayload() {
    const s = getStoreViewSettings();

    if (!s.store_active) {
      return {
        html:
          `🔧 <b>Store Temporarily Paused</b>\n\n` +
          `<blockquote>Checkout is currently paused for maintenance. Please check back shortly or contact Support.</blockquote>`,
        keyboard: Markup.inlineKeyboard([
          [getSupportInlineButton(s.support_username, '💬 Contact Support')],
          [Markup.button.callback('🏠 Back to Home', 'menu:home')],
        ]),
      };
    }

    const rangeHint = isUnlimitedQty(s.max_order_qty)
      ? `Min ${s.min_order_qty} – Unlimited`
      : `${s.min_order_qty}–${s.max_order_qty}`;

    const html =
      `✨ <b>${escapeHtml(s.product_name)}</b>\n\n` +
      `${buildPriceRangeBlock(s)}\n\n` +
      `Choose quantity (${rangeHint}):`;

    // Clean 4-column number grid matching screenshot (1 removed, starts strictly from 2)
    const quickQtys = [2, 3, 4, 5, 10, 15, 20, 25].filter(
      (q) => q >= s.min_order_qty && q <= s.max_order_qty
    );

    const rows = [];
    for (let i = 0; i < quickQtys.length; i += 4) {
      rows.push(
        quickQtys.slice(i, i + 4).map((q) => Markup.button.callback(String(q), `buy:preview:${q}`))
      );
    }

    rows.push([Markup.button.callback('✏️ Custom qty', 'buy:custom')]);
    rows.push([Markup.button.callback('🔙 Back', 'menu:home')]);

    return {
      html,
      keyboard: Markup.inlineKeyboard(rows),
    };
  }

  /**
   * Clean "Review your purchase" screen matching screenshots 2-4.
   */
  function renderReviewPurchasePayload(qty) {
    const s = getStoreViewSettings();
    const pricing = calculateTierPricing(qty, s);

    const smartTip = pricing.showBulkUpgradeTip
      ? `\n<blockquote>💡 <b>Bulk Savings Tip:</b> ${pricing.bulkMinQty} accounts cost only <b>$${pricing.bulkMinTotalFormatted} USDT</b> ($${pricing.bulkPriceFormatted}/acc) — cheaper than ${pricing.quantity} accounts!</blockquote>\n`
      : '';

    const html =
      `✨ <b>${escapeHtml(s.product_name)}</b>\n` +
      `Review your purchase\n\n` +
      `<blockquote>` +
      `Quantity: <b>${pricing.quantity}</b>\n` +
      `Unit price: <b>${pricing.unitPriceFormatted} USDT</b>\n` +
      `⏳ Duration: <b>30 days</b>\n` +
      `Delivery: <b>Instant Account</b>` +
      `</blockquote>\n\n` +
      `💰 <b>Total: ${pricing.totalFormatted} USDT</b>\n` +
      `${smartTip}\n` +
      `<blockquote>✅ <i>Proceed to select Binance Pay or USDT Crypto after confirmation.</i></blockquote>`;

    const rows = [
      [
        Markup.button.callback(
          `Confirm & pay ${pricing.totalFormatted} USDT`,
          `buy:pay:${pricing.quantity}`
        ),
      ],
    ];

    if (pricing.showBulkUpgradeTip) {
      rows.push([
        Markup.button.callback(
          `🔥 Upgrade to ${pricing.bulkMinQty} Accounts (${pricing.bulkMinTotalFormatted} USDT)`,
          `buy:preview:${pricing.bulkMinQty}`
        ),
      ]);
    }

    rows.push([
      Markup.button.callback('Change quantity', 'menu:buy'),
      Markup.button.callback('Back', 'menu:home'),
    ]);
    rows.push([Markup.button.callback('❌ Cancel', 'menu:home')]);

    return { html, keyboard: Markup.inlineKeyboard(rows) };
  }

  function renderPaymentMethodPayload(qty, userId) {
    const s = getStoreViewSettings();
    const pricing = calculateTierPricing(qty, s);
    const wallet = db.getUserWalletBalance(userId);

    const walletQuote =
      wallet.balanceE8 > 0n
        ? `\n<blockquote>👛 <b>Your Account Balance:</b> $${escapeHtml(wallet.balanceUsdt)} USDT</blockquote>`
        : '';

    const html =
      `✨ <b>${escapeHtml(s.product_name)}</b>\n` +
      `Quantity: <b>${pricing.quantity}</b>  •  💰 Total: <b>${pricing.totalFormatted} USDT</b>\n\n` +
      `<blockquote>💎 <b>Choose your preferred payment method:</b></blockquote>\n` +
      `<blockquote>🟡 <b>Binance is supported</b></blockquote>\n` +
      `<blockquote>✅ <i>It is Auto Pay, your order is completed within a few minutes.</i></blockquote>` +
      `${walletQuote}`;

    const rows = [
      [
        Markup.button.callback(
          `🟡 Pay via Binance Pay`,
          `buy:pay_binance:${pricing.quantity}`
        ),
      ],
      [
        Markup.button.callback(
          `💎 Pay via Crypto (USDT)`,
          `buy:pay_usdt_nets:${pricing.quantity}`
        ),
      ],
    ];

    if (wallet.balanceE8 >= pricing.totalE8) {
      rows.push([
        Markup.button.callback(
          `👛 Pay from Account Balance ($${wallet.balanceUsdt})`,
          `buy:pay_wallet:${pricing.quantity}`
        ),
      ]);
    }

    rows.push([
      Markup.button.callback('🔙 Back', `buy:preview:${pricing.quantity}`),
      Markup.button.callback('❌ Cancel', 'menu:home'),
    ]);

    return {
      html,
      keyboard: Markup.inlineKeyboard(rows),
    };
  }

  async function renderUsdtNetworkPickerPayload(qty) {
    const s = getStoreViewSettings();
    const pricing = calculateTierPricing(qty, s);
    const networks = await binancePay.getUsdtDepositNetworks(false);

    const html =
      `💎 <b>Select USDT Deposit Network</b>\n\n` +
      `<blockquote>` +
      `🔢 <b>Quantity:</b> ${pricing.quantity} Accounts\n` +
      `💰 <b>Total Deposit:</b> <b>${pricing.totalFormatted} USDT</b>` +
      `</blockquote>\n\n` +
      `<blockquote>✅ <i>All Binance USDT networks are supported. Choose your network below:</i></blockquote>`;

    const rows = [];
    for (let i = 0; i < networks.length; i += 2) {
      const pair = networks.slice(i, i + 2);
      rows.push(
        pair.map((net) =>
          Markup.button.callback(net.buttonLabel, `buy:usdt_net:${pricing.quantity}:${net.network}`)
        )
      );
    }

    rows.push([
      Markup.button.callback('🔙 Back to Payment Methods', `buy:pay:${pricing.quantity}`),
    ]);

    return {
      html,
      keyboard: Markup.inlineKeyboard(rows),
    };
  }

  function renderInvoicePayload(order) {
    const s = getStoreViewSettings();
    const remaining = formatRemainingTime(order.expires_at_ms);

    let html = '';
    let verifyButtonLabel = '✅ Verify Payment (Submit Order ID)';

    if (order.payment_method === 'USDT_CHAIN') {
      const netTitle = order.payment_network_name || order.payment_network || 'USDT Network';
      const netCode = order.payment_network || 'USDT';
      const addrDisplay = order.deposit_address
        ? `<code>${escapeHtml(order.deposit_address)}</code>`
        : '<i>Unavailable</i>';
      const memoBlock = order.deposit_tag
        ? `\n⚠️ <b>Required Memo / Tag:</b> <code>${escapeHtml(order.deposit_tag)}</code>`
        : '';

      html =
        `💎 <b>USDT Crypto Deposit</b>\n\n` +
        `<blockquote>` +
        `💰 <b>Deposit Amount:</b> <code>${escapeHtml(order.total_usdt)}</code> <b>USDT</b>\n` +
        `🌐 <b>Network:</b> <b>${escapeHtml(netTitle)}</b> (<code>${escapeHtml(netCode)}</code>)\n` +
        `🔢 <b>Quantity:</b> ${order.quantity} Accounts  •  #${escapeHtml(order.order_code)}\n` +
        `⏳ <b>Time left:</b> ${remaining}` +
        `</blockquote>\n\n` +
        `<b>Wallet Address:</b>\n${addrDisplay}${memoBlock}\n\n` +
        `<blockquote>📌 <b>How to send from Binance:</b>\n` +
        `1️⃣ Open Binance → <b>Wallets</b> → <b>Withdraw</b>\n` +
        `2️⃣ Select <b>USDT</b>\n` +
        `3️⃣ Paste the wallet address provided\n` +
        `4️⃣ Choose the matching network (<b>${escapeHtml(netCode)}</b>)\n` +
        `5️⃣ Enter the amount (exclude fee so <b>${escapeHtml(order.total_usdt)} USDT</b> arrives) and confirm</blockquote>\n\n` +
        `<blockquote>✅ <i>It is Auto Pay — after sending, paste your Transaction Hash (TxID) here and your order completes within moments.</i></blockquote>`;

      verifyButtonLabel = '✅ Verify USDT Transaction (Submit TxID)';
    } else {
      const payIdDisplay = s.binance_pay_id
        ? `<code>${escapeHtml(s.binance_pay_id)}</code>`
        : `<i>(Not configured)</i>`;

      html =
        `🟡 <b>Binance Pay</b>\n\n` +
        `<blockquote>` +
        `💰 <b>Exact Amount:</b> <code>${escapeHtml(order.total_usdt)}</code> <b>USDT</b>\n` +
        `🔢 <b>Quantity:</b> ${order.quantity} Accounts  •  #${escapeHtml(order.order_code)}\n` +
        `📝 <b>Note / Memo:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
        `⏳ <b>Time left:</b> ${remaining}` +
        `</blockquote>\n\n` +
        `Send <b>${escapeHtml(order.total_usdt)} USDT</b> to our Management Binance Pay ID:\n` +
        `${payIdDisplay}\n\n` +
        `<blockquote>⚠️ <b>After paying, send the Order ID</b> from your Binance Pay receipt here.\n` +
        `The system looks up that number immediately and completes your order automatically.</blockquote>`;
    }

    const copyRows = [];
    if (order.payment_method === 'USDT_CHAIN') {
      if (order.deposit_address) {
        copyRows.push([
          copyTextButton(
            `📋 Copy ${order.payment_network || 'USDT'} Deposit Address`,
            order.deposit_address
          ),
        ]);
      }
      const secondCopyRow = [
        copyTextButton(`📋 Copy Amount (${order.total_usdt})`, order.total_usdt),
      ];
      if (order.deposit_tag) {
        secondCopyRow.push(copyTextButton('📋 Copy Memo / Tag', order.deposit_tag));
      }
      copyRows.push(secondCopyRow);
    } else {
      if (s.binance_pay_id) {
        copyRows.push([
          copyTextButton(`📋 Copy Binance Pay ID (${s.binance_pay_id})`, s.binance_pay_id),
        ]);
      }
      copyRows.push([
        copyTextButton(`📋 Copy Amount (${order.total_usdt})`, order.total_usdt),
        copyTextButton(`📋 Copy Note (${order.order_code})`, order.order_code),
      ]);
    }

    const keyboard = Markup.inlineKeyboard([
      ...copyRows,
      [
        Markup.button.callback(
          verifyButtonLabel,
          `order:verify_prompt:${order.order_code}`
        ),
      ],
      [
        Markup.button.callback('🔄 Refresh Timer', `order:view:${order.order_code}`),
        Markup.button.callback('❌ Cancel Order', `order:cancel:${order.order_code}`),
      ],
      [getSupportInlineButton(s.support_username, '💬 Need Help? Support')],
    ]);

    return { html, keyboard };
  }

  function renderTechnicalIssueBalanceCreditedPayload({
    orderCode,
    creditedUsdt,
    newWalletBalanceUsdt,
    supportUsername,
    isExistingBalanceAttempt = false,
  }) {
    const headerLines = isExistingBalanceAttempt
      ? `👛 <b>Your Account Balance:</b> <b>$${escapeHtml(newWalletBalanceUsdt)} USDT</b> <i>(Safe &amp; Untouched)</i>`
      : `🧾 <b>Order ID:</b> <code>${escapeHtml(orderCode)}</code>\n` +
        `💵 <b>Verified Payment:</b> <b>$${escapeHtml(creditedUsdt)} USDT</b>\n` +
        `💰 <b>Added to Your Account:</b> <b>+$${escapeHtml(creditedUsdt)} USDT</b>\n` +
        `👛 <b>Available Account Balance:</b> <b>$${escapeHtml(newWalletBalanceUsdt)} USDT</b>`;

    const html =
      `⚠️ <b>TEMPORARY TECHNICAL ISSUE — BALANCE CREDITED</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `${headerLines}\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `⚙️ <b>Notice:</b> Your payment has been verified, but automated account delivery encountered a temporary <b>technical issue</b>.\n\n` +
      `✅ Your full funds are safely stored in your <b>Account Balance ($${escapeHtml(newWalletBalanceUsdt)} USDT)</b>.\n` +
      `💬 Please contact <b>Customer Support</b> below` +
      (orderCode ? ` with Order ID <code>${escapeHtml(orderCode)}</code>` : '') +
      ` for immediate delivery &amp; resolution!`;

    const keyboard = Markup.inlineKeyboard([
      [getSupportInlineButton(supportUsername, '💬 Contact Customer Support Now')],
      [
        Markup.button.callback('💰 View My Balance', 'menu:balance'),
        Markup.button.callback('📦 My Orders', 'menu:orders'),
      ],
    ]);

    return { html, keyboard };
  }

  async function handleVerifySubmission(ctx, orderCode, rawTxInput) {
    const userId = ctx.from.id;
    const username = ctx.from.username || null;
    const s = getStoreViewSettings();

    const recentFails = db.countRecentVerifyFailures(userId, 10 * 60 * 1000);
    if (recentFails >= config.security.maxVerifyAttemptsPer10Min) {
      db.logSecurityEvent({
        telegramId: userId,
        username,
        orderCode,
        eventType: 'RATE_LIMITED',
        submittedInput: rawTxInput,
        details: `Blocked after ${recentFails} failed attempts in 10m`,
      });
      return ctx.reply(
        `🛡️ <b>Security Cooldown Active</b>\n\n` +
          `Too many failed verification attempts. Please wait <b>10 minutes</b> before trying again, or contact Customer Support with your receipt.`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[getSupportInlineButton(s.support_username, '💬 Contact Support')]]),
        }
      );
    }

    const order = db.getOrderByCode(orderCode);
    if (!order || Number(order.telegram_id) !== Number(userId)) {
      sessions.delete(userId);
      return ctx.reply('❌ Order not found. Please start a new order from the menu.', {
        parse_mode: 'HTML',
      });
    }

    if (
      ['COMPLETED', 'CREDITED_TO_BALANCE', 'PAID_AWAITING_STOCK'].includes(order.status)
    ) {
      sessions.delete(userId);
      return ctx.reply(
        `✅ Order <code>${escapeHtml(order.order_code)}</code> has already been verified! Check <b>📦 My Orders</b> or <b>💰 My Balance</b>.`,
        { parse_mode: 'HTML' }
      );
    }

    if (order.status === 'CANCELLED') {
      sessions.delete(userId);
      return ctx.reply(
        `❌ Order <code>${escapeHtml(order.order_code)}</code> was cancelled. If you already sent funds, please contact Customer Support with your transaction details.`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[getSupportInlineButton(s.support_username, '💬 Contact Support')]]),
        }
      );
    }

    const checkingMsg = await ctx.reply(
      `🔍 <b>Verifying your transaction with Binance...</b>\n<i>Checking currency, exact USDT amount &amp; anti-duplicate ledger...</i>`,
      { parse_mode: 'HTML' }
    );

    let verifyResult;
    try {
      verifyResult = await binancePay.verifyOrderPayment({
        order,
        rawSubmittedId: rawTxInput,
        isTxAlreadyUsed: (key) => db.isTxKeyUsed(key),
      });
    } catch (err) {
      try {
        await ctx.telegram.deleteMessage(ctx.chat.id, checkingMsg.message_id);
      } catch (_) {}

      const msg =
        err.code === 'BINANCE_NOT_CONFIGURED'
          ? '⚠️ Automatic verification is temporarily unavailable. Please contact Customer Support with your receipt!'
          : `⚠️ Temporary connection issue reaching Binance API: <code>${escapeHtml(err.message)}</code>\nPlease try again in 10 seconds.`;

      return ctx.reply(msg, {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback(
              '🔁 Retry Verification',
              `order:verify_prompt:${order.order_code}`
            ),
          ],
          [getSupportInlineButton(s.support_username, '💬 Contact Support')],
        ]),
      });
    }

    try {
      await ctx.telegram.deleteMessage(ctx.chat.id, checkingMsg.message_id);
    } catch (_) {}

    if (!verifyResult.verified) {
      if (verifyResult.code !== 'IN_FLIGHT_LOCK' && verifyResult.code !== 'DEPOSIT_PENDING') {
        db.logSecurityEvent({
          telegramId: userId,
          username,
          orderCode: order.order_code,
          eventType: verifyResult.code || 'VERIFY_FAILED',
          submittedInput: rawTxInput,
          details: verifyResult.userMessage.replace(/<[^>]+>/g, ''),
        });
      }

      if (verifyResult.isSecurityFlag) {
        await notifyAllAdmins(
          ctx.telegram,
          config.adminIds,
          `🚨 <b>SECURITY ALERT — FLAGGED PAYMENT ATTEMPT</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `👤 <b>User:</b> ${username ? `@${escapeHtml(username)}` : 'No username'} (<code>${userId}</code>)\n` +
            `🧾 <b>Order:</b> <code>${escapeHtml(order.order_code)}</code> ($${escapeHtml(order.total_usdt)} USDT)\n` +
            `🚩 <b>Flag:</b> <b>${escapeHtml(verifyResult.code)}</b>\n` +
            `🔑 <b>Submitted ID:</b> <code>${escapeHtml(String(rawTxInput).slice(0, 90))}</code>`
        );
      }

      return ctx.reply(
        `${verifyResult.userMessage}\n\n` +
          `👇 Paste your valid <b>${order.payment_method === 'USDT_CHAIN' ? 'USDT Transaction Hash (TxID)' : 'Binance Pay Order ID'}</b> below to try again:`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('🧾 Back to Invoice', `order:view:${order.order_code}`)],
            [getSupportInlineButton(s.support_username, '💬 Contact Support')],
          ]),
        }
      );
    }

    // Payment verified! Settle atomically in SQLite (Delivers if stock available; otherwise credits user balance!)
    let settled;
    try {
      settled = db.settleVerifiedOrder({
        orderCode: order.order_code,
        proof: verifyResult.proof,
      });
    } catch (settleErr) {
      if (settleErr.code === 'DUPLICATE_TX') {
        db.logSecurityEvent({
          telegramId: userId,
          username,
          orderCode: order.order_code,
          eventType: 'RACE_DUPLICATE_BLOCKED',
          submittedInput: rawTxInput,
          details: 'Blocked at atomic SQLite UNIQUE constraint layer',
        });
        return ctx.reply(
          '🚫 Duplicate Transaction blocked! This payment was already claimed.',
          { parse_mode: 'HTML' }
        );
      }
      throw settleErr;
    }

    sessions.delete(userId);
    const remainingStock = db.getAvailableStockCount();

    if (settled.outcome === 'DELIVERED') {
      await sendDeliveredAccountsToChat({
        telegram: ctx.telegram,
        chatId: ctx.chat.id,
        order: settled.order,
        credentials: settled.deliveredCredentials,
        supportUsername: s.support_username,
      });

      await notifyAllAdmins(
        ctx.telegram,
        config.adminIds,
        `💰 <b>NEW VERIFIED SALE — AUTO DELIVERED!</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━━━\n` +
          `🧾 <b>Order:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
          `👤 <b>Buyer:</b> ${username ? `@${escapeHtml(username)}` : 'User'} (<code>${userId}</code>)\n` +
          `📦 <b>Qty:</b> <b>${order.quantity} Accounts</b> ${order.is_bulk ? '(🔥 Bulk)' : ''}\n` +
          `💵 <b>Paid:</b> <b>${escapeHtml(verifyResult.proof.amountUsdt)} USDT</b> (${escapeHtml(verifyResult.proof.source)})\n` +
          `🔑 <b>Tx Ref:</b> <code>${escapeHtml(verifyResult.proof.submittedRaw.slice(0, 64))}</code>\n` +
          `📊 <b>Remaining Admin Stock:</b> <b>${remainingStock}</b>`
      );
    } else {
      // Accounts unavailable -> Credited to customer's Account Balance + show Technical Issue Support card!
      const techCard = renderTechnicalIssueBalanceCreditedPayload({
        orderCode: order.order_code,
        creditedUsdt: settled.creditedUsdt,
        newWalletBalanceUsdt: settled.newWalletBalanceUsdt,
        supportUsername: s.support_username,
      });

      await ctx.reply(techCard.html, {
        parse_mode: 'HTML',
        ...techCard.keyboard,
      });

      await notifyAllAdmins(
        ctx.telegram,
        config.adminIds,
        `🚨 <b>PAID ORDER — CREDITED TO USER BALANCE (NO STOCK)</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━━━\n` +
          `🧾 <b>Order:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
          `👤 <b>Buyer:</b> ${username ? `@${escapeHtml(username)}` : 'User'} (<code>${userId}</code>)\n` +
          `📦 <b>Ordered Qty:</b> <b>${order.quantity} Accounts</b> (Admin Stock was ${remainingStock})\n` +
          `💵 <b>Verified Paid:</b> <b>$${escapeHtml(verifyResult.proof.amountUsdt)} USDT</b> (${escapeHtml(verifyResult.proof.source)})\n` +
          `👛 <b>User New Balance:</b> <b>$${escapeHtml(settled.newWalletBalanceUsdt)} USDT</b>\n` +
          `🔑 <b>Tx Ref:</b> <code>${escapeHtml(verifyResult.proof.submittedRaw.slice(0, 64))}</code>\n\n` +
          `<i>Customer was shown the Technical Issue notice &amp; asked to contact Support. Add stock and tap Deliver below to fulfill &amp; deduct their balance automatically!</i>`,
        Markup.inlineKeyboard([
          [
            Markup.button.callback(
              `⚡ Deliver ${order.quantity} Accs & Deduct Balance`,
              `admin:fulfill:${order.order_code}`
            ),
          ],
        ])
      );
    }
  }

  // ==========================================
  // COMMANDS & REPLY KEYBOARD TRIGGERS
  // ==========================================
  bot.start(async (ctx) => {
    sessions.delete(ctx.from.id);
    const isAdm = config.isAdmin(ctx.from.id);
    await ctx.reply('👋 Welcome to <b>Gemini Ultra Official Store</b>!', {
      parse_mode: 'HTML',
      ...buildMainReplyKeyboard(isAdm),
    });
    const { html, keyboard } = renderHomePayload(ctx.from.id);
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.hears('🛒 Buy Gemini Ultra', async (ctx) => {
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderQuantityPickerPayload();
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.hears('💰 My Balance', async (ctx) => {
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderBalancePayload(ctx.from.id, getStoreViewSettings());
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.hears('✨ Plan Features', async (ctx) => {
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderPlanFeaturesPayload(getStoreViewSettings());
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.hears(['📊 Pricing Tiers', '📊 Pricing & Stock'], async (ctx) => {
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderPricingTablePayload(getStoreViewSettings());
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.hears('📦 My Orders', async (ctx) => {
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderMyOrdersPayload(ctx.from.id);
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.hears('💬 Customer Support', async (ctx) => {
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderSupportPayload(getStoreViewSettings(), ctx.from.id);
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  // ==========================================
  // INLINE CALLBACK ACTIONS
  // ==========================================
  bot.action('menu:home', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderHomePayload(ctx.from.id);
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('menu:buy', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderQuantityPickerPayload();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('menu:balance', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderBalancePayload(ctx.from.id, getStoreViewSettings());
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('menu:features', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderPlanFeaturesPayload(getStoreViewSettings());
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('menu:pricing', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderPricingTablePayload(getStoreViewSettings());
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('menu:orders', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderMyOrdersPayload(ctx.from.id);
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('menu:support', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderSupportPayload(getStoreViewSettings(), ctx.from.id);
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('support:write', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.set(ctx.from.id, { step: 'USER_WRITING_SUPPORT' });
    await safeReplyOrEdit(
      ctx,
      `✉️ <b>Send a Message to Support</b>\n\n` +
        `Type your question or issue below (include your Order ID if applicable), and we will forward it directly to our Support team:`,
      Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'menu:home')]])
    );
  });

  bot.action('buy:custom', async (ctx) => {
    await ctx.answerCbQuery();
    const s = getStoreViewSettings();
    sessions.set(ctx.from.id, { step: 'USER_AWAITING_CUSTOM_QTY' });
    const promptRange = isUnlimitedQty(s.max_order_qty)
      ? `<b>${s.min_order_qty}</b> or more (Unlimited)`
      : `between <b>${s.min_order_qty}</b> and <b>${s.max_order_qty}</b>`;

    await safeReplyOrEdit(
      ctx,
      `✏️ <b>Enter Custom Quantity</b>\n\n` +
        `${buildPriceRangeBlock(s)}\n\n` +
        `👇 Type any whole number (${promptRange}):`,
      Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'menu:buy')]])
    );
  });

  bot.action(/^buy:preview:(\d+)$/, async (ctx) => {
    const qty = Number(ctx.match[1]);
    const s = getStoreViewSettings();
    if (qty < s.min_order_qty) {
      await ctx.answerCbQuery(`Minimum select is ${s.min_order_qty} accounts!`, {
        show_alert: true,
      });
      return;
    }
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    try {
      const { html, keyboard } = renderReviewPurchasePayload(qty);
      await safeReplyOrEdit(ctx, html, keyboard);
    } catch (err) {
      await ctx.reply(`❌ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
  });

  bot.action(/^buy:pay:(\d+)$/, async (ctx) => {
    const qty = Number(ctx.match[1]);
    const s = getStoreViewSettings();
    if (qty < s.min_order_qty) {
      await ctx.answerCbQuery(`Minimum select is ${s.min_order_qty} accounts!`, {
        show_alert: true,
      });
      return;
    }
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    try {
      const { html, keyboard } = renderPaymentMethodPayload(qty, ctx.from.id);
      await safeReplyOrEdit(ctx, html, keyboard);
    } catch (err) {
      await ctx.reply(`❌ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
  });

  // 1) BINANCE ID PAY CHECKOUT
  bot.action(/^buy:pay_binance:(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const qty = Number(ctx.match[1]);
    const s = getStoreViewSettings();

    if (!s.store_active) {
      return ctx.reply('⚠️ Store checkout is temporarily paused.', { parse_mode: 'HTML' });
    }

    try {
      const pricing = calculateTierPricing(qty, s);
      await binancePay.syncServerTime(false);
      const order = db.createOrder({
        telegramId: ctx.from.id,
        username: ctx.from.username || null,
        productName: s.product_name,
        quantity: pricing.quantity,
        isBulk: pricing.isBulk,
        unitPriceUsdt: pricing.unitPriceFormatted,
        totalUsdt: pricing.totalFormatted,
        paymentMethod: 'BINANCE_PAY',
        binanceNowMs: binancePay.getBinanceNowMs(),
        expiryMinutes: config.security.orderExpiryMinutes,
        maxPendingPerUser: config.security.maxPendingOrdersPerUser,
      });

      sessions.set(ctx.from.id, {
        step: 'USER_AWAITING_TX_ID',
        orderCode: order.order_code,
      });

      const { html, keyboard } = renderInvoicePayload(order);
      await safeReplyOrEdit(ctx, html, keyboard);
    } catch (err) {
      const buttons =
        err.code === 'TOO_MANY_PENDING_ORDERS'
          ? Markup.inlineKeyboard([
              [Markup.button.callback('📦 View Pending Orders', 'menu:orders')],
              [Markup.button.callback('🏠 Home', 'menu:home')],
            ])
          : Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'menu:buy')]]);

      await safeReplyOrEdit(
        ctx,
        `⚠️ <b>Cannot Create Order</b>\n\n${escapeHtml(err.message)}`,
        buttons
      );
    }
  });

  // 2) USDT ALL-NETWORK SELECTOR
  bot.action(/^buy:pay_usdt_nets:(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery('Loading USDT networks...');
    const qty = Number(ctx.match[1]);
    try {
      const { html, keyboard } = await renderUsdtNetworkPickerPayload(qty);
      await safeReplyOrEdit(ctx, html, keyboard);
    } catch (err) {
      await safeReplyOrEdit(
        ctx,
        `⚠️ <b>Unable to Load USDT Networks</b>\n\n<code>${escapeHtml(err.message)}</code>`,
        Markup.inlineKeyboard([
          [Markup.button.callback('🔙 Back to Payment Options', `buy:pay:${qty}`)],
        ])
      );
    }
  });

  // 3) USDT SPECIFIC NETWORK ADDRESS INVOICE
  bot.action(/^buy:usdt_net:(\d+):([A-Z0-9_]+)$/, async (ctx) => {
    const qty = Number(ctx.match[1]);
    const networkCode = ctx.match[2];
    const s = getStoreViewSettings();

    if (!s.store_active) {
      await ctx.answerCbQuery('Store checkout paused', { show_alert: true });
      return;
    }

    await ctx.answerCbQuery(`Fetching ${networkCode} address...`);

    try {
      const pricing = calculateTierPricing(qty, s);
      const [addrInfo] = await Promise.all([
        binancePay.getUsdtDepositAddress(networkCode),
        binancePay.syncServerTime(false),
      ]);

      const order = db.createOrder({
        telegramId: ctx.from.id,
        username: ctx.from.username || null,
        productName: s.product_name,
        quantity: pricing.quantity,
        isBulk: pricing.isBulk,
        unitPriceUsdt: pricing.unitPriceFormatted,
        totalUsdt: pricing.totalFormatted,
        paymentMethod: 'USDT_CHAIN',
        paymentNetwork: addrInfo.network,
        paymentNetworkName: addrInfo.networkName,
        depositAddress: addrInfo.address,
        depositTag: addrInfo.tag,
        binanceNowMs: binancePay.getBinanceNowMs(),
        expiryMinutes: config.security.orderExpiryMinutes,
        maxPendingPerUser: config.security.maxPendingOrdersPerUser,
      });

      sessions.set(ctx.from.id, {
        step: 'USER_AWAITING_TX_ID',
        orderCode: order.order_code,
      });

      const { html, keyboard } = renderInvoicePayload(order);
      await safeReplyOrEdit(ctx, html, keyboard);
    } catch (err) {
      const buttons =
        err.code === 'TOO_MANY_PENDING_ORDERS'
          ? Markup.inlineKeyboard([
              [Markup.button.callback('📦 View Pending Orders', 'menu:orders')],
              [Markup.button.callback('🏠 Home', 'menu:home')],
            ])
          : Markup.inlineKeyboard([
              [Markup.button.callback('🔙 Choose Another Network', `buy:pay_usdt_nets:${qty}`)],
            ]);

      await safeReplyOrEdit(
        ctx,
        `⚠️ <b>Cannot Create USDT Deposit Invoice</b>\n\n${escapeHtml(err.message)}`,
        buttons
      );
    }
  });

  // 4) PAY WITH CREDITED ACCOUNT WALLET BALANCE
  bot.action(/^buy:pay_wallet:(\d+)$/, async (ctx) => {
    const qty = Number(ctx.match[1]);
    const s = getStoreViewSettings();
    await ctx.answerCbQuery();

    try {
      const pricing = calculateTierPricing(qty, s);
      const res = db.purchaseWithWalletBalance({
        telegramId: ctx.from.id,
        username: ctx.from.username || null,
        productName: s.product_name,
        quantity: pricing.quantity,
        isBulk: pricing.isBulk,
        unitPriceUsdt: pricing.unitPriceFormatted,
        totalUsdt: pricing.totalFormatted,
      });

      if (res.outcome === 'TECH_ISSUE_BALANCE_KEPT') {
        const techCard = renderTechnicalIssueBalanceCreditedPayload({
          orderCode: null,
          creditedUsdt: '0.00',
          newWalletBalanceUsdt: res.walletBalanceUsdt,
          supportUsername: s.support_username,
          isExistingBalanceAttempt: true,
        });
        return safeReplyOrEdit(ctx, techCard.html, techCard.keyboard);
      }

      await sendDeliveredAccountsToChat({
        telegram: ctx.telegram,
        chatId: ctx.chat.id,
        order: res.order,
        credentials: res.deliveredCredentials,
        supportUsername: s.support_username,
      });

      await notifyAllAdmins(
        ctx.telegram,
        config.adminIds,
        `👛 <b>WALLET BALANCE PURCHASE DELIVERED!</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━━━\n` +
          `🧾 <b>Order:</b> <code>${escapeHtml(res.order.order_code)}</code>\n` +
          `👤 <b>Buyer:</b> <code>${ctx.from.id}</code>\n` +
          `📦 <b>Qty:</b> ${pricing.quantity} Accounts ($${pricing.totalFormatted} USDT)\n` +
          `👛 <b>Remaining User Balance:</b> $${escapeHtml(res.newWalletBalanceUsdt)} USDT`
      );
    } catch (err) {
      await safeReplyOrEdit(
        ctx,
        `⚠️ ${escapeHtml(err.message)}`,
        Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', `buy:preview:${qty}`)]])
      );
    }
  });

  // ==========================================
  // ORDER VIEW, VERIFY PROMPT, CANCEL & TXT
  // ==========================================
  bot.action(/^order:view:(GS-[A-Z0-9]+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const orderCode = ctx.match[1];
    const order = db.getOrderByCode(orderCode);

    if (!order || Number(order.telegram_id) !== Number(ctx.from.id)) {
      return safeReplyOrEdit(
        ctx,
        '❌ Order not found.',
        Markup.inlineKeyboard([[Markup.button.callback('📦 My Orders', 'menu:orders')]])
      );
    }

    if (order.status === 'PENDING') {
      sessions.set(ctx.from.id, {
        step: 'USER_AWAITING_TX_ID',
        orderCode: order.order_code,
      });
      const { html, keyboard } = renderInvoicePayload(order);
      return safeReplyOrEdit(ctx, html, keyboard);
    }

    const s = getStoreViewSettings();
    const creds = JSON.parse(order.delivered_credentials_json || '[]');

    let statusNote = '';
    if (order.status === 'CREDITED_TO_BALANCE') {
      statusNote =
        `\n⚠️ <b>Technical Delivery Hold:</b>\n` +
        `Paid amount (<b>$${escapeHtml(order.credited_balance_usdt || order.total_usdt)} USDT</b>) was safely credited to your <b>Account Balance</b>. Contact Customer Support below for instant delivery!\n`;
    }

    const credSection =
      creds.length > 0
        ? `\n🔐 <b>Delivered Credentials:</b>\n` +
          creds
            .slice(0, 10)
            .map((c, i) => `<b>${i + 1}.</b> <code>${escapeHtml(c)}</code>`)
            .join('\n') +
          (creds.length > 10
            ? `\n<i>(+ ${creds.length - 10} more — tap Download .txt below for full list)</i>`
            : '')
        : '';

    const lateVerifyBtn =
      order.status === 'EXPIRED'
        ? [
            [
              Markup.button.callback(
                '✅ Already Paid? Verify Transaction',
                `order:verify_prompt:${order.order_code}`
              ),
            ],
          ]
        : [];

    const downloadBtn =
      creds.length > 0
        ? [[Markup.button.callback('📄 Download .txt File', `order:txt:${order.order_code}`)]]
        : [];

    const methodLabel =
      order.payment_method === 'USDT_CHAIN'
        ? `USDT (${order.payment_network_name || order.payment_network || 'Chain'})`
        : order.payment_method === 'WALLET_BALANCE'
          ? 'Account Balance'
          : 'Binance ID Pay';

    const html =
      `🧾 <b>ORDER DETAILS — #${escapeHtml(order.order_code)}</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📌 <b>Status:</b> <b>${escapeHtml(order.status)}</b>\n` +
      `📦 <b>Package:</b> ${escapeHtml(order.product_name)}\n` +
      `🔢 <b>Quantity:</b> ${order.quantity} Accounts\n` +
      `💰 <b>Total:</b> $${escapeHtml(order.total_usdt)} USDT\n` +
      `💳 <b>Method:</b> ${escapeHtml(methodLabel)}\n` +
      `🕒 <b>Created:</b> ${formatTimestampUtc(order.created_at_ms)}\n` +
      `${statusNote}${credSection}`;

    await safeReplyOrEdit(
      ctx,
      html,
      Markup.inlineKeyboard([
        ...downloadBtn,
        ...lateVerifyBtn,
        [
          Markup.button.callback('🔙 My Orders', 'menu:orders'),
          getSupportInlineButton(s.support_username, '💬 Support'),
        ],
      ])
    );
  });

  bot.action(/^order:verify_prompt:(GS-[A-Z0-9]+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const orderCode = ctx.match[1];
    const order = db.getOrderByCode(orderCode);

    if (!order || Number(order.telegram_id) !== Number(ctx.from.id)) {
      return ctx.reply('❌ Order not found.');
    }

    if (
      ['COMPLETED', 'CREDITED_TO_BALANCE', 'PAID_AWAITING_STOCK'].includes(order.status)
    ) {
      return ctx.reply('✅ This order is already verified!');
    }

    sessions.set(ctx.from.id, {
      step: 'USER_AWAITING_TX_ID',
      orderCode: order.order_code,
    });

    const promptInstruction =
      order.payment_method === 'USDT_CHAIN'
        ? `👇 <b>Please paste your USDT Transaction Hash (TxID)</b> (or block explorer link) below:`
        : `👇 <b>Please paste your Binance Pay Order ID</b> (from your Binance payment receipt) below:`;

    await ctx.reply(
      `🔐 <b>AUTO-VERIFY PAYMENT</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `🧾 <b>Order:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
        `💰 <b>Expected Amount:</b> <b>${escapeHtml(order.total_usdt)} USDT</b>\n\n` +
        `${promptInstruction}`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('🔙 Back to Invoice', `order:view:${order.order_code}`)],
        ]),
      }
    );
  });

  bot.action(/^order:cancel:(GS-[A-Z0-9]+)$/, async (ctx) => {
    await ctx.answerCbQuery('Order cancelled');
    const orderCode = ctx.match[1];
    db.cancelPendingOrder(orderCode, ctx.from.id);
    sessions.delete(ctx.from.id);

    await safeReplyOrEdit(
      ctx,
      `❌ <b>Order #${escapeHtml(orderCode)} Cancelled</b>\n\nNo charges were made. You can create a new order anytime!`,
      Markup.inlineKeyboard([
        [Markup.button.callback('🛒 New Order', 'menu:buy')],
        [Markup.button.callback('🏠 Back to Store', 'menu:home')],
      ])
    );
  });

  bot.action(/^order:txt:(GS-[A-Z0-9]+)$/, async (ctx) => {
    await ctx.answerCbQuery('Generating .txt file...');
    const orderCode = ctx.match[1];
    const order = db.getOrderByCode(orderCode);
    if (!order || Number(order.telegram_id) !== Number(ctx.from.id)) {
      return ctx.reply('❌ Order not found.');
    }
    const creds = JSON.parse(order.delivered_credentials_json || '[]');
    if (creds.length === 0) {
      return ctx.reply('⚠️ No delivered credentials attached to this order yet.');
    }
    const { buffer, filename } = buildDeliveryTxtBuffer(order, creds);
    await ctx.replyWithDocument(
      { source: buffer, filename },
      { caption: `📄 Order #${order.order_code} — ${creds.length} Account(s)` }
    );
  });

  // ==========================================
  // RENDER HELPERS (NO STOCK EXPOSURE)
  // ==========================================
  function renderBalancePayload(userId, s) {
    const wallet = db.getUserWalletBalance(userId);
    const ledger = db.getUserWalletLedger(userId, 8);

    const historyLines =
      ledger.length === 0
        ? '<i>No balance transactions yet.</i>'
        : ledger
            .map(
              (item) =>
                `• <b>${escapeHtml(item.amount_usdt)} USDT</b> — ${escapeHtml(item.note || item.type)}`
            )
            .join('\n');

    const html =
      `💰 <b>MY ACCOUNT BALANCE</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `👛 <b>Available Balance:</b> <b>$${escapeHtml(wallet.balanceUsdt)} USDT</b>\n` +
      `🆔 <b>Account ID:</b> <code>${userId}</code>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📜 <b>Recent Balance Activity:</b>\n${historyLines}\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `<i>You can use your Account Balance at checkout anytime, or contact Customer Support for instant assistance.</i>`;

    return {
      html,
      keyboard: Markup.inlineKeyboard([
        [Markup.button.callback('🛒 Buy Gemini Ultra', 'menu:buy')],
        [
          getSupportInlineButton(s.support_username, '💬 Contact Support'),
          Markup.button.callback('🏠 Home', 'menu:home'),
        ],
      ]),
    };
  }

  function renderPlanFeaturesPayload(s) {
    const html =
      `✨ <b>GEMINI ULTRA (20x) — INCLUDED PLAN FEATURES</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `🚀 <b>20x higher usage limits in Gemini app than Pro plan</b>\n` +
      `☁️ <b>30 TB Storage</b> • Early access to new innovations\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `🎬 <b>Google Flow</b>\n` +
      `<i>Higher access to AI creative studio tool to create cinematic scenes &amp; stories with Google's advanced generative models</i>\n\n` +
      `🔍 <b>Google Search</b>\n` +
      `<i>Highest access to Gemini 4 Carbon, Nano Banana 3, and more</i>\n\n` +
      `✉️ <b>Gemini in Gmail, Docs, Vids, and more</b>\n` +
      `<i>Higher access to Gemini directly in Google apps like Docs, Sheets, and Slides</i>\n\n` +
      `📓 <b>Gemini Notebook</b>\n` +
      `<i>Expanded access with Audio &amp; Video Overviews, Quizzes, and more</i>\n\n` +
      `🚀 <b>Google Antigravity</b>\n` +
      `<i>Higher rate limits to advanced models, including Gemini 4 Carbon and Opus 5.5, in Google Antigravity</i>\n\n` +
      `🛠️ <b>Google Developer Program premium</b>\n` +
      `<i>Build, learn, and grow faster with Codelabs, Communities, and higher Cloud credits</i>\n\n` +
      `🧪 <b>Google AI Studio</b>\n` +
      `<i>Highest limits to prototype, experiment, and build with Gemini 4 Carbon &amp; media generation models</i>\n\n` +
      `🌍 <b>Project Genie</b>\n` +
      `<i>Create and explore interactive worlds in real-time with breakthrough Genie 3 world model</i>\n\n` +
      `🎵 <b>Google Flow Music</b>\n` +
      `<i>Highest access to Google's AI music studio</i>\n\n` +
      `🤖 <b>Gemini in Android Studio</b>\n` +
      `<i>Expanded limits to best Gemini models for agentic AI assistance</i>\n\n` +
      `💻 <b>Colab</b>\n` +
      `<i>1,000 compute units per month, premium accelerators, background execution, longest runtimes &amp; higher Gemini limits</i>\n\n` +
      `▶️ <b>YouTube Premium • Family</b>\n` +
      `<i>YouTube and YouTube Music ad-free, offline, and in background on up to 6 accounts</i>\n\n` +
      `🏠 <b>Google Home Premium • Advanced</b>\n` +
      `<i>24/7 video history, event descriptions, and more</i>`;

    return {
      html,
      keyboard: Markup.inlineKeyboard([
        [Markup.button.callback('🛒 Buy Gemini Ultra Now', 'menu:buy')],
        [
          Markup.button.callback('📊 View Pricing Tiers', 'menu:pricing'),
          Markup.button.callback('🏠 Home', 'menu:home'),
        ],
      ]),
    };
  }

  function renderPricingTablePayload(s) {
    const sampleQtys = [2, 3, 4, 5, 10, 15, 20, 25, 50].filter(
      (v, idx, arr) => v >= s.min_order_qty && v <= s.max_order_qty && arr.indexOf(v) === idx
    );

    const breakdownLines = sampleQtys
      .map((q) => {
        const p = calculateTierPricing(q, s);
        const badge = p.isBulk ? '🔥' : '•';
        return `${badge} <b>${q} Accounts:</b> $${p.totalFormatted} USDT <i>($${p.unitPriceFormatted}/acc)</i>`;
      })
      .join('\n');

    const html =
      `📊 <b>GEMINI ULTRA PRICING TIERS</b>\n` +
      `✨ <b>${escapeHtml(s.product_name)}</b>\n\n` +
      `${buildPriceRangeBlock(s)}\n\n` +
      `🧮 <b>Quick Price Examples</b>\n` +
      `<blockquote>${breakdownLines}</blockquote>\n\n` +
      `<blockquote>💳 <i>Binance ID Pay &amp; All-Network USDT Auto-Pay Supported</i></blockquote>`;

    return {
      html,
      keyboard: Markup.inlineKeyboard([
        [Markup.button.callback('🛒 Order Now', 'menu:buy')],
        [Markup.button.callback('🏠 Back to Home', 'menu:home')],
      ]),
    };
  }

  function renderMyOrdersPayload(userId) {
    const orders = db.getUserRecentOrders(userId, 10);
    if (orders.length === 0) {
      return {
        html:
          `📦 <b>MY ORDERS</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━━━\n` +
          `You haven't placed any orders yet.\n\n` +
          `Tap <b>🛒 Buy Now</b> below to purchase your Gemini Ultra 1-Month (20x) package!`,
        keyboard: Markup.inlineKeyboard([
          [Markup.button.callback('🛒 Buy Now', 'menu:buy')],
          [Markup.button.callback('🏠 Home', 'menu:home')],
        ]),
      };
    }

    const statusIcon = {
      COMPLETED: '✅',
      CREDITED_TO_BALANCE: '💰',
      PAID_AWAITING_STOCK: '⏳',
      PENDING: '🟡',
      EXPIRED: '⌛',
      CANCELLED: '❌',
    };

    const statusLabel = {
      CREDITED_TO_BALANCE: 'BALANCE CREDITED',
    };

    const buttons = orders.map((o) => {
      const icon = statusIcon[o.status] || '•';
      const st = statusLabel[o.status] || o.status;
      return [
        Markup.button.callback(
          `${icon} #${o.order_code} • ${o.quantity} Accs • $${o.total_usdt} (${st})`,
          `order:view:${o.order_code}`
        ),
      ];
    });

    buttons.push([Markup.button.callback('🏠 Back to Home', 'menu:home')]);

    const html =
      `📦 <b>MY RECENT ORDERS</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `Tap any order below to view details, download <code>.txt</code>, or complete payment:`;

    return {
      html,
      keyboard: Markup.inlineKeyboard(buttons),
    };
  }

  function renderSupportPayload(s, userId) {
    const clean = cleanSupportUsername(s.support_username);
    const wallet = db.getUserWalletBalance(userId);
    const contactLine = clean
      ? `👨‍💻 <b>Direct Telegram Support:</b> @${escapeHtml(clean)}`
      : `👨‍💻 <b>In-Bot Support Ticket:</b> Tap <i>Send Message to Support</i> below`;

    const html =
      `💬 <b>CUSTOMER SUPPORT CENTER</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `${contactLine}\n` +
      `🆔 <b>Your Telegram ID:</b> <code>${userId}</code>\n` +
      `👛 <b>Account Balance:</b> <b>$${escapeHtml(wallet.balanceUsdt)} USDT</b>\n\n` +
      `Need help with a technical delivery issue, balance order, or custom bulk request (20+ accounts)? Contact Support directly below!`;

    const rows = [];
    if (clean) {
      rows.push([Markup.button.url(`💬 Chat with @${clean}`, `https://t.me/${clean}`)]);
    }
    rows.push([Markup.button.callback('✉️ Send Support Ticket via Bot', 'support:write')]);
    rows.push([Markup.button.callback('🏠 Back to Store', 'menu:home')]);

    return {
      html,
      keyboard: Markup.inlineKeyboard(rows),
    };
  }

  return {
    async handleUserSessionText(ctx, session) {
      const text = (ctx.message.text || '').trim();

      if (session.step === 'USER_AWAITING_CUSTOM_QTY') {
        const s = getStoreViewSettings();
        const qty = Number(text);
        if (!Number.isInteger(qty) || qty < s.min_order_qty || qty > s.max_order_qty) {
          const rangeMsg = isUnlimitedQty(s.max_order_qty)
            ? `<b>${s.min_order_qty}</b> or higher`
            : `between <b>${s.min_order_qty}</b> and <b>${s.max_order_qty}</b>`;
          return ctx.reply(
            `❌ Minimum select is <b>${s.min_order_qty} accounts</b>. Please enter a whole number (${rangeMsg}):`,
            { parse_mode: 'HTML' }
          );
        }
        sessions.delete(ctx.from.id);
        const { html, keyboard } = renderReviewPurchasePayload(qty);
        return ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
      }

      if (session.step === 'USER_AWAITING_TX_ID') {
        return handleVerifySubmission(ctx, session.orderCode, text);
      }

      if (session.step === 'USER_WRITING_SUPPORT') {
        sessions.delete(ctx.from.id);
        const username = ctx.from.username ? `@${escapeHtml(ctx.from.username)}` : 'No username';
        const wallet = db.getUserWalletBalance(ctx.from.id);
        await notifyAllAdmins(
          ctx.telegram,
          config.adminIds,
          `📩 <b>NEW CUSTOMER SUPPORT MESSAGE</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `👤 <b>From:</b> ${escapeHtml(ctx.from.first_name || 'User')} (${username})\n` +
            `🆔 <b>User ID:</b> <code>${ctx.from.id}</code>\n` +
            `👛 <b>User Balance:</b> $${escapeHtml(wallet.balanceUsdt)} USDT\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `${escapeHtml(text)}\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `<i>Reply with:</i> <code>/reply ${ctx.from.id} your message</code>`
        );
        return ctx.reply(
          `✅ <b>Message Sent to Support!</b>\nOur team has received your message and will respond shortly.`,
          {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Back to Store', 'menu:home')]]),
          }
        );
      }

      return false;
    },
  };
}

module.exports = { registerUserHandlers, safeReplyOrEdit };
