/**
 * Supabase Auth Cookie & Storage Namespaces
 *
 * To completely prevent administrator and buyer authentication sessions from
 * colliding or unintentionally overwriting each other, we explicitly namespace
 * their storage and cookie keys.
 */

export const ADMIN_AUTH_COOKIE = 'sb-admin-auth-token';
export const BUYER_AUTH_COOKIE = 'sb-buyer-auth-token';
