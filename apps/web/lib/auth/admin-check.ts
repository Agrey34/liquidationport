import type { User } from '@supabase/supabase-js';

/**
 * Strictly verifies whether a Supabase Auth user has an administrative role.
 *
 * SECURITY MANDATE:
 * - Only checks trusted server-set `app_metadata.role`.
 * - NEVER inspects client-editable `user_metadata.role`.
 * - Fails closed if user or role is missing, invalid, or unrecognized.
 */
export function isAdminUser(user: User | null | undefined): boolean {
  if (!user) return false;
  const role = user.app_metadata?.role;
  return role === 'admin' || role === 'super_admin';
}
