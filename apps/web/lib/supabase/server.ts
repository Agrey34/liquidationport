import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { BUYER_AUTH_COOKIE } from './constants';

/**
 * Returns a server-side Supabase client dedicated to the buyer/customer session.
 * Uses `BUYER_AUTH_COOKIE` as the cookie namespace, ensuring buyer session cookies
 * never touch or overwrite the administrator session cookies.
 */
export async function createBuyerServerClient() {
  const cookieStore = await cookies();

  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookieOptions: {
        name: BUYER_AUTH_COOKIE,
      },
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            );
          } catch {
            // The `setAll` method was called from a Server Component.
            // Ignored if middleware refreshes user sessions.
          }
        },
      },
    }
  );
}

/**
 * Alias for `createBuyerServerClient` to preserve backwards compatibility across storefront server files.
 */
export async function createClient() {
  return createBuyerServerClient();
}
