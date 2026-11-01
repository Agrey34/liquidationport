import { createBrowserClient } from '@supabase/ssr';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ADMIN_AUTH_COOKIE } from './constants';

let adminClient: SupabaseClient | undefined;

/**
 * Returns an isolated browser-side Supabase client dedicated to the administrator session.
 * Uses `ADMIN_AUTH_COOKIE` as the cookie/storage namespace, ensuring admin credentials,
 * JWT tokens, and refresh tokens never collide with or overwrite the buyer session.
 */
export function createAdminClient(): SupabaseClient {
  if (typeof window === 'undefined') {
    return createBrowserClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        cookieOptions: {
          name: ADMIN_AUTH_COOKIE,
        },
      }
    );
  }

  if (!adminClient) {
    adminClient = createBrowserClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        cookieOptions: {
          name: ADMIN_AUTH_COOKIE,
        },
      }
    );
  }

  return adminClient;
}
