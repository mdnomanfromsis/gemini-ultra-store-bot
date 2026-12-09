const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { Telegraf } = require('telegraf');
const config = require('./config');
const { StoreDatabase } = require('./db/database');
const { BinancePayService } = require('./services/binancePay');
const { registerUserHandlers } = require('./handlers/userHandlers');
const { registerAdminHandlers } = require('./handlers/adminHandlers');

// Persistent TLS Keep-Alive agent eliminates ~200ms TLS handshake overhead per Telegram API call
const telegramHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 64,
  maxFreeSockets: 16,
  timeout: 25_000,
});

function deriveWebhookSecret(botToken, explicitSecret) {
  if (explicitSecret && /^[A-Za-z0-9_-]{16,256}$/.test(explicitSecret)) {
    return explicitSecret;
  }
  return crypto
    .createHmac('sha256', botToken)
    .update('gemini-ultra-store-webhook-v1')
    .digest('hex');
}

function createBotApp() {
  if (!config.botToken || config.botToken === 'your_telegram_bot_token_here') {
    console.error('\n❌ ERROR: BOT_TOKEN is missing in your .env file!');
    console.error('👉 Open .env, paste your Telegram BOT_TOKEN from @BotFather, and run again.\n');
    process.exit(1);
  }

  const db = new StoreDatabase(config.dbPath, config);

  // Merge any dynamically claimed Admin IDs from SQLite into active runtime admin set
  for (const dynId of db.getDynamicAdminIds()) {
    config.adminIds.add(Number(dynId));
  }

  const binancePay = new BinancePayService({
    getCredentials: () => ({
      payId: db.getSetting('binance_pay_id', config.binance.payId),
      apiKey: config.binance.apiKey || db.getSetting('binance_api_key', ''),
      apiSecret: config.binance.apiSecret || db.getSetting('binance_api_secret', ''),
      baseUrl: config.binance.baseUrl,
      strictNoteMatch: db.getSetting('strict_note_match', 'false') === 'true',
      enableOnchainDepositCheck: db.getSetting('enable_onchain_deposit', 'false') === 'true',
    }),
  });

  const bot = new Telegraf(config.botToken, {
    telegram: {
      agent: telegramHttpsAgent,
      webhookReply: false,
    },
    handlerTimeout: 60_000,
  });

  const sessions = new Map();

  // Global middleware: auto-register user & enforce ban list
  bot.use(async (ctx, next) => {
    if (!ctx.from || ctx.from.is_bot) return;

    // Only allow private 1-on-1 store chats for maximum payment privacy
    if (ctx.chat && ctx.chat.type !== 'private') {
      return;
    }

    const user = db.upsertUser(ctx.from);
    if (user && user.is_banned === 1 && !config.isAdmin(ctx.from.id)) {
      if (ctx.callbackQuery) {
        await ctx
          .answerCbQuery('🚫 Your access to this store is restricted.', {
            show_alert: true,
          })
          .catch(() => {});
      } else {
        await ctx.reply('🚫 Your access to this store has been restricted.').catch(() => {});
      }
      return;
    }

    return next();
  });

  const adminRouter = registerAdminHandlers({
    bot,
    db,
    binancePay,
    config,
    sessions,
  });

  const userRouter = registerUserHandlers({
    bot,
    db,
    binancePay,
    config,
    sessions,
  });

  // Route interactive session messages (Stock upload, Broadcast, Custom Qty, TxID verification, Support)
  bot.on('message', async (ctx) => {
    const userId = ctx.from?.id;
    if (!userId) return;

    const session = sessions.get(userId);
    if (!session) {
      // Smart auto-detect if user pastes a Binance Order ID or USDT TxHash / Explorer URL while having 1 pending order
      const text = (ctx.message.text || '').trim();
      if (text.length >= 10 && text.length <= 220 && !text.startsWith('/')) {
        const pending = db.getUserPendingOrders(userId);
        if (pending.length === 1) {
          sessions.set(userId, {
            step: 'USER_AWAITING_TX_ID',
            orderCode: pending[0].order_code,
          });
          return userRouter.handleUserSessionText(ctx, sessions.get(userId));
        }
      }
      return;
    }

    if (String(session.step).startsWith('ADMIN_')) {
      const handled = await adminRouter.handleAdminSessionMessage(ctx, session);
      if (handled) return;
    }

    if (ctx.message.text && String(session.step).startsWith('USER_')) {
      await userRouter.handleUserSessionText(ctx, session);
    }
  });

  bot.catch((err, ctx) => {
    console.error(`[Bot Error] Update ${ctx?.update?.update_id}:`, err);
  });

  // Background cleanup interval for expired pending orders & periodic Binance clock sync
  const cleanupTimer = setInterval(() => {
    try {
      db.expireStaleOrders();
    } catch (_) {}
  }, 60_000);
  cleanupTimer.unref();

  return { bot, db, binancePay, cleanupTimer };
}

function startHttpServer({ port, bot, db, binancePay, botUsername, webhookSecret, useWebhook }) {
  const secretBuf = Buffer.from(webhookSecret);

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/health'))) {
      const body = JSON.stringify({
        ok: true,
        service: 'gemini-ultra-store-bot',
        bot: `@${botUsername}`,
        mode: useWebhook ? 'webhook' : 'polling',
        binanceClockOffsetMs: binancePay.timeOffsetMs,
        uptimeSec: Math.round(process.uptime()),
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }

    if (useWebhook && req.method === 'POST' && req.url === '/telegram/webhook') {
      const headerToken = String(req.headers['x-telegram-bot-api-secret-token'] || '');
      const headerBuf = Buffer.from(headerToken);
      if (headerBuf.length !== secretBuf.length || !crypto.timingSafeEqual(headerBuf, secretBuf)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{"ok":false}');
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      req.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > 1_048_576) {
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        // Acknowledge immediately with 200 OK so Telegram never blocks or retries
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');

        try {
          const update = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          bot.handleUpdate(update).catch((err) => {
            console.error('[Webhook Update Error]:', err);
          });
        } catch (parseErr) {
          console.error('[Webhook JSON Parse Error]:', parseErr);
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"Not Found"}');
  });

  // Disable Nagle's algorithm for lowest possible TCP latency
  server.on('connection', (socket) => {
    socket.setNoDelay(true);
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => resolve(server));
  });
}

async function main() {
  const { bot, db, binancePay, cleanupTimer } = createBotApp();

  console.log('🔄 Syncing server clock & pre-warming Binance USDT networks...');
  await binancePay.syncServerTime(true);
  binancePay.prewarmUsdtNetworks().catch(() => {});

  await bot.telegram.setMyCommands([
    { command: 'start', description: '💎 Open Gemini Ultra Store' },
    { command: 'myid', description: '🆔 View Your Telegram ID' },
    { command: 'admin', description: '🛡️ Open Admin Control Panel (Admins Only)' },
  ]);

  const botInfo = await bot.telegram.getMe();
  bot.botInfo = botInfo;

  const port = config.webhook.port;
  const webhookDomain = config.webhook.domain;
  const useWebhook = Boolean(port > 0 && webhookDomain.startsWith('https://'));
  const webhookSecret = deriveWebhookSecret(config.botToken, config.webhook.secret);

  let httpServer = null;
  if (port > 0) {
    httpServer = await startHttpServer({
      port,
      bot,
      db,
      binancePay,
      botUsername: botInfo.username,
      webhookSecret,
      useWebhook,
    });
  }

  if (useWebhook) {
    const webhookUrl = `${webhookDomain}/telegram/webhook`;
    const registerWebhook = async (attempt = 1) => {
      try {
        await bot.telegram.setWebhook(webhookUrl, {
          secret_token: webhookSecret,
          max_connections: 100,
          allowed_updates: ['message', 'callback_query'],
          drop_pending_updates: false,
        });
        console.log(`⚡ High-Speed Webhook active at ${webhookUrl}`);
      } catch (err) {
        console.error(`[Webhook Setup Attempt ${attempt} Failed]:`, err.message);
        if (attempt < 4) {
          setTimeout(() => registerWebhook(attempt + 1), attempt * 3000).unref();
        }
      }
    };
    await registerWebhook(1);
  } else {
    await bot.telegram.deleteWebhook({ drop_pending_updates: false });
  }

  console.log('====================================================');
  console.log(`🚀 Gemini Ultra Store Bot is LIVE as @${botInfo.username}`);
  console.log(`⚡ Transport Mode  : ${useWebhook ? 'HIGH-SPEED WEBHOOK (100 max conn)' : 'LONG POLLING'}`);
  console.log(`📦 Available Stock : ${db.getAvailableStockCount()} Account(s)`);
  console.log(`👮 Admin IDs       : ${[...config.adminIds].join(', ') || '(Use /claimadmin in Telegram)'}`);
  console.log('====================================================');

  const shutdown = (signal) => {
    console.log(`\n🛑 Received ${signal}, shutting down cleanly...`);
    clearInterval(cleanupTimer);
    if (!useWebhook) {
      try {
        bot.stop(signal);
      } catch (_) {}
    }
    if (httpServer) {
      try {
        httpServer.close();
      } catch (_) {}
    }
    try {
      db.close();
    } catch (_) {}
    process.exit(0);
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  if (!useWebhook) {
    await bot.launch();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('❌ Fatal startup error:', err);
    process.exit(1);
  });
}

module.exports = { createBotApp };
