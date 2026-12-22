import { Server as HttpServer } from 'node:http';
import mongoose from 'mongoose';
import { Server as SocketServer } from 'socket.io';
import { env } from '../../config/env.js';
import { resolveUserFromHeaders } from '../../middlewares/auth.middleware.js';
import { ConversationModel } from './chat.model.js';

let ioInstance: SocketServer | null = null;

interface SocketUserData {
  userId: string;
  role: string;
  name: string;
}

async function canJoinConversation(user: SocketUserData, conversationId: string): Promise<boolean> {
  if (!conversationId || !mongoose.Types.ObjectId.isValid(conversationId)) return false;
  const conv = await ConversationModel.findById(conversationId).select('participants type').lean<{
    participants: mongoose.Types.ObjectId[];
    type: string;
  }>();
  if (!conv) return false;
  if (conv.participants.some((p) => String(p) === user.userId)) return true;
  // Admins share every admin <-> seller support thread
  return user.role === 'admin' && conv.type === 'admin_seller';
}

export function initChatSocket(httpServer: HttpServer): SocketServer {
  ioInstance = new SocketServer(httpServer, {
    cors: {
      origin: env.CLIENT_ORIGINS,
      credentials: true,
    },
  });

  // Authenticate every socket (BetterAuth JWT in handshake.auth.token, Bearer header, or session cookie)
  ioInstance.use(async (socket, next) => {
    try {
      const handshakeToken =
        typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : null;
      const user = await resolveUserFromHeaders(socket.handshake.headers, handshakeToken);
      if (!user || user.isBanned) {
        return next(new Error('Unauthorized'));
      }
      const data = socket.data as SocketUserData;
      data.userId = user._id.toString();
      data.role = user.role;
      data.name = user.name;
      next();
    } catch {
      next(new Error('Unauthorized'));
    }
  });

  ioInstance.on('connection', (socket) => {
    const me = socket.data as SocketUserData;
    // Each user may only ever listen to their own private room
    socket.join(`user:${me.userId}`);

    socket.on('user:join', () => {
      socket.join(`user:${me.userId}`);
    });

    socket.on('chat:join', async (conversationId: string) => {
      try {
        if (typeof conversationId === 'string' && (await canJoinConversation(me, conversationId))) {
          socket.join(`conv:${conversationId}`);
        }
      } catch {
        // ignore invalid join attempts
      }
    });

    socket.on('chat:leave', (conversationId: string) => {
      if (typeof conversationId === 'string' && conversationId) socket.leave(`conv:${conversationId}`);
    });

    socket.on('chat:typing', (payload: { conversationId: string; userName: string }) => {
      const convId = payload?.conversationId;
      if (typeof convId === 'string' && socket.rooms.has(`conv:${convId}`)) {
        socket.to(`conv:${convId}`).emit('chat:typing', {
          conversationId: convId,
          userName: me.name,
        });
      }
    });
  });

  return ioInstance;
}

export function getSocketIO(): SocketServer | null {
  return ioInstance;
}
