import { NextResponse } from 'next/server';
import { createBuyerServerClient } from '../../../lib/supabase/server';
import { createAdminServerClient } from '../../../lib/supabase/admin-server';
import { isAdminUser } from '../../../lib/auth/admin-check';

export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get('code');
  const next = searchParams.get('next');

  if (code) {
    const isAdminFlow = Boolean(next && next.startsWith('/admin'));
    const supabase = isAdminFlow
      ? await createAdminServerClient()
      : await createBuyerServerClient();

    const { data, error } = await supabase.auth.exchangeCodeForSession(code);

    if (!error && data?.user) {
      const user = data.user;
      const isAdmin = isAdminUser(user);

      let redirectPath = '/';
      if (next && next.startsWith('/') && !next.startsWith('//')) {
        if (next.startsWith('/admin')) {
          redirectPath = isAdmin ? next : '/';
        } else {
          redirectPath = next;
        }
      } else if (isAdmin) {
        redirectPath = '/admin';
      }

      const forwardedHost = request.headers.get('x-forwarded-host');
      const isLocalEnv = process.env.NODE_ENV === 'development';

      if (isLocalEnv) {
        return NextResponse.redirect(`${origin}${redirectPath}`);
      } else if (forwardedHost) {
        return NextResponse.redirect(`https://${forwardedHost}${redirectPath}`);
      } else {
        return NextResponse.redirect(`${origin}${redirectPath}`);
      }
    }
  }

  const fallback = next?.startsWith('/admin')
    ? '/admin-login/verify?message=Authentication failed. Please try again.'
    : '/login?message=Authentication failed. Please try again.';
  return NextResponse.redirect(`${origin}${fallback}`);
}
