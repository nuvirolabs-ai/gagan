import { Prisma } from "@prisma/client";

export type RoutingClass = "LAXMI_TOOR" | "INSTANT_MIX" | "OTHER";
export type RoutingLineClass = RoutingClass | "FIXED_ENTITY";
export type RoutingEntity = "jain_traders" | "padam_international";
export type InstantMixSaleUnit = "pack" | "kg";

export function instantMixSaleUnit(variant: {
  catalogIdentityMasterPack?: string | null;
  unitsPerCase: number;
  unit?: string;
}): InstantMixSaleUnit | undefined {
  const masterPack = variant.catalogIdentityMasterPack?.trim() ?? "";
  // Use the sellable master-pack identity. Some packed SKUs contain "Loose"
  // in the product name, which does not change how they are ordered.
  if (/\b(?:bag|box|carton|pack|case)s?\b/i.test(masterPack)) return "pack";
  if (!masterPack && variant.unitsPerCase > 1) return "pack";
  if (variant.unitsPerCase === 1 && variant.unit?.trim().toLowerCase() === "kg"
      && (!masterPack || /\b(?:loose|bulk|weighed)\b/i.test(masterPack))) return "kg";
  return undefined;
}

export const LAXMI_LPP_PRODUCT_KEY = "real-catalogue:product:c6b7706f00f9c8bf7346168c19b37fd0b778ac5c85e8deb007e11a07f76a3f27";
export type RoutingProduct = { catalogKey: string | null; sapMaterialId: string | null; name: string };

export function configuredRoutingClass(variant: { routingClass: string | null; product?: RoutingProduct }) {
  const product = variant.product;
  const approvedToor = product?.catalogKey === LAXMI_LPP_PRODUCT_KEY ||
    (product?.sapMaterialId === "SAP-LAXMILPPTOORDAL" && product.name === "Laxmi LPP Toor Dal");
  return approvedToor ? "LAXMI_TOOR" : variant.routingClass;
}

export type RoutingErrorCode =
  | "ROUTING_DESTINATION_REQUIRED"
  | "ROUTING_CLASS_REQUIRED"
  | "ROUTING_CLASS_INVALID"
  | "ROUTING_DATA_NOT_READY"
  | "ROUTING_POLICY_UNRESOLVED";

export class RoutingPolicyError extends Error {
  constructor(public readonly code: RoutingErrorCode, public readonly details?: Record<string, unknown>) {
    super(code);
  }
}

export interface SalesOrderRoutingInputLine {
  variantId: string;
  quantity: number;
  routingClass: string | null;
  fixedEntity?: RoutingEntity | null;
  routingBagEquivalent: string | Prisma.Decimal | null;
  caseWeightKg: string | Prisma.Decimal;
  instantMixSaleUnit?: InstantMixSaleUnit;
}

export interface SalesOrderRoutingLine {
  variantId: string;
  entity: RoutingEntity;
  routingClass: RoutingLineClass;
  contributionBags: string | null;
  contributionBasis: "NOT_APPLICABLE" | "EXPLICIT_ROUTING_BAG_EQUIVALENT" | "INSTANT_MIX_KG_DIV_5" | "INSTANT_MIX_FULL_PACK";
  orderedKg: string | null;
  reason: string;
}

export interface SalesOrderRoutingPlan {
  ruleVersion: "jain-padam-v2" | "jain-padam-v3";
  destinationCity: string;
  destination: "INDORE_CITY" | "OUTSIDE_INDORE";
  threshold: { value: "5.00"; unit: "bags" };
  eligibleContributionBags: string;
  lines: SalesOrderRoutingLine[];
  explanation: string;
}

function decimal(value: string | Prisma.Decimal, field: string): Prisma.Decimal {
  const result = new Prisma.Decimal(value);
  if (!result.isFinite() || result.isNegative()) throw new RoutingPolicyError("ROUTING_DATA_NOT_READY", { field });
  return result;
}

const INSTANT_MIX_KG_PER_ROUTING_BAG = new Prisma.Decimal(5);

function exactDecimalText(value: Prisma.Decimal) {
  // Preserve the complete decimal result. Three places remain the minimum so
  // existing review displays stay stable, but a value such as 24.001 / 5 is
  // never rounded down to an inaccurate three-place contribution.
  return value.toFixed(Math.max(3, value.decimalPlaces()));
}

function normalizeCity(value: string | null | undefined) {
  const city = value?.trim().replace(/\s+/g, " ");
  if (!city) throw new RoutingPolicyError("ROUTING_DESTINATION_REQUIRED", { field: "deliveryCity" });
  const normalized = city.toLowerCase();
  return {
    display: city,
    destination: normalized === "indore" || normalized === "indore city" ? "INDORE_CITY" as const : "OUTSIDE_INDORE" as const,
  };
}

function routingClass(value: string | null): RoutingClass {
  if (!value) throw new RoutingPolicyError("ROUTING_CLASS_REQUIRED");
  if (value !== "LAXMI_TOOR" && value !== "INSTANT_MIX" && value !== "OTHER") {
    throw new RoutingPolicyError("ROUTING_CLASS_INVALID", { value });
  }
  return value;
}

function classifyInputLine(line: SalesOrderRoutingInputLine): { routingClass: RoutingLineClass; fixedEntity: RoutingEntity | null } {
  if (!line.routingClass) {
    if (line.fixedEntity === "jain_traders" || line.fixedEntity === "padam_international") {
      return { routingClass: "FIXED_ENTITY", fixedEntity: line.fixedEntity };
    }
    throw new RoutingPolicyError("ROUTING_CLASS_REQUIRED", { variantId: line.variantId });
  }
  return { routingClass: routingClass(line.routingClass), fixedEntity: null };
}

type RoutingContribution = {
  bags: Prisma.Decimal | null;
  orderedKg: Prisma.Decimal | null;
  basis: SalesOrderRoutingLine["contributionBasis"];
};

function contributionForLine(line: SalesOrderRoutingInputLine, klass: RoutingLineClass): RoutingContribution {
  if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) {
    throw new RoutingPolicyError("ROUTING_DATA_NOT_READY", {
      variantId: line.variantId,
      reason: "invalid_order_quantity",
    });
  }

  if (klass === "LAXMI_TOOR" || klass === "FIXED_ENTITY") {
    return { bags: null, orderedKg: null, basis: "NOT_APPLICABLE" };
  }

  if (klass === "INSTANT_MIX") {
    const orderedKg = decimal(line.caseWeightKg, "caseWeightKg").mul(line.quantity);
    if (!orderedKg.isPositive()) {
      throw new RoutingPolicyError("ROUTING_DATA_NOT_READY", {
        variantId: line.variantId,
        reason: "instant_mix_weight_required",
      });
    }
    if (!line.instantMixSaleUnit) {
      throw new RoutingPolicyError("ROUTING_DATA_NOT_READY", {
        variantId: line.variantId,
        reason: "instant_mix_sale_unit_required",
      });
    }
    const fullPack = line.instantMixSaleUnit === "pack";
    return {
      bags: fullPack ? new Prisma.Decimal(line.quantity) : orderedKg.div(INSTANT_MIX_KG_PER_ROUTING_BAG),
      orderedKg,
      basis: fullPack ? "INSTANT_MIX_FULL_PACK" : "INSTANT_MIX_KG_DIV_5",
    };
  }

  // OTHER products must carry an explicit approved contribution from the
  // product master. An approved BAG is represented by 1.000 per ordered
  // sellable case/unit; other UOMs must provide their reviewed equivalent.
  if (line.routingBagEquivalent === null || line.routingBagEquivalent === undefined) {
    throw new RoutingPolicyError("ROUTING_DATA_NOT_READY", {
      variantId: line.variantId,
      reason: "approved_bag_equivalent_required",
    });
  }
  const equivalent = decimal(line.routingBagEquivalent, "routingBagEquivalent");
  if (!equivalent.isPositive()) {
    throw new RoutingPolicyError("ROUTING_DATA_NOT_READY", {
      variantId: line.variantId,
      reason: "approved_bag_equivalent_required",
    });
  }
  return {
    bags: equivalent.mul(line.quantity),
    orderedKg: null,
    basis: "EXPLICIT_ROUTING_BAG_EQUIVALENT",
  };
}

/**
 * Resolve the approved Jain/Padam routing policy. This function is deliberately
 * pure and uses only explicit destination/SKU metadata. It never derives a
 * city from an address or a seller from a display name.
 */
export function resolveSalesOrderAllocation(input: {
  destinationCity: string | null | undefined;
  lines: SalesOrderRoutingInputLine[];
}): SalesOrderRoutingPlan {
  if (!input.lines.length) throw new RoutingPolicyError("ROUTING_DATA_NOT_READY", { reason: "empty_order" });
  const destination = normalizeCity(input.destinationCity);
  const classified = input.lines
    .map((line) => ({ ...line, ...classifyInputLine(line) }))
    .sort((a, b) => a.variantId.localeCompare(b.variantId));

  // The fixed Instant Mix rule is a product-master contract, not something
  // that may be overridden by a caller. Validate this before the Indore
  // all-Jain shortcut as well, so every quote snapshot has one interpretation
  // of the configured conversion.
  for (const line of classified) {
    if (line.routingClass === "INSTANT_MIX" && line.routingBagEquivalent !== null && line.routingBagEquivalent !== undefined) {
      throw new RoutingPolicyError("ROUTING_DATA_NOT_READY", {
        variantId: line.variantId,
          reason: "instant_mix_uses_sale_unit_leave_bag_equivalent_blank",
      });
    }
  }

  let eligibleContribution = new Prisma.Decimal(0);
  const contributionByVariant = new Map<string, RoutingContribution>();
  for (const line of classified) {
    if (destination.destination === "INDORE_CITY" && line.routingClass !== "FIXED_ENTITY") {
      contributionByVariant.set(line.variantId, { bags: null, orderedKg: null, basis: "NOT_APPLICABLE" });
      continue;
    }
    const contribution = contributionForLine(line, line.routingClass);
    contributionByVariant.set(line.variantId, contribution);
    if (contribution.bags) eligibleContribution = eligibleContribution.add(contribution.bags);
  }

  const allJain = destination.destination === "INDORE_CITY"
    || eligibleContribution.lt(5);
  const lines = classified.map((line): SalesOrderRoutingLine => {
    let entity: RoutingEntity;
    let reason: string;
    const contribution = contributionByVariant.get(line.variantId) ?? { bags: null, orderedKg: null, basis: "NOT_APPLICABLE" as const };
    if (line.routingClass === "FIXED_ENTITY" && line.fixedEntity) {
      entity = line.fixedEntity;
      reason = "FIXED_SELLING_ENTITY";
    } else if (destination.destination === "INDORE_CITY") {
      entity = "jain_traders";
      reason = "INDORE_CITY_OVERRIDE";
    } else if (line.routingClass === "LAXMI_TOOR") {
      entity = "jain_traders";
      reason = "LAXMI_ALWAYS_JAIN";
    } else if (allJain) {
      entity = "jain_traders";
      reason = "ELIGIBLE_THRESHOLD_LT_5_BAGS";
    } else {
      entity = "padam_international";
      reason = "ELIGIBLE_THRESHOLD_GTE_5_BAGS";
    }
    return {
      variantId: line.variantId,
      entity,
      routingClass: line.routingClass,
      contributionBags: contribution.bags === null ? null : exactDecimalText(contribution.bags),
      contributionBasis: contribution.basis,
      orderedKg: contribution.orderedKg === null ? null : exactDecimalText(contribution.orderedKg),
      reason,
    };
  });

  const hasInstantMix = classified.some(line => line.routingClass === "INSTANT_MIX");
  const useNewMixRule = hasInstantMix && destination.destination === "OUTSIDE_INDORE";
  const explanation = destination.destination === "INDORE_CITY"
    ? "Indore City routes eligible products to Jain Traders."
    : `${allJain ? "Eligible quantity below five routes to Jain Traders." : "Eligible quantity of five or more routes to Padam International."} Laxmi Toor Dal stays with Jain Traders and contributes zero.${
        useNewMixRule ? " Each full Instant Mix pack contributes one. Loose Instant Mix contributes ordered kg ÷ 5." : ""
      }`;
  return {
    ruleVersion: useNewMixRule ? "jain-padam-v3" : "jain-padam-v2",
    destinationCity: destination.display,
    destination: destination.destination,
    threshold: { value: "5.00", unit: "bags" },
    eligibleContributionBags: exactDecimalText(eligibleContribution),
    lines,
    explanation,
  };
}
