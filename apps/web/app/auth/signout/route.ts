import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { createBuyerServerClient } from '../../../lib/supabase/server';
import { createAdminServerClient } from '../../../lib/supabase/admin-server';

export async function POST(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const scope = searchParams.get('scope');

    if (scope === 'admin') {
      const adminSupabase = await createAdminServerClient();
      await adminSupabase.auth.signOut();
    } else {
      const buyerSupabase = await createBuyerServerClient();
      await buyerSupabase.auth.signOut();
    }

    revalidatePath('/', 'layout');
  } catch (error: unknown) {
    console.error('[Signout Route] Error signing out on server:', error);
  }

  return NextResponse.json({ success: true });
}

export async function GET(request: Request) {
  const { origin, searchParams } = new URL(request.url);
  const scope = searchParams.get('scope');

  try {
    if (scope === 'admin') {
      const adminSupabase = await createAdminServerClient();
      await adminSupabase.auth.signOut();
      revalidatePath('/', 'layout');
      return NextResponse.redirect(`${origin}/admin-login`, { status: 303 });
    } else {
      const buyerSupabase = await createBuyerServerClient();
      await buyerSupabase.auth.signOut();
      revalidatePath('/', 'layout');
      return NextResponse.redirect(`${origin}/`, { status: 303 });
    }
  } catch (error: unknown) {
    console.error('[Signout Route] Error signing out on server:', error);
    return NextResponse.redirect(`${origin}/`, { status: 303 });
  }
}
