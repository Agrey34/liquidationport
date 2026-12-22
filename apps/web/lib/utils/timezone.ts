/**
 * Centralized Timezone & Date Formatting Engine.
 *
 * Architectural Principles:
 * 1. All database timestamps represent UTC instants.
 * 2. Dates are received from the API as ISO 8601 UTC strings.
 * 3. Formatting occurs strictly on the client using the customer's, administrator's,
 *    or organization's configured IANA timezone.
 * 4. Automatic daylight-saving transitions via native Intl.DateTimeFormat.
 * 5. Safe fallbacks for missing or invalid timezones.
 */

export const DEFAULT_ORG_TIMEZONE = 'UTC';

/**
 * Validates whether an IANA timezone identifier is valid and supported by the runtime.
 */
export function isValidTimezone(tz?: string | null): boolean {
  if (!tz || typeof tz !== 'string') return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Detects the client's local IANA timezone using the browser environment.
 */
export function getBrowserTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return isValidTimezone(tz) ? tz : DEFAULT_ORG_TIMEZONE;
  } catch {
    return DEFAULT_ORG_TIMEZONE;
  }
}

/**
 * Retrieves the effective timezone for customer or administrator context.
 * Hierarchy:
 * 1. Explicit user/admin preference from localStorage.
 * 2. Detected browser timezone.
 * 3. Platform default organization timezone (UTC).
 */
export function getEffectiveTimezone(context: 'customer' | 'admin' = 'customer'): string {
  if (typeof window === 'undefined') {
    return DEFAULT_ORG_TIMEZONE;
  }

  try {
    const storageKey = context === 'admin' ? 'lp_admin_timezone' : 'lp_customer_timezone';
    const saved = localStorage.getItem(storageKey);
    if (saved && isValidTimezone(saved)) {
      return saved;
    }

    const browserTz = getBrowserTimezone();
    if (isValidTimezone(browserTz)) {
      return browserTz;
    }
  } catch {
    // Ignore storage access errors in private browsing/sandboxed environments
  }

  return DEFAULT_ORG_TIMEZONE;
}

/**
 * Saves a timezone preference for the customer or administrator.
 */
export function setTimezonePreference(tz: string, context: 'customer' | 'admin' = 'customer'): void {
  if (!isValidTimezone(tz)) return;
  try {
    if (typeof window !== 'undefined') {
      const storageKey = context === 'admin' ? 'lp_admin_timezone' : 'lp_customer_timezone';
      localStorage.setItem(storageKey, tz);
    }
  } catch {
    // Ignore storage access errors
  }
}

export interface FormatDateTimeOptions {
  timeZone?: string;
  context?: 'customer' | 'admin';
  showTimezone?: boolean;
  includeSeconds?: boolean;
}

/**
 * Formats an ISO string, Date, or timestamp into standard date + time in the target timezone.
 * Example output: "Nov 5, 2026, 11:16 PM" or "Nov 5, 2026, 11:16 PM (WAT)"
 */
export function formatDateTime(
  dateInput?: string | Date | number | null,
  options?: FormatDateTimeOptions
): string {
  if (!dateInput) return 'N/A';
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (isNaN(date.getTime())) return String(dateInput);

  const tz =
    options?.timeZone && isValidTimezone(options.timeZone)
      ? options.timeZone
      : getEffectiveTimezone(options?.context || 'customer');

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: options?.includeSeconds ? '2-digit' : undefined,
    hour12: true,
  });

  const formatted = formatter.format(date);

  if (options?.showTimezone) {
    const tzLabel = getTimezoneShortLabel(date, tz);
    return `${formatted} (${tzLabel})`;
  }

  return formatted;
}

/**
 * Formats only the date portion (e.g. "Nov 5, 2026").
 */
export function formatDate(
  dateInput?: string | Date | number | null,
  options?: { timeZone?: string; context?: 'customer' | 'admin' }
): string {
  if (!dateInput) return 'N/A';
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (isNaN(date.getTime())) return String(dateInput);

  const tz =
    options?.timeZone && isValidTimezone(options.timeZone)
      ? options.timeZone
      : getEffectiveTimezone(options?.context || 'customer');

  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(date);
}

/**
 * Formats only the time portion (e.g. "11:16 PM" or "11:16 PM WAT").
 */
export function formatTime(
  dateInput?: string | Date | number | null,
  options?: { timeZone?: string; context?: 'customer' | 'admin'; showTimezone?: boolean }
): string {
  if (!dateInput) return 'N/A';
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (isNaN(date.getTime())) return String(dateInput);

  const tz =
    options?.timeZone && isValidTimezone(options.timeZone)
      ? options.timeZone
      : getEffectiveTimezone(options?.context || 'customer');

  const formatted = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(date);

  if (options?.showTimezone) {
    const tzLabel = getTimezoneShortLabel(date, tz);
    return `${formatted} ${tzLabel}`;
  }

  return formatted;
}

/**
 * Returns the short localized timezone label (e.g. "EST", "WAT", "GMT", "UTC").
 */
export function getTimezoneShortLabel(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'short',
    }).formatToParts(date);
    const tzPart = parts.find((p) => p.type === 'timeZoneName');
    return tzPart ? tzPart.value : timeZone;
  } catch {
    return timeZone;
  }
}

