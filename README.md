# Bechedaw.com — Community Buy & Sell Marketplace (Server API)

> **Purpose:** Modular Express.js + TypeScript + MongoDB backend powering **Bechedaw.com** — featuring BetterAuth with MongoDB Adapter & JWT RBAC, Stripe & SSLCommerz server-verified payments, Google Gemini AI shopping assistant, MongoDB Aggregation analytics, Socket.io real-time messaging, Cloudinary uploads, PDFKit receipts, and Nodemailer notifications.

## Live & Repository Links
- **Live Server API:** https://bechedaw-server-fltz.onrender.com (Health: `/api/health`)
- **Live Site URL:** https://bechedaw-x.vercel.app
- **Server Repository:** https://github.com/JI-REDOY/bechedaw-server
- **Client Repository:** https://github.com/JI-REDOY/bechedaw-client

---

## Architecture (Modular Pattern)
```text
src/
├── config/           # env.ts, db.ts (Mongoose + MongoClient + SRV DNS fallback), cloudinary.ts
├── middlewares/      # auth.middleware.ts (JWKS JWT + RBAC), error.middleware.ts, validate.middleware.ts
├── utils/            # appError.ts, asyncHandler.ts, email.ts
├── seed/             # seed.ts (3 roles + pending seller + 6 categories + 16 listings + orders/reviews)
└── modules/
    ├── auth/               # BetterAuth + MongoDB Adapter + JWT Plugin + password policy hook
    ├── users/              # Profile, Wishlist, Follow Sellers, Admin user/seller management + violationCount
    ├── categories/         # Category CRUD + delete protection when listings exist
    ├── listings/           # Challenge 2 Search/Filter/Sort/Pagination, Seller CRUD, Moderation, Price-Drop & Follower Alerts
    ├── offers/             # Make an Offer bargaining (max 5 counters/side, turn-based, accepted-offer cancel violation report)
    ├── reports/            # Listing reports & Buyer Violation Admin queue (dismiss, hide, warn/ban buyer or seller)
    ├── sellerApplications/ # Upgrade workflow + NID review
    ├── orders/             # Server-priced Orders, Timeline, Ship/Deliver/Cancel/Refund, Paid & Refund PDFKit Receipts
    ├── payments/           # Stripe & real SSLCommerz Sandbox/Live (val_id + IPN + /config), 60s lock, demo fallback
    ├── brandPromotions/    # Paid marquee subscriptions (Stripe + real SSLCommerz), Live/Pause toggle, PDF receipts
    ├── reviews/            # Delivered-order verified reviews (1 per order) + Testimonials
    ├── analytics/          # Challenge 4 MongoDB Aggregation Pipelines + sidebar action badges + Telegram live visitor alerts
    ├── ai/                 # Challenge 1 Bechedaw Assistant (Google Gemini, EN/বাংলা/Banglish, price drops, live DB)
    ├── chat/               # Socket.io real-time buyer-seller messaging
    ├── notifications/      # In-app + Nodemailer email notifications
    ├── support/            # Real-time Contact Support tickets, replies, track-ticket & newsletter subscribers
    └── upload/             # Multer + Cloudinary uploads (with signed admin-only PDF/image NID proxy)
```

---

## MongoDB Collections
`users`, `categories`, `listings`, `orders`, `payments`, `reviews`, `offers`, `listingReports`, `sellerApplications`, `brandPromotions`, `contactMessages`, `newsletterSubscribers`, `conversations`, `messages`, `notifications` (+ BetterAuth `session`, `account`, `jwks`, `verification`).

---

## Test Credentials (Seeded via `npm run seed`)
- **Admin:** `admin@bechedaw.com` / `Admin123`
- **Approved Seller:** `seller@bechedaw.com` / `Seller123`
- **Pending Seller:** `pending.seller@bechedaw.com` / `Seller123`
- **User (Buyer):** `buyer@bechedaw.com` / `Buyer123`

---

## npm Packages Used (Server)
- **Core & Security:** `express`, `typescript`, `tsx`, `dotenv`, `cors`, `helmet`, `morgan`, `cookie-parser`, `zod`
- **Database & Auth:** `mongoose`, `mongodb`, `better-auth`, `jose`
- **Payments:** `stripe`, `sslcommerz-lts`
- **AI, Realtime, Media & Docs:** `@google/genai`, `socket.io`, `cloudinary`, `multer`, `pdfkit`, `nodemailer`

---

## Local Setup

```bash
git clone https://github.com/JI-REDOY/bechedaw-server.git
cd bechedaw-server
npm install
```

Configure `.env` with `MONGODB_URI`, `BETTER_AUTH_SECRET`, `STRIPE_SECRET_KEY`, `SSLCZ_STORE_ID`, `SSLCZ_STORE_PASSWD`, `SSLCZ_IS_LIVE=false`, `SSLCZ_DEMO_MODE=false` (set `true` only for fallback demo modal), `GEMINI_API_KEY`, `CLOUDINARY_*`, optional `SMTP_*`, and optional `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` for live visitor alerts.

Seed sample data and start the server:
```bash
npm run seed
npm run dev
```

---

## Zero Cold-Start / Keep-Alive Setup
Render Free Tier spins down after **15 minutes of inactivity**. Two safeguards prevent 10–15s delays:
1. **GitHub Actions Keep-Alive (`.github/workflows/keep-alive.yml`):** Automatically pings `/api/health` every **10 minutes** (free on public repositories) to keep the Node server and MongoDB connection pool warm 24/7.
2. **Optional External Monitor:** You can also add a free HTTP(s) monitor on **UptimeRobot** or **cron-job.org** targeting `https://bechedaw-server-fltz.onrender.com/api/health` (every 5–10 minutes). `/api/health` reports `dbConnected` and `uptimeSeconds` without issuing heavy database queries.
