import { createBuyerClient } from './supabase/client';
import { createAdminClient } from './supabase/admin-client';
import { getCleanErrorMessage } from './error-utils';

/**
 * Interface for API response data following the NestJS TransformInterceptor format.
 */
export interface ApiResponse<T> {
  data: T;
  meta?: Record<string, unknown>;
}

export class ApiError extends Error {
  status: number;
  data?: unknown;
  field?: string;

  constructor(message: string, status: number, data?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
    if (typeof data === 'object' && data !== null && 'field' in data) {
      const maybeField = (data as { field?: unknown }).field;
      if (typeof maybeField === 'string') {
        this.field = maybeField;
      }
    }
  }
}

interface ExtendedRequestInit extends RequestInit {
  _isRetry?: boolean;
  authScope?: 'admin' | 'buyer';
  silent?: boolean;
}

export function sanitizeClientErrorMessage(msg: unknown, fallback?: string): string {
  return getCleanErrorMessage(msg, fallback);
}

/**
 * A centralized fetch wrapper for making calls to the NestJS Backend.
 * It automatically grabs and refreshes the Supabase JWT token from the correct
 * isolated session (admin vs. buyer) before sending, and automatically retries
 * requests on 401 Unauthorized using a fresh token.
 */
export async function apiFetch<T>(
  endpoint: string,
  options: ExtendedRequestInit = {}
): Promise<ApiResponse<T>> {
  const envUrl = process.env.NEXT_PUBLIC_API_URL;
  const baseUrl = envUrl && envUrl.trim() !== '' ? envUrl.trim() : 'http://localhost:4000/api/v1';
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  let url = baseUrl.endsWith('/api/v1') ? `${baseUrl}${cleanEndpoint}` : `${baseUrl}/api/v1${cleanEndpoint}`;

  if (url.endsWith('?')) {
    url = url.slice(0, -1);
  }

  const headers = new Headers(options.headers);

  // Default content type to JSON if not explicitly passed
  if (!headers.has('Content-Type') && options.body && typeof options.body === 'string') {
    headers.set('Content-Type', 'application/json');
  }

  // Determine whether this request operates in the Administrator or Buyer scope
  const isAdminContext =
    options.authScope === 'admin' ||
    (options.authScope !== 'buyer' &&
      (cleanEndpoint.startsWith('/admins') ||
        cleanEndpoint.includes('/admin') ||
        (typeof window !== 'undefined' && window.location.pathname.startsWith('/admin'))));

  const getTargetSupabaseClient = () => (isAdminContext ? createAdminClient() : createBuyerClient());

  // Extract Auth Token from the active Supabase session (client-side only)
  let token: string | null = null;

  if (typeof window !== 'undefined') {
    const supabase = getTargetSupabaseClient();
    try {
      let {
        data: { session },
      } = await supabase.auth.getSession();

      // Proactively refresh if token has expired or is expiring within the next 60 seconds
      const isExpiredOrExpiringSoon = session?.expires_at
        ? session.expires_at * 1000 < Date.now() + 60000
        : false;

      if (session && isExpiredOrExpiringSoon) {
        const refreshResult = await supabase.auth.refreshSession();
        if (refreshResult.data.session) {
          session = refreshResult.data.session;
        }
      }

      token = session?.access_token ?? null;
    } catch (sessionErr) {
      console.warn('[apiFetch] Error getting/refreshing Supabase session:', sessionErr);
    }
  }

  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      credentials: options.credentials ?? 'include',
      cache: options.cache ?? 'no-store',
      ...options,
      headers,
    });
  } catch (err: unknown) {
    if (
      options.signal?.aborted ||
      (err instanceof Error && (err.name === 'AbortError' || err.message.toLowerCase().includes('abort')))
    ) {
      throw err;
    }
    if (!options.silent) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[apiFetch] Network connection failure to ${url}: ${reason}`);
    }
    throw new Error('Unable to connect to the server. Please check your internet connection or try again shortly.');
  }

  // Handle 401 Unauthorized by attempting a token refresh on the relevant client and a single retry
  if (response.status === 401 && typeof window !== 'undefined' && !options._isRetry) {
    console.warn('[apiFetch] Received 401 Unauthorized. Attempting to refresh Supabase session and retry...');
    try {
      const supabase = getTargetSupabaseClient();
      const refreshResult = await supabase.auth.refreshSession();
      const freshToken = refreshResult.data.session?.access_token;

      if (freshToken) {
        const retryHeaders = new Headers(options.headers);
        retryHeaders.set('Authorization', `Bearer ${freshToken}`);
        if (!retryHeaders.has('Content-Type') && options.body && typeof options.body === 'string') {
          retryHeaders.set('Content-Type', 'application/json');
        }

        return apiFetch<T>(endpoint, {
          ...options,
          headers: retryHeaders,
          _isRetry: true,
        });
      }
    } catch (refreshErr) {
      console.error('[apiFetch] Token refresh retry failed:', refreshErr);
    }
  }

  if (!response.ok) {
    let errorData: { message?: string | string[] } | null = null;
    try {
      errorData = await response.json();
    } catch {
      errorData = { message: response.statusText };
    }

    const rawMessage = Array.isArray(errorData?.message)
      ? errorData.message.join(', ')
      : errorData?.message || `Request failed (${response.status})`;

    // Log internally to console for developer debugging
    const sanitized = sanitizeClientErrorMessage(rawMessage);
    throw new ApiError(sanitized, response.status, errorData);
  }

  // All success responses from NestJS are wrapped in { data: T }
  return response.json();
}

const api = {
  get: async <T>(url: string, options?: RequestInit): Promise<T> => {
    const res = await apiFetch<T>(url, { ...options, method: 'GET' });
    return res.data;
  },
  post: async <T>(url: string, body?: unknown, options?: RequestInit): Promise<T> => {
    const res = await apiFetch<T>(url, {
      ...options,
      method: 'POST',
      body: body ? JSON.stringify(body) : undefined,
    });
    return res.data;
  },
  put: async <T>(url: string, body?: unknown, options?: RequestInit): Promise<T> => {
    const res = await apiFetch<T>(url, {
      ...options,
      method: 'PUT',
      body: body ? JSON.stringify(body) : undefined,
    });
    return res.data;
  },
  patch: async <T>(url: string, body?: unknown, options?: RequestInit): Promise<T> => {
    const res = await apiFetch<T>(url, {
      ...options,
      method: 'PATCH',
      body: body ? JSON.stringify(body) : undefined,
    });
    return res.data;
  },
  delete: async <T>(url: string, options?: RequestInit): Promise<T> => {
    const res = await apiFetch<T>(url, { ...options, method: 'DELETE' });
    return res.data;
  },
};

export default api;
