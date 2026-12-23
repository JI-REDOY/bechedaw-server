import { Request, Response, Router } from 'express';
import { z } from 'zod';
import mongoose from 'mongoose';
import { invalidateAuthUserCache, optionalAuth, requireAuth, requireRole } from '../../middlewares/auth.middleware.js';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { UserModel } from './user.model.js';
import { ListingModel } from '../listings/listing.model.js';
import { OrderModel } from '../orders/order.model.js';
import { ReviewModel } from '../reviews/review.model.js';
import { NotificationModel } from '../notifications/notification.model.js';
import { BrandPromotionModel } from '../brandPromotions/brandPromotion.model.js';
import { ConversationModel, MessageModel } from '../chat/chat.model.js';
import { getMongoDb } from '../../config/db.js';
import { invalidateCachePrefix } from '../../utils/cache.js';
import { safeContainsRegex } from '../../utils/security.js';
import { AppError } from '../../utils/appError.js';
import { proxyDocumentResponse } from '../../config/cloudinary.js';
import { createNotification } from '../notifications/notification.service.js';
import { getSocketIO } from '../chat/chat.socket.js';
import {
  SellerApplicationModel,
  syncSellerApplicationDecision,
} from '../sellerApplications/sellerApplication.model.js';

const router = Router();

const identityVerifySchema = z.object({
  nidNumber: z
    .string()
    .trim()
    .min(6, 'Please enter a valid NID / Passport number (min 6 characters).')
    .max(40),
  nidDocumentUrl: z.string().url('Please upload a valid document image/PDF.').or(z.literal('')).optional().default(''),
});

const identityReviewSchema = z.object({
  status: z.enum(['verified', 'rejected']),
  rejectionReason: z.string().trim().max(300).optional().default(''),
});

const updateProfileSchema = z.object({
  name: z.string().min(2).max(80).optional(),
  profileImage: z.string().url().or(z.literal('')).optional(),
  phone: z.string().max(30).optional(),
  address: z.string().max(250).optional(),
  businessName: z.string().max(120).optional(),
  businessDescription: z.string().max(600).optional(),
});

// Get current user profile
router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const user = await UserModel.findById(req.user!._id);
    res.json({ success: true, data: user });
  }),
);

// Update current user / seller profile
router.patch(
  '/me',
  requireAuth,
  validateRequest(updateProfileSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const allowed: Record<string, unknown> = {};
    const fields = [
      'name',
      'profileImage',
      'phone',
      'address',
      'businessName',
      'businessDescription',
    ] as const;

    for (const f of fields) {
      if (req.body[f] !== undefined) allowed[f] = req.body[f];
    }

    const updated = await UserModel.findByIdAndUpdate(
      req.user!._id,
      { $set: allowed },
      { new: true, runValidators: true },
    );
    invalidateAuthUserCache(req.user!._id.toString());

    res.json({ success: true, message: 'Profile updated successfully.', data: updated });
  }),
);

// Public safe profile card (NO email, phone, address, or raw NID leaked!)
router.get(
  '/public/:id',
  optionalAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(400, 'Invalid user ID.');
    }

    const user = await UserModel.findById(id).select(
      'name profileImage role sellerStatus businessName businessDescription isIdentityVerified verificationStatus identityVerifiedAt createdAt isBanned',
    );
    if (!user || user.isBanned) {
      throw new AppError(404, 'Profile not found.');
    }

    const [listings, completedOrders, ratingAgg, recentReviews, followerCount, isFollowingDoc] =
      await Promise.all([
        ListingModel.find({
          sellerId: user._id,
          status: { $in: ['approved', 'active'] },
        })
          .populate('categoryId', 'name slug')
          .populate('sellerId', 'name businessName profileImage sellerStatus isIdentityVerified verificationStatus')
          .sort({ createdAt: -1 })
          .limit(12),
        OrderModel.countDocuments({
          $or: [{ sellerId: user._id }, { buyerId: user._id }],
          status: 'delivered',
        }),
        ReviewModel.aggregate([
          { $match: { sellerId: user._id } },
          { $group: { _id: null, avgRating: { $avg: '$rating' }, count: { $sum: 1 } } },
        ]),
        ReviewModel.find({ sellerId: user._id })
          .populate('reviewerId', 'name profileImage isIdentityVerified')
          .populate('listingId', 'title')
          .sort({ createdAt: -1 })
          .limit(6),
        UserModel.countDocuments({ following: user._id, isBanned: { $ne: true } }),
        req.user
          ? UserModel.exists({ _id: req.user._id, following: user._id })
          : Promise.resolve(null),
      ]);

    res.json({
      success: true,
      data: {
        profile: {
          _id: user._id,
          name: user.name,
          profileImage: user.profileImage,
          role: user.role,
          sellerStatus: user.sellerStatus,
          businessName: user.businessName,
          businessDescription: user.businessDescription,
          isIdentityVerified: Boolean(user.isIdentityVerified),
          verificationStatus: user.verificationStatus || 'unverified',
          identityVerifiedAt: user.identityVerifiedAt || null,
          createdAt: user.createdAt,
        },
        stats: {
          activeListings: listings.length,
          completedTrades: completedOrders,
          avgRating: ratingAgg[0]?.avgRating ? Number(ratingAgg[0].avgRating.toFixed(1)) : 0,
          reviewCount: ratingAgg[0]?.count || 0,
          followerCount,
        },
        isFollowing: Boolean(isFollowingDoc),
        listings,
        recentReviews,
      },
    });
  }),
);

// Toggle following a seller/user for new approved listing drop notifications
router.post(
  '/follow/:sellerId',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const targetId = String(req.params.sellerId);
    if (!mongoose.Types.ObjectId.isValid(targetId)) {
      throw new AppError(400, 'Invalid seller ID.');
    }
    if (targetId === req.user!._id.toString()) {
      throw new AppError(400, 'You cannot follow your own profile.');
    }

    const target = await UserModel.findById(targetId).select('_id name isBanned');
    if (!target || target.isBanned) {
      throw new AppError(404, 'Seller profile not found.');
    }

    const me = await UserModel.findById(req.user!._id).select('name following');
    if (!me) throw new AppError(404, 'User not found.');

    const currentlyFollowing = (me.following || []).some(
      (id: mongoose.Types.ObjectId) => id.toString() === targetId,
    );

    if (currentlyFollowing) {
      await UserModel.updateOne({ _id: me._id }, { $pull: { following: target._id } });
    } else {
      await UserModel.updateOne({ _id: me._id }, { $addToSet: { following: target._id } });
      await createNotification({
        userId: target._id,
        type: 'new_follower',
        title: 'New Follower!',
        message: `${me.name} started following your Bechedaw shop for new listing alerts.`,
        link: `/users/${target._id}`,
      }).catch(() => undefined);
    }

    const followerCount = await UserModel.countDocuments({
      following: target._id,
      isBanned: { $ne: true },
    });

    res.json({
      success: true,
      message: currentlyFollowing ? 'Unfollowed seller.' : 'Following seller — you will be alerted on new drops!',
      data: {
        following: !currentlyFollowing,
        followerCount,
      },
    });
  }),
);

// Authenticated User/Seller: get own verification status (with masked NID tail only)
router.get(
  '/me/verification',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const user = await UserModel.findById(req.user!._id).select(
      'isIdentityVerified verificationStatus verificationRejectionReason identityVerifiedAt +nidNumber +nidDocumentUrl',
    );
    const rawNid = user?.nidNumber || '';
    const maskedNid =
      rawNid.length > 4 ? `${'•'.repeat(Math.min(8, rawNid.length - 4))}${rawNid.slice(-4)}` : rawNid;

    res.json({
      success: true,
      data: {
        isIdentityVerified: Boolean(user?.isIdentityVerified),
        verificationStatus: user?.verificationStatus || 'unverified',
        verificationRejectionReason: user?.verificationRejectionReason || '',
        identityVerifiedAt: user?.identityVerifiedAt || null,
        maskedNid,
        hasDocument: Boolean(user?.nidDocumentUrl),
      },
    });
  }),
);

// Authenticated User/Seller: submit NID verification request (works for BOTH buyers & sellers!)
router.post(
  '/me/verify-identity',
  requireAuth,
  validateRequest(identityVerifySchema),
  asyncHandler(async (req: Request, res: Response) => {
    const user = await UserModel.findById(req.user!._id);
    if (!user) throw new AppError(404, 'User not found.');
    if (user.isIdentityVerified && user.verificationStatus === 'verified') {
      throw new AppError(400, 'Your identity is already verified.');
    }

    user.nidNumber = req.body.nidNumber;
    if (req.body.nidDocumentUrl) {
      user.nidDocumentUrl = req.body.nidDocumentUrl;
    }
    user.verificationStatus = 'pending';
    user.verificationRejectionReason = '';
    user.isIdentityVerified = false;
    await user.save();
    invalidateAuthUserCache(user._id.toString());

    // Notify Admins in-app + email + real-time socket
    const admins = await UserModel.find({ role: 'admin', isBanned: { $ne: true } }).select('_id');
    const io = getSocketIO();
    await Promise.all(
      admins.map(async (admin) => {
        await createNotification({
          userId: admin._id,
          type: 'system',
          title: `New NID Verification Request (${user.role.toUpperCase()})`,
          message: `${user.name} (${user.email}) submitted NID documents for profile verification.`,
          link: `/dashboard/admin/users?tab=verifications&highlight=${user._id}`,
          sendEmail: true,
        }).catch(() => {});
        if (io) {
          io.to(`user:${admin._id.toString()}`).emit('identity:new', { userId: user._id.toString(), name: user.name });
        }
      }),
    );

    res.status(200).json({
      success: true,
      message: 'NID submitted! Admin will review your identity shortly.',
      data: {
        verificationStatus: 'pending',
        isIdentityVerified: false,
      },
    });
  }),
);

// Admin: list all NID verification submissions (includes private NID & document URL for admin audit)
router.get(
  '/admin/verifications',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const { status } = req.query;
    const filter: Record<string, unknown> =
      status && typeof status === 'string' && ['pending', 'verified', 'rejected'].includes(status)
        ? { verificationStatus: status }
        : { verificationStatus: { $in: ['pending', 'verified', 'rejected'] } };

    const records = await UserModel.find(filter)
      .select(
        'name email profileImage role sellerStatus businessName isIdentityVerified verificationStatus verificationRejectionReason identityVerifiedAt updatedAt createdAt +nidNumber +nidDocumentUrl',
      )
      .sort({ updatedAt: -1 })
      .limit(100);

    res.json({ success: true, data: records });
  }),
);

// Admin: securely stream a user's NID document (fixes Cloudinary PDF 401 ACL failure)
router.get(
  '/admin/:id/nid-document',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const user = await UserModel.findById(req.params.id).select('+nidDocumentUrl name');
    if (!user || !user.nidDocumentUrl) {
      throw new AppError(404, 'NID document not found.');
    }
    try {
      await proxyDocumentResponse(res, user.nidDocumentUrl, `nid-${user._id.toString().slice(-6)}`);
    } catch {
      throw new AppError(502, 'Could not load NID document from storage.');
    }
  }),
);

// Admin: approve or reject a user/seller NID verification request
router.patch(
  '/admin/:id/verify-identity',
  requireAuth,
  requireRole('admin'),
  validateRequest(identityReviewSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const target = await UserModel.findById(req.params.id);
    if (!target) throw new AppError(404, 'User not found.');

    const { status, rejectionReason } = req.body as { status: 'verified' | 'rejected'; rejectionReason?: string };
    target.verificationStatus = status;
    target.isIdentityVerified = status === 'verified';
    target.verificationRejectionReason = status === 'rejected' ? rejectionReason || 'NID document unclear or mismatched.' : '';
    target.identityVerifiedAt = status === 'verified' ? new Date() : null;
    await target.save();
    invalidateAuthUserCache(target._id.toString());

    await createNotification({
      userId: target._id,
      type: 'system',
      title:
        status === 'verified'
          ? 'Identity Verified! Official Seal Unlocked'
          : 'NID Verification Not Approved',
      message:
        status === 'verified'
          ? 'Congratulations! Your NID has been verified by our team. Your profile now displays the official Bechedaw Verified Seal & badge.'
          : `Your NID verification was rejected.${rejectionReason ? ` Reason: ${rejectionReason}` : ''} You can re-upload a clear document anytime in Profile Settings.`,
      link: target.role === 'seller' ? '/dashboard/seller/profile' : '/dashboard/user/profile',
      sendEmail: true,
    }).catch(() => {});

    res.json({
      success: true,
      message:
        status === 'verified'
          ? `${target.name} is now NID Verified!`
          : `Verification rejected for ${target.name}.`,
      data: target,
    });
  }),
);

// Get user wishlist populated with active listings & seller ratings
router.get(
  '/wishlist',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const user = await UserModel.findById(req.user!._id).populate({
      path: 'wishlist',
      populate: [
        { path: 'categoryId', select: 'name slug' },
        { path: 'sellerId', select: 'name businessName profileImage sellerStatus isIdentityVerified verificationStatus' },
      ],
    });
    const rawItems = ((user?.wishlist || []) as unknown as Array<Record<string, unknown> & { toObject?: () => Record<string, unknown>; sellerId?: unknown }>).filter(
      (item) => item && typeof item === 'object' && '_id' in item,
    );

    const sellerIds = Array.from(
      new Set(
        rawItems
          .map((item) => {
            const seller = item.sellerId as { _id?: unknown } | string | null | undefined;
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
        { $group: { _id: '$sellerId', avgRating: { $avg: '$rating' }, reviewCount: { $sum: 1 } } },
      ]);
      for (const s of stats) {
        ratingMap.set(String(s._id), {
          avgRating: Math.round(s.avgRating * 10) / 10,
          reviewCount: s.reviewCount,
        });
      }
    }

    const enriched = rawItems.map((item) => {
      const obj = typeof item.toObject === 'function' ? item.toObject() : item;
      const seller = obj.sellerId as { _id?: unknown } | string | null | undefined;
      const sid = seller && typeof seller === 'object' ? String(seller._id || '') : String(seller || '');
      const stat = ratingMap.get(sid);
      return {
        ...obj,
        sellerRating: stat ? stat.avgRating : null,
        sellerReviewCount: stat ? stat.reviewCount : 0,
      };
    });

    res.json({ success: true, data: enriched });
  }),
);

// Toggle listing in user wishlist
router.post(
  '/wishlist/:listingId',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const listingId = String(req.params.listingId);
    if (!mongoose.Types.ObjectId.isValid(listingId)) {
      throw new AppError(400, 'Invalid listing ID.');
    }

    const listing = await ListingModel.findById(listingId);
    if (!listing) throw new AppError(404, 'Listing not found.');

    const user = await UserModel.findById(req.user!._id);
    if (!user) throw new AppError(404, 'User not found.');

    const exists = user.wishlist.some((id: mongoose.Types.ObjectId) => id.toString() === listingId);
    if (exists) {
      user.wishlist = user.wishlist.filter(
        (id: mongoose.Types.ObjectId) => id.toString() !== listingId,
      );
    } else {
      user.wishlist.push(listing._id);
    }
    await user.save();
    invalidateAuthUserCache(user._id.toString());

    res.json({
      success: true,
      message: exists ? 'Removed from wishlist.' : 'Saved to wishlist.',
      data: {
        saved: !exists,
        wishlist: user.wishlist.map((id: mongoose.Types.ObjectId) => id.toString()),
      },
    });
  }),
);

// ================= ADMIN USER & SELLER MANAGEMENT =================

// Admin: list users (supports ?role=user|seller&sellerStatus=pending|approved|rejected&search=)
router.get(
  '/admin/list',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const { role, sellerStatus, search, page = '1', limit = '20' } = req.query;
    const filter: Record<string, unknown> = {};

    if (role && typeof role === 'string') filter.role = role;
    if (sellerStatus && typeof sellerStatus === 'string') filter.sellerStatus = sellerStatus;
    if (search && typeof search === 'string' && search.trim()) {
      const rx = safeContainsRegex(search);
      filter.$or = [{ name: rx }, { email: rx }, { businessName: rx }];
    }

    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(50, Math.max(1, Number(limit) || 20));
    const skip = (pageNum - 1) * limitNum;

    const selectCols = role === 'seller' ? '+nidNumber +nidDocumentUrl' : '';
    const [users, total] = await Promise.all([
      UserModel.find(filter).select(selectCols).sort({ createdAt: -1 }).skip(skip).limit(limitNum),
      UserModel.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: users,
      meta: { total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) },
    });
  }),
);

// Admin: view single user details + orders + listings
router.get(
  '/admin/:id',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const user = await UserModel.findById(req.params.id);
    if (!user) throw new AppError(404, 'User not found.');

    const [orders, listings, sales] = await Promise.all([
      OrderModel.find({ buyerId: user._id }).sort({ createdAt: -1 }).limit(20),
      ListingModel.find({ sellerId: user._id }).sort({ createdAt: -1 }).limit(20),
      OrderModel.find({ sellerId: user._id }).sort({ createdAt: -1 }).limit(20),
    ]);

    res.json({ success: true, data: { user, orders, listings, sales } });
  }),
);

// Admin: ban or unban user/seller
router.patch(
  '/admin/:id/ban',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const target = await UserModel.findById(req.params.id);
    if (!target) throw new AppError(404, 'User not found.');
    if (target.role === 'admin') {
      throw new AppError(400, 'Admin accounts cannot be banned.');
    }

    target.isBanned = typeof req.body?.isBanned === 'boolean' ? req.body.isBanned : !target.isBanned;
    await target.save();
    invalidateAuthUserCache(target._id.toString());

    res.json({
      success: true,
      message: target.isBanned ? 'Account suspended.' : 'Account reinstated.',
      data: target,
    });
  }),
);

// Admin: promote user to approved seller
router.patch(
  '/admin/:id/promote-seller',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const target = await UserModel.findById(req.params.id);
    if (!target) throw new AppError(404, 'User not found.');
    if (target.role === 'admin') throw new AppError(400, 'Cannot modify admin role.');

    target.role = 'seller';
    target.sellerStatus = 'approved';
    await target.save();
    invalidateAuthUserCache(target._id.toString());
    await syncSellerApplicationDecision({
      userId: target._id,
      status: 'approved',
      reviewedBy: req.user!._id,
      businessName: target.businessName || target.name,
      businessDescription: target.businessDescription,
    });

    await createNotification({
      userId: target._id,
      type: 'seller_approved',
      title: 'Promoted to Verified Seller!',
      message:
        'An administrator has promoted your account to a Verified Seller. You can now access the Seller Dashboard and create listings.',
      link: '/dashboard/seller',
      sendEmail: true,
    });

    res.json({
      success: true,
      message: 'User promoted to approved seller.',
      data: target,
    });
  }),
);

// Admin: demote seller back to buyer (preserves NID identity verification status so they stay a Verified Buyer and can re-apply later!)
router.patch(
  '/admin/:id/demote-buyer',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const target = await UserModel.findById(req.params.id);
    if (!target) throw new AppError(404, 'User not found.');
    if (target.role === 'admin') throw new AppError(400, 'Cannot modify admin role.');

    const wasVerified = Boolean(target.isIdentityVerified);
    target.role = 'user';
    target.sellerStatus = null;
    // Intentionally preserve isIdentityVerified, verificationStatus, identityVerifiedAt, nidNumber, nidDocumentUrl
    await target.save();
    invalidateAuthUserCache(target._id.toString());

    // Pause active listings so a buyer account doesn't receive new orders it cannot manage
    await ListingModel.updateMany(
      { sellerId: target._id, status: { $in: ['approved', 'active'] } },
      { $set: { status: 'pending', isFeatured: false, reservedBy: null, reservedUntil: null } },
    );
    await BrandPromotionModel.updateMany(
      { sellerId: target._id, status: 'active' },
      { $set: { isPaused: true } },
    );
    invalidateCachePrefix('listings:', 'categories:');

    await createNotification({
      userId: target._id,
      type: 'system',
      title: 'Account Switched to Buyer',
      message: wasVerified
        ? 'An administrator switched your account back to a Verified Buyer. Your NID Verified badge remains active, and you can re-apply to become a seller anytime.'
        : 'An administrator switched your account to a Buyer. You can apply to become a seller anytime from your dashboard.',
      link: '/dashboard/user/become-seller',
      sendEmail: true,
    }).catch(() => {});

    res.json({
      success: true,
      message: wasVerified
        ? 'Seller switched to Verified Buyer. They can re-apply anytime.'
        : 'Seller switched back to Buyer.',
      data: target,
    });
  }),
);

// Admin: directly approve/reject/suspend seller status
router.patch(
  '/admin/:id/seller-status',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const status = req.body.sellerStatus;
    if (!['approved', 'rejected', 'pending'].includes(status)) {
      throw new AppError(400, 'Invalid sellerStatus value.');
    }

    const target = await UserModel.findById(req.params.id);
    if (!target) throw new AppError(404, 'Seller not found.');
    if (target.role === 'admin') {
      throw new AppError(400, 'Cannot change seller status of an admin account.');
    }

    if (status === 'rejected') {
      // Rejected sellers are kept as Buyers (preserving any verified NID badge) so they can re-apply later
      target.role = 'user';
      target.sellerStatus = 'rejected';
      await ListingModel.updateMany(
        { sellerId: target._id, status: { $in: ['approved', 'active'] } },
        { $set: { status: 'pending', isFeatured: false, reservedBy: null, reservedUntil: null } },
      );
      await BrandPromotionModel.updateMany(
        { sellerId: target._id, status: 'active' },
        { $set: { isPaused: true } },
      );
      invalidateCachePrefix('listings:', 'categories:');
    } else {
      target.role = 'seller';
      target.sellerStatus = status;
    }
    await target.save();
    invalidateAuthUserCache(target._id.toString());

    if (status === 'approved' || status === 'rejected') {
      await syncSellerApplicationDecision({
        userId: target._id,
        status,
        reviewedBy: req.user!._id,
        businessName: target.businessName || target.name,
        businessDescription: target.businessDescription,
      });
    }

    if (status === 'approved' || status === 'rejected') {
      await createNotification({
        userId: target._id,
        type: status === 'approved' ? 'seller_approved' : 'seller_rejected',
        title:
          status === 'approved'
            ? 'Seller Account Approved!'
            : 'Seller Account Application Rejected',
        message:
          status === 'approved'
            ? 'Congratulations! Your seller account is approved. You can now list products on Bechedaw.com.'
            : 'Your seller application was rejected. Your account remains active as a Buyer, and you can re-apply anytime.',
        link: status === 'approved' ? '/dashboard/seller' : '/dashboard/user/become-seller',
        sendEmail: true,
      });
    }

    res.json({
      success: true,
      message:
        status === 'rejected'
          ? 'Seller rejected and kept as Buyer.'
          : `Seller status updated to ${status}.`,
      data: target,
    });
  }),
);

// Admin: permanently delete a buyer or seller account (cleans auth sessions, apps, notifications, unsold listings)
router.delete(
  '/admin/:id',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(400, 'Invalid user ID.');
    }

    const target = await UserModel.findById(id);
    if (!target) throw new AppError(404, 'User not found.');
    if (target.role === 'admin') {
      throw new AppError(400, 'Admin accounts cannot be deleted.');
    }
    if (target._id.toString() === req.user!._id.toString()) {
      throw new AppError(400, 'You cannot delete your own account.');
    }

    const targetObjectId = target._id;
    const targetIdStr = targetObjectId.toString();

    // Remove seller's listings cleanly: keep records referenced by orders (marked hidden/rejected), delete unused listings
    const sellerListings = await ListingModel.find({ sellerId: targetObjectId }).select('_id');
    const sellerListingIds = sellerListings.map((l) => l._id);
    if (sellerListingIds.length > 0) {
      await UserModel.updateMany(
        { wishlist: { $in: sellerListingIds } },
        { $pull: { wishlist: { $in: sellerListingIds } } },
      );
      const orderedListingIds = new Set(
        (await OrderModel.distinct('listingId', { listingId: { $in: sellerListingIds } })).map((v) =>
          String(v),
        ),
      );
      const deletableIds = sellerListingIds.filter((lid) => !orderedListingIds.has(String(lid)));
      const retainIds = sellerListingIds.filter((lid) => orderedListingIds.has(String(lid)));
      if (deletableIds.length > 0) {
        await ListingModel.deleteMany({ _id: { $in: deletableIds } });
      }
      if (retainIds.length > 0) {
        await ListingModel.updateMany(
          { _id: { $in: retainIds } },
          { $set: { status: 'rejected', isFeatured: false, reservedBy: null, reservedUntil: null } },
        );
      }
    }

    // Pause/expire active brand promotions & clean private data
    await BrandPromotionModel.updateMany(
      { sellerId: targetObjectId },
      { $set: { isPaused: true, status: 'expired' } },
    );
    await SellerApplicationModel.deleteMany({ userId: targetObjectId });
    await NotificationModel.deleteMany({ userId: targetObjectId });

    // Delete chat conversations involving this user
    const convIds = await ConversationModel.find({ participants: targetObjectId }).distinct('_id');
    if (convIds.length > 0) {
      await MessageModel.deleteMany({ conversationId: { $in: convIds } });
      await ConversationModel.deleteMany({ _id: { $in: convIds } });
    }

    // Delete BetterAuth sessions & linked accounts
    try {
      const db = getMongoDb();
      const userIdMatch = { $in: [targetObjectId, targetIdStr] };
      await Promise.all([
        db.collection('session').deleteMany({ userId: userIdMatch }),
        db.collection('account').deleteMany({ userId: userIdMatch }),
      ]);
    } catch {
      // Non-fatal fallback if native collection isn't populated
    }

    await UserModel.findByIdAndDelete(targetObjectId);
    invalidateAuthUserCache(targetIdStr);
    invalidateCachePrefix('listings:', 'categories:');

    res.json({
      success: true,
      message: `${target.name} has been deleted permanently.`,
    });
  }),
);

export const userRoutes = router;
