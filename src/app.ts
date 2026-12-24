import express, { Application, NextFunction, Request, Response } from 'express';
import { createRateLimiter } from './utils/security.js';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import mongoose from 'mongoose';
import { env } from './config/env.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { userRoutes } from './modules/users/user.routes.js';
import { categoryRoutes } from './modules/categories/category.routes.js';
import { listingRoutes } from './modules/listings/listing.routes.js';
import { sellerApplicationRoutes } from './modules/sellerApplications/sellerApplication.routes.js';
import { orderRoutes } from './modules/orders/order.routes.js';
import { paymentRoutes } from './modules/payments/payment.routes.js';
import { reviewRoutes } from './modules/reviews/review.routes.js';
import { analyticsRoutes } from './modules/analytics/analytics.routes.js';
import { notificationRoutes } from './modules/notifications/notification.routes.js';
import { uploadRoutes } from './modules/upload/upload.routes.js';
import { aiRoutes } from './modules/ai/ai.routes.js';
import { chatRoutes } from './modules/chat/chat.routes.js';
import { supportRoutes } from './modules/support/support.routes.js';
import { brandPromotionRoutes } from './modules/brandPromotions/brandPromotion.routes.js';
import { offerRoutes } from './modules/offers/offer.routes.js';
import { reportRoutes } from './modules/reports/report.routes.js';
import { globalErrorHandler, notFoundHandler } from './middlewares/error.middleware.js';

export function createApp(): Application {
  const app: Application = express();

  app.set('trust proxy', 1);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || env.CLIENT_ORIGINS.includes(origin)) {
          return callback(null, true);
        }
        // Deny without throwing (throwing turned every foreign-origin request into a 500)
        return callback(null, false);
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    }),
  );

  app.use(morgan(env.NODE_ENV === 'production' ? 'combined' : 'dev'));
  app.use(cookieParser());

  // BetterAuth must be mounted BEFORE express.json() so it can parse its own request stream
  app.use('/api/auth', createAuthRouter());

  // JSON & URL-encoded body parsers for all application REST endpoints
  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ extended: true, limit: '5mb' }));

  // Express 5 leaves req.body undefined when no body is sent — normalize so handlers never crash
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (req.body === undefined || req.body === null) req.body = {};
    next();
  });

  // Abuse protection for public, cost-bearing endpoints (Gemini AI, support emails)
  const aiLimiter = createRateLimiter({ windowMs: 60_000, max: 20 });
  const publicFormLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 10 });
  app.use('/api/ai/chat', (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'POST' && aiLimiter(req.ip || 'unknown')) {
      return res.status(429).json({
        success: false,
        message: 'Too many assistant requests. Please wait a minute and try again.',
      });
    }
    next();
  });
  app.use(['/api/support/contact', '/api/support/newsletter'], (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'POST' && publicFormLimiter(`${req.ip || 'unknown'}:${req.baseUrl}`)) {
      return res.status(429).json({
        success: false,
        message: 'Too many submissions. Please try again in a few minutes.',
      });
    }
    next();
  });

  app.get('/', (_req: Request, res: Response) => {
    res.status(200).json({
      success: true,
      service: 'Bechedaw.com API',
      version: '1.0.0',
      docs: '/api/health',
    });
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    res.status(200).json({
      success: true,
      service: 'Bechedaw.com API',
      status: 'healthy',
      dbConnected: mongoose.connection.readyState === 1,
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  // Core Marketplace API Routes
  app.use('/api/users', userRoutes);
  app.use('/api/categories', categoryRoutes);
  app.use('/api/listings', listingRoutes);
  app.use('/api/seller-applications', sellerApplicationRoutes);
  app.use('/api/orders', orderRoutes);
  app.use('/api/payments', paymentRoutes);
  app.use('/api/reviews', reviewRoutes);
  app.use('/api/analytics', analyticsRoutes);
  app.use('/api/notifications', notificationRoutes);
  app.use('/api/upload', uploadRoutes);
  app.use('/api/ai', aiRoutes);
  app.use('/api/chat', chatRoutes);
  app.use('/api/support', supportRoutes);
  app.use('/api/brand-promotions', brandPromotionRoutes);
  app.use('/api/offers', offerRoutes);
  app.use('/api/reports', reportRoutes);

  // 404 & Global Error Handler
  app.use(notFoundHandler);
  app.use(globalErrorHandler);

  return app;
}
