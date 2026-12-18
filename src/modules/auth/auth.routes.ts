import { NextFunction, Request, Response, Router } from 'express';
import { toNodeHandler } from 'better-auth/node';
import { getAuth } from './auth.js';
import { requireAuth } from '../../middlewares/auth.middleware.js';

export function createAuthRouter(): Router {
  const router = Router();

  // Current authenticated user profile (protected with BetterAuth JWT / session middleware)
  router.get('/me', requireAuth, (req: Request, res: Response) => {
    res.status(200).json({
      success: true,
      data: req.user,
    });
  });

  // Delegate all BetterAuth routes (/sign-up/email, /sign-in/email, /sign-out, /get-session, /token, /jwks, /callback/google)
  router.all('/*splat', (req: Request, res: Response, next: NextFunction) => {
    const auth = getAuth();
    const handler = toNodeHandler(auth);
    return handler(req, res).catch(next);
  });

  return router;
}
