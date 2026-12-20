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
  currentPath: z.string().max(200).optional(),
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

interface AiSuggestedLink {
  label: string;
  href: string;
}

interface SiteRouteDef {
  href: string;
  labelEn: string;
  labelBn: string;
  keywords: RegExp;
}

const SITE_ROUTE_DEFS: SiteRouteDef[] = [
  { href: '/dashboard/admin/support', labelEn: 'Support Inbox', labelBn: 'সাপোর্ট ইনবক্স', keywords: /admin\s*support|support\s*inbox|সাপোর্ট\s*ইনবক্স/i },
  { href: '/dashboard/admin/transactions', labelEn: 'Admin Transactions', labelBn: 'অ্যাডমিন লেনদেন', keywords: /admin\s*transaction|transactions?\s*page|লেনদেন\s*পেজ/i },
  { href: '/dashboard/admin/orders', labelEn: 'Manage Orders', labelBn: 'অর্ডার ম্যানেজমেন্ট', keywords: /admin\s*order|manage\s*order|refund\s*request/i },
  { href: '/dashboard/admin/sellers', labelEn: 'Manage Sellers', labelBn: 'সেলার ম্যানেজমেন্ট', keywords: /admin\s*seller|manage\s*seller|seller\s*application/i },
  { href: '/dashboard/admin/listings', labelEn: 'Manage Listings', labelBn: 'লিস্টিং ম্যানেজমেন্ট', keywords: /admin\s*listing|manage\s*listing/i },
  { href: '/dashboard/admin/categories', labelEn: 'Manage Categories', labelBn: 'ক্যাটাগরি ম্যানেজমেন্ট', keywords: /admin\s*categor|manage\s*categor/i },
  { href: '/dashboard/admin/reviews', labelEn: 'Manage Reviews', labelBn: 'রিভিউ ম্যানেজমেন্ট', keywords: /admin\s*review|manage\s*review/i },
  { href: '/dashboard/admin/users', labelEn: 'Manage Users', labelBn: 'ইউজার ম্যানেজমেন্ট', keywords: /admin\s*user|manage\s*user|nid\s*request/i },
  { href: '/dashboard/admin', labelEn: 'Admin Dashboard', labelBn: 'অ্যাডমিন ড্যাশবোর্ড', keywords: /admin\s*dashboard|admin\s*panel|অ্যাডমিন\s*ড্যাশবোর্ড|অ্যাডমিন\s*প্যানেল/i },

  { href: '/dashboard/seller/listings/create', labelEn: 'Create Listing', labelBn: 'নতুন লিস্টিং তৈরি', keywords: /create\s*listing|post\s*(?:a\s*)?(?:listing|product|ad|item)|add\s*(?:a\s*)?(?:listing|product)|sell\s*(?:an?\s*)?item|নতুন\s*লিস্টিং|পোস্ট\s*কর|বিজ্ঞাপন\s*দাও/i },
  { href: '/dashboard/seller/listings', labelEn: 'My Listings', labelBn: 'আমার লিস্টিং', keywords: /my\s*listing|seller\s*listing|আমার\s*লিস্টিং/i },
  { href: '/dashboard/seller/sales', labelEn: 'My Sales', labelBn: 'আমার বিক্রি', keywords: /my\s*sales?|seller\s*sales?|sales?\s*page|আমার\s*বিক্রি|সেলস/i },
  { href: '/dashboard/seller/purchases', labelEn: 'My Purchases', labelBn: 'আমার কেনাকাটা', keywords: /my\s*purchase|seller\s*purchase|আমার\s*কেনাকাটা/i },
  { href: '/dashboard/seller/profile', labelEn: 'Seller Profile & NID', labelBn: 'সেলার প্রোফাইল ও NID', keywords: /seller\s*profile|shop\s*profile|store\s*setting|সেলার\s*প্রোফাইল/i },
  { href: '/dashboard/seller', labelEn: 'Seller Dashboard', labelBn: 'সেলার ড্যাশবোর্ড', keywords: /seller\s*dashboard|seller\s*panel|সেলার\s*ড্যাশবোর্ড|সেলার\s*প্যানেল/i },

  { href: '/dashboard/user/orders', labelEn: 'My Orders', labelBn: 'আমার অর্ডার', keywords: /my\s*orders?|order\s*history|orders?\s*page|আমার\s*অর্ডার|অর্ডার\s*পেজ|অর্ডারগুলো/i },
  { href: '/dashboard/user/wishlist', labelEn: 'My Wishlist', labelBn: 'আমার উইশলিস্ট', keywords: /wishlist|saved\s*items?|favorites?|favourites?|উইশলিস্ট|সেভ\s*করা|পছন্দের\s*তালিকা/i },
  { href: '/dashboard/user/reviews', labelEn: 'My Reviews', labelBn: 'আমার রিভিউ', keywords: /my\s*reviews?|আমার\s*রিভিউ/i },
  { href: '/dashboard/user/support', labelEn: 'My Support Tickets', labelBn: 'আমার সাপোর্ট টিকেট', keywords: /my\s*tickets?|my\s*support|ticket\s*repl|আমার\s*টিকেট|রিপ্লাই\s*দেখ/i },
  { href: '/dashboard/user/profile', labelEn: 'Profile & NID Verification', labelBn: 'প্রোফাইল ও NID ভেরিফিকেশন', keywords: /profile\s*setting|my\s*profile|nid\s*verif|verify\s*(?:my\s*)?(?:account|nid|identity)|account\s*setting|প্রোফাইল|ভেরিফিকেশন\s*পেজ|ভেরিফাই\s*কর/i },
  { href: '/dashboard/user', labelEn: 'Buyer Dashboard', labelBn: 'বায়ার ড্যাশবোর্ড', keywords: /user\s*dashboard|buyer\s*dashboard|my\s*dashboard|dashboard\s*e|ড্যাশবোর্ড/i },

  { href: '/dashboard/messages', labelEn: 'Live Messages', labelBn: 'লাইভ মেসেজ', keywords: /messages?\s*page|inbox|my\s*chats?|live\s*chat|মেসেজ\s*পেজ|ইনবক্স|চ্যাট\s*পেজ|মেসেজগুলো/i },
  { href: '/promote', labelEn: 'Promote Your Brand', labelBn: 'ব্র্যান্ড প্রমোট করুন', keywords: /promote|brand\s*marquee|marquee|brand\s*subscription|ব্র্যান্ড\s*প্রমোট|মার্কি|প্রমোশন/i },
  { href: '/become-seller', labelEn: 'Become a Seller', labelBn: 'সেলার হোন', keywords: /become\s*(?:a\s*)?seller|start\s*selling|seller\s*apply|apply\s*(?:for|as)\s*seller|সেলার\s*হতে|সেলার\s*আবেদন/i },
  { href: '/contact', labelEn: 'Contact & Track Ticket', labelBn: 'যোগাযোগ ও টিকেট ট্র্যাক', keywords: /contact\s*(?:us|page)?|support\s*page|help\s*page|track\s*ticket|যোগাযোগ|সাপোর্ট\s*পেজ|টিকেট\s*ট্র্যাক/i },
  { href: '/about', labelEn: 'About Us', labelBn: 'আমাদের সম্পর্কে', keywords: /about\s*(?:us|page|bechedaw)?|আমাদের\s*সম্পর্কে|অ্যাবাউট/i },
  { href: '/terms', labelEn: 'Terms & Conditions', labelBn: 'শর্তাবলী', keywords: /terms|condition|policy|privacy|শর্তাবলী|নিয়মাবলী|পলিসি/i },
  { href: '/categories', labelEn: 'All Categories', labelBn: 'সকল ক্যাটাগরি', keywords: /all\s*categor|categories\s*page|category\s*page|ক্যাটাগরি\s*পেজ|সব\s*ক্যাটাগরি/i },
  { href: '/listings', labelEn: 'Browse Listings', labelBn: 'সব পণ্য দেখুন', keywords: /browse\s*(?:listings?|products?|page)?|all\s*listings?|all\s*products?|marketplace|ব্রাউজ|সব\s*পণ্য|লিস্টিং\s*পেজ/i },
  { href: '/login', labelEn: 'Sign In', labelBn: 'লগইন পেজ', keywords: /log\s*in|sign\s*in|লগইন|সাইন\s*ইন/i },
  { href: '/register', labelEn: 'Create Account', labelBn: 'রেজিস্টার পেজ', keywords: /register|sign\s*up|create\s*account|new\s*account|রেজিস্টার|সাইন\s*আপ|অ্যাকাউন্ট\s*খুল/i },
  { href: '/', labelEn: 'Home Page', labelBn: 'হোম পেজ', keywords: /home\s*page|main\s*page|go\s*home|হোম\s*পেজ|মূল\s*পাতা|\bhome\b/i },
];

const STATIC_ROUTE_SET = new Set(SITE_ROUTE_DEFS.map((r) => r.href));

const ROUTE_LABEL_BY_HREF = new Map(SITE_ROUTE_DEFS.map((r) => [r.href, r]));

function validateInternalHref(
  rawHref: string | null | undefined,
  validCategorySlugs: Set<string>,
  validListingIds: Set<string>,
): string | null {
  if (!rawHref || typeof rawHref !== 'string') return null;
  const trimmed = rawHref.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;

  const [basePath, queryString] = trimmed.split('?');
  const normalizedBase = basePath.length > 1 ? basePath.replace(/\/+$/, '') : basePath;

  if (STATIC_ROUTE_SET.has(normalizedBase)) {
    if (queryString && normalizedBase === '/listings') {
      return `/listings?${queryString.slice(0, 160)}`;
    }
    return normalizedBase;
  }

  const catMatch = normalizedBase.match(/^\/categories\/([a-z0-9-]+)$/i);
  if (catMatch && validCategorySlugs.has(catMatch[1].toLowerCase())) {
    return `/categories/${catMatch[1].toLowerCase()}`;
  }

  const listingMatch = normalizedBase.match(/^\/listings\/([a-f0-9]{24})$/i);
  if (listingMatch && validListingIds.has(listingMatch[1])) {
    return `/listings/${listingMatch[1]}`;
  }

  return null;
}

function getRouteLabel(href: string, bn: boolean, categories: { name: string; slug: string }[]): string {
  const staticDef = ROUTE_LABEL_BY_HREF.get(href);
  if (staticDef) return bn ? staticDef.labelBn : staticDef.labelEn;

  const catMatch = href.match(/^\/categories\/([a-z0-9-]+)$/i);
  if (catMatch) {
    const cat = categories.find((c) => c.slug.toLowerCase() === catMatch[1].toLowerCase());
    return cat ? (bn ? `${cat.name} বিভাগ` : `${cat.name}`) : bn ? 'ক্যাটাগরি' : 'Category';
  }
  if (href.startsWith('/listings?')) {
    return bn ? 'ফিল্টার করা পণ্য দেখুন' : 'Browse filtered listings';
  }
  if (href.startsWith('/listings/')) {
    return bn ? 'পণ্যের বিস্তারিত দেখুন' : 'View listing details';
  }
  return bn ? 'পেজ খুলুন' : 'Open page';
}

function isExplicitNavigateRequest(text: string): boolean {
  const lower = text.toLowerCase();
  // Pure link/info requests should show clickable link chips WITHOUT force-redirecting
  const asksOnlyForLink = /\b(link\s*(?:dao|dew|din|please|plz)?|url|where\s+is|how\s+(?:to|do)|kivabe|kothay|koi\s+pabo)\b|লিংক|কোথায়|কিভাবে|কীভাবে/i.test(lower);
  const explicitGo = /\b(take\s+me|go\s+to|navigate\s+to|bring\s+me|open\s+(?:the\s+)?|niye\s*j(?:ao|aw|an|a|abe|aba|en)|nia\s*j(?:ao|aw|an)|niye\s*cholo|chole\s*j(?:ao|ai|abo)|khol(?:o|en|un)|khu(?:lo|len|lun)|ja(?:bo|ite\s*chai|te\s*chai))\b|নিয়ে\s*(?:যাও|যান|চল|চলো)|খোল(?:ো|েন)|খুলুন|যাব(?:ো)?|যেতে\s*চাই/i.test(lower);
  if (explicitGo) return true;
  if (asksOnlyForLink) return false;
  return false;
}

function detectRouteIntent(
  message: string,
  categories: { name: string; slug: string }[],
  matchedListings: SafeListingForAI[],
  currentPath?: string,
): { suggestedLinks: AiSuggestedLink[]; navigateTo: string | null } {
  const bn = detectBangla(message);
  const lower = message.toLowerCase();
  const explicitNav = isExplicitNavigateRequest(message);
  const links: AiSuggestedLink[] = [];
  const seen = new Set<string>();

  const pushLink = (href: string, label?: string) => {
    if (seen.has(href)) return;
    seen.add(href);
    links.push({ href, label: label || getRouteLabel(href, bn, categories) });
  };

  // 1. Check specific category navigation requests first (e.g. "electronics category e niye jao")
  for (const cat of categories) {
    const slugRx = new RegExp(`\\b${cat.slug.replace(/-/g, '[-\\s]?')}\\b`, 'i');
    const nameRx = new RegExp(`\\b${cat.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (slugRx.test(lower) || nameRx.test(lower)) {
      if (/categor|বিভাগ|page|পেজ|browse|দেখাও|নিয়ে|niye|go\s+to|take\s+me|open/i.test(lower)) {
        pushLink(`/categories/${cat.slug}`, bn ? `${cat.name} বিভাগ` : `${cat.name}`);
      }
    }
  }

  // 2. Match exact static site routes (ordered from most specific to most general!)
  for (const def of SITE_ROUTE_DEFS) {
    if (def.keywords.test(message)) {
      // Avoid matching generic "home" when user asks about "Home Appliances"
      if (def.href === '/' && /home\s*appliance/i.test(lower)) continue;
      pushLink(def.href, bn ? def.labelBn : def.labelEn);
      if (links.length >= 3) break;
    }
  }

  // 3. Add contextual links for FAQ keywords even if user didn't say "page"
  if (/nid|verify|verification|seal|ভেরিফাই|এনআইডি/i.test(lower)) {
    pushLink('/dashboard/user/profile', bn ? 'প্রোফাইল ও NID ভেরিফিকেশন' : 'Profile & NID Verification');
    pushLink('/become-seller', bn ? 'সেলার আবেদন' : 'Become a Seller');
  }
  if (/ticket|track|support|contact|টিকেট|সাপোর্ট|যোগাযোগ/i.test(lower)) {
    pushLink('/contact', bn ? 'যোগাযোগ ও টিকেট ট্র্যাক' : 'Contact & Track Ticket');
    pushLink('/dashboard/user/support', bn ? 'আমার সাপোর্ট টিকেট' : 'My Support Tickets');
  }
  if (/receipt|pos|invoice|refund|order|রসিদ|রিফান্ড|অর্ডার/i.test(lower)) {
    pushLink('/dashboard/user/orders', bn ? 'আমার অর্ডার ও রসিদ' : 'My Orders & Receipts');
  }
  if (/wishlist|price\s*drop|উইশলিস্ট/i.test(lower)) {
    pushLink('/dashboard/user/wishlist', bn ? 'আমার উইশলিস্ট' : 'My Wishlist');
  }
  if (/chat|message|মেসেজ|চ্যাট/i.test(lower)) {
    pushLink('/dashboard/messages', bn ? 'লাইভ মেসেজ' : 'Live Messages');
  }
  if (/sell|seller|listing|সেলার|বিক্রি/i.test(lower) && !seen.has('/become-seller')) {
    pushLink('/become-seller', bn ? 'সেলার হোন' : 'Become a Seller');
  }
  if (matchedListings.length > 0 && links.length === 0 && !seen.has('/listings')) {
    const { maxPrice, minPrice } = parseBudgetConstraint(message);
    const params = new URLSearchParams();
    if (maxPrice !== undefined && Number.isFinite(maxPrice)) params.set('maxPrice', String(maxPrice));
    if (minPrice !== undefined && Number.isFinite(minPrice)) params.set('minPrice', String(minPrice));
    const qs = params.toString();
    pushLink(
      qs ? `/listings?${qs}` : '/listings',
      bn ? 'সব মিলানো পণ্য দেখুন' : 'Browse matching listings',
    );
  }

  let navigateTo: string | null = null;
  if (explicitNav && links.length > 0) {
    const candidate = links[0].href;
    // Don't re-navigate to the exact page the user is already viewing
    if (!currentPath || candidate !== currentPath) {
      navigateTo = candidate;
    }
  }

  return { suggestedLinks: links.slice(0, 3), navigateTo };
}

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
    'page', 'take', 'niye', 'jao', 'jaw', 'kholo', 'link', 'dao', 'dew', 'open',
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
- Promote Your Brand (/promote) — Approved sellers buy 1-day (৳199), 7-day (৳799), or 30-day (৳2,499) homepage marquee brand promotion subscriptions via embedded Stripe checkout. Clicking a promoted brand in the homepage marquee opens that seller's public shop page (/users/<sellerId>) with all their listings.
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
   - Direct Admin <-> Seller messaging (/dashboard/messages): Sellers can click "Message Admin" for help, and Admins can click "Message Seller" (or the Message button in Manage Sellers) to reach any seller directly. Admin real names, emails, and photos stay strictly hidden as anonymous ordered aliases ("Admin 1", "Admin 2", etc.).
   - Automated in-app + SMTP email notifications for order confirmations, payment success, shipments, listing approvals/rejections, seller approvals/rejections, NID verification decisions, price drops, brand promotions, and support replies.
   - Brand Promotion subscriptions (/promote) include exact auto-expiration timers, live countdown pills, and downloadable A4 PDF + 48mm thermal POS receipts in Seller My Purchases (/dashboard/seller/purchases) and Admin Transactions (/dashboard/admin/transactions).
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
    const { message, history, currentPath } = req.body as z.infer<typeof chatSchema>;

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
    const validListingIds = new Set(safeListings.map((l) => l.id));
    const validCategorySlugs = new Set(categories.map((c) => c.slug.toLowerCase()));
    const bnUser = detectBangla(message);

    // Rank top 30 listings most relevant to the user's message
    const rankedListings = [...safeListings]
      .sort((a, b) => scoreListingRelevance(b, message) - scoreListingRelevance(a, message))
      .slice(0, 30);

    const matchedHeuristic = rankedListings
      .filter((item) => scoreListingRelevance(item, message) >= 4)
      .slice(0, 3);
    const heuristicNav = detectRouteIntent(message, categories, matchedHeuristic, currentPath);

    const knowledgeBase = buildPlatformKnowledge(liveStats);
    const allowedRoutesList = SITE_ROUTE_DEFS.map((r) => `${r.href} (${r.labelEn})`).join(', ');

    const systemPrompt = `You are "Bechedaw Assistant", the official, friendly, expert AI shopping, platform guide & navigation copilot for Bechedaw.com.

${knowledgeBase}

USER CURRENT PAGE: ${currentPath || '/'}
ALLOWED_NAV_ROUTES: ${allowedRoutesList}
Also allowed: /categories/<exact_category_slug>, /listings/<exact_listing_id>, and /listings?search=...&maxPrice=...&location=...

STRICT RESPONSE RULES:
1. MATCH THE USER'S SCRIPT & LANGUAGE: If they typed Bengali Unicode script (বাংলা), reply in Bangla script. If they typed Banglish in English/Latin letters (like "niye jao", "link dao", "kivabe korbo"), reply in English/Latin letters (friendly Banglish or English) — do NOT switch to Bengali script! If they typed English, reply in English.
2. NEVER invent, fabricate, or hallucinate listings, prices, locations, stock, URLs, or fake credentials/API keys.
3. ONLY recommend listings whose exact "id" exists in LIVE_LISTINGS below.
4. ALWAYS include 1-3 helpful clickable "suggestedLinks" (label + exact internal href from ALLOWED_NAV_ROUTES or valid category/listing routes) whenever a page link is relevant!
5. NAVIGATION ("navigateTo"):
   - Set "navigateTo" to the EXACT internal href ONLY when the user explicitly asks to go to, take them to, open, or visit a page (examples: "take me to contact page", "contact page e niye jao", "go to my orders", "browse page kholo", "login page e jabo", "অর্ডার পেজে নিয়ে যাও").
   - If they only ask for a link or information ("give me the link", "how does NID work?", "where is wishlist?"), set "navigateTo": null and provide the clickable "suggestedLinks" buttons instead!
   - If USER CURRENT PAGE already equals the destination (${currentPath || '/'}), set "navigateTo": null and kindly say you're already on that page (never say "taking you there now").
6. For general platform questions, leave recommendedListingIds empty [] unless the user also asked for products.
7. Be concise, warm, and scannable (2-3 short sentences max). When navigating, confirm briefly (e.g., "Sure, taking you to My Orders now!" / "অবশ্যই, আপনাকে Contact পেজে নিয়ে যাচ্ছি!").
8. ALWAYS return valid JSON matching this exact schema (no markdown fences):
{
  "reply": "Your helpful answer in plain text",
  "recommendedListingIds": ["exact_id_1"],
  "suggestedCategories": ["Electronics"],
  "suggestedLinks": [{ "label": "Contact & Support", "href": "/contact" }],
  "navigateTo": "/contact"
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
          suggestedLinks?: Array<{ label?: string; href?: string }>;
          navigateTo?: string | null;
        };

        // Strictly validate recommended IDs against real MongoDB listings (zero hallucination guarantee)
        const verifiedListings = (parsed.recommendedListingIds || [])
          .map((id) => listingById.get(String(id)))
          .filter((item): item is SafeListingForAI => Boolean(item))
          .slice(0, 4);

        // Strictly validate internal links against allowlist (zero open redirects / fake routes)
        const verifiedLinks: AiSuggestedLink[] = [];
        const seenLinks = new Set<string>();
        for (const link of Array.isArray(parsed.suggestedLinks) ? parsed.suggestedLinks : []) {
          const safeHref = validateInternalHref(link?.href, validCategorySlugs, validListingIds);
          if (!safeHref || seenLinks.has(safeHref)) continue;
          seenLinks.add(safeHref);
          verifiedLinks.push({
            href: safeHref,
            label:
              (typeof link?.label === 'string' && link.label.trim().slice(0, 48)) ||
              getRouteLabel(safeHref, bnUser, categories),
          });
          if (verifiedLinks.length >= 3) break;
        }
        // Supplement with heuristic contextual links if Gemini returned none
        for (const hl of heuristicNav.suggestedLinks) {
          if (verifiedLinks.length >= 3) break;
          if (!seenLinks.has(hl.href)) {
            seenLinks.add(hl.href);
            verifiedLinks.push(hl);
          }
        }

        // Validate navigateTo strictly — honor explicit navigation intent reliably
        let safeNavigateTo = validateInternalHref(
          parsed.navigateTo,
          validCategorySlugs,
          validListingIds,
        );
        if (!safeNavigateTo && isExplicitNavigateRequest(message)) {
          safeNavigateTo = heuristicNav.navigateTo || (verifiedLinks[0]?.href ?? null);
        }
        if (safeNavigateTo && currentPath && safeNavigateTo === currentPath) {
          safeNavigateTo = null;
        }
        // Make sure the navigateTo target is also present as a clickable link chip
        if (safeNavigateTo && !seenLinks.has(safeNavigateTo)) {
          verifiedLinks.unshift({
            href: safeNavigateTo,
            label: getRouteLabel(safeNavigateTo, bnUser, categories),
          });
        }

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
            suggestedLinks: verifiedLinks.slice(0, 3),
            navigateTo: safeNavigateTo,
            navigateLabel: safeNavigateTo
              ? getRouteLabel(safeNavigateTo, bnUser, categories)
              : null,
            poweredBy: 'gemini',
          },
        });
      } catch (err) {
        console.error('[Bechedaw AI Gemini Error — Falling back to DB search]', err);
      }
    }

    // Graceful bilingual deterministic fallback grounded strictly in live DB + site knowledge
    const fallbackReply = heuristicNav.navigateTo
      ? bnUser
        ? `অবশ্যই! আপনাকে ${getRouteLabel(heuristicNav.navigateTo, true, categories)} পেজে নিয়ে যাচ্ছি। নিচের লিংকেও ক্লিক করতে পারেন।`
        : `Sure! Taking you to ${getRouteLabel(heuristicNav.navigateTo, false, categories)} now. You can also tap the button below anytime.`
      : buildSmartFallbackReply(message, matchedHeuristic, categories, liveStats);

    return res.status(200).json({
      success: true,
      data: {
        reply: fallbackReply,
        recommendations: matchedHeuristic,
        suggestedCategories: categories.slice(0, 4).map((c) => c.name),
        suggestedLinks: heuristicNav.suggestedLinks,
        navigateTo: heuristicNav.navigateTo,
        navigateLabel: heuristicNav.navigateTo
          ? getRouteLabel(heuristicNav.navigateTo, bnUser, categories)
          : null,
        poweredBy: 'marketplace-search',
      },
    });
  }),
);

export const aiRoutes = router;
