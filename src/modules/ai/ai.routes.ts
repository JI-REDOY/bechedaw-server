import { Request, Response, Router } from 'express';
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { env } from '../../config/env.js';
import { ListingModel } from '../listings/listing.model.js';
import { CategoryModel } from '../categories/category.model.js';
import { UserModel } from '../users/user.model.js';
import { ReviewModel } from '../reviews/review.model.js';

const router = Router();

const chatSchema = z.object({
  message: z.string().min(1, 'Please enter a message').max(1000),
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().max(1500),
      }),
    )
    .max(10)
    .optional()
    .default([]),
});

interface SafeListingForAI {
  id: string;
  title: string;
  price: number;
  condition: string;
  location: string;
  category: string;
  categorySlug: string;
  description: string;
  image: string;
  isFeatured: boolean;
  views: number;
}

const BANGLA_DIGITS: Record<string, string> = {
  '০': '0',
  '১': '1',
  '২': '2',
  '৩': '3',
  '৪': '4',
  '৫': '5',
  '৬': '6',
  '৭': '7',
  '৮': '8',
  '৯': '9',
};

const BANGLA_KEYWORDS: [RegExp, string][] = [
  [/আইফোন|iphone/i, 'iphone'],
  [/ল্যাপটপ|ম্যাকবুক/i, 'laptop macbook'],
  [/ফোন|মোবাইল/i, 'phone'],
  [/ক্যামেরা|সনি/i, 'camera sony'],
  [/টেবিল|ডেস্ক/i, 'desk table'],
  [/চেয়ার/i, 'chair'],
  [/বই/i, 'books'],
  [/সাইকেল|বাইক/i, 'cycle bike bicycle'],
  [/গিটার|বাদ্যযন্ত্র/i, 'guitar'],
  [/কফি/i, 'coffee'],
  [/হেডফোন/i, 'headphone'],
  [/ঢাকা|ঢাকায়/i, 'dhaka'],
  [/চট্টগ্রাম/i, 'chattogram'],
  [/সিলেট/i, 'sylhet'],
  [/রাজশাহী/i, 'rajshahi'],
  [/খুলনা/i, 'khulna'],
];

function normalizeDigits(text: string): string {
  return text.replace(/[০-৯]/g, (d) => BANGLA_DIGITS[d] || d);
}

function detectBangla(text: string): boolean {
  return /[\u0980-\u09FF]/.test(text);
}

function parseAmount(raw: string, unit?: string): number {
  const num = Number(raw.replace(/,/g, ''));
  if (!Number.isFinite(num)) return NaN;
  if (unit && /^(k|হাজার)$/i.test(unit)) return num * 1000;
  return num;
}

function parseBudgetConstraint(text: string): { maxPrice?: number; minPrice?: number } {
  const cleaned = normalizeDigits(text).replace(/,/g, '').toLowerCase();

  // English patterns: "under 30k", "below 30000 bdt", "budget 20k"
  const underEn = cleaned.match(
    /(?:under|below|less than|max|within|budget|niche|vitore|moddhe)\s*(?:bdt|tk|৳)?\s*(\d+(?:\.\d+)?)\s*(k|হাজার)?/i,
  );
  // Bangla suffix patterns: "৩০ হাজার টাকার নিচে", "30000 er niche"
  const underBn = cleaned.match(
    /(\d+(?:\.\d+)?)\s*(k|হাজার)?\s*(?:টাকা|টাকার|bdt|tk|৳|er)?\s*(?:এর\s*)?(?:নিচে|ভিতরে|মধ্যে|কম|niche|vitore|moddhe)/i,
  );
  const overEn = cleaned.match(
    /(?:over|above|min|more than)\s*(?:bdt|tk|৳)?\s*(\d+(?:\.\d+)?)\s*(k|হাজার)?/i,
  );
  const overBn = cleaned.match(
    /(\d+(?:\.\d+)?)\s*(k|হাজার)?\s*(?:টাকা|টাকার|bdt|tk|৳|er)?\s*(?:এর\s*)?(?:উপরে|বেশি|upore|beshi)/i,
  );

  const maxMatch = underEn || underBn;
  const minMatch = overEn || overBn;

  return {
    ...(maxMatch ? { maxPrice: parseAmount(maxMatch[1], maxMatch[2]) } : {}),
    ...(minMatch ? { minPrice: parseAmount(minMatch[1], minMatch[2]) } : {}),
  };
}

function scoreListingRelevance(item: SafeListingForAI, query: string): number {
  let q = normalizeDigits(query).toLowerCase();
  for (const [rx, en] of BANGLA_KEYWORDS) {
    if (rx.test(query)) q += ` ${en}`;
  }

  const stopWords = new Set([
    'the', 'and', 'for', 'with', 'show', 'need', 'want', 'find', 'have', 'any',
    'under', 'below', 'over', 'above', 'bdt', 'taka', 'how', 'can', 'does', 'what',
    'where', 'when', 'are', 'you', 'please', 'give', 'tell', 'about', 'bechedaw',
  ]);
  const tokens = q.split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !stopWords.has(w));
  const haystack = `${item.title} ${item.description} ${item.category} ${item.location} ${item.condition}`.toLowerCase();

  let score = 0;
  for (const t of tokens) {
    if (item.title.toLowerCase().includes(t)) score += 5;
    else if (item.category.toLowerCase().includes(t)) score += 4;
    else if (item.location.toLowerCase().includes(t)) score += 4;
    else if (haystack.includes(t)) score += 2;
  }

  const { maxPrice, minPrice } = parseBudgetConstraint(query);
  if (maxPrice !== undefined && Number.isFinite(maxPrice)) {
    score += item.price <= maxPrice ? 6 : -12;
  }
  if (minPrice !== undefined && Number.isFinite(minPrice)) {
    score += item.price >= minPrice ? 4 : -8;
  }
  return score;
}

function buildPlatformKnowledge(stats: {
  activeListings: number;
  categoryCount: number;
  verifiedSellers: number;
  totalReviews: number;
  avgRating: number;
}): string {
  return `
PLATFORM IDENTITY & LIVE STATS:
- Name: Bechedaw.com — Verified community buy & sell marketplace for pre-owned goods in Bangladesh (currency: BDT / ৳).
- Live Stats right now: ${stats.activeListings} approved live listings across ${stats.categoryCount} active categories, ${stats.verifiedSellers} approved sellers, ${stats.totalReviews} verified buyer reviews (average rating: ${stats.avgRating.toFixed(1)}/5).
- Theme & Language: Full Light/Dark theme toggle + bilingual English (EN) and Bangla (বাং) switcher in the navbar.

SITE PAGES & NAVIGATION (mention exact paths only when helpful):
- Home (/) — Hero search, Featured/Price-Drop/Newest tabs, Popular Categories bento, How It Works, Why Bechedaw.com, auto-sliding verified Community Reviews slider (with full View All modal).
- Browse Listings (/listings) — Backend-powered keyword search, category chips, min/max BDT price range & budget presets (<5k, 5-20k, 20-50k, 50k+), condition pills (new, like-new, used, refurbished), city/location filter, Featured toggle, sorting (newest, price low→high, price high→low, most popular/views), and pagination. Mobile uses a quick category strip + bottom-sheet filter drawer.
- Categories (/categories) — Asymmetric editorial bento mosaic of all active departments; each opens /categories/<slug>.
- Listing Details (/listings/<id>) — Image gallery, seller card & public profile link (/users/<sellerId>), wishlist heart toggle, "Message Seller" live chat button, and "Buy Now" checkout.
- About (/about) — Mission, trust safeguards, and platform overview.
- Contact & Support (/contact) — TWO real tabs: "Send Message" (creates a live support ticket saved in MongoDB + alerts admins in real time + sends email) and "Track Ticket" (check status & admin replies using Ticket #ID + email). Logged-in users can also view all their replies at /dashboard/user/support.
- Terms (/terms) — Marketplace terms and buyer/seller guidelines.
- Auth (/login, /register) — BetterAuth with Email/Password (6+ chars, at least 1 uppercase & 1 lowercase) + Google social login. During registration, users choose "Buy" (active immediately) or "Sell" (seller account starts as pending until admin approves).
- Become a Seller (/become-seller or /dashboard/user/become-seller) — Existing buyers apply with business name, description, and NID/document upload. Once approved, auto-redirects to /dashboard/seller.
- Public Profiles (/users/<id>) — Displays member/seller stats, active listings, reviews, and the official Gold Verified Seal if NID-verified.

HOW KEY FEATURES WORK:
1. Buying & Payments:
   - Click "Buy Now" -> confirm shipping address -> pay right inside the site via our embedded Stripe Card Checkout modal (secure server-side PaymentIntent verification, strict DB price lookup so prices cannot be tampered with, duplicate-payment protection).
   - Note on SSLCommerz: SSLCommerz gateway is temporarily unavailable / under maintenance, so please recommend Stripe Card Payment for checkout right now.
2. Receipts (Two Types Available!):
   - Official A4 PDF Receipt (downloadable for every paid order).
   - Role-Aware 48mm Thermal POS Receipt (with barcode, sawtooth edge, instant print):
     * Buyer sees "Payment Receipt" (order, TXN, seller, delivery address, total paid).
     * Seller sees "Seller Dispatch Slip" (boxed SHIP TO recipient details, packing/QC checkboxes).
     * Admin sees "Admin Audit Slip" (buyer + seller accounts, full TXN ID, server-verified badge, plus Admin/Buyer/Seller switcher).
3. Order Lifecycle & Reviews:
   - Status flow: pending -> confirmed (once paid) -> shipped (seller marks) -> delivered (buyer or seller confirms) -> cancelled / refunded.
   - Reviews: Only allowed for delivered orders, strictly 1 review per order (rating 1-5 + comment). Top reviews appear on the Home slider.
   - Refunds: Buyers can request a refund on paid orders from Order Details; Admins review & process refunds in /dashboard/admin/orders.
4. Universal NID Identity Verification (BOTH Buyers & Sellers!):
   - Go to Profile Settings (/dashboard/user/profile or /dashboard/seller/profile) -> enter NID/Passport number + upload NID image (JPG/PNG/WebP) OR PDF (max 5MB).
   - Admins review documents securely in-app via an inline PDF/image preview modal (under Manage Users -> NID Requests or Manage Sellers).
   - Once approved, the account unlocks the Gold Verified Seal, badge on cards/navbar/profile, and verified public profile styling.
   - Important distinction: Store Approval (sellerStatus: pending/approved) controls selling access, while NID Verification controls the Gold Identity Seal.
5. Selling & Moderation:
   - Pending sellers see a status gate and cannot create listings until admin approves their store.
   - Approved sellers create listings (/dashboard/seller/listings/create) with images (Cloudinary upload), price, category, condition, location. Every new listing starts as "pending" until an admin approves it.
   - Editing a listing to a LOWER price automatically triggers Wishlist Price-Drop alerts (in-app + email) for every buyer who saved it!
   - Listings with confirmed/shipped/delivered orders cannot have their price/details edited.
   - Sellers can request "Featured" promotion on approved listings; Admins approve/toggle featured items.
6. Real-Time Chat & Notifications:
   - Live Socket.IO Buyer <-> Seller messaging on listings (/dashboard/messages).
   - Automated in-app + SMTP email notifications for order confirmations, payment success, shipments, listing approvals/rejections, seller approvals/rejections, NID verification decisions, price drops, and support replies.
7. Dashboards:
   - User/Buyer (/dashboard/user): Overview KPIs, My Orders, Reviews, Wishlist, Become a Seller, Profile & NID, Support Tickets, Messages.
   - Seller (/dashboard/seller): Overview KPIs & analytics, My Listings, Create/Edit Listing, My Sales (Ship/Deliver + POS Dispatch Slip), My Purchases (seller as buyer), Profile & NID, Messages.
   - Admin (/dashboard/admin): Platform Overview & MongoDB Aggregation Analytics (Total Revenue/Users/Sellers/Listings/Orders, Monthly Trends, Popular Categories Top 5 / All toggle, Pending Actions, Top Sellers), Manage Users & NID Requests (ban/unban, promote to seller, view orders, inline PDF/image NID viewer), Manage Sellers (separate Store Status vs NID Identity, seller listings/sales activity modal), Manage Listings (search, filter, sort, approve/reject/feature/delete), Manage Categories (full CRUD, delete-protected if listings exist), Manage Orders & Refunds (search, status/payment/date filter, refund, POS), Transactions (PDF + POS receipts), Manage Reviews, Support Inbox (real-time tickets, reply + auto-clear, Newsletter subscribers CSV export), Messages.
8. Security & Privacy Rules (NEVER reveal):
   - Never share passwords, API keys, private NID numbers, admin secrets, or other users' private emails/data.
   - Never invent listings, prices, discounts, or policies that are not listed here or in LIVE_LISTINGS.
`.trim();
}

function buildSmartFallbackReply(
  message: string,
  matched: SafeListingForAI[],
  categories: { name: string }[],
  stats: {
    activeListings: number;
    categoryCount: number;
    verifiedSellers: number;
    totalReviews: number;
    avgRating: number;
  },
): string {
  const bn = detectBangla(message);
  const q = message.toLowerCase();

  if (matched.length > 0) {
    return bn
      ? `আপনার চাহিদা অনুযায়ী লাইভ মার্কেটপ্লেসে ${matched.length}টি ভেরিফায়েড পণ্য পাওয়া গেছে। বিস্তারিত দেখতে, শর্তাবলী জানতে বা সেলারের সাথে চ্যাট করতে নিচের কার্ডে ক্লিক করুন।`
      : `I found ${matched.length} verified listing(s) in our live marketplace matching your request. Tap any card below to inspect details, condition, or message the seller.`;
  }

  // Specific platform FAQs
  if (/nid|verify|verification|seal|ভেরিফাই|এনআইডি|সিল/i.test(q)) {
    return bn
      ? 'ক্রেতা ও সেলার উভয়েই Profile Settings থেকে NID/পাসপোর্ট নম্বর ও ছবি বা PDF (সর্বোচ্চ ৫MB) আপলোড করে ভেরিফিকেশনের আবেদন করতে পারবেন। অ্যাডমিন ইন-অ্যাপ ভিউয়ারে যাচাই করে অনুমোদন দিলে Gold Verified Seal পাবেন।'
      : 'Both buyers and sellers can verify their identity in Profile Settings by submitting their NID/Passport number and uploading an image or PDF (max 5MB). Admins review it securely in-app and grant the Gold Verified Seal upon approval.';
  }

  if (/pos|thermal|receipt|invoice|pdf|রসিদ|ইনভয়েস/i.test(q)) {
    return bn
      ? 'প্রতিটি পেইড অর্ডারের জন্য ২ ধরনের রসিদ পাওয়া যায়: অফিশিয়াল A4 PDF রসিদ এবং ৪৮মিমি থার্মাল POS রসিদ (বারকোডসহ)। ক্রেতা Payment Receipt, সেলার SHIP TO ডিসপ্যাচ স্লিপ এবং অ্যাডমিন Audit Slip দেখতে ও প্রিন্ট করতে পারেন।'
      : 'Every paid order includes both an official A4 PDF receipt and a printable 48mm thermal POS receipt with barcode. Buyers get a Payment Receipt, Sellers get a Dispatch Slip (with SHIP TO box), and Admins get an Audit Slip.';
  }

  if (/contact|support|ticket|track|সাপোর্ট|টিকেট|যোগাযোগ/i.test(q)) {
    return bn
      ? 'সহায়তার জন্য /contact পেজে গিয়ে "Send Message" ট্যাবে টিকেট তৈরি করুন। পাওয়া Ticket #ID ও ইমেইল দিয়ে "Track Ticket" ট্যাবে বা লগইন করা অবস্থায় /dashboard/user/support পেজে অ্যাডমিনের রিপ্লাই দেখতে পারবেন।'
      : 'Visit /contact and submit a request under "Send Message" to get a Ticket #ID. You can check status and admin replies anytime under "Track Ticket" (using Ticket #ID + email) or inside /dashboard/user/support when logged in.';
  }

  if (/pay|stripe|sslcommerz|card|checkout|পেমেন্ট|কার্ড/i.test(q)) {
    return bn
      ? 'Bechedaw.com-এ সরাসরি সাইটের ভেতর থেকেই Stripe কার্ড পেমেন্টে নিরাপদে অর্ডার করা যায় (সার্ভার-সাইডে দাম যাচাই হয়)। SSLCommerz সাময়িকভাবে রক্ষণাবেক্ষণের কারণে বন্ধ আছে।'
      : 'You can pay securely right inside Bechedaw.com using our embedded Stripe Card Checkout modal — every price is verified server-side from our database. (Note: SSLCommerz is temporarily unavailable for maintenance.)';
  }

  if (/refund|cancel|রিফান্ড|বাতিল/i.test(q)) {
    return bn
      ? 'পেইড অর্ডারের Order Details পেজ থেকে "Request Refund" পাঠানো যায়; অ্যাডমিন যাচাই করে রিফান্ড প্রসেস করবেন। আনপেইড অর্ডার ক্রেতা সরাসরি "Cancel" করতে পারবেন।'
      : 'Buyers can request a refund on paid orders from the Order Details page for admin review. Unpaid pending orders can be cancelled directly from My Orders.';
  }

  if (/chat|message|মেসেজ|চ্যাট/i.test(q)) {
    return bn
      ? 'যেকোনো লিস্টিং পেজ থেকে "Message" বাটনে ক্লিক করে সেলারের সাথে রিয়েল-টাইমে চ্যাট করতে পারবেন (/dashboard/messages)।'
      : 'Click "Message" on any listing page to chat live with the seller in real time inside /dashboard/messages (powered by Socket.IO).';
  }

  if (/wishlist|price drop|উইশলিস্ট|দাম কম/i.test(q)) {
    return bn
      ? 'পছন্দের লিস্টিং হার্ট আইকনে ক্লিক করে সেভ রাখুন। সেলার দাম কমালে আপনাকে স্বয়ংক্রিয়ভাবে ইন-অ্যাপ ও ইমেইলে প্রাইস-ড্রপ নোটিফিকেশন পাঠানো হবে।'
      : 'Tap the heart icon on any listing to save it to your Wishlist. If the seller lowers the price, you automatically receive an in-app and email price-drop alert.';
  }

  if (/sell|seller|become|সেলার|বিক্রি/i.test(q)) {
    return bn
      ? 'সেলার হতে রেজিস্ট্রেশনে "Sell" নির্বাচন করুন অথবা /become-seller পেজে স্টোরের তথ্য ও NID দিয়ে আবেদন করুন। অ্যাডমিন অনুমোদন করলে লিস্টিং পোস্ট করতে পারবেন (প্রতিটি লিস্টিং মডারেশনের পর পাবলিশ হয়)।'
      : 'Select "Sell" during registration or apply via /become-seller with your store details and NID/document. Once approved by an admin, you can create listings (each listing goes through quick admin moderation before going live).';
  }

  if (/review|rating|রিভিউ|রেটিং/i.test(q)) {
    return bn
      ? `শুধুমাত্র ডেলিভার্ড অর্ডারের পর প্রতিটি অর্ডারে ১টি করে ভেরিফায়েড রিভিউ (১–৫ স্টার) দেওয়া যায়। বর্তমানে মোট ${stats.totalReviews}টি রিভিউ আছে (গড় ${stats.avgRating.toFixed(1)}/৫)।`
      : `Buyers can submit 1 verified review (1–5 stars) per delivered order. We currently have ${stats.totalReviews} verified reviews with a ${stats.avgRating.toFixed(1)}/5 average rating.`;
  }

  if (/how many|stats|total|কয়টি|কতগুলো|কতটা/i.test(q)) {
    return bn
      ? `এই মুহূর্তে Bechedaw.com-এ ${stats.categoryCount}টি ক্যাটাগরিতে ${stats.activeListings}টি অনুমোদিত পণ্য, ${stats.verifiedSellers} জন অনুমোদিত সেলার এবং ${stats.totalReviews}টি রিভিউ (গড় ${stats.avgRating.toFixed(1)}/৫) আছে।`
      : `Right now Bechedaw.com has ${stats.activeListings} approved live listings across ${stats.categoryCount} active categories, ${stats.verifiedSellers} approved sellers, and ${stats.totalReviews} verified reviews (${stats.avgRating.toFixed(1)}/5 avg).`;
  }

  if (/how|buy|work|কিভাবে|কীভাবে|কিনব/i.test(q)) {
    return bn
      ? 'Bechedaw.com-এ কেনার ধাপ: পণ্য খুঁজুন (/listings) -> Buy Now -> ইন-অ্যাপ Stripe কার্ড পেমেন্ট -> সেলার শিপ করবে -> ডেলিভারি কনফার্ম করুন -> PDF/POS রসিদ নিন ও রিভিউ দিন।'
      : 'Buying on Bechedaw.com: Browse approved listings (/listings) -> Buy Now -> pay via embedded Stripe card checkout -> seller ships -> confirm delivery -> grab your PDF or 48mm POS receipt and leave a review.';
  }

  const catNames = categories
    .slice(0, 4)
    .map((c) => c.name)
    .join(', ');
  return bn
    ? `এই শর্তে এই মুহূর্তে কোনো লাইভ পণ্য খুঁজে পাওয়া যায়নি। বাজেট বা শহর পরিবর্তন করে দেখুন, অথবা জনপ্রিয় বিভাগগুলো (${catNames}) ঘুরে দেখুন।`
    : `I couldn't find an exact live listing matching that right now. Try adjusting your budget or city, or ask me about payments, NID verification, POS/PDF receipts, selling, or support tickets!`;
}

router.post(
  '/chat',
  validateRequest(chatSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { message, history } = req.body as z.infer<typeof chatSchema>;

    // Fetch ONLY safe, public, admin-approved marketplace data + live stats
    const [categories, rawListings, activeListingsCount, verifiedSellers, reviewStats] = await Promise.all([
      CategoryModel.find({ isActive: true })
        .select('name slug description')
        .lean<{ name: string; slug: string; description?: string }[]>(),
      ListingModel.find({ status: { $in: ['approved', 'active'] } })
        .populate('categoryId', 'name slug')
        .sort({ isFeatured: -1, views: -1, createdAt: -1 })
        .limit(80)
        .lean(),
      ListingModel.countDocuments({ status: { $in: ['approved', 'active'] } }),
      UserModel.countDocuments({ role: 'seller', sellerStatus: 'approved', isBanned: { $ne: true } }),
      ReviewModel.aggregate([
        { $group: { _id: null, total: { $sum: 1 }, avg: { $avg: '$rating' } } },
      ]),
    ]);

    const liveStats = {
      activeListings: activeListingsCount,
      categoryCount: categories.length,
      verifiedSellers,
      totalReviews: reviewStats[0]?.total || 0,
      avgRating: reviewStats[0]?.avg ? Number(reviewStats[0].avg.toFixed(1)) : 5.0,
    };

    const safeListings: SafeListingForAI[] = rawListings.map((l) => {
      const cat = l.categoryId as unknown as { name?: string; slug?: string } | null;
      return {
        id: String(l._id),
        title: l.title,
        price: l.price,
        condition: l.condition,
        location: l.location,
        category: cat?.name || 'General',
        categorySlug: cat?.slug || '',
        description: l.description.slice(0, 180),
        image: Array.isArray(l.images) && l.images[0] ? l.images[0] : '',
        isFeatured: Boolean(l.isFeatured),
        views: l.views || 0,
      };
    });

    const listingById = new Map(safeListings.map((l) => [l.id, l]));

    // Rank top 30 listings most relevant to the user's message
    const rankedListings = [...safeListings]
      .sort((a, b) => scoreListingRelevance(b, message) - scoreListingRelevance(a, message))
      .slice(0, 30);

    const knowledgeBase = buildPlatformKnowledge(liveStats);

    const systemPrompt = `You are "Bechedaw Assistant", the official, friendly, expert AI shopping & platform guide for Bechedaw.com.

${knowledgeBase}

STRICT RESPONSE RULES:
1. MATCH THE USER'S LANGUAGE: If they write in Bangla (বাংলা), reply in natural Bangla. If they write in Banglish (Bengali in English letters), reply in clear friendly Banglish. If they write in English, reply in English.
2. NEVER invent, fabricate, or hallucinate listings, prices, locations, stock, or fake credentials/API keys.
3. ONLY recommend listings whose exact "id" exists in LIVE_LISTINGS below.
4. For general platform questions (how to pay, NID verification, POS/PDF receipts, becoming a seller, tracking a support ticket, refunds, live chat, wishlist price drops, site pages, live stats), answer accurately using the knowledge above — and leave recommendedListingIds empty [] unless the user also asked for products!
5. Be concise, warm, and scannable (2-4 short sentences max). Mention exact prices with BDT / ৳ when referencing products.
6. ALWAYS return valid JSON matching this exact schema (no markdown fences):
{
  "reply": "Your helpful answer in plain text",
  "recommendedListingIds": ["exact_id_1", "exact_id_2"],
  "suggestedCategories": ["Electronics"]
}

AVAILABLE_CATEGORIES:
${JSON.stringify(categories.map((c) => ({ name: c.name, slug: c.slug, description: c.description })))}

LIVE_LISTINGS:
${JSON.stringify(rankedListings.map(({ image: _img, categorySlug: _slug, ...rest }) => rest))}`;

    // Try Google Gemini API on server
    if (env.GEMINI_API_KEY && !env.GEMINI_API_KEY.startsWith('your_')) {
      try {
        const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
        const conversationLines = history
          .map((h) => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.content}`)
          .join('\n');

        const promptText = conversationLines
          ? `${conversationLines}\nUser: ${message}`
          : `User: ${message}`;

        const response = await ai.models.generateContent({
          model: env.GEMINI_MODEL,
          contents: promptText,
          config: {
            systemInstruction: systemPrompt,
            responseMimeType: 'application/json',
            temperature: 0.3,
          },
        });

        const rawText = (response.text || '').trim();
        const cleanedJson = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
        const parsed = JSON.parse(cleanedJson) as {
          reply?: string;
          recommendedListingIds?: string[];
          suggestedCategories?: string[];
        };

        // Strictly validate recommended IDs against real MongoDB listings (zero hallucination guarantee)
        const verifiedListings = (parsed.recommendedListingIds || [])
          .map((id) => listingById.get(String(id)))
          .filter((item): item is SafeListingForAI => Boolean(item))
          .slice(0, 4);

        return res.status(200).json({
          success: true,
          data: {
            reply:
              parsed.reply ||
              'Here is what I found in our verified Bechedaw.com marketplace listings.',
            recommendations: verifiedListings,
            suggestedCategories: Array.isArray(parsed.suggestedCategories)
              ? parsed.suggestedCategories.slice(0, 4)
              : [],
            poweredBy: 'gemini',
          },
        });
      } catch (err) {
        console.error('[Bechedaw AI Gemini Error — Falling back to DB search]', err);
      }
    }

    // Graceful bilingual deterministic fallback grounded strictly in live DB + site knowledge
    const matched = rankedListings.filter((item) => scoreListingRelevance(item, message) > 0).slice(0, 3);
    const fallbackReply = buildSmartFallbackReply(message, matched, categories, liveStats);

    return res.status(200).json({
      success: true,
      data: {
        reply: fallbackReply,
        recommendations: matched,
        suggestedCategories: categories.slice(0, 4).map((c) => c.name),
        poweredBy: 'marketplace-search',
      },
    });
  }),
);

export const aiRoutes = router;
