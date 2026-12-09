# 💎 Gemini Ultra Official Store — Telegram Bot

High-security **Node.js (Telegraf + SQLite)** Telegram Store Bot built for selling **Gemini Ultra — 1 Month (20x Package)** with **Binance ID Pay (USDT) Auto-Verification**, **Dual-Tier Bulk Pricing**, **Instant Stock Delivery**, **Flood-Safe Broadcasts**, and a full **In-Bot Admin Control Panel**.

---

## ✨ Key Features

- **Tiered Pricing Engine**
  - **1 – 4 Accounts:** `$35.00 USDT` per account
  - **5 – 20 Accounts (Bulk Tier 🔥):** `$22.00 USDT` per account *(auto-calculated with smart bulk upgrade suggestion!)*
- **High-Security Binance ID Pay (USDT) Auto-Verification**
  - Connects directly to Binance API (`GET /sapi/v1/pay/transactions`) using **HMAC-SHA256** signed requests and automatic Binance server clock synchronization.
  - **Strict Anti-Fraud Checks:**
    1. **Dual-Key Anti-Duplicate Ledger:** Locks *both* `orderId` and `transactionId` (`M_P_...`) inside an atomic `BEGIN IMMEDIATE` SQLite transaction with 5 `UNIQUE` constraints — making replay or double-spend attacks impossible.
    2. **Strict Currency Verification:** Accepts **only `USDT`** (blocks 35 TRX / DOGE / BNB currency-spoofing attacks).
    3. **Incoming Direction & Receiver Verification:** Confirms positive incoming receipt (`amount > 0`) to your exact `BINANCE_PAY_ID`.
    4. **Timestamp Freshness Check:** Blocks old historical payments made before the order was created.
    5. **Cross-Order Memo Protection:** Blocks payments tagged with a different order's `GS-XXXXXX` code (plus optional `Strict Note Match` toggle in Admin Panel).
    6. **Concurrency Mutex & Rate Limiting:** Per-TxID/Order in-flight locks + per-user cooldown + real-time **🚨 Security Alerts** sent to Admins.
- **Instant Auto-Delivery + `.txt` Bulk Export**
  - Delivers credentials immediately in chat upon verification and attaches a clean `.txt` file for bulk orders (or anytime via **📦 My Orders**).
- **Broadcast & Customer Support**
  - **📢 Broadcast Engine:** Send formatted text, photos, videos, or files to all active users with preview confirmation and flood-safe rate limiting.
  - **💬 Support Button:** Direct link to your `@SupportUsername` + built-in support ticket forwarding (`/reply <user_id> <msg>`).
- **Full In-Bot Admin Panel (`/admin`)**
  - Bulk stock upload (paste lines or upload `.txt` file) with automatic duplicate filtering.
  - Live editing of Single/Bulk prices, Bulk range, Binance Pay ID, Support username, and Store status.
  - **🔌 Test Binance API** live diagnostic button & forensic Order/TxID lookup.

---

## 🚀 Quick Setup (3 Minutes)

### 1. Configure `.env`
Open `.env` and fill in your values:

```env
BOT_TOKEN=1234567890:AAH...your_botfather_token
ADMIN_IDS=123456789
SUPPORT_USERNAME=YourTelegramUsername

BINANCE_PAY_ID=987654321
BINANCE_PAY_NAME=Gemini Ultra Store
BINANCE_API_KEY=your_readonly_binance_api_key
BINANCE_API_SECRET=your_readonly_binance_api_secret
```

> 🔒 **Binance API Security Tip:**
> In **Binance → Account → API Management**, create an API Key with **ONLY `Enable Reading` checked**. Do **NOT** enable withdrawals or spot trading. A Read-Only key can verify incoming Binance Pay transactions with **zero risk** to your funds!

### 2. Run Automated Security Tests
```bash
npm test
```

### 3. Start the Bot
Double-click **`start.bat`** on Windows, or run:
```bash
npm start
```

### 4. Add Stock in Telegram
1. Open your bot on Telegram and send `/admin`
2. Tap **📥 Add Stock (Bulk)**
3. Paste your Gemini Ultra accounts (one per line) or upload a `.txt` file!

---

## 🛠️ Admin Commands

| Command | Description |
| :--- | :--- |
| `/start` | Open Customer Storefront |
| `/admin` | Open Full Admin Control Panel |
| `/reply <user_id> <text>` | Reply to a customer support ticket |
| `/delstock <stock_id>` | Delete a specific unsold stock item |
| `/ban <user_id>` | Restrict an abusive user from the store |
| `/unban <user_id>` | Remove restriction from a user |
