import { Request, Response, Router } from 'express';
import { z } from 'zod';
import {
  requireApprovedSeller,
  requireAuth,
  requireRole,
} from '../../middlewares/auth.middleware.js';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { env } from '../../config/env.js';
import { createRateLimiter, escapeHtml } from '../../utils/security.js';
import { UserModel } from '../users/user.model.js';
import { ListingModel } from '../listings/listing.model.js';
import { OrderModel } from '../orders/order.model.js';
import { PaymentModel } from '../payments/payment.model.js';
import { ReviewModel } from '../reviews/review.model.js';
import { SellerApplicationModel } from '../sellerApplications/sellerApplication.model.js';
import { BrandPromotionModel } from '../brandPromotions/brandPromotion.model.js';
import { ConversationModel, MessageModel } from '../chat/chat.model.js';
import { OfferModel } from '../offers/offer.model.js';
import { ListingReportModel } from '../reports/report.model.js';
import { ContactMessageModel } from '../support/support.model.js';

const router = Router();

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatMonthLabel(year: number, month: number) {
  return `${MONTH_NAMES[(month - 1) % 12]} ${String(year).slice(-2)}`;
}

// ================= SIDEBAR LIVE ACTION & UNREAD BADGES =================

router.get(
  '/sidebar-badges',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const me = req.user!;
    const badges: Record<string, number> = {};

    // Unread chat count (matches /chat/unread-count exact scoping)
    const convFilter =
      me.role === 'admin'
        ? { $or: [{ participants: me._id }, { type: 'admin_seller' }] }
        : { participants: me._id };
    const convs = await ConversationModel.find(convFilter).select('_id').lean();
    if (convs.length > 0) {
      const unreadChat = await MessageModel.countDocuments({
        conversationId: { $in: convs.map((c) => c._id) },
        senderId: { $ne: me._id },
        readBy: { $ne: me._id },
      });
      if (unreadChat > 0) badges['/dashboard/messages'] = unreadChat;
    }

    if (me.role === 'admin') {
      const [
        pendingNid,
        pendingSellers,
        pendingListings,
        openReports,
        pendingRefunds,
        openSupport,
      ] = await Promise.all([
        UserModel.countDocuments({ verificationStatus: 'pending', isBanned: { $ne: true } }),
        SellerApplicationModel.countDocuments({ status: 'pending' }),
        ListingModel.countDocuments({ status: 'pending' }),
        ListingReportModel.countDocuments({ status: 'open' }),
        OrderModel.countDocuments({
          $or: [
            { refundRequested: true, status: { $nin: ['refunded', 'cancelled'] } },
            { returnStage: 'return_received', status: { $ne: 'refunded' } },
          ],
        }),
        ContactMessageModel.countDocuments({ status: { $in: ['open', 'in_progress'] } }),
      ]);

      if (pendingNid > 0) badges['/dashboard/admin/users'] = pendingNid;
      if (pendingSellers > 0) badges['/dashboard/admin/sellers'] = pendingSellers;
      if (pendingListings > 0) badges['/dashboard/admin/listings'] = pendingListings;
      if (openReports > 0) badges['/dashboard/admin/reports'] = openReports;
      if (pendingRefunds > 0) badges['/dashboard/admin/orders'] = pendingRefunds;
      if (openSupport > 0) badges['/dashboard/admin/support'] = openSupport;
    } else if (me.role === 'seller') {
      const [
        listingAttention,
        salesToAct,
        pendingOffers,
        buyerOrdersToAct,
        buyerOffersToAct,
        activeSupport,
      ] = await Promise.all([
        ListingModel.countDocuments({
          sellerId: me._id,
          status: { $in: ['pending', 'rejected'] },
        }),
        OrderModel.countDocuments({
          sellerId: me._id,
          $or: [
            { status: 'confirmed', paymentStatus: 'paid' },
            { returnStage: 'return_shipped' },
          ],
        }),
        OfferModel.countDocuments({ sellerId: me._id, status: 'pending' }),
        OrderModel.countDocuments({
          buyerId: me._id,
          $or: [
            { status: 'shipped' },
            { status: 'pending', paymentStatus: 'unpaid' },
          ],
        }),
        OfferModel.countDocuments({
          buyerId: me._id,
          status: { $in: ['countered', 'accepted'] },
        }),
        ContactMessageModel.countDocuments({
          $or: [{ userId: me._id }, { email: me.email }],
          status: { $in: ['open', 'in_progress'] },
        }),
      ]);

      if (listingAttention > 0) badges['/dashboard/seller/listings'] = listingAttention;
      if (salesToAct > 0) badges['/dashboard/seller/sales'] = salesToAct;
      if (pendingOffers > 0) badges['/dashboard/seller/offers'] = pendingOffers;
      if (buyerOrdersToAct > 0) badges['/dashboard/seller/purchases'] = buyerOrdersToAct;
      if (buyerOffersToAct > 0) badges['/dashboard/user/offers'] = buyerOffersToAct;
      if (activeSupport > 0) badges['/dashboard/user/support'] = activeSupport;
    } else {
      const [buyerOrdersToAct, buyerOffersToAct, activeSupport] = await Promise.all([
        OrderModel.countDocuments({
          buyerId: me._id,
          $or: [
            { status: 'shipped' },
            { status: 'pending', paymentStatus: 'unpaid' },
          ],
        }),
        OfferModel.countDocuments({
          buyerId: me._id,
          status: { $in: ['countered', 'accepted'] },
        }),
        ContactMessageModel.countDocuments({
          $or: [{ userId: me._id }, { email: me.email }],
          status: { $in: ['open', 'in_progress'] },
        }),
      ]);

      if (buyerOrdersToAct > 0) badges['/dashboard/user/orders'] = buyerOrdersToAct;
      if (buyerOffersToAct > 0) badges['/dashboard/user/offers'] = buyerOffersToAct;
      if (activeSupport > 0) badges['/dashboard/user/support'] = activeSupport;
    }

    res.json({ success: true, data: badges });
  }),
);

// ================= 1. USER (BUYER) DASHBOARD ANALYTICS =================

router.get(
  '/user',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const buyerId = req.user!._id;

    const [orderAgg, monthlySpendAgg, recentOrders, recentReviews, userDoc] = await Promise.all([
      OrderModel.aggregate([
        { $match: { buyerId } },
        {
          $group: {
            _id: null,
            totalOrders: { $sum: 1 },
            totalSpent: {
              $sum: {
                $cond: [{ $eq: ['$paymentStatus', 'paid'] }, '$amount', 0],
              },
            },
            deliveredOrders: {
              $sum: { $cond: [{ $eq: ['$status', 'delivered'] }, 1, 0] },
            },
            activeOrders: {
              $sum: {
                $cond: [{ $in: ['$status', ['pending', 'confirmed', 'shipped']] }, 1, 0],
              },
            },
          },
        },
        { $project: { _id: 0 } },
      ]),
      OrderModel.aggregate([
        { $match: { buyerId, paymentStatus: 'paid' } },
        {
          $group: {
            _id: { year: { $year: '$createdAt' }, month: { $month: '$createdAt' } },
            spent: { $sum: '$amount' },
            orders: { $sum: 1 },
          },
        },
        { $sort: { '_id.year': 1, '_id.month': 1 } },
        {
          $project: {
            _id: 0,
            year: '$_id.year',
            month: '$_id.month',
            spent: 1,
            orders: 1,
          },
        },
      ]),
      OrderModel.find({ buyerId })
        .populate('sellerId', 'name businessName')
        .sort({ createdAt: -1 })
        .limit(5),
      ReviewModel.find({ reviewerId: buyerId })
        .populate('sellerId', 'name businessName')
        .populate('listingId', 'title')
        .sort({ createdAt: -1 })
        .limit(5),
      UserModel.findById(buyerId).select('wishlist'),
    ]);

    const summary = orderAgg[0] || {
      totalOrders: 0,
      totalSpent: 0,
      deliveredOrders: 0,
      activeOrders: 0,
    };

    res.json({
      success: true,
      data: {
        summary: {
          ...summary,
          wishlistCount: userDoc?.wishlist?.length || 0,
        },
        monthlySpending: monthlySpendAgg.map((m) => ({
          label: formatMonthLabel(m.year, m.month),
          spent: m.spent,
          orders: m.orders,
        })),
        recentOrders,
        recentReviews,
      },
    });
  }),
);

// ================= 2. SELLER DASHBOARD ANALYTICS =================

router.get(
  '/seller',
  requireAuth,
  requireApprovedSeller,
  asyncHandler(async (req: Request, res: Response) => {
    const sellerId = req.user!._id;

    const [
      listingDistAgg,
      salesAgg,
      monthlyRevenueAgg,
      categoryDistAgg,
      ratingAgg,
      recentOrders,
    ] = await Promise.all([
      ListingModel.aggregate([
        { $match: { sellerId } },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
            totalViews: { $sum: '$views' },
          },
        },
        { $project: { _id: 0, status: '$_id', count: 1, totalViews: 1 } },
      ]),
      OrderModel.aggregate([
        { $match: { sellerId } },
        {
          $group: {
            _id: null,
            totalOrdersReceived: { $sum: 1 },
            totalSalesRevenue: {
              $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, '$amount', 0] },
            },
            pendingShipments: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ['$paymentStatus', 'paid'] },
                      { $eq: ['$status', 'confirmed'] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            deliveredOrders: {
              $sum: { $cond: [{ $eq: ['$status', 'delivered'] }, 1, 0] },
            },
          },
        },
        { $project: { _id: 0 } },
      ]),
      OrderModel.aggregate([
        { $match: { sellerId, paymentStatus: 'paid' } },
        {
          $group: {
            _id: { year: { $year: '$createdAt' }, month: { $month: '$createdAt' } },
            revenue: { $sum: '$amount' },
            orders: { $sum: 1 },
          },
        },
        { $sort: { '_id.year': 1, '_id.month': 1 } },
        {
          $project: {
            _id: 0,
            year: '$_id.year',
            month: '$_id.month',
            revenue: 1,
            orders: 1,
          },
        },
      ]),
      ListingModel.aggregate([
        { $match: { sellerId } },
        { $group: { _id: '$categoryId', count: { $sum: 1 } } },
        {
          $lookup: {
            from: 'categories',
            localField: '_id',
            foreignField: '_id',
            as: 'category',
          },
        },
        { $unwind: { path: '$category', preserveNullAndEmptyArrays: true } },
        {
          $project: {
            _id: 0,
            categoryName: { $ifNull: ['$category.name', 'Uncategorized'] },
            count: 1,
          },
        },
        { $sort: { count: -1 } },
      ]),
      ReviewModel.aggregate([
        { $match: { sellerId } },
        {
          $group: {
            _id: null,
            avgRating: { $avg: '$rating' },
            totalReviews: { $sum: 1 },
          },
        },
        { $project: { _id: 0 } },
      ]),
      OrderModel.find({ sellerId })
        .populate('buyerId', 'name email profileImage')
        .sort({ createdAt: -1 })
        .limit(6),
    ]);

    const listingCounts = { active: 0, pending: 0, sold: 0, rejected: 0, total: 0, totalViews: 0 };
    for (const row of listingDistAgg) {
      listingCounts.total += row.count;
      listingCounts.totalViews += row.totalViews || 0;
      if (row.status === 'approved' || row.status === 'active') listingCounts.active += row.count;
      else if (row.status === 'pending') listingCounts.pending += row.count;
      else if (row.status === 'sold') listingCounts.sold += row.count;
      else if (row.status === 'rejected') listingCounts.rejected += row.count;
    }

    const salesSummary = salesAgg[0] || {
      totalOrdersReceived: 0,
      totalSalesRevenue: 0,
      pendingShipments: 0,
      deliveredOrders: 0,
    };

    res.json({
      success: true,
      data: {
        summary: {
          listings: listingCounts,
          ...salesSummary,
          avgRating: ratingAgg[0] ? Number(ratingAgg[0].avgRating.toFixed(1)) : 0,
          totalReviews: ratingAgg[0]?.totalReviews || 0,
        },
        listingDistribution: listingDistAgg,
        monthlyTrends: monthlyRevenueAgg.map((m) => ({
          label: formatMonthLabel(m.year, m.month),
          revenue: m.revenue,
          orders: m.orders,
        })),
        categoryDistribution: categoryDistAgg,
        recentOrders,
      },
    });
  }),
);

// ================= 3. ADMIN PLATFORM-WIDE ANALYTICS (CHALLENGE 4) =================

router.get(
  '/admin',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (_req: Request, res: Response) => {
    const [
      userRoleAgg,
      listingStatusAgg,
      orderRevenueAgg,
      monthlyOrdersAgg,
      monthlyListingsAgg,
      popularCategoriesAgg,
      sellerAppsAgg,
      sellerAppTrendsAgg,
      topSellersAgg,
      promoRevenueAgg,
    ] = await Promise.all([
      UserModel.aggregate([
        {
          $group: {
            _id: { role: '$role', sellerStatus: '$sellerStatus' },
            count: { $sum: 1 },
          },
        },
        {
          $project: {
            _id: 0,
            role: '$_id.role',
            sellerStatus: '$_id.sellerStatus',
            count: 1,
          },
        },
      ]),
      ListingModel.aggregate([
        { $group: { _id: '$status', count: { $sum: 1 } } },
        { $project: { _id: 0, status: '$_id', count: 1 } },
      ]),
      PaymentModel.aggregate([
        { $match: { status: 'paid' } },
        {
          $group: {
            _id: null,
            totalRevenue: { $sum: '$amount' },
            paidCount: { $sum: 1 },
          },
        },
        { $project: { _id: 0 } },
      ]),
      OrderModel.aggregate([
        {
          $group: {
            _id: { year: { $year: '$createdAt' }, month: { $month: '$createdAt' } },
            orders: { $sum: 1 },
            revenue: {
              $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, '$amount', 0] },
            },
          },
        },
        { $sort: { '_id.year': 1, '_id.month': 1 } },
        {
          $project: {
            _id: 0,
            year: '$_id.year',
            month: '$_id.month',
            orders: 1,
            revenue: 1,
          },
        },
      ]),
      ListingModel.aggregate([
        {
          $group: {
            _id: { year: { $year: '$createdAt' }, month: { $month: '$createdAt' } },
            listings: { $sum: 1 },
          },
        },
        { $sort: { '_id.year': 1, '_id.month': 1 } },
        {
          $project: {
            _id: 0,
            year: '$_id.year',
            month: '$_id.month',
            listings: 1,
          },
        },
      ]),
      ListingModel.aggregate([
        { $group: { _id: '$categoryId', listingCount: { $sum: 1 }, avgPrice: { $avg: '$price' } } },
        {
          $lookup: {
            from: 'categories',
            localField: '_id',
            foreignField: '_id',
            as: 'category',
          },
        },
        { $unwind: { path: '$category', preserveNullAndEmptyArrays: true } },
        {
          $project: {
            _id: 0,
            categoryId: '$_id',
            name: { $ifNull: ['$category.name', 'Uncategorized'] },
            listingCount: 1,
            avgPrice: { $round: ['$avgPrice', 0] },
          },
        },
        { $sort: { listingCount: -1 } },
        { $limit: 8 },
      ]),
      SellerApplicationModel.aggregate([
        { $group: { _id: '$status', count: { $sum: 1 } } },
        { $project: { _id: 0, status: '$_id', count: 1 } },
      ]),
      SellerApplicationModel.aggregate([
        {
          $group: {
            _id: {
              year: { $year: '$createdAt' },
              month: { $month: '$createdAt' },
              status: '$status',
            },
            count: { $sum: 1 },
          },
        },
        { $sort: { '_id.year': 1, '_id.month': 1 } },
        {
          $project: {
            _id: 0,
            year: '$_id.year',
            month: '$_id.month',
            status: '$_id.status',
            count: 1,
          },
        },
      ]),
      OrderModel.aggregate([
        { $match: { paymentStatus: 'paid' } },
        {
          $group: {
            _id: '$sellerId',
            totalRevenue: { $sum: '$amount' },
            orderCount: { $sum: 1 },
          },
        },
        {
          $lookup: {
            from: 'users',
            localField: '_id',
            foreignField: '_id',
            as: 'seller',
          },
        },
        { $unwind: { path: '$seller', preserveNullAndEmptyArrays: true } },
        {
          $project: {
            _id: 0,
            sellerId: '$_id',
            name: { $ifNull: ['$seller.businessName', '$seller.name'] },
            email: '$seller.email',
            totalRevenue: 1,
            orderCount: 1,
          },
        },
        { $sort: { totalRevenue: -1 } },
        { $limit: 5 },
      ]),
      BrandPromotionModel.aggregate([
        { $match: { paymentStatus: 'paid' } },
        {
          $group: {
            _id: null,
            promoRevenue: { $sum: '$amount' },
            promoCount: { $sum: 1 },
            activeCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ['$status', 'active'] },
                      { $gt: ['$expiresAt', new Date()] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
        { $project: { _id: 0 } },
      ]),
    ]);

    const totalOrders = await OrderModel.countDocuments();

    let totalUsers = 0;
    let totalBuyers = 0;
    let approvedSellers = 0;
    let pendingSellers = 0;
    let rejectedSellers = 0;

    for (const row of userRoleAgg) {
      totalUsers += row.count;
      if (row.role === 'user') totalBuyers += row.count;
      if (row.role === 'seller') {
        if (row.sellerStatus === 'approved') approvedSellers += row.count;
        else if (row.sellerStatus === 'pending') pendingSellers += row.count;
        else if (row.sellerStatus === 'rejected') rejectedSellers += row.count;
      }
    }

    const listingsSummary = { total: 0, active: 0, pending: 0, sold: 0, rejected: 0 };
    for (const row of listingStatusAgg) {
      listingsSummary.total += row.count;
      if (row.status === 'approved' || row.status === 'active') listingsSummary.active += row.count;
      else if (row.status === 'pending') listingsSummary.pending += row.count;
      else if (row.status === 'sold') listingsSummary.sold += row.count;
      else if (row.status === 'rejected') listingsSummary.rejected += row.count;
    }

    const appCounts = { pending: 0, approved: 0, rejected: 0 };
    for (const row of sellerAppsAgg) {
      if (row.status === 'pending') appCounts.pending = row.count;
      if (row.status === 'approved') appCounts.approved = row.count;
      if (row.status === 'rejected') appCounts.rejected = row.count;
    }

    // Merge monthly order/revenue & listing trends by label
    const trendMap = new Map<
      string,
      { label: string; sortKey: number; orders: number; revenue: number; listings: number }
    >();
    for (const m of monthlyOrdersAgg) {
      const label = formatMonthLabel(m.year, m.month);
      trendMap.set(label, {
        label,
        sortKey: m.year * 12 + m.month,
        orders: m.orders,
        revenue: m.revenue,
        listings: 0,
      });
    }
    for (const m of monthlyListingsAgg) {
      const label = formatMonthLabel(m.year, m.month);
      const curr = trendMap.get(label) || {
        label,
        sortKey: m.year * 12 + m.month,
        orders: 0,
        revenue: 0,
        listings: 0,
      };
      curr.listings = m.listings;
      trendMap.set(label, curr);
    }

    res.json({
      success: true,
      data: {
        summary: {
          totalUsers,
          totalBuyers,
          totalSellers: approvedSellers + pendingSellers + rejectedSellers,
          approvedSellers,
          pendingSellers,
          listings: listingsSummary,
          totalOrders,
          totalRevenue:
            (orderRevenueAgg[0]?.totalRevenue || 0) + (promoRevenueAgg[0]?.promoRevenue || 0),
          orderRevenue: orderRevenueAgg[0]?.totalRevenue || 0,
          promoRevenue: promoRevenueAgg[0]?.promoRevenue || 0,
          promoCount: promoRevenueAgg[0]?.promoCount || 0,
          activePromos: promoRevenueAgg[0]?.activeCount || 0,
          paidTransactions: orderRevenueAgg[0]?.paidCount || 0,
          sellerApplications: appCounts,
        },
        listingStatusDistribution: listingStatusAgg,
        popularCategories: popularCategoriesAgg,
        monthlyTrends: Array.from(trendMap.values())
          .sort((a, b) => a.sortKey - b.sortKey)
          .map(({ sortKey: _sortKey, ...rest }) => rest),
        sellerApplicationTrends: sellerAppTrendsAgg.map((t) => ({
          label: formatMonthLabel(t.year, t.month),
          status: t.status,
          count: t.count,
        })),
        topSellers: topSellersAgg,
      },
    });
  }),
);

// ================= 4. PUBLIC TELEGRAM VISITOR ALERT (ANTI-SPAM) =================

const visitSchema = z.object({
  path: z.string().max(240).optional().default('/'),
  referrer: z.string().max(300).optional().default(''),
  lang: z.string().max(12).optional().default('en'),
  theme: z.string().max(12).optional().default('light'),
  screen: z.string().max(30).optional().default(''),
});

const BOT_UA_REGEX =
  /bot|crawler|spider|uptimerobot|pingdom|statuscake|health|curl|wget|python|axios|node-fetch|headless|lighthouse|gtmetrix|slurp|facebookexternalhit|whatsapp|telegrambot|slackbot|discordbot|preview|vercel/i;

const visitRateLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 10 });
const recentVisitorIps = new Map<string, number>();
const VISIT_DEDUPE_MS = 5 * 60_000;

function parseDeviceSummary(ua: string): string {
  const isTablet = /ipad|tablet|playbook|silk/i.test(ua);
  const isMobile = !isTablet && /mobi|android|iphone|ipod|blackberry|opera mini/i.test(ua);
  const device = isTablet ? 'Tablet' : isMobile ? 'Mobile' : 'Desktop';

  const browser = /edg\//i.test(ua)
    ? 'Edge'
    : /opr\/|opera/i.test(ua)
      ? 'Opera'
      : /chrome|crios/i.test(ua)
        ? 'Chrome'
        : /safari/i.test(ua) && !/chrome|crios/i.test(ua)
          ? 'Safari'
          : /firefox|fxios/i.test(ua)
            ? 'Firefox'
            : 'Browser';

  const os = /windows/i.test(ua)
    ? 'Windows'
    : /iphone|ipad|ipod/i.test(ua)
      ? 'iOS'
      : /android/i.test(ua)
        ? 'Android'
        : /mac os x|macintosh/i.test(ua)
          ? 'macOS'
          : /linux/i.test(ua)
            ? 'Linux'
            : '';

  return os ? `${device} · ${browser} (${os})` : `${device} · ${browser}`;
}

function formatReferrerHost(rawRef: string): string {
  if (!rawRef || !rawRef.trim()) return 'Direct';
  try {
    const parsed = new URL(rawRef);
    return parsed.hostname.replace(/^www\./, '');
  } catch {
    return 'Direct';
  }
}

router.post(
  '/visit',
  validateRequest(visitSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const botToken = env.TELEGRAM_BOT_TOKEN.trim();
    const chatId = env.TELEGRAM_CHAT_ID.trim().replace(/^id\s*:\s*/i, '');
    if (!botToken || !chatId) {
      res.status(200).json({ success: true, skipped: 'not_configured' });
      return;
    }

    const ua = String(req.headers['user-agent'] || '');
    if (!ua || BOT_UA_REGEX.test(ua)) {
      res.status(200).json({ success: true, skipped: 'bot' });
      return;
    }

    const clientIp =
      String(req.headers['x-forwarded-for'] || '').split(',')[0]?.trim() ||
      req.ip ||
      'unknown';

    if (visitRateLimiter(clientIp)) {
      res.status(200).json({ success: true, skipped: 'rate_limited' });
      return;
    }

    const now = Date.now();
    // Prune stale dedupe entries so memory stays bounded
    if (recentVisitorIps.size > 500) {
      for (const [ip, ts] of recentVisitorIps.entries()) {
        if (now - ts > VISIT_DEDUPE_MS) recentVisitorIps.delete(ip);
      }
    }
    const lastSeen = recentVisitorIps.get(clientIp);
    if (lastSeen && now - lastSeen < VISIT_DEDUPE_MS) {
      res.status(200).json({ success: true, skipped: 'deduped' });
      return;
    }

    const { path, referrer, lang, theme, screen } = req.body as z.infer<typeof visitSchema>;
    const safePath = path.startsWith('/') ? path : '/';
    const sourceHost = formatReferrerHost(referrer);
    const deviceLabel = parseDeviceSummary(ua);
    const cityHeader = String(req.headers['x-vercel-ip-city'] || req.headers['cf-ipcity'] || '').trim();
    const countryHeader = String(
      req.headers['x-vercel-ip-country'] || req.headers['cf-ipcountry'] || '',
    ).trim();
    const region = [cityHeader, countryHeader].filter(Boolean).join(', ') || 'Unknown';
    const dhakaTime = new Date(now).toLocaleString('en-GB', {
      timeZone: 'Asia/Dhaka',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });

    const liveBaseUrl = env.CLIENT_URL.replace(/\/+$/, '');
    const visitedUrl = `${liveBaseUrl}${safePath}`;
    const lines = [
      `🟢 <b>New Visitor on</b> <a href="${escapeHtml(liveBaseUrl)}">${escapeHtml(liveBaseUrl)}</a>`,
      '',
      `📄 <b>Page:</b> <a href="${escapeHtml(visitedUrl)}">${escapeHtml(safePath)}</a>`,
      `🔗 <b>Source:</b> ${escapeHtml(sourceHost)}`,
      `📱 <b>Device:</b> ${escapeHtml(deviceLabel)}${screen ? ` (${escapeHtml(screen)})` : ''}`,
      `🌐 <b>Lang / Theme:</b> ${escapeHtml(lang.toUpperCase())} · ${escapeHtml(theme)}`,
      `📍 <b>Region:</b> ${escapeHtml(region)}`,
      `🕐 <b>Time:</b> ${escapeHtml(dhakaTime)} (BST)`,
    ];

    let sent = false;
    let tgStatus = 0;
    try {
      const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: lines.join('\n'),
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
      });
      tgStatus = tgRes.status;
      if (tgRes.ok) {
        sent = true;
        recentVisitorIps.set(clientIp, now);
      } else {
        const errBody = (await tgRes.json().catch(() => ({}))) as { description?: string };
        console.error(
          '[Telegram Visit Alert] Failed:',
          tgRes.status,
          errBody.description || 'Unknown Telegram error',
        );
      }
    } catch (err) {
      console.error(
        '[Telegram Visit Alert] Network error:',
        err instanceof Error ? err.message : 'unknown',
      );
    }

    res.status(200).json({
      success: true,
      notified: sent,
      ...(sent ? {} : { telegramStatus: tgStatus }),
    });
  }),
);

export const analyticsRoutes = router;
