const { Markup } = require('telegraf');
const { escapeHtml, formatTimestampUtc } = require('./formatters');

function cleanSupportUsername(raw) {
  const s = String(raw || '')
    .trim()
    .replace(/^@+/, '')
    .replace(/^https?:\/\/t\.me\//i, '');
  if (!s || s.toLowerCase() === 'yoursupportusername') return '';
  return s;
}

function copyTextButton(label, valueToCopy) {
  return {
    text: String(label),
    copy_text: { text: String(valueToCopy).slice(0, 256) },
  };
}

function getSupportInlineButton(rawSupportUsername, label = '💬 Customer Support') {
  const clean = cleanSupportUsername(rawSupportUsername);
  if (clean && /^[A-Za-z0-9_]{4,32}$/.test(clean)) {
    return Markup.button.url(label, `https://t.me/${clean}`);
  }
  return Markup.button.callback(label, 'menu:support');
}

function buildMainReplyKeyboard(isAdminUser = false) {
  const rows = [
    ['🛒 Buy Gemini Ultra', '💰 My Balance'],
    ['✨ Plan Features', '📊 Pricing Tiers'],
    ['📦 My Orders', '💬 Customer Support'],
  ];
  if (isAdminUser) {
    rows.push(['🛡️ Admin Panel']);
  }
  return Markup.keyboard(rows).resize();
}

function buildDeliveryTxtBuffer(order, credentials) {
  const lines = [
    '====================================================',
    '           GEMINI ULTRA OFFICIAL STORE              ',
    '====================================================',
    `Order ID       : ${order.order_code}`,
    `Package        : ${order.product_name}`,
    `Quantity       : ${credentials.length} Account(s)`,
    `Total Paid     : ${order.total_usdt} USDT`,
    `Payment Ref    : ${order.binance_order_id || order.payment_method || 'Verified'}`,
    `Delivered At   : ${formatTimestampUtc(order.completed_at_ms || Date.now())}`,
    '====================================================',
    '               DELIVERED CREDENTIALS                ',
    '====================================================',
    '',
    ...credentials.map((cred, idx) => `${idx + 1}. ${cred}`),
    '',
    '====================================================',
    'Thank you for your purchase!',
    '====================================================',
  ];

  return {
    buffer: Buffer.from(lines.join('\r\n'), 'utf8'),
    filename: `Gemini_Ultra_${order.order_code}.txt`,
  };
}

async function sendDeliveredAccountsToChat({
  telegram,
  chatId,
  order,
  credentials,
  supportUsername,
  sendTxtDocument = false,
}) {
  const inlinePreviewLimit = 10;
  const shown = credentials.slice(0, inlinePreviewLimit);

  const accountLines = shown
    .map((cred, idx) => `<b>${idx + 1}.</b> <code>${escapeHtml(cred)}</code>`)
    .join('\n');

  const moreNote =
    credentials.length > inlinePreviewLimit
      ? `\n\n📎 <i>Showing first ${inlinePreviewLimit} of ${credentials.length} accounts above. All ${credentials.length} accounts are included in the attached .txt file below!</i>`
      : '';

  const html =
    `🎉 <b>PAYMENT VERIFIED — INSTANT DELIVERY!</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `🧾 <b>Order ID:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
    `📦 <b>Package:</b> ${escapeHtml(order.product_name)}\n` +
    `🔢 <b>Delivered:</b> <b>${credentials.length} Account(s)</b>\n` +
    `💰 <b>Paid Amount:</b> <b>${escapeHtml(order.total_usdt)} USDT</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `🔐 <b>Your Account Credentials (tap to copy):</b>\n\n` +
    `${accountLines}${moreNote}\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `💡 <i>You can always access or download your accounts later from <b>📦 My Orders</b>.</i>`;

  const joinedCreds = credentials.join('\n');
  const topActionRow =
    joinedCreds.length > 0 && joinedCreds.length <= 256
      ? [
          copyTextButton('📋 Copy Credentials', joinedCreds),
          Markup.button.callback('📄 Download .txt', `order:txt:${order.order_code}`),
        ]
      : [Markup.button.callback('📄 Download .txt File', `order:txt:${order.order_code}`)];

  const keyboard = Markup.inlineKeyboard([
    topActionRow,
    [
      Markup.button.callback('🛒 Buy More', 'menu:buy'),
      getSupportInlineButton(supportUsername, '💬 Support'),
    ],
  ]);

  await telegram.sendMessage(chatId, html, {
    parse_mode: 'HTML',
    ...keyboard,
  });

  if (sendTxtDocument || credentials.length >= 5) {
    const { buffer, filename } = buildDeliveryTxtBuffer(order, credentials);
    await telegram.sendDocument(
      chatId,
      { source: buffer, filename },
      {
        caption: `📄 Account Credentials — Order #${order.order_code} (${credentials.length} Accounts)`,
      }
    );
  }
}

async function notifyAllAdmins(telegram, adminIds, htmlText, extra = {}) {
  for (const adminId of adminIds) {
    try {
      await telegram.sendMessage(adminId, htmlText, {
        parse_mode: 'HTML',
        ...extra,
      });
    } catch (_) {}
  }
}

module.exports = {
  cleanSupportUsername,
  copyTextButton,
  getSupportInlineButton,
  buildMainReplyKeyboard,
  buildDeliveryTxtBuffer,
  sendDeliveredAccountsToChat,
  notifyAllAdmins,
};
