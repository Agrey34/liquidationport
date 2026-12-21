import type { MetadataRoute } from 'next';


const FALLBACK_SITE_URL = 'https://liquidationport.com';


const FALLBACK_API_URL = 'http://localhost:4000/api/v1';

const REVALIDATE_SECONDS = 3600;
const FETCH_TIMEOUT_MS = 8000;
const PAGE_LIMIT = 100;
const MAX_PRODUCT_PAGES = 20;

export const revalidate = 3600;

interface SitemapProduct {
  slug?: string | null;
  status?: string | null;
  createdAt?: string | Date | null;
  updatedAt?: string | Date | null;
}

interface ProductsListResponse {
  data?: SitemapProduct[];
  total?: number;
  page?: number;
  limit?: number;
  totalPages?: number;
}

function getBaseUrl(): string {
  const raw = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  const base = raw && raw.length > 0 ? raw : FALLBACK_SITE_URL;
  return base.replace(/\/+$/, '');
}

function getApiBaseUrl(): string {
  const raw = process.env.NEXT_PUBLIC_API_URL?.trim();
  const base = (raw && raw.length > 0 ? raw : FALLBACK_API_URL).replace(/\/+$/, '');
  return base.endsWith('/api/v1') ? base : `${base}/api/v1`;
}

function parseLastModified(value: string | Date | null | undefined, fallback: Date): Date {
  if (!value) return fallback;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function buildStaticRoutes(baseUrl: string, lastModified: Date): MetadataRoute.Sitemap {
  return [
    {
      url: `${baseUrl}/`,
      lastModified,
      changeFrequency: 'daily',
      priority: 1.0,
    },
    {
      url: `${baseUrl}/products`,
      lastModified,
      changeFrequency: 'daily',
      priority: 0.9,
    },
    {
      url: `${baseUrl}/how-it-works`,
      lastModified,
      changeFrequency: 'monthly',
      priority: 0.8,
    },
    {
      url: `${baseUrl}/how-it-works/buys-direct-liquidation`,
      lastModified,
      changeFrequency: 'monthly',
      priority: 0.7,
    },
    {
      url: `${baseUrl}/how-it-works/merchandise-conditions-explained`,
      lastModified,
      changeFrequency: 'monthly',
      priority: 0.7,
    },
    {
      url: `${baseUrl}/how-it-works/payment-information`,
      lastModified,
      changeFrequency: 'monthly',
      priority: 0.7,
    },
    {
      url: `${baseUrl}/how-it-works/shipping-information`,
      lastModified,
      changeFrequency: 'monthly',
      priority: 0.7,
    },
    {
      url: `${baseUrl}/how-it-works/truckload-buyers`,
      lastModified,
      changeFrequency: 'monthly',
      priority: 0.7,
    },
    {
      url: `${baseUrl}/about`,
      lastModified,
      changeFrequency: 'monthly',
      priority: 0.6,
    },
    {
      url: `${baseUrl}/privacy-policy`,
      lastModified,
      changeFrequency: 'yearly',
      priority: 0.3,
    },
    {
      url: `${baseUrl}/terms`,
      lastModified,
      changeFrequency: 'yearly',
      priority: 0.3,
    },
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function toSitemapProduct(item: unknown): SitemapProduct | null {
  if (!isRecord(item)) return null;
  return {
    slug: typeof item.slug === 'string' ? item.slug : null,
    status: typeof item.status === 'string' ? item.status : null,
    createdAt:
      typeof item.createdAt === 'string' || item.createdAt instanceof Date
        ? item.createdAt
        : null,
    updatedAt:
      typeof item.updatedAt === 'string' || item.updatedAt instanceof Date
        ? item.updatedAt
        : null,
  };
}

async function fetchProductPage(
  apiBaseUrl: string,
  page: number
): Promise<ProductsListResponse | null> {
  const url = `${apiBaseUrl}/products?page=${page}&limit=${PAGE_LIMIT}`;
  const response = await fetch(url, {
    next: { revalidate: REVALIDATE_SECONDS },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      Accept: 'application/json',
    },
  });

  if (!response.ok) {
    console.warn(`[sitemap] Backend returned ${response.status} for ${url}`);
    return null;
  }

  const payload: unknown = await response.json();
  if (!isRecord(payload)) {
    return null;
  }

  const rawItems = Array.isArray(payload.data) ? payload.data : [];
  const data: SitemapProduct[] = [];
  for (const item of rawItems) {
    const product = toSitemapProduct(item);
    if (product) data.push(product);
  }

  return {
    data,
    total: typeof payload.total === 'number' ? payload.total : undefined,
    page: typeof payload.page === 'number' ? payload.page : undefined,
    limit: typeof payload.limit === 'number' ? payload.limit : undefined,
    totalPages: typeof payload.totalPages === 'number' ? payload.totalPages : undefined,
  };
}

async function fetchActiveProductEntries(
  baseUrl: string,
  fallbackDate: Date
): Promise<MetadataRoute.Sitemap> {
  const apiBaseUrl = getApiBaseUrl();
  const seenSlugs = new Set<string>();
  const entries: MetadataRoute.Sitemap = [];

  try {
    const firstPage = await fetchProductPage(apiBaseUrl, 1);
    if (!firstPage || !Array.isArray(firstPage.data)) {
      return [];
    }

    const totalPagesRaw =
      typeof firstPage.totalPages === 'number' && Number.isFinite(firstPage.totalPages)
        ? Math.floor(firstPage.totalPages)
        : 1;
    const totalPages = Math.min(Math.max(totalPagesRaw, 1), MAX_PRODUCT_PAGES);

    const pages: ProductsListResponse[] = [firstPage];
    for (let page = 2; page <= totalPages; page += 1) {
      const nextPage = await fetchProductPage(apiBaseUrl, page);
      if (!nextPage || !Array.isArray(nextPage.data) || nextPage.data.length === 0) {
        break;
      }
      pages.push(nextPage);
    }

    for (const pageData of pages) {
      if (!Array.isArray(pageData.data)) continue;

      for (const product of pageData.data) {
        const slug = typeof product.slug === 'string' ? product.slug.trim() : '';
        if (!slug || seenSlugs.has(slug)) continue;

        // Exclude Draft and Archived products; default status in Prisma is "Active"
        const status = typeof product.status === 'string' ? product.status.trim().toLowerCase() : '';
        if (status && status !== 'active') continue;

        seenSlugs.add(slug);
        entries.push({
          url: `${baseUrl}/products/${encodeURIComponent(slug)}`,
          lastModified: parseLastModified(product.updatedAt ?? product.createdAt, fallbackDate),
          changeFrequency: 'daily',
          priority: 0.8,
        });
      }
    }
  } catch (error: unknown) {
    // Gracefully fall back to static routes if the backend is cold-starting or unreachable
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[sitemap] Unable to fetch dynamic product listings: ${message}`);
    return [];
  }

  return entries;
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const baseUrl = getBaseUrl();
  const now = new Date();

  const staticRoutes = buildStaticRoutes(baseUrl, now);
  const productRoutes = await fetchActiveProductEntries(baseUrl, now);

  return [...staticRoutes, ...productRoutes];
}
