function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Flood-safe Telegram broadcast engine using copyMessage so text formatting,
 * photos, videos, captions, and inline entities are preserved 1:1.
 */
async function executeBroadcast({ telegram, sourceChatId, sourceMessageId, userIds, onProgress }) {
  const stats = {
    total: userIds.length,
    sent: 0,
    blocked: 0,
    failed: 0,
  };

  for (let i = 0; i < userIds.length; i++) {
    const targetUserId = userIds[i];

    try {
      await telegram.copyMessage(targetUserId, sourceChatId, sourceMessageId);
      stats.sent += 1;
    } catch (err) {
      const code = err?.response?.error_code;
      const retryAfter = err?.response?.parameters?.retry_after;

      if (code === 429 && retryAfter) {
        await sleep((Number(retryAfter) + 1) * 1000);
        // Retry once after respecting Telegram flood wait
        try {
          await telegram.copyMessage(targetUserId, sourceChatId, sourceMessageId);
          stats.sent += 1;
        } catch (_) {
          stats.failed += 1;
        }
      } else if (code === 403 || code === 400) {
        // User blocked bot, deactivated account, or chat not found
        stats.blocked += 1;
      } else {
        stats.failed += 1;
      }
    }

    if (onProgress && (i + 1) % 25 === 0) {
      try {
        await onProgress({ ...stats, processed: i + 1 });
      } catch (_) {}
    }

    // ~22 messages/sec keeps well below Telegram's global 30 msg/sec flood limit
    await sleep(45);
  }

  return stats;
}

module.exports = { executeBroadcast };
