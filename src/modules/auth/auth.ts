import { betterAuth } from 'better-auth';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { jwt, bearer } from 'better-auth/plugins';
import { createAuthMiddleware, APIError } from 'better-auth/api';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import { env } from '../../config/env.js';

const PASSWORD_COMPLEXITY_REGEX = /^(?=.*[a-z])(?=.*[A-Z]).{6,}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Fields that only the server/admin may change — never accepted from the client via BetterAuth endpoints
const PROTECTED_USER_FIELDS = [
  'role',
  'sellerStatus',
  'isBanned',
  'wishlist',
  'isIdentityVerified',
  'verificationStatus',
  'verificationRejectionReason',
  'identityVerifiedAt',
  'nidNumber',
  'nidDocumentUrl',
] as const;

function stripProtectedFields<T extends Record<string, unknown>>(data: T): T {
  const copy = { ...data };
  for (const field of PROTECTED_USER_FIELDS) {
    delete (copy as Record<string, unknown>)[field];
  }
  return copy;
}

export type AuthInstance = ReturnType<typeof createAuthInstance>;

let authInstance: AuthInstance | null = null;

function createAuthInstance(db: Db, client: MongoClient) {
  const isProd = env.NODE_ENV === 'production';

  return betterAuth({
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    basePath: '/api/auth',
    trustedOrigins: env.CLIENT_ORIGINS,
    database: mongodbAdapter(db, { client }),
    user: {
      modelName: 'users',
      fields: {
        image: 'profileImage',
      },
      additionalFields: {
        role: {
          type: 'string',
          required: false,
          defaultValue: 'user',
          input: true,
        },
        sellerStatus: {
          type: 'string',
          required: false,
          defaultValue: null,
          input: false,
        },
        phone: {
          type: 'string',
          required: false,
          defaultValue: '',
          input: true,
        },
        address: {
          type: 'string',
          required: false,
          defaultValue: '',
          input: true,
        },
        businessName: {
          type: 'string',
          required: false,
          defaultValue: '',
          input: true,
        },
        businessDescription: {
          type: 'string',
          required: false,
          defaultValue: '',
          input: true,
        },
        isBanned: {
          type: 'boolean',
          required: false,
          defaultValue: false,
          input: false,
        },
      },
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 6,
      autoSignIn: true,
    },
    ...(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
      ? {
          socialProviders: {
            google: {
              clientId: env.GOOGLE_CLIENT_ID,
              clientSecret: env.GOOGLE_CLIENT_SECRET,
            },
          },
        }
      : {}),
    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24, // refresh daily
    },
    account: {
      storeStateStrategy: 'database',
      skipStateCookieCheck: isProd,
    },
    onAPIError: {
      errorURL: `${env.CLIENT_URL}/login`,
    },
    advanced: {
      useSecureCookies: isProd,
      defaultCookieAttributes: {
        sameSite: isProd ? 'none' : 'lax',
        secure: isProd,
        httpOnly: true,
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            const requestedRole = (user as Record<string, unknown>).role;
            const isSellerSignup = requestedRole === 'seller';

            return {
              data: {
                ...user,
                role: isSellerSignup ? 'seller' : 'user',
                sellerStatus: isSellerSignup ? 'pending' : null,
                isBanned: false,
                wishlist: [],
              },
            };
          },
          after: async (user) => {
            // "I want to Sell" sign-ups get a pending sellerApplications record for admin review
            const u = user as Record<string, unknown>;
            if (u.role !== 'seller') return;
            try {
              const userObjectId = ObjectId.isValid(String(user.id)) ? new ObjectId(String(user.id)) : null;
              if (!userObjectId) return;
              const applications = db.collection('sellerApplications');
              const existing = await applications.findOne({ userId: userObjectId, status: 'pending' });
              if (existing) return;
              const now = new Date();
              const businessName = String(u.businessName || '').trim() || String(user.name || 'New Seller');
              const businessDescription =
                String(u.businessDescription || '').trim() ||
                'Registered as a seller during sign-up. Awaiting admin verification.';
              await applications.insertOne({
                userId: userObjectId,
                businessName,
                businessDescription,
                nidOrDocument: '',
                status: 'pending',
                rejectionReason: '',
                createdAt: now,
                updatedAt: now,
                __v: 0,
              });
            } catch (err) {
              console.error('[Seller Application] Failed to create sign-up application:', err);
            }
          },
        },
        update: {
          before: async (data) => {
            // Defense in depth: privileged fields can never be changed through BetterAuth's update-user
            return { data: stripProtectedFields(data as Record<string, unknown>) };
          },
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const body = (ctx.body as Record<string, unknown> | undefined) || {};
        if (ctx.path === '/sign-up/email') {
          const name = typeof body.name === 'string' ? body.name.trim() : '';
          const email = typeof body.email === 'string' ? body.email.trim() : '';
          if (name.length < 2 || name.length > 80) {
            throw new APIError('BAD_REQUEST', { message: 'Name must be between 2 and 80 characters.' });
          }
          if (!EMAIL_REGEX.test(email)) {
            throw new APIError('BAD_REQUEST', { message: 'Please enter a valid email address.' });
          }
          const password = body.password;
          if (typeof password !== 'string' || !PASSWORD_COMPLEXITY_REGEX.test(password)) {
            throw new APIError('BAD_REQUEST', {
              message:
                'Password must be at least 6 characters and contain at least one uppercase and one lowercase letter.',
            });
          }
          if (body.role !== undefined && body.role !== 'user' && body.role !== 'seller') {
            throw new APIError('BAD_REQUEST', { message: 'Invalid account type selected.' });
          }
        }
        if (ctx.path === '/update-user') {
          const attempted = [...PROTECTED_USER_FIELDS, 'emailVerified'].filter((f) => f in body);
          if (attempted.length > 0) {
            throw new APIError('FORBIDDEN', {
              message: `You are not allowed to modify: ${attempted.join(', ')}.`,
            });
          }
        }
      }),
    },
    plugins: [
      bearer(),
      jwt({
        jwt: {
          issuer: env.BETTER_AUTH_URL,
          audience: env.CLIENT_URL,
          expirationTime: '7d',
          definePayload: ({ user }) => {
            const u = user as Record<string, unknown>;
            return {
              sub: user.id,
              id: user.id,
              email: user.email,
              name: user.name,
              role: (u.role as string) || 'user',
              sellerStatus: (u.sellerStatus as string | null) ?? null,
            };
          },
        },
      }),
    ],
  });
}

export function initAuth(db: Db, client: MongoClient): AuthInstance {
  if (!authInstance) {
    authInstance = createAuthInstance(db, client);
  }
  return authInstance;
}

export function getAuth(): AuthInstance {
  if (!authInstance) {
    throw new Error('BetterAuth has not been initialized. Call initAuth(db, client) first.');
  }
  return authInstance;
}
