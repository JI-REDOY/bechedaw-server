/** Escape user input before using it inside a RegExp (prevents ReDoS / invalid-pattern 500s). */
export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Case-insensitive "contains" RegExp built safely from untrusted input. */
export function safeContainsRegex(value: string, maxLength = 100): RegExp {
  return new RegExp(escapeRegex(value.trim().slice(0, maxLength)), 'i');
}

/** Escape text before interpolating it into HTML (emails, receipts). */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Coerce an optional free-text body field into a bounded plain string. */
export function optionalText(value: unknown, maxLength = 300): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

/** Parse a query-string date; returns null when absent or invalid. */
export function parseDateParam(value: unknown): Date | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Simple fixed-window in-memory rate limiter (per key). */
export function createRateLimiter(options: { windowMs: number; max: number }) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return function isLimited(key: string): boolean {
    const now = Date.now();
    if (hits.size > 5000) {
      for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    }
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + options.windowMs });
      return false;
    }
    entry.count += 1;
    return entry.count > options.max;
  };
}
