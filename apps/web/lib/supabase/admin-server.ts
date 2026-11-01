import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { ADMIN_AUTH_COOKIE } from './constants';

/**
 * Returns a server-side Supabase client dedicated to the administrator session.
 * Uses `ADMIN_AUTH_COOKIE` as the cookie namespace, completely separating admin
 * cookies from buyer cookies in Server Components, Server Actions, and Route Handlers.
 */
export async function createAdminServerClient() {
  const cookieStore = await cookies();

  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookieOptions: {
        name: ADMIN_AUTH_COOKIE,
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
