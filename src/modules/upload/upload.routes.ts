import { Request, Response, Router } from 'express';
import multer from 'multer';
import { requireAuth } from '../../middlewares/auth.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { uploadBufferToCloudinary, isCloudinaryConfigured } from '../../config/cloudinary.js';
import { AppError } from '../../utils/appError.js';

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new AppError(400, 'Only JPG, PNG, WebP images or PDF documents (max 5MB) are allowed.'));
    }
  },
});

router.post(
  '/',
  requireAuth,
  upload.single('file'),
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.file) {
      throw new AppError(400, 'No file uploaded.');
    }
    if (!isCloudinaryConfigured) {
      throw new AppError(
        503,
        'Cloudinary is not configured yet. Please provide an image URL or configure Cloudinary keys in .env.',
      );
    }

    const folder =
      typeof req.body.folder === 'string' && req.body.folder.startsWith('bechedaw/')
        ? req.body.folder
        : 'bechedaw/uploads';

    const resourceType = req.file.mimetype === 'application/pdf' ? 'auto' : 'image';
    const result = await uploadBufferToCloudinary(req.file.buffer, folder, resourceType);

    res.status(201).json({
      success: true,
      data: result,
    });
  }),
);

export const uploadRoutes = router;
