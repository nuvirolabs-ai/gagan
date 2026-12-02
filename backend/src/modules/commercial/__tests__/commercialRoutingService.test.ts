import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { commercialRouting, CommercialError } from "../service";

const retailer = {
  deliveryCity: "Bhopal",
  shopAddress: "Main Market",
  addressLine2: null,
  pincode: "462001",
};

describe("commercialRouting mixed & legacy SKU guards", () => {
  it("includes formerly fixed bags in the same threshold and company as other eligible products", () => {
    const plan = commercialRouting(
      retailer,
      [
        { variantId: "v-toor", qty: 2 },
        { variantId: "v-rice-exc", qty: 2 },
        { variantId: "v-rice-sup", qty: 3 },
      ],
      [
        {
          id: "v-toor",
          routingClass: null,
          sellingEntity: "jain_traders",
          catalogIdentityMasterPack: "30KG Bag",
          routingBagEquivalent: null,
          unitWeightKg: new Prisma.Decimal(30),
          unitsPerCase: 1,
          product: { catalogKey: null, sapMaterialId: "SAP-GAGANTOORDAL", name: "Gagan Toor Dal" },
        },
        {
          id: "v-rice-exc",
          routingClass: "OTHER",
          sellingEntity: null,
          routingBagEquivalent: new Prisma.Decimal("1.000"),
          unitWeightKg: new Prisma.Decimal(30),
          unitsPerCase: 1,
          product: { catalogKey: null, sapMaterialId: null, name: "Gagan Basmati Rice Excellent" },
        },
        {
          id: "v-rice-sup",
          routingClass: "OTHER",
          sellingEntity: null,
          routingBagEquivalent: new Prisma.Decimal("1.000"),
          unitWeightKg: new Prisma.Decimal(30),
          unitsPerCase: 1,
          product: { catalogKey: null, sapMaterialId: null, name: "Gagan Basmati Rice Supreme" },
        },
      ],
    );

    expect(plan).toBeDefined();
    expect(plan?.eligibleContributionBags).toBe("7.000");
    expect(Object.fromEntries(plan!.lines.map((l) => [l.variantId, l.entity]))).toEqual({
      "v-toor": "padam_international",
      "v-rice-exc": "padam_international",
      "v-rice-sup": "padam_international",
    });
  });

  it.each([
    ["Bhopal", "jain_traders", "padam_international"],
    ["Indore", "padam_international", "jain_traders"],
  ])("uses destination and quantity for an entirely fixed basket in %s", (deliveryCity, priorCompany, company) => {
    const plan = commercialRouting(
      { ...retailer, deliveryCity },
      [{ variantId: "v-rice", qty: 5 }],
      [{
        id: "v-rice", routingClass: null, sellingEntity: priorCompany,
        routingBagEquivalent: null, catalogIdentityMasterPack: "30KG Bag",
        unitWeightKg: new Prisma.Decimal(30), unitsPerCase: 1,
      }],
    );
    expect(plan?.lines).toEqual([expect.objectContaining({ entity: company, routingClass: "OTHER" })]);
  });

  it("ignores stale per-SKU bag equivalents on INSTANT_MIX variants during checkout", () => {
    const plan = commercialRouting(
      retailer,
      [{ variantId: "v-dosa", qty: 1 }],
      [
        {
          id: "v-dosa",
          routingClass: "INSTANT_MIX",
          sellingEntity: null,
          routingBagEquivalent: new Prisma.Decimal("1.000"),
          unitWeightKg: new Prisma.Decimal("0.4"),
          unitsPerCase: 75,
          product: { catalogKey: null, sapMaterialId: null, name: "Sehmat Dosa Mix Flour" },
        },
      ],
    );

    expect(plan).toBeDefined();
    expect(plan?.eligibleContributionBags).toBe("1.000");
    expect(plan?.lines[0]).toMatchObject({ entity: "jain_traders", contributionBasis: "INSTANT_MIX_FULL_PACK" });
  });

  it("still throws ROUTING_CLASS_REQUIRED with productName details for genuinely unconfigured SKUs", () => {
    try {
      commercialRouting(
        retailer,
        [
          { variantId: "v-rice", qty: 1 },
          { variantId: "v-broken", qty: 1 },
        ],
        [
          {
            id: "v-rice",
            routingClass: "OTHER",
            sellingEntity: null,
            routingBagEquivalent: new Prisma.Decimal(1),
            unitWeightKg: new Prisma.Decimal(30),
            unitsPerCase: 1,
            product: { catalogKey: null, sapMaterialId: null, name: "Rice" },
          },
          {
            id: "v-broken",
            routingClass: null,
            sellingEntity: null,
            routingBagEquivalent: null,
            unitWeightKg: new Prisma.Decimal(30),
            unitsPerCase: 1,
            product: { catalogKey: null, sapMaterialId: null, name: "Unconfigured Item" },
          },
        ],
      );
      expect.unreachable("Expected ROUTING_CLASS_REQUIRED");
    } catch (error) {
      expect(error).toBeInstanceOf(CommercialError);
      expect(error).toMatchObject({
        code: "ROUTING_CLASS_REQUIRED",
        status: 422,
        details: { variantId: "v-broken", productName: "Unconfigured Item" },
      });
    }
  });
});
