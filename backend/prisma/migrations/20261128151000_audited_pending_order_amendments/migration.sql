CREATE OR REPLACE FUNCTION protect_commercial_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  order_id TEXT;
  amendment_id TEXT;
BEGIN
  IF OLD."commercialSnapshot" IS NULL OR NEW."commercialSnapshot" IS NOT DISTINCT FROM OLD."commercialSnapshot" THEN
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME IN ('Order', 'OrderItem') THEN
    IF TG_TABLE_NAME = 'Order' THEN
      order_id := OLD."id";
    ELSE
      order_id := OLD."orderId";
    END IF;
    amendment_id := nullif(current_setting('gagan.commercial_amendment', true), '');
    IF amendment_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM "AuditEvent" event
      JOIN "Order" orders ON orders."id" = event."subjectId"
      WHERE event."id" = amendment_id
        AND event."subjectType" = 'order'
        AND event."action" IN ('order.commercial_amended', 'order.company_routing_reconciled')
        AND orders."id" = order_id
        AND orders."status" IN ('placed', 'confirmed')
        AND orders."sapSalesOrderId" IS NULL AND orders."sapDocEntry" IS NULL AND orders."sapDocNum" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "Invoice" WHERE "orderId" = order_id)
    ) THEN
      RETURN NEW;
    END IF;
  END IF;

  RAISE EXCEPTION 'commercial_snapshot_immutable';
END $$;
