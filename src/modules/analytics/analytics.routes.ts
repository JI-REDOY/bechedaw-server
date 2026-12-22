import { Request, Response, Router } from 'express';
import {
  requireApprovedSeller,
  requireAuth,
  requireRole,
} from '../../middlewares/auth.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { UserModel } from '../users/user.model.js';
import { ListingModel } from '../listings/listing.model.js';
import { OrderModel } from '../orders/order.model.js';
import { PaymentModel } from '../payments/payment.model.js';
import { ReviewModel } from '../reviews/review.model.js';
import { SellerApplicationModel } from '../sellerApplications/sellerApplication.model.js';
import { BrandPromotionModel } from '../brandPromotions/brandPromotion.model.js';

const router = Router();

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatMonthLabel(year: number, month: number) {
  return `${MONTH_NAMES[(month - 1) % 12]} ${String(year).slice(-2)}`;
}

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

export const analyticsRoutes = router;
