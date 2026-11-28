UPDATE "Variant" AS variant
SET "routingClass" = 'LAXMI_TOOR',
    "routingBagEquivalent" = NULL,
    "sellingEntity" = NULL
FROM "Product" AS product
WHERE variant."productId" = product."id"
  AND (
    (product."sapMaterialId" = 'SAP-LAXMILPPTOORDAL' AND product."name" = 'Laxmi LPP Toor Dal')
    OR product."catalogKey" = 'real-catalogue:product:c6b7706f00f9c8bf7346168c19b37fd0b778ac5c85e8deb007e11a07f76a3f27'
  );
