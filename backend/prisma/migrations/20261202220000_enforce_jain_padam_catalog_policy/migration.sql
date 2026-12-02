BEGIN;

-- Recognize the approved Laxmi product before migrating non-Laxmi fixed SKUs.
UPDATE "Variant" v
SET "routingClass" = 'LAXMI_TOOR', "routingBagEquivalent" = NULL, "sellingEntity" = NULL
FROM "Product" p
WHERE v."productId" = p.id
  AND v."sellingEntity" IS NOT NULL
  AND (p."catalogKey" = 'real-catalogue:product:c6b7706f00f9c8bf7346168c19b37fd0b778ac5c85e8deb007e11a07f76a3f27'
       OR (p."sapMaterialId" = 'SAP-LAXMILPPTOORDAL' AND p.name = 'Laxmi LPP Toor Dal'));

-- One physical master bag is one eligible unit, regardless of its weight.
UPDATE "Variant"
SET "routingClass" = 'OTHER', "routingBagEquivalent" = 1.000, "sellingEntity" = NULL
WHERE "catalogIdentityMasterPack" ~* '\mbags?\M'
  AND ("routingClass" = 'OTHER' OR ("routingClass" IS NULL AND "sellingEntity" IS NOT NULL))
  AND ("sellingEntity" IS NOT NULL OR "routingBagEquivalent" IS DISTINCT FROM 1.000);

-- These Poha SKU pack sizes are explicitly one eligible unit in the owner
-- catalogue (source rows 44, 45, 47, 48, 49). Match the exact SKU and its
-- sellable weight. Preserve the current display/fulfilment pack descriptions.
UPDATE "Variant" v
SET "routingClass" = 'OTHER', "routingBagEquivalent" = 1.000, "sellingEntity" = NULL
FROM (VALUES
  ('real-catalogue:variant:f0e12827e48bd0d41615336be99beb9b55dc4eb4cbb935a4c1af7b50f86432ae', 35, 1),
  ('real-catalogue:variant:1028e745b553e23c0d8ea398ffe3f2e9e8d32db1508faa8f852e7c2b9631f670', 1, 30),
  ('real-catalogue:variant:9b9f71bc6a930b7b18898425adab5c2013f8e9321e12c223f733bdff585e13fd', 1, 30),
  ('real-catalogue:variant:ecbdb367c944300a910fc9863d038475f88c2327d8a54dcc2c62db2016b5fb2c', 35, 1),
  ('real-catalogue:variant:69dcb48e98b0ff0de05cf3300c61b336e65c7357ade5c5d8cd031a96d77d1ad5', 0.5, 60)
) AS approved(catalog_key, unit_kg, units_per_case)
WHERE v."catalogKey" = approved.catalog_key
  AND v."unitWeightKg" = approved.unit_kg AND v."unitsPerCase" = approved.units_per_case
  AND v."routingClass" IS NULL AND v."sellingEntity" IS NOT NULL;

COMMIT;
