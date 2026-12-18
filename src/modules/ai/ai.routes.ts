import { Request, Response, Router } from 'express';
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { env } from '../../config/env.js';
import { ListingModel } from '../listings/listing.model.js';
import { CategoryModel } from '../categories/category.model.js';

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
  description: string;
  image: string;
  isFeatured: boolean;
  views: number;
}

function parseBudgetConstraint(text: string): { maxPrice?: number; minPrice?: number } {
  const cleaned = text.replace(/,/g, '').toLowerCase();
  const underMatch = cleaned.match(/(?:under|below|less than|max|within|budget)\s*(?:bdt|tk|৳)?\s*(\d{3,7})/);
  const overMatch = cleaned.match(/(?:over|above|min|more than)\s*(?:bdt|tk|৳)?\s*(\d{3,7})/);
  return {
    ...(underMatch ? { maxPrice: Number(underMatch[1]) } : {}),
    ...(overMatch ? { minPrice: Number(overMatch[1]) } : {}),
  };
}

function scoreListingRelevance(item: SafeListingForAI, query: string): number {
  const q = query.toLowerCase();
  const tokens = q.split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
  const haystack = `${item.title} ${item.description} ${item.category} ${item.location} ${item.condition}`.toLowerCase();

  let score = 0;
  for (const t of tokens) {
    if (item.title.toLowerCase().includes(t)) score += 5;
    else if (item.category.toLowerCase().includes(t)) score += 4;
    else if (item.location.toLowerCase().includes(t)) score += 4;
    else if (haystack.includes(t)) score += 2;
  }

  const { maxPrice, minPrice } = parseBudgetConstraint(query);
  if (maxPrice !== undefined) {
    score += item.price <= maxPrice ? 6 : -10;
  }
  if (minPrice !== undefined) {
    score += item.price >= minPrice ? 4 : -6;
  }
  return score;
}

router.post(
  '/chat',
  validateRequest(chatSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { message, history } = req.body as z.infer<typeof chatSchema>;

    // Fetch ONLY safe, public, admin-approved marketplace data
    const [categories, rawListings] = await Promise.all([
      CategoryModel.find({ isActive: true }).select('name slug description').lean(),
      ListingModel.find({ status: { $in: ['approved', 'active'] } })
        .populate('categoryId', 'name slug')
        .sort({ isFeatured: -1, views: -1, createdAt: -1 })
        .limit(60)
        .lean(),
    ]);

    const safeListings: SafeListingForAI[] = rawListings.map((l) => {
      const cat = l.categoryId as unknown as { name?: string } | null;
      return {
        id: String(l._id),
        title: l.title,
        price: l.price,
        condition: l.condition,
        location: l.location,
        category: cat?.name || 'General',
        description: l.description.slice(0, 180),
        image: Array.isArray(l.images) && l.images[0] ? l.images[0] : '',
        isFeatured: Boolean(l.isFeatured),
        views: l.views || 0,
      };
    });

    const listingById = new Map(safeListings.map((l) => [l.id, l]));

    // Rank top 25 listings most relevant to the user's message
    const rankedListings = [...safeListings]
      .sort((a, b) => scoreListingRelevance(b, message) - scoreListingRelevance(a, message))
      .slice(0, 25);

    const systemPrompt = `You are "Bechedaw Assistant", the official AI shopping assistant for Bechedaw.com — a verified pre-owned community buy & sell marketplace in Bangladesh (currency: BDT / ৳).

STRICT RULES:
1. NEVER invent, fabricate, or hallucinate listings, prices, locations, or stock availability.
2. ONLY recommend items whose exact "id" exists inside LIVE_LISTINGS below.
3. If no listing matches the buyer's request, state that honestly and suggest relevant categories from AVAILABLE_CATEGORIES or adjusting budget/location.
4. Answer platform FAQs accurately:
   - Buying: Browse approved listings -> View Details -> Buy Now -> Pay via Stripe or SSLCommerz -> Seller ships -> Buyer confirms delivery -> Buyer leaves 1 review per delivered order.
   - Selling: Register as Seller or apply on "Become a Seller" with business details & NID -> Admin approves -> Create listings -> Admin moderates & approves -> Receive orders & ship.
   - Conditions: new, like-new, used, refurbished.
   - Safety: All sellers are admin-verified, all listings are moderated, payments are server-verified, and real-time in-app chat is available on listings.
5. Keep replies concise, warm, practical, and easy to scan (2-4 short sentences).
6. ALWAYS return valid JSON matching this exact schema (no markdown fences):
{
  "reply": "Your helpful answer in plain text",
  "recommendedListingIds": ["exact_id_1", "exact_id_2"],
  "suggestedCategories": ["Electronics"]
}

AVAILABLE_CATEGORIES:
${JSON.stringify(categories.map((c) => ({ name: c.name, slug: c.slug })))}

LIVE_LISTINGS:
${JSON.stringify(rankedListings.map(({ image: _img, ...rest }) => rest))}`;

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

    // Graceful deterministic fallback grounded strictly in live MongoDB listings
    const matched = rankedListings.filter((item) => scoreListingRelevance(item, message) > 0).slice(0, 3);
    const isFaq = /how|sell|buy|pay|stripe|sslcommerz|review|safe|refund|verify|seller/i.test(message);

    let fallbackReply = '';
    if (matched.length > 0) {
      fallbackReply = `I found ${matched.length} verified listing(s) in our live marketplace matching your request. Click any card below to inspect details, condition, or chat with the seller.`;
    } else if (isFaq) {
      fallbackReply =
        'On Bechedaw.com, every seller is verified by admins and every listing is moderated before publishing. Buyers pay securely via Stripe or SSLCommerz, confirm delivery once received, and can then leave a verified seller review.';
    } else {
      fallbackReply =
        'I could not find an exact live listing matching those criteria right now. Try adjusting your budget or location, or browse our active categories below.';
    }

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
