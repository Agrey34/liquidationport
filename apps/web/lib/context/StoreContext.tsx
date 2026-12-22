'use client';

import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../api';
import { createClient } from '../supabase/client';
import { isAdminUser } from '../auth/admin-check';

export interface CartItem {
  id: string;
  cartItemId?: string;
  productId?: string;
  title: string;
  price: number;
  qty: number;
  img: string;
  sku?: string;
  slug?: string;
  retailer?: string;
  condition?: string;
  conditionGrade?: string;
  lotSize?: string;
  unitsCount?: number;
}

export interface WishlistItem {
  id: string;
  title: string;
  price: number;
  msrp?: number;
  img: string;
  slug?: string;
  retailer?: string;
  condition?: string;
  conditionGrade?: string;
  qty?: number;
  category?: string;
  status?: string;
}

interface StoreContextType {
  cart: CartItem[];
  cartCount: number;
  cartSubtotal: number;
  isCartOpen: boolean;
  addToCart: (item: Omit<CartItem, 'qty'> & { qty?: number }, qty?: number) => Promise<void>;
  removeFromCart: (id: string) => Promise<void>;
  updateCartQty: (id: string, qty: number) => Promise<void>;
  clearCart: () => Promise<void>;
  refreshCart: () => Promise<void>;
  syncCart: (items: CartItem[]) => void;
  openCart: () => void;
  closeCart: () => void;
  setIsCartOpen: (open: boolean) => void;
  wishlist: WishlistItem[];
  wishlistCount: number;
  isWishlistOpen: boolean;
  addToWishlist: (item: WishlistItem) => Promise<void>;
  removeFromWishlist: (id: string) => Promise<void>;
  toggleWishlist: (item: WishlistItem) => Promise<void>;
  refreshWishlist: () => Promise<void>;
  isInWishlist: (id: string) => boolean;
  openWishlist: () => void;
  closeWishlist: () => void;
  setIsWishlistOpen: (open: boolean) => void;
  resetStore: () => void;
}

type DbCartItem = {
  id?: string;
  quantity?: number;
  qty?: number;
  variantId?: string;
  productId?: string;
  title?: string;
  price?: number | string;
  sku?: string;
  img?: string;
  slug?: string;
  condition?: string;
  variant?: {
    id: string;
    productId: string;
    sku?: string;
    price: number | string;
    condition?: string;
    product: {
      name: string;
      slug: string;
      condition?: string;
      media?: Array<{ url: string }>;
    };
  };
};

type DbCart = {
  items?: DbCartItem[];
};

type DbWishlistItem = {
  id?: string;
  title?: string;
  name?: string;
  slug?: string;
  price?: number | string;
  img?: string;
  condition?: string;
  product?: {
    id: string;
    name: string;
    slug: string;
    price: number | string;
    condition?: string;
    media?: Array<{ url: string }>;
  };
};

type DbWishlistResponse = DbWishlistItem[] | { items?: DbWishlistItem[] };

const StoreContext = createContext<StoreContextType | undefined>(undefined);

const GUEST_CART_HINT_KEY = 'lp_has_guest_cart';
const GUEST_WISHLIST_HINT_KEY = 'lp_has_guest_wishlist';
const GUEST_SESSION_HINT_COOKIE = 'gst_active';

function hasGuestHintCookie(): boolean {
  if (typeof document === 'undefined') return false;
  return new RegExp(`(?:^|;\\s*)${GUEST_SESSION_HINT_COOKIE}=1(?:;|$)`).test(document.cookie);
}

function setGuestHint(key: string, hasItems: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, hasItems ? '1' : '0');
  } catch {
    // Ignore storage errors
  }
}

function shouldFetchGuestStore(key: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const flag = window.localStorage.getItem(key);
    if (flag === '1') return true;
    if (flag === '0') return false;
  } catch {
    // Fall back to hint cookie check
  }
  return hasGuestHintCookie();
}

const mapCart = (cart: DbCart | DbCartItem[] | null | undefined): CartItem[] => {
  if (!cart) return [];
  const items = Array.isArray(cart) ? cart : (cart.items ?? []);

  return items.flatMap((item): CartItem[] => {
    if (!item) return [];

    // Case 1: Authenticated cart structure with nested variant & product
    if (item.variant) {
      return [
        {
          id: item.variant.id,
          cartItemId: item.id,
          productId: item.variant.productId,
          title: item.variant.product.name,
          price: Number(item.variant.price),
          qty: item.quantity ?? item.qty ?? 1,
          sku: item.variant.sku,
          img: item.variant.product.media?.[0]?.url ?? '',
          slug: item.variant.product.slug,
          condition: item.variant.condition ?? item.variant.product.condition,
        },
      ];
    }

    // Case 2: Guest cart structure with flattened properties
    const id = item.variantId ?? item.id;
    if (id) {
      return [
        {
          id,
          cartItemId: item.id,
          productId: item.productId,
          title: item.title ?? '',
          price: Number(item.price ?? 0),
          qty: item.quantity ?? item.qty ?? 1,
          sku: item.sku,
          img: item.img ?? '',
          slug: item.slug,
          condition: item.condition,
        },
      ];
    }

    return [];
  });
};

const mapWishlist = (data: DbWishlistResponse | null | undefined): WishlistItem[] => {
  if (!data) return [];
  const items = Array.isArray(data) ? data : (data.items ?? []);

  return items.flatMap((item): WishlistItem[] => {
    if (!item) return [];

    // Case 1: Authenticated wishlist structure with nested product
    if (item.product) {
      return [
        {
          id: item.product.id,
          title: item.product.name,
          price: Number(item.product.price),
          img: item.product.media?.[0]?.url ?? '',
          slug: item.product.slug,
          condition: item.product.condition,
        },
      ];
    }

    // Case 2: Guest wishlist structure with flattened properties
    if (item.id) {
      return [
        {
          id: item.id,
          title: item.title ?? item.name ?? '',
          price: Number(item.price ?? 0),
          img: item.img ?? '',
          slug: item.slug,
          condition: item.condition,
        },
      ];
    }

    return [];
  });
};

export function StoreProvider({ children }: { children: React.ReactNode }) {
  const [cart, setCart] = useState<CartItem[]>([]);
  const [wishlist, setWishlist] = useState<WishlistItem[]>([]);
  const [isCartOpen, setIsCartOpen] = useState(false);
  const [isWishlistOpen, setIsWishlistOpen] = useState(false);

  const cartFetchRef = useRef<Promise<void> | null>(null);
  const wishlistFetchRef = useRef<Promise<void> | null>(null);
  const addingItemIdsRef = useRef<Set<string>>(new Set());

  const getSession = useCallback(async () => {
    try {
      const session = (await createClient().auth.getSession()).data.session;
      if (session?.user && isAdminUser(session.user)) {
        return null;
      }
      return session;
    } catch {
      return null;
    }
  }, []);

  const refreshCart = useCallback(async (knownSession?: Awaited<ReturnType<typeof getSession>>) => {
    if (cartFetchRef.current) return cartFetchRef.current;

    const request = (async () => {
      try {
        const session = knownSession !== undefined ? knownSession : await getSession();
        const endpoint = session ? '/carts' : '/guest/cart';
        const res = await apiFetch<DbCart>(endpoint);
        if (res?.data) {
          const mapped = mapCart(res.data);
          setCart(mapped);
          if (!session) {
            setGuestHint(GUEST_CART_HINT_KEY, mapped.length > 0);
          }
        }
      } catch (err: unknown) {
        console.warn('[StoreContext] refreshCart failed:', err);
      }
    })();

    cartFetchRef.current = request;
    try {
      await request;
    } finally {
      if (cartFetchRef.current === request) cartFetchRef.current = null;
    }
  }, [getSession]);

  const refreshWishlist = useCallback(async (knownSession?: Awaited<ReturnType<typeof getSession>>) => {
    if (wishlistFetchRef.current) return wishlistFetchRef.current;

    const request = (async () => {
      try {
        const session = knownSession !== undefined ? knownSession : await getSession();
        const endpoint = session ? '/carts/wishlist' : '/guest/wishlist';
        const res = await apiFetch<DbWishlistResponse>(endpoint);
        if (res?.data) {
          const mapped = mapWishlist(res.data);
          setWishlist(mapped);
          if (!session) {
            setGuestHint(GUEST_WISHLIST_HINT_KEY, mapped.length > 0);
          }
        }
      } catch (err: unknown) {
        console.warn('[StoreContext] refreshWishlist failed:', err);
      }
    })();

    wishlistFetchRef.current = request;
    try {
      await request;
    } finally {
      if (wishlistFetchRef.current === request) wishlistFetchRef.current = null;
    }
  }, [getSession]);

  // Initial load: skip guest fetches entirely if no guest cart/wishlist session exists yet
  useEffect(() => {
    // Purge legacy localStorage cart/wishlist to prevent stale data contamination
    try {
      localStorage.removeItem('guest_cart');
      localStorage.removeItem('guest_wishlist');
    } catch {}

    void (async () => {
      const session = await getSession();
      if (session) {
        await Promise.all([refreshCart(session), refreshWishlist(session)]);
        return;
      }

      const tasks: Promise<void>[] = [];
      if (shouldFetchGuestStore(GUEST_CART_HINT_KEY)) {
        tasks.push(refreshCart(null));
      }
      if (shouldFetchGuestStore(GUEST_WISHLIST_HINT_KEY)) {
        tasks.push(refreshWishlist(null));
      }
      if (tasks.length > 0) {
        await Promise.all(tasks);
      }
    })();
  }, [getSession, refreshCart, refreshWishlist]);

  const addToCart = useCallback(
    async (item: Omit<CartItem, 'qty'> & { qty?: number }, addedQty = 1) => {
      const quantity = item.qty ?? addedQty;
      const itemId = item.id;

      if (addingItemIdsRef.current.has(itemId)) return;
      addingItemIdsRef.current.add(itemId);

      // Instant Optimistic UI update. Storefront cards pass a product ID while
      // server-hydrated entries are keyed by variant ID, so match on either.
      const matches = (entry: CartItem) => entry.id === itemId || entry.productId === itemId;
      setCart((old) => {
        const found = old.find(matches);
        return found
          ? old.map((entry) =>
              matches(entry) ? { ...entry, qty: entry.qty + quantity } : entry,
            )
          : [...old, { ...item, qty: quantity }];
      });
      setIsCartOpen(true);

      try {
        const session = await getSession();
        const endpoint = session ? '/carts/items' : '/guest/cart/items';
        const res = await apiFetch<DbCart>(endpoint, {
          method: 'POST',
          body: JSON.stringify({ variantId: itemId, quantity }),
        });
        if (res?.data?.items) {
          const mapped = mapCart(res.data);
          setCart(mapped);
          if (!session) {
            setGuestHint(GUEST_CART_HINT_KEY, mapped.length > 0);
          }
        }
      } catch (err: unknown) {
        await refreshCart();
        throw err;
      } finally {
        addingItemIdsRef.current.delete(itemId);
      }
    },
    [getSession, refreshCart],
  );

  const removeFromCart = useCallback(
    async (id: string) => {
      const item = cart.find((entry) => entry.id === id);
      setCart((old) => old.filter((entry) => entry.id !== id));

      if (item?.cartItemId) {
        try {
          const session = await getSession();
          const endpoint = session
            ? `/carts/items/${item.cartItemId}`
            : `/guest/cart/items/${item.cartItemId}`;
          const res = await apiFetch<DbCart>(endpoint, { method: 'DELETE' });
          if (res?.data?.items) {
            const mapped = mapCart(res.data);
            setCart(mapped);
            if (!session) {
              setGuestHint(GUEST_CART_HINT_KEY, mapped.length > 0);
            }
          }
        } catch {
          await refreshCart();
        }
      }
    },
    [cart, getSession, refreshCart],
  );

  const updateCartQty = useCallback(
    async (id: string, qty: number) => {
      const item = cart.find((entry) => entry.id === id);
      setCart((old) =>
        qty <= 0
          ? old.filter((entry) => entry.id !== id)
          : old.map((entry) => (entry.id === id ? { ...entry, qty } : entry)),
      );

      if (item?.cartItemId) {
        try {
          const session = await getSession();
          const endpoint = session
            ? `/carts/items/${item.cartItemId}`
            : `/guest/cart/items/${item.cartItemId}`;
          const res = await apiFetch<DbCart>(
            endpoint,
            qty <= 0
              ? { method: 'DELETE' }
              : { method: 'PATCH', body: JSON.stringify({ quantity: qty }) },
          );
          if (res?.data?.items) {
            const mapped = mapCart(res.data);
            setCart(mapped);
            if (!session) {
              setGuestHint(GUEST_CART_HINT_KEY, mapped.length > 0);
            }
          }
        } catch {
          await refreshCart();
        }
      }
    },
    [cart, getSession, refreshCart],
  );

  const clearCart = useCallback(async () => {
    setCart([]);
    try {
      const session = await getSession();
      if (session) {
        await Promise.all(
          cart.flatMap((item) =>
            item.cartItemId
              ? [apiFetch(`/carts/items/${item.cartItemId}`, { method: 'DELETE' })]
              : [],
          ),
        );
      } else {
        await Promise.all(
          cart.flatMap((item) =>
            item.cartItemId
              ? [apiFetch(`/guest/cart/items/${item.cartItemId}`, { method: 'DELETE' })]
              : [],
          ),
        );
        setGuestHint(GUEST_CART_HINT_KEY, false);
      }
      await refreshCart(session);
    } catch {
      await refreshCart();
    }
  }, [cart, getSession, refreshCart]);

  const addToWishlist = useCallback(
    async (item: WishlistItem) => {
      setWishlist((old) =>
        old.some((entry) => entry.id === item.id) ? old : [...old, item],
      );
      setIsWishlistOpen(true);

      try {
        const session = await getSession();
        const productId = item.id;
        const endpoint = session
          ? `/carts/wishlist/items/${productId}`
          : `/guest/wishlist/items/${productId}`;
        const res = await apiFetch<DbWishlistResponse>(endpoint, { method: 'POST' });
        if (!session && res?.data && !Array.isArray(res.data) && Array.isArray(res.data.items)) {
          const mapped = mapWishlist(res.data);
          setWishlist(mapped);
          setGuestHint(GUEST_WISHLIST_HINT_KEY, mapped.length > 0);
        } else {
          await refreshWishlist(session);
        }
      } catch {
        await refreshWishlist();
      }
    },
    [getSession, refreshWishlist],
  );

  const removeFromWishlist = useCallback(
    async (id: string) => {
      setWishlist((old) => old.filter((entry) => entry.id !== id));
      try {
        const session = await getSession();
        const endpoint = session
          ? `/carts/wishlist/items/${id}`
          : `/guest/wishlist/items/${id}`;
        const res = await apiFetch<DbWishlistResponse>(endpoint, { method: 'DELETE' });
        if (!session && res?.data && !Array.isArray(res.data) && Array.isArray(res.data.items)) {
          const mapped = mapWishlist(res.data);
          setWishlist(mapped);
          setGuestHint(GUEST_WISHLIST_HINT_KEY, mapped.length > 0);
        } else {
          await refreshWishlist(session);
        }
      } catch {
        await refreshWishlist();
      }
    },
    [getSession, refreshWishlist],
  );

  const toggleWishlist = useCallback(
    async (item: WishlistItem) => {
      if (wishlist.some((entry) => entry.id === item.id)) {
        await removeFromWishlist(item.id);
      } else {
        await addToWishlist(item);
      }
    },
    [addToWishlist, removeFromWishlist, wishlist],
  );

  const resetStore = useCallback(() => {
    setCart([]);
    setWishlist([]);
    setIsCartOpen(false);
    setIsWishlistOpen(false);
    setGuestHint(GUEST_CART_HINT_KEY, false);
    setGuestHint(GUEST_WISHLIST_HINT_KEY, false);
  }, []);

  return (
    <StoreContext.Provider
      value={{
        cart,
        cartCount: cart.reduce((sum, item) => sum + item.qty, 0),
        cartSubtotal: cart.reduce((sum, item) => sum + item.price * item.qty, 0),
        isCartOpen,
        addToCart,
        removeFromCart,
        updateCartQty,
        clearCart,
        refreshCart,
        syncCart: setCart,
        openCart: () => {
          setIsWishlistOpen(false);
          setIsCartOpen(true);
        },
        closeCart: () => setIsCartOpen(false),
        setIsCartOpen,
        wishlist,
        wishlistCount: wishlist.length,
        isWishlistOpen,
        addToWishlist,
        removeFromWishlist,
        toggleWishlist,
        refreshWishlist,
        isInWishlist: (id) => wishlist.some((item) => item.id === id),
        openWishlist: () => {
          setIsCartOpen(false);
          setIsWishlistOpen(true);
        },
        closeWishlist: () => setIsWishlistOpen(false),
        setIsWishlistOpen,
        resetStore,
      }}
    >
      {children}
    </StoreContext.Provider>
  );
}

export function useStore() {
  const context = useContext(StoreContext);
  if (!context) throw new Error('useStore must be used within a StoreProvider');
  return context;
}

export const useCart = useStore;
export const useWishlist = useStore;
