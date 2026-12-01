-- Repair invalid or conflicting Variant commercial/routing metadata so no
-- active SKU fails commercial quote generation with ROUTING_DATA_NOT_READY or
-- dual routingClass + sellingEntity conflicts.

-- 1. Fixed-policy routing classes (INSTANT_MIX, LAXMI_TOOR) and fixed-entity
--    variants must never retain a per-SKU routingBagEquivalent.
UPDATE "Variant"
SET "routingBagEquivalent" = NULL
WHERE "routingBagEquivalent" IS NOT NULL
  AND (
    "routingClass" IN ('INSTANT_MIX', 'LAXMI_TOOR')
    OR "sellingEntity" IS NOT NULL
  );

-- 2. Dynamic routing variants cannot simultaneously carry a static sellingEntity.
UPDATE "Variant"
SET "sellingEntity" = NULL
WHERE "sellingEntity" IS NOT NULL
  AND "routingClass" IN ('OTHER', 'LAXMI_TOOR', 'INSTANT_MIX');

-- 3. Ensure every OTHER routing variant has a positive routingBagEquivalent.
UPDATE "Variant"
SET "routingBagEquivalent" = 1.000
WHERE "routingClass" = 'OTHER'
  AND ("routingBagEquivalent" IS NULL OR "routingBagEquivalent" <= 0);

-- 4. Backfill missing Variant.listRate / listRateBasis from active PriceList rows
--    where catalog variants have tier pricing but null listRate.
UPDATE "Variant" AS v
SET
  "listRate" = pl."price",
  "listRateBasis" = pl."rateBasis"
FROM (
  SELECT DISTINCT ON ("variantId")
    "variantId",
    "price",
    "rateBasis"
  FROM "PriceList"
  WHERE "price" > 0
  ORDER BY "variantId", "rateBasis" ASC, "price" ASC
) AS pl
WHERE v."id" = pl."variantId"
  AND (v."listRate" IS NULL OR v."listRateBasis" IS NULL);
