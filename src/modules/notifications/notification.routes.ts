import { Request, Response, Router } from 'express';
import { requireAuth } from '../../middlewares/auth.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { NotificationModel } from './notification.model.js';

const router = Router();

router.use(requireAuth);

router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const notifications = await NotificationModel.find({ userId: req.user!._id })
      .sort({ createdAt: -1 })
      .limit(40);
    const unreadCount = await NotificationModel.countDocuments({
      userId: req.user!._id,
      isRead: false,
    });
    res.json({ success: true, data: { notifications, unreadCount } });
  }),
);

router.patch(
  '/:id/read',
  asyncHandler(async (req: Request, res: Response) => {
    const updated = await NotificationModel.findOneAndUpdate(
      { _id: req.params.id, userId: req.user!._id },
      { isRead: true },
      { new: true },
    );
    res.json({ success: true, data: updated });
  }),
);

router.patch(
  '/read-all',
  asyncHandler(async (req: Request, res: Response) => {
    await NotificationModel.updateMany(
      { userId: req.user!._id, isRead: false },
      { $set: { isRead: true } },
    );
    res.json({ success: true, message: 'All notifications marked as read.' });
  }),
);

export const notificationRoutes = router;
