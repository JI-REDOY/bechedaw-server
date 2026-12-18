import express, { Application, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import { env } from './config/env.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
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
        return callback(new Error(`CORS blocked for origin: ${origin}`));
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
      timestamp: new Date().toISOString(),
    });
  });

  // 404 & Global Error Handler
  app.use(notFoundHandler);
  app.use(globalErrorHandler);

  return app;
}
