import { Request, Response, Router } from 'express';
import { z } from 'zod';
import mongoose from 'mongoose';
import {
  invalidateAuthUserCache,
  requireAuth,
  requireRole,
} from '../../middlewares/auth.middleware.js';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ListingReportModel } from './report.model.js';
import { ListingModel } from '../listings/listing.model.js';
import { UserModel } from '../users/user.model.js';
import { createNotification } from '../notifications/notification.service.js';
import { invalidateCachePrefix } from '../../utils/cache.js';
import { AppError } from '../../utils/appError.js';

const router = Router();

const createReportSchema = z.object({
  listingId: z.string().refine((v) => mongoose.Types.ObjectId.isValid(v), 'Valid listingId required'),
  reason: z.enum(['fake', 'scam', 'wrong_condition', 'overpriced', 'prohibited', 'other']),
  details: z.string().trim().max(400).optional().default(''),
});

const resolveReportSchema = z.object({
  action: z.enum(['dismiss', 'reject_listing', 'ban_seller', 'warn_buyer', 'ban_buyer']),
  resolutionNote: z.string().trim().max(300).optional().default(''),
});

// Authenticated user flags a suspicious listing
router.post(
  '/',
  requireAuth,
  validateRequest(createReportSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const reporter = req.user!;
    const { listingId, reason, details } = req.body;

    const listing = await ListingModel.findById(listingId);
    if (!listing) throw new AppError(404, 'Listing not found.');
    if (listing.sellerId.toString() === reporter._id.toString()) {
      throw new AppError(400, 'You cannot report your own listing.');
    }

    const existing = await ListingReportModel.findOne({
      listingId: listing._id,
      reporterId: reporter._id,
      status: 'open',
    });
    if (existing) {
      throw new AppError(409, 'You already have an open report on this listing.');
    }

    const report = await ListingReportModel.create({
      listingId: listing._id,
      reporterId: reporter._id,
      sellerId: listing.sellerId,
      reason,
      details,
      status: 'open',
    });

    const admins = await UserModel.find({ role: 'admin', isBanned: false }).select('_id');
    await Promise.allSettled(
      admins.map((admin) =>
        createNotification({
          userId: admin._id,
          type: 'listing_reported',
          title: `Listing Reported (${reason.replace('_', ' ')})`,
          message: `${reporter.name} flagged "${listing.title}" for review.`,
          link: `/dashboard/admin/reports?highlight=${report._id}`,
        }),
      ),
    );

    res.status(201).json({
      success: true,
      message: 'Report submitted. Our admin team will review this listing shortly.',
      data: report,
    });
  }),
);

// Admin: view all reports
router.get(
  '/admin',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const { status = 'open' } = req.query;
    const filter: Record<string, unknown> = {};
    if (typeof status === 'string' && ['open', 'dismissed', 'action_taken'].includes(status)) {
      filter.status = status;
    }

    const [reports, counts] = await Promise.all([
      ListingReportModel.find(filter)
        .populate('listingId', 'title images price status location condition')
        .populate('reporterId', 'name email profileImage')
        .populate('sellerId', 'name email businessName isBanned')
        .populate('reportedUserId', 'name email profileImage isBanned violationCount')
        .populate('reviewedBy', 'name')
        .sort({ createdAt: -1 })
        .limit(100),
      ListingReportModel.aggregate<{ _id: string; count: number }>([
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
    ]);

    const summary = { open: 0, dismissed: 0, action_taken: 0 };
    for (const row of counts) {
      if (row._id in summary) summary[row._id as keyof typeof summary] = row.count;
    }

    res.json({ success: true, data: reports, meta: summary });
  }),
);

// Admin: dismiss report, hide/reject listing, or ban seller
router.patch(
  '/admin/:id/resolve',
  requireAuth,
  requireRole('admin'),
  validateRequest(resolveReportSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) throw new AppError(400, 'Invalid report ID.');

    const report = await ListingReportModel.findById(id);
    if (!report) throw new AppError(404, 'Report not found.');

    const { action, resolutionNote } = req.body;
    const listing = await ListingModel.findById(report.listingId);

    if (action === 'dismiss') {
      report.status = 'dismissed';
      report.resolutionNote = resolutionNote || 'Reviewed — no policy violation found.';
    } else if (action === 'warn_buyer') {
      if (report.reportType !== 'buyer_violation' || !report.reportedUserId) {
        throw new AppError(400, 'This report is not a buyer violation report.');
      }
      report.status = 'action_taken';
      report.resolutionNote = resolutionNote || 'Official warning issued to buyer by Admin.';
      await createNotification({
        userId: report.reportedUserId,
        type: 'violation_warning',
        title: 'Official Admin Warning: Marketplace Policy',
        message:
          resolutionNote ||
          `Admin reviewed your cancellation of an accepted offer${listing ? ` on "${listing.title}"` : ''}. Please only make offers you intend to complete. Repeated violations may result in account suspension.`,
        link: report.offerId ? `/dashboard/user/offers?highlight=${report.offerId}` : '/dashboard/user/offers',
      });
    } else if (action === 'ban_buyer') {
      if (report.reportType !== 'buyer_violation' || !report.reportedUserId) {
        throw new AppError(400, 'This report is not a buyer violation report.');
      }
      const buyer = await UserModel.findById(report.reportedUserId);
      if (buyer && buyer.role === 'admin') {
        throw new AppError(403, 'Admin accounts cannot be banned.');
      }
      report.status = 'action_taken';
      report.resolutionNote = resolutionNote || 'Buyer account banned due to repeated violations.';
      if (buyer) {
        buyer.isBanned = true;
        await buyer.save();
        invalidateAuthUserCache(buyer._id.toString());
        await createNotification({
          userId: buyer._id,
          type: 'violation_warning',
          title: 'Account Restricted Due to Policy Violations',
          message:
            resolutionNote ||
            'Your account has been suspended following repeated marketplace violations.',
          link: '/dashboard/user/offers',
        });
      }
      await ListingReportModel.updateMany(
        {
          reportedUserId: report.reportedUserId,
          reportType: 'buyer_violation',
          status: 'open',
          _id: { $ne: report._id },
        },
        {
          $set: {
            status: 'action_taken',
            resolutionNote: 'Resolved together with buyer ban.',
            reviewedBy: req.user!._id,
            reviewedAt: new Date(),
          },
        },
      );
    } else if (action === 'reject_listing') {
      if (report.reportType === 'buyer_violation') {
        throw new AppError(400, 'Cannot hide listing for a buyer violation report.');
      }
      report.status = 'action_taken';
      report.resolutionNote = resolutionNote || 'Listing hidden due to policy violation.';
      if (listing) {
        listing.status = 'rejected';
        listing.isFeatured = false;
        listing.rejectionReason =
          resolutionNote || 'Hidden after community safety review.';
        await listing.save();
        invalidateCachePrefix('listings:', 'categories:');
        await createNotification({
          userId: listing.sellerId,
          type: 'listing_rejected',
          title: 'Listing Removed After Review',
          message: `Your listing "${listing.title}" was taken down following a report review. Note: ${listing.rejectionReason}`,
          link: `/dashboard/seller/listings?highlight=${listing._id}`,
        });
      }
      // Close any sibling open reports on the same listing
      await ListingReportModel.updateMany(
        {
          listingId: report.listingId,
          reportType: { $ne: 'buyer_violation' },
          status: 'open',
          _id: { $ne: report._id },
        },
        {
          $set: {
            status: 'action_taken',
            resolutionNote: 'Resolved together with listing takedown.',
            reviewedBy: req.user!._id,
            reviewedAt: new Date(),
          },
        },
      );
    } else if (action === 'ban_seller') {
      if (report.reportType === 'buyer_violation') {
        throw new AppError(400, 'Cannot ban seller for a buyer violation report.');
      }
      const seller = await UserModel.findById(report.sellerId);
      if (seller && seller.role === 'admin') {
        throw new AppError(403, 'Admin accounts cannot be banned.');
      }
      report.status = 'action_taken';
      report.resolutionNote = resolutionNote || 'Seller banned and listing removed.';
      if (seller) {
        seller.isBanned = true;
        await seller.save();
        invalidateAuthUserCache(seller._id.toString());
        await ListingModel.updateMany(
          { sellerId: seller._id, status: { $in: ['approved', 'active', 'pending'] } },
          { $set: { status: 'rejected', isFeatured: false, rejectionReason: 'Seller account suspended.' } },
        );
        invalidateCachePrefix('listings:', 'categories:');
      }
      await ListingReportModel.updateMany(
        {
          sellerId: report.sellerId,
          reportType: { $ne: 'buyer_violation' },
          status: 'open',
          _id: { $ne: report._id },
        },
        {
          $set: {
            status: 'action_taken',
            resolutionNote: 'Resolved together with seller ban.',
            reviewedBy: req.user!._id,
            reviewedAt: new Date(),
          },
        },
      );
    }

    report.reviewedBy = req.user!._id;
    report.reviewedAt = new Date();
    await report.save();

    res.json({ success: true, message: 'Report resolved.', data: report });
  }),
);

export const reportRoutes = router;
