import { NextFunction, Request, Response } from 'express';
import { fromNodeHeaders } from 'better-auth/node';
import { importJWK, jwtVerify, type JWK } from 'jose';
import mongoose from 'mongoose';
import { getMongoDb } from '../config/db.js';
import { env } from '../config/env.js';
import { getAuth } from '../modules/auth/auth.js';
import { IUser, UserModel, UserRole } from '../modules/users/user.model.js';
import { AppError } from '../utils/appError.js';

declare global {
  namespace Express {
    interface Request {
      user?: IUser;
    }
  }
}

async function verifyBetterAuthJwt(token: string): Promise<string | null> {
  try {
    const db = getMongoDb();
    const jwksDocs = await db.collection('jwks').find({}).sort({ createdAt: -1 }).limit(5).toArray();

    for (const doc of jwksDocs) {
      if (!doc.publicKey) continue;
      try {
        const publicJwk = (
          typeof doc.publicKey === 'string' ? JSON.parse(doc.publicKey) : doc.publicKey
        ) as JWK;
        const key = await importJWK(publicJwk, publicJwk.alg || 'EdDSA');
        const { payload } = await jwtVerify(token, key, {
          issuer: env.BETTER_AUTH_URL,
          audience: env.CLIENT_URL,
        });
        const userId = (payload.sub || payload.id) as string | undefined;
        if (userId) return userId;
      } catch {
        // Try next key in rotation
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveAuthenticatedUser(req: Request): Promise<IUser | null> {
  let userId: string | null = null;

  // 1. Prefer BetterAuth JWT passed via Authorization: Bearer <jwt>
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token && token.split('.').length === 3) {
      userId = await verifyBetterAuthJwt(token);
    }
  }

  // 2. Fallback to BetterAuth session (cookie or bearer session token)
  if (!userId) {
    try {
      const auth = getAuth();
      const session = await auth.api.getSession({
        headers: fromNodeHeaders(req.headers),
      });
      if (session?.user?.id) {
        userId = session.user.id;
      }
    } catch {
      // Invalid or absent session
    }
  }

  if (!userId) return null;

  const query = mongoose.Types.ObjectId.isValid(userId)
    ? { _id: new mongoose.Types.ObjectId(userId) }
    : { email: userId };

  const user = await UserModel.findOne(query);
  return user;
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    const user = await resolveAuthenticatedUser(req);
    if (!user) {
      return next(new AppError(401, 'Authentication required. Please log in.'));
    }
    if (user.isBanned) {
      return next(
        new AppError(403, 'Your account has been suspended. Please contact Bechedaw support.'),
      );
    }
    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
}

export async function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    const user = await resolveAuthenticatedUser(req);
    if (user && !user.isBanned) {
      req.user = user;
    }
    next();
  } catch {
    next();
  }
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) {
      return next(new AppError(401, 'Authentication required.'));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(
        new AppError(403, 'Forbidden: You do not have permission to access this resource.'),
      );
    }
    next();
  };
}

export function requireApprovedSeller(req: Request, _res: Response, next: NextFunction) {
  if (!req.user) {
    return next(new AppError(401, 'Authentication required.'));
  }
  if (req.user.role === 'admin') {
    return next();
  }
  if (req.user.role !== 'seller') {
    return next(new AppError(403, 'Seller account required to perform this action.'));
  }
  if (req.user.sellerStatus !== 'approved') {
    return next(
      new AppError(
        403,
        req.user.sellerStatus === 'rejected'
          ? 'Your seller application was rejected. Please contact support or reapply.'
          : 'Your seller account is pending admin approval. You cannot manage listings yet.',
      ),
    );
  }
  next();
}
