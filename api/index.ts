import type { Request, Response } from 'express';
import { connectDatabase } from '../src/config/db.js';
import { initAuth } from '../src/modules/auth/auth.js';
import { createApp } from '../src/app.js';

let appPromise: Promise<ReturnType<typeof createApp>> | null = null;

async function initApp() {
  const { db, client } = await connectDatabase();
  initAuth(db, client);
  return createApp();
}

export default async function handler(req: Request, res: Response) {
  try {
    if (!appPromise) {
      appPromise = initApp().catch((err) => {
        appPromise = null;
        throw err;
      });
    }
    const app = await appPromise;
    return app(req, res);
  } catch (err) {
    console.error('Vercel serverless initialization error:', err);
    return res.status(500).json({
      success: false,
      message: 'Server initialization failed. Please check environment variables and database access.',
    });
  }
}
