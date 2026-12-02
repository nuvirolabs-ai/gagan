import { Prisma } from "@prisma/client";
import { calculateCommercialQuote } from "../../lib/commercialQuote";
import { asJson, commercialRouting, snapshot } from "../commercial/service";
import { evaluateDynamicSchemesForOrder } from "../schemes/dynamicSchemeEngine";
import { isRiceCategoryOrName } from "../schemes/riceScheme";
import { configuredRoutingClass, instantMixSaleUnit } from "../commercial/routing";
import {
  CompanySalesOrderError, createCompanySalesOrders, hasStaleLaxmiRouting,
  promotionCompany, promotionLine, promotionOrderItem,
} from "./companySalesOrders";

export type RoutingOrderEdit = {
  remarks?: string;
  items?: { orderItemId: string; qtyOrdered: number }[];
};

/** Call with the order locked, before packing or creating any downstream record. */
export async function prepareCompanyOrder(
  tx: Prisma.TransactionClient,
  id: string,
  actorStaffId: string | null,
  edit?: RoutingOrderEdit,
) {
  const order = await tx.order.findUniqueOrThrow({
    where: { id },
    include: {
      retailer: true,
      companySalesOrders: true,
      items: { include: { variant: { include: { product: true } } } },
      _count: { select: { invoices: true } },
    },
  });
  const accepted = snapshot(order.commercialSnapshot);
  const canRoute = accepted?.routing && Array.isArray(accepted.lines);
  if (!canRoute) {
    if (edit?.items?.length) throw new CompanySalesOrderError("accepted_order_amendment_required");
    if (edit?.remarks !== undefined) await tx.order.update({ where: { id }, data: { remarks: edit.remarks } });
    return;
  }

  const paid = order.items.filter(item => !promotionLine(item.commercialSnapshot));
  const quantities = new Map(edit?.items?.map(item => [item.orderItemId, item.qtyOrdered]));
  if (quantities.size !== (edit?.items?.length ?? 0) ||
      [...quantities.keys()].some(itemId => !paid.some(item => item.id === itemId))) {
    throw new CompanySalesOrderError("invalid_order_amendment_items");
  }
  const quantityChanged = paid.some(item => quantities.has(item.id) && quantities.get(item.id) !== item.qtyOrdered);
  const staleLaxmi = hasStaleLaxmiRouting(accepted.routing, paid.map(item => item.variant));
  const staleMix = order.status === "placed" && accepted.routing?.destination === "OUTSIDE_INDORE"
    && Array.isArray(accepted.routing.lines)
    && accepted.routing.lines.some(line => line.contributionBasis === "INSTANT_MIX_KG_DIV_5"
      && paid.some(({ variant }) => variant.id === line.variantId
        && configuredRoutingClass(variant) === "INSTANT_MIX" && instantMixSaleUnit(variant) === "pack"));
  if (!quantityChanged && !staleLaxmi && !staleMix && order.companySalesOrders.length) {
    if (edit?.remarks !== undefined) await tx.order.update({ where: { id }, data: { remarks: edit.remarks } });
    return;
  }
  if (order._count.invoices || order.sapSalesOrderId || order.sapDocEntry !== null || order.sapDocNum !== null ||
      order.companySalesOrders.some(document => document.dispatchedAt || document.sapSalesOrderId ||
        document.sapDocEntry !== null || document.sapDocNum !== null) ||
      await tx.sapOutbox.count({
        where: { kind: "sales_order", referenceId: { in: [id, ...order.companySalesOrders.map(document => document.id)] } },
      })) throw new CompanySalesOrderError("order_routing_handoff_review_required");

  const previousCity = accepted.routing!.destinationCity;
  const previousAddress = accepted.routing!.deliveryAddress;
  if (!previousAddress && previousCity.trim().toLowerCase() !== order.retailer.deliveryCity?.trim().toLowerCase()) {
    throw new CompanySalesOrderError("order_routing_destination_review_required");
  }
  const currentVariants = paid.map(item => item.variant);
  const items = paid.map(item => ({ variantId: item.variantId, qty: quantities.get(item.id) ?? item.qtyOrdered }));
  if (paid.length !== accepted.lines.length || new Set(items.map(item => item.variantId)).size !== paid.length) {
    throw new CompanySalesOrderError("invalid_order_amendment_items");
  }
  const routing = commercialRouting({
    deliveryCity: previousCity,
    shopAddress: previousAddress ?? order.retailer.shopAddress,
    addressLine2: previousAddress ? null : order.retailer.addressLine2,
    pincode: previousAddress ? null : order.retailer.pincode,
  }, items, currentVariants);
  if (!routing) throw new CompanySalesOrderError("company_order_line_unassigned");
  const routeByVariant = new Map(routing.lines.map(line => [line.variantId, line.entity]));
  if (accepted.freight && !routing.lines.some(line => line.entity === accepted.freight!.entity)) {
    throw new CompanySalesOrderError("firm_freight_entity_mismatch");
  }
  const lines = accepted.lines.map(line => {
    const item = paid.find(candidate => candidate.variantId === line.variantId);
    const entity = routeByVariant.get(line.variantId);
    if (!item || !entity || line.cases !== item.qtyOrdered ||
        !item.variant.unitWeightKg.mul(item.variant.unitsPerCase).eq(line.caseWeightKg)) {
      throw new CompanySalesOrderError("invalid_order_amendment_items");
    }
    const basis = line.rateBasis === "case" ? new Prisma.Decimal(line.cases) : new Prisma.Decimal(line.quintals);
    const unitDiscount = line.unitDiscount ?? (basis.gt(0) ? new Prisma.Decimal(line.discount).div(basis).toFixed(2) : "0");
    return { ...line, unitDiscount, entity, cases: quantities.get(item.id) ?? item.qtyOrdered };
  });
  const next = { ...accepted, ...calculateCommercialQuote({ lines, freight: accepted.freight ?? undefined }), routing };
  const stored = order.commercialSnapshot as Prisma.JsonObject;
  if (stored.coupon || (!quantityChanged && !new Prisma.Decimal(next.total).eq(order.orderTotal))) {
    throw new CompanySalesOrderError("company_invoice_discount_review_required");
  }
  if (quantityChanged) {
    const config = await tx.appConfig.findUnique({ where: { id: "singleton" }, select: { minOrderValue: true } });
    if (config && new Prisma.Decimal(next.total).lt(config.minOrderValue)) {
      throw new CompanySalesOrderError("minimum_order_value");
    }
  }

  const audit = await tx.auditEvent.create({
    data: {
      actorStaffId, action: quantityChanged ? "order.commercial_amended" : "order.company_routing_reconciled",
      subjectType: "order", subjectId: id,
      metadata: asJson({
        previousSnapshot: stored, previousTotal: order.orderTotal,
        previousItems: order.items.map(item => ({
          id: item.id, variantId: item.variantId, qtyOrdered: item.qtyOrdered, unitPrice: item.unitPrice,
          caseWeightKgSnapshot: item.caseWeightKgSnapshot, commercialSnapshot: item.commercialSnapshot,
        })),
        routing, total: next.total, items,
      }),
    },
    select: { id: true },
  });
  await tx.$queryRaw`SELECT set_config('gagan.commercial_amendment', ${audit.id}, true)`;

  let metadata = stored.quote ? { ...stored, quote: asJson(next) } : asJson(next);
  const rewards = order.items.filter(item => promotionLine(item.commercialSnapshot));
  if (quantityChanged) {
    const prices = new Map(paid.map(item => [item.variantId, Number(item.unitPrice)]));
    const schemes = await evaluateDynamicSchemesForOrder(tx, items, currentVariants, prices, order.retailer.tierId, previousCity, true);
    const freeItems = schemes.freeItems.map(item => promotionOrderItem(item, routing));
    await tx.orderItem.deleteMany({ where: { id: { in: rewards.map(item => item.id) } } });
    for (const item of freeItems) await tx.orderItem.create({ data: { ...item, orderId: id } });
    const { schemes: _schemes, riceScheme: _riceScheme, quote: _quote, ...otherMetadata } = stored.quote ? stored : {};
    metadata = asJson({
      ...otherMetadata, quote: next,
      ...(schemes.freeItems.length ? { schemes: schemes.freeItems, riceScheme: schemes.freeItems[0] } : {}),
    });
  } else {
    for (const reward of rewards) {
      const commercial = promotionLine(reward.commercialSnapshot)!;
      const previousOwner = commercial.fulfillingCompany;
      const qualifiers = Array.isArray(commercial.qualifyingVariantIds)
        ? commercial.qualifyingVariantIds.filter((value): value is string => typeof value === "string")
        : commercial.schemeId === "system-rice-scheme" && commercial.scheme === "RICE_210_FREE_10"
          ? paid.filter(item => isRiceCategoryOrName(item.variant.product.name, item.variant.product.category)).map(item => item.variantId)
          : accepted.lines.filter(line => !previousOwner || line.entity === previousOwner).map(line => line.variantId);
      const owner = promotionCompany(routing, qualifiers, configuredRoutingClass(reward.variant));
      await tx.orderItem.update({
        where: { id: reward.id }, data: { commercialSnapshot: asJson({ ...commercial, fulfillingCompany: owner }) },
      });
    }
  }
  await tx.orderItem.updateMany({ where: { orderId: id }, data: { companySalesOrderId: null } });
  await tx.companySalesOrder.deleteMany({ where: { orderId: id } });
  for (const line of next.lines) {
    const item = paid.find(candidate => candidate.variantId === line.variantId)!;
    await tx.orderItem.update({
      where: { id: item.id },
      data: { qtyOrdered: line.cases, commercialSnapshot: asJson(line) },
    });
  }
  const updated = await tx.order.update({
    where: { id },
    data: { commercialSnapshot: metadata, orderTotal: next.total, remarks: edit?.remarks },
    include: { items: true },
  });
  await createCompanySalesOrders(tx, updated, order.sapExternalReference ?? `GGN-${String(order.orderNo).padStart(8, "0")}`, routing);
  await tx.$queryRaw`SELECT set_config('gagan.commercial_amendment', '', true)`;
}
