import { createBrowserClient } from '@supabase/ssr';
import type { SupabaseClient } from '@supabase/supabase-js';
import { BUYER_AUTH_COOKIE } from './constants';

let buyerClient: SupabaseClient | undefined;

/**
 * Returns an isolated browser-side Supabase client dedicated to the buyer/customer session.
 * Uses `BUYER_AUTH_COOKIE` as the storage namespace, ensuring buyer session tokens never
 * collide with or overwrite the administrator session.
 */
export function createBuyerClient(): SupabaseClient {
  if (typeof window === 'undefined') {
    return createBrowserClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        cookieOptions: {
          name: BUYER_AUTH_COOKIE,
        },
      }
    );
  }

  if (!buyerClient) {
    buyerClient = createBrowserClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        cookieOptions: {
          name: BUYER_AUTH_COOKIE,
        },
      }
    );
  }

  return buyerClient;
}

/**
 * Alias for `createBuyerClient` to preserve backwards compatibility across storefront components.
 */
export function createClient(): SupabaseClient {
  return createBuyerClient();
}
