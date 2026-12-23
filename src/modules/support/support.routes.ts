import { Request, Response, Router } from 'express';
import { z } from 'zod';
import mongoose from 'mongoose';
import { requireAuth, requireRole } from '../../middlewares/auth.middleware.js';
import { validateRequest } from '../../middlewares/validate.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { safeContainsRegex } from '../../utils/security.js';
import { AppError } from '../../utils/appError.js';
import { sendEmailNotification } from '../../utils/email.js';
import { UserModel } from '../users/user.model.js';
import { createNotification } from '../notifications/notification.service.js';
import { getSocketIO } from '../chat/chat.socket.js';
import {
  ContactMessageModel,
  NewsletterSubscriberModel,
} from './support.model.js';

const router = Router();

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const createContactSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters.').max(100),
  email: z.string().trim().email('Please provide a valid email address.').max(160),
  topic: z.enum(['order', 'seller', 'refund', 'general']).optional().default('general'),
  subject: z.string().trim().max(160).optional().default(''),
  message: z.string().trim().min(5, 'Message must be at least 5 characters.').max(3000),
});

const newsletterSchema = z.object({
  email: z.string().trim().email('Please enter a valid email address.').max(160),
});

const adminUpdateSchema = z.object({
  status: z.enum(['open', 'in_progress', 'resolved']).optional(),
  adminReply: z.string().trim().max(3000).optional(),
});

const trackTicketSchema = z.object({
  ticketId: z.string().trim().min(4, 'Enter your Ticket ID.').max(64),
  email: z.string().trim().email('Enter the email used when sending.').max(160),
});

const TOPIC_LABELS: Record<string, string> = {
  order: 'Order Issue',
  seller: 'Seller Verification',
  refund: 'Refund Request',
  general: 'General Inquiry',
};

// Public: submit a real Contact / Support message (saved in MongoDB + alerts admins in realtime + email)
router.post(
  '/contact',
  validateRequest(createContactSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { name, email, topic, subject, message } = req.body;

    // Associate user account if email matches a registered user
    const existingUser = await UserModel.findOne({ email: email.toLowerCase() }).select('_id');

    const ticket = await ContactMessageModel.create({
      userId: existingUser?._id || null,
      name,
      email: email.toLowerCase(),
      topic,
      subject: subject || TOPIC_LABELS[topic] || 'Support Inquiry',
      message,
      status: 'open',
    });

    const admins = await UserModel.find({ role: 'admin', isBanned: { $ne: true } }).select('_id email name');
    const io = getSocketIO();

    // Notify every admin (DB notification + SMTP email + Socket.IO live push)
    await Promise.all(
      admins.map(async (admin) => {
        try {
          await createNotification({
            userId: admin._id,
            type: 'system',
            title: `New Support Ticket (${TOPIC_LABELS[topic] || topic})`,
            message: `${name} (${email}) wrote: "${message.slice(0, 140)}${message.length > 140 ? '...' : ''}"`,
            link: `/dashboard/admin/support?ticket=${ticket._id}`,
            sendEmail: true,
          });
        } catch {
          // Do not fail ticket creation if notification email hiccups
        }
        if (io) {
          io.to(`user:${admin._id.toString()}`).emit('support:new', ticket);
        }
      }),
    );

    res.status(201).json({
      success: true,
      message: 'Message received! Our support team will reply soon.',
      data: {
        ticketId: ticket._id.toString(),
        shortId: ticket._id.toString().slice(-6).toUpperCase(),
        status: ticket.status,
        createdAt: ticket.createdAt,
      },
    });
  }),
);

// Public: real Newsletter subscription persisted in MongoDB
router.post(
  '/newsletter',
  validateRequest(newsletterSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const email = String(req.body.email).trim().toLowerCase();
    const existing = await NewsletterSubscriberModel.findOne({ email });
    if (existing) {
      return res.status(200).json({
        success: true,
        alreadySubscribed: true,
        message: 'You are already subscribed to Bechedaw.com weekly deals.',
      });
    }

    await NewsletterSubscriberModel.create({ email });

    res.status(201).json({
      success: true,
      alreadySubscribed: false,
      message: 'Subscribed to Bechedaw.com weekly curated deals!',
    });
  }),
);

// Public: track a ticket by Ticket ID (full _id OR 6-char short ID) + matching email
router.post(
  '/track',
  validateRequest(trackTicketSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const rawId = String(req.body.ticketId).replace(/^#/, '').trim();
    const email = String(req.body.email).trim().toLowerCase();

    let ticket = null;
    if (mongoose.Types.ObjectId.isValid(rawId)) {
      ticket = await ContactMessageModel.findOne({ _id: rawId, email });
    } else if (/^[a-f0-9]{6,12}$/i.test(rawId)) {
      const candidates = await ContactMessageModel.find({ email }).sort({ createdAt: -1 }).limit(30);
      ticket =
        candidates.find((c) => c._id.toString().toLowerCase().endsWith(rawId.toLowerCase())) || null;
    }

    if (!ticket) {
      throw new AppError(404, 'No support ticket found matching that Ticket ID and email.');
    }

    const replies =
      Array.isArray(ticket.replies) && ticket.replies.length > 0
        ? ticket.replies
        : ticket.adminReply
          ? [
              {
                sender: 'admin',
                senderName: 'Bechedaw Support',
                text: ticket.adminReply,
                at: ticket.repliedAt || ticket.updatedAt,
              },
            ]
          : [];

    res.json({
      success: true,
      data: {
        _id: ticket._id.toString(),
        shortId: ticket._id.toString().slice(-6).toUpperCase(),
        name: ticket.name,
        email: ticket.email,
        topic: ticket.topic,
        subject: ticket.subject,
        message: ticket.message,
        status: ticket.status,
        adminReply: ticket.adminReply || '',
        repliedAt: ticket.repliedAt,
        replies,
        createdAt: ticket.createdAt,
        updatedAt: ticket.updatedAt,
      },
    });
  }),
);

// Authenticated User / Seller: view all support tickets matching userId or account email
router.get(
  '/my',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const tickets = await ContactMessageModel.find({
      $or: [{ userId: req.user!._id }, { email: req.user!.email.toLowerCase() }],
    })
      .populate('repliedBy', 'name')
      .sort({ updatedAt: -1 })
      .limit(50);

    res.json({ success: true, data: tickets });
  }),
);

// Admin: list & search support tickets with live status counts
router.get(
  '/admin',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const { status, topic, search } = req.query;
    const filter: Record<string, unknown> = {};

    if (status && typeof status === 'string' && ['open', 'in_progress', 'resolved'].includes(status)) {
      filter.status = status;
    }
    if (topic && typeof topic === 'string' && ['order', 'seller', 'refund', 'general'].includes(topic)) {
      filter.topic = topic;
    }
    if (search && typeof search === 'string' && search.trim()) {
      const rx = safeContainsRegex(search);
      filter.$or = [{ name: rx }, { email: rx }, { subject: rx }, { message: rx }];
    }

    const [tickets, statusAgg, newsletterCount] = await Promise.all([
      ContactMessageModel.find(filter)
        .populate('repliedBy', 'name email')
        .sort({ createdAt: -1 })
        .limit(100),
      ContactMessageModel.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      NewsletterSubscriberModel.countDocuments(),
    ]);

    const counts = { all: 0, open: 0, in_progress: 0, resolved: 0 };
    for (const row of statusAgg) {
      if (row._id in counts) {
        counts[row._id as keyof typeof counts] = row.count;
      }
      counts.all += row.count;
    }

    res.json({
      success: true,
      data: tickets,
      counts,
      newsletterCount,
    });
  }),
);

// Admin: update status and/or send a real email reply to the sender
router.patch(
  '/admin/:id',
  requireAuth,
  requireRole('admin'),
  validateRequest(adminUpdateSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(400, 'Invalid ticket ID.');
    }

    const ticket = await ContactMessageModel.findById(id);
    if (!ticket) throw new AppError(404, 'Support ticket not found.');

    const { status, adminReply } = req.body as { status?: 'open' | 'in_progress' | 'resolved'; adminReply?: string };

    if (status) ticket.status = status;

    let emailResult: { ok: boolean; error?: string } | null = null;
    if (adminReply && adminReply.trim()) {
      const cleanReply = adminReply.trim();
      const now = new Date();
      // Preserve legacy single reply inside thread if migrating an older ticket
      if ((!ticket.replies || ticket.replies.length === 0) && ticket.adminReply) {
        ticket.replies = [
          {
            sender: 'admin',
            senderName: 'Bechedaw Support',
            text: ticket.adminReply,
            at: ticket.repliedAt || ticket.updatedAt,
          },
        ];
      }
      ticket.replies.push({
        sender: 'admin',
        senderName: req.user!.name || 'Admin Support',
        text: cleanReply,
        at: now,
      });
      ticket.adminReply = cleanReply;
      ticket.repliedBy = req.user!._id;
      ticket.repliedAt = now;
      if (!status && ticket.status === 'open') {
        ticket.status = 'resolved';
      }

      emailResult = await sendEmailNotification({
        to: ticket.email,
        subject: `Re: ${ticket.subject || 'Your Bechedaw.com Support Request'} [#${ticket._id.toString().slice(-6).toUpperCase()}]`,
        html: `
          <div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px;margin:auto;padding:24px;background:#F3F7F5;border-radius:14px;">
            <h2 style="color:#136656;margin:0 0 12px;">Bechedaw.com Support</h2>
            <div style="background:#ffffff;padding:20px;border-radius:12px;border:1px solid #DFEAE5;">
              <p style="margin:0 0 10px;color:#102521;">Hi ${escapeHtml(ticket.name)},</p>
              <p style="margin:0 0 14px;color:#102521;line-height:1.6;white-space:pre-line;">${escapeHtml(cleanReply)}</p>
              <div style="margin-top:16px;padding-top:12px;border-top:1px solid #EBF1EE;font-size:12px;color:#5A6D67;">
                <strong>Ticket #${ticket._id.toString().slice(-6).toUpperCase()}</strong> · ${escapeHtml(TOPIC_LABELS[ticket.topic] || ticket.topic)}<br/>
                <em>"${escapeHtml(ticket.message.slice(0, 180))}${ticket.message.length > 180 ? '...' : ''}"</em>
              </div>
            </div>
            <p style="font-size:11px;color:#5A6D67;margin-top:14px;">Verified Community Buy &amp; Sell Marketplace</p>
          </div>
        `,
      });

      const targetUserId =
        ticket.userId || (await UserModel.findOne({ email: ticket.email.toLowerCase() }).select('_id'))?._id;
      if (targetUserId) {
        if (!ticket.userId) ticket.userId = targetUserId;
        await createNotification({
          userId: targetUserId,
          type: 'system',
          title: 'Support Team Replied to Your Inquiry',
          message: `Ticket #${ticket._id.toString().slice(-6).toUpperCase()}: "${cleanReply.slice(0, 120)}${cleanReply.length > 120 ? '...' : ''}"`,
          link: `/dashboard/user/support?ticket=${ticket._id}`,
        }).catch(() => {});
      }
    }

    await ticket.save();
    await ticket.populate('repliedBy', 'name email');

    res.json({
      success: true,
      emailSent: emailResult ? emailResult.ok : undefined,
      emailError: emailResult && !emailResult.ok ? emailResult.error : undefined,
      message: emailResult
        ? emailResult.ok
          ? 'Reply emailed and ticket updated.'
          : `Reply saved, but email failed: ${emailResult.error}`
        : 'Ticket status updated.',
      data: ticket,
    });
  }),
);

// Admin: delete ticket
router.delete(
  '/admin/:id',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(400, 'Invalid ticket ID.');
    }
    const deleted = await ContactMessageModel.findByIdAndDelete(id);
    if (!deleted) throw new AppError(404, 'Support ticket not found.');

    res.json({ success: true, message: 'Support ticket deleted.' });
  }),
);

// Admin: list & search newsletter subscribers
router.get(
  '/admin/newsletter',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const { search } = req.query;
    const filter: Record<string, unknown> = {};
    if (search && typeof search === 'string' && search.trim()) {
      filter.email = safeContainsRegex(search);
    }

    const [subscribers, total] = await Promise.all([
      NewsletterSubscriberModel.find(filter).sort({ createdAt: -1 }).limit(500),
      NewsletterSubscriberModel.countDocuments(),
    ]);

    res.json({
      success: true,
      data: subscribers,
      total,
    });
  }),
);

// Admin: delete a newsletter subscriber
router.delete(
  '/admin/newsletter/:id',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(400, 'Invalid subscriber ID.');
    }
    const deleted = await NewsletterSubscriberModel.findByIdAndDelete(id);
    if (!deleted) throw new AppError(404, 'Subscriber not found.');

    res.json({ success: true, message: 'Subscriber removed.' });
  }),
);

export const supportRoutes = router;
