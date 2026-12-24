import { Request, Response, Router } from 'express';
import crypto from 'node:crypto';
import Stripe from 'stripe';
import mongoose from 'mongoose';
import { z } from 'zod';
import { requireApprovedSeller, requireAuth, requireRole } from '../../middlewares/auth.middleware.js';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/appError.js';
import { getCache, invalidateCachePrefix, setCache } from '../../utils/cache.js';
import { createNotification } from '../notifications/notification.service.js';
import { streamBrandPromoReceiptPdf } from '../orders/receipt.service.js';
import { getSslCommerz, isSslValidationTrusted } from '../payments/payment.routes.js';
import { BrandPromoPlanKey, BrandPromotionModel } from './brandPromotion.model.js';

function requireSslDemoMode() {
  if (!env.SSLCZ_DEMO_MODE) {
    throw new AppError(403, 'Simulated SSLCommerz checkout is disabled. Please pay with Stripe.');
  }
}

const router = Router();
const stripe = env.STRIPE_SECRET_KEY ? new Stripe(env.STRIPE_SECRET_KEY) : null;

export interface BrandPromoPlanDef {
  key: BrandPromoPlanKey;
  durationDays: 1 | 7 | 30;
  amount: number;
  nameEn: string;
  nameBn: string;
  badgeEn: string;
  badgeBn: string;
  descEn: string;
  descBn: string;
  perDay: number;
  featuresEn: string[];
  featuresBn: string[];
  highlighted: boolean;
}

export const BRAND_PROMO_PLANS: Record<BrandPromoPlanKey, BrandPromoPlanDef> = {
  '1d': {
    key: '1d',
    durationDays: 1,
    amount: 199,
    perDay: 199,
    nameEn: '1 Day Spotlight',
    nameBn: '১ দিন স্পটলাইট',
    badgeEn: 'Quick Boost',
    badgeBn: 'দ্রুত বুস্ট',
    descEn: 'Perfect for flash drops, weekend clearance, or newly approved listings.',
    descBn: 'ফ্ল্যাশ সেল বা নতুন লিস্টিং দ্রুত সবার নজরে আনার জন্য সেরা।',
    featuresEn: [
      '24 hours live on homepage marquee',
      'Direct click-through to your shop page',
      'Verified gold dot if NID-verified',
    ],
    featuresBn: [
      '২৪ ঘণ্টা হোমপেজ মার্কিতে লাইভ থাকবে',
      'ক্লিক করলেই আপনার শপের সব পণ্য দেখাবে',
      'NID ভেরিফায়েড হলে গোল্ডেন ব্যাজ ডট',
    ],
    highlighted: false,
  },
  '7d': {
    key: '7d',
    durationDays: 7,
    amount: 799,
    perDay: 114,
    nameEn: '7 Days Growth',
    nameBn: '৭ দিন গ্রোথ',
    badgeEn: 'Most Popular',
    badgeBn: 'সবচেয়ে জনপ্রিয়',
    descEn: 'Sustained homepage presence to build trust and drive repeat shop visits.',
    descBn: 'সপ্তাহজুড়ে হোমপেজে থেকে বেশি ক্রেতার আস্থা ও অর্ডার বাড়ান।',
    featuresEn: [
      '7 full days rotating on homepage marquee',
      'Saves 43% per day vs 1-day plan',
      'Direct click-through to your shop page',
      'Auto-stacks if you renew early',
    ],
    featuresBn: [
      '৭ দিন টানা হোমপেজ মার্কিতে প্রদর্শিত হবে',
      '১ দিনের প্ল্যানের তুলনায় দৈনিক ৪৩% সাশ্রয়',
      'ক্লিক করলেই আপনার শপের সব পণ্য দেখাবে',
      'আগে রিনিউ করলে মেয়াদ স্বয়ংক্রিয়ভাবে যোগ হবে',
    ],
    highlighted: true,
  },
  '30d': {
    key: '30d',
    durationDays: 30,
    amount: 2499,
    perDay: 83,
    nameEn: '30 Days Partner',
    nameBn: '৩০ দিন পার্টনার',
    badgeEn: 'Best Value',
    badgeBn: 'সেরা সাশ্রয়',
    descEn: 'Maximum brand recall for active shops turning over inventory every week.',
    descBn: 'নিয়মিত বিক্রেতাদের জন্য মাসজুড়ে সর্বোচ্চ ব্র্যান্ড ভিজিবিলিটি।',
    featuresEn: [
      '30 full days pinned in marquee rotation',
      'Saves 58% per day vs 1-day plan',
      'Direct click-through to your shop page',
      'Auto-stacks if you renew early',
    ],
    featuresBn: [
      '৩০ দিন টানা হোমপেজ মার্কিতে প্রদর্শিত হবে',
      '১ দিনের প্ল্যানের তুলনায় দৈনিক ৫৮% সাশ্রয়',
      'ক্লিক করলেই আপনার শপের সব পণ্য দেখাবে',
      'আগে রিনিউ করলে মেয়াদ স্বয়ংক্রিয়ভাবে যোগ হবে',
    ],
    highlighted: false,
  },
};

const createIntentSchema = z.object({
  planKey: z.enum(['1d', '7d', '30d']),
  brandName: z.string().trim().min(2).max(60).optional(),
});

const confirmIntentSchema = z.object({
  promotionId: z.string().refine((v) => mongoose.Types.ObjectId.isValid(v), 'Invalid promotionId'),
  paymentIntentId: z.string().min(4),
});

const sslDemoConfirmSchema = z.object({
  promotionId: z.string().refine((v) => mongoose.Types.ObjectId.isValid(v), 'Invalid promotionId'),
  transactionId: z.string().min(4),
  channel: z.string().max(32).optional(),
  accountRef: z.string().max(40).optional(),
  action: z.enum(['success', 'fail']).optional(),
});

async function activateBrandPromotion(
  promo: InstanceType<typeof BrandPromotionModel>,
  paymentRef: string,
) {
  const now = new Date();
  const existingActive = await BrandPromotionModel.findOne({
    _id: { $ne: promo._id },
    sellerId: promo.sellerId,
    status: 'active',
    paymentStatus: 'paid',
    expiresAt: { $gt: now },
  })
    .sort({ expiresAt: -1 })
    .lean<{ expiresAt?: Date | null } | null>();

  const startsAt = existingActive?.expiresAt ? new Date(existingActive.expiresAt) : now;
  const expiresAt = new Date(startsAt.getTime() + promo.durationDays * 24 * 60 * 60 * 1000);

  promo.status = 'active';
  promo.paymentStatus = 'paid';
  promo.stripePaymentIntentId = paymentRef;
  promo.startsAt = existingActive ? now : startsAt;
  promo.expiresAt = expiresAt;
  await promo.save();
  invalidateCachePrefix('brand-promos:');

  await createNotification({
    userId: promo.sellerId,
    type: 'payment_success',
    title: 'Brand Promotion Active!',
    message: `"${promo.brandName}" is now live on the homepage marquee for ${promo.durationDays} day(s) until ${expiresAt.toLocaleDateString('en-GB')} (TXN: ${promo.transactionId}).`,
    link: `/promote?highlight=${promo._id}`,
    sendEmail: true,
  });

  return promo;
}

function generatePromoTxnId() {
  return `BCHD-PRM-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

/** Public: return the 3 official subscription plans */
router.get('/plans', (_req: Request, res: Response) => {
  res.json({
    success: true,
    data: [BRAND_PROMO_PLANS['1d'], BRAND_PROMO_PLANS['7d'], BRAND_PROMO_PLANS['30d']],
  });
});

/** Public: return active, non-expired promoted brands for the homepage marquee */
router.get(
  '/active',
  asyncHandler(async (_req: Request, res: Response) => {
    const cacheKey = 'brand-promos:active';
    const cached = getCache<Record<string, unknown>>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const now = new Date();

    // Filter strictly by expiresAt > now and not paused (zero slow write query on homepage load!)
    const activePromos = await BrandPromotionModel.find({
      status: 'active',
      paymentStatus: 'paid',
      isPaused: { $ne: true },
      expiresAt: { $gt: now },
    })
      .populate('sellerId', 'name businessName profileImage isIdentityVerified sellerStatus isBanned')
      .sort({ expiresAt: -1 })
      .lean();

    // Deduplicate per (sellerId + normalized brandName) so sellers running
    // multiple distinct promoted brands see ALL of them live on the marquee!
    const seenBrandKeys = new Set<string>();
    const items: Array<{
      id: string;
      sellerId: string;
      brandName: string;
      isIdentityVerified: boolean;
      profileImage: string;
      planKey: BrandPromoPlanKey;
      expiresAt: Date;
    }> = [];

    for (const promo of activePromos) {
      const seller = promo.sellerId as unknown as {
        _id?: mongoose.Types.ObjectId;
        name?: string;
        businessName?: string;
        profileImage?: string;
        isIdentityVerified?: boolean;
        isBanned?: boolean;
      } | null;

      if (!seller?._id || seller.isBanned) continue;
      const sid = String(seller._id);
      const displayBrand = promo.brandName || seller.businessName || seller.name || 'Verified Shop';
      const brandKey = `${sid}::${displayBrand.trim().toLowerCase()}`;
      if (seenBrandKeys.has(brandKey)) continue;
      seenBrandKeys.add(brandKey);

      items.push({
        id: String(promo._id),
        sellerId: sid,
        brandName: displayBrand,
        isIdentityVerified: Boolean(seller.isIdentityVerified),
        profileImage: seller.profileImage || '',
        planKey: promo.planKey,
        expiresAt: promo.expiresAt as Date,
      });
    }

    const payload = { success: true, data: items };
    setCache(cacheKey, payload, 25_000);
    res.json(payload);
  }),
);

/** Approved Seller: list own brand promotion subscriptions */
router.get(
  '/mine',
  requireAuth,
  requireApprovedSeller,
  asyncHandler(async (req: Request, res: Response) => {
    const now = new Date();
    await BrandPromotionModel.updateMany(
      { sellerId: req.user!._id, status: 'active', expiresAt: { $lte: now } },
      { $set: { status: 'expired' } },
    );

    const promos = await BrandPromotionModel.find({
      sellerId: req.user!._id,
      paymentStatus: 'paid',
    })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();

    res.json({ success: true, data: promos });
  }),
);

/** Approved Seller: create server-validated Stripe PaymentIntent for a promotion plan */
router.post(
  '/create-payment-intent',
  requireAuth,
  requireApprovedSeller,
  validateRequest(createIntentSchema),
  asyncHandler(async (req: Request, res: Response) => {
    if (!stripe) {
      throw new AppError(503, 'Stripe is not configured on the server.');
    }

    const { planKey, brandName } = req.body as z.infer<typeof createIntentSchema>;
    const plan = BRAND_PROMO_PLANS[planKey];
    const resolvedBrand =
      brandName?.trim() || req.user!.businessName?.trim() || req.user!.name || 'My Brand';
    const transactionId = generatePromoTxnId();

    const promo = await BrandPromotionModel.create({
      sellerId: req.user!._id,
      brandName: resolvedBrand,
      planKey: plan.key,
      durationDays: plan.durationDays,
      amount: plan.amount, // Strictly server-derived!
      status: 'pending',
      paymentStatus: 'unpaid',
      transactionId,
    });

    const paymentIntent = await stripe.paymentIntents.create({
      amount: Math.round(plan.amount * 100),
      currency: 'bdt',
      payment_method_types: ['card'],
      receipt_email: req.user!.email,
      description: `Bechedaw Brand Marquee: ${resolvedBrand} (${plan.durationDays}d)`,
      metadata: {
        type: 'brand_promotion',
        promotionId: promo._id.toString(),
        sellerId: req.user!._id.toString(),
        planKey: plan.key,
        transactionId,
        brandName: resolvedBrand.slice(0, 60),
      },
    });

    promo.stripePaymentIntentId = paymentIntent.id;
    await promo.save();

    res.status(200).json({
      success: true,
      data: {
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id,
        promotionId: promo._id.toString(),
        transactionId,
        amount: plan.amount,
        durationDays: plan.durationDays,
        planKey: plan.key,
        brandName: resolvedBrand,
        customerName: req.user!.name || resolvedBrand,
        customerEmail: req.user!.email,
      },
    });
  }),
);

/** Approved Seller: verify Stripe PaymentIntent server-side and activate marquee placement */
router.post(
  '/confirm-intent',
  requireAuth,
  requireApprovedSeller,
  validateRequest(confirmIntentSchema),
  asyncHandler(async (req: Request, res: Response) => {
    if (!stripe) {
      throw new AppError(503, 'Stripe is not configured on the server.');
    }

    const { promotionId, paymentIntentId } = req.body as z.infer<typeof confirmIntentSchema>;
    const promo = await BrandPromotionModel.findById(promotionId);
    if (!promo) throw new AppError(404, 'Promotion record not found.');

    if (promo.sellerId.toString() !== req.user!._id.toString() && req.user!.role !== 'admin') {
      throw new AppError(403, 'Forbidden: Cannot verify another seller’s promotion.');
    }

    // Idempotency guard
    if (promo.paymentStatus === 'paid' && promo.status === 'active') {
      return res.json({ success: true, data: promo, alreadyProcessed: true });
    }

    const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (intent.status !== 'succeeded') {
      throw new AppError(400, `Payment not completed. Stripe status: ${intent.status}`);
    }
    if (
      intent.metadata?.type !== 'brand_promotion' ||
      intent.metadata?.promotionId !== promo._id.toString() ||
      intent.metadata?.sellerId !== promo.sellerId.toString()
    ) {
      throw new AppError(400, 'PaymentIntent metadata does not match this promotion.');
    }
    if (intent.currency.toLowerCase() !== 'bdt') {
      throw new AppError(400, `Unexpected currency: ${intent.currency}`);
    }
    const expectedMinor = Math.round(promo.amount * 100);
    if ((intent.amount_received || intent.amount) < expectedMinor) {
      throw new AppError(400, 'Verified amount is less than the subscription price.');
    }

    await activateBrandPromotion(promo, intent.id);

    res.status(200).json({
      success: true,
      data: promo,
      alreadyProcessed: false,
    });
  }),
);

/** Approved Seller: initialize REAL SSLCommerz (sandbox or live) payment for a brand promotion */
router.post(
  '/sslcommerz/init',
  requireAuth,
  requireApprovedSeller,
  validateRequest(createIntentSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const sslcz = getSslCommerz();
    const { planKey, brandName } = req.body as z.infer<typeof createIntentSchema>;
    const plan = BRAND_PROMO_PLANS[planKey];
    const resolvedBrand =
      brandName?.trim() || req.user!.businessName?.trim() || req.user!.name || 'My Brand';
    const transactionId = generatePromoTxnId().replace('BCHD-PRM-', 'BCHD-PRM-SSL-');

    const promo = await BrandPromotionModel.create({
      sellerId: req.user!._id,
      brandName: resolvedBrand,
      planKey: plan.key,
      durationDays: plan.durationDays,
      amount: plan.amount, // Strictly server-derived!
      status: 'pending',
      paymentStatus: 'unpaid',
      transactionId,
    });

    const payload = {
      total_amount: plan.amount,
      currency: 'BDT',
      tran_id: transactionId,
      success_url: `${env.SERVER_URL}/api/brand-promotions/sslcommerz/success`,
      fail_url: `${env.SERVER_URL}/api/brand-promotions/sslcommerz/fail`,
      cancel_url: `${env.SERVER_URL}/api/brand-promotions/sslcommerz/cancel`,
      ipn_url: `${env.SERVER_URL}/api/brand-promotions/sslcommerz/ipn`,
      shipping_method: 'NO',
      product_name: `Brand Marquee: ${resolvedBrand} (${plan.durationDays}d)`.slice(0, 100),
      product_category: 'Brand Promotion',
      product_profile: 'non-physical-goods',
      cus_name: req.user!.name || resolvedBrand,
      cus_email: req.user!.email,
      cus_add1: req.user!.address || 'Dhaka, Bangladesh',
      cus_add2: 'Bangladesh',
      cus_city: 'Dhaka',
      cus_state: 'Dhaka',
      cus_postcode: '1200',
      cus_country: 'Bangladesh',
      cus_phone: req.user!.phone || '01700000000',
      value_a: promo._id.toString(),
    };

    const apiResponse = (await Promise.race([
      sslcz.init(payload),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('SSLCommerz gateway timed out')), 15000),
      ),
    ])) as {
      GatewayPageURL?: string;
      failedreason?: string;
    };

    if (!apiResponse?.GatewayPageURL) {
      promo.status = 'failed';
      await promo.save();
      throw new AppError(
        502,
        apiResponse?.failedreason || 'Failed to initialize SSLCommerz payment session.',
      );
    }

    res.status(200).json({
      success: true,
      data: {
        gatewayUrl: apiResponse.GatewayPageURL,
        promotionId: promo._id.toString(),
        transactionId,
      },
    });
  }),
);

async function verifyAndActivatePromoSsl(body: Record<string, unknown>) {
  const tranId = typeof body.tran_id === 'string' ? body.tran_id : '';
  const valId = typeof body.val_id === 'string' ? body.val_id : '';
  if (!tranId || !valId) return { ok: false as const, reason: 'missing_params' };

  const promo = await BrandPromotionModel.findOne({ transactionId: tranId });
  if (!promo) return { ok: false as const, reason: 'unknown_transaction' };
  if (promo.paymentStatus === 'paid' && promo.status === 'active') {
    return { ok: true as const, alreadyProcessed: true };
  }

  const sslcz = getSslCommerz();
  const validation = (await sslcz.validate({ val_id: valId })) as Record<string, unknown>;
  if (!isSslValidationTrusted(validation, tranId, promo.amount)) {
    promo.status = 'failed';
    await promo.save();
    return { ok: false as const, reason: 'invalid_tx' };
  }

  await activateBrandPromotion(promo, `sslcz_${tranId.slice(-12)}`);
  return { ok: true as const, alreadyProcessed: false };
}

router.post('/sslcommerz/success', async (req: Request, res: Response) => {
  try {
    const result = await verifyAndActivatePromoSsl(req.body as Record<string, unknown>);
    if (!result.ok) {
      return res.redirect(`${env.CLIENT_URL}/promote?promo=failed&reason=${encodeURIComponent(result.reason)}`);
    }
    return res.redirect(`${env.CLIENT_URL}/promote?promo=success`);
  } catch (err) {
    console.error('[BrandPromo SSLCommerz success error]', err);
    return res.redirect(`${env.CLIENT_URL}/promote?promo=failed&reason=verification_error`);
  }
});

router.post(
  '/sslcommerz/fail',
  asyncHandler(async (req: Request, res: Response) => {
    const tranId = typeof req.body.tran_id === 'string' ? req.body.tran_id : '';
    if (tranId) {
      await BrandPromotionModel.updateOne(
        { transactionId: tranId, paymentStatus: 'unpaid' },
        { $set: { status: 'failed' } },
      );
    }
    return res.redirect(`${env.CLIENT_URL}/promote?promo=failed`);
  }),
);

router.post(
  '/sslcommerz/cancel',
  asyncHandler(async (req: Request, res: Response) => {
    const tranId = typeof req.body.tran_id === 'string' ? req.body.tran_id : '';
    if (tranId) {
      await BrandPromotionModel.updateOne(
        { transactionId: tranId, paymentStatus: 'unpaid' },
        { $set: { status: 'failed' } },
      );
    }
    return res.redirect(`${env.CLIENT_URL}/promote?promo=cancelled`);
  }),
);

router.post('/sslcommerz/ipn', async (req: Request, res: Response) => {
  try {
    const result = await verifyAndActivatePromoSsl(req.body as Record<string, unknown>);
    return res.status(result.ok ? 200 : 400).json({ success: result.ok });
  } catch (err) {
    console.error('[BrandPromo SSLCommerz IPN error]', err);
    return res.status(500).json({ success: false });
  }
});

/** Approved Seller: start custom in-app SSLCommerz Sandbox Demo payment for a brand promotion */
router.post(
  '/sslcommerz/demo-init',
  requireAuth,
  requireApprovedSeller,
  validateRequest(createIntentSchema),
  asyncHandler(async (req: Request, res: Response) => {
    requireSslDemoMode();
    const { planKey, brandName } = req.body as z.infer<typeof createIntentSchema>;
    const plan = BRAND_PROMO_PLANS[planKey];
    const resolvedBrand =
      brandName?.trim() || req.user!.businessName?.trim() || req.user!.name || 'My Brand';
    const transactionId = generatePromoTxnId().replace('BCHD-PRM-', 'BCHD-PRM-SSL-');

    const promo = await BrandPromotionModel.create({
      sellerId: req.user!._id,
      brandName: resolvedBrand,
      planKey: plan.key,
      durationDays: plan.durationDays,
      amount: plan.amount, // Strictly server-derived!
      status: 'pending',
      paymentStatus: 'unpaid',
      transactionId,
    });

    res.status(200).json({
      success: true,
      data: {
        promotionId: promo._id.toString(),
        transactionId,
        amount: plan.amount,
        durationDays: plan.durationDays,
        planKey: plan.key,
        brandName: resolvedBrand,
        customerPhone: req.user!.phone || '',
      },
    });
  }),
);

/** Approved Seller: verify custom in-app SSLCommerz Sandbox Demo payment and activate marquee placement */
router.post(
  '/sslcommerz/demo-confirm',
  requireAuth,
  requireApprovedSeller,
  validateRequest(sslDemoConfirmSchema),
  asyncHandler(async (req: Request, res: Response) => {
    requireSslDemoMode();
    const { promotionId, transactionId, channel = 'bkash', action = 'success' } =
      req.body as z.infer<typeof sslDemoConfirmSchema>;

    const promo = await BrandPromotionModel.findById(promotionId);
    if (!promo) throw new AppError(404, 'Promotion record not found.');

    if (promo.sellerId.toString() !== req.user!._id.toString() && req.user!.role !== 'admin') {
      throw new AppError(403, 'Forbidden: Cannot verify another seller’s promotion.');
    }

    if (promo.paymentStatus === 'paid' && promo.status === 'active') {
      return res.json({
        success: true,
        data: {
          promotionId: promo._id.toString(),
          transactionId: promo.transactionId,
          alreadyProcessed: true,
        },
      });
    }

    if (action === 'fail') {
      promo.status = 'failed';
      promo.paymentStatus = 'unpaid';
      await promo.save();
      return res.status(200).json({
        success: false,
        status: 'failed',
        message: 'Simulated SSLCommerz payment failure.',
      });
    }

    await activateBrandPromotion(
      promo,
      `sslcz_demo_${channel}_${transactionId.slice(-10)}`,
    );

    res.status(200).json({
      success: true,
      message: 'SSLCommerz sandbox payment verified and brand promotion activated!',
      data: {
        promotionId: promo._id.toString(),
        transactionId: promo.transactionId,
        amount: promo.amount,
        alreadyProcessed: false,
      },
    });
  }),
);

/** Admin: inspect all brand promotions & total revenue */
router.get(
  '/admin',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (_req: Request, res: Response) => {
    const now = new Date();
    await BrandPromotionModel.updateMany(
      { status: 'active', expiresAt: { $lte: now } },
      { $set: { status: 'expired' } },
    );

    const promos = await BrandPromotionModel.find({ paymentStatus: 'paid' })
      .populate('sellerId', 'name email businessName isIdentityVerified')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    const totalRevenue = promos.reduce((acc, p) => acc + (p.amount || 0), 0);
    const activeCount = promos.filter(
      (p) => p.status === 'active' && p.expiresAt && new Date(p.expiresAt) > now,
    ).length;
    res.json({
      success: true,
      data: promos,
      meta: { total: promos.length, totalRevenue, activeCount },
    });
  }),
);

/** Seller owner or Admin: toggle a running brand promotion Live (ON) / Paused (OFF) */
router.patch(
  '/:id/toggle',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(400, 'Invalid promotion ID.');
    }

    const promo = await BrandPromotionModel.findById(id);
    if (!promo) throw new AppError(404, 'Promotion record not found.');

    const uid = req.user!._id.toString();
    if (uid !== promo.sellerId.toString() && req.user!.role !== 'admin') {
      throw new AppError(403, 'Forbidden: Cannot modify another seller’s promotion.');
    }
    if (promo.paymentStatus !== 'paid') {
      throw new AppError(400, 'Only paid promotions can be toggled.');
    }
    if (!promo.expiresAt || new Date(promo.expiresAt) <= new Date()) {
      throw new AppError(400, 'This promotion has already expired.');
    }

    const nextPaused =
      typeof req.body?.isPaused === 'boolean' ? req.body.isPaused : !promo.isPaused;
    promo.isPaused = nextPaused;
    await promo.save();
    invalidateCachePrefix('brand-promos:');

    res.json({
      success: true,
      message: nextPaused
        ? `"${promo.brandName}" paused and hidden from homepage marquee.`
        : `"${promo.brandName}" is now live on the homepage marquee!`,
      data: promo,
    });
  }),
);

/** Seller owner or Admin: download official A4 PDF receipt for a paid brand promotion */
router.get(
  '/:id/receipt',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(400, 'Invalid promotion ID.');
    }

    const promo = await BrandPromotionModel.findById(id).populate(
      'sellerId',
      'name email businessName',
    );
    if (!promo) throw new AppError(404, 'Promotion record not found.');

    const seller = promo.sellerId as unknown as {
      _id: mongoose.Types.ObjectId;
      name?: string;
      businessName?: string;
      email?: string;
    };
    const uid = req.user!._id.toString();
    if (uid !== seller._id.toString() && req.user!.role !== 'admin') {
      throw new AppError(403, 'Forbidden: Cannot access another seller’s receipt.');
    }
    if (promo.paymentStatus !== 'paid') {
      throw new AppError(400, 'Receipt is only available for paid promotions.');
    }

    streamBrandPromoReceiptPdf(res, {
      promotionId: promo._id.toString(),
      transactionId: promo.transactionId || promo.stripePaymentIntentId || promo._id.toString(),
      brandName: promo.brandName,
      planKey: promo.planKey,
      durationDays: promo.durationDays,
      amount: promo.amount,
      sellerName: seller.businessName || seller.name || 'Seller',
      sellerEmail: seller.email || '',
      startsAt: promo.startsAt ? new Date(promo.startsAt) : new Date(promo.createdAt),
      expiresAt: promo.expiresAt
        ? new Date(promo.expiresAt)
        : new Date(new Date(promo.createdAt).getTime() + promo.durationDays * 86400000),
      paidAt: new Date(promo.updatedAt || promo.createdAt),
    });
  }),
);

export const brandPromotionRoutes = router;
