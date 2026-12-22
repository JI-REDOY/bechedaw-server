import 'dotenv/config';

const stripTrailingSlash = (url: string): string => url.replace(/\/+$/, '');

const parseOrigins = (...rawValues: Array<string | undefined>): string[] => {
  const origins = rawValues
    .flatMap((raw) => (raw ? raw.split(',') : []))
    .map((s) => stripTrailingSlash(s.trim()))
    .filter(Boolean);
  return origins.length > 0 ? Array.from(new Set(origins)) : ['http://localhost:3000'];
};

function resolveAuthSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (secret && secret.length >= 32) return secret;
  if ((process.env.NODE_ENV || 'development') === 'production') {
    // Never sign sessions/JWTs with a public fallback secret in production
    throw new Error('BETTER_AUTH_SECRET must be set (min 32 characters) in production.');
  }
  return secret || 'bechedaw-dev-secret-change-in-production-32chars';
}

const primaryClientUrl = parseOrigins(process.env.CLIENT_URL)[0] || 'http://localhost:3000';
const serverUrl = stripTrailingSlash((process.env.SERVER_URL || 'http://localhost:5000').trim());

export const env = {
  NODE_ENV: process.env.NODE_ENV || 'development',
  PORT: Number(process.env.PORT || 5000),
  SERVER_URL: serverUrl,
  CLIENT_URL: primaryClientUrl,
  CLIENT_ORIGINS: parseOrigins(process.env.CLIENT_URL, process.env.CLIENT_ORIGINS),

  MONGODB_URI: process.env.MONGODB_URI || '',
  MONGODB_DB_NAME: process.env.MONGODB_DB_NAME || 'bechedaw',

  BETTER_AUTH_SECRET: resolveAuthSecret(),
  BETTER_AUTH_URL: stripTrailingSlash((process.env.BETTER_AUTH_URL || serverUrl).trim()),
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || '',
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET || '',

  STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY || '',
  STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET || '',

  SSLCZ_STORE_ID: process.env.SSLCZ_STORE_ID || '',
  SSLCZ_STORE_PASSWD: process.env.SSLCZ_STORE_PASSWD || '',
  SSLCZ_IS_LIVE: process.env.SSLCZ_IS_LIVE === 'true',
  // In-app SSLCommerz sandbox demo checkout (assignment demo) — ON by default; set SSLCZ_DEMO_MODE=false to disable.
  SSLCZ_DEMO_MODE: process.env.SSLCZ_DEMO_MODE !== 'false',

  GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
  GEMINI_MODEL: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',

  CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME || '',
  CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY || '',
  CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET || '',

  SMTP_HOST: process.env.SMTP_HOST || '',
  SMTP_PORT: Number(process.env.SMTP_PORT || 587),
  SMTP_USER: process.env.SMTP_USER || '',
  SMTP_PASS: process.env.SMTP_PASS || '',
  EMAIL_FROM: process.env.EMAIL_FROM || 'Bechedaw.com <noreply@bechedaw.com>',

  // Optional Telegram visitor alerts (set both on Render/local .env to enable)
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN || '',
  TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID || '',
};
