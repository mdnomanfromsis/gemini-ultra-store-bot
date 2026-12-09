const { Markup } = require('telegraf');
const {
  escapeHtml,
  calculateTierPricing,
  formatRemainingTime,
  formatTimestampUtc,
} = require('../utils/formatters');
const {
  cleanSupportUsername,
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
    return {
      product_name: s.product_name || 'Gemini Ultra — 1 Month (20x Package)',
      product_description: s.product_description || '',
      single_price_usdt: s.single_price_usdt || '35.00',
      bulk_price_usdt: s.bulk_price_usdt || '22.00',
      bulk_min_qty: Number(s.bulk_min_qty || 5),
      min_order_qty: Number(s.min_order_qty || 1),
      max_order_qty: Number(s.max_order_qty || 20),
      binance_pay_id: s.binance_pay_id || config.binance.payId || '',
      binance_pay_name: s.binance_pay_name || config.binance.payName || 'Gemini Ultra Store',
      support_username: s.support_username || config.supportUsername || '',
      store_active: s.store_active !== 'false',
    };
  }

  function renderHomePayload() {
    const s = getStoreViewSettings();
    const stock = db.getAvailableStockCount();
    const stockBadge =
      stock > 0 ? `🟢 <b>${stock} Account(s) Ready</b>` : `🔴 <b>Out of Stock</b>`;

    const singleTierMax = Math.max(1, s.bulk_min_qty - 1);
    const singleTierLabel =
      singleTierMax === 1 ? '1 Account' : `1 – ${singleTierMax} Accounts`;

    const statusBanner = !s.store_active
      ? `\n⚠️ <b>Notice:</b> Store checkout is temporarily paused for maintenance.\n`
      : '';

    const html =
      `💎 <b>GEMINI ULTRA OFFICIAL STORE</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📦 <b>Package:</b> ${escapeHtml(s.product_name)}\n` +
      `${escapeHtml(s.product_description)}\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📊 <b>Live Stock:</b> ${stockBadge}\n` +
      `⚡ <b>Delivery:</b> Instant Auto-Delivery (24/7)\n` +
      `💳 <b>Payment:</b> Binance ID Pay (<b>USDT</b> Auto-Verify)\n\n` +
      `💰 <b>Pricing Tiers:</b>\n` +
      `• <b>${singleTierLabel}:</b> <b>$${escapeHtml(s.single_price_usdt)} USDT</b> / acc\n` +
      `• 🔥 <b>Bulk (${s.bulk_min_qty} – ${s.max_order_qty} Accounts):</b> <b>$${escapeHtml(s.bulk_price_usdt)} USDT</b> / acc\n` +
      `${statusBanner}` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `👇 <b>Select an option below:</b>`;

    const inlineRows = [
      [Markup.button.callback('🛒 Buy Gemini Ultra (20x)', 'menu:buy')],
      [
        Markup.button.callback('📦 My Orders', 'menu:orders'),
        Markup.button.callback('📊 Pricing & Stock', 'menu:pricing'),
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
    const stock = db.getAvailableStockCount();

    if (!s.store_active) {
      return {
        html:
          `🔧 <b>Store Temporarily Paused</b>\n\n` +
          `Checkout is currently paused for maintenance or restocking. Please check back shortly or contact Support!`,
        keyboard: Markup.inlineKeyboard([
          [getSupportInlineButton(s.support_username, '💬 Contact Support')],
          [Markup.button.callback('🏠 Back to Home', 'menu:home')],
        ]),
      };
    }

    if (stock <= 0) {
      return {
        html:
          `🔴 <b>Currently Out of Stock</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━━━\n` +
          `📦 <b>${escapeHtml(s.product_name)}</b> is temporarily sold out.\n\n` +
          `💬 Contact Customer Support to request an instant restock notification or reserve bulk accounts!`,
        keyboard: Markup.inlineKeyboard([
          [getSupportInlineButton(s.support_username, '💬 Contact Support for Restock')],
          [
            Markup.button.callback('🔄 Refresh Stock', 'menu:buy'),
            Markup.button.callback('🏠 Home', 'menu:home'),
          ],
        ]),
      };
    }

    const p1 = calculateTierPricing(1, s);
    const p2 = calculateTierPricing(Math.min(2, s.max_order_qty), s);
    const p3 = calculateTierPricing(Math.min(3, s.max_order_qty), s);
    const b1Qty = s.bulk_min_qty;
    const b2Qty = Math.min(10, s.max_order_qty);
    const b3Qty = Math.min(15, s.max_order_qty);
    const b4Qty = s.max_order_qty;

    const html =
      `🛒 <b>SELECT QUANTITY</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📦 <b>${escapeHtml(s.product_name)}</b>\n` +
      `🟢 <b>Available Stock:</b> <b>${stock}</b> Account(s)\n\n` +
      `💵 <b>Standard (1–${Math.max(1, s.bulk_min_qty - 1)}):</b> $${escapeHtml(s.single_price_usdt)} USDT / acc\n` +
      `🔥 <b>Bulk Deal (${s.bulk_min_qty}–${s.max_order_qty}):</b> <b>$${escapeHtml(s.bulk_price_usdt)} USDT / acc</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `👇 Tap a quantity below or enter a custom amount:`;

    const rows = [];

    // Standard buttons
    const stdRow = [];
    for (const q of [1, 2, 3]) {
      if (q < s.bulk_min_qty && q <= s.max_order_qty) {
        const tier = q === 1 ? p1 : q === 2 ? p2 : p3;
        stdRow.push(
          Markup.button.callback(
            `${q} Acc${q > 1 ? 's' : ''} • $${tier.totalFormatted}`,
            `buy:preview:${q}`
          )
        );
      }
    }
    if (stdRow.length > 0) rows.push(stdRow);

    // Bulk buttons
    const bulkCandidates = [...new Set([b1Qty, b2Qty, b3Qty, b4Qty])].filter(
      (q) => q >= s.bulk_min_qty && q <= s.max_order_qty
    );

    for (let i = 0; i < bulkCandidates.length; i += 2) {
      const slice = bulkCandidates.slice(i, i + 2);
      rows.push(
        slice.map((q) => {
          const tier = calculateTierPricing(q, s);
          return Markup.button.callback(
            `🔥 ${q} Accs • $${tier.totalFormatted}`,
            `buy:preview:${q}`
          );
        })
      );
    }

    rows.push([
      Markup.button.callback(
        `✏️ Custom Quantity (${s.min_order_qty}–${Math.min(stock, s.max_order_qty)})`,
        'buy:custom'
      ),
    ]);
    rows.push([Markup.button.callback('🏠 Back to Store', 'menu:home')]);

    return {
      html,
      keyboard: Markup.inlineKeyboard(rows),
    };
  }

  function renderOrderPreviewPayload(qty) {
    const s = getStoreViewSettings();
    const stock = db.getAvailableStockCount();
    const pricing = calculateTierPricing(qty, s);

    if (qty > stock) {
      return {
        html:
          `⚠️ <b>Insufficient Stock for ${qty} Accounts</b>\n\n` +
          `Currently <b>${stock}</b> account(s) are available in instant stock.\n` +
          `Please choose up to <b>${stock}</b> account(s) or contact Support for a larger bulk batch.`,
        keyboard: Markup.inlineKeyboard([
          ...(stock >= 1
            ? [[Markup.button.callback(`✅ Select ${stock} Account(s) Instead`, `buy:preview:${stock}`)]]
            : []),
          [getSupportInlineButton(s.support_username, '💬 Contact Support for Bulk')],
          [Markup.button.callback('🔙 Back to Quantity', 'menu:buy')],
        ]),
      };
    }

    const tierTag = pricing.isBulk
      ? `🔥 <b>Bulk Discount Applied! (-$${pricing.savingsFormatted} USDT saved)</b>`
      : `💵 Standard Single Tier`;

    const smartTip =
      pricing.showBulkUpgradeTip && stock >= pricing.bulkMinQty
        ? `\n💡 <b>Smart Bulk Tip:</b> Buying <b>${pricing.bulkMinQty} accounts</b> in bulk costs only <b>$${pricing.bulkMinTotalFormatted} USDT</b> ($${pricing.bulkPriceFormatted}/acc) — less than ${qty} accounts!\n`
        : '';

    const html =
      `🛍️ <b>CONFIRM YOUR ORDER</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📦 <b>Package:</b> ${escapeHtml(s.product_name)}\n` +
      `🔢 <b>Quantity:</b> <b>${pricing.quantity} Account(s)</b>\n` +
      `🏷️ <b>Tier:</b> ${tierTag}\n` +
      `💵 <b>Price per Account:</b> <b>$${pricing.unitPriceFormatted} USDT</b>\n` +
      `💰 <b>Total Payable:</b> <b>$${pricing.totalFormatted} USDT</b>\n` +
      `💳 <b>Payment Method:</b> Binance ID Pay (USDT)\n` +
      `${smartTip}` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `Tap <b>Proceed to Binance Pay</b> to generate your payment invoice:`;

    const rows = [
      [
        Markup.button.callback(
          `💳 Proceed to Binance Pay ($${pricing.totalFormatted} USDT)`,
          `buy:confirm:${pricing.quantity}`
        ),
      ],
    ];

    if (pricing.showBulkUpgradeTip && stock >= pricing.bulkMinQty) {
      rows.push([
        Markup.button.callback(
          `🔥 Upgrade to ${pricing.bulkMinQty} Accounts ($${pricing.bulkMinTotalFormatted} USDT)`,
          `buy:preview:${pricing.bulkMinQty}`
        ),
      ]);
    }

    rows.push([
      Markup.button.callback('🔙 Change Quantity', 'menu:buy'),
      Markup.button.callback('🏠 Home', 'menu:home'),
    ]);

    return {
      html,
      keyboard: Markup.inlineKeyboard(rows),
    };
  }

  function renderInvoicePayload(order) {
    const s = getStoreViewSettings();
    const payIdDisplay = s.binance_pay_id
      ? `<code>${escapeHtml(s.binance_pay_id)}</code>`
      : `<i>(Admin has not set BINANCE_PAY_ID yet)</i>`;

    const tierLabel = order.is_bulk ? '🔥 Bulk Discount Tier' : 'Standard Tier';
    const remaining = formatRemainingTime(order.expires_at_ms);

    const html =
      `🧾 <b>BINANCE PAY INVOICE — #${escapeHtml(order.order_code)}</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📦 <b>Item:</b> ${escapeHtml(order.product_name)}\n` +
      `🔢 <b>Quantity:</b> <b>${order.quantity} Account(s)</b> (${tierLabel})\n` +
      `💵 <b>Unit Price:</b> $${escapeHtml(order.unit_price_usdt)} USDT\n` +
      `💰 <b>EXACT AMOUNT TO SEND:</b> <code>${escapeHtml(order.total_usdt)}</code> <b>USDT</b>\n` +
      `⏳ <b>Time Remaining:</b> ${remaining}\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `🏦 <b>SEND VIA BINANCE PAY ID</b>\n` +
      `• <b>Binance Pay ID (UID):</b> ${payIdDisplay}\n` +
      `• <b>Merchant Name:</b> ${escapeHtml(s.binance_pay_name)}\n` +
      `• <b>Currency:</b> <b>USDT</b> <i>(Strictly USDT only!)</i>\n` +
      `• <b>Note / Memo:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `⚡ <b>INSTANT AUTO-DELIVERY STEPS:</b>\n` +
      `1️⃣ Open <b>Binance App → Pay → Send</b>\n` +
      `2️⃣ Enter Binance ID ${payIdDisplay} & send <code>${escapeHtml(order.total_usdt)}</code> <b>USDT</b>\n` +
      `3️⃣ Copy the <b>Order ID</b> from your Binance payment receipt\n` +
      `4️⃣ <b>Paste your Binance Order ID right here in chat</b> (or tap Verify below)!`;

    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback(
          '✅ Verify Payment (Submit Order ID)',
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

  async function handleVerifySubmission(ctx, orderCode, rawTxInput) {
    const userId = ctx.from.id;
    const username = ctx.from.username || null;
    const s = getStoreViewSettings();

    // 1. Check per-user anti-bruteforce rate limit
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

    if (order.status === 'COMPLETED' || order.status === 'PAID_AWAITING_STOCK') {
      sessions.delete(userId);
      return ctx.reply(
        `✅ Order <code>${escapeHtml(order.order_code)}</code> is already verified! Check <b>📦 My Orders</b> to view your accounts.`,
        { parse_mode: 'HTML' }
      );
    }

    if (order.status === 'CANCELLED') {
      sessions.delete(userId);
      return ctx.reply(
        `❌ Order <code>${escapeHtml(order.order_code)}</code> was cancelled. If you already sent funds, please contact Customer Support with your Order ID.`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[getSupportInlineButton(s.support_username, '💬 Contact Support')]]),
        }
      );
    }

    const checkingMsg = await ctx.reply(
      `🔍 <b>Connecting to Binance Pay & verifying transaction...</b>\n<i>Checking signature, currency, amount & anti-duplicate ledger...</i>`,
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
          ? '⚠️ Automatic Binance verification is currently being configured by the store Admin. Please contact Support with your Order ID for immediate manual verification!'
          : `⚠️ Temporary connection issue while reaching Binance API: <code>${escapeHtml(err.message)}</code>\nPlease try submitting your Order ID again in 10 seconds.`;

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
      // Log failed / flagged verification attempt
      if (verifyResult.code !== 'IN_FLIGHT_LOCK') {
        db.logSecurityEvent({
          telegramId: userId,
          username,
          orderCode: order.order_code,
          eventType: verifyResult.code || 'VERIFY_FAILED',
          submittedInput: rawTxInput,
          details: verifyResult.userMessage.replace(/<[^>]+>/g, ''),
        });
      }

      // Alert Admins immediately on suspicious fraud/replay/currency-spoof attempts
      if (verifyResult.isSecurityFlag) {
        await notifyAllAdmins(
          ctx.telegram,
          config.adminIds,
          `🚨 <b>SECURITY ALERT — FLAGGED PAYMENT ATTEMPT</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `👤 <b>User:</b> ${username ? `@${escapeHtml(username)}` : 'No username'} (<code>${userId}</code>)\n` +
            `🧾 <b>Order:</b> <code>${escapeHtml(order.order_code)}</code> ($${escapeHtml(order.total_usdt)} USDT)\n` +
            `🚩 <b>Flag:</b> <b>${escapeHtml(verifyResult.code)}</b>\n` +
            `🔑 <b>Submitted ID:</b> <code>${escapeHtml(String(rawTxInput).slice(0, 80))}</code>`
        );
      }

      return ctx.reply(
        `${verifyResult.userMessage}\n\n` +
          `👇 Paste the valid <b>Binance Pay Order ID</b> below to try again, or tap Cancel:`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('🧾 Back to Invoice', `order:view:${order.order_code}`)],
            [getSupportInlineButton(s.support_username, '💬 Contact Support')],
          ]),
        }
      );
    }

    // 2. Payment verified with Binance! Settle atomically in SQLite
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
          '🚫 Duplicate Transaction blocked! This Binance payment was already claimed.',
          { parse_mode: 'HTML' }
        );
      }
      throw settleErr;
    }

    sessions.delete(userId);

    // 3. Deliver accounts to buyer
    if (settled.shortfallQty === 0) {
      await sendDeliveredAccountsToChat({
        telegram: ctx.telegram,
        chatId: ctx.chat.id,
        order: settled.order,
        credentials: settled.deliveredCredentials,
        supportUsername: s.support_username,
      });
    } else {
      // Rare race case: simultaneous purchase consumed last stock while buyer was paying
      if (settled.deliveredCredentials.length > 0) {
        await sendDeliveredAccountsToChat({
          telegram: ctx.telegram,
          chatId: ctx.chat.id,
          order: settled.order,
          credentials: settled.deliveredCredentials,
          supportUsername: s.support_username,
        });
      }
      await ctx.reply(
        `✅ <b>Payment Verified (${escapeHtml(verifyResult.proof.amountUsdt)} USDT)!</b>\n\n` +
          `📦 <b>${settled.deliveredCredentials.length}/${order.quantity}</b> account(s) were delivered immediately, and the remaining <b>${settled.shortfallQty}</b> account(s) are queued for priority delivery by Admin right away!`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[getSupportInlineButton(s.support_username, '💬 Priority Support')]]),
        }
      );
    }

    // 4. Notify Admins of verified sale
    const remainingStock = db.getAvailableStockCount();
    const lowStockAlert =
      remainingStock < 5
        ? `\n⚠️ <b>LOW STOCK WARNING:</b> Only <b>${remainingStock}</b> account(s) left!`
        : '';

    const shortfallAdminAlert =
      settled.shortfallQty > 0
        ? `\n🚨 <b>ACTION REQUIRED:</b> Order needs <b>${settled.shortfallQty}</b> more account(s)! Add stock & tap Fulfill below.`
        : '';

    const adminExtra =
      settled.shortfallQty > 0
        ? Markup.inlineKeyboard([
            [
              Markup.button.callback(
                `⚡ Fulfill Remaining (${settled.shortfallQty})`,
                `admin:fulfill:${order.order_code}`
              ),
            ],
          ])
        : {};

    await notifyAllAdmins(
      ctx.telegram,
      config.adminIds,
      `💰 <b>NEW VERIFIED SALE!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `🧾 <b>Order:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
        `👤 <b>Buyer:</b> ${username ? `@${escapeHtml(username)}` : 'User'} (<code>${userId}</code>)\n` +
        `📦 <b>Qty:</b> <b>${order.quantity} Account(s)</b> ${order.is_bulk ? '(🔥 Bulk)' : ''}\n` +
        `💵 <b>Paid:</b> <b>${escapeHtml(verifyResult.proof.amountUsdt)} USDT</b>\n` +
        `🏦 <b>Binance Order ID:</b> <code>${escapeHtml(verifyResult.proof.binanceOrderId)}</code>\n` +
        `📊 <b>Remaining Stock:</b> <b>${remainingStock}</b>${lowStockAlert}${shortfallAdminAlert}`,
      adminExtra
    );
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
    const { html, keyboard } = renderHomePayload();
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.hears('🛒 Buy Gemini Ultra', async (ctx) => {
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderQuantityPickerPayload();
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.hears('📊 Pricing & Stock', async (ctx) => {
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderPricingTablePayload(getStoreViewSettings(), db.getAvailableStockCount());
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
    const { html, keyboard } = renderHomePayload();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('menu:buy', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderQuantityPickerPayload();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('menu:pricing', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderPricingTablePayload(
      getStoreViewSettings(),
      db.getAvailableStockCount()
    );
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
        `Type your question or issue below (include your Order ID if applicable), and we will forward it directly to our Admin team:`,
      Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'menu:home')]])
    );
  });

  bot.action('buy:custom', async (ctx) => {
    await ctx.answerCbQuery();
    const s = getStoreViewSettings();
    const stock = db.getAvailableStockCount();
    const maxAllowed = Math.min(stock, s.max_order_qty);

    if (maxAllowed < 1) {
      const { html, keyboard } = renderQuantityPickerPayload();
      return safeReplyOrEdit(ctx, html, keyboard);
    }

    sessions.set(ctx.from.id, { step: 'USER_AWAITING_CUSTOM_QTY' });
    await safeReplyOrEdit(
      ctx,
      `✏️ <b>Enter Custom Quantity</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `• Standard (1–${Math.max(1, s.bulk_min_qty - 1)}): <b>$${escapeHtml(s.single_price_usdt)} USDT</b> / acc\n` +
        `• 🔥 Bulk (${s.bulk_min_qty}–${s.max_order_qty}): <b>$${escapeHtml(s.bulk_price_usdt)} USDT</b> / acc\n` +
        `• Available in Stock: <b>${stock}</b>\n\n` +
        `👇 Type a number between <b>${s.min_order_qty}</b> and <b>${maxAllowed}</b>:`,
      Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'menu:buy')]])
    );
  });

  bot.action(/^buy:preview:(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const qty = Number(ctx.match[1]);
    try {
      const { html, keyboard } = renderOrderPreviewPayload(qty);
      await safeReplyOrEdit(ctx, html, keyboard);
    } catch (err) {
      await ctx.reply(`❌ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
  });

  bot.action(/^buy:confirm:(\d+)$/, async (ctx) => {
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
        binanceNowMs: binancePay.getBinanceNowMs(),
        expiryMinutes: config.security.orderExpiryMinutes,
        maxPendingPerUser: config.security.maxPendingOrdersPerUser,
      });

      // Automatically listen for TxID on this chat so customer can paste immediately!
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

      await safeReplyOrEdit(ctx, `⚠️ <b>Cannot Create Order</b>\n\n${escapeHtml(err.message)}`, buttons);
    }
  });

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

    const creds = JSON.parse(order.delivered_credentials_json || '[]');
    const s = getStoreViewSettings();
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
                '✅ Already Paid? Verify Binance Order ID',
                `order:verify_prompt:${order.order_code}`
              ),
            ],
          ]
        : [];

    const downloadBtn =
      creds.length > 0
        ? [[Markup.button.callback('📄 Download .txt File', `order:txt:${order.order_code}`)]]
        : [];

    const html =
      `🧾 <b>ORDER DETAILS — #${escapeHtml(order.order_code)}</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📌 <b>Status:</b> <b>${escapeHtml(order.status)}</b>\n` +
      `📦 <b>Package:</b> ${escapeHtml(order.product_name)}\n` +
      `🔢 <b>Quantity:</b> ${order.quantity} Account(s)\n` +
      `💰 <b>Total:</b> $${escapeHtml(order.total_usdt)} USDT\n` +
      `🕒 <b>Created:</b> ${formatTimestampUtc(order.created_at_ms)}\n` +
      `${credSection}`;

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

    if (order.status === 'COMPLETED' || order.status === 'PAID_AWAITING_STOCK') {
      return ctx.reply('✅ This order is already verified and paid!');
    }

    sessions.set(ctx.from.id, {
      step: 'USER_AWAITING_TX_ID',
      orderCode: order.order_code,
    });

    await ctx.reply(
      `🔐 <b>AUTO-VERIFY BINANCE PAYMENT</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `🧾 <b>Order:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
        `💰 <b>Expected Amount:</b> <b>${escapeHtml(order.total_usdt)} USDT</b>\n\n` +
        `👇 <b>Please paste your Binance Pay Order ID</b> (the 18–19 digit Order ID from your Binance payment receipt) below:`,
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
  // RENDER HELPERS
  // ==========================================
  function renderPricingTablePayload(s, stock) {
    const singleMax = Math.max(1, s.bulk_min_qty - 1);
    const sampleQtys = [1, 2, 3, s.bulk_min_qty, 10, 15, s.max_order_qty].filter(
      (v, idx, arr) => v >= 1 && v <= s.max_order_qty && arr.indexOf(v) === idx
    );

    const breakdownLines = sampleQtys
      .map((q) => {
        const p = calculateTierPricing(q, s);
        const badge = p.isBulk ? '🔥' : '•';
        return `${badge} <b>${q} Acc${q > 1 ? 's' : ''}:</b> $${p.totalFormatted} USDT <i>($${p.unitPriceFormatted}/acc)</i>`;
      })
      .join('\n');

    const html =
      `📊 <b>PRICING & LIVE STOCK</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📦 <b>${escapeHtml(s.product_name)}</b>\n` +
      `🟢 <b>Available Stock:</b> <b>${stock} Account(s)</b>\n\n` +
      `🏷️ <b>Tier Breakdown:</b>\n` +
      `• <b>1 – ${singleMax} Accounts:</b> <b>$${escapeHtml(s.single_price_usdt)} USDT</b> each\n` +
      `• 🔥 <b>${s.bulk_min_qty} – ${s.max_order_qty} Accounts (Bulk):</b> <b>$${escapeHtml(s.bulk_price_usdt)} USDT</b> each\n\n` +
      `🧮 <b>Quick Price Examples:</b>\n${breakdownLines}\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `⚡ Instant auto-delivery upon Binance Pay USDT verification!`;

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
      PAID_AWAITING_STOCK: '⏳',
      PENDING: '🟡',
      EXPIRED: '⌛',
      CANCELLED: '❌',
    };

    const buttons = orders.map((o) => {
      const icon = statusIcon[o.status] || '•';
      return [
        Markup.button.callback(
          `${icon} #${o.order_code} • ${o.quantity} Acc(s) • $${o.total_usdt} (${o.status})`,
          `order:view:${o.order_code}`
        ),
      ];
    });

    buttons.push([Markup.button.callback('🏠 Back to Home', 'menu:home')]);

    const html =
      `📦 <b>MY RECENT ORDERS</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `Tap any order below to view credentials, download <code>.txt</code>, or complete payment:`;

    return {
      html,
      keyboard: Markup.inlineKeyboard(buttons),
    };
  }

  function renderSupportPayload(s, userId) {
    const clean = cleanSupportUsername(s.support_username);
    const contactLine = clean
      ? `👨‍💻 <b>Direct Telegram Support:</b> @${escapeHtml(clean)}`
      : `👨‍💻 <b>In-Bot Support Ticket:</b> Tap <i>Send Message to Support</i> below`;

    const html =
      `💬 <b>CUSTOMER SUPPORT CENTER</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `${contactLine}\n` +
      `🆔 <b>Your Telegram ID:</b> <code>${userId}</code>\n\n` +
      `Need help with a bulk order (20+ accounts), payment verification, or account warranty? Reach out directly below!`;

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

  // Expose interactive session text processor for user flows
  return {
    async handleUserSessionText(ctx, session) {
      const text = (ctx.message.text || '').trim();

      if (session.step === 'USER_AWAITING_CUSTOM_QTY') {
        const s = getStoreViewSettings();
        const qty = Number(text);
        if (!Number.isInteger(qty) || qty < s.min_order_qty || qty > s.max_order_qty) {
          return ctx.reply(
            `❌ Please enter a whole number between <b>${s.min_order_qty}</b> and <b>${s.max_order_qty}</b>.`,
            { parse_mode: 'HTML' }
          );
        }
        sessions.delete(ctx.from.id);
        const { html, keyboard } = renderOrderPreviewPayload(qty);
        return ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
      }

      if (session.step === 'USER_AWAITING_TX_ID') {
        return handleVerifySubmission(ctx, session.orderCode, text);
      }

      if (session.step === 'USER_WRITING_SUPPORT') {
        sessions.delete(ctx.from.id);
        const username = ctx.from.username ? `@${escapeHtml(ctx.from.username)}` : 'No username';
        await notifyAllAdmins(
          ctx.telegram,
          config.adminIds,
          `📩 <b>NEW CUSTOMER SUPPORT MESSAGE</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `👤 <b>From:</b> ${escapeHtml(ctx.from.first_name || 'User')} (${username})\n` +
            `🆔 <b>User ID:</b> <code>${ctx.from.id}</code>\n` +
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
