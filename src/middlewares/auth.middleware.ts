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

const JWKS_TTL_MS = 5 * 60 * 1000;
const USER_CACHE_TTL_MS = 8 * 1000;

let cachedJwkKeys: { keys: Awaited<ReturnType<typeof importJWK>>[]; expiresAt: number } = {
  keys: [],
  expiresAt: 0,
};

const userCache = new Map<string, { user: IUser; expiresAt: number }>();

export function invalidateAuthUserCache(userId?: string) {
  if (!userId) {
    userCache.clear();
    return;
  }
  userCache.delete(userId.toString());
}

async function getJwkKeys(forceRefresh = false) {
  if (!forceRefresh && cachedJwkKeys.keys.length > 0 && cachedJwkKeys.expiresAt > Date.now()) {
    return cachedJwkKeys.keys;
  }
  const db = getMongoDb();
  const jwksDocs = await db.collection('jwks').find({}).sort({ createdAt: -1 }).limit(5).toArray();
  const imported: Awaited<ReturnType<typeof importJWK>>[] = [];
  for (const doc of jwksDocs) {
    if (!doc.publicKey) continue;
    try {
      const publicJwk = (
        typeof doc.publicKey === 'string' ? JSON.parse(doc.publicKey) : doc.publicKey
      ) as JWK;
      imported.push(await importJWK(publicJwk, publicJwk.alg || 'EdDSA'));
    } catch {
      // Skip malformed key
    }
  }
  cachedJwkKeys = { keys: imported, expiresAt: Date.now() + JWKS_TTL_MS };
  return imported;
}

async function verifyBetterAuthJwt(token: string): Promise<string | null> {
  try {
    const tryKeys = async (keys: Awaited<ReturnType<typeof importJWK>>[]) => {
      for (const key of keys) {
        try {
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
    };

    const cachedResult = await tryKeys(await getJwkKeys(false));
    if (cachedResult) return cachedResult;

    // Key might have rotated — retry once with fresh DB keys
    return await tryKeys(await getJwkKeys(true));
  } catch {
    return null;
  }
}

/**
 * Resolve a user from raw request headers (+ optional explicit JWT, e.g. a Socket.IO handshake token).
 * Order: explicit JWT → Authorization: Bearer <jwt> → BetterAuth session (cookie / bearer session token).
 */
export async function resolveUserFromHeaders(
  headers: Request['headers'],
  explicitToken?: string | null,
): Promise<IUser | null> {
  let userId: string | null = null;

  if (explicitToken && explicitToken.split('.').length === 3) {
    userId = await verifyBetterAuthJwt(explicitToken);
  }

  // 1. Prefer BetterAuth JWT passed via Authorization: Bearer <jwt>
  const authHeader = headers.authorization;
  if (!userId && authHeader && authHeader.startsWith('Bearer ')) {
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
        headers: fromNodeHeaders(headers),
      });
      if (session?.user?.id) {
        userId = session.user.id;
      }
    } catch {
      // Invalid or absent session
    }
  }

  return loadUserById(userId);
}

async function resolveAuthenticatedUser(req: Request): Promise<IUser | null> {
  return resolveUserFromHeaders(req.headers);
}

async function loadUserById(userId: string | null): Promise<IUser | null> {
  if (!userId) return null;

  const cached = userCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  const query = mongoose.Types.ObjectId.isValid(userId)
    ? { _id: new mongoose.Types.ObjectId(userId) }
    : { email: userId };

  const user = await UserModel.findOne(query);
  if (user) {
    userCache.set(userId, { user, expiresAt: Date.now() + USER_CACHE_TTL_MS });
  }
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
