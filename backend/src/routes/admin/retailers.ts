import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { AdminRequest, requireAdmin, requireAdminPermission, requireAnyAdminPermission } from "../../lib/adminAuth";
import { Permissions } from "../../modules/identity/roleCatalog";
import { ageAllRetailers } from "../../lib/ageing";
import { financialLedgerFor, retailerPaymentInvoicesFor } from "../../modules/finance/financialQueries";
import { financialSummaryFor, financialSummariesForRetailers } from "../../modules/finance/financialSummary";
import {
  PaymentSettlementError,
  settleSucceededPayment,
} from "../../modules/payments/paymentService";
import { nextQuarterlyCheckpoint } from "../../modules/credit/reviewSchedule";
import { CommercialStatusCode, Prisma } from "@prisma/client";
import { internalStatusForRetailer, internalStatusesForRetailers, recordCommercialStatusEvent } from "../../modules/commercialStatus/statusService";

const router = Router();

router.get(
  "/tiers",
  requireAnyAdminPermission(
    Permissions.STAFF_MANAGE,
    Permissions.RETAILER_PROPOSAL_REVIEW,
    Permissions.CATALOG_MANAGE,
    Permissions.ORDER_WAREHOUSE_PROCESS
  ),
  async (_req, res) => {
    const tiers = await prisma.tier.findMany({ orderBy: { name: "asc" } });
    res.json({ tiers });
  }
);

router.use(
  ["/retailers", "/ageing", "/payments"],
  requireAnyAdminPermission(
    Permissions.STAFF_MANAGE,
    Permissions.COLLECTION_CONFIRM,
    Permissions.FINANCIAL_CORRECT,
    Permissions.RECOVERY_VIEW,
    Permissions.COMMERCIAL_STATUS_VIEW,
    Permissions.RETAILER_PROPOSAL_REVIEW,
    Permissions.APPROVAL_SECOND_INVOICE,
    Permissions.ORDER_WAREHOUSE_PROCESS
  )
);

router.get("/retailers", async (_req, res) => {
  const retailers = await prisma.retailer.findMany({
    select: {
      id: true,
      name: true,
      phone: true,
      shopAddress: true,
      deliveryCity: true,
      status: true,
      creditLimit: true,
      currentBalance: true,
      overdueAmount: true,
      internalSegment: true,
      tier: { select: { id: true, name: true } },
      salesRep: { select: { id: true, name: true } },
    },
    orderBy: { name: "asc" },
  });

  const retailerIds = retailers.map((r) => r.id);
  const [financialMap, commercialMap] = await Promise.all([
    financialSummariesForRetailers(prisma, retailers),
    internalStatusesForRetailers(retailerIds),
  ]);

  const summary = retailers.map((r) => {
    const financial = financialMap.get(r.id);
    const commercialStatus = commercialMap.get(r.id) ?? null;
    return {
      id: r.id,
      name: r.name,
      phone: r.phone,
      shopAddress: r.shopAddress,
      deliveryCity: r.deliveryCity,
      status: r.status,
      tier: { id: r.tier.id, name: r.tier.name },
      internalSegment: r.internalSegment,
      salesRep: r.salesRep ? { id: r.salesRep.id, name: r.salesRep.name } : null,
      creditLimit: financial ? financial.creditLimit : Number(r.creditLimit),
      currentBalance: financial ? financial.outstanding : Number(r.currentBalance),
      overdueAmount: financial ? financial.overdue : Number(r.overdueAmount),
      available: financial ? financial.availableCredit : 0,
      financialSummary: financial,
      commercialStatus,
    };
  });
  res.json({ retailers: summary });
});

router.get("/retailers/:id", async (req, res) => {
  const [retailer, commercialStatus] = await Promise.all([prisma.retailer.findUnique({
    where: { id: req.params.id },
    include: {
      tier: true,
      salesRep: true,
      priceOverrides: { include: { variant: { include: { product: true } } } },
    },
  }), internalStatusForRetailer(req.params.id)]);
  if (!retailer) return res.status(404).json({ error: "Retailer not found" });
  res.json({ retailer, commercialStatus });
});

const verifiedDeliveryCity = z.string().trim().min(2).max(120);

const createSchema = z.object({
  name: z.string().min(1),
  phone: z.string().min(10).max(15),
  shopAddress: z.string().min(1),
  deliveryCity: verifiedDeliveryCity,
  tierId: z.string(),
  creditLimit: z.number().min(0).default(0),
  salesRepId: z.string().optional(),
});

router.post("/retailers", requireAnyAdminPermission(Permissions.STAFF_MANAGE, Permissions.RETAILER_PROPOSAL_REVIEW), async (req: AdminRequest, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input", details: parsed.error.flatten() });
  }

  const existing = await prisma.retailer.findUnique({ where: { phone: parsed.data.phone } });
  if (existing) return res.status(409).json({ error: "A retailer with this phone already exists" });

  const retailer = await prisma.$transaction(async (tx) => {
    const created = await tx.retailer.create({ data: parsed.data, include: { tier: true } });
    await tx.retailerLocation.create({
      data: { retailerId: created.id, status: "NOT_SET", source: "MIGRATION", locationVersion: 0 },
    });
    const nextReviewAt = nextQuarterlyCheckpoint(created.createdAt);
    await tx.creditProfile.create({
      data: { retailerId: created.id, rating: "N", accountCreatedAt: created.createdAt, nextReviewAt },
    });
    await recordCommercialStatusEvent(tx, {
      code: CommercialStatusCode.ACCOUNT_OPENED,
      retailerId: created.id,
      actorStaffId: req.staffAuth?.staffId ?? null,
      metadata: { source: "admin_retailer_creation", lifecycle: created.status },
      idempotencyKey: `account-opened:${created.id}`,
    });
    return created;
  });
  res.status(201).json({ retailer });
});

router.post("/retailers/:id/tier", requireAdminPermission(Permissions.STAFF_MANAGE), async (req, res) => {
  const parsed = z.object({ tierId: z.string() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });

  const tier = await prisma.tier.findUnique({ where: { id: parsed.data.tierId } });
  if (!tier) return res.status(404).json({ error: "Tier not found" });

  const retailer = await prisma.retailer.update({
    where: { id: req.params.id },
    data: { tierId: parsed.data.tierId },
    include: { tier: true },
  });
  res.json({ retailer });
});

router.post("/retailers/:id/internal-segment", async (req, res) => {
  const parsed = z.object({ internalSegment: z.enum(["A", "B", "C"]).nullable() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid internal segment" });

  const retailer = await prisma.retailer.update({
    where: { id: req.params.id },
    data: { internalSegment: parsed.data.internalSegment },
    select: { id: true, internalSegment: true, tierId: true },
  });
  res.json({ retailer });
});

// Routing geography is explicit operational data. It is intentionally kept
// separate from shopAddress so the quote engine never parses free text.
router.post("/retailers/:id/delivery-city", async (req, res) => {
  const parsed = z.object({ deliveryCity: verifiedDeliveryCity }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid delivery city" });
  const retailer = await prisma.retailer.update({ where: { id: req.params.id }, data: { deliveryCity: parsed.data.deliveryCity } });
  res.json({ retailer });
});

router.post("/retailers/:id/credit-limit", requireAdminPermission(Permissions.STAFF_MANAGE), async (req, res) => {
  const parsed = z.object({ creditLimit: z.number().min(0) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });

  const retailer = await prisma.retailer.update({
    where: { id: req.params.id },
    data: { creditLimit: parsed.data.creditLimit },
  });
  res.json({ retailer });
});

const overrideSchema = z.object({ variantId: z.string(), price: z.number().min(0) });

router.post("/retailers/:id/price-override", async (req, res) => {
  const parsed = overrideSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });

  const override = await prisma.priceOverride.upsert({
    where: {
      retailerId_variantId: { retailerId: req.params.id, variantId: parsed.data.variantId },
    },
    update: { price: parsed.data.price, rateBasis:"case" },
    create: { retailerId: req.params.id, variantId: parsed.data.variantId, price: parsed.data.price, rateBasis:"case" },
  });
  res.json({ override });
});

router.delete("/retailers/:id/price-override/:variantId", async (req, res) => {
  await prisma.priceOverride
    .delete({
      where: {
        retailerId_variantId: { retailerId: req.params.id, variantId: req.params.variantId },
      },
    })
    .catch(() => null);
  res.json({ ok: true });
});

router.get("/retailers/:id/ledger", async (req, res) => {
  const [retailer, entries, financialSummary, paymentOptions] = await Promise.all([
    prisma.retailer.findUnique({ where: { id: req.params.id } }),
    financialLedgerFor(prisma, req.params.id),
    financialSummaryFor(prisma, req.params.id),
    retailerPaymentInvoicesFor(prisma, req.params.id),
  ]);
  if (!retailer) return res.status(404).json({ error: "Retailer not found" });

  res.json({
    currentBalance: financialSummary?.outstanding ?? Number(retailer.currentBalance),
    creditLimit: financialSummary?.creditLimit ?? Number(retailer.creditLimit),
    overdueAmount: financialSummary?.overdue ?? Number(retailer.overdueAmount),
    ageing: financialSummary?.invoiceAgeing ?? null,
    financialSummary,
    entries,
    invoiceAllocationRequired: paymentOptions.invoiceAllocationRequired,
    openInvoices: paymentOptions.paymentInvoices.map(invoice => ({
      ...invoice,
      outstandingAmount: invoice.outstanding,
    })),
  });
});

/** Force an ageing refresh — normally driven by the scheduled job. */
router.post("/ageing/run", async (_req, res) => {
  const result = await ageAllRetailers();
  res.json(result);
});

const paymentSchema = z.object({
  retailerId: z.string(),
  amount: z.number().positive(),
  idempotencyKey: z.string().trim().min(8).max(100),
  paymentMode: z.string().trim().optional(),
  bankAccount: z.string().trim().optional(),
  reference: z.string().trim().optional(),
  notes: z.string().trim().optional(),
  invoiceScopeId: z.string().trim().min(1).optional(),
  jainAmount: z.number().nonnegative().optional(),
  padamAmount: z.number().nonnegative().optional(),
}).refine(data => {
  if (new Prisma.Decimal(data.amount).decimalPlaces() > 2) return false;
  if (!data.invoiceScopeId) return data.jainAmount === undefined && data.padamAmount === undefined;
  if (data.jainAmount === undefined || data.padamAmount === undefined) return false;
  const jain = new Prisma.Decimal(data.jainAmount);
  const padam = new Prisma.Decimal(data.padamAmount);
  return jain.decimalPlaces() <= 2 && padam.decimalPlaces() <= 2 && jain.plus(padam).eq(data.amount);
});

/**
 * Ops recording money collected offline (cash, cheque, NEFT). Goes through the
 * same settlement path as an in-app payment so both allocate against invoices
 * and re-age the account identically.
 */
router.post(
  "/payments",
  requireAnyAdminPermission(
    Permissions.STAFF_MANAGE,
    Permissions.COLLECTION_CONFIRM,
    Permissions.FINANCIAL_CORRECT
  ),
  async (req, res) => {
  const parsed = paymentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });

  const retailer = await prisma.retailer.findUnique({ where: { id: parsed.data.retailerId } });
  if (!retailer) return res.status(404).json({ error: "Retailer not found" });

  const providerRef = `manual:${parsed.data.idempotencyKey}`;
  const existingPayment = await prisma.payment.findUnique({ where: { providerRef } });
  if (!existingPayment) {
    const summary = await financialSummaryFor(prisma, retailer.id);
    if (summary?.reconciliationRequired) {
      return res.status(409).json({ error: "financial_reconciliation_required" });
    }
    const options = await retailerPaymentInvoicesFor(prisma, retailer.id);
    if (parsed.data.invoiceScopeId) {
      const invoice = options.paymentInvoices.find(row => row.id === parsed.data.invoiceScopeId);
      if (!invoice?.paymentEligible ||
          parsed.data.jainAmount! > invoice.entityBalances.jainTraders ||
          parsed.data.padamAmount! > invoice.entityBalances.padamInternational) {
        return res.status(409).json({ error: "invoice_entity_allocation_invalid" });
      }
    } else if (options.invoiceAllocationRequired) {
      return res.status(409).json({ error: "invoice_entity_allocation_required" });
    }
  }
  const staffId = (req as AdminRequest).staffAuth?.staffId;
  const paymentRef = [
    parsed.data.bankAccount ? `[Bank: ${parsed.data.bankAccount}]` : null,
    parsed.data.reference ? `Ref: ${parsed.data.reference}` : null,
    parsed.data.notes ? `Note: ${parsed.data.notes}` : null,
  ].filter(Boolean).join(" | ") || undefined;

  const payment = await prisma.payment.upsert({
    where: { providerRef },
    update: {},
    create: {
      retailerId: retailer.id,
      amount: parsed.data.amount,
      status: "pending",
      channel: "manual",
      provider: "manual",
      providerRef,
      confirmedMethod: parsed.data.paymentMode || "OFFLINE_RECORDED",
      confirmedReference: paymentRef,
      confirmedByStaffId: staffId || null,
      invoiceScopeId: parsed.data.invoiceScopeId ?? null,
      confirmedJainAmount: parsed.data.jainAmount,
      confirmedPadamAmount: parsed.data.padamAmount,
    },
  });
  if (
    payment.retailerId !== retailer.id ||
    Number(payment.amount) !== parsed.data.amount ||
    (payment.invoiceScopeId ?? null) !== (parsed.data.invoiceScopeId ?? null) ||
    (payment.confirmedJainAmount == null ? null : Number(payment.confirmedJainAmount)) !== (parsed.data.jainAmount ?? null) ||
    (payment.confirmedPadamAmount == null ? null : Number(payment.confirmedPadamAmount)) !== (parsed.data.padamAmount ?? null)
  ) {
    return res.status(409).json({ error: "idempotency_key_conflict" });
  }
  try {
    const settled = await settleSucceededPayment({
      paymentId: payment.id,
      occurredAt: new Date(),
    });
    const updated = await prisma.retailer.findUnique({ where: { id: retailer.id } });
    res.json({ payment: { ...payment, status: "succeeded" }, ...settled, retailer: updated });
  } catch (error) {
    await prisma.payment.updateMany({
      where: { id: payment.id, status: "pending" },
      data: {
        status: "failed",
        failureReason:
          error instanceof PaymentSettlementError ? error.code : "manual_settlement_failed",
      },
    });
    if (error instanceof PaymentSettlementError) {
      return res.status(409).json({ error: error.code });
    }
    throw error;
  }
});

const bulkReassignSchema = z.object({
  retailerIds: z.array(z.string().min(1)).min(1),
  salesRepId: z.string().min(1),
});

router.post("/retailers/bulk-reassign", async (req: AdminRequest, res) => {
  const parsed = bulkReassignSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input", details: parsed.error.flatten() });
  }

  const targetRep = await prisma.salesRep.findUnique({
    where: { id: parsed.data.salesRepId },
  });
  if (!targetRep) {
    return res.status(404).json({ error: "Target salesperson does not exist" });
  }

  const result = await prisma.retailer.updateMany({
    where: { id: { in: parsed.data.retailerIds } },
    data: { salesRepId: parsed.data.salesRepId },
  });

  res.json({
    updatedCount: result.count,
    targetSalesRep: { id: targetRep.id, name: targetRep.name },
    message: `Successfully reassigned ${result.count} retailer(s) to ${targetRep.name}`,
  });
});

// Gap 8: Full Retailer Profile & KYC Master
router.get("/retailers/:id/full-profile", async (req: AdminRequest, res) => {
  try {
    const retailer = await prisma.retailer.findUnique({
      where: { id: req.params.id },
      include: {
        tier: true,
        salesRep: true,
        location: true,
        contacts: true,
        proposal: {
          include: {
            submittedBy: { select: { id: true, name: true, phone: true } },
            reviewedBy: { select: { id: true, name: true } },
            creditVerifiedBy: { select: { id: true, name: true } },
            references: {
              orderBy: { createdAt: "asc" },
              include: {
                existingRetailer: { select: { id: true, name: true, phone: true, deliveryCity: true, status: true } },
              },
            },
          },
        },
        kycCase: {
          include: {
            documents: {
              include: { asset: true },
            },
          },
        },
      },
    });

    if (!retailer) return res.status(404).json({ error: "Retailer not found" });

    res.json({
      retailer: {
        id: retailer.id,
        name: retailer.name,
        groupName: retailer.groupName,
        ownerName: retailer.ownerName,
        shopAddress: retailer.shopAddress,
        addressLine2: retailer.addressLine2,
        beatName: retailer.beatName,
        deliveryCity: retailer.deliveryCity,
        pincode: retailer.pincode,
        tehsil: retailer.tehsil,
        district: retailer.district,
        state: retailer.state,
        phone: retailer.phone,
        telephone: retailer.telephone,
        transporter: retailer.transporter,
        broker: retailer.broker,
        shopDurationYears: retailer.shopDurationYears,
        gstin: retailer.gstin,
        pan: retailer.pan,
        upiId: retailer.upiId,
        grade: retailer.grade,
        buyerCategory: retailer.buyerCategory,
        buyerSubCategory: retailer.buyerSubCategory,
        remark: retailer.remark,
        businessNameHi: retailer.businessNameHi,
        transporterHi: retailer.transporterHi,
        shopAddressHi: retailer.shopAddressHi,
        addressLine2Hi: retailer.addressLine2Hi,
        beatNameHi: retailer.beatNameHi,
        deliveryCityHi: retailer.deliveryCityHi,
        tehsilHi: retailer.tehsilHi,
        districtHi: retailer.districtHi,
        stateHi: retailer.stateHi,
        status: retailer.status,
        internalSegment: retailer.internalSegment,
        tierId: retailer.tierId,
        tierName: retailer.tier.name,
        creditLimit: Number(retailer.creditLimit),
        currentBalance: Number(retailer.currentBalance),
        overdueAmount: Number(retailer.overdueAmount),
        paymentTermDays: retailer.paymentTermDays ?? retailer.tier.paymentTermDays,
        salesRepId: retailer.salesRepId,
        salesRepName: retailer.salesRep?.name ?? null,
        proposal: retailer.proposal
          ? {
              id: retailer.proposal.id,
              submittedAt: retailer.proposal.submittedAt,
              reviewedAt: retailer.proposal.reviewedAt,
              creditVerificationStatus: retailer.proposal.creditVerificationStatus,
              creditVerifiedAt: retailer.proposal.creditVerifiedAt,
              creditVerificationNotes: retailer.proposal.creditVerificationNotes,
              creditVerifiedBy: retailer.proposal.creditVerifiedBy,
              hindiSnapshot: retailer.proposal.hindiSnapshot,
              locationNeedsReview: retailer.proposal.locationNeedsReview,
              references: retailer.proposal.references,
            }
          : null,
        location: retailer.location
          ? {
              latitude: retailer.location.latitude ? Number(retailer.location.latitude) : null,
              longitude: retailer.location.longitude ? Number(retailer.location.longitude) : null,
              accuracyMeters: retailer.location.accuracyMeters ? Number(retailer.location.accuracyMeters) : null,
              status: retailer.location.status,
            }
          : null,
        contacts: retailer.contacts,
        kyc: retailer.kycCase
          ? {
              id: retailer.kycCase.id,
              status: retailer.kycCase.status,
              submittedAt: retailer.kycCase.submittedAt,
              reviewedAt: retailer.kycCase.reviewedAt,
              rejectionReason: retailer.kycCase.rejectionReason,
              documents: retailer.kycCase.documents.map((d) => ({
                id: d.id,
                type: d.type,
                status: d.status,
                rejectionReason: d.rejectionReason,
                url: d.asset?.objectKey || null,
              })),
            }
          : null,
      },
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to load full retailer profile", detail: String(err) });
  }
});

router.put("/retailers/:id/full-profile", async (req: AdminRequest, res) => {
  const parsed = z
    .object({
      name: z.string().trim().min(2).optional(),
      groupName: z.string().trim().nullable().optional(),
      ownerName: z.string().trim().nullable().optional(),
      shopAddress: z.string().trim().min(3).optional(),
      addressLine2: z.string().trim().nullable().optional(),
      beatName: z.string().trim().nullable().optional(),
      deliveryCity: verifiedDeliveryCity.optional(),
      pincode: z.string().trim().nullable().optional(),
      tehsil: z.string().trim().nullable().optional(),
      district: z.string().trim().nullable().optional(),
      state: z.string().trim().nullable().optional(),
      phone: z.string().trim().min(10).max(15).optional(),
      telephone: z.string().trim().nullable().optional(),
      transporter: z.string().trim().nullable().optional(),
      broker: z.string().trim().nullable().optional(),
      gstin: z.string().trim().nullable().optional(),
      pan: z.string().trim().nullable().optional(),
      upiId: z.string().trim().nullable().optional(),
      grade: z.string().trim().nullable().optional(),
      buyerCategory: z.string().trim().nullable().optional(),
      buyerSubCategory: z.string().trim().nullable().optional(),
      remark: z.string().trim().nullable().optional(),
      tierId: z.string().uuid().optional(),
      internalSegment: z.enum(["A", "B", "C"]).nullable().optional(),
      salesRepId: z.string().nullable().optional(),
      paymentTermDays: z.number().int().min(0).max(180).nullable().optional(),
      creditLimit: z.number().finite().nonnegative().optional(),
    })
    .safeParse(req.body);

  if (!parsed.success) return res.status(400).json({ error: "Invalid profile data", details: parsed.error.flatten() });

  try {
    const updated = await prisma.retailer.update({
      where: { id: req.params.id },
      data: {
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.groupName !== undefined ? { groupName: parsed.data.groupName } : {}),
        ...(parsed.data.ownerName !== undefined ? { ownerName: parsed.data.ownerName } : {}),
        ...(parsed.data.shopAddress !== undefined ? { shopAddress: parsed.data.shopAddress } : {}),
        ...(parsed.data.addressLine2 !== undefined ? { addressLine2: parsed.data.addressLine2 } : {}),
        ...(parsed.data.beatName !== undefined ? { beatName: parsed.data.beatName } : {}),
        ...(parsed.data.deliveryCity !== undefined ? { deliveryCity: parsed.data.deliveryCity } : {}),
        ...(parsed.data.pincode !== undefined ? { pincode: parsed.data.pincode } : {}),
        ...(parsed.data.tehsil !== undefined ? { tehsil: parsed.data.tehsil } : {}),
        ...(parsed.data.district !== undefined ? { district: parsed.data.district } : {}),
        ...(parsed.data.state !== undefined ? { state: parsed.data.state } : {}),
        ...(parsed.data.phone !== undefined ? { phone: parsed.data.phone } : {}),
        ...(parsed.data.telephone !== undefined ? { telephone: parsed.data.telephone } : {}),
        ...(parsed.data.transporter !== undefined ? { transporter: parsed.data.transporter } : {}),
        ...(parsed.data.broker !== undefined ? { broker: parsed.data.broker } : {}),
        ...(parsed.data.gstin !== undefined ? { gstin: parsed.data.gstin } : {}),
        ...(parsed.data.pan !== undefined ? { pan: parsed.data.pan } : {}),
        ...(parsed.data.upiId !== undefined ? { upiId: parsed.data.upiId } : {}),
        ...(parsed.data.grade !== undefined ? { grade: parsed.data.grade } : {}),
        ...(parsed.data.buyerCategory !== undefined ? { buyerCategory: parsed.data.buyerCategory } : {}),
        ...(parsed.data.buyerSubCategory !== undefined ? { buyerSubCategory: parsed.data.buyerSubCategory } : {}),
        ...(parsed.data.remark !== undefined ? { remark: parsed.data.remark } : {}),
        ...(parsed.data.tierId !== undefined ? { tierId: parsed.data.tierId } : {}),
        ...(parsed.data.internalSegment !== undefined ? { internalSegment: parsed.data.internalSegment } : {}),
        ...(parsed.data.salesRepId !== undefined ? { salesRepId: parsed.data.salesRepId } : {}),
        ...(parsed.data.paymentTermDays !== undefined ? { paymentTermDays: parsed.data.paymentTermDays } : {}),
        ...(parsed.data.creditLimit !== undefined ? { creditLimit: parsed.data.creditLimit } : {}),
      },
      include: { tier: true, salesRep: true },
    });

    res.json({ ok: true, retailer: updated, message: "Retailer profile updated successfully" });
  } catch (err) {
    res.status(500).json({ error: "Failed to update retailer profile", detail: String(err) });
  }
});

router.post("/retailers/:id/coordinates", async (req: AdminRequest, res) => {
  const parsed = z
    .object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      accuracyMeters: z.number().min(0).optional(),
    })
    .safeParse(req.body);

  if (!parsed.success) return res.status(400).json({ error: "Invalid GPS coordinates" });

  try {
    const location = await prisma.retailerLocation.upsert({
      where: { retailerId: req.params.id },
      update: {
        latitude: parsed.data.latitude,
        longitude: parsed.data.longitude,
        accuracyMeters: parsed.data.accuracyMeters ?? 5.0,
        status: "VERIFIED",
        source: "ADMIN_CORRECTION",
        verifiedAt: new Date(),
        locationVersion: { increment: 1 },
      },
      create: {
        retailerId: req.params.id,
        latitude: parsed.data.latitude,
        longitude: parsed.data.longitude,
        accuracyMeters: parsed.data.accuracyMeters ?? 5.0,
        status: "VERIFIED",
        source: "ADMIN_CORRECTION",
        verifiedAt: new Date(),
      },
    });

    res.json({ ok: true, location, message: "GPS coordinates updated successfully" });
  } catch (err) {
    res.status(500).json({ error: "Failed to update coordinates", detail: String(err) });
  }
});

router.post("/retailers/:id/kyc-decision", async (req: AdminRequest, res) => {
  const parsed = z
    .object({
      decision: z.enum(["approve", "reject"]),
      reason: z.string().trim().min(3),
    })
    .safeParse(req.body);

  if (!parsed.success) return res.status(400).json({ error: "Invalid KYC decision input" });

  try {
    const kycCase = await prisma.kycCase.findUnique({
      where: { retailerId: req.params.id },
    });

    if (!kycCase) return res.status(404).json({ error: "No KYC case found for this retailer" });

    const newStatus = parsed.data.decision === "approve" ? "approved" : "rejected";

    const updatedCase = await prisma.$transaction(async tx => {
      if (parsed.data.decision === "approve") {
        const [retailer] = await tx.$queryRaw<{ deliveryCity: string | null }[]>`
          SELECT "deliveryCity" FROM "Retailer" WHERE id = ${req.params.id} FOR UPDATE
        `;
        if (!verifiedDeliveryCity.safeParse(retailer?.deliveryCity).success) return null;
      }
      const result = await tx.kycCase.update({
        where: { id: kycCase.id },
        data: {
          status: newStatus,
          reviewedAt: new Date(),
          rejectionReason: newStatus === "rejected" ? parsed.data.reason : null,
        },
      });
      await tx.retailer.update({
        where: { id: req.params.id },
        data: { status: parsed.data.decision === "approve" ? "active" : "pending_kyc" },
      });
      return result;
    });
    if (!updatedCase) return res.status(409).json({ error: "retailer_delivery_city_required", details: { retailerId: req.params.id } });

    res.json({ ok: true, kycCase: updatedCase, message: `KYC ${newStatus} successfully` });
  } catch (err) {
    res.status(500).json({ error: "Failed to process KYC decision", detail: String(err) });
  }
});

export default router;

