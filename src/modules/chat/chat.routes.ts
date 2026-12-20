import { Request, Response, Router } from 'express';
import { z } from 'zod';
import mongoose from 'mongoose';
import { requireAuth, requireRole } from '../../middlewares/auth.middleware.js';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ConversationModel, MessageModel } from './chat.model.js';
import { ListingModel } from '../listings/listing.model.js';
import { UserModel } from '../users/user.model.js';
import { getSocketIO } from './chat.socket.js';
import { createNotification } from '../notifications/notification.service.js';
import { AppError } from '../../utils/appError.js';

const router = Router();
router.use(requireAuth);

const startConvSchema = z.object({
  listingId: z.string().refine((v) => mongoose.Types.ObjectId.isValid(v), 'Valid listingId required'),
});

const startAdminSellerSchema = z.object({
  sellerId: z
    .string()
    .refine((v) => mongoose.Types.ObjectId.isValid(v), 'Valid sellerId required')
    .optional(),
});

const sendMessageSchema = z.object({
  text: z.string().min(1, 'Message cannot be empty').max(2000),
});

interface RawUserShape {
  _id: mongoose.Types.ObjectId | string;
  name?: string;
  businessName?: string;
  profileImage?: string;
  role?: string;
}

/** Deterministic Admin 1, Admin 2, ... alias mapping ordered by creation date */
async function getAdminAliasMap(): Promise<{
  aliasById: Map<string, string>;
  adminIds: mongoose.Types.ObjectId[];
}> {
  const admins = await UserModel.find({ role: 'admin', isBanned: { $ne: true } })
    .sort({ createdAt: 1, _id: 1 })
    .select('_id')
    .lean<{ _id: mongoose.Types.ObjectId }[]>();

  const aliasById = new Map<string, string>();
  admins.forEach((admin, idx) => {
    aliasById.set(String(admin._id), `Admin ${idx + 1}`);
  });
  return {
    aliasById,
    adminIds: admins.map((a) => a._id),
  };
}

function formatParticipant(
  u: RawUserShape,
  viewerIsAdmin: boolean,
  aliasById: Map<string, string>,
) {
  const id = String(u._id);
  const alias = aliasById.get(id);
  if (u.role === 'admin' || alias) {
    const label = alias || 'Admin';
    if (viewerIsAdmin) {
      const cleanName = (u.name || '').replace(/\s*\(admin\)\s*$/i, '').trim();
      return {
        _id: id,
        name: cleanName ? `${label} (${cleanName})` : label,
        adminAlias: label,
        businessName: '',
        profileImage: '',
        role: 'admin',
        isMaskedAdmin: true,
      };
    }
    return {
      _id: id,
      name: label,
      adminAlias: label,
      businessName: '',
      profileImage: '',
      role: 'admin',
      isMaskedAdmin: true,
    };
  }
  return {
    _id: id,
    name: u.name || 'Member',
    businessName: u.businessName || '',
    profileImage: u.profileImage || '',
    role: u.role || 'user',
    isMaskedAdmin: false,
  };
}

function serializeConversation(
  conv: {
    _id: unknown;
    type?: string;
    listingId?: unknown;
    sellerId?: unknown;
    participants?: unknown[];
    lastMessage?: string;
    lastMessageAt?: Date;
    createdAt?: Date;
    updatedAt?: Date;
    toObject?: () => Record<string, unknown>;
  },
  viewerIsAdmin: boolean,
  aliasById: Map<string, string>,
  unreadCount = 0,
) {
  const obj = typeof conv.toObject === 'function' ? conv.toObject() : conv;
  const rawParticipants = Array.isArray(obj.participants) ? (obj.participants as RawUserShape[]) : [];
  return {
    ...obj,
    type: obj.type || 'listing',
    unreadCount,
    participants: rawParticipants.map((p) => formatParticipant(p, viewerIsAdmin, aliasById)),
  };
}

function serializeMessage(
  msg: {
    _id: unknown;
    conversationId: unknown;
    senderId: unknown;
    text: string;
    readBy?: unknown[];
    createdAt?: Date;
    updatedAt?: Date;
    toObject?: () => Record<string, unknown>;
  },
  viewerIsAdmin: boolean,
  aliasById: Map<string, string>,
) {
  const obj = typeof msg.toObject === 'function' ? msg.toObject() : msg;
  const sender = obj.senderId as RawUserShape | null;
  return {
    ...obj,
    senderId: sender ? formatParticipant(sender, viewerIsAdmin, aliasById) : obj.senderId,
  };
}

// Admin helper: list sellers so admins can start a direct chat easily
router.get(
  '/sellers',
  requireRole('admin'),
  asyncHandler(async (_req: Request, res: Response) => {
    const sellers = await UserModel.find({
      role: 'seller',
      isBanned: { $ne: true },
    })
      .select('name businessName email profileImage sellerStatus isIdentityVerified')
      .sort({ businessName: 1, name: 1 })
      .lean();

    res.json({ success: true, data: sellers });
  }),
);

// Start or fetch direct Admin <-> Seller conversation (no listing required)
router.post(
  '/admin-seller',
  validateRequest(startAdminSellerSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const user = req.user!;
    const { aliasById, adminIds } = await getAdminAliasMap();
    if (adminIds.length === 0) {
      throw new AppError(404, 'No active admin account available right now.');
    }

    let targetSellerId: mongoose.Types.ObjectId;
    if (user.role === 'admin') {
      const sid = String(req.body.sellerId || '');
      if (!sid || !mongoose.Types.ObjectId.isValid(sid)) {
        throw new AppError(400, 'Please select a valid seller to message.');
      }
      const sellerDoc = await UserModel.findById(sid).select('_id role');
      if (!sellerDoc || sellerDoc.role !== 'seller') {
        throw new AppError(404, 'Seller account not found.');
      }
      targetSellerId = sellerDoc._id;
    } else if (user.role === 'seller') {
      targetSellerId = user._id;
    } else {
      throw new AppError(
        403,
        'Direct admin messaging is available for sellers and admins. Buyers can use the Contact page.',
      );
    }

    let conv = await ConversationModel.findOne({
      type: 'admin_seller',
      sellerId: targetSellerId,
    })
      .populate('listingId', 'title images price status')
      .populate('participants', 'name businessName profileImage role');

    if (!conv) {
      const participantIds = Array.from(
        new Set([targetSellerId.toString(), ...adminIds.map((id) => id.toString())]),
      ).map((id) => new mongoose.Types.ObjectId(id));

      const created = await ConversationModel.create({
        type: 'admin_seller',
        listingId: null,
        sellerId: targetSellerId,
        participants: participantIds,
        lastMessage: '',
        lastMessageAt: new Date(),
      });
      conv = await ConversationModel.findById(created._id)
        .populate('listingId', 'title images price status')
        .populate('participants', 'name businessName profileImage role');
    } else {
      // Ensure any newly created admin is also included in this shared support thread
      const existingSet = new Set(
        (conv.participants as unknown as RawUserShape[]).map((p) => String(p._id)),
      );
      const missingAdmins = adminIds.filter((aid) => !existingSet.has(aid.toString()));
      if (missingAdmins.length > 0) {
        await ConversationModel.updateOne(
          { _id: conv._id },
          { $addToSet: { participants: { $each: missingAdmins } } },
        );
        conv = await ConversationModel.findById(conv._id)
          .populate('listingId', 'title images price status')
          .populate('participants', 'name businessName profileImage role');
      }
    }

    res.status(200).json({
      success: true,
      data: serializeConversation(conv!, user.role === 'admin', aliasById),
    });
  }),
);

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
        type: 'listing',
        listingId: listing._id,
        sellerId: sellerId,
        participants: [buyerId, sellerId],
        lastMessage: '',
        lastMessageAt: new Date(),
      });
      conv = await ConversationModel.findById(created._id)
        .populate('listingId', 'title images price status')
        .populate('participants', 'name businessName profileImage role');
    }

    const { aliasById } = await getAdminAliasMap();
    res.status(200).json({
      success: true,
      data: serializeConversation(conv!, req.user!.role === 'admin', aliasById),
    });
  }),
);

// Lightweight unread message count for dashboard sidebar badge
router.get(
  '/unread-count',
  asyncHandler(async (req: Request, res: Response) => {
    const isAdmin = req.user!.role === 'admin';
    const filter = isAdmin
      ? { $or: [{ participants: req.user!._id }, { type: 'admin_seller' }] }
      : { participants: req.user!._id };
    const convs = await ConversationModel.find(filter).select('_id').lean();
    if (convs.length === 0) {
      res.json({ success: true, data: { count: 0 } });
      return;
    }
    const count = await MessageModel.countDocuments({
      conversationId: { $in: convs.map((c) => c._id) },
      senderId: { $ne: req.user!._id },
      readBy: { $ne: req.user!._id },
    });
    res.json({ success: true, data: { count } });
  }),
);

// List all conversations for current user (admins see all admin_seller threads too)
router.get(
  '/conversations',
  asyncHandler(async (req: Request, res: Response) => {
    const isAdmin = req.user!.role === 'admin';
    const filter = isAdmin
      ? { $or: [{ participants: req.user!._id }, { type: 'admin_seller' }] }
      : { participants: req.user!._id };

    const [conversations, { aliasById }] = await Promise.all([
      ConversationModel.find(filter)
        .populate('listingId', 'title images price status')
        .populate('participants', 'name businessName profileImage role')
        .sort({ lastMessageAt: -1 }),
      getAdminAliasMap(),
    ]);

    const unreadMap = new Map<string, number>();
    if (conversations.length > 0) {
      const unreadAgg = await MessageModel.aggregate<{
        _id: mongoose.Types.ObjectId;
        count: number;
      }>([
        {
          $match: {
            conversationId: { $in: conversations.map((c) => c._id) },
            senderId: { $ne: req.user!._id },
            readBy: { $ne: req.user!._id },
          },
        },
        { $group: { _id: '$conversationId', count: { $sum: 1 } } },
      ]);
      for (const row of unreadAgg) {
        unreadMap.set(row._id.toString(), row.count);
      }
    }

    res.json({
      success: true,
      data: conversations.map((c) =>
        serializeConversation(c, isAdmin, aliasById, unreadMap.get(c._id.toString()) || 0),
      ),
    });
  }),
);

// Mark all messages in a conversation as read for the current user
router.patch(
  '/conversations/:id/read',
  asyncHandler(async (req: Request, res: Response) => {
    const conv = await ConversationModel.findById(req.params.id).select('participants type');
    if (!conv) throw new AppError(404, 'Conversation not found.');
    const isAdmin = req.user!.role === 'admin';
    const isParticipant = conv.participants.some(
      (p: mongoose.Types.ObjectId) => p.toString() === req.user!._id.toString(),
    );
    if (!isParticipant && !(isAdmin && conv.type === 'admin_seller')) {
      throw new AppError(403, 'You are not part of this conversation.');
    }
    await MessageModel.updateMany(
      { conversationId: conv._id, readBy: { $ne: req.user!._id } },
      { $addToSet: { readBy: req.user!._id } },
    );
    res.json({ success: true });
  }),
);

// Fetch messages in a conversation (strict participant check + admin masking)
router.get(
  '/conversations/:id/messages',
  asyncHandler(async (req: Request, res: Response) => {
    const conv = await ConversationModel.findById(req.params.id);
    if (!conv) throw new AppError(404, 'Conversation not found.');

    const isAdmin = req.user!.role === 'admin';
    const isParticipant = conv.participants.some(
      (p: mongoose.Types.ObjectId) => p.toString() === req.user!._id.toString(),
    );
    if (!isParticipant && !isAdmin) {
      throw new AppError(403, 'You are not part of this conversation.');
    }

    const [messages, { aliasById }] = await Promise.all([
      MessageModel.find({ conversationId: conv._id })
        .populate('senderId', 'name profileImage role')
        .sort({ createdAt: 1 })
        .limit(100),
      getAdminAliasMap(),
    ]);

    await MessageModel.updateMany(
      { conversationId: conv._id, readBy: { $ne: req.user!._id } },
      { $addToSet: { readBy: req.user!._id } },
    );

    res.json({
      success: true,
      data: messages.map((m) => serializeMessage(m, isAdmin, aliasById)),
    });
  }),
);

// Send a real-time message (masked Admin 1/Admin 2 identity on Socket.IO + notifications!)
router.post(
  '/conversations/:id/messages',
  validateRequest(sendMessageSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const conv = await ConversationModel.findById(req.params.id).populate('listingId', 'title');
    if (!conv) throw new AppError(404, 'Conversation not found.');

    const uid = req.user!._id.toString();
    const isAdmin = req.user!.role === 'admin';
    const isAdminSellerThread = conv.type === 'admin_seller';
    const isParticipant = conv.participants.some(
      (p: mongoose.Types.ObjectId) => p.toString() === uid,
    );

    if (!isParticipant && !(isAdmin && isAdminSellerThread)) {
      throw new AppError(403, 'You are not part of this conversation.');
    }

    const { aliasById, adminIds } = await getAdminAliasMap();

    // Auto-add replying admin to participants if missing
    if (isAdmin && isAdminSellerThread && !isParticipant) {
      await ConversationModel.updateOne(
        { _id: conv._id },
        { $addToSet: { participants: req.user!._id } },
      );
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

    // Emit MASKED payload over Socket.IO so real admin name/photo is NEVER leaked to sellers
    const maskedPayload = serializeMessage(populatedMsg!, false, aliasById);
    const adminPayload = serializeMessage(populatedMsg!, true, aliasById);

    const io = getSocketIO();
    const recipients = new Set<string>();
    for (const p of conv.participants as mongoose.Types.ObjectId[]) {
      if (p.toString() !== uid) recipients.add(p.toString());
    }
    if (isAdminSellerThread && !isAdmin) {
      for (const aid of adminIds) {
        if (aid.toString() !== uid) recipients.add(aid.toString());
      }
    }

    if (io) {
      io.to(`conv:${conv._id.toString()}`).emit('chat:message', maskedPayload);
      for (const rid of recipients) {
        io.to(`user:${rid}`).emit('chat:notification', {
          conversationId: conv._id.toString(),
          message: aliasById.has(rid) ? adminPayload : maskedPayload,
        });
      }
    }

    const senderDisplayForSeller = isAdmin ? aliasById.get(uid) || 'Admin' : req.user!.name;
    const listingTitle = (conv.listingId as unknown as { title?: string })?.title || 'a listing';

    for (const rid of recipients) {
      const recipientIsAdmin = aliasById.has(rid);
      const title = isAdminSellerThread
        ? recipientIsAdmin
          ? `Seller message from ${req.user!.businessName || req.user!.name}`
          : `New message from ${senderDisplayForSeller}`
        : `New message from ${senderDisplayForSeller}`;

      const body = isAdminSellerThread
        ? req.body.text.slice(0, 100)
        : `Regarding "${listingTitle}": ${req.body.text.slice(0, 90)}`;

      await createNotification({
        userId: new mongoose.Types.ObjectId(rid),
        type: 'new_message',
        title,
        message: body,
        link: `/dashboard/messages?conv=${conv._id.toString()}`,
      });
    }

    res.status(201).json({
      success: true,
      data: isAdmin ? adminPayload : maskedPayload,
    });
  }),
);

export const chatRoutes = router;
