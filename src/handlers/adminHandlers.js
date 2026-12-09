const { Markup } = require('telegraf');
const crypto = require('node:crypto');
const {
  escapeHtml,
  parseUsdtToE8,
  formatE8ToUsdt,
  formatTimestampUtc,
  formatQtyUpper,
  UNLIMITED_QTY,
} = require('../utils/formatters');
const { sendDeliveredAccountsToChat, buildMainReplyKeyboard } = require('../utils/deliveryHelper');
const { executeBroadcast } = require('../services/broadcastService');
const { safeReplyOrEdit } = require('./userHandlers');

function registerAdminHandlers({ bot, db, binancePay, config, sessions }) {
  function ensureAdmin(ctx) {
    if (!ctx.from || !config.isAdmin(ctx.from.id)) {
      if (ctx.callbackQuery) {
        ctx.answerCbQuery('⛔ Admin access required.', { show_alert: true }).catch(() => {});
      }
      return false;
    }
    return true;
  }

  function hasBinanceApiConfigured(s) {
    const k = config.binance.apiKey || s.binance_api_key;
    const sec = config.binance.apiSecret || s.binance_api_secret;
    return Boolean(k && sec);
  }

  function renderAdminDashboardPayload() {
    const stats = db.getDashboardStats();
    const s = db.getAllSettings();
    const storeStatus = s.store_active !== 'false' ? '🟢 Active' : '🔴 Paused';
    const strictNote = s.strict_note_match === 'true' ? 'ON' : 'OFF';
    const payId = s.binance_pay_id || config.binance.payId || 'Not Set';
    const support = s.support_username || config.supportUsername || 'Not Set';
    const apiReady = hasBinanceApiConfigured(s) ? '🟢 Configured' : '🔴 Not Set';

    const awaitingWarn =
      stats.awaitingStockOrders > 0
        ? `\n🚨 <b>Awaiting Stock Fulfillment:</b> <b>${stats.awaitingStockOrders} Order(s)</b>`
        : '';

    const html =
      `🛡️ <b>ADMIN CONTROL PANEL</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `💰 <b>Verified Revenue:</b> <b>$${escapeHtml(stats.totalRevenueUsdt)} USDT</b>\n` +
      `👛 <b>Total User Balances:</b> <b>$${escapeHtml(stats.totalUserBalancesUsdt)} USDT</b>\n` +
      `✅ <b>Delivered Sales:</b> <b>${stats.completedOrders}</b> (${stats.unitsSold} Accs sold)\n` +
      `📦 <b>Internal Stock:</b> <b>${stats.availableStock} Account(s)</b>\n` +
      `🟡 <b>Pending Invoices:</b> ${stats.pendingOrders}${awaitingWarn}\n` +
      `👥 <b>Total Users:</b> ${stats.totalUsers}\n` +
      `🚩 <b>Security Flags Logged:</b> ${stats.securityFlags}\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `⚙️ <b>Current Store Config:</b>\n` +
      `• <b>Status:</b> ${storeStatus} (Min Qty: ${escapeHtml(s.min_order_qty || '2')})\n` +
      `• <b>Standard Price:</b> $${escapeHtml(s.single_price_usdt)} USDT\n` +
      `• <b>Bulk (${escapeHtml(s.bulk_min_qty)}–${formatQtyUpper(s.max_order_qty)}):</b> $${escapeHtml(s.bulk_price_usdt)} USDT\n` +
      `• <b>Binance Pay ID:</b> <code>${escapeHtml(payId)}</code>\n` +
      `• <b>Binance API + All USDT Nets:</b> ${apiReady} (Strict Note: ${strictNote})\n` +
      `• <b>Support:</b> @${escapeHtml(support.replace(/^@+/, ''))}`;

    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('📥 Add Stock (Bulk)', 'admin:stock_add'),
        Markup.button.callback('📋 Manage Stock', 'admin:stock_list'),
      ],
      [
        Markup.button.callback('📢 Broadcast Message', 'admin:broadcast'),
        Markup.button.callback('🧾 Recent Orders', 'admin:orders'),
      ],
      [
        Markup.button.callback('💲 Prices & Store Info', 'admin:pricing_menu'),
        Markup.button.callback('🏦 Binance & Security', 'admin:security_menu'),
      ],
      [
        Markup.button.callback('🔍 Lookup Order / TxID', 'admin:lookup'),
        Markup.button.callback('🔌 Test Binance API', 'admin:test_binance'),
      ],
      [Markup.button.callback('🔄 Refresh Dashboard', 'admin:home')],
    ]);

    return { html, keyboard };
  }

  // ==========================================
  // ADMIN & OWNER CLAIM COMMANDS
  // ==========================================
  bot.command('myid', async (ctx) => {
    const isAdm = config.isAdmin(ctx.from.id);
    await ctx.reply(
      `🆔 <b>Your Telegram ID:</b> <code>${ctx.from.id}</code>\n` +
        `👮 <b>Role:</b> ${isAdm ? '<b>Admin</b>' : 'Customer'}`,
      { parse_mode: 'HTML' }
    );
  });

  bot.command('claimadmin', async (ctx) => {
    // Auto-delete secret command from chat history immediately
    try {
      await ctx.deleteMessage();
    } catch (_) {}

    const expectedSecret = (config.adminClaimSecret || '').trim();
    if (!expectedSecret) {
      return ctx.reply('⚠️ Admin claim secret is not enabled on this server.');
    }

    const parts = (ctx.message.text || '').trim().split(/\s+/);
    const provided = (parts[1] || '').trim();

    const bufA = Buffer.from(provided);
    const bufB = Buffer.from(expectedSecret);
    const matches =
      bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);

    if (!matches) {
      return ctx.reply('🚫 Invalid admin claim code.');
    }

    db.addDynamicAdmin(ctx.from.id);
    config.adminIds.add(Number(ctx.from.id));
    sessions.delete(ctx.from.id);

    await ctx.reply(
      `✅ <b>Admin Access Granted!</b>\nYour Telegram ID (<code>${ctx.from.id}</code>) is now registered as Store Admin.`,
      {
        parse_mode: 'HTML',
        ...buildMainReplyKeyboard(true),
      }
    );

    const { html, keyboard } = renderAdminDashboardPayload();
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.command('balance', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const parts = (ctx.message.text || '').trim().split(/\s+/);
    const targetId = Number(parts[1]);
    if (!Number.isInteger(targetId)) {
      return ctx.reply(
        'Usage:\n' +
          '• Check balance: <code>/balance &lt;user_id&gt;</code>\n' +
          '• Adjust balance: <code>/balance &lt;user_id&gt; +35</code> or <code>/balance &lt;user_id&gt; -70</code>',
        { parse_mode: 'HTML' }
      );
    }

    if (!parts[2]) {
      const bal = db.getUserWalletBalance(targetId);
      return ctx.reply(
        `👛 User <code>${targetId}</code> Balance: <b>$${escapeHtml(bal.balanceUsdt)} USDT</b>`,
        { parse_mode: 'HTML' }
      );
    }

    try {
      const updated = db.adjustUserWalletBalance({
        telegramId: targetId,
        deltaUsdt: parts[2],
        note: `Admin manual adjustment (${parts[2]} USDT)`,
      });
      return ctx.reply(
        `✅ Updated User <code>${targetId}</code> Balance: <b>$${escapeHtml(updated.balanceUsdt)} USDT</b>`,
        { parse_mode: 'HTML' }
      );
    } catch (err) {
      return ctx.reply(`❌ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
  });

  bot.command('admin', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderAdminDashboardPayload();
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.hears('🛡️ Admin Panel', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderAdminDashboardPayload();
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.command('reply', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const parts = (ctx.message.text || '').trim().split(/\s+/);
    if (parts.length < 3) {
      return ctx.reply('Usage: <code>/reply &lt;user_id&gt; &lt;your message&gt;</code>', {
        parse_mode: 'HTML',
      });
    }
    const targetId = Number(parts[1]);
    const replyBody = ctx.message.text.replace(/^\/reply\s+\S+\s+/i, '').trim();
    if (!Number.isInteger(targetId) || !replyBody) {
      return ctx.reply('❌ Invalid user ID or empty message.');
    }

    try {
      await ctx.telegram.sendMessage(
        targetId,
        `👨‍💻 <b>Support Team Reply</b>\n━━━━━━━━━━━━━━━━━━━━━━\n${escapeHtml(replyBody)}`,
        { parse_mode: 'HTML' }
      );
      await ctx.reply(`✅ Reply delivered to user <code>${targetId}</code>.`, {
        parse_mode: 'HTML',
      });
    } catch (err) {
      await ctx.reply(`❌ Could not deliver message: ${escapeHtml(err.message)}`, {
        parse_mode: 'HTML',
      });
    }
  });

  bot.command('ban', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const id = Number((ctx.message.text || '').split(/\s+/)[1]);
    if (!Number.isInteger(id)) {
      return ctx.reply('Usage: <code>/ban &lt;telegram_id&gt;</code>', { parse_mode: 'HTML' });
    }
    if (config.isAdmin(id)) {
      return ctx.reply('❌ Cannot ban an Admin ID.');
    }
    const ok = db.setUserBan(id, true);
    await ctx.reply(
      ok ? `🚫 User <code>${id}</code> has been banned.` : `⚠️ User <code>${id}</code> not found in DB.`,
      { parse_mode: 'HTML' }
    );
  });

  bot.command('unban', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const id = Number((ctx.message.text || '').split(/\s+/)[1]);
    if (!Number.isInteger(id)) {
      return ctx.reply('Usage: <code>/unban &lt;telegram_id&gt;</code>', { parse_mode: 'HTML' });
    }
    const ok = db.setUserBan(id, false);
    await ctx.reply(
      ok ? `✅ User <code>${id}</code> has been unbanned.` : `⚠️ User <code>${id}</code> not found in DB.`,
      { parse_mode: 'HTML' }
    );
  });

  bot.command('delstock', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const stockId = Number((ctx.message.text || '').split(/\s+/)[1]);
    if (!Number.isInteger(stockId)) {
      return ctx.reply('Usage: <code>/delstock &lt;stock_id&gt;</code>', { parse_mode: 'HTML' });
    }
    const deleted = db.deleteAvailableStockById(stockId);
    await ctx.reply(
      deleted
        ? `🗑️ Stock item #${stockId} deleted. Remaining stock: <b>${db.getAvailableStockCount()}</b>`
        : `⚠️ Stock item #${stockId} not found or already sold.`,
      { parse_mode: 'HTML' }
    );
  });

  // ==========================================
  // ADMIN CALLBACK ROUTES
  // ==========================================
  bot.action('admin:home', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderAdminDashboardPayload();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  // ---- STOCK MANAGEMENT ----
  bot.action('admin:stock_add', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    sessions.set(ctx.from.id, { step: 'ADMIN_ADDING_STOCK' });

    await safeReplyOrEdit(
      ctx,
      `📥 <b>ADD GEMINI ULTRA STOCK (BULK / SINGLE)</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Send account credentials with <b>one account per line</b>, OR upload a <code>.txt</code> file!\n\n` +
        `<b>Example format:</b>\n` +
        `<code>account1@gmail.com:Pass123! | Recovery: rec1@mail.com</code>\n` +
        `<code>account2@gmail.com:Pass456! | Recovery: rec2@mail.com</code>\n\n` +
        `<i>• Duplicate accounts are automatically detected and skipped.</i>`,
      Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'admin:home')]])
    );
  });

  bot.action('admin:stock_list', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    const stats = db.getStockStats();
    const items = db.listAvailableStock(20);

    const listText =
      items.length === 0
        ? `<i>No unsold accounts currently in stock.</i>`
        : items
            .map(
              (item) =>
                `<b>#${item.id}</b> — <code>${escapeHtml(item.credentials.slice(0, 65))}</code>`
            )
            .join('\n');

    const moreLine =
      stats.available > 20 ? `\n<i>...and ${stats.available - 20} more available item(s).</i>` : '';

    const html =
      `📋 <b>STOCK INVENTORY</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `🟢 <b>Available:</b> <b>${stats.available}</b>   |   ✅ <b>Sold:</b> <b>${stats.sold}</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `${listText}${moreLine}\n\n` +
      `<i>Tip: Delete a single item anytime with</i> <code>/delstock &lt;id&gt;</code>`;

    const rows = [[Markup.button.callback('📥 Add More Stock', 'admin:stock_add')]];
    if (stats.available > 0) {
      rows.push([
        Markup.button.callback('🗑️ Clear All Unsold Stock', 'admin:stock_clear_confirm'),
      ]);
    }
    rows.push([Markup.button.callback('🔙 Admin Dashboard', 'admin:home')]);

    await safeReplyOrEdit(ctx, html, Markup.inlineKeyboard(rows));
  });

  bot.action('admin:stock_clear_confirm', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    const count = db.getAvailableStockCount();
    await safeReplyOrEdit(
      ctx,
      `⚠️ <b>CONFIRM CLEAR STOCK</b>\n\nAre you sure you want to permanently delete all <b>${count}</b> unsold stock account(s)? (Sold history is preserved.)`,
      Markup.inlineKeyboard([
        [Markup.button.callback('🗑️ Yes, Clear Unsold Stock', 'admin:stock_clear_do')],
        [Markup.button.callback('❌ Cancel', 'admin:stock_list')],
      ])
    );
  });

  bot.action('admin:stock_clear_do', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery('Stock cleared');
    const removed = db.clearAllAvailableStock();
    await safeReplyOrEdit(
      ctx,
      `✅ Cleared <b>${removed}</b> unsold stock item(s).`,
      Markup.inlineKeyboard([[Markup.button.callback('🔙 Admin Dashboard', 'admin:home')]])
    );
  });

  // ---- BROADCAST ----
  bot.action('admin:broadcast', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    const activeUsers = db.getAllActiveUserIds();
    sessions.set(ctx.from.id, { step: 'ADMIN_BROADCAST_COMPOSE' });

    await safeReplyOrEdit(
      ctx,
      `📢 <b>BROADCAST MESSAGE TO ALL USERS</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `👥 <b>Active Recipients:</b> <b>${activeUsers.length} User(s)</b>\n\n` +
        `Send the message you want to broadcast now.\n` +
        `✅ Supports: <b>Text, Emojis, Bold/Links, Photos, Videos, or Files with Captions!</b>\n\n` +
        `<i>You will see a confirmation preview before anything is sent.</i>`,
      Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'admin:home')]])
    );
  });

  bot.action('admin:broadcast_send', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const session = sessions.get(ctx.from.id);
    if (!session || session.step !== 'ADMIN_BROADCAST_CONFIRM') {
      await ctx.answerCbQuery('Broadcast session expired.', { show_alert: true });
      return;
    }

    await ctx.answerCbQuery('Starting broadcast...');
    sessions.delete(ctx.from.id);

    const userIds = db.getAllActiveUserIds();
    if (userIds.length === 0) {
      return safeReplyOrEdit(
        ctx,
        '⚠️ No active users in database to broadcast to.',
        Markup.inlineKeyboard([[Markup.button.callback('🔙 Admin Dashboard', 'admin:home')]])
      );
    }

    const statusMsg = await ctx.reply(
      `🚀 <b>Broadcasting to ${userIds.length} user(s)...</b>\n⏳ Progress: 0 / ${userIds.length}`,
      { parse_mode: 'HTML' }
    );

    const result = await executeBroadcast({
      telegram: ctx.telegram,
      sourceChatId: session.sourceChatId,
      sourceMessageId: session.sourceMessageId,
      userIds,
      onProgress: async (p) => {
        await ctx.telegram.editMessageText(
          ctx.chat.id,
          statusMsg.message_id,
          undefined,
          `🚀 <b>Broadcasting in progress...</b>\n` +
            `⏳ Processed: <b>${p.processed} / ${p.total}</b>\n` +
            `✅ Delivered: ${p.sent} | 🚫 Blocked: ${p.blocked} | ⚠️ Failed: ${p.failed}`,
          { parse_mode: 'HTML' }
        );
      },
    });

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
      `✅ <b>BROADCAST COMPLETED!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `👥 <b>Total Targeted:</b> ${result.total}\n` +
        `✅ <b>Successfully Delivered:</b> <b>${result.sent}</b>\n` +
        `🚫 <b>Blocked / Inactive:</b> ${result.blocked}\n` +
        `⚠️ <b>Errors:</b> ${result.failed}`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Admin Dashboard', 'admin:home')]]),
      }
    );
  });

  // ---- PRICING & STORE INFO MENU ----
  function renderPricingAdminMenu() {
    const s = db.getAllSettings();
    const active = s.store_active !== 'false';
    const html =
      `💲 <b>PRICES & STORE CONFIGURATION</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📦 <b>Title:</b> ${escapeHtml(s.product_name)}\n` +
      `📝 <b>Description:</b>\n${escapeHtml(s.product_description)}\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `💵 <b>Standard Price (${escapeHtml(s.min_order_qty || '2')}–${Math.max(2, Number(s.bulk_min_qty) - 1)}):</b> <b>$${escapeHtml(s.single_price_usdt)} USDT</b>\n` +
      `🔥 <b>Bulk Price (${escapeHtml(s.bulk_min_qty)}–${formatQtyUpper(s.max_order_qty)}):</b> <b>$${escapeHtml(s.bulk_price_usdt)} USDT</b>\n` +
      `💬 <b>Support Username:</b> @${escapeHtml((s.support_username || '').replace(/^@+/, ''))}\n` +
      `🏪 <b>Store Checkout:</b> ${active ? '🟢 Active' : '🔴 Paused'}`;

    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('💵 Edit Standard Price', 'admin:set:single_price'),
        Markup.button.callback('🔥 Edit Bulk Price', 'admin:set:bulk_price'),
      ],
      [
        Markup.button.callback('🔢 Edit Bulk Range (5+)', 'admin:set:bulk_range'),
        Markup.button.callback('💬 Edit Support @User', 'admin:set:support'),
      ],
      [
        Markup.button.callback('📦 Edit Product Title', 'admin:set:title'),
        Markup.button.callback('📝 Edit Description', 'admin:set:desc'),
      ],
      [
        Markup.button.callback(
          active ? '⏸️ Pause Store Checkout' : '▶️ Resume Store Checkout',
          'admin:toggle_store'
        ),
      ],
      [Markup.button.callback('🔙 Admin Dashboard', 'admin:home')],
    ]);

    return { html, keyboard };
  }

  bot.action('admin:pricing_menu', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderPricingAdminMenu();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('admin:toggle_store', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const curr = db.getSetting('store_active', 'true') !== 'false';
    db.setSetting('store_active', curr ? 'false' : 'true');
    await ctx.answerCbQuery(curr ? 'Store Paused' : 'Store Activated');
    const { html, keyboard } = renderPricingAdminMenu();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action(/^admin:set:([a-z_]+)$/, async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    const field = ctx.match[1];

    const prompts = {
      single_price: '💵 Enter new <b>Single Account Price in USDT</b> (e.g. <code>35</code> or <code>35.00</code>):',
      bulk_price: '🔥 Enter new <b>Bulk Account Price in USDT</b> (e.g. <code>22</code> or <code>22.00</code>):',
      bulk_range:
        '🔢 Enter <b>Bulk Minimum Qty</b> and <b>Max Order Qty</b> separated by a space (e.g. <code>5 20</code>):',
      support:
        '💬 Enter your <b>Support Telegram Username</b> without @ (e.g. <code>GeminiSupport</code>):',
      title: '📦 Enter new <b>Product Package Title</b>:',
      desc: '📝 Enter new <b>Product Description</b> (multi-line supported):',
      pay_id: '🏦 Enter your <b>Binance Pay ID / Binance UID</b> (numbers only, e.g. <code>123456789</code>):',
      pay_name: '🏷️ Enter your <b>Binance Merchant Display Name</b>:',
      binance_keys:
        '🔑 <b>Set Read-Only Binance API Key & Secret</b>\n\n' +
        'Send your <b>API Key</b> and <b>API Secret</b> separated by a space or newline:\n' +
        '<code>YOUR_API_KEY YOUR_API_SECRET</code>\n\n' +
        '🔒 <i>For security, your message will be automatically deleted from chat immediately after saving, and use ONLY a Read-Only ("Enable Reading") Binance key!</i>',
    };

    if (!prompts[field]) return;

    sessions.set(ctx.from.id, { step: 'ADMIN_EDIT_SETTING', field });
    const backTarget = ['pay_id', 'pay_name', 'binance_keys'].includes(field)
      ? 'admin:security_menu'
      : 'admin:pricing_menu';

    await safeReplyOrEdit(
      ctx,
      prompts[field],
      Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', backTarget)]])
    );
  });

  // ---- BINANCE & SECURITY MENU ----
  function renderSecurityMenu() {
    const s = db.getAllSettings();
    const strictNote = s.strict_note_match === 'true';
    const onchain = s.enable_onchain_deposit === 'true';
    const payId = s.binance_pay_id || config.binance.payId || 'Not Set';
    const payName = s.binance_pay_name || config.binance.payName || 'Gemini Ultra Store';
    const hasApi = hasBinanceApiConfigured(s);

    const html =
      `🏦 <b>BINANCE PAY & HIGH-SECURITY SETTINGS</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `• <b>Binance Pay ID (UID):</b> <code>${escapeHtml(payId)}</code>\n` +
      `• <b>Merchant Name:</b> ${escapeHtml(payName)}\n` +
      `• <b>Read-Only API Key:</b> ${hasApi ? '🟢 Configured & Ready' : '🔴 Not set yet'}\n` +
      `• <b>Strict Order Note Check:</b> <b>${strictNote ? '🟢 ON (Memo Required)' : '⚪ OFF (Cross-Order Protected)'}</b>\n` +
      `• <b>On-Chain USDT Deposit Fallback:</b> <b>${onchain ? '🟢 ON' : '⚪ OFF (Binance Pay ID Only)'}</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `🛡️ <b>Active Anti-Fraud Protections:</b>\n` +
      `✓ HMAC-SHA256 Signed Binance API Verification\n` +
      `✓ Dual-Key Anti-Duplicate Lock (OrderID + TransactionID)\n` +
      `✓ Strict Currency === USDT & Incoming Direction Check\n` +
      `✓ Timestamp Freshness (Blocks Old Payment Replays)\n` +
      `✓ Per-User Brute-Force Cooldown & Admin Alerts`;

    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('🏦 Set Binance Pay ID', 'admin:set:pay_id'),
        Markup.button.callback('🏷️ Set Merchant Name', 'admin:set:pay_name'),
      ],
      [
        Markup.button.callback('🔑 Set Binance API Key & Secret', 'admin:set:binance_keys'),
      ],
      [
        Markup.button.callback(
          `📝 Strict Note: ${strictNote ? 'ON' : 'OFF'}`,
          'admin:toggle_strict_note'
        ),
        Markup.button.callback(
          `⛓️ On-Chain Fallback: ${onchain ? 'ON' : 'OFF'}`,
          'admin:toggle_onchain'
        ),
      ],
      [
        Markup.button.callback('🔌 Test Binance API', 'admin:test_binance'),
        Markup.button.callback('🚩 Security Audit Logs', 'admin:sec_logs'),
      ],
      [Markup.button.callback('🔙 Admin Dashboard', 'admin:home')],
    ]);

    return { html, keyboard };
  }

  bot.action('admin:security_menu', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderSecurityMenu();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('admin:toggle_strict_note', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const curr = db.getSetting('strict_note_match', 'false') === 'true';
    db.setSetting('strict_note_match', curr ? 'false' : 'true');
    await ctx.answerCbQuery(`Strict Note: ${!curr ? 'ON' : 'OFF'}`);
    const { html, keyboard } = renderSecurityMenu();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('admin:toggle_onchain', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const curr = db.getSetting('enable_onchain_deposit', 'false') === 'true';
    db.setSetting('enable_onchain_deposit', curr ? 'false' : 'true');
    await ctx.answerCbQuery(`On-Chain Fallback: ${!curr ? 'ON' : 'OFF'}`);
    const { html, keyboard } = renderSecurityMenu();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('admin:test_binance', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery('Testing Binance API...');

    try {
      const diag = await binancePay.testConnection();
      await safeReplyOrEdit(
        ctx,
        `✅ <b>BINANCE API CONNECTION SUCCESSFUL!</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━━━\n` +
          `🟢 <b>Binance Pay Endpoint:</b> <code>GET /sapi/v1/pay/transactions</code>\n` +
          `🌐 <b>Active USDT Networks:</b> <b>${diag.usdtNetworkCount || 0} Networks Live</b>\n` +
          `⚡ <b>Response Latency:</b> ${diag.latencyMs} ms\n` +
          `🕒 <b>Server Clock Drift Offset:</b> ${diag.clockOffsetMs} ms (Auto-Synced)\n` +
          `📊 <b>Recent Pay Records Visible:</b> ${diag.recentTxCount}\n\n` +
          `<i>Both Binance ID Pay &amp; All-Network USDT Auto-Verification are live!</i>`,
        Markup.inlineKeyboard([
          [Markup.button.callback('🏦 Security Menu', 'admin:security_menu')],
          [Markup.button.callback('🔙 Admin Dashboard', 'admin:home')],
        ])
      );
    } catch (err) {
      await safeReplyOrEdit(
        ctx,
        `❌ <b>BINANCE API TEST FAILED</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━━━\n` +
          `<b>Error:</b> <code>${escapeHtml(err.message)}</code>\n\n` +
          `<b>Checklist:</b>\n` +
          `1. Set <code>BINANCE_API_KEY</code> and <code>BINANCE_API_SECRET</code> in your <code>.env</code> file.\n` +
          `2. Ensure <b>"Enable Reading"</b> is checked on your Binance API Key.\n` +
          `3. If IP restriction is enabled on Binance, whitelist your server IP.`,
        Markup.inlineKeyboard([
          [Markup.button.callback('🔁 Retry Test', 'admin:test_binance')],
          [Markup.button.callback('🔙 Admin Dashboard', 'admin:home')],
        ])
      );
    }
  });

  bot.action('admin:sec_logs', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    const logs = db.getRecentSecurityLogs(12);

    const body =
      logs.length === 0
        ? `<i>No suspicious or failed verification attempts logged yet.</i>`
        : logs
            .map(
              (l) =>
                `• <b>[${escapeHtml(l.event_type)}]</b> User <code>${l.telegram_id}</code>` +
                (l.order_code ? ` (${escapeHtml(l.order_code)})` : '') +
                `\n  Input: <code>${escapeHtml(l.submitted_input || 'N/A')}</code>`
            )
            .join('\n');

    await safeReplyOrEdit(
      ctx,
      `🚩 <b>RECENT SECURITY & AUDIT LOGS</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `${body}\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `<i>Tip: Ban abusive users anytime with</i> <code>/ban &lt;user_id&gt;</code>`,
      Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Refresh Logs', 'admin:sec_logs')],
        [Markup.button.callback('🔙 Security Menu', 'admin:security_menu')],
      ])
    );
  });

  // ---- RECENT ORDERS & FULFILLMENT ----
  bot.action('admin:orders', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    const orders = db.getRecentOrders(12);

    const lines =
      orders.length === 0
        ? '<i>No orders created yet.</i>'
        : orders
            .map(
              (o) =>
                `• <code>${escapeHtml(o.order_code)}</code> | <b>${escapeHtml(o.status)}</b> | ${o.quantity}x ($${escapeHtml(o.total_usdt)}) | User <code>${o.telegram_id}</code>`
            )
            .join('\n');

    const awaitingButtons = orders
      .filter((o) => ['CREDITED_TO_BALANCE', 'PAID_AWAITING_STOCK'].includes(o.status))
      .map((o) => [
        Markup.button.callback(
          `⚡ Deliver ${o.order_code} (${o.shortfall_qty || o.quantity} Accs) & Deduct Bal`,
          `admin:fulfill:${o.order_code}`
        ),
      ]);

    await safeReplyOrEdit(
      ctx,
      `🧾 <b>RECENT STORE ORDERS</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `${lines}`,
      Markup.inlineKeyboard([
        ...awaitingButtons,
        [Markup.button.callback('🔍 Lookup Specific Order / TxID', 'admin:lookup')],
        [Markup.button.callback('🔙 Admin Dashboard', 'admin:home')],
      ])
    );
  });

  bot.action(/^admin:fulfill:(GS-[A-Z0-9]+)$/, async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const orderCode = ctx.match[1];
    try {
      const res = db.fulfillAwaitingOrderFromStock(orderCode);
      const supportUser = db.getSetting('support_username', config.supportUsername);

      await sendDeliveredAccountsToChat({
        telegram: ctx.telegram,
        chatId: res.order.telegram_id,
        order: res.order,
        credentials: res.allCredentials,
        supportUsername: supportUser,
        sendTxtDocument: res.allCredentials.length >= 3,
      });

      await ctx.answerCbQuery('Order fulfilled & delivered!');
      await ctx.reply(
        `✅ Order <code>${escapeHtml(orderCode)}</code> fulfilled and delivered to buyer <code>${res.order.telegram_id}</code>!`,
        { parse_mode: 'HTML' }
      );
    } catch (err) {
      await ctx.answerCbQuery('Cannot fulfill yet', { show_alert: true });
      await ctx.reply(`⚠️ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
  });

  bot.action('admin:lookup', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    sessions.set(ctx.from.id, { step: 'ADMIN_LOOKUP_QUERY' });

    await safeReplyOrEdit(
      ctx,
      `🔍 <b>FORENSIC ORDER / PAYMENT LOOKUP</b>\n\n` +
        `Paste an <b>Order Code</b> (e.g. <code>GS-8K4M2P</code>) OR a <b>Binance Pay Order ID / Transaction ID</b> to inspect full details:`,
      Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'admin:home')]])
    );
  });

  // ==========================================
  // ADMIN INTERACTIVE SESSION HANDLERS
  // ==========================================
  return {
    async handleAdminSessionMessage(ctx, session) {
      if (!ensureAdmin(ctx)) return false;

      // 1. Broadcast message capture (supports ANY message type: text, photo, video, document!)
      if (session.step === 'ADMIN_BROADCAST_COMPOSE') {
        const activeCount = db.getAllActiveUserIds().length;
        sessions.set(ctx.from.id, {
          step: 'ADMIN_BROADCAST_CONFIRM',
          sourceChatId: ctx.chat.id,
          sourceMessageId: ctx.message.message_id,
        });

        await ctx.reply('👁️ <b>BROADCAST PREVIEW:</b>', { parse_mode: 'HTML' });
        await ctx.telegram.copyMessage(ctx.chat.id, ctx.chat.id, ctx.message.message_id);

        await ctx.reply(
          `📢 Ready to send the message above to <b>${activeCount}</b> active user(s)?`,
          {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
              [Markup.button.callback(`🚀 Confirm & Send (${activeCount} Users)`, 'admin:broadcast_send')],
              [Markup.button.callback('❌ Cancel Broadcast', 'admin:home')],
            ]),
          }
        );
        return true;
      }

      // 2. Bulk Stock upload via .txt document OR text lines
      if (session.step === 'ADMIN_ADDING_STOCK') {
        let rawContent = '';

        if (ctx.message.document) {
          const doc = ctx.message.document;
          if (doc.file_size > 2 * 1024 * 1024) {
            await ctx.reply('❌ File too large (max 2MB).');
            return true;
          }
          const fileLink = await ctx.telegram.getFileLink(doc.file_id);
          const resp = await fetch(fileLink.href, { signal: AbortSignal.timeout(15000) });
          rawContent = await resp.text();
        } else if (ctx.message.text) {
          rawContent = ctx.message.text;
        } else {
          await ctx.reply('❌ Please paste text lines or upload a .txt file.');
          return true;
        }

        const lines = rawContent.split(/\r?\n/);
        const result = db.addStockBulk(lines, ctx.from.id);
        const totalAvailable = db.getAvailableStockCount();
        sessions.delete(ctx.from.id);

        await ctx.reply(
          `✅ <b>STOCK UPDATED SUCCESSFULLY!</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `📥 <b>New Accounts Added:</b> <b>${result.added}</b>\n` +
            `♻️ <b>Duplicates Skipped:</b> ${result.duplicates}\n` +
            `🟢 <b>Total Available Stock:</b> <b>${totalAvailable} Account(s)</b>`,
          {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
              [
                Markup.button.callback('📥 Add More', 'admin:stock_add'),
                Markup.button.callback('📋 View Stock', 'admin:stock_list'),
              ],
              [Markup.button.callback('🔙 Admin Dashboard', 'admin:home')],
            ]),
          }
        );
        return true;
      }

      const text = (ctx.message.text || '').trim();
      if (!text) return false;

      // 3. Setting Updates
      if (session.step === 'ADMIN_EDIT_SETTING') {
        const field = session.field;

        try {
          if (field === 'single_price') {
            const e8 = parseUsdtToE8(text);
            if (e8 <= 0n) throw new Error('Price must be greater than 0.');
            db.setSetting('single_price_usdt', formatE8ToUsdt(e8, 2));
          } else if (field === 'bulk_price') {
            const e8 = parseUsdtToE8(text);
            if (e8 <= 0n) throw new Error('Price must be greater than 0.');
            db.setSetting('bulk_price_usdt', formatE8ToUsdt(e8, 2));
          } else if (field === 'bulk_range') {
            const parts = text.trim().split(/[\s,\-]+/);
            const minBulk = Number(parts[0]);
            const rawMax = (parts[1] || 'unlimited').toLowerCase();
            const maxBulk =
              rawMax === 'unlimited' || rawMax === 'inf' || rawMax === '+'
                ? UNLIMITED_QTY
                : Number(rawMax);
            if (
              !Number.isInteger(minBulk) ||
              minBulk < 2 ||
              !Number.isInteger(maxBulk) ||
              maxBulk < minBulk
            ) {
              throw new Error('Enter like "5 unlimited" or "5 50"');
            }
            db.setSetting('bulk_min_qty', String(minBulk));
            db.setSetting('max_order_qty', String(maxBulk));
          } else if (field === 'support') {
            const clean = text.replace(/^@+/, '').replace(/^https?:\/\/t\.me\//i, '').trim();
            db.setSetting('support_username', clean);
          } else if (field === 'title') {
            db.setSetting('product_name', text.slice(0, 120));
          } else if (field === 'desc') {
            db.setSetting('product_description', text.slice(0, 2500));
          } else if (field === 'pay_id') {
            db.setSetting('binance_pay_id', text.replace(/\s+/g, ''));
          } else if (field === 'pay_name') {
            db.setSetting('binance_pay_name', text.slice(0, 80));
          } else if (field === 'binance_keys') {
            try {
              await ctx.deleteMessage();
            } catch (_) {}
            const tokens = text.split(/\s+/).filter(Boolean);
            if (tokens.length !== 2 || tokens[0].length < 16 || tokens[1].length < 16) {
              throw new Error(
                'Please send exact API_KEY and API_SECRET separated by a space or newline.'
              );
            }
            db.setSetting('binance_api_key', tokens[0]);
            db.setSetting('binance_api_secret', tokens[1]);
          }
        } catch (err) {
          await ctx.reply(`❌ ${escapeHtml(err.message)} Please try again:`, {
            parse_mode: 'HTML',
          });
          return true;
        }

        sessions.delete(ctx.from.id);
        const isSecField = ['pay_id', 'pay_name', 'binance_keys'].includes(field);
        const view = isSecField ? renderSecurityMenu() : renderPricingAdminMenu();
        await ctx.reply(`✅ Setting updated!\n\n${view.html}`, {
          parse_mode: 'HTML',
          ...view.keyboard,
        });
        return true;
      }

      // 4. Order / TxID Lookup
      if (session.step === 'ADMIN_LOOKUP_QUERY') {
        sessions.delete(ctx.from.id);
        const query = text.replace(/\s+/g, '').toUpperCase();
        const payment = db.getVerifiedPaymentByAnyId(query);
        const order = db.getOrderByCode(payment ? payment.order_code : query);

        if (!order && !payment) {
          await ctx.reply(
            `❌ No order or verified payment found matching <code>${escapeHtml(text)}</code>.`,
            {
              parse_mode: 'HTML',
              ...Markup.inlineKeyboard([
                [Markup.button.callback('🔍 Search Again', 'admin:lookup')],
                [Markup.button.callback('🔙 Admin Dashboard', 'admin:home')],
              ]),
            }
          );
          return true;
        }

        let html = `🔍 <b>LOOKUP RESULT</b>\n━━━━━━━━━━━━━━━━━━━━━━\n`;
        if (order) {
          html +=
            `🧾 <b>Order Code:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
            `📌 <b>Status:</b> <b>${escapeHtml(order.status)}</b>\n` +
            `👤 <b>Buyer ID:</b> <code>${order.telegram_id}</code> (${order.username ? '@' + escapeHtml(order.username) : 'no username'})\n` +
            `📦 <b>Quantity:</b> ${order.quantity} Account(s) ($${escapeHtml(order.total_usdt)} USDT)\n` +
            `🕒 <b>Created:</b> ${formatTimestampUtc(order.created_at_ms)}\n`;
        }
        if (payment) {
          html +=
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `✅ <b>VERIFIED PAYMENT LEDGER</b>\n` +
            `• <b>Source:</b> ${escapeHtml(payment.source)}\n` +
            `• <b>Binance Order ID:</b> <code>${escapeHtml(payment.binance_order_id)}</code>\n` +
            `• <b>Binance Tx ID:</b> <code>${escapeHtml(payment.binance_transaction_id)}</code>\n` +
            `• <b>Paid Amount:</b> <b>${escapeHtml(payment.amount_usdt)} ${escapeHtml(payment.currency)}</b>\n` +
            `• <b>Payer:</b> ${escapeHtml(payment.payer_name || 'N/A')}\n` +
            `• <b>Tx Time:</b> ${formatTimestampUtc(payment.transaction_time_ms)}\n` +
            `• <b>SHA-256 Proof:</b> <code>${escapeHtml(payment.integrity_hash.slice(0, 24))}...</code>`;
        }

        const extraRows = [];
        if (
          order &&
          ['CREDITED_TO_BALANCE', 'PAID_AWAITING_STOCK'].includes(order.status)
        ) {
          extraRows.push([
            Markup.button.callback(
              `⚡ Deliver (${order.shortfall_qty || order.quantity} Accs) & Deduct Balance`,
              `admin:fulfill:${order.order_code}`
            ),
          ]);
        }
        extraRows.push([Markup.button.callback('🔍 Lookup Another', 'admin:lookup')]);
        extraRows.push([Markup.button.callback('🔙 Admin Dashboard', 'admin:home')]);

        await ctx.reply(html, {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard(extraRows),
        });
        return true;
      }

      return false;
    },
  };
}

module.exports = { registerAdminHandlers };
