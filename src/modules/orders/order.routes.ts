import { Request, Response, Router } from 'express';
import { z } from 'zod';
import mongoose from 'mongoose';
import {
  requireApprovedSeller,
  requireAuth,
  requireRole,
} from '../../middlewares/auth.middleware.js';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { OrderModel } from './order.model.js';
import { ListingModel } from '../listings/listing.model.js';
import { PaymentModel } from '../payments/payment.model.js';
import { ReviewModel } from '../reviews/review.model.js';
import { OfferModel } from '../offers/offer.model.js';
import { createNotification } from '../notifications/notification.service.js';
import { streamOrderReceiptPdf } from './receipt.service.js';
import { escapeRegex, optionalText, parseDateParam, safeContainsRegex } from '../../utils/security.js';
import { UserModel } from '../users/user.model.js';
import { AppError } from '../../utils/appError.js';

const router = Router();

const createOrderSchema = z.object({
  listingId: z.string().refine((v) => mongoose.Types.ObjectId.isValid(v), 'Valid listingId required'),
  shippingAddress: z.object({
    fullName: z.string().min(2, 'Full name is required').max(100),
    phone: z.string().min(6, 'Phone number is required').max(30),
    street: z.string().min(4, 'Street address is required').max(200),
    area: z.string().max(100).optional().default(''),
    city: z.string().min(2, 'City is required').max(80),
    notes: z.string().max(300).optional().default(''),
  }),
});

// Create order (always calculates amount strictly from DB listing price)
router.post(
  '/',
  requireAuth,
  validateRequest(createOrderSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const buyer = req.user!;
    const listing = await ListingModel.findById(req.body.listingId);
    if (!listing) throw new AppError(404, 'Listing not found.');

    if (!['approved', 'active'].includes(listing.status)) {
      throw new AppError(400, 'This listing is no longer available for purchase.');
    }

    if (listing.sellerId.toString() === buyer._id.toString()) {
      throw new AppError(400, 'You cannot purchase your own listing.');
    }

    const seller = await UserModel.findById(listing.sellerId).select('isBanned role sellerStatus');
    if (
      !seller ||
      seller.isBanned ||
      (seller.role !== 'admin' && (seller.role !== 'seller' || seller.sellerStatus !== 'approved'))
    ) {
      throw new AppError(400, 'This seller is currently not accepting orders.');
    }

    // Block ordering while another buyer holds an active 1-minute payment lock
    const now = new Date();
    if (
      listing.reservedUntil &&
      listing.reservedUntil.getTime() > now.getTime() &&
      listing.reservedBy &&
      listing.reservedBy.toString() !== buyer._id.toString()
    ) {
      const waitSec = Math.max(1, Math.ceil((listing.reservedUntil.getTime() - now.getTime()) / 1000));
      throw new AppError(
        409,
        `Another buyer is currently completing payment for this item. Please try again in ${waitSec}s.`,
      );
    }

    // Prevent ordering an item that already has a paid order
    const alreadySoldOrder = await OrderModel.findOne({
      listingId: listing._id,
      paymentStatus: 'paid',
      status: { $nin: ['cancelled', 'refunded'] },
    });
    if (alreadySoldOrder) {
      throw new AppError(409, 'This item has already been purchased.');
    }

    // Check if buyer has an active accepted bargain offer strictly from MongoDB
    const acceptedOffer = await OfferModel.findOne({
      listingId: listing._id,
      buyerId: buyer._id,
      status: 'accepted',
      agreedPrice: { $gt: 0, $lt: listing.price },
      expiresAt: { $gt: now },
    }).sort({ updatedAt: -1 });
    const finalPrice = acceptedOffer?.agreedPrice ? Math.round(acceptedOffer.agreedPrice) : listing.price;

    // Reuse existing unpaid pending order by same buyer for same listing to avoid duplicate clutter
    const existingPending = await OrderModel.findOne({
      buyerId: buyer._id,
      listingId: listing._id,
      status: 'pending',
      paymentStatus: 'unpaid',
    });

    if (existingPending) {
      existingPending.amount = finalPrice; // Strictly DB-derived (listing price or accepted offer)
      existingPending.shippingAddress = req.body.shippingAddress;
      await existingPending.save();
      return res.status(200).json({
        success: true,
        message: acceptedOffer
          ? `Order updated with your accepted offer price (৳${finalPrice.toLocaleString('en-US')}).`
          : 'Existing pending order updated.',
        data: existingPending,
      });
    }

    const order = await OrderModel.create({
      buyerId: buyer._id,
      sellerId: listing.sellerId,
      listingId: listing._id,
      listingSnapshot: {
        title: listing.title,
        image: listing.images[0] || '',
        price: finalPrice,
        condition: listing.condition,
      },
      amount: finalPrice, // Strictly DB-derived — never trust frontend price
      status: 'pending',
      paymentStatus: 'unpaid',
      shippingAddress: req.body.shippingAddress,
      timeline: [
        {
          status: 'pending',
          note: acceptedOffer
            ? `Order created with accepted offer price ৳${finalPrice.toLocaleString('en-US')}`
            : 'Order created by buyer',
          at: new Date(),
        },
      ],
    });

    res.status(201).json({
      success: true,
      message: 'Order placed! Proceed to secure payment.',
      data: order,
    });
  }),
);

// Buyer (or Seller-as-Buyer) purchases
router.get(
  '/my-purchases',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const orders = await OrderModel.find({ buyerId: req.user!._id })
      .populate('sellerId', 'name businessName email phone profileImage')
      .populate('listingId', 'title images price condition status')
      .sort({ createdAt: -1 });

    // Attach hasReviewed flag cleanly
    const orderIds = orders.map((o) => o._id);
    const reviewed = await ReviewModel.find({ orderId: { $in: orderIds } }).select('orderId');
    const reviewedSet = new Set(reviewed.map((r) => r.orderId.toString()));

    const enriched = orders.map((o) => ({
      ...o.toObject(),
      hasReviewed: reviewedSet.has(o._id.toString()),
    }));

    res.json({ success: true, data: enriched });
  }),
);

// Seller sales view
router.get(
  '/my-sales',
  requireAuth,
  requireApprovedSeller,
  asyncHandler(async (req: Request, res: Response) => {
    const orders = await OrderModel.find({ sellerId: req.user!._id })
      .populate('buyerId', 'name email phone profileImage address')
      .populate('listingId', 'title images price condition status')
      .sort({ createdAt: -1 });

    res.json({ success: true, data: orders });
  }),
);

// Admin: view all orders with search & filters
router.get(
  '/admin/all',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const { search, status, paymentStatus, fromDate, toDate, page = '1', limit = '20' } = req.query;
    const filter: Record<string, unknown> = {};

    if (status && typeof status === 'string') filter.status = status;
    if (paymentStatus && typeof paymentStatus === 'string') filter.paymentStatus = paymentStatus;

    const from = parseDateParam(fromDate);
    const to = parseDateParam(toDate);
    if (from || to) {
      const dateQuery: Record<string, Date> = {};
      if (from) dateQuery.$gte = from;
      if (to) dateQuery.$lte = to;
      filter.createdAt = dateQuery;
    }

    if (search && typeof search === 'string' && search.trim()) {
      const trimmed = search.trim().replace(/^#/, '');
      if (/^[a-f0-9]{24}$/i.test(trimmed)) {
        filter._id = new mongoose.Types.ObjectId(trimmed);
      } else {
        const rx = safeContainsRegex(trimmed);
        // "Search by order ID or user": match buyer/seller name or email as well as order fields
        const matchedUsers = await UserModel.find({ $or: [{ name: rx }, { email: rx }, { businessName: rx }] })
          .select('_id')
          .limit(200)
          .lean<{ _id: mongoose.Types.ObjectId }[]>();
        const userIds = matchedUsers.map((u) => u._id);
        const orConditions: Record<string, unknown>[] = [
          { 'listingSnapshot.title': rx },
          { 'shippingAddress.fullName': rx },
          { 'shippingAddress.city': rx },
        ];
        if (userIds.length > 0) {
          orConditions.push({ buyerId: { $in: userIds } }, { sellerId: { $in: userIds } });
        }
        // Short order ID (e.g. last 6–8 chars shown in the UI)
        if (/^[a-f0-9]{4,23}$/i.test(trimmed)) {
          orConditions.push({
            $expr: {
              $regexMatch: { input: { $toString: '$_id' }, regex: escapeRegex(trimmed), options: 'i' },
            },
          });
        }
        filter.$or = orConditions;
      }
    }

    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(50, Math.max(1, Number(limit) || 20));
    const skip = (pageNum - 1) * limitNum;

    const [orders, total] = await Promise.all([
      OrderModel.find(filter)
        .populate('buyerId', 'name email profileImage')
        .populate('sellerId', 'name email businessName')
        .populate('listingId', 'title images price')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum),
      OrderModel.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: orders,
      meta: { total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) },
    });
  }),
);

// Order details (strict ownership check: buyer, seller, or admin only)
router.get(
  '/:id/receipt',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(400, 'Invalid order ID.');
    }

    const order = await OrderModel.findById(id)
      .populate('buyerId', 'name email')
      .populate('sellerId', 'name businessName email');

    if (!order) throw new AppError(404, 'Order not found.');

    const buyer = order.buyerId as unknown as {
      _id: mongoose.Types.ObjectId;
      name: string;
      email: string;
    } | null;
    const seller = order.sellerId as unknown as {
      _id: mongoose.Types.ObjectId;
      name: string;
      businessName?: string;
      email: string;
    } | null;
    const uid = req.user!._id.toString();

    if (
      uid !== buyer?._id?.toString() &&
      uid !== seller?._id?.toString() &&
      req.user!.role !== 'admin'
    ) {
      throw new AppError(403, 'Forbidden: Cannot download another user’s receipt.');
    }
    if (!['paid', 'refunded'].includes(order.paymentStatus)) {
      throw new AppError(400, 'Receipts are only available for paid or refunded orders.');
    }

    const payment = await PaymentModel.findOne({
      orderId: order._id,
      status: { $in: ['paid', 'refunded'] },
    }).sort({ createdAt: -1 });

    const isRefunded = order.paymentStatus === 'refunded' || order.status === 'refunded';
    const refundEntry = order.timeline?.find((t: { status: string; at: Date }) => t.status === 'refunded');

    streamOrderReceiptPdf(res, {
      orderId: order._id.toString(),
      transactionId: payment?.transactionId || `ORDER-${order._id.toString().slice(-8)}`,
      method: payment?.method || 'online',
      paidAt: payment?.createdAt || order.createdAt || order.updatedAt,
      buyerName: buyer?.name || order.shippingAddress.fullName || 'Deleted Buyer',
      buyerEmail: buyer?.email || '—',
      sellerName: seller?.businessName || seller?.name || 'Deleted Seller',
      sellerEmail: seller?.email || '—',
      shippingAddress: order.shippingAddress,
      itemTitle: order.listingSnapshot.title,
      itemCondition: order.listingSnapshot.condition,
      amount: order.amount,
      isRefunded,
      refundedAt: isRefunded ? order.refundedAt || refundEntry?.at || order.updatedAt : null,
      refundReason: isRefunded ? order.refundReason || '' : '',
      refundTransactionId: isRefunded
        ? order.refundTransactionId || `REF-${order._id.toString().slice(-8).toUpperCase()}`
        : '',
    });
  }),
);

router.get(
  '/:id',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(400, 'Invalid order ID.');
    }

    const order = await OrderModel.findById(id)
      .populate('buyerId', 'name email phone profileImage address')
      .populate('sellerId', 'name email phone businessName profileImage address')
      .populate('listingId', 'title images price condition location status');

    if (!order) throw new AppError(404, 'Order not found.');

    const buyerId = (order.buyerId as unknown as { _id?: mongoose.Types.ObjectId } | null)?._id?.toString() || '';
    const sellerId = (order.sellerId as unknown as { _id?: mongoose.Types.ObjectId } | null)?._id?.toString() || '';
    const uid = req.user!._id.toString();

    if (uid !== buyerId && uid !== sellerId && req.user!.role !== 'admin') {
      throw new AppError(403, 'Forbidden: You do not have access to this order.');
    }

    const [payment, review] = await Promise.all([
      PaymentModel.findOne({ orderId: order._id }).sort({ createdAt: -1 }),
      ReviewModel.findOne({ orderId: order._id }),
    ]);

    res.json({
      success: true,
      data: { order, payment, review },
    });
  }),
);

// Seller marks paid order as shipped
router.patch(
  '/:id/ship',
  requireAuth,
  requireApprovedSeller,
  asyncHandler(async (req: Request, res: Response) => {
    const order = await OrderModel.findById(req.params.id);
    if (!order) throw new AppError(404, 'Order not found.');

    if (order.sellerId.toString() !== req.user!._id.toString() && req.user!.role !== 'admin') {
      throw new AppError(403, 'Only the seller can mark this order as shipped.');
    }
    if (order.paymentStatus !== 'paid' || order.status !== 'confirmed') {
      throw new AppError(400, 'Only paid & confirmed orders can be marked as shipped.');
    }

    order.status = 'shipped';
    order.timeline.push({
      status: 'shipped',
      note: optionalText(req.body.note) || 'Item dispatched by seller.',
      at: new Date(),
    });
    await order.save();

    await createNotification({
      userId: order.buyerId,
      type: 'order_status',
      title: 'Your Order Has Shipped!',
      message: `Your order for "${order.listingSnapshot.title}" has been shipped by the seller.`,
      link: `/dashboard/user/orders/${order._id}`,
      sendEmail: true,
    });

    res.json({ success: true, message: 'Order marked as shipped.', data: order });
  }),
);

// Buyer (or Seller/Admin) marks shipped order as delivered
router.patch(
  '/:id/deliver',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const order = await OrderModel.findById(req.params.id);
    if (!order) throw new AppError(404, 'Order not found.');

    const uid = req.user!._id.toString();
    const isBuyer = order.buyerId.toString() === uid;
    const isSeller = order.sellerId.toString() === uid;
    const isAdmin = req.user!.role === 'admin';

    if (!isBuyer && !isSeller && !isAdmin) {
      throw new AppError(403, 'Not authorized to update delivery status.');
    }
    if (order.paymentStatus !== 'paid') {
      throw new AppError(400, 'Unpaid orders cannot be marked as delivered.');
    }
    // Buyers/sellers can confirm delivery only after the item ships; admins may resolve disputes from "confirmed"
    const deliverableStatuses = isAdmin ? ['shipped', 'confirmed'] : ['shipped'];
    if (!deliverableStatuses.includes(order.status)) {
      throw new AppError(
        400,
        order.status === 'confirmed'
          ? 'The seller must mark this order as shipped before it can be marked as delivered.'
          : `Cannot mark order as delivered from status "${order.status}".`,
      );
    }
    if (isSeller && !isBuyer && !isAdmin && req.user!.sellerStatus !== 'approved') {
      throw new AppError(403, 'Your seller account must be approved to update sales.');
    }

    order.status = 'delivered';
    order.timeline.push({
      status: 'delivered',
      note: isBuyer ? 'Confirmed delivered by buyer.' : 'Marked delivered by seller/admin.',
      at: new Date(),
    });
    await order.save();

    await Promise.all([
      createNotification({
        userId: order.sellerId,
        type: 'order_status',
        title: 'Order Delivered!',
        message: `Order for "${order.listingSnapshot.title}" has been marked as delivered.`,
        link: `/dashboard/seller/sales?highlight=${order._id}`,
      }),
      createNotification({
        userId: order.buyerId,
        type: 'order_status',
        title: 'Order Delivered — Leave a Review',
        message: `Your order "${order.listingSnapshot.title}" is complete. Share your feedback with a seller review!`,
        link: `/dashboard/user/orders/${order._id}#review`,
      }),
    ]);

    res.json({ success: true, message: 'Order marked as delivered.', data: order });
  }),
);

// Buyer cancels unpaid order
router.patch(
  '/:id/cancel',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const order = await OrderModel.findById(req.params.id);
    if (!order) throw new AppError(404, 'Order not found.');

    if (order.buyerId.toString() !== req.user!._id.toString() && req.user!.role !== 'admin') {
      throw new AppError(403, 'Not authorized to cancel this order.');
    }
    if (order.paymentStatus === 'paid' || order.status !== 'pending') {
      throw new AppError(400, 'Only unpaid pending orders can be cancelled directly.');
    }

    order.status = 'cancelled';
    order.timeline.push({
      status: 'cancelled',
      note: optionalText(req.body.reason) || 'Cancelled by buyer before payment.',
      at: new Date(),
    });
    await order.save();

    // Release active payment hold if this buyer held it
    await ListingModel.updateOne(
      { _id: order.listingId, reservedBy: order.buyerId },
      { $set: { reservedBy: null, reservedUntil: null } },
    );

    res.json({ success: true, message: 'Order cancelled.', data: order });
  }),
);

// Buyer requests return & refund (delivered items go through Buyer -> Ship Back -> Seller Confirms -> Admin Refunds)
router.post(
  '/:id/refund-request',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const order = await OrderModel.findById(req.params.id);
    if (!order) throw new AppError(404, 'Order not found.');

    if (order.buyerId.toString() !== req.user!._id.toString()) {
      throw new AppError(403, 'Only the buyer can request a refund.');
    }
    if (order.paymentStatus !== 'paid' || ['refunded', 'cancelled'].includes(order.status)) {
      throw new AppError(400, 'This order is not eligible for a refund request.');
    }

    const reason = optionalText(req.body.reason, 500) || 'Buyer requested return & refund.';
    const requiresReturn = order.status === 'delivered';

    order.refundRequested = true;
    order.refundReason = reason;
    order.returnStage = requiresReturn ? 'requested' : 'return_received';
    order.timeline.push({
      status: requiresReturn ? 'return_requested' : 'refund_requested',
      note: requiresReturn
        ? `Return requested by buyer: ${reason}. Please ship the item back to the seller.`
        : `Pre-delivery refund requested by buyer: ${reason}. Forwarded to admin.`,
      at: new Date(),
    });
    await order.save();

    if (requiresReturn) {
      await createNotification({
        userId: order.sellerId,
        type: 'order_status',
        title: 'Return & Refund Requested',
        message: `Buyer requested a return for "${order.listingSnapshot.title}". Reason: ${reason}`,
        link: `/dashboard/user/orders/${order._id}#return`,
        sendEmail: true,
      }).catch(() => {});
    } else {
      const admins = await UserModel.find({ role: 'admin', isBanned: { $ne: true } }).select('_id');
      await Promise.all(
        admins.map((admin) =>
          createNotification({
            userId: admin._id,
            type: 'order_status',
            title: 'Pre-Delivery Refund Requested',
            message: `Order #${order._id.toString().slice(-8).toUpperCase()} (${order.listingSnapshot.title}) requested a refund before delivery.`,
            link: `/dashboard/admin/orders?highlight=${order._id}`,
            sendEmail: true,
          }).catch(() => {}),
        ),
      );
    }

    res.json({
      success: true,
      message: requiresReturn
        ? 'Return requested! Please ship the item back to the seller so they can confirm and request your refund.'
        : 'Refund request submitted directly for admin review.',
      data: order,
    });
  }),
);

// Step 2 (Delivered Return): Buyer marks the product as shipped back to the seller
router.patch(
  '/:id/return-ship',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const order = await OrderModel.findById(req.params.id);
    if (!order) throw new AppError(404, 'Order not found.');

    if (order.buyerId.toString() !== req.user!._id.toString()) {
      throw new AppError(403, 'Only the buyer can mark the return item as shipped.');
    }
    if (order.paymentStatus !== 'paid' || order.status !== 'delivered' || !order.refundRequested) {
      throw new AppError(400, 'No active return request found for this order.');
    }
    if (order.returnStage !== 'requested') {
      throw new AppError(400, 'Return item has already been shipped back.');
    }

    const trackingNote =
      optionalText(req.body.trackingNote, 300) || 'Item shipped back to seller by buyer.';
    const now = new Date();
    order.returnStage = 'return_shipped';
    order.returnTrackingNote = trackingNote;
    order.returnShippedAt = now;
    order.timeline.push({
      status: 'return_shipped',
      note: `Buyer shipped item back to seller. ${trackingNote}`,
      at: now,
    });
    await order.save();

    await createNotification({
      userId: order.sellerId,
      type: 'order_status',
      title: 'Return Item Shipped Back',
      message: `Buyer shipped back "${order.listingSnapshot.title}". Once you receive & verify it, confirm receipt to request admin refund. (${trackingNote})`,
      link: `/dashboard/user/orders/${order._id}#return`,
      sendEmail: true,
    }).catch(() => {});

    res.json({
      success: true,
      message: 'Return marked as shipped! Seller has been notified to confirm receipt.',
      data: order,
    });
  }),
);

// Step 3 (Delivered Return): Seller confirms item received back & requests Admin to issue the refund
router.patch(
  '/:id/return-confirm',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const order = await OrderModel.findById(req.params.id);
    if (!order) throw new AppError(404, 'Order not found.');

    const uid = req.user!._id.toString();
    const isSeller = order.sellerId.toString() === uid;
    const isAdmin = req.user!.role === 'admin';

    if (!isSeller && !isAdmin) {
      throw new AppError(403, 'Only the seller can confirm return receipt.');
    }
    if (order.paymentStatus !== 'paid' || !order.refundRequested) {
      throw new AppError(400, 'No active return request found for this order.');
    }
    if (!['requested', 'return_shipped'].includes(order.returnStage || 'none')) {
      throw new AppError(400, 'Return receipt has already been confirmed.');
    }

    const sellerNote =
      optionalText(req.body.note, 300) ||
      'Seller confirmed receiving the returned item and requested admin to refund the buyer.';
    const now = new Date();
    order.returnStage = 'return_received';
    order.returnReceivedAt = now;
    order.sellerApprovedRefundAt = now;
    order.timeline.push({
      status: 'return_received',
      note: sellerNote,
      at: now,
    });
    await order.save();

    const admins = await UserModel.find({ role: 'admin', isBanned: { $ne: true } }).select('_id');
    await Promise.all([
      ...admins.map((admin) =>
        createNotification({
          userId: admin._id,
          type: 'order_status',
          title: 'Seller Requested Buyer Refund',
          message: `Seller confirmed receiving "${order.listingSnapshot.title}" back (#${order._id.toString().slice(-8).toUpperCase()}). Ready to issue refund of ৳${order.amount.toLocaleString()}.`,
          link: `/dashboard/admin/orders?highlight=${order._id}`,
          sendEmail: true,
        }).catch(() => {}),
      ),
      createNotification({
        userId: order.buyerId,
        type: 'order_status',
        title: 'Seller Received Return — Refund Requested',
        message: `The seller received "${order.listingSnapshot.title}" back and requested admin to process your ৳${order.amount.toLocaleString()} refund.`,
        link: `/dashboard/user/orders/${order._id}#return`,
        sendEmail: true,
      }).catch(() => {}),
    ]);

    res.json({
      success: true,
      message: 'Return received confirmed! Refund request sent to Admin.',
      data: order,
    });
  }),
);

// Step 4: Admin processes refund
router.patch(
  '/admin/:id/refund',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const order = await OrderModel.findById(req.params.id);
    if (!order) throw new AppError(404, 'Order not found.');

    if (order.paymentStatus !== 'paid') {
      throw new AppError(400, 'Only paid orders can be refunded.');
    }

    const refundRef = `REF-${order._id.toString().slice(-6).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;
    const refundedAt = new Date();
    order.status = 'refunded';
    order.paymentStatus = 'refunded';
    order.refundRequested = false;
    order.returnStage = 'completed';
    order.refundedAt = refundedAt;
    order.refundTransactionId = refundRef;
    order.refundReason = optionalText(req.body.reason, 500) || order.refundReason || 'Refund processed by admin.';
    order.timeline.push({
      status: 'refunded',
      note: `${order.refundReason} (Ref: ${refundRef})`,
      at: refundedAt,
    });
    await order.save();

    await PaymentModel.updateMany({ orderId: order._id, status: 'paid' }, { $set: { status: 'refunded' } });
    await ListingModel.updateOne({ _id: order.listingId, status: 'sold' }, { $set: { status: 'approved' } });

    await Promise.all([
      createNotification({
        userId: order.buyerId,
        type: 'order_status',
        title: 'Refund Processed',
        message: `Your refund of ৳${order.amount.toLocaleString()} for "${order.listingSnapshot.title}" has been approved.`,
        link: `/dashboard/user/orders/${order._id}`,
        sendEmail: true,
      }),
      createNotification({
        userId: order.sellerId,
        type: 'order_status',
        title: 'Order Refunded by Admin',
        message: `Order for "${order.listingSnapshot.title}" has been refunded by an administrator.`,
        link: `/dashboard/seller/sales?highlight=${order._id}`,
      }),
    ]);

    res.json({ success: true, message: 'Order refunded successfully.', data: order });
  }),
);

export const orderRoutes = router;
