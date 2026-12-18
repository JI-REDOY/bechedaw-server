import { Server as HttpServer } from 'node:http';
import { Server as SocketServer } from 'socket.io';
import { env } from '../../config/env.js';

let ioInstance: SocketServer | null = null;

export function initChatSocket(httpServer: HttpServer): SocketServer {
  ioInstance = new SocketServer(httpServer, {
    cors: {
      origin: env.CLIENT_ORIGINS,
      credentials: true,
    },
  });

  ioInstance.on('connection', (socket) => {
    socket.on('user:join', (userId: string) => {
      if (userId) socket.join(`user:${userId}`);
    });

    socket.on('chat:join', (conversationId: string) => {
      if (conversationId) socket.join(`conv:${conversationId}`);
    });

    socket.on('chat:leave', (conversationId: string) => {
      if (conversationId) socket.leave(`conv:${conversationId}`);
    });

    socket.on('chat:typing', (payload: { conversationId: string; userName: string }) => {
      if (payload?.conversationId) {
        socket.to(`conv:${payload.conversationId}`).emit('chat:typing', payload);
      }
    });
  });

  return ioInstance;
}

export function getSocketIO(): SocketServer | null {
  return ioInstance;
}
