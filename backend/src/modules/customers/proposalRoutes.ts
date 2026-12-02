import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { asyncRoute } from "../../platform/http/asyncRoute";
import { publicMediaUrl } from "../../lib/media";
import { groupCatalog } from "../catalog/catalogGrouping";
import { requirePermission, requireAnyPermission, type StaffAuthedRequest } from "../identity/permissions";
import { Permissions } from "../identity/roleCatalog";
import { ScopeError, ScopeResolver, scopeResolver as defaultScopeResolver } from "../org/scope";
import {
  ProposalError,
  RetailerProposalService,
  defaultRetailerProposalService,
} from "./retailerProposalService";

function sendProposalError(error: unknown, res: any, next: any) {
  if (error instanceof ProposalError) {
    return res.status(error.status).json({ error: error.code, details: error.details });
  }
  return next(error);
}

const INDIAN_PIN_RE = /^\d{6}$/;
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const UPI_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,255}@[A-Za-z][A-Za-z0-9.-]{1,63}$/;

function optionalPattern(pattern: RegExp, message: string) {
  return z.string().trim().refine((value) => !value || pattern.test(value), { message }).optional();
}

const imageMimeTypeSchema = z
  .string()
  .trim()
  .transform((val) => (val.toLowerCase() === "image/jpg" ? "image/jpeg" : val.toLowerCase()))
  .pipe(z.enum(["image/jpeg", "image/png", "image/webp"]));

const referenceItemSchema = z.object({
  existingRetailerId: z.string().trim().min(1).nullable().optional(),
  retailerName: z.string().trim().min(2).max(160),
  ownerName: z.string().trim().max(120).nullable().optional(),
  phone: z.string().trim().max(20).nullable().optional(),
  shopAddress: z.string().trim().max(400).nullable().optional(),
  city: z.string().trim().min(2).max(120),
  isExistingCustomer: z.boolean().optional(),
  notes: z.string().trim().max(400).nullable().optional(),
});

const submitSchema = z.object({
  businessName: z.string().trim().min(2).max(160),
  groupName: z.string().trim().min(2).max(160),
  ownerName: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(10).max(20),
  telephone: z.string().trim().max(20).optional(),
  transporter: z.string().trim().min(2).max(160),
  broker: z.string().trim().max(160).optional(),
  shopAddress: z.string().trim().min(4).max(400),
  addressLine2: z.string().trim().max(240).optional(),
  beatName: z.string().trim().max(160).optional(),
  pinCode: z.string().trim().regex(INDIAN_PIN_RE, "pin_code_invalid"),
  tehsil: z.string().trim().min(2).max(120),
  district: z.string().trim().min(2).max(120),
  state: z.string().trim().min(2).max(120),
  deliveryCity: z.string().trim().min(2).max(120),
  shopDurationYears: z.number().int().min(0).max(200),
  gstin: z.string().trim().toUpperCase().refine((value) => !value || GSTIN_RE.test(value), { message: "gstin_invalid" }).optional(),
  aadhaarNumber: z.string().trim().min(12).max(16),
  aadhaarPhoto: z.object({
    contentType: imageMimeTypeSchema,
    bodyBase64: z.string().min(4).max(14_000_000),
    checksum: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }),
  aadhaarPhotoBack: z.object({
    contentType: imageMimeTypeSchema,
    bodyBase64: z.string().min(4).max(14_000_000),
    checksum: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }),
  paymentTerms: z.string().trim().min(2).max(120),
  proposedCreditLimit: z.number().finite().min(0).max(100_000_000).optional(),
  grade: z.string().trim().min(1).max(60),
  buyerCategory: z.string().trim().min(2).max(120),
  buyerSubCategory: z.string().trim().max(120).optional(),
  remark: z.string().trim().max(1000).optional(),
  upiId: optionalPattern(UPI_ID_RE, "upi_id_invalid"),
  businessNameHi: z.string().trim().max(240).optional(),
  transporterHi: z.string().trim().max(240).optional(),
  shopAddressHi: z.string().trim().max(500).optional(),
  addressLine2Hi: z.string().trim().max(320).optional(),
  beatNameHi: z.string().trim().max(240).optional(),
  deliveryCityHi: z.string().trim().max(180).optional(),
  tehsilHi: z.string().trim().max(180).optional(),
  districtHi: z.string().trim().max(180).optional(),
  stateHi: z.string().trim().max(180).optional(),
  customLocationUsed: z.boolean().optional(),
  references: z.array(referenceItemSchema).min(3).max(20),
  latitude: z.number().finite().min(-90).max(90).optional(),
  longitude: z.number().finite().min(-180).max(180).optional(),
  accuracyMeters: z.number().finite().positive().optional(),
  proposedTierId: z.string().uuid().optional(),
  notes: z.string().trim().max(1000).optional(),
});

/** What a salesperson can do: put a store forward and watch what happens to it. */
export function createRetailerProposalRouter(options: {
  authenticate: RequestHandler;
  service?: RetailerProposalService;
}) {
  const service = options.service ?? defaultRetailerProposalService;
  const router = Router();
  router.use("/retailer-proposals", options.authenticate);
  router.use("/retailer-proposal-order-intents", options.authenticate);

  const proposalOrderPermission = [
    requirePermission(Permissions.RETAILER_PROPOSE),
    requirePermission(Permissions.ORDER_CREATE_FOR_RETAILER),
  ];

  router.get(
    "/retailer-proposals/form-metadata",
    requirePermission(Permissions.RETAILER_PROPOSE),
    asyncRoute(async (_req: StaffAuthedRequest, res, next) => {
      try {
        res.json(await service.getFormMetadata());
      } catch (error) {
        sendProposalError(error, res, next);
      }
    })
  );

  router.get(
    "/retailer-proposals/pincode/:pin",
    requirePermission(Permissions.RETAILER_PROPOSE),
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      if (!INDIAN_PIN_RE.test(req.params.pin.trim())) {
        return res.status(400).json({ error: "pin_code_invalid" });
      }
      try {
        const result = await service.lookupPin(req.params.pin.trim());
        res.json({ location: result });
      } catch (error) {
        sendProposalError(error, res, next);
      }
    })
  );

  router.post(
    "/retailer-proposals/translate-hindi",
    requirePermission(Permissions.RETAILER_PROPOSE),
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      try {
        const result = await service.translateHindiPreview(req.body ?? {});
        res.json(result);
      } catch (error) {
        sendProposalError(error, res, next);
      }
    })
  );

  router.get(
    "/retailer-proposals/city-retailers",
    requirePermission(Permissions.RETAILER_PROPOSE),
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      const city = typeof req.query.city === "string" ? req.query.city.trim() : "";
      if (!city || city.length < 2) {
        return res.json({ city, retailers: [], cityRetailerCount: 0 });
      }
      try {
        res.json(
          await service.listSameCityRetailers({
            city,
            query: typeof req.query.q === "string" ? req.query.q : undefined,
          })
        );
      } catch (error) {
        sendProposalError(error, res, next);
      }
    })
  );

  router.get(
    "/retailer-proposals",
    requirePermission(Permissions.RETAILER_PROPOSE),
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      try {
        res.json({ proposals: await service.listForSalesperson(req.staffAuth!.staffId) });
      } catch (error) {
        sendProposalError(error, res, next);
      }
    })
  );

  router.post(
    "/retailer-proposals",
    requirePermission(Permissions.RETAILER_PROPOSE),
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      const parsed = submitSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "invalid_input", details: parsed.error.flatten() });
      }
      try {
        const proposal = await service.submit({
          ...parsed.data,
          submittedByStaffId: req.staffAuth!.staffId,
        });
        res.status(201).json({ proposal });
      } catch (error) {
        sendProposalError(error, res, next);
      }
    })
  );

  router.get(
    "/retailer-proposals/:id/catalog",
    ...proposalOrderPermission,
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      try {
        const result = await service.proposalDemandCatalog({
          proposalId: req.params.id,
          salespersonId: req.staffAuth!.staffId,
        });
        const catalog = result.catalog.map((product: any) => ({
          ...product,
          imageUrl: publicMediaUrl(req, product.imageUrl),
          variants: product.variants.map((variant: any) => ({
            ...variant,
            imageUrl: publicMediaUrl(req, variant.imageUrl),
          })),
        }));
        res.json({ catalog, groups: groupCatalog(catalog), categories: result.categories });
      } catch (error) {
        sendProposalError(error, res, next);
      }
    })
  );

  router.post(
    "/retailer-proposals/:id/order-intents",
    ...proposalOrderPermission,
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      const idempotencyKey = req.header("idempotency-key")?.trim();
      if (!idempotencyKey || idempotencyKey.length > 120) {
        return res.status(400).json({ error: "idempotency_key_required" });
      }
      const parsed = z.object({
        items: z.array(z.object({ variantId: z.string().min(1), qty: z.number().int().positive() })).min(1).max(200),
      }).safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "invalid_order_items", details: parsed.error.flatten() });
      try {
        const intent = await service.punchOrderIntent({
          proposalId: req.params.id,
          salespersonId: req.staffAuth!.staffId,
          idempotencyKey,
          items: parsed.data.items,
        });
        res.status(201).json({ intent });
      } catch (error) {
        sendProposalError(error, res, next);
      }
    })
  );

  router.post(
    "/retailer-proposals/:id/withdraw",
    requirePermission(Permissions.RETAILER_PROPOSE),
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      try {
        res.json({
          proposal: await service.withdraw({
            proposalId: req.params.id,
            salespersonId: req.staffAuth!.staffId,
          }),
        });
      } catch (error) {
        sendProposalError(error, res, next);
      }
    })
  );

  router.get(
    "/retailer-proposal-order-intents/:id",
    ...proposalOrderPermission,
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      try {
        res.json({ intent: await service.orderIntentForSalesperson({
          intentId: req.params.id,
          salespersonId: req.staffAuth!.staffId,
        }) });
      } catch (error) {
        sendProposalError(error, res, next);
      }
    })
  );

  router.post(
    "/retailer-proposal-order-intents/:id/convert",
    ...proposalOrderPermission,
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      const parsed = z.object({
        commercial: z.object({ quoteId: z.string().min(1), revision: z.number().int().positive() }).optional(),
        dispatchDate: z.string().trim().optional(),
        transportName: z.string().trim().max(100).optional(),
        remarks: z.string().trim().max(500).optional(),
      }).safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: "invalid_order_conversion", details: parsed.error.flatten() });
      try {
        const result = await service.convertOrderIntent({
          intentId: req.params.id,
          salespersonId: req.staffAuth!.staffId,
          commercial: parsed.data.commercial,
          delivery: { dispatchDate: parsed.data.dispatchDate, transportName: parsed.data.transportName, remarks: parsed.data.remarks },
        });
        res.status(201).json({
          order: result.order,
          creditDecision: "decision" in result ? result.decision : null,
          approvalRequest: "approvalRequest" in result ? result.approvalRequest ?? null : null,
          dispatchAuthorization: "dispatchAuthorization" in result ? result.dispatchAuthorization ?? null : null,
          alreadyConverted: result.alreadyConverted ?? false,
        });
      } catch (error) {
        sendProposalError(error, res, next);
      }
    })
  );

  return router;
}

/**
 * The review side. The permission this needs is deliberately not held by any
 * field role, so admitting a store to the customer master can never be done by
 * the person who proposed it.
 */
export function createRetailerProposalAdminRouter(options: {
  authenticate: RequestHandler;
  service?: RetailerProposalService;
  scopes?: ScopeResolver;
}) {
  const service = options.service ?? defaultRetailerProposalService;
  const scopes = options.scopes ?? defaultScopeResolver;
  const router = Router();
  router.use("/retailer-proposals", options.authenticate);

  const scopeOf = async (req: StaffAuthedRequest, narrowTo?: string | null) => {
    if (
      req.staffAuth?.permissions.includes(Permissions.ORDER_WAREHOUSE_PROCESS) ||
      req.staffAuth?.permissions.includes(Permissions.ORG_VIEW_ALL) ||
      req.staffAuth?.permissions.includes(Permissions.STAFF_MANAGE)
    ) {
      if (narrowTo) return [narrowTo];
      return null;
    }
    return (await scopes.resolveFor(req.staffAuth!, narrowTo)).staffIds;
  };

  const sendError = (error: unknown, res: any, next: any) => {
    if (error instanceof ScopeError) return res.status(error.status).json({ error: error.code });
    return sendProposalError(error, res, next);
  };

  router.get(
    "/retailer-proposals/form-metadata",
    requireAnyPermission(
      Permissions.RETAILER_PROPOSAL_REVIEW,
      Permissions.ORDER_WAREHOUSE_PROCESS,
      Permissions.STAFF_MANAGE,
      Permissions.CREDIT_RATING_CONFIRM,
      Permissions.CREDIT_BLOCK,
      Permissions.KYC_REVIEW
    ),
    asyncRoute(async (_req: StaffAuthedRequest, res, next) => {
      try {
        res.json(await service.getFormMetadata());
      } catch (error) {
        sendError(error, res, next);
      }
    })
  );

  router.get(
    "/retailer-proposals/pincode/:pin",
    requireAnyPermission(
      Permissions.RETAILER_PROPOSAL_REVIEW,
      Permissions.ORDER_WAREHOUSE_PROCESS,
      Permissions.STAFF_MANAGE
    ),
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      if (!INDIAN_PIN_RE.test(req.params.pin.trim())) {
        return res.status(400).json({ error: "pin_code_invalid" });
      }
      try {
        res.json({ location: await service.lookupPin(req.params.pin.trim()) });
      } catch (error) {
        sendError(error, res, next);
      }
    })
  );

  router.get(
    "/credit/new-retailer-reviews",
    options.authenticate,
    requireAnyPermission(
      Permissions.CREDIT_RATING_CONFIRM,
      Permissions.CREDIT_BLOCK,
      Permissions.KYC_REVIEW,
      Permissions.KYC_VIEW,
      Permissions.STAFF_MANAGE
    ),
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      try {
        const raw = await service.listForReview({
          status: typeof req.query.status === "string" && req.query.status ? req.query.status : undefined,
          scopeStaffIds: null,
        });
        const proposals = raw.map((item: any) => ({
          ...item,
          aadhaarPhoto: item.aadhaarPhoto?.available
            ? { ...item.aadhaarPhoto, signedUrl: `/admin/credit/new-retailer-reviews/${item.id}/aadhaar-photo/front` }
            : item.aadhaarPhoto,
          aadhaarPhotoBack: item.aadhaarPhotoBack?.available
            ? { ...item.aadhaarPhotoBack, signedUrl: `/admin/credit/new-retailer-reviews/${item.id}/aadhaar-photo/back` }
            : item.aadhaarPhotoBack,
        }));
        res.json({ proposals });
      } catch (error) {
        sendError(error, res, next);
      }
    })
  );

  router.get(
    "/credit/new-retailer-reviews/:id/aadhaar-photo/:side",
    options.authenticate,
    requireAnyPermission(
      Permissions.CREDIT_RATING_CONFIRM,
      Permissions.CREDIT_BLOCK,
      Permissions.KYC_REVIEW,
      Permissions.KYC_VIEW,
      Permissions.STAFF_MANAGE
    ),
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      const side = req.params.side === "back" ? "back" : req.params.side === "front" ? "front" : null;
      if (!side) return res.status(400).json({ error: "invalid_photo_side" });
      try {
        const photo = await service.getAadhaarPhoto({
          proposalId: req.params.id,
          side,
          scopeStaffIds: null,
        });
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        res.setHeader("Cache-Control", "private, max-age=300");
        res.setHeader("Content-Type", photo.contentType);
        res.send(photo.buffer);
      } catch (error) {
        sendError(error, res, next);
      }
    })
  );

  router.post(
    "/credit/new-retailer-reviews/:id/verify",
    options.authenticate,
    requireAnyPermission(
      Permissions.CREDIT_RATING_CONFIRM,
      Permissions.CREDIT_BLOCK,
      Permissions.KYC_REVIEW,
      Permissions.STAFF_MANAGE
    ),
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      const parsed = z
        .object({
          status: z.enum(["pending", "verified", "flagged"]),
          notes: z.string().trim().max(500).optional(),
        })
        .safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: "invalid_input" });
      try {
        const proposal = await service.verifyCreditReferences({
          proposalId: req.params.id,
          actorStaffId: req.staffAuth!.staffId,
          status: parsed.data.status,
          notes: parsed.data.notes,
        });
        res.json({ proposal });
      } catch (error) {
        sendError(error, res, next);
      }
    })
  );

  router.get(
    "/retailer-proposals",
    requireAnyPermission(Permissions.RETAILER_PROPOSAL_REVIEW, Permissions.ORDER_WAREHOUSE_PROCESS, Permissions.STAFF_MANAGE),
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      try {
        const narrowTo =
          typeof req.query.salespersonId === "string" && req.query.salespersonId.trim()
            ? req.query.salespersonId.trim()
            : null;
        void service.convertAllPendingApprovedIntents().catch(() => undefined);
        res.json({
          proposals: await service.listForReview({
            status: typeof req.query.status === "string" ? req.query.status : undefined,
            scopeStaffIds: await scopeOf(req, narrowTo),
          }),
        });
      } catch (error) {
        sendError(error, res, next);
      }
    })
  );

  router.post(
    "/retailer-proposals/convert-pending",
    requireAnyPermission(Permissions.RETAILER_PROPOSAL_REVIEW, Permissions.ORDER_WAREHOUSE_PROCESS, Permissions.STAFF_MANAGE),
    asyncRoute(async (_req: StaffAuthedRequest, res, next) => {
      try {
        const results = await service.convertAllPendingApprovedIntents();
        res.json({ ok: true, results });
      } catch (error) {
        sendError(error, res, next);
      }
    })
  );

  router.get(
    "/retailer-proposals/:id/aadhaar-photo/:side",
    requireAnyPermission(Permissions.RETAILER_PROPOSAL_REVIEW, Permissions.ORDER_WAREHOUSE_PROCESS, Permissions.STAFF_MANAGE),
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      const side = req.params.side === "back" ? "back" : req.params.side === "front" ? "front" : null;
      if (!side) return res.status(400).json({ error: "invalid_photo_side" });
      try {
        const photo = await service.getAadhaarPhoto({
          proposalId: req.params.id,
          side,
          scopeStaffIds: await scopeOf(req),
        });
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        res.setHeader("Cache-Control", "private, max-age=300");
        res.type(photo.contentType).send(photo.buffer);
      } catch (error) {
        sendError(error, res, next);
      }
    })
  );

  router.post(
    "/retailer-proposals/:id/approve",
    requireAnyPermission(Permissions.RETAILER_PROPOSAL_REVIEW, Permissions.ORDER_WAREHOUSE_PROCESS, Permissions.STAFF_MANAGE),
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      const parsed = z.object({
        tierId: z.string().uuid().optional(),
        verifiedDeliveryCity: z.string().trim().min(2).max(120).optional(),
      }).safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: "invalid_input" });
      try {
        res.json(
          await service.approve({
            proposalId: req.params.id,
            reviewerStaffId: req.staffAuth!.staffId,
            tierId: parsed.data.tierId,
            verifiedDeliveryCity: parsed.data.verifiedDeliveryCity,
            scopeStaffIds: await scopeOf(req),
          })
        );
      } catch (error) {
        sendError(error, res, next);
      }
    })
  );

  router.post(
    "/retailer-proposals/:id/reject",
    requireAnyPermission(Permissions.RETAILER_PROPOSAL_REVIEW, Permissions.ORDER_WAREHOUSE_PROCESS, Permissions.STAFF_MANAGE),
    asyncRoute(async (req: StaffAuthedRequest, res, next) => {
      const parsed = z.object({ reason: z.string().trim().min(3).max(500) }).safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "rejection_reason_required" });
      try {
        res.json({
          proposal: await service.reject({
            proposalId: req.params.id,
            reviewerStaffId: req.staffAuth!.staffId,
            reason: parsed.data.reason,
            scopeStaffIds: await scopeOf(req),
          }),
        });
      } catch (error) {
        sendError(error, res, next);
      }
    })
  );

  return router;
}
