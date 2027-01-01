import { Request, Response, Router } from 'express';
import { z } from 'zod';
import mongoose from 'mongoose';
import {
  optionalAuth,
  requireApprovedSeller,
  requireAuth,
  requireRole,
} from '../../middlewares/auth.middleware.js';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ListingModel } from './listing.model.js';
import { CategoryModel } from '../categories/category.model.js';
import { OrderModel } from '../orders/order.model.js';
import { ReviewModel } from '../reviews/review.model.js';
import { UserModel } from '../users/user.model.js';
import { createNotification } from '../notifications/notification.service.js';
import { getSocketIO } from '../chat/chat.socket.js';
import { safeContainsRegex } from '../../utils/security.js';
import { AppError } from '../../utils/appError.js';
import { getCache, invalidateCachePrefix, setCache } from '../../utils/cache.js';

const router = Router();

// Automatically clear public listing/category caches on any successful mutation
router.use((req, res, next) => {
  if (req.method !== 'GET') {
    res.on('finish', () => {
      if (res.statusCode < 400) {
        invalidateCachePrefix('listings:', 'categories:');
      }
    });
  }
  next();
});

async function attachSellerRatings(
  items: unknown[],
): Promise<Array<Record<string, unknown>>> {
  const normalized = items.map((item) => {
    const rec = item as { toObject?: () => Record<string, unknown> };
    return typeof rec?.toObject === 'function' ? rec.toObject() : (item as Record<string, unknown>);
  });

  const sellerIds = Array.from(
    new Set(
      normalized
        .map((obj) => {
          const seller = obj.sellerId as { _id?: unknown } | string | null | undefined;
          const id = seller && typeof seller === 'object' ? seller._id : seller;
          return id ? String(id) : '';
        })
        .filter((id) => mongoose.Types.ObjectId.isValid(id)),
    ),
  ).map((id) => new mongoose.Types.ObjectId(id));

  const ratingMap = new Map<string, { avgRating: number; reviewCount: number }>();
  if (sellerIds.length > 0) {
    const stats = await ReviewModel.aggregate<{
      _id: mongoose.Types.ObjectId;
      avgRating: number;
      reviewCount: number;
    }>([
      { $match: { sellerId: { $in: sellerIds } } },
      {
        $group: {
          _id: '$sellerId',
          avgRating: { $avg: '$rating' },
          reviewCount: { $sum: 1 },
        },
      },
    ]);
    for (const s of stats) {
      ratingMap.set(String(s._id), {
        avgRating: Math.round(s.avgRating * 10) / 10,
        reviewCount: s.reviewCount,
      });
    }
  }

  return normalized.map((obj) => {
    const seller = obj.sellerId as { _id?: unknown } | string | null | undefined;
    const sid = seller && typeof seller === 'object' ? String(seller._id || '') : String(seller || '');
    const stat = ratingMap.get(sid);
    return {
      ...obj,
      sellerRating: stat ? stat.avgRating : null,
      sellerReviewCount: stat ? stat.reviewCount : 0,
    };
  });
}

const createListingSchema = z.object({
  title: z.string().min(4, 'Title must be at least 4 characters').max(140),
  description: z.string().min(15, 'Description must be at least 15 characters').max(3000),
  categoryId: z.string().refine((v) => mongoose.Types.ObjectId.isValid(v), 'Valid category is required'),
  condition: z.enum(['new', 'like-new', 'used', 'refurbished']),
  price: z.coerce.number().positive('Price must be greater than 0'),
  location: z.string().min(2, 'Location is required').max(120),
  images: z
    .array(z.string().url('Each image must be a valid URL'))
    .min(1, 'At least one product image is required')
    .max(6),
});

const updateListingSchema = createListingSchema.partial();

// ================= PUBLIC SEARCH, FILTER, SORT & PAGINATION (CHALLENGE 2) =================

router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const cacheKey = `listings:list:${req.originalUrl}`;
    const cached = getCache<Record<string, unknown>>(cacheKey);
    if (cached) {
      res.set('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=300');
      res.json(cached);
      return;
    }

    const {
      search,
      category,
      minPrice,
      maxPrice,
      condition,
      location,
      featured,
      sellerId,
      sort = 'newest',
      page = '1',
      limit = '8',
    } = req.query;

    const filter: Record<string, unknown> = {
      status: { $in: ['approved', 'active'] },
    };

    if (search && typeof search === 'string' && search.trim()) {
      const rx = safeContainsRegex(search);
      filter.$or = [{ title: rx }, { description: rx }, { location: rx }];
    }

    if (category && typeof category === 'string' && category.trim()) {
      if (mongoose.Types.ObjectId.isValid(category)) {
        filter.categoryId = new mongoose.Types.ObjectId(category);
      } else {
        const catDoc = await CategoryModel.findOne({ slug: category.toLowerCase().trim() });
        if (catDoc) {
          filter.categoryId = catDoc._id;
        } else {
          return res.json({
            success: true,
            data: [],
            meta: { total: 0, page: 1, limit: Number(limit) || 8, totalPages: 0 },
          });
        }
      }
    }

    const priceQuery: Record<string, number> = {};
    if (minPrice !== undefined && minPrice !== '' && !Number.isNaN(Number(minPrice))) {
      priceQuery.$gte = Number(minPrice);
    }
    if (maxPrice !== undefined && maxPrice !== '' && !Number.isNaN(Number(maxPrice))) {
      priceQuery.$lte = Number(maxPrice);
    }
    if (Object.keys(priceQuery).length > 0) {
      filter.price = priceQuery;
    }

    if (condition && typeof condition === 'string' && condition.trim()) {
      const values = condition
        .split(',')
        .map((c) => c.trim())
        .filter((c) => ['new', 'like-new', 'used', 'refurbished'].includes(c));
      if (values.length > 0) {
        filter.condition = { $in: values };
      }
    }

    if (location && typeof location === 'string' && location.trim()) {
      filter.location = safeContainsRegex(location);
    }

    if (featured === 'true') {
      filter.isFeatured = true;
    }

    if (sellerId && typeof sellerId === 'string' && mongoose.Types.ObjectId.isValid(sellerId)) {
      filter.sellerId = new mongoose.Types.ObjectId(sellerId);
    }

    const sortMap: Record<string, Record<string, 1 | -1>> = {
      price_asc: { price: 1, createdAt: -1 },
      price_desc: { price: -1, createdAt: -1 },
      popular: { views: -1, createdAt: -1 },
      newest: { createdAt: -1 },
    };
    const sortQuery = sortMap[String(sort)] || sortMap.newest;

    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(48, Math.max(1, Number(limit) || 8));
    const skip = (pageNum - 1) * limitNum;

    const [items, total] = await Promise.all([
      ListingModel.find(filter)
        .select('-reservedBy -reservedUntil')
        .populate('categoryId', 'name slug')
        .populate('sellerId', 'name businessName profileImage sellerStatus isIdentityVerified verificationStatus address')
        .sort(sortQuery)
        .skip(skip)
        .limit(limitNum)
        .lean(),
      ListingModel.countDocuments(filter),
    ]);

    const enrichedItems = await attachSellerRatings(items);

    const payload = {
      success: true,
      data: enrichedItems,
      meta: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum),
      },
    };
    setCache(cacheKey, payload, 60_000);
    res.set('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=300');
    res.json(payload);
  }),
);

router.get(
  '/featured',
  asyncHandler(async (_req: Request, res: Response) => {
    const cacheKey = 'listings:featured';
    const cached = getCache<Record<string, unknown>>(cacheKey);
    if (cached) {
      res.set('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=300');
      res.json(cached);
      return;
    }

    const items = await ListingModel.find({
      status: { $in: ['approved', 'active'] },
      isFeatured: true,
    })
      .select('-reservedBy -reservedUntil')
      .populate('categoryId', 'name slug')
      .populate('sellerId', 'name businessName profileImage sellerStatus isIdentityVerified verificationStatus')
      .sort({ createdAt: -1 })
      .limit(8)
      .lean();

    const enrichedItems = await attachSellerRatings(items);
    const payload = { success: true, data: enrichedItems };
    setCache(cacheKey, payload, 60_000);
    res.set('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=300');
    res.json(payload);
  }),
);

router.get(
  '/locations',
  asyncHandler(async (_req: Request, res: Response) => {
    const cacheKey = 'listings:locations';
    const cached = getCache<Record<string, unknown>>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }
    const locations = await ListingModel.distinct('location', {
      status: { $in: ['approved', 'active'] },
    });
    const payload = { success: true, data: locations.sort() };
    setCache(cacheKey, payload, 60_000);
    res.json(payload);
  }),
);

// ================= SELLER ROUTES (APPROVED SELLERS ONLY) =================

router.get(
  '/seller/mine',
  requireAuth,
  requireApprovedSeller,
  asyncHandler(async (req: Request, res: Response) => {
    const { status } = req.query;
    const filter: Record<string, unknown> = { sellerId: req.user!._id };
    if (status && typeof status === 'string') filter.status = status;

    const listings = await ListingModel.find(filter)
      .populate('categoryId', 'name slug')
      .sort({ createdAt: -1 });

    res.json({ success: true, data: listings });
  }),
);

router.post(
  '/',
  requireAuth,
  requireApprovedSeller,
  validateRequest(createListingSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const category = await CategoryModel.findById(req.body.categoryId);
    if (!category || !category.isActive) {
      throw new AppError(400, 'Selected category does not exist or is inactive.');
    }

    const listing = await ListingModel.create({
      ...req.body,
      sellerId: req.user!._id,
      status: 'pending', // Always moderated by admin before going public
      isFeatured: false,
    });

    res.status(201).json({
      success: true,
      message: 'Listing created and submitted for admin approval.',
      data: listing,
    });
  }),
);

router.patch(
  '/:id',
  requireAuth,
  requireApprovedSeller,
  validateRequest(updateListingSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const listing = await ListingModel.findById(req.params.id);
    if (!listing) throw new AppError(404, 'Listing not found.');

    const isOwner = listing.sellerId.toString() === req.user!._id.toString();
    if (!isOwner && req.user!.role !== 'admin') {
      throw new AppError(403, 'You can only edit your own listings.');
    }

    // Protect listings with active confirmed/shipped/delivered orders
    const activeOrdersCount = await OrderModel.countDocuments({
      listingId: listing._id,
      status: { $in: ['confirmed', 'shipped', 'delivered'] },
    });
    if (activeOrdersCount > 0 && req.user!.role !== 'admin') {
      throw new AppError(
        400,
        'This listing has active or completed orders and its price/details can no longer be edited.',
      );
    }

    const oldPrice = listing.price;
    const newPrice = req.body.price !== undefined ? Number(req.body.price) : oldPrice;

    if (listing.status === 'sold' && req.user!.role !== 'admin') {
      throw new AppError(400, 'Sold listings can no longer be edited.');
    }

    if (req.body.categoryId) {
      const cat = await CategoryModel.findById(req.body.categoryId);
      if (!cat || (!cat.isActive && String(cat._id) !== String(listing.categoryId))) {
        throw new AppError(400, 'Selected category does not exist or is inactive.');
      }
    }

    // Detect content changes that must be re-moderated (moderation cannot be bypassed by editing after approval)
    const contentChanged =
      (req.body.title !== undefined && req.body.title !== listing.title) ||
      (req.body.description !== undefined && req.body.description !== listing.description) ||
      (req.body.categoryId !== undefined && String(req.body.categoryId) !== String(listing.categoryId)) ||
      (Array.isArray(req.body.images) &&
        JSON.stringify(req.body.images) !== JSON.stringify(listing.images));

    Object.assign(listing, req.body);
    if (newPrice < oldPrice) {
      listing.previousPrice = oldPrice;
    }

    if (req.user!.role !== 'admin') {
      // If a rejected listing is edited by seller, resubmit as pending
      if (listing.status === 'rejected') {
        listing.status = 'pending';
        listing.rejectionReason = '';
      } else if (contentChanged && ['approved', 'active'].includes(listing.status)) {
        listing.status = 'pending';
        listing.isFeatured = false;
      }
    }

    await listing.save();

    // Optional Distinction Feature: Wishlist Price-Drop Alert!
    if (newPrice < oldPrice && ['approved', 'active'].includes(listing.status)) {
      const interestedBuyers = await UserModel.find({ wishlist: listing._id }).select('_id');
      await Promise.all(
        interestedBuyers.map((u) =>
          createNotification({
            userId: u._id,
            type: 'price_drop',
            title: 'Wishlist Price Drop!',
            message: `"${listing.title}" dropped from ৳${oldPrice.toLocaleString()} to ৳${newPrice.toLocaleString()}!`,
            link: `/listings/${listing._id}`,
            sendEmail: true,
          }),
        ),
      );
    }

    res.json({
      success: true,
      message:
        listing.status === 'pending' && req.user!.role !== 'admin'
          ? 'Listing updated and re-submitted for admin approval.'
          : 'Listing updated successfully.',
      data: listing,
    });
  }),
);

// Optional Distinction Feature: Seller requests Featured Promotion
router.post(
  '/:id/promote',
  requireAuth,
  requireApprovedSeller,
  asyncHandler(async (req: Request, res: Response) => {
    const listing = await ListingModel.findById(req.params.id);
    if (!listing) throw new AppError(404, 'Listing not found.');

    if (listing.sellerId.toString() !== req.user!._id.toString() && req.user!.role !== 'admin') {
      throw new AppError(403, 'You can only promote your own listings.');
    }
    if (!['approved', 'active'].includes(listing.status)) {
      throw new AppError(400, 'Only approved listings can be promoted.');
    }

    listing.featureRequested = true;
    await listing.save();

    res.json({
      success: true,
      message: 'Featured promotion request submitted for admin review.',
      data: listing,
    });
  }),
);

router.delete(
  '/:id',
  requireAuth,
  requireApprovedSeller,
  asyncHandler(async (req: Request, res: Response) => {
    const listing = await ListingModel.findById(req.params.id);
    if (!listing) throw new AppError(404, 'Listing not found.');

    const isOwner = listing.sellerId.toString() === req.user!._id.toString();
    if (!isOwner && req.user!.role !== 'admin') {
      throw new AppError(403, 'You can only delete your own listings.');
    }

    const activeOrder = await OrderModel.findOne({
      listingId: listing._id,
      status: { $in: ['confirmed', 'shipped'] },
    });
    if (activeOrder && req.user!.role !== 'admin') {
      throw new AppError(400, 'Cannot delete a listing with an in-progress shipment.');
    }

    // Historical orders preserve listingSnapshot safely even after listing deletion
    await listing.deleteOne();
    res.json({ success: true, message: 'Listing deleted successfully.' });
  }),
);

// ================= ADMIN MODERATION ROUTES =================

router.get(
  '/admin/all',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const { search, status, category, sort = 'newest', page = '1', limit = '20' } = req.query;
    const filter: Record<string, unknown> = {};

    if (status && typeof status === 'string') filter.status = status;
    if (category && typeof category === 'string' && mongoose.Types.ObjectId.isValid(category)) {
      filter.categoryId = new mongoose.Types.ObjectId(category);
    }
    if (search && typeof search === 'string' && search.trim()) {
      const rx = safeContainsRegex(search);
      filter.$or = [{ title: rx }, { description: rx }, { location: rx }];
    }

    const sortMap: Record<string, Record<string, 1 | -1>> = {
      price_asc: { price: 1 },
      price_desc: { price: -1 },
      popular: { views: -1 },
      newest: { createdAt: -1 },
    };

    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(50, Math.max(1, Number(limit) || 20));
    const skip = (pageNum - 1) * limitNum;

    const [items, total] = await Promise.all([
      ListingModel.find(filter)
        .select('-reservedBy -reservedUntil')
        .populate('categoryId', 'name slug')
        .populate('sellerId', 'name email businessName sellerStatus isIdentityVerified verificationStatus')
        .sort(sortMap[String(sort)] || sortMap.newest)
        .skip(skip)
        .limit(limitNum),
      ListingModel.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: items,
      meta: { total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) },
    });
  }),
);

router.patch(
  '/admin/:id/status',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const { status, rejectionReason } = req.body;
    if (!['approved', 'rejected', 'active', 'pending', 'sold'].includes(status)) {
      throw new AppError(400, 'Invalid listing status.');
    }

    const listing = await ListingModel.findById(req.params.id);
    if (!listing) throw new AppError(404, 'Listing not found.');

    listing.status = status;
    if (status === 'rejected') {
      listing.rejectionReason =
        (typeof rejectionReason === 'string' && rejectionReason.trim().slice(0, 400)) ||
        'Does not meet marketplace guidelines.';
      listing.isFeatured = false;
    } else {
      listing.rejectionReason = '';
    }
    await listing.save();
    try {
      getSocketIO()?.emit('marketplace:listing-updated', {
        listingId: String(listing._id),
        status: listing.status,
      });
    } catch {
      // non-fatal
    }

    if (status === 'approved' || status === 'rejected') {
      await createNotification({
        userId: listing.sellerId,
        type: status === 'approved' ? 'listing_approved' : 'listing_rejected',
        title: status === 'approved' ? 'Listing Approved!' : 'Listing Rejected',
        message:
          status === 'approved'
            ? `Your listing "${listing.title}" is now live on the Bechedaw.com marketplace.`
            : `Your listing "${listing.title}" was rejected. Reason: ${listing.rejectionReason}`,
        link: status === 'approved' ? `/listings/${listing._id}` : `/dashboard/seller/listings?highlight=${listing._id}`,
        sendEmail: true,
      });

      // Notify followers when a followed seller gets a new approved listing
      if (status === 'approved') {
        const [followers, sellerDoc] = await Promise.all([
          UserModel.find({ following: listing.sellerId, isBanned: { $ne: true } }).select('_id'),
          UserModel.findById(listing.sellerId).select('businessName name'),
        ]);
        const shopName = sellerDoc?.businessName || sellerDoc?.name || 'A seller you follow';
        await Promise.allSettled(
          followers.map((f) =>
            createNotification({
              userId: f._id,
              type: 'new_listing_from_followed',
              title: `New Drop from ${shopName}`,
              message: `${shopName} just listed "${listing.title}" at ৳${listing.price.toLocaleString('en-US')}.`,
              link: `/listings/${listing._id}`,
            }),
          ),
        );
      }
    }

    res.json({ success: true, message: `Listing marked as ${status}.`, data: listing });
  }),
);

router.patch(
  '/admin/:id/feature',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const listing = await ListingModel.findById(req.params.id);
    if (!listing) throw new AppError(404, 'Listing not found.');

    listing.isFeatured =
      typeof req.body.isFeatured === 'boolean' ? req.body.isFeatured : !listing.isFeatured;
    listing.featureRequested = false;
    await listing.save();

    res.json({
      success: true,
      message: listing.isFeatured ? 'Listing marked as featured.' : 'Removed from featured.',
      data: listing,
    });
  }),
);

// ================= SINGLE LISTING DETAILS (MUST STAY AFTER STATIC PATHS) =================

router.get(
  '/:id',
  optionalAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(400, 'Invalid listing ID.');
    }

    const listing = await ListingModel.findById(id)
      .populate('categoryId', 'name slug')
      .populate('sellerId', 'name businessName businessDescription profileImage sellerStatus isIdentityVerified verificationStatus identityVerifiedAt address createdAt');

    if (!listing) throw new AppError(404, 'Listing not found.');

    const sellerObj = listing.sellerId as unknown as { _id: mongoose.Types.ObjectId };
    const isOwner = req.user && sellerObj._id.toString() === req.user._id.toString();
    const isAdmin = req.user?.role === 'admin';

    if (!['approved', 'active', 'sold'].includes(listing.status) && !isOwner && !isAdmin) {
      throw new AppError(404, 'Listing is not publicly available.');
    }

    // Increment view counter for public visits
    if (!isOwner) {
      await ListingModel.updateOne({ _id: listing._id }, { $inc: { views: 1 } });
      listing.views += 1;
    }

    // Aggregate seller rating summary
    const [sellerStats, sellerReviews] = await Promise.all([
      ReviewModel.aggregate([
        { $match: { sellerId: sellerObj._id } },
        {
          $group: {
            _id: '$sellerId',
            avgRating: { $avg: '$rating' },
            reviewCount: { $sum: 1 },
          },
        },
      ]),
      ReviewModel.find({ sellerId: sellerObj._id })
        .populate('reviewerId', 'name profileImage')
        .sort({ createdAt: -1 })
        .limit(5),
    ]);

    const ratingSummary = sellerStats[0]
      ? {
          avgRating: Number(sellerStats[0].avgRating.toFixed(1)),
          reviewCount: sellerStats[0].reviewCount,
        }
      : { avgRating: 0, reviewCount: 0 };

    const nowMs = Date.now();
    const rawObj = listing.toObject() as unknown as Record<string, unknown>;
    const reservedByStr = rawObj.reservedBy ? String(rawObj.reservedBy) : null;
    const reservedUntilDate = rawObj.reservedUntil ? new Date(rawObj.reservedUntil as Date) : null;
    const isHoldActive = Boolean(reservedUntilDate && reservedUntilDate.getTime() > nowMs);
    const reservedByMe = Boolean(isHoldActive && req.user && reservedByStr === req.user._id.toString());
    const paymentReserved = Boolean(isHoldActive && !reservedByMe);
    const reservedSecondsLeft = paymentReserved && reservedUntilDate
      ? Math.max(1, Math.ceil((reservedUntilDate.getTime() - nowMs) / 1000))
      : 0;
    // Never expose another buyer's userId publicly
    delete rawObj.reservedBy;
    delete rawObj.reservedUntil;

    res.json({
      success: true,
      data: {
        listing: {
          ...rawObj,
          paymentReserved,
          reservedByMe,
          reservedSecondsLeft,
        },
        sellerRating: ratingSummary,
        recentSellerReviews: sellerReviews,
      },
    });
  }),
);

export const listingRoutes = router;
