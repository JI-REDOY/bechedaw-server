import { betterAuth } from 'better-auth';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { jwt, bearer } from 'better-auth/plugins';
import { createAuthMiddleware, APIError } from 'better-auth/api';
import type { Db, MongoClient } from 'mongodb';
import { env } from '../../config/env.js';

const PASSWORD_COMPLEXITY_REGEX = /^(?=.*[a-z])(?=.*[A-Z]).{6,}$/;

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
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === '/sign-up/email') {
          const password = (ctx.body as Record<string, unknown> | undefined)?.password;
          if (typeof password !== 'string' || !PASSWORD_COMPLEXITY_REGEX.test(password)) {
            throw new APIError('BAD_REQUEST', {
              message:
                'Password must be at least 6 characters and contain at least one uppercase and one lowercase letter.',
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
