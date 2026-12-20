import { Request, Response, Router } from 'express';
import { z } from 'zod';
import mongoose from 'mongoose';
import { requireAuth, requireRole } from '../../middlewares/auth.middleware.js';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ReviewModel } from './review.model.js';
import { OrderModel } from '../orders/order.model.js';
import { AppError } from '../../utils/appError.js';
import { getCache, invalidateCachePrefix, setCache } from '../../utils/cache.js';

const router = Router();

router.use((req, res, next) => {
  if (req.method !== 'GET') {
    res.on('finish', () => {
      if (res.statusCode < 400) invalidateCachePrefix('reviews:', 'listings:');
    });
  }
  next();
});

const createReviewSchema = z.object({
  orderId: z.string().refine((v) => mongoose.Types.ObjectId.isValid(v), 'Valid orderId is required'),
  rating: z.coerce.number().int().min(1).max(5),
  comment: z.string().min(5, 'Please write at least 5 characters').max(1000),
});

// Public: buyer reviews for Home Page testimonials carousel & modal
router.get(
  '/testimonials',
  asyncHandler(async (req: Request, res: Response) => {
    const rawLimit = Number(req.query.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 50) : 24;
    const includeAll = req.query.all === 'true';
    const cacheKey = `reviews:testimonials:${limit}:${includeAll ? 'all' : 'top'}`;
    const cached = getCache<Record<string, unknown>>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }
    const filter = includeAll ? {} : { rating: { $gte: 4 } };

    const [reviews, stats] = await Promise.all([
      ReviewModel.find(filter)
        .populate('reviewerId', 'name profileImage address isIdentityVerified')
        .populate('listingId', 'title')
        .sort({ createdAt: -1 })
        .limit(limit),
      ReviewModel.aggregate([
        { $match: filter },
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            avgRating: { $avg: '$rating' },
          },
        },
      ]),
    ]);

    const payload = {
      success: true,
      data: reviews,
      meta: {
        total: stats[0]?.total || 0,
        avgRating: stats[0] ? Number(stats[0].avgRating.toFixed(1)) : 0,
      },
    };
    setCache(cacheKey, payload, 45_000);
    res.json(payload);
  }),
);

// Public: reviews for a specific seller + trust score
router.get(
  '/seller/:sellerId',
  asyncHandler(async (req: Request, res: Response) => {
    const sellerId = String(req.params.sellerId);
    if (!mongoose.Types.ObjectId.isValid(sellerId)) {
      throw new AppError(400, 'Invalid sellerId.');
    }

    const sellerObjId = new mongoose.Types.ObjectId(sellerId);
    const [reviews, stats] = await Promise.all([
      ReviewModel.find({ sellerId: sellerObjId })
        .populate('reviewerId', 'name profileImage')
        .populate('listingId', 'title images')
        .sort({ createdAt: -1 }),
      ReviewModel.aggregate([
        { $match: { sellerId: sellerObjId } },
        {
          $group: {
            _id: '$sellerId',
            avgRating: { $avg: '$rating' },
            totalReviews: { $sum: 1 },
          },
        },
      ]),
    ]);

    res.json({
      success: true,
      data: {
        reviews,
        summary: {
          avgRating: stats[0] ? Number(stats[0].avgRating.toFixed(1)) : 0,
          totalReviews: stats[0]?.totalReviews || 0,
        },
      },
    });
  }),
);

// Buyer: my submitted reviews
router.get(
  '/my',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const reviews = await ReviewModel.find({ reviewerId: req.user!._id })
      .populate('sellerId', 'name businessName profileImage')
      .populate('listingId', 'title images price')
      .populate('orderId', 'amount status createdAt')
      .sort({ createdAt: -1 });

    res.json({ success: true, data: reviews });
  }),
);

// Buyer: submit review (strictly delivered orders only, 1 review per order)
router.post(
  '/',
  requireAuth,
  validateRequest(createReviewSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const order = await OrderModel.findById(req.body.orderId);
    if (!order) throw new AppError(404, 'Order not found.');

    if (order.buyerId.toString() !== req.user!._id.toString()) {
      throw new AppError(403, 'You can only review orders that you placed.');
    }
    if (order.status !== 'delivered') {
      throw new AppError(400, 'You can only leave a review after the order has been delivered.');
    }

    const existing = await ReviewModel.findOne({ orderId: order._id });
    if (existing) {
      throw new AppError(409, 'You have already submitted a review for this order.');
    }

    const review = await ReviewModel.create({
      orderId: order._id,
      reviewerId: req.user!._id,
      sellerId: order.sellerId,
      listingId: order.listingId,
      rating: req.body.rating,
      comment: req.body.comment,
    });

    res.status(201).json({
      success: true,
      message: 'Thank you! Your review has been published.',
      data: review,
    });
  }),
);

// Admin: list all reviews
router.get(
  '/admin',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (_req: Request, res: Response) => {
    const reviews = await ReviewModel.find({})
      .populate('reviewerId', 'name email profileImage')
      .populate('sellerId', 'name businessName email')
      .populate('listingId', 'title')
      .sort({ createdAt: -1 });

    res.json({ success: true, data: reviews });
  }),
);

// Admin: delete abusive/fraudulent review
router.delete(
  '/admin/:id',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const deleted = await ReviewModel.findByIdAndDelete(req.params.id);
    if (!deleted) throw new AppError(404, 'Review not found.');
    res.json({ success: true, message: 'Review removed.' });
  }),
);

export const reviewRoutes = router;
