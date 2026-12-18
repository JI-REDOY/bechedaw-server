import { Request, Response, Router } from 'express';
import { z } from 'zod';
import mongoose from 'mongoose';
import { requireAuth } from '../../middlewares/auth.middleware.js';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ConversationModel, MessageModel } from './chat.model.js';
import { ListingModel } from '../listings/listing.model.js';
import { getSocketIO } from './chat.socket.js';
import { createNotification } from '../notifications/notification.service.js';
import { AppError } from '../../utils/appError.js';

const router = Router();
router.use(requireAuth);

const startConvSchema = z.object({
  listingId: z.string().refine((v) => mongoose.Types.ObjectId.isValid(v), 'Valid listingId required'),
});

const sendMessageSchema = z.object({
  text: z.string().min(1, 'Message cannot be empty').max(2000),
});

// Start or fetch existing conversation between buyer and seller for a listing
router.post(
  '/conversations',
  validateRequest(startConvSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const listing = await ListingModel.findById(req.body.listingId);
    if (!listing) throw new AppError(404, 'Listing not found.');

    const buyerId = req.user!._id;
    const sellerId = listing.sellerId;

    if (buyerId.toString() === sellerId.toString()) {
      throw new AppError(400, 'You cannot start a chat on your own listing.');
    }

    let conv = await ConversationModel.findOne({
      listingId: listing._id,
      participants: { $all: [buyerId, sellerId] },
    })
      .populate('listingId', 'title images price status')
      .populate('participants', 'name businessName profileImage role');

    if (!conv) {
      const created = await ConversationModel.create({
        listingId: listing._id,
        participants: [buyerId, sellerId],
        lastMessage: '',
        lastMessageAt: new Date(),
      });
      conv = await ConversationModel.findById(created._id)
        .populate('listingId', 'title images price status')
        .populate('participants', 'name businessName profileImage role');
    }

    res.status(200).json({ success: true, data: conv });
  }),
);

// List all conversations for current user
router.get(
  '/conversations',
  asyncHandler(async (req: Request, res: Response) => {
    const conversations = await ConversationModel.find({
      participants: req.user!._id,
    })
      .populate('listingId', 'title images price status')
      .populate('participants', 'name businessName profileImage role')
      .sort({ lastMessageAt: -1 });

    res.json({ success: true, data: conversations });
  }),
);

// Fetch messages in a conversation (strict participant check)
router.get(
  '/conversations/:id/messages',
  asyncHandler(async (req: Request, res: Response) => {
    const conv = await ConversationModel.findById(req.params.id);
    if (!conv) throw new AppError(404, 'Conversation not found.');

    const isParticipant = conv.participants.some(
      (p: mongoose.Types.ObjectId) => p.toString() === req.user!._id.toString(),
    );
    if (!isParticipant && req.user!.role !== 'admin') {
      throw new AppError(403, 'You are not part of this conversation.');
    }

    const messages = await MessageModel.find({ conversationId: conv._id })
      .populate('senderId', 'name profileImage role')
      .sort({ createdAt: 1 })
      .limit(100);

    await MessageModel.updateMany(
      { conversationId: conv._id, readBy: { $ne: req.user!._id } },
      { $addToSet: { readBy: req.user!._id } },
    );

    res.json({ success: true, data: messages });
  }),
);

// Send a real-time message
router.post(
  '/conversations/:id/messages',
  validateRequest(sendMessageSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const conv = await ConversationModel.findById(req.params.id).populate('listingId', 'title');
    if (!conv) throw new AppError(404, 'Conversation not found.');

    const uid = req.user!._id.toString();
    const isParticipant = conv.participants.some((p: mongoose.Types.ObjectId) => p.toString() === uid);
    if (!isParticipant) {
      throw new AppError(403, 'You are not part of this conversation.');
    }

    const created = await MessageModel.create({
      conversationId: conv._id,
      senderId: req.user!._id,
      text: req.body.text,
      readBy: [req.user!._id],
    });

    conv.lastMessage = req.body.text.slice(0, 120);
    conv.lastMessageAt = new Date();
    await conv.save();

    const populatedMsg = await MessageModel.findById(created._id).populate(
      'senderId',
      'name profileImage role',
    );

    // Emit live Socket.io events
    const io = getSocketIO();
    const recipients = conv.participants.filter((p: mongoose.Types.ObjectId) => p.toString() !== uid);

    if (io && populatedMsg) {
      io.to(`conv:${conv._id.toString()}`).emit('chat:message', populatedMsg);
      for (const r of recipients) {
        io.to(`user:${r.toString()}`).emit('chat:notification', {
          conversationId: conv._id.toString(),
          message: populatedMsg,
        });
      }
    }

    const listingTitle = (conv.listingId as unknown as { title?: string })?.title || 'a listing';
    for (const r of recipients) {
      await createNotification({
        userId: r,
        type: 'new_message',
        title: `New message from ${req.user!.name}`,
        message: `Regarding "${listingTitle}": ${req.body.text.slice(0, 90)}`,
        link: '/dashboard/messages',
      });
    }

    res.status(201).json({ success: true, data: populatedMsg });
  }),
);

export const chatRoutes = router;
