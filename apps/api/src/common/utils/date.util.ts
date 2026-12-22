/**
 * Centralized Date & Timestamp Serialization Utility.
 *
 * Rules:
 * 1. All database timestamps represent UTC instants.
 * 2. All API responses must serialize timestamps as ISO 8601 UTC strings (e.g. 2026-11-05T22:16:00.000Z).
 * 3. Never call toLocaleString() or toLocaleDateString() on the backend server, as that binds
 *    the output to the host server's local timezone.
 */

/**
 * Serializes a Date, timestamp string, or epoch number to an ISO 8601 UTC string.
 * Returns null if the input is null, undefined, or invalid.
 */
export function toIsoUtcString(dateInput?: Date | string | number | null): string | null {
  if (!dateInput) return null;
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (isNaN(date.getTime())) return null;
  return date.toISOString();
}

/**
 * Returns the current instant as an ISO 8601 UTC string.
 */
export function nowIsoUtc(): string {
  return new Date().toISOString();
}

