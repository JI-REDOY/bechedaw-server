import { Request, Response, Router } from 'express';
import { z } from 'zod';
import mongoose from 'mongoose';
import { requireAuth, requireRole } from '../../middlewares/auth.middleware.js';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { UserModel } from './user.model.js';
import { ListingModel } from '../listings/listing.model.js';
import { OrderModel } from '../orders/order.model.js';
import { AppError } from '../../utils/appError.js';
import { createNotification } from '../notifications/notification.service.js';

const router = Router();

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

    res.json({ success: true, message: 'Profile updated successfully.', data: updated });
  }),
);

// Get user wishlist populated with active listings
router.get(
  '/wishlist',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const user = await UserModel.findById(req.user!._id).populate({
      path: 'wishlist',
      populate: [
        { path: 'categoryId', select: 'name slug' },
        { path: 'sellerId', select: 'name businessName profileImage sellerStatus' },
      ],
    });
    res.json({ success: true, data: user?.wishlist || [] });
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

    res.json({
      success: true,
      message: exists ? 'Removed from wishlist.' : 'Saved to wishlist.',
      data: { saved: !exists, wishlist: user.wishlist },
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
      const rx = new RegExp(search.trim(), 'i');
      filter.$or = [{ name: rx }, { email: rx }, { businessName: rx }];
    }

    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(50, Math.max(1, Number(limit) || 20));
    const skip = (pageNum - 1) * limitNum;

    const [users, total] = await Promise.all([
      UserModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limitNum),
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

    target.isBanned = typeof req.body.isBanned === 'boolean' ? req.body.isBanned : !target.isBanned;
    await target.save();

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

    target.role = 'seller';
    target.sellerStatus = status;
    await target.save();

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
            : 'Your seller account status has been set to rejected by an administrator.',
        link: status === 'approved' ? '/dashboard/seller' : '/dashboard/user/become-seller',
        sendEmail: true,
      });
    }

    res.json({ success: true, message: `Seller status updated to ${status}.`, data: target });
  }),
);

export const userRoutes = router;
