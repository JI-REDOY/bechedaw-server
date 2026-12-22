import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { invalidateAuthUserCache, requireAuth, requireRole } from '../../middlewares/auth.middleware.js';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { SellerApplicationModel } from './sellerApplication.model.js';
import { UserModel } from '../users/user.model.js';
import { ListingModel } from '../listings/listing.model.js';
import { BrandPromotionModel } from '../brandPromotions/brandPromotion.model.js';
import { invalidateCachePrefix } from '../../utils/cache.js';
import { createNotification } from '../notifications/notification.service.js';
import { AppError } from '../../utils/appError.js';
import { proxyDocumentResponse } from '../../config/cloudinary.js';

const router = Router();

const applySchema = z.object({
  businessName: z.string().min(2, 'Business name is required').max(120),
  businessDescription: z.string().min(10, 'Describe what you plan to sell').max(800),
  nidOrDocument: z.string().min(4, 'NID number or uploaded document URL is required').max(500),
});

const reviewSchema = z.object({
  status: z.enum(['approved', 'rejected']),
  rejectionReason: z.string().max(400).optional().default(''),
});

// User: submit Become a Seller application
router.post(
  '/',
  requireAuth,
  validateRequest(applySchema),
  asyncHandler(async (req: Request, res: Response) => {
    const user = req.user!;

    if (user.role === 'admin') {
      throw new AppError(400, 'Admin accounts do not need a seller application.');
    }
    if (user.role === 'seller' && user.sellerStatus === 'approved') {
      throw new AppError(400, 'Your account is already an approved seller.');
    }

    const existingPending = await SellerApplicationModel.findOne({
      userId: user._id,
      status: 'pending',
    });
    if (existingPending) {
      throw new AppError(409, 'You already have a pending seller application under review.');
    }

    const application = await SellerApplicationModel.create({
      userId: user._id,
      businessName: req.body.businessName,
      businessDescription: req.body.businessDescription,
      nidOrDocument: req.body.nidOrDocument,
      status: 'pending',
    });

    // Save preview business metadata on user document
    await UserModel.findByIdAndUpdate(user._id, {
      $set: {
        businessName: req.body.businessName,
        businessDescription: req.body.businessDescription,
        ...(user.role === 'seller' ? { sellerStatus: 'pending' } : {}),
      },
    });
    invalidateAuthUserCache(user._id.toString());

    res.status(201).json({
      success: true,
      message: 'Seller application submitted! An admin will review it shortly.',
      data: application,
    });
  }),
);

// User: view own application history & latest status
router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const latest = await SellerApplicationModel.findOne({ userId: req.user!._id }).sort({
      createdAt: -1,
    });
    res.json({
      success: true,
      data: {
        application: latest,
        role: req.user!.role,
        sellerStatus: req.user!.sellerStatus,
      },
    });
  }),
);

// Admin: list seller applications
router.get(
  '/admin',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const { status } = req.query;
    const filter: Record<string, unknown> = {};
    if (status && typeof status === 'string' && ['pending', 'approved', 'rejected'].includes(status)) {
      filter.status = status;
    }

    const apps = await SellerApplicationModel.find(filter)
      .populate(
        'userId',
        'name email profileImage phone address role sellerStatus isBanned isIdentityVerified verificationStatus +nidNumber +nidDocumentUrl',
      )
      .populate('reviewedBy', 'name email')
      .sort({ createdAt: -1 });

    res.json({ success: true, data: apps });
  }),
);

// Admin: securely stream a seller application document (supports PDF & images)
router.get(
  '/admin/:id/document',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const appDoc = await SellerApplicationModel.findById(req.params.id);
    if (!appDoc || !appDoc.nidOrDocument || !appDoc.nidOrDocument.startsWith('http')) {
      throw new AppError(404, 'Application document not found.');
    }
    try {
      await proxyDocumentResponse(res, appDoc.nidOrDocument, `seller-doc-${appDoc._id.toString().slice(-6)}`);
    } catch {
      throw new AppError(502, 'Could not load application document from storage.');
    }
  }),
);

// Admin: approve or reject a seller application
router.patch(
  '/admin/:id/review',
  requireAuth,
  requireRole('admin'),
  validateRequest(reviewSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const appDoc = await SellerApplicationModel.findById(req.params.id);
    if (!appDoc) throw new AppError(404, 'Seller application not found.');

    const { status, rejectionReason } = req.body;
    appDoc.status = status;
    appDoc.rejectionReason = status === 'rejected' ? rejectionReason : '';
    appDoc.reviewedBy = req.user!._id;
    appDoc.reviewedAt = new Date();
    await appDoc.save();

    const applicant = await UserModel.findById(appDoc.userId);
    if (applicant) {
      if (status === 'approved') {
        applicant.role = 'seller';
        applicant.sellerStatus = 'approved';
        applicant.businessName = appDoc.businessName;
        applicant.businessDescription = appDoc.businessDescription;
        // Seller applications already supply NID/document — grant Verified Identity Seal automatically
        if (appDoc.nidOrDocument) {
          applicant.isIdentityVerified = true;
          applicant.verificationStatus = 'verified';
          applicant.verificationRejectionReason = '';
          applicant.identityVerifiedAt = applicant.identityVerifiedAt || new Date();
          if (appDoc.nidOrDocument.startsWith('http')) {
            applicant.nidDocumentUrl = applicant.nidDocumentUrl || appDoc.nidOrDocument;
          } else {
            applicant.nidNumber = applicant.nidNumber || appDoc.nidOrDocument;
          }
        }
      } else {
        // Rejected applicants stay Buyers (preserving any existing NID verified badge!) so they can re-apply later
        if (applicant.role !== 'admin') {
          applicant.role = 'user';
          applicant.sellerStatus = 'rejected';
          await ListingModel.updateMany(
            { sellerId: applicant._id, status: { $in: ['approved', 'active'] } },
            { $set: { status: 'pending', isFeatured: false, reservedBy: null, reservedUntil: null } },
          );
          await BrandPromotionModel.updateMany(
            { sellerId: applicant._id, status: 'active' },
            { $set: { isPaused: true } },
          );
          invalidateCachePrefix('listings:', 'categories:');
        }
      }
      await applicant.save();
      invalidateAuthUserCache(applicant._id.toString());

      await createNotification({
        userId: applicant._id,
        type: status === 'approved' ? 'seller_approved' : 'seller_rejected',
        title:
          status === 'approved'
            ? 'Seller Application Approved!'
            : 'Seller Application Not Approved',
        message:
          status === 'approved'
            ? `Your store "${appDoc.businessName}" is now verified! You can start listing products on Bechedaw.com.`
            : `Your seller application for "${appDoc.businessName}" was rejected. Your account remains active as a Buyer, and you can re-apply anytime.${rejectionReason ? ` Reason: ${rejectionReason}` : ''}`,
        link: status === 'approved' ? '/dashboard/seller' : '/dashboard/user/become-seller',
        sendEmail: true,
      });
    }

    res.json({
      success: true,
      message: `Seller application ${status}.`,
      data: appDoc,
    });
  }),
);

export const sellerApplicationRoutes = router;
