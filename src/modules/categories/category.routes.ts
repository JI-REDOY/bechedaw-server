import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../../middlewares/auth.middleware.js';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { CategoryModel } from './category.model.js';
import { ListingModel } from '../listings/listing.model.js';
import { AppError } from '../../utils/appError.js';
import { getCache, invalidateCachePrefix, setCache } from '../../utils/cache.js';

const router = Router();

router.use((req, res, next) => {
  if (req.method !== 'GET') {
    res.on('finish', () => {
      if (res.statusCode < 400) invalidateCachePrefix('categories:', 'listings:');
    });
  }
  next();
});

const slugify = (text: string) =>
  text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');

const categoryCreateSchema = z.object({
  name: z.string().min(2).max(60),
  description: z.string().max(300).optional().default(''),
  image: z.string().url().or(z.literal('')).optional().default(''),
  isActive: z.boolean().optional().default(true),
});

const categoryUpdateSchema = categoryCreateSchema.partial();

// Public: list active categories with live approved listing counts
router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const includeInactive = req.query.all === 'true';
    const cacheKey = `categories:list:${includeInactive ? 'all' : 'active'}`;
    const cached = getCache<Record<string, unknown>>(cacheKey);
    if (cached) {
      res.set('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=300');
      res.json(cached);
      return;
    }

    const matchStage = includeInactive ? {} : { isActive: true };

    const categories = await CategoryModel.aggregate([
      { $match: matchStage },
      {
        $lookup: {
          from: 'listings',
          let: { catId: '$_id' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$categoryId', '$$catId'] },
                status: { $in: ['approved', 'active'] },
              },
            },
            { $count: 'count' },
          ],
          as: 'listingStats',
        },
      },
      {
        $addFields: {
          listingCount: { $ifNull: [{ $arrayElemAt: ['$listingStats.count', 0] }, 0] },
        },
      },
      { $project: { listingStats: 0 } },
      { $sort: { name: 1 } },
    ]);

    const payload = { success: true, data: categories };
    setCache(cacheKey, payload, 45_000);
    res.set('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=300');
    res.json(payload);
  }),
);

// Public: get category by id or slug
router.get(
  '/:idOrSlug',
  asyncHandler(async (req: Request, res: Response) => {
    const idOrSlug = String(req.params.idOrSlug);
    const isObjId = /^[0-9a-fA-F]{24}$/.test(idOrSlug);
    const category = await CategoryModel.findOne(
      isObjId ? { _id: idOrSlug } : { slug: idOrSlug.toLowerCase() },
    );
    if (!category) throw new AppError(404, 'Category not found.');
    res.json({ success: true, data: category });
  }),
);

// Admin: create category
router.post(
  '/',
  requireAuth,
  requireRole('admin'),
  validateRequest(categoryCreateSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const slug = slugify(req.body.name);
    const existing = await CategoryModel.findOne({ $or: [{ slug }, { name: req.body.name }] });
    if (existing) throw new AppError(409, 'Category with this name already exists.');

    const created = await CategoryModel.create({
      ...req.body,
      slug,
    });

    res.status(201).json({ success: true, message: 'Category created.', data: created });
  }),
);

// Admin: update category
router.patch(
  '/:id',
  requireAuth,
  requireRole('admin'),
  validateRequest(categoryUpdateSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const updates: Record<string, unknown> = { ...req.body };
    if (req.body.name) {
      updates.slug = slugify(req.body.name);
    }

    const updated = await CategoryModel.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true },
    );
    if (!updated) throw new AppError(404, 'Category not found.');

    res.json({ success: true, message: 'Category updated.', data: updated });
  }),
);

// Admin: delete category (strictly blocked if listings exist)
router.delete(
  '/:id',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const attachedCount = await ListingModel.countDocuments({ categoryId: req.params.id });
    if (attachedCount > 0) {
      throw new AppError(
        400,
        `Cannot delete category: ${attachedCount} listing(s) are currently attached to it. Reassign or remove those listings first.`,
      );
    }

    const deleted = await CategoryModel.findByIdAndDelete(req.params.id);
    if (!deleted) throw new AppError(404, 'Category not found.');

    res.json({ success: true, message: 'Category deleted successfully.' });
  }),
);

export const categoryRoutes = router;
