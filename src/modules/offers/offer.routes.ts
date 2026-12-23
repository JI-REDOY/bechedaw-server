import { Request, Response, Router } from 'express';
import { z } from 'zod';
import mongoose from 'mongoose';
import { requireApprovedSeller, requireAuth } from '../../middlewares/auth.middleware.js';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { OfferModel } from './offer.model.js';
import { ListingModel } from '../listings/listing.model.js';
import { ListingReportModel } from '../reports/report.model.js';
import { UserModel } from '../users/user.model.js';
import { createNotification } from '../notifications/notification.service.js';
import { AppError } from '../../utils/appError.js';

const router = Router();
const OFFER_ACCEPTED_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours to complete checkout
const MAX_COUNTERS_PER_SIDE = 5;

const createOfferSchema = z.object({
  listingId: z.string().refine((v) => mongoose.Types.ObjectId.isValid(v), 'Valid listingId required'),
  offeredPrice: z.coerce.number().finite().positive('Offer price must be greater than 0'),
  buyerNote: z.string().trim().max(250).optional().default(''),
});

const sellerRespondSchema = z.object({
  action: z.enum(['accept', 'counter', 'decline']),
  counterPrice: z.coerce.number().finite().positive().optional(),
  sellerNote: z.string().trim().max(250).optional().default(''),
});

const buyerRespondSchema = z.object({
  action: z.enum(['accept_counter', 'counter', 'cancel']),
  counterPrice: z.coerce.number().finite().positive().optional(),
  buyerNote: z.string().trim().max(250).optional().default(''),
});

// Buyer submits initial offer (or sends a counter-offer if replacing an active countered offer)
router.post(
  '/',
  requireAuth,
  validateRequest(createOfferSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const buyer = req.user!;
    const { listingId, offeredPrice, buyerNote } = req.body;

    const listing = await ListingModel.findById(listingId);
    if (!listing) throw new AppError(404, 'Listing not found.');
    if (!['approved', 'active'].includes(listing.status)) {
      throw new AppError(400, 'This listing is no longer open for offers.');
    }
    if (listing.sellerId.toString() === buyer._id.toString()) {
      throw new AppError(400, 'You cannot make an offer on your own listing.');
    }

    const roundedOffer = Math.round(Number(offeredPrice));
    if (roundedOffer >= listing.price) {
      throw new AppError(
        400,
        `Your offer must be below the listed price (৳${listing.price.toLocaleString('en-US')}). You can click Buy Now directly!`,
      );
    }
    const minAllowed = Math.max(50, Math.round(listing.price * 0.25));
    if (roundedOffer < minAllowed) {
      throw new AppError(
        400,
        `Please enter a fair offer of at least ৳${minAllowed.toLocaleString('en-US')} (25% of asking price).`,
      );
    }

    // Check existing open offer by this buyer on this listing (enforces 5-counter limit strictly!)
    let offer = await OfferModel.findOne({
      listingId: listing._id,
      buyerId: buyer._id,
      status: { $in: ['pending', 'countered'] },
    });

    if (offer) {
      // Only allow updating via POST when it's a valid counter back (anti-spam/limit bypass guard)
      if (offer.buyerCounterCount >= MAX_COUNTERS_PER_SIDE) {
        throw new AppError(
          400,
          `Maximum of ${MAX_COUNTERS_PER_SIDE} counter offers reached for this product. Accept the seller's price or cancel.`,
        );
      }
      if (offer.lastOfferedBy === 'buyer') {
        throw new AppError(
          400,
          'Please wait for the seller to respond before sending another counter offer.',
        );
      }
      if (offer.counterPrice && roundedOffer >= offer.counterPrice) {
        throw new AppError(
          400,
          `Your counter must be below the seller's price (৳${offer.counterPrice.toLocaleString('en-US')}). You can accept their counter directly!`,
        );
      }
      offer.buyerCounterCount = (offer.buyerCounterCount || 0) + 1;
      offer.offeredPrice = roundedOffer;
      offer.buyerNote = buyerNote;
      offer.listingPriceSnapshot = listing.price;
      offer.lastOfferedBy = 'buyer';
      offer.status = 'pending';
      offer.agreedPrice = null;
      offer.expiresAt = null;
      offer.history.push({ by: 'buyer', price: roundedOffer, note: buyerNote, at: new Date() });
      await offer.save();
    } else {
      offer = await OfferModel.create({
        listingId: listing._id,
        buyerId: buyer._id,
        sellerId: listing.sellerId,
        listingPriceSnapshot: listing.price,
        offeredPrice: roundedOffer,
        buyerNote,
        buyerCounterCount: 0,
        sellerCounterCount: 0,
        lastOfferedBy: 'buyer',
        history: [{ by: 'buyer', price: roundedOffer, note: buyerNote, at: new Date() }],
        status: 'pending',
      });
    }

    const isCounter = (offer.buyerCounterCount || 0) > 0;
    await createNotification({
      userId: listing.sellerId,
      type: 'offer_received',
      title: isCounter
        ? `Buyer Counter (${offer.buyerCounterCount}/${MAX_COUNTERS_PER_SIDE}): ৳${roundedOffer.toLocaleString('en-US')}`
        : `New Offer: ৳${roundedOffer.toLocaleString('en-US')}`,
      message: `${buyer.name} ${isCounter ? 'countered with' : 'offered'} ৳${roundedOffer.toLocaleString('en-US')} on "${listing.title}" (listed at ৳${listing.price.toLocaleString('en-US')}).`,
      link: `/dashboard/seller/offers?highlight=${offer._id}`,
    });

    res.status(201).json({
      success: true,
      message: isCounter
        ? `Counter offer (${offer.buyerCounterCount}/${MAX_COUNTERS_PER_SIDE}) sent to seller!`
        : 'Your offer has been sent to the seller!',
      data: offer,
    });
  }),
);

// Buyer's sent offers
router.get(
  '/my-sent',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const now = new Date();
    const offers = await OfferModel.find({ buyerId: req.user!._id })
      .populate('listingId', 'title images price condition status location')
      .populate('sellerId', 'name businessName profileImage isIdentityVerified')
      .sort({ updatedAt: -1 });

    const expiredIds = offers
      .filter((o) => o.status === 'accepted' && o.expiresAt && o.expiresAt.getTime() < now.getTime())
      .map((o) => o._id);
    if (expiredIds.length > 0) {
      await OfferModel.updateMany({ _id: { $in: expiredIds } }, { $set: { status: 'cancelled' } });
    }

    const normalized = offers.map((o) => {
      const obj = o.toObject();
      if (expiredIds.some((eid) => eid.toString() === o._id.toString())) {
        obj.status = 'cancelled';
      }
      return obj;
    });

    res.json({ success: true, data: normalized });
  }),
);

// Seller's received offers
router.get(
  '/my-received',
  requireAuth,
  requireApprovedSeller,
  asyncHandler(async (req: Request, res: Response) => {
    const offers = await OfferModel.find({ sellerId: req.user!._id })
      .populate('listingId', 'title images price condition status location')
      .populate('buyerId', 'name profileImage isIdentityVerified')
      .sort({ updatedAt: -1 });

    res.json({ success: true, data: offers });
  }),
);

// Current buyer's latest open/accepted offer for a specific listing (used on detail + checkout)
router.get(
  '/listing/:listingId',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const listingId = String(req.params.listingId);
    if (!mongoose.Types.ObjectId.isValid(listingId)) {
      throw new AppError(400, 'Invalid listingId.');
    }

    const offer = await OfferModel.findOne({
      listingId: new mongoose.Types.ObjectId(listingId),
      buyerId: req.user!._id,
      status: { $in: ['pending', 'countered', 'accepted'] },
    }).sort({ updatedAt: -1 });

    if (
      offer &&
      offer.status === 'accepted' &&
      offer.expiresAt &&
      offer.expiresAt.getTime() < Date.now()
    ) {
      offer.status = 'cancelled';
      await offer.save();
      return res.json({ success: true, data: null });
    }

    res.json({ success: true, data: offer || null });
  }),
);

// Seller responds: accept, counter (max 5!), or decline
router.patch(
  '/:id/respond',
  requireAuth,
  requireApprovedSeller,
  validateRequest(sellerRespondSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) throw new AppError(400, 'Invalid offer ID.');

    const offer = await OfferModel.findById(id).populate('listingId', 'title price status');
    if (!offer) throw new AppError(404, 'Offer not found.');
    if (offer.sellerId.toString() !== req.user!._id.toString()) {
      throw new AppError(403, 'You can only respond to offers on your own listings.');
    }
    if (!['pending', 'countered'].includes(offer.status)) {
      throw new AppError(400, `This offer is already ${offer.status}.`);
    }

    const listing = offer.listingId as unknown as {
      _id: mongoose.Types.ObjectId;
      title: string;
      price: number;
      status: string;
    };
    const { action, counterPrice, sellerNote } = req.body;

    if (action === 'accept') {
      if (offer.lastOfferedBy !== 'buyer') {
        throw new AppError(400, 'Waiting for the buyer to respond to your counter offer.');
      }
      if (!['approved', 'active'].includes(listing.status)) {
        throw new AppError(400, 'Listing is no longer available to accept offers.');
      }
      offer.status = 'accepted';
      offer.agreedPrice = offer.offeredPrice;
      offer.sellerNote = sellerNote;
      offer.expiresAt = new Date(Date.now() + OFFER_ACCEPTED_TTL_MS);
      await offer.save();

      await createNotification({
        userId: offer.buyerId,
        type: 'offer_accepted',
        title: `Offer Accepted! ৳${offer.agreedPrice.toLocaleString('en-US')}`,
        message: `Seller accepted your offer on "${listing.title}". Complete checkout within 24 hours at the agreed price!`,
        link: `/listings/${listing._id}`,
      });
    } else if (action === 'counter') {
      if (offer.lastOfferedBy !== 'buyer') {
        throw new AppError(400, 'You already sent a counter offer. Wait for the buyer to reply.');
      }
      if ((offer.sellerCounterCount || 0) >= MAX_COUNTERS_PER_SIDE) {
        throw new AppError(
          400,
          `You have reached the maximum of ${MAX_COUNTERS_PER_SIDE} counter offers on this product. Accept or decline instead.`,
        );
      }
      const roundedCounter = Math.round(Number(counterPrice || 0));
      if (!roundedCounter || roundedCounter <= offer.offeredPrice || roundedCounter >= listing.price) {
        throw new AppError(
          400,
          `Counter price must be between ৳${offer.offeredPrice.toLocaleString('en-US')} and ৳${listing.price.toLocaleString('en-US')}.`,
        );
      }
      offer.sellerCounterCount = (offer.sellerCounterCount || 0) + 1;
      offer.status = 'countered';
      offer.counterPrice = roundedCounter;
      offer.sellerNote = sellerNote;
      offer.lastOfferedBy = 'seller';
      offer.history.push({ by: 'seller', price: roundedCounter, note: sellerNote, at: new Date() });
      await offer.save();

      await createNotification({
        userId: offer.buyerId,
        type: 'offer_countered',
        title: `Counter Offer (${offer.sellerCounterCount}/${MAX_COUNTERS_PER_SIDE}): ৳${roundedCounter.toLocaleString('en-US')}`,
        message: `Seller countered with ৳${roundedCounter.toLocaleString('en-US')} on "${listing.title}".`,
        link: `/dashboard/user/offers?highlight=${offer._id}`,
      });
    } else {
      offer.status = 'declined';
      offer.sellerNote = sellerNote;
      await offer.save();

      await createNotification({
        userId: offer.buyerId,
        type: 'offer_declined',
        title: 'Offer Declined',
        message: `Your offer on "${listing.title}" was declined by the seller.`,
        link: `/dashboard/user/offers?highlight=${offer._id}`,
      });
    }

    res.json({ success: true, message: `Offer ${offer.status}.`, data: offer });
  }),
);

// Buyer responds: accept_counter, counter back (max 5!), or cancel
router.patch(
  '/:id/buyer-respond',
  requireAuth,
  validateRequest(buyerRespondSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) throw new AppError(400, 'Invalid offer ID.');

    const offer = await OfferModel.findById(id).populate('listingId', 'title price status');
    if (!offer) throw new AppError(404, 'Offer not found.');
    if (offer.buyerId.toString() !== req.user!._id.toString()) {
      throw new AppError(403, 'Not authorized for this offer.');
    }

    const listing = offer.listingId as unknown as {
      _id: mongoose.Types.ObjectId;
      title: string;
      price: number;
      status: string;
    };
    const { action, counterPrice, buyerNote } = req.body;
    let violationWarning = false;
    let violationCount: number | undefined;

    if (action === 'accept_counter') {
      if (offer.status !== 'countered' || !offer.counterPrice || offer.lastOfferedBy !== 'seller') {
        throw new AppError(400, 'No active counter offer to accept.');
      }
      if (!['approved', 'active'].includes(listing.status)) {
        throw new AppError(400, 'This listing is no longer available.');
      }
      offer.status = 'accepted';
      offer.agreedPrice = offer.counterPrice;
      offer.expiresAt = new Date(Date.now() + OFFER_ACCEPTED_TTL_MS);
      await offer.save();

      await createNotification({
        userId: offer.sellerId,
        type: 'offer_accepted',
        title: `Counter Accepted: ৳${offer.agreedPrice.toLocaleString('en-US')}`,
        message: `Buyer accepted your counter offer on "${listing.title}" and can now complete checkout within 24h.`,
        link: `/dashboard/seller/offers?highlight=${offer._id}`,
      });
    } else if (action === 'counter') {
      if (offer.status !== 'countered' || offer.lastOfferedBy !== 'seller') {
        throw new AppError(400, 'Wait for the seller to counter before replying.');
      }
      if ((offer.buyerCounterCount || 0) >= MAX_COUNTERS_PER_SIDE) {
        throw new AppError(
          400,
          `You have reached the maximum of ${MAX_COUNTERS_PER_SIDE} counter offers on this product. Accept the seller's price or cancel.`,
        );
      }
      const roundedCounter = Math.round(Number(counterPrice || 0));
      const minAllowed = Math.max(50, Math.round(listing.price * 0.25));
      const upperLimit = offer.counterPrice || listing.price;
      if (!roundedCounter || roundedCounter < minAllowed || roundedCounter >= upperLimit) {
        throw new AppError(
          400,
          `Counter price must be between ৳${minAllowed.toLocaleString('en-US')} and ৳${upperLimit.toLocaleString('en-US')}.`,
        );
      }
      offer.buyerCounterCount = (offer.buyerCounterCount || 0) + 1;
      offer.offeredPrice = roundedCounter;
      offer.buyerNote = buyerNote;
      offer.lastOfferedBy = 'buyer';
      offer.status = 'pending';
      offer.history.push({ by: 'buyer', price: roundedCounter, note: buyerNote, at: new Date() });
      await offer.save();

      await createNotification({
        userId: offer.sellerId,
        type: 'offer_received',
        title: `Buyer Counter (${offer.buyerCounterCount}/${MAX_COUNTERS_PER_SIDE}): ৳${roundedCounter.toLocaleString('en-US')}`,
        message: `Buyer countered with ৳${roundedCounter.toLocaleString('en-US')} on "${listing.title}".`,
        link: `/dashboard/seller/offers?highlight=${offer._id}`,
      });
    } else {
      if (!['pending', 'countered', 'accepted'].includes(offer.status)) {
        throw new AppError(400, 'Offer cannot be cancelled in its current state.');
      }
      const wasAccepted = offer.status === 'accepted';
      const cancelledAmount = offer.agreedPrice || offer.counterPrice || offer.offeredPrice;
      offer.status = 'cancelled';
      offer.expiresAt = null;
      await offer.save();

      if (wasAccepted) {
        violationWarning = true;
        const updatedBuyer = await UserModel.findByIdAndUpdate(
          req.user!._id,
          { $inc: { violationCount: 1 }, $set: { lastViolationAt: new Date() } },
          { new: true },
        ).select('name email violationCount');

        violationCount = updatedBuyer?.violationCount ?? 1;
        const buyerName = updatedBuyer?.name || req.user!.name || 'Buyer';

        // 1. Auto-file a bad report for Admin review
        const report = await ListingReportModel.create({
          reportType: 'buyer_violation',
          listingId: listing._id,
          reporterId: offer.sellerId,
          sellerId: offer.sellerId,
          reportedUserId: req.user!._id,
          offerId: offer._id,
          reason: 'accepted_offer_cancelled',
          details: `Auto-generated buyer violation report: ${buyerName} cancelled an accepted offer (৳${cancelledAmount.toLocaleString('en-US')}) on "${listing.title}" after the seller had accepted it. Total violations: ${violationCount}.`,
          status: 'open',
        });

        // 2. Notify all active Admins + 3. Send violation warning to Buyer + 4. Heads-up to Seller
        const admins = await UserModel.find({ role: 'admin', isBanned: false }).select('_id');
        await Promise.allSettled([
          ...admins.map((admin) =>
            createNotification({
              userId: admin._id,
              type: 'buyer_violation',
              title: `Buyer Violation: Accepted Offer Cancelled (#${violationCount})`,
              message: `${buyerName} cancelled an accepted offer (৳${cancelledAmount.toLocaleString('en-US')}) on "${listing.title}". A violation report has been opened for review.`,
              link: `/dashboard/admin/reports?highlight=${report._id}`,
            }),
          ),
          createNotification({
            userId: req.user!._id,
            type: 'violation_warning',
            title: `Policy Warning: Accepted Offer Cancelled (#${violationCount})`,
            message: `You cancelled an accepted offer (৳${cancelledAmount.toLocaleString('en-US')}) on "${listing.title}". Cancelling after seller acceptance is a policy violation and has been reported to Admin (Warning #${violationCount}). Repeated violations may lead to account suspension.`,
            link: `/dashboard/user/offers?highlight=${offer._id}`,
          }),
          createNotification({
            userId: offer.sellerId,
            type: 'offer_declined',
            title: 'Accepted Offer Cancelled by Buyer',
            message: `${buyerName} cancelled the accepted offer (৳${cancelledAmount.toLocaleString('en-US')}) on "${listing.title}". A violation report was automatically sent to Admin, and your listing remains available.`,
            link: `/dashboard/seller/offers?highlight=${offer._id}`,
          }),
        ]);
      }
    }

    res.json({
      success: true,
      message: violationWarning
        ? `Offer cancelled. A violation warning (#${violationCount}) has been added and reported to Admin.`
        : `Offer ${offer.status}.`,
      data: offer,
      violationWarning,
      violationCount,
    });
  }),
);

export const offerRoutes = router;
