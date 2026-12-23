import { Types } from 'mongoose';
import { NotificationModel, NotificationType } from './notification.model.js';
import { UserModel } from '../users/user.model.js';
import { sendEmailNotification } from '../../utils/email.js';
import { escapeHtml } from '../../utils/security.js';
import { getSocketIO } from '../chat/chat.socket.js';

export async function createNotification(input: {
  userId: string | Types.ObjectId;
  type: NotificationType;
  title: string;
  message: string;
  link?: string;
  sendEmail?: boolean;
}) {
  const notification = await NotificationModel.create({
    userId: input.userId,
    type: input.type,
    title: input.title,
    message: input.message,
    link: input.link || '',
  });

  // Push real-time update to the user's authenticated Socket.IO room (no page refresh needed!)
  try {
    const io = getSocketIO();
    if (io) {
      io.to(`user:${String(input.userId)}`).emit('data:updated', {
        id: String(notification._id),
        type: input.type,
        title: input.title,
        message: input.message,
        link: input.link || '',
        at: Date.now(),
      });
    }
  } catch {
    // non-fatal if socket server is not yet attached
  }

  if (input.sendEmail) {
    const user = await UserModel.findById(input.userId).select('email name');
    if (user?.email) {
      void sendEmailNotification({
        to: user.email,
        subject: `Bechedaw.com — ${input.title}`,
        html: `
          <div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px;margin:auto;padding:24px;background:#F7F5F0;border-radius:12px;">
            <h2 style="color:#0E5A46;margin:0 0 12px;">Bechedaw.com</h2>
            <div style="background:#ffffff;padding:20px;border-radius:10px;border:1px solid #E4DFD4;">
              <h3 style="margin:0 0 8px;color:#141917;">${escapeHtml(input.title)}</h3>
              <p style="margin:0;color:#5B645F;line-height:1.6;">Hi ${escapeHtml(user.name)},<br/><br/>${escapeHtml(input.message)}</p>
            </div>
            <p style="font-size:12px;color:#5B645F;margin-top:16px;">Verified Community Buy &amp; Sell Marketplace</p>
          </div>
        `,
      });
    }
  }

  return notification;
}
