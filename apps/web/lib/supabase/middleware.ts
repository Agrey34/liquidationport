import { createServerClient } from '@supabase/ssr';
import type { User } from '@supabase/supabase-js';
import { NextResponse, type NextRequest } from 'next/server';
import { isAdminUser } from '../auth/admin-check';
import { ADMIN_AUTH_COOKIE, BUYER_AUTH_COOKIE } from './constants';

export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({
    request,
  });

  const pathname = request.nextUrl.pathname;
  const isAdminRoute =
    pathname.startsWith('/admin') &&
    !pathname.startsWith('/admin-login') &&
    !pathname.startsWith('/admin-signup');
  const isAuthRoute = pathname === '/admin-login' || pathname === '/admin-signup';
  const isCustomerAccountRoute = pathname.startsWith('/account');

  // ============================================================================
  // 1. ADMIN DASHBOARD & ADMIN AUTH ROUTES
  // Operates strictly on `ADMIN_AUTH_COOKIE` ('sb-admin-auth-token')
  // ============================================================================
  if (isAdminRoute || isAuthRoute) {
    const allCookies = request.cookies.getAll();
    const hasAdminCookie = allCookies.some((c) => c.name.startsWith(ADMIN_AUTH_COOKIE));

    // Fast-path: visiting /admin-login or /admin-signup without admin cookies renders immediately
    if (isAuthRoute && !hasAdminCookie) {
      return supabaseResponse;
    }

    const adminSupabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        cookieOptions: {
          name: ADMIN_AUTH_COOKIE,
        },
        cookies: {
          getAll() {
            return request.cookies.getAll();
          },
          setAll(cookiesToSet) {
            cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
            supabaseResponse = NextResponse.next({
              request,
            });
            cookiesToSet.forEach(({ name, value, options }) =>
              supabaseResponse.cookies.set(name, value, options)
            );
          },
        },
      }
    );

    let adminUser: User | null = null;
    if (hasAdminCookie) {
      try {
        const userPromise = adminSupabase.auth.getUser();
        const timeoutPromise = new Promise<{ data: { user: null } }>((resolve) =>
          setTimeout(() => resolve({ data: { user: null } }), 3000)
        );
        const { data } = await Promise.race([userPromise, timeoutPromise]);
        adminUser = data?.user ?? null;
      } catch {
        adminUser = null;
      }
    }

    // Protect all /admin routes
    if (isAdminRoute) {
      if (!adminUser) {
        const url = request.nextUrl.clone();
        url.pathname = '/admin-login';
        return NextResponse.redirect(url);
      }

      if (!isAdminUser(adminUser)) {
        // SECURITY: Non-admin account attempting access to /admin
        const url = request.nextUrl.clone();
        url.pathname = '/';
        url.search = '?error=unauthorized_admin_access';
        return NextResponse.redirect(url);
      }
    }

    // Prevent authenticated admins from viewing the login page
    if (isAuthRoute && adminUser && isAdminUser(adminUser)) {
      const rawCookie = request.cookies.get('admin_last_tab')?.value;
      let target = '/admin';
      if (rawCookie) {
        const decoded = decodeURIComponent(rawCookie);
        if (
          decoded.startsWith('/admin') &&
          !decoded.startsWith('/admin-login') &&
          !decoded.startsWith('/admin-signup')
        ) {
          target = decoded;
        }
      }
      const url = request.nextUrl.clone();
      url.pathname = target.split('?')[0];
      const search = target.split('?')[1];
      url.search = search ? `?${search}` : '';
      return NextResponse.redirect(url);
    }

    return supabaseResponse;
  }

  // ============================================================================
  // 2. STOREFRONT & BUYER ROUTES
  // Operates strictly on `BUYER_AUTH_COOKIE` ('sb-buyer-auth-token')
  // ============================================================================
  const allCookies = request.cookies.getAll();
  const hasBuyerCookie = allCookies.some((c) => c.name.startsWith(BUYER_AUTH_COOKIE));

  // Fast-path: public storefront routes with no buyer auth cookies don't make network calls
  if (!isCustomerAccountRoute && !hasBuyerCookie) {
    return supabaseResponse;
  }

  const buyerSupabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookieOptions: {
        name: BUYER_AUTH_COOKIE,
      },
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          supabaseResponse = NextResponse.next({
            request,
          });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          );
        },
      },
    }
  );

  let buyerUser: User | null = null;
  if (hasBuyerCookie) {
    try {
      const userPromise = buyerSupabase.auth.getUser();
      const timeoutPromise = new Promise<{ data: { user: null } }>((resolve) =>
        setTimeout(() => resolve({ data: { user: null } }), 3000)
      );
      const { data } = await Promise.race([userPromise, timeoutPromise]);
      buyerUser = data?.user ?? null;
    } catch {
      buyerUser = null;
    }
  }

  // Protect customer account routes (/account, /account/orders, /account/settings, etc.)
  if (isCustomerAccountRoute) {
    if (!buyerUser) {
      const url = request.nextUrl.clone();
      url.pathname = '/login';
      url.search = `?next=${encodeURIComponent(pathname)}`;
      return NextResponse.redirect(url);
    }

    if (isAdminUser(buyerUser)) {
      // If an administrator account is somehow in the buyer session, redirect to admin
      const url = request.nextUrl.clone();
      url.pathname = '/admin';
      return NextResponse.redirect(url);
    }
  }

  return supabaseResponse;
}
