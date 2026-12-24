import { Request, Response, Router } from 'express';
import crypto from 'node:crypto';
import Stripe from 'stripe';
import SSLCommerzPayment from 'sslcommerz-lts';
import mongoose from 'mongoose';
import { requireAuth, requireRole } from '../../middlewares/auth.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { env } from '../../config/env.js';
import { OrderModel } from '../orders/order.model.js';
import { PaymentModel } from './payment.model.js';
import { ListingModel } from '../listings/listing.model.js';
import { OfferModel } from '../offers/offer.model.js';
import { getSocketIO } from '../chat/chat.socket.js';
import { createNotification } from '../notifications/notification.service.js';
import { AppError } from '../../utils/appError.js';
import { invalidateCachePrefix } from '../../utils/cache.js';
import { UserModel } from '../users/user.model.js';

function requireDemoMode() {
  if (!env.SSLCZ_DEMO_MODE) {
    throw new AppError(
      403,
      'Simulated SSLCommerz checkout is disabled. Please use the real SSLCommerz gateway or Stripe.',
    );
  }
}

/**
 * Server-side verification of an SSLCommerz validation response against our own records:
 * the validated transaction must be OUR tran_id, in BDT, for at least the DB order amount.
 */
export function isSslValidationTrusted(
  validation: Record<string, unknown>,
  tranId: string,
  expectedAmount: number,
): boolean {
  const status = String(validation?.status || '').toUpperCase();
  if (status !== 'VALID' && status !== 'VALIDATED') return false;
  if (String(validation?.tran_id || '') !== tranId) return false;
  const currency = String(validation?.currency_type || validation?.currency || 'BDT').toUpperCase();
  if (currency !== 'BDT') return false;
  const amount = Number(validation?.currency_amount ?? validation?.amount ?? 0);
  return Number.isFinite(amount) && amount + 0.01 >= expectedAmount;
}

const router = Router();
const PAYMENT_HOLD_MS = 60_000; // 1-minute atomic checkout lock per listing

async function releaseListingHold(listingId: mongoose.Types.ObjectId | string, buyerId?: string) {
  const filter: Record<string, unknown> = { _id: listingId };
  if (buyerId) filter.reservedBy = new mongoose.Types.ObjectId(buyerId);
  await ListingModel.updateOne(filter, { $set: { reservedBy: null, reservedUntil: null } });
}

const stripe = env.STRIPE_SECRET_KEY ? new Stripe(env.STRIPE_SECRET_KEY) : null;

export function getSslCommerz() {
  if (!env.SSLCZ_STORE_ID || !env.SSLCZ_STORE_PASSWD) {
    throw new AppError(503, 'SSLCommerz credentials are not configured on the server.');
  }
  return new SSLCommerzPayment(env.SSLCZ_STORE_ID, env.SSLCZ_STORE_PASSWD, env.SSLCZ_IS_LIVE);
}

// Public non-secret payment gateway capability descriptor so clients switch cleanly between real SSLCommerz and demo mode
router.get('/config', (_req: Request, res: Response) => {
  const hasSslCreds = Boolean(env.SSLCZ_STORE_ID && env.SSLCZ_STORE_PASSWD);
  const sslcommerzMode: 'live' | 'sandbox' | 'demo' | 'unavailable' =
    hasSslCreds && !env.SSLCZ_DEMO_MODE
      ? env.SSLCZ_IS_LIVE
        ? 'live'
        : 'sandbox'
      : env.SSLCZ_DEMO_MODE
        ? 'demo'
        : 'unavailable';

  res.status(200).json({
    success: true,
    data: {
      sslcommerzMode,
      stripeEnabled: Boolean(stripe),
    },
  });
});

function generateTransactionId(prefix: string) {
  return `BCHD-${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

/**
 * Shared atomic fulfillment once payment is verified server-side.
 * Prevents duplicate payment processing for the same order.
 */
async function finalizeVerifiedPayment(params: {
  orderId: mongoose.Types.ObjectId;
  transactionId: string;
  method: 'stripe' | 'sslcommerz';
  amount: number;
  gatewayResponse: Record<string, unknown>;
}) {
  const existingOrder = await OrderModel.findById(params.orderId);
  if (!existingOrder) throw new AppError(404, 'Related order not found.');

  // Idempotency guard: do not double-process an already paid order
  if (existingOrder.paymentStatus === 'paid') {
    const existing = await PaymentModel.findOne({ orderId: existingOrder._id, status: 'paid' });
    return { order: existingOrder, payment: existing, alreadyProcessed: true };
  }

  // Atomically claim the order so concurrent callbacks (redirect + IPN / double click) process it only once
  const now = new Date();
  const order = await OrderModel.findOneAndUpdate(
    { _id: existingOrder._id, paymentStatus: { $ne: 'paid' } },
    {
      $set: { paymentStatus: 'paid', status: 'confirmed' },
      $push: {
        timeline: {
          status: 'confirmed',
          note: `Payment verified via ${params.method.toUpperCase()} (TXN: ${params.transactionId})`,
          at: now,
        },
      },
    },
    { new: true },
  );
  if (!order) {
    const latest = await OrderModel.findById(existingOrder._id);
    const existing = await PaymentModel.findOne({ orderId: existingOrder._id, status: 'paid' });
    return { order: latest || existingOrder, payment: existing, alreadyProcessed: true };
  }

  const payment = await PaymentModel.findOneAndUpdate(
    { transactionId: params.transactionId },
    {
      $set: {
        orderId: order._id,
        amount: order.amount,
        method: params.method,
        status: 'paid',
        gatewayResponse: params.gatewayResponse,
      },
    },
    { upsert: true, new: true },
  );

  // Consume any accepted bargain offer for this buyer+listing so it cannot be reused
  await OfferModel.updateMany(
    {
      listingId: order.listingId,
      buyerId: order.buyerId,
      status: 'accepted',
    },
    { $set: { status: 'used' } },
  ).catch(() => undefined);

  // Mark listing as sold atomically and clear any active checkout hold
  const claimedListing = await ListingModel.findOneAndUpdate(
    { _id: order.listingId, status: { $in: ['approved', 'active'] } },
    { $set: { status: 'sold', reservedBy: null, reservedUntil: null } },
    { new: true },
  );
  invalidateCachePrefix('listings:', 'categories:');
  try {
    getSocketIO()?.emit('marketplace:listing-updated', {
      listingId: String(order.listingId),
      status: 'sold',
    });
  } catch {
    // non-fatal
  }

  if (!claimedListing) {
    // Money was captured but the item is no longer available (sold to someone else concurrently,
    // removed, or taken down). Keep the verified payment on record and queue an automatic refund review.
    const otherPaidOrder = await OrderModel.exists({
      _id: { $ne: order._id },
      listingId: order.listingId,
      paymentStatus: 'paid',
      status: { $nin: ['cancelled', 'refunded'] },
    });
    const listingStillExists = await ListingModel.exists({ _id: order.listingId });
    if (otherPaidOrder || !listingStillExists) {
      order.refundRequested = true;
      order.refundReason = 'Item became unavailable before payment completed — automatic refund review.';
      order.timeline.push({ status: 'refund_requested', note: order.refundReason, at: new Date() });
      await order.save();

      const admins = await UserModel.find({ role: 'admin', isBanned: { $ne: true } }).select('_id');
      await Promise.all(
        admins.map((admin) =>
          createNotification({
            userId: admin._id,
            type: 'order_status',
            title: 'Refund Needed: Item Already Sold',
            message: `Order #${order._id.toString().slice(-8).toUpperCase()} was paid after "${order.listingSnapshot.title}" became unavailable. Please process a refund.`,
            link: `/dashboard/admin/orders?highlight=${order._id}`,
          }).catch(() => undefined),
        ),
      );
    } else {
      await ListingModel.updateOne({ _id: order.listingId }, { $set: { status: 'sold' } });
    }
  }

  // Notify buyer & seller (+ email)
  await Promise.all([
    createNotification({
      userId: order.buyerId,
      type: 'payment_success',
      title: 'Payment Successful!',
      message: `Your payment of ৳${order.amount.toLocaleString()} for "${order.listingSnapshot.title}" is confirmed (TXN: ${params.transactionId}).`,
      link: `/dashboard/user/orders/${order._id}`,
      sendEmail: true,
    }),
    createNotification({
      userId: order.sellerId,
      type: 'order_placed',
      title: 'New Paid Order Received!',
      message: `A buyer paid ৳${order.amount.toLocaleString()} for "${order.listingSnapshot.title}". Please prepare shipment.`,
      link: `/dashboard/seller/sales?highlight=${order._id}`,
      sendEmail: true,
    }),
  ]);

  return { order, payment, alreadyProcessed: false };
}

async function validatePayableOrder(orderId: string, buyerId: string) {
  if (!mongoose.Types.ObjectId.isValid(orderId)) {
    throw new AppError(400, 'Invalid orderId.');
  }
  const order = await OrderModel.findById(orderId);
  if (!order) throw new AppError(404, 'Order not found.');

  if (order.buyerId.toString() !== buyerId) {
    throw new AppError(403, 'You can only pay for your own orders.');
  }
  if (order.status === 'cancelled' || order.status === 'refunded') {
    throw new AppError(400, 'Cannot initiate payment for a cancelled or refunded order.');
  }
  if (order.paymentStatus === 'paid') {
    throw new AppError(409, 'This order has already been paid.');
  }

  if (order.status !== 'pending') {
    throw new AppError(400, `Cannot initiate payment for an order with status "${order.status}".`);
  }

  // Re-verify listing is still available & price matches DB
  const listing = await ListingModel.findById(order.listingId);
  if (!listing || !['approved', 'active'].includes(listing.status)) {
    throw new AppError(400, 'The listing for this order is no longer available.');
  }

  const soldElsewhere = await OrderModel.exists({
    _id: { $ne: order._id },
    listingId: order.listingId,
    paymentStatus: 'paid',
    status: { $nin: ['cancelled', 'refunded'] },
  });
  if (soldElsewhere) {
    throw new AppError(409, 'This item has already been purchased by another buyer.');
  }

  // Always enforce live DB price
  if (order.amount !== listing.price) {
    order.amount = listing.price;
    await order.save();
  }

  // Atomically acquire/refresh a 1-minute checkout lock so two buyers cannot pay simultaneously
  const now = new Date();
  const holdUntil = new Date(now.getTime() + PAYMENT_HOLD_MS);
  const buyerObjId = new mongoose.Types.ObjectId(buyerId);
  const lockedListing = await ListingModel.findOneAndUpdate(
    {
      _id: order.listingId,
      status: { $in: ['approved', 'active'] },
      $or: [
        { reservedUntil: null },
        { reservedUntil: { $exists: false } },
        { reservedUntil: { $lte: now } },
        { reservedBy: buyerObjId },
      ],
    },
    { $set: { reservedBy: buyerObjId, reservedUntil: holdUntil } },
    { new: true },
  );
  if (!lockedListing) {
    const latest = await ListingModel.findById(order.listingId).select('status reservedUntil');
    if (!latest || !['approved', 'active'].includes(latest.status)) {
      throw new AppError(400, 'The listing for this order is no longer available.');
    }
    const waitSec = Math.max(
      1,
      Math.ceil(((latest.reservedUntil?.getTime() || Date.now()) - Date.now()) / 1000),
    );
    throw new AppError(
      409,
      `Another buyer is currently completing payment for this item. Please try again in ${waitSec}s.`,
    );
  }

  return order;
}

// Release the caller's own 1-minute checkout hold when closing a payment modal without paying
router.post(
  '/release-hold',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const orderId = String(req.body.orderId || '');
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(200).json({ success: true });
    }
    const order = await OrderModel.findById(orderId).select('listingId buyerId paymentStatus');
    if (order && order.buyerId.toString() === req.user!._id.toString() && order.paymentStatus !== 'paid') {
      await releaseListingHold(order.listingId, req.user!._id.toString());
    }
    res.status(200).json({ success: true });
  }),
);

// ================= STRIPE EMBEDDED PAYMENT INTENT (IN-APP UI) =================

router.post(
  '/stripe/create-payment-intent',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    if (!stripe) {
      throw new AppError(503, 'Stripe is not configured on the server.');
    }

    const order = await validatePayableOrder(String(req.body.orderId), req.user!._id.toString());
    const transactionId = generateTransactionId('STR');
    const customerName = order.shippingAddress.fullName || req.user!.name || 'Customer';
    const customerEmail = req.user!.email;

    const paymentIntent = await stripe.paymentIntents.create({
      amount: Math.round(order.amount * 100), // Strictly DB-derived amount
      currency: 'bdt',
      payment_method_types: ['card'],
      receipt_email: customerEmail,
      description: `${order.listingSnapshot.title.slice(0, 120)} — Order #${order._id.toString().slice(-8).toUpperCase()}`,
      metadata: {
        orderId: order._id.toString(),
        transactionId,
        buyerId: req.user!._id.toString(),
        itemTitle: order.listingSnapshot.title.slice(0, 120),
      },
    });

    await PaymentModel.create({
      orderId: order._id,
      transactionId,
      amount: order.amount,
      method: 'stripe',
      status: 'pending',
      gatewayResponse: { stripePaymentIntentId: paymentIntent.id },
    });

    res.status(200).json({
      success: true,
      data: {
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id,
        transactionId,
        amount: order.amount,
        customerName,
        customerEmail,
      },
    });
  }),
);

router.post(
  '/stripe/confirm-intent',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    if (!stripe) {
      throw new AppError(503, 'Stripe is not configured on the server.');
    }

    const orderId = String(req.body.orderId || '');
    const paymentIntentId = String(req.body.paymentIntentId || '');
    if (!orderId || !paymentIntentId) {
      throw new AppError(400, 'orderId and paymentIntentId are required.');
    }
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      throw new AppError(400, 'Invalid orderId.');
    }

    const orderDoc = await OrderModel.findById(orderId);
    if (!orderDoc) throw new AppError(404, 'Order not found.');
    if (
      orderDoc.buyerId.toString() !== req.user!._id.toString() &&
      req.user!.role !== 'admin'
    ) {
      throw new AppError(403, 'Forbidden: Cannot verify another user’s payment.');
    }
    if (orderDoc.status === 'cancelled' || orderDoc.status === 'refunded') {
      throw new AppError(400, 'Cannot finalize payment for a cancelled or refunded order.');
    }

    // Retrieve & verify directly from Stripe API server-side
    const intent = await stripe.paymentIntents.retrieve(paymentIntentId, {
      expand: ['latest_charge'],
    });

    if (intent.status !== 'succeeded') {
      throw new AppError(400, `Payment not completed. Stripe status: ${intent.status}`);
    }
    if (intent.metadata?.orderId !== orderDoc._id.toString()) {
      throw new AppError(400, 'PaymentIntent does not match this order.');
    }
    if (
      intent.metadata?.buyerId &&
      intent.metadata.buyerId !== req.user!._id.toString() &&
      req.user!.role !== 'admin'
    ) {
      throw new AppError(403, 'Forbidden: PaymentIntent belongs to a different user.');
    }
    if (intent.currency.toLowerCase() !== 'bdt') {
      throw new AppError(400, `Unexpected payment currency: ${intent.currency}`);
    }
    const expectedAmountMinor = Math.round(orderDoc.amount * 100);
    if ((intent.amount_received || intent.amount) < expectedAmountMinor) {
      throw new AppError(400, 'Verified payment amount is less than the order total.');
    }

    // Reuse the pending Payment record's transactionId if created during create-payment-intent
    const existingPending = await PaymentModel.findOne({
      orderId: orderDoc._id,
      'gatewayResponse.stripePaymentIntentId': intent.id,
    });
    const transactionId =
      existingPending?.transactionId ||
      intent.metadata?.transactionId ||
      `BCHD-STR-${intent.id.slice(-10).toUpperCase()}`;

    const latestCharge =
      intent.latest_charge && typeof intent.latest_charge === 'object'
        ? intent.latest_charge
        : null;

    const result = await finalizeVerifiedPayment({
      orderId: orderDoc._id,
      transactionId,
      method: 'stripe',
      amount: orderDoc.amount,
      gatewayResponse: {
        stripePaymentIntentId: intent.id,
        status: intent.status,
        currency: intent.currency,
        amountReceived: intent.amount_received,
        billingDetails: latestCharge?.billing_details || undefined,
      },
    });

    res.status(200).json({
      success: true,
      message: result.alreadyProcessed
        ? 'Payment was already verified.'
        : 'Stripe payment verified and order confirmed!',
      data: {
        ...result,
        transactionId: result.payment?.transactionId || transactionId,
      },
    });
  }),
);

// ================= STRIPE CHECKOUT (LEGACY REDIRECT FALLBACK) =================

router.post(
  '/stripe/create-session',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    if (!stripe) {
      throw new AppError(503, 'Stripe is not configured on the server.');
    }

    const order = await validatePayableOrder(String(req.body.orderId), req.user!._id.toString());
    const transactionId = generateTransactionId('STR');

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: req.user!.email,
      line_items: [
        {
          price_data: {
            currency: 'bdt',
            product_data: {
              name: order.listingSnapshot.title,
              images: order.listingSnapshot.image ? [order.listingSnapshot.image] : [],
            },
            unit_amount: Math.round(order.amount * 100), // Strictly DB amount
          },
          quantity: 1,
        },
      ],
      metadata: {
        orderId: order._id.toString(),
        transactionId,
        buyerId: req.user!._id.toString(),
      },
      success_url: `${env.CLIENT_URL}/checkout/success?provider=stripe&session_id={CHECKOUT_SESSION_ID}&orderId=${order._id}`,
      cancel_url: `${env.CLIENT_URL}/checkout/failed?provider=stripe&orderId=${order._id}`,
    });

    await PaymentModel.create({
      orderId: order._id,
      transactionId,
      amount: order.amount,
      method: 'stripe',
      status: 'pending',
      gatewayResponse: { stripeSessionId: session.id },
    });

    res.status(200).json({
      success: true,
      data: {
        checkoutUrl: session.url,
        sessionId: session.id,
        transactionId,
      },
    });
  }),
);

router.post(
  '/stripe/verify',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    if (!stripe) {
      throw new AppError(503, 'Stripe is not configured on the server.');
    }

    const sessionId = String(req.body.sessionId || '');
    if (!sessionId) throw new AppError(400, 'sessionId is required.');

    // Verify directly with Stripe API server-side
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.payment_status !== 'paid') {
      throw new AppError(400, `Payment not completed. Stripe status: ${session.payment_status}`);
    }

    const orderId = session.metadata?.orderId;
    const transactionId = session.metadata?.transactionId || `BCHD-STR-${session.id.slice(-10)}`;

    if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
      throw new AppError(400, 'Order metadata missing from Stripe session.');
    }

    const orderDoc = await OrderModel.findById(orderId);
    if (!orderDoc) throw new AppError(404, 'Order not found.');
    if (
      orderDoc.buyerId.toString() !== req.user!._id.toString() &&
      req.user!.role !== 'admin'
    ) {
      throw new AppError(403, 'Forbidden: Cannot verify another user’s payment.');
    }
    if (orderDoc.status === 'cancelled' || orderDoc.status === 'refunded') {
      throw new AppError(400, 'Cannot finalize payment for a cancelled or refunded order.');
    }
    if ((session.currency || '').toLowerCase() !== 'bdt') {
      throw new AppError(400, `Unexpected payment currency: ${session.currency}`);
    }
    if ((session.amount_total || 0) < Math.round(orderDoc.amount * 100)) {
      throw new AppError(400, 'Verified payment amount is less than the order total.');
    }

    const result = await finalizeVerifiedPayment({
      orderId: orderDoc._id,
      transactionId,
      method: 'stripe',
      amount: orderDoc.amount,
      gatewayResponse: {
        stripeSessionId: session.id,
        paymentIntent: session.payment_intent,
        paymentStatus: session.payment_status,
        amountTotal: session.amount_total,
      },
    });

    res.status(200).json({
      success: true,
      message: result.alreadyProcessed
        ? 'Payment was already verified.'
        : 'Stripe payment verified and order confirmed!',
      data: result,
    });
  }),
);

// ================= SSLCOMMERZ GATEWAY =================

router.post(
  '/sslcommerz/init',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const sslcz = getSslCommerz();
    const order = await validatePayableOrder(String(req.body.orderId), req.user!._id.toString());
    const transactionId = generateTransactionId('SSL');

    const payload = {
      total_amount: order.amount, // Strictly DB amount
      currency: 'BDT',
      tran_id: transactionId,
      success_url: `${env.SERVER_URL}/api/payments/sslcommerz/success`,
      fail_url: `${env.SERVER_URL}/api/payments/sslcommerz/fail`,
      cancel_url: `${env.SERVER_URL}/api/payments/sslcommerz/cancel`,
      ipn_url: `${env.SERVER_URL}/api/payments/sslcommerz/ipn`,
      shipping_method: 'Courier',
      product_name: order.listingSnapshot.title.slice(0, 100),
      product_category: 'Pre-Owned Goods',
      product_profile: 'physical-goods',
      cus_name: order.shippingAddress.fullName,
      cus_email: req.user!.email,
      cus_add1: order.shippingAddress.street,
      cus_add2: order.shippingAddress.area || 'Bangladesh',
      cus_city: order.shippingAddress.city,
      cus_state: order.shippingAddress.city,
      cus_postcode: '1200',
      cus_country: 'Bangladesh',
      cus_phone: order.shippingAddress.phone,
      ship_name: order.shippingAddress.fullName,
      ship_add1: order.shippingAddress.street,
      ship_add2: order.shippingAddress.area || 'Bangladesh',
      ship_city: order.shippingAddress.city,
      ship_state: order.shippingAddress.city,
      ship_postcode: 1200,
      ship_country: 'Bangladesh',
      value_a: order._id.toString(),
    };

    const apiResponse = (await Promise.race([
      sslcz.init(payload),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('SSLCommerz gateway timed out')), 15000),
      ),
    ])) as {
      GatewayPageURL?: string;
      status?: string;
      failedreason?: string;
    };

    if (!apiResponse?.GatewayPageURL) {
      throw new AppError(
        502,
        apiResponse?.failedreason || 'Failed to initialize SSLCommerz payment session.',
      );
    }

    await PaymentModel.create({
      orderId: order._id,
      transactionId,
      amount: order.amount,
      method: 'sslcommerz',
      status: 'pending',
      gatewayResponse: { initiated: true },
    });

    res.status(200).json({
      success: true,
      data: {
        gatewayUrl: apiResponse.GatewayPageURL,
        transactionId,
      },
    });
  }),
);

// ================= SSLCOMMERZ SANDBOX DEMO CHECKOUT (WHEN EXTERNAL SANDBOX IS DOWN) =================

router.post(
  '/sslcommerz/demo-init',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    requireDemoMode();
    const order = await validatePayableOrder(String(req.body.orderId), req.user!._id.toString());
    const transactionId = generateTransactionId('SSL');

    await PaymentModel.create({
      orderId: order._id,
      transactionId,
      amount: order.amount,
      method: 'sslcommerz',
      status: 'pending',
      gatewayResponse: { mode: 'sandbox-demo', initiated: true },
    });

    res.status(200).json({
      success: true,
      data: {
        orderId: order._id.toString(),
        transactionId,
        amount: order.amount,
        customerName: order.shippingAddress.fullName || req.user!.name,
        customerEmail: req.user!.email,
        customerPhone: order.shippingAddress.phone || '',
        itemTitle: order.listingSnapshot.title,
      },
    });
  }),
);

router.post(
  '/sslcommerz/demo-confirm',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    requireDemoMode();
    const orderId = String(req.body.orderId || '');
    const transactionId = String(req.body.transactionId || '');
    const channel = String(req.body.channel || 'bkash').slice(0, 32);
    const accountRef = String(req.body.accountRef || '').slice(0, 40);
    const action = req.body.action === 'fail' ? 'fail' : 'success';

    if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
      throw new AppError(400, 'Invalid orderId.');
    }
    if (!transactionId) {
      throw new AppError(400, 'transactionId is required.');
    }

    const orderDoc = await OrderModel.findById(orderId);
    if (!orderDoc) throw new AppError(404, 'Order not found.');
    if (
      orderDoc.buyerId.toString() !== req.user!._id.toString() &&
      req.user!.role !== 'admin'
    ) {
      throw new AppError(403, 'Forbidden: Cannot verify another user’s payment.');
    }
    if (orderDoc.status === 'cancelled' || orderDoc.status === 'refunded') {
      throw new AppError(400, 'Cannot finalize payment for a cancelled or refunded order.');
    }

    const demoPayment = await PaymentModel.findOne({
      transactionId,
      orderId: orderDoc._id,
      method: 'sslcommerz',
    });
    if (!demoPayment) {
      throw new AppError(400, 'Unknown transaction for this order.');
    }

    if (action === 'fail') {
      await PaymentModel.findOneAndUpdate(
        { transactionId, orderId: orderDoc._id },
        {
          $set: {
            status: 'failed',
            gatewayResponse: { mode: 'sandbox-demo', channel, simulatedFailure: true },
          },
        },
      );
      await releaseListingHold(orderDoc.listingId, orderDoc.buyerId.toString());
      return res.status(200).json({
        success: false,
        status: 'failed',
        message: 'Simulated SSLCommerz payment failure.',
      });
    }

    // Reuse strictly DB-derived order amount
    const result = await finalizeVerifiedPayment({
      orderId: orderDoc._id,
      transactionId,
      method: 'sslcommerz',
      amount: orderDoc.amount,
      gatewayResponse: {
        mode: 'sandbox-demo',
        channel,
        maskedAccount: accountRef ? `***${accountRef.slice(-4)}` : 'sandbox',
        verifiedAt: new Date().toISOString(),
      },
    });

    res.status(200).json({
      success: true,
      message: result.alreadyProcessed
        ? 'Payment was already verified.'
        : 'SSLCommerz sandbox payment verified and order confirmed!',
      data: {
        orderId: orderDoc._id.toString(),
        transactionId,
        amount: orderDoc.amount,
        alreadyProcessed: result.alreadyProcessed,
      },
    });
  }),
);

/**
 * Shared SSLCommerz verification used by the browser success redirect and the server-to-server IPN.
 * Only our own pending transaction can be finalized, and only for the DB order amount.
 */
async function verifyAndFinalizeSslCommerz(body: Record<string, unknown>) {
  const tranId = typeof body.tran_id === 'string' ? body.tran_id : '';
  const valId = typeof body.val_id === 'string' ? body.val_id : '';
  if (!tranId || !valId) return { ok: false as const, reason: 'missing_params', orderId: '' };

  const payment = await PaymentModel.findOne({ transactionId: tranId, method: 'sslcommerz' });
  if (!payment) return { ok: false as const, reason: 'unknown_transaction', orderId: '' };

  const orderId = payment.orderId.toString();
  const order = await OrderModel.findById(payment.orderId);
  if (!order) return { ok: false as const, reason: 'order_not_found', orderId };

  if (order.paymentStatus === 'paid') {
    return { ok: true as const, orderId, alreadyProcessed: true };
  }

  const sslcz = getSslCommerz();
  const validation = (await sslcz.validate({ val_id: valId })) as Record<string, unknown>;

  if (!isSslValidationTrusted(validation, tranId, order.amount)) {
    await PaymentModel.updateOne(
      { _id: payment._id, status: 'pending' },
      { $set: { status: 'failed', gatewayResponse: validation } },
    );
    return { ok: false as const, reason: 'invalid_tx', orderId };
  }

  await finalizeVerifiedPayment({
    orderId: order._id,
    transactionId: tranId,
    method: 'sslcommerz',
    amount: order.amount,
    gatewayResponse: validation,
  });
  return { ok: true as const, orderId, alreadyProcessed: false };
}

function clientRedirectQuery(params: Record<string, string>) {
  return new URLSearchParams(params).toString();
}

router.post('/sslcommerz/success', async (req: Request, res: Response) => {
  try {
    const result = await verifyAndFinalizeSslCommerz(req.body as Record<string, unknown>);
    if (!result.ok) {
      return res.redirect(
        `${env.CLIENT_URL}/checkout/failed?${clientRedirectQuery({
          provider: 'sslcommerz',
          orderId: result.orderId,
          reason: result.reason,
        })}`,
      );
    }
    return res.redirect(
      `${env.CLIENT_URL}/checkout/success?${clientRedirectQuery({
        provider: 'sslcommerz',
        orderId: result.orderId,
        tranId: String((req.body as Record<string, unknown>).tran_id || ''),
      })}`,
    );
  } catch (err) {
    console.error('[SSLCommerz success callback error]', err);
    return res.redirect(
      `${env.CLIENT_URL}/checkout/failed?${clientRedirectQuery({ provider: 'sslcommerz', reason: 'verification_error' })}`,
    );
  }
});

router.post(
  '/sslcommerz/fail',
  asyncHandler(async (req: Request, res: Response) => {
    const tranId = typeof req.body.tran_id === 'string' ? req.body.tran_id : '';
    let orderId = '';
    if (tranId) {
      const payment = await PaymentModel.findOneAndUpdate(
        { transactionId: tranId, method: 'sslcommerz', status: 'pending' },
        { $set: { status: 'failed', gatewayResponse: { failed: true, error: String(req.body.error || '') } } },
        { new: true },
      );
      orderId = payment?.orderId?.toString() || '';
      if (payment?.orderId) {
        const ord = await OrderModel.findById(payment.orderId).select('listingId buyerId');
        if (ord) await releaseListingHold(ord.listingId, ord.buyerId.toString());
      }
    }
    return res.redirect(
      `${env.CLIENT_URL}/checkout/failed?${clientRedirectQuery({ provider: 'sslcommerz', orderId })}`,
    );
  }),
);

router.post(
  '/sslcommerz/cancel',
  asyncHandler(async (req: Request, res: Response) => {
    const tranId = typeof req.body.tran_id === 'string' ? req.body.tran_id : '';
    let orderId = '';
    if (tranId) {
      const payment = await PaymentModel.findOneAndUpdate(
        { transactionId: tranId, method: 'sslcommerz', status: 'pending' },
        { $set: { status: 'failed', gatewayResponse: { cancelled: true } } },
        { new: true },
      );
      orderId = payment?.orderId?.toString() || '';
      if (payment?.orderId) {
        const ord = await OrderModel.findById(payment.orderId).select('listingId buyerId');
        if (ord) await releaseListingHold(ord.listingId, ord.buyerId.toString());
      }
    }
    return res.redirect(
      `${env.CLIENT_URL}/checkout/failed?${clientRedirectQuery({ provider: 'sslcommerz', cancelled: 'true', orderId })}`,
    );
  }),
);

router.post('/sslcommerz/ipn', async (req: Request, res: Response) => {
  try {
    const result = await verifyAndFinalizeSslCommerz(req.body as Record<string, unknown>);
    return res.status(result.ok ? 200 : 400).json({ success: result.ok });
  } catch (err) {
    console.error('[SSLCommerz IPN error]', err);
    return res.status(500).json({ success: false });
  }
});

// ================= PAYMENT HISTORY (USER / SELLER / ADMIN) =================

router.get(
  '/my',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const userOrders = await OrderModel.find({
      $or: [{ buyerId: req.user!._id }, { sellerId: req.user!._id }],
    }).select('_id');

    const orderIds = userOrders.map((o) => o._id);
    const payments = await PaymentModel.find({ orderId: { $in: orderIds } })
      .populate({
        path: 'orderId',
        populate: [
          { path: 'buyerId', select: 'name email' },
          { path: 'sellerId', select: 'name businessName email' },
        ],
      })
      .sort({ createdAt: -1 });

    res.json({ success: true, data: payments });
  }),
);

router.get(
  '/admin',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const { status, method, page = '1', limit = '25' } = req.query;
    const filter: Record<string, unknown> = {};
    if (status && typeof status === 'string') filter.status = status;
    if (method && typeof method === 'string') filter.method = method;

    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(50, Math.max(1, Number(limit) || 25));
    const skip = (pageNum - 1) * limitNum;

    const [payments, total, revenueAgg] = await Promise.all([
      PaymentModel.find(filter)
        .populate({
          path: 'orderId',
          populate: [
            { path: 'buyerId', select: 'name email' },
            { path: 'sellerId', select: 'name businessName email' },
          ],
        })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum),
      PaymentModel.countDocuments(filter),
      PaymentModel.aggregate([
        { $match: { status: 'paid' } },
        { $group: { _id: null, totalRevenue: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
    ]);

    res.json({
      success: true,
      data: payments,
      summary: {
        totalRevenue: revenueAgg[0]?.totalRevenue || 0,
        paidTransactions: revenueAgg[0]?.count || 0,
      },
      meta: { total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) },
    });
  }),
);

export const paymentRoutes = router;
