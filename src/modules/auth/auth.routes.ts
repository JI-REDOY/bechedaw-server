import { NextFunction, Request, Response, Router } from 'express';
import { toNodeHandler } from 'better-auth/node';
import { env } from '../../config/env.js';
import { getAuth } from './auth.js';
import { invalidateAuthUserCache, requireAuth } from '../../middlewares/auth.middleware.js';

export function createAuthRouter(): Router {
  const router = Router();

  // Current authenticated user profile (protected with BetterAuth JWT / session middleware)
  router.get('/me', requireAuth, (req: Request, res: Response) => {
    res.status(200).json({
      success: true,
      data: req.user,
    });
  });

  // On sign-out, also expire legacy (non-__Secure-) cookies and clear user cache
  router.post('/sign-out', (req: Request, res: Response, next: NextFunction) => {
    const isProd = env.NODE_ENV === 'production';
    const cookieOpts = {
      path: '/',
      httpOnly: true,
      secure: isProd,
      sameSite: (isProd ? 'none' : 'lax') as 'none' | 'lax',
    };
    res.clearCookie('better-auth.session_token', cookieOpts);
    res.clearCookie('better-auth.session_data', cookieOpts);
    res.clearCookie('__Secure-better-auth.session_token', cookieOpts);
    res.clearCookie('__Secure-better-auth.session_data', cookieOpts);
    invalidateAuthUserCache();
    next();
  });

  // Delegate all BetterAuth routes (/sign-up/email, /sign-in/email, /sign-out, /get-session, /token, /jwks, /callback/google)
  router.all('/*splat', (req: Request, res: Response, next: NextFunction) => {
    const auth = getAuth();
    const handler = toNodeHandler(auth);
    return handler(req, res).catch(next);
  });

  return router;
}
