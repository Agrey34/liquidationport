-- Migration: 20261221190000_add_slow_endpoint_indexes.sql
-- Description: Add composite indexes to accelerate storefront product listings,
--              product media/variant lookups, guest cart ordering, and guest wishlist ordering.

BEGIN;

CREATE INDEX IF NOT EXISTS "products_deleted_at_status_created_at_idx"
  ON "public"."products" ("deleted_at", "status", "created_at" DESC);

CREATE INDEX IF NOT EXISTS "product_variants_product_id_created_at_idx"
  ON "public"."product_variants" ("product_id", "created_at");

CREATE INDEX IF NOT EXISTS "product_media_product_id_position_idx"
  ON "public"."product_media" ("product_id", "position");

CREATE INDEX IF NOT EXISTS "guest_cart_items_guest_cart_id_added_at_idx"
  ON "public"."guest_cart_items" ("guest_cart_id", "added_at");

CREATE INDEX IF NOT EXISTS "guest_wishlist_items_guest_wishlist_id_added_at_idx"
  ON "public"."guest_wishlist_items" ("guest_wishlist_id", "added_at");

COMMIT;
