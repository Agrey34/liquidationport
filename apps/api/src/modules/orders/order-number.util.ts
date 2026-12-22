import { randomBytes } from 'crypto';

/**
 * Customer-facing order number utilities.
 *
 * Format: `LP-XXXXXXXX` (e.g. `LP-7K4M9Q2D`).
 *
 * The UUID `orders.id` remains the internal primary key used for every
 * relation and internal API route. `orders.order_number` is a separate,
 * immutable, UNIQUE reference intended for customers and administrators.
 *
 * The alphabet excludes visually ambiguous characters (0/O, 1/I/L) so the
 * reference can be read aloud or typed without confusion. 31 symbols over
 * 8 positions yields ~8.5e11 combinations.
 *
 * NOTE: The same alphabet/format is used by the SQL backfill in
 * `prisma/migrations/20261101120000_add_order_number/migration.sql`.
 * Keep both in sync if the format ever changes.
 */
export const ORDER_NUMBER_PREFIX = 'LP-';
export const ORDER_NUMBER_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const ORDER_NUMBER_RANDOM_LENGTH = 8;
export const ORDER_NUMBER_PATTERN = /^LP-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/;

/** Largest multiple of the alphabet size that fits in a byte; used for rejection sampling. */
const UNBIASED_BYTE_LIMIT =
  256 - (256 % ORDER_NUMBER_ALPHABET.length);

/**
 * Generates a cryptographically secure order number candidate.
 * Uses rejection sampling over `crypto.randomBytes` to avoid modulo bias.
 */
export function generateOrderNumber(
  randomSource: (size: number) => Buffer = randomBytes,
): string {
  let result = '';
  while (result.length < ORDER_NUMBER_RANDOM_LENGTH) {
    const bytes = randomSource(ORDER_NUMBER_RANDOM_LENGTH * 2);
    for (const byte of bytes) {
      if (byte >= UNBIASED_BYTE_LIMIT) continue;
      result += ORDER_NUMBER_ALPHABET[byte % ORDER_NUMBER_ALPHABET.length];
      if (result.length === ORDER_NUMBER_RANDOM_LENGTH) break;
    }
  }
  return `${ORDER_NUMBER_PREFIX}${result}`;
}

/** Returns true when the value is a well-formed `LP-XXXXXXXX` order number. */
export function isValidOrderNumber(value: string): boolean {
  return ORDER_NUMBER_PATTERN.test(value);
}

/**
 * Normalizes user-entered search text into a canonical order number when possible.
 * Accepts `lp-7k4m9q2d`, `LP-7K4M9Q2D`, `#LP-7K4M9Q2D` or bare `7K4M9Q2D`.
 * Returns `null` when the input cannot be an order number.
 */
export function normalizeOrderNumberQuery(raw: string): string | null {
  const cleaned = raw.trim().replace(/^#/, '').toUpperCase();
  const candidate = cleaned.startsWith(ORDER_NUMBER_PREFIX)
    ? cleaned
    : `${ORDER_NUMBER_PREFIX}${cleaned}`;
  return isValidOrderNumber(candidate) ? candidate : null;
}

/** True when an unknown error is a Prisma unique-constraint violation on `order_number`. */
export function isOrderNumberConflictError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (code !== 'P2002') return false;
  const meta = 'meta' in error ? (error as { meta?: unknown }).meta : undefined;
  if (typeof meta !== 'object' || meta === null || !('target' in meta)) {
    return false;
  }
  const target = (meta as { target?: unknown }).target;
  if (Array.isArray(target)) {
    return target.some(
      (t) => t === 'order_number' || t === 'orderNumber',
    );
  }
  return typeof target === 'string' && target.includes('order_number');
}

/**
 * Generates an order number that does not yet exist according to `exists`.
 * Throws after `maxAttempts` consecutive collisions (practically unreachable).
 */
export async function generateUniqueOrderNumber(
  exists: (candidate: string) => Promise<boolean>,
  maxAttempts = 10,
  generator: () => string = generateOrderNumber,
): Promise<string> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const candidate = generator();
    if (!(await exists(candidate))) {
      return candidate;
    }
  }
  throw new Error(
    `Unable to generate a unique order number after ${maxAttempts} attempts`,
  );
}

