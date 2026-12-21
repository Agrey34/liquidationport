import type { MetadataRoute } from 'next';

/**
 * Fallback production domain used when NEXT_PUBLIC_SITE_URL is not configured.
 * Swap this value or set NEXT_PUBLIC_SITE_URL in your deployment environment.
 */
const FALLBACK_SITE_URL = 'https://liquidationport.com';

function getBaseUrl(): string {
  const raw = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  const base = raw && raw.length > 0 ? raw : FALLBACK_SITE_URL;
  return base.replace(/\/+$/, '');
}

export default function robots(): MetadataRoute.Robots {
  const baseUrl = getBaseUrl();

  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: [
          '/admin',
          '/admin-login',
          '/admin-signup',
          '/account',
          '/checkout',
          '/auth',
          '/login',
          '/register',
          '/forgot-password',
          '/test-api',
          '/api',
        ],
      },
    ],
    sitemap: `${baseUrl}/sitemap.xml`,
  };
}
