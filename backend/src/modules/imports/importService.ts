import { Prisma, type PrismaClient } from "@prisma/client";
import { prisma as defaultPrisma } from "../../lib/prisma";
import { normalizeIndianPhone } from "../identity/otpService";
import { HierarchyService } from "../org/hierarchyService";
import { nextQuarterlyCheckpoint } from "../credit/reviewSchedule";
import { upsertInventorySnapshot } from "../inventory/inventoryService";
import { IMPORT_DEFINITIONS, IMPORT_TYPES, type ImportMode, type ImportType } from "./importDefinitions";
import { MAX_IMPORT_BYTES, MAX_IMPORT_ROWS, parseImportFile, rowsToCsv, type RawImportRow } from "./importParser";
import { CommercialStatusCode } from "@prisma/client";
import { recordCommercialStatusEvent } from "../commercialStatus/statusService";
import { validateDraftPack } from "../catalog/draftPack";
import { resolveTierPrice } from "../catalog/cataloguePricing";
import { CatalogueSkuError, saveCatalogueSku, type CatalogueSkuInput } from "../catalog/saveCatalogueSku";

type Db = PrismaClient | Prisma.TransactionClient;
type JsonObject = Record<string, unknown>;

export type PreparedRow = {
  rowNumber: number;
  values: Record<string, string>;
  errors: string[];
  warnings: string[];
  action: "create" | "update" | "blocked";
  match?: { id: string; label: string };
  resolved?: JsonObject;
};

export class ImportServiceError extends Error {
  constructor(public readonly code: string, public readonly status = 400, public readonly details?: unknown) {
    super(code);
  }
}

const importTypeSet = new Set<string>(IMPORT_TYPES);

export function isImportType(value: unknown): value is ImportType {
  return typeof value === "string" && importTypeSet.has(value);
}

export function allowedModes(type: ImportType): ImportMode[] {
  return type === "assignments" || type === "sap_mappings"
    ? ["upsert"]
    : ["upsert", "create_only", "update_only"];
}

function text(values: Record<string, string>, key: string) {
  return values[key]?.trim() ?? "";
}

function numberValue(values: Record<string, string>, key: string) {
  const raw = text(values, key).replace(/[₹,\s]/g, "");
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function dateValue(values: Record<string, string>, key: string) {
  const raw = text(values, key);
  if (!raw) return new Date();
  const value = new Date(raw);
  return Number.isNaN(value.getTime()) ? null : value;
}

function lower(value: string) {
  return value.trim().toLowerCase();
}

function canonicalPhoneOrNull(value: string): string | null {
  try { return normalizeIndianPhone(value); } catch { return null; }
}

function withMode(row: PreparedRow, mode: ImportMode) {
  if (row.action === "blocked") return;
  if (mode === "create_only" && row.action === "update") row.errors.push("A matching record already exists (create-only mode).");
  if (mode === "update_only" && row.action === "create") row.errors.push("No matching record exists (update-only mode).");
  if (row.errors.length) row.action = "blocked";
}

function resultRow(row: RawImportRow): PreparedRow {
  return { rowNumber: row.rowNumber, values: row.values, errors: [], warnings: [], action: "create" };
}

async function context(db: Db) {
  const [tiers, retailers, staff, products, inventory, prices] = await Promise.all([
    db.tier.findMany({ select: { id: true, name: true } }),
    db.retailer.findMany({ select: { id: true, name: true, phone: true, salesRepId: true, sapCustomerId: true } }),
    db.staffUser.findMany({ select: { id: true, name: true, employeeRef: true, phone: true, email: true, salesRepId: true } }),
    db.product.findMany({ include: { variants: true }, orderBy: { createdAt: "asc" } }),
    db.inventorySnapshot.findMany({ select: { id: true, productId: true, variantId: true, sapMaterialId: true, warehouseCode: true } }),
    db.priceList.findMany({ select: { id: true, tierId: true, variantId: true } }),
  ]);
  return { tiers, retailers, staff, products, inventory, prices };
}

function productMatch(ctx: Awaited<ReturnType<typeof context>>, name: string, unitSize: string, options: { sapMaterialId?: string; unitsPerCase?: number | null; variantId?: string } = {}) {
  const product = options.sapMaterialId
    ? ctx.products.find((item) => item.sapMaterialId && lower(item.sapMaterialId) === lower(options.sapMaterialId!))
    : ctx.products.find((item) => lower(item.name) === lower(name));
  if (!product) return null;
  const matches = product.variants.filter((item) => lower(item.unitSize) === lower(unitSize) && (options.unitsPerCase == null || item.unitsPerCase === options.unitsPerCase));
  const variant = options.variantId ? matches.find((item) => item.id === options.variantId) : matches[0];
  return { product, variant, ambiguous: !options.variantId && matches.length > 1 };
}

function addRequired(row: PreparedRow, keys: string[]) {
  for (const key of keys) if (!text(row.values, key)) row.errors.push(`${key} is required.`);
}

export async function validateRows(db: Db, type: ImportType, rawRows: RawImportRow[], mode: ImportMode, ownedVariantIds = new Set<string>()) {
  const ctx = await context(db);
  const prepared = rawRows.map(resultRow);
  const employeeRefsInFile = new Set(rawRows.map((row) => lower(text(row.values, "employee_ref"))).filter(Boolean));
  const seen = new Set<string>();
  const materialOwners = new Map<string, string>();

  for (const row of prepared) {
    const values = row.values;
    switch (type) {
      case "retailers": {
        addRequired(row, IMPORT_DEFINITIONS[type].required);
        let phone = "";
        try { phone = normalizeIndianPhone(text(values, "phone")); } catch { row.errors.push("phone must be a valid Indian phone number."); }
        if (phone && seen.has(phone)) row.errors.push("Duplicate phone in this file.");
        if (phone) seen.add(phone);
        const tier = ctx.tiers.find((item) => lower(item.name) === lower(text(values, "tier")));
        if (!tier && text(values, "tier")) row.errors.push("tier does not match an existing Gagan tier.");
        const salesperson = text(values, "salesperson_employee_ref")
          ? ctx.staff.find((item) => lower(item.employeeRef ?? "") === lower(text(values, "salesperson_employee_ref")))
          : null;
        if (text(values, "salesperson_employee_ref") && !salesperson?.salesRepId) row.errors.push("salesperson_employee_ref must match an existing salesperson.");
        const creditLimit = text(values, "credit_limit") ? numberValue(values, "credit_limit") : 0;
        if (creditLimit === null || creditLimit < 0) row.errors.push("credit_limit must be a non-negative number.");
        const matches = phone ? ctx.retailers.filter((item) => canonicalPhoneOrNull(item.phone) === phone) : [];
        if (matches.length > 1) row.errors.push("Multiple retailer records share this phone after normalization.");
        const existing = matches.length === 1 ? matches[0] : null;
        const deliveryCity = text(values, "delivery_city");
        if ((!existing || deliveryCity) && (deliveryCity.length < 2 || deliveryCity.length > 120)) {
          row.errors.push("delivery_city must be the verified city of the shop address.");
        }
        row.action = existing ? "update" : "create";
        if (existing) row.match = { id: existing.id, label: existing.name };
        row.resolved = { phone, tierId: tier?.id, salesRepId: salesperson?.salesRepId ?? null, existingId: existing?.id ?? null };
        break;
      }
      case "products": {
        if (text(values, "brand")) {
          addRequired(row, ["product_name", "brand", "product_group", "category", "pack_size", "unit", "units_per_case", "outer_pack", "purchase_rate", "purchase_rate_basis", "list_rate", "selling_rate_basis", "gst_percent", "opening_stock", "billing_rule", "active"]);
          const basis = (value: string) => ["case", "quintal"].includes(lower(value));
          if (text(values, "purchase_rate_basis") && !basis(text(values, "purchase_rate_basis"))) row.errors.push("purchase_rate_basis must be case or quintal.");
          if (text(values, "selling_rate_basis") && !basis(text(values, "selling_rate_basis"))) row.errors.push("selling_rate_basis must be case or quintal.");
          if (text(values, "outer_pack") && !["bag", "box"].includes(lower(text(values, "outer_pack")))) row.errors.push("outer_pack must be Bag or Box.");
          if (text(values, "billing_rule") && !["LAXMI_TOOR", "INSTANT_MIX", "OTHER"].includes(text(values, "billing_rule"))) row.errors.push("billing_rule must be an approved routing class.");
          const bagEquivalent = numberValue(values, "routing_bag_equivalent");
          if (text(values, "billing_rule") === "OTHER" && lower(text(values, "outer_pack")) === "box" &&
              (bagEquivalent === null || bagEquivalent <= 0)) {
            row.errors.push("routing_bag_equivalent is required for other products sold in boxes.");
          }
          const listRate = numberValue(values, "list_rate");
          const tiers = ctx.tiers.map((tier) => {
            const column = `${tier.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_")}_price`;
            const discountColumn = `${tier.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_")}_discount`;
            const price = text(values, column) ? numberValue(values, column) : null;
            const discount = text(values, discountColumn) ? numberValue(values, discountColumn) : null;
            if (price == null && discount == null) row.errors.push(`${column} is required.`);
            if (listRate != null && price != null && discount != null && !resolveTierPrice(listRate, price, discount).ok) row.errors.push(`${column} does not match ${discountColumn}.`);
            return { tierId: tier.id, price, discountPercent: discount };
          });
          for (const key of ["purchase_rate", "list_rate", "gst_percent", "units_per_case", "opening_stock"]) {
            if (text(values, key) && numberValue(values, key) == null) row.errors.push(`${key} must be a number.`);
          }
          const activeText = lower(text(values, "active"));
          if (text(values, "active") && !["true", "false", "yes", "no", "1", "0", "active", "inactive"].includes(activeText)) row.errors.push("active must be true or false.");
          if (text(values, "image_url")) {
            try { const url = new URL(text(values, "image_url")); if (!/^https?:$/.test(url.protocol)) throw new Error(); } catch { row.errors.push("image_url must be an http(s) URL."); }
          }
          row.action = text(values, "variant_id") ? "update" : "create";
          if (!row.errors.length && listRate != null) {
            row.resolved = { catalogueSku: {
              productName: text(values, "product_name"),
              brandName: text(values, "brand"),
              groupName: text(values, "product_group"),
              category: text(values, "category"),
              imageUrl: text(values, "image_url") || null,
              packSize: text(values, "pack_size"),
              unit: text(values, "unit"),
              unitsPerCase: numberValue(values, "units_per_case"),
              outerPack: lower(text(values, "outer_pack")) === "box" ? "Box" : "Bag",
              purchaseRate: numberValue(values, "purchase_rate"),
              purchaseRateBasis: lower(text(values, "purchase_rate_basis")),
              listRate,
              sellingRateBasis: lower(text(values, "selling_rate_basis")),
              tiers,
              gstPercent: numberValue(values, "gst_percent"),
              routingClass: text(values, "billing_rule"),
              routingBagEquivalent: text(values, "routing_bag_equivalent") ? numberValue(values, "routing_bag_equivalent") : null,
              openingStockCases: numberValue(values, "opening_stock"),
              warehouseCode: text(values, "warehouse_code") || "WH-001",
              active: ["true", "yes", "1", "active"].includes(activeText),
              productId: text(values, "product_id") || null,
              variantId: text(values, "variant_id") || null,
            } };
          }
          break;
        }
        addRequired(row, IMPORT_DEFINITIONS[type].required);
        const unitsPerCase = numberValue(values, "units_per_case");
        const unitWeightKg = numberValue(values, "unit_weight_kg");
        const pack = validateDraftPack({ unitSize: text(values, "unit_size"), unit: text(values, "unit"), unitsPerCase: unitsPerCase ?? 0, unitWeightKg: unitWeightKg ?? 0 });
        row.errors.push(...pack.errors);
        if (pack.countOnly && !pack.errors.length) row.warnings.push("Count-only pack remains draft-only; no piece conversion or activation is inferred.");
        const identity = `product:${lower(text(values, "product_name"))}|${lower(text(values, "unit_size"))}|${unitsPerCase}`;
        if (seen.has(identity)) row.errors.push("Duplicate product pack in this file.");
        seen.add(identity);
        if (text(values, "image_url")) {
          try { const url = new URL(text(values, "image_url")); if (!/^https?:$/.test(url.protocol)) throw new Error(); } catch { row.errors.push("image_url must be an http(s) URL."); }
        }
        const productId = text(values, "product_id");
        const variantId = text(values, "variant_id");
        const named = ctx.products.filter((item) => lower(item.name) === lower(text(values, "product_name")));
        const product = productId ? ctx.products.find((item) => item.id === productId) : variantId ? ctx.products.find((item) => item.variants.some((variant) => variant.id === variantId)) : named[0];
        const matchingVariants = product?.variants.filter((item) => lower(item.unitSize) === lower(text(values, "unit_size")) && item.unitsPerCase === unitsPerCase) ?? [];
        const variant = variantId ? product?.variants.find((item) => item.id === variantId) : matchingVariants[0];
        const ownedProduct = product?.variants.some((item) => ownedVariantIds.has(item.id)) ?? false;
        const materialId = lower(text(values, "sap_material_id"));
        if (materialId && ctx.products.some((item) => lower(item.sapMaterialId ?? "") === materialId && item.id !== product?.id)) row.errors.push("sap_material_id belongs to another product.");
        if (materialId && materialOwners.has(materialId) && materialOwners.get(materialId) !== lower(text(values, "product_name"))) row.errors.push("sap_material_id appears under multiple products in this file.");
        if (materialId) materialOwners.set(materialId, lower(text(values, "product_name")));
        if (named.length > 1 && !productId && !variantId) row.errors.push("Ambiguous product name; supply product_id.");
        if (matchingVariants.length > 1 && !variantId) row.errors.push("Ambiguous existing pack; supply variant_id.");
        if (productId && !product) row.errors.push("product_id does not match an existing product.");
        if (variantId && !variant) row.errors.push("variant_id does not match an existing variant.");
        if (product && lower(product.name) !== lower(text(values, "product_name"))) row.errors.push("product_name does not match product_id.");
        if (variant?.catalogStatus !== undefined && variant.catalogStatus !== "pending_review") row.errors.push("Existing active catalogue rows cannot be edited by import.");
        if (product && !productId && !variantId && ["active", "published"].includes(product.catalogStatus) && !ownedProduct) row.errors.push("Supply product_id for an existing active product.");
        if (product && !productId && !variantId && product.catalogStatus === "pending_review" && !ownedProduct) row.errors.push("Supply product_id for an existing draft product.");
        if (variant && !variantId) row.errors.push("Supply variant_id to update an existing draft pack.");
        row.action = variant ? "update" : "create";
        if (variant && product) row.match = { id: variant.id, label: `${product.name} / ${variant.unitSize}` };
        row.resolved = { productId: product?.id ?? null, variantId: variant?.id ?? null };
        break;
      }
      case "salespeople": {
        addRequired(row, IMPORT_DEFINITIONS[type].required);
        let phone = "";
        try { phone = normalizeIndianPhone(text(values, "phone")); } catch { row.errors.push("phone must be a valid Indian phone number."); }
        if (text(values, "status") && !["active", "suspended", "revoked"].includes(lower(text(values, "status")))) row.errors.push("status must be active, suspended, or revoked.");
        if (phone && seen.has(phone)) row.errors.push("Duplicate phone in this file.");
        if (phone) seen.add(phone);
        const existing = ctx.staff.find((item) =>
          (text(values, "employee_ref") && lower(item.employeeRef ?? "") === lower(text(values, "employee_ref"))) ||
          (phone && item.phone === phone) || lower(item.email) === lower(text(values, "email"))
        );
        const managerRef = text(values, "manager_employee_ref");
        if (managerRef && !ctx.staff.some((item) => lower(item.employeeRef ?? "") === lower(managerRef)) && !employeeRefsInFile.has(lower(managerRef))) row.errors.push("manager_employee_ref does not match an existing or imported employee.");
        row.action = existing ? "update" : "create";
        if (existing) row.match = { id: existing.id, label: existing.name };
        row.resolved = { phone, existingId: existing?.id ?? null };
        break;
      }
      case "assignments": {
        addRequired(row, IMPORT_DEFINITIONS[type].required);
        let phone = "";
        try { phone = normalizeIndianPhone(text(values, "retailer_phone")); } catch { row.errors.push("retailer_phone must be a valid Indian phone number."); }
        const retailer = ctx.retailers.find((item) => item.phone === phone);
        const staff = ctx.staff.find((item) => lower(item.employeeRef ?? "") === lower(text(values, "salesperson_employee_ref")) && item.salesRepId);
        if (!retailer) row.errors.push("retailer_phone does not match an existing retailer.");
        if (!staff) row.errors.push("salesperson_employee_ref does not match an existing salesperson.");
        row.action = retailer?.salesRepId === staff?.salesRepId ? "update" : "update";
        row.match = retailer ? { id: retailer.id, label: retailer.name } : undefined;
        row.resolved = { retailerId: retailer?.id ?? null, salesRepId: staff?.salesRepId ?? null };
        break;
      }
      case "inventory": {
        addRequired(row, IMPORT_DEFINITIONS[type].required);
        const onHand = numberValue(values, "on_hand");
        const committed = text(values, "committed") ? numberValue(values, "committed") : 0;
        if (onHand === null || onHand < 0) row.errors.push("on_hand must be a non-negative number.");
        if (committed === null || committed < 0) row.errors.push("committed must be a non-negative number.");
        if (committed !== null && onHand !== null && committed > onHand) row.warnings.push("committed exceeds on_hand; available will be zero.");
        const match = productMatch(ctx, text(values, "product_name"), text(values, "unit_size"), { sapMaterialId: text(values, "sap_material_id"), unitsPerCase: numberValue(values, "units_per_case"), variantId: text(values, "variant_id") });
        if (text(values, "units_per_case") && (!Number.isSafeInteger(numberValue(values, "units_per_case")) || (numberValue(values, "units_per_case") ?? 0) <= 0)) row.errors.push("units_per_case must be a positive whole number.");
        if (match?.ambiguous) row.errors.push("Ambiguous existing pack; supply units_per_case or variant_id.");
        if (!match?.variant) row.errors.push("product_name + unit_size (or sap_material_id) does not match an existing product variant.");
        const existing = ctx.inventory.find((item) => item.sapMaterialId !== null && lower(item.sapMaterialId) === lower(text(values, "sap_material_id")) && lower(item.warehouseCode) === lower(text(values, "warehouse_code")));
        row.action = existing ? "update" : "create";
        if (existing) row.match = { id: existing.id, label: `${existing.sapMaterialId} / ${existing.warehouseCode}` };
        row.resolved = { productId: match?.product.id ?? null, variantId: match?.variant?.id ?? null, existingId: existing?.id ?? null };
        break;
      }
      case "pricing": {
        addRequired(row, IMPORT_DEFINITIONS[type].required);
        const price = numberValue(values, "price");
        if (price === null || price < 0) row.errors.push("price must be a non-negative number.");
        const tier = ctx.tiers.find((item) => lower(item.name) === lower(text(values, "tier")));
        const match = productMatch(ctx, text(values, "product_name"), text(values, "unit_size"), { unitsPerCase: numberValue(values, "units_per_case"), variantId: text(values, "variant_id") });
        if (text(values, "units_per_case") && (!Number.isSafeInteger(numberValue(values, "units_per_case")) || (numberValue(values, "units_per_case") ?? 0) <= 0)) row.errors.push("units_per_case must be a positive whole number.");
        if (match?.ambiguous) row.errors.push("Ambiguous existing pack; supply units_per_case or variant_id.");
        if (!tier) row.errors.push("tier does not match an existing Gagan tier.");
        if (!match?.variant) row.errors.push("product_name + unit_size does not match an existing product variant.");
        if (match?.product.catalogStatus === "pending_review" || match?.variant?.catalogStatus === "pending_review") row.errors.push("Draft packs cannot receive a default-case pricing import.");
        const existing = tier && match?.variant ? ctx.prices.find((item) => item.tierId === tier.id && item.variantId === match.variant!.id) : null;
        row.action = existing ? "update" : "create";
        if (existing) row.match = { id: existing.id, label: `${text(values, "tier")} / ${text(values, "product_name")}` };
        row.resolved = { tierId: tier?.id ?? null, variantId: match?.variant?.id ?? null, existingId: existing?.id ?? null };
        break;
      }
      case "sap_mappings": {
        addRequired(row, IMPORT_DEFINITIONS[type].required);
        const entityType = lower(text(values, "entity_type"));
        const sapCode = text(values, "sap_code");
        if (!["retailer", "product"].includes(entityType)) row.errors.push("entity_type must be retailer or product.");
        if (!sapCode) row.errors.push("sap_code is required.");
        let entity: { id: string; label: string } | null = null;
        if (entityType === "retailer") {
          try { entity = ctx.retailers.map((item) => ({ id: item.id, label: item.name })).find((item) => ctx.retailers.find((r) => r.id === item.id)?.phone === normalizeIndianPhone(text(values, "gagan_key"))) ?? null; } catch { row.errors.push("gagan_key must be an existing retailer phone."); }
        } else if (entityType === "product") {
          const [name, unitSize] = text(values, "gagan_key").split("|").map((part) => part.trim());
          const match = productMatch(ctx, name, unitSize);
          entity = match?.product ? { id: match.product.id, label: `${match.product.name} / ${unitSize}` } : null;
          if (!entity) row.errors.push("product gagan_key must be `Product name|Unit size` for an existing product.");
        }
        if (entity) row.match = entity;
        row.action = "update";
        row.resolved = { entityType, entityId: entity?.id ?? null };
        break;
      }
    }
    withMode(row, mode);
  }
  return prepared;
}

function counts(rows: PreparedRow[]) {
  return {
    totalRows: rows.length,
    validRows: rows.filter((row) => row.errors.length === 0).length,
    warningRows: rows.filter((row) => row.errors.length === 0 && row.warnings.length > 0).length,
    failedRows: rows.filter((row) => row.errors.length > 0).length,
  };
}

export async function previewImport(db: Db, input: { type: ImportType; fileName: string; buffer: Buffer; mode: ImportMode; actorStaffId: string }) {
  if (input.buffer.byteLength > MAX_IMPORT_BYTES) throw new ImportServiceError("file_too_large", 413);
  const parsed = parseImportFile(input.buffer, input.fileName, input.type);
  if (parsed.rows.length > MAX_IMPORT_ROWS) throw new ImportServiceError("too_many_rows", 413);
  const rows = await validateRows(db, input.type, parsed.rows, input.mode);
  const summary = counts(rows);
  const job = await db.importJob.create({
    data: {
      importType: input.type,
      fileName: input.fileName.slice(0, 255),
      mode: input.mode,
      actorStaffId: input.actorStaffId,
      totalRows: summary.totalRows,
      validRows: summary.validRows,
      warningRows: summary.warningRows,
      failedRows: summary.failedRows,
      preview: { headers: parsed.headers, rawRows: parsed.rows, rows } as Prisma.InputJsonValue,
      result: { phase: "preview", ...summary } as Prisma.InputJsonValue,
    },
  });
  await db.auditEvent.create({
    data: {
      actorStaffId: input.actorStaffId,
      action: "import.preview_created",
      subjectType: "ImportJob",
      subjectId: job.id,
      metadata: { importType: input.type, fileName: input.fileName, ...summary, source: "import" },
    },
  });
  return { job, summary, headers: parsed.headers, rows };
}

async function audit(db: Db, actorStaffId: string, jobId: string, subjectType: string, subjectId: string, action: string, mode: ImportMode) {
  await db.auditEvent.create({ data: { actorStaffId, action, subjectType, subjectId, metadata: { importJobId: jobId, mode, source: "import" } } });
}

async function inTransaction<T>(db: Db, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return "$transaction" in db ? db.$transaction(work) : work(db);
}

async function applyRow(db: Db, type: ImportType, row: PreparedRow, mode: ImportMode, jobId: string, actorStaffId: string) {
  const v = row.values;
  const resolved = row.resolved ?? {};
  if (type === "retailers") {
    const result = await inTransaction(db, async (tx) => {
      const phone = String(resolved.phone);
      const digits = phone.slice(3);
      const candidates = await tx.retailer.findMany({ where: { phone: { in: [phone, digits, `0${digits}`, `91${digits}`] } } });
      const previewMatchId = typeof resolved.existingId === "string" ? resolved.existingId : null;
      if (previewMatchId && !candidates.some((item) => item.id === previewMatchId)) {
        const previewMatch = await tx.retailer.findUnique({ where: { id: previewMatchId } });
        if (previewMatch) candidates.push(previewMatch);
      }
      const matches = candidates.filter((item) => canonicalPhoneOrNull(item.phone) === phone);
      if (matches.length > 1) throw new ImportServiceError("ambiguous_retailer_phone", 409);
      const existing = matches[0] ?? null;
      if (previewMatchId && existing?.id !== previewMatchId) throw new ImportServiceError("retailer_identity_changed", 409);
      if (existing && mode === "create_only") throw new ImportServiceError("already_exists", 409);
      if (!existing && mode === "update_only") throw new ImportServiceError("not_found", 404);
      const data = { name: text(v, "name"), shopAddress: text(v, "shop_address"), tierId: String(resolved.tierId), creditLimit: numberValue(v, "credit_limit") ?? 0, ...(resolved.salesRepId ? { salesRepId: String(resolved.salesRepId) } : {}), ...(text(v, "sap_customer_id") ? { sapCustomerId: text(v, "sap_customer_id") } : {}) };
      const deliveryCity = text(v, "delivery_city");
      if ((!existing || deliveryCity) && (deliveryCity.length < 2 || deliveryCity.length > 120)) {
        throw new ImportServiceError("retailer_delivery_city_required", 409);
      }
      if (existing) return { row: await tx.retailer.update({
        where: { id: existing.id }, data: { ...data, ...(deliveryCity ? { deliveryCity } : {}) },
      }), action: "updated" as const };
      const created = await tx.retailer.create({ data: { ...data, phone, deliveryCity } });
      await tx.retailerLocation.create({ data: { retailerId: created.id, status: "NOT_SET", source: "MIGRATION", locationVersion: 0 } });
      await tx.creditProfile.create({ data: { retailerId: created.id, rating: "N", accountCreatedAt: created.createdAt, nextReviewAt: nextQuarterlyCheckpoint(created.createdAt) } });
      await recordCommercialStatusEvent(tx, {
        code: CommercialStatusCode.ACCOUNT_OPENED,
        retailerId: created.id,
        actorStaffId,
        metadata: { source: "admin_import", importJobId: jobId, lifecycle: created.status },
        idempotencyKey: `account-opened:${created.id}`,
      });
      return { row: created, action: "created" as const };
    });
    await audit(db, actorStaffId, jobId, "Retailer", result.row.id, "import.retailer_applied", mode);
    return { action: result.action, subjectType: "Retailer", subjectId: result.row.id };
  }
  if (type === "products" && resolved.catalogueSku) {
    try {
      const result = await inTransaction(db, (tx) => saveCatalogueSku(resolved.catalogueSku as CatalogueSkuInput, actorStaffId, tx));
      await audit(db, actorStaffId, jobId, "Variant", result.variantId, "import.product_applied", mode);
      const action = (resolved.catalogueSku as { variantId?: string | null }).variantId ? "updated" as const : "created" as const;
      return { action, subjectType: "Variant", subjectId: result.variantId };
    } catch (error) {
      if (error instanceof CatalogueSkuError) throw new ImportServiceError(error.code, error.status);
      throw error;
    }
  }
  if (type === "products") {
    const result = await inTransaction(db, async (tx) => {
      const matching = resolved.productId ? [] : await tx.product.findMany({ where: { name: { equals: text(v, "product_name"), mode: "insensitive" } } });
      if (matching.length > 1) throw new ImportServiceError("ambiguous_product", 409);
      const product = resolved.productId ? await tx.product.findUnique({ where: { id: String(resolved.productId) } }) : matching[0] ?? null;
      if (product && !["pending_review", "active", "published"].includes(product.catalogStatus)) throw new ImportServiceError("draft_only", 409);
      if (text(v, "sap_material_id")) {
        const sameMaterial = await tx.product.findMany({ where: { sapMaterialId: { equals: text(v, "sap_material_id"), mode: "insensitive" } } });
        if (sameMaterial.some((item) => item.id !== product?.id)) throw new ImportServiceError("sap_material_id_conflict", 409);
      }
      if (resolved.variantId && mode === "create_only") throw new ImportServiceError("already_exists", 409);
      if (!resolved.variantId && mode === "update_only") throw new ImportServiceError("not_found", 404);
      const productData = { name: text(v, "product_name"), category: text(v, "category"), ...(text(v, "description") ? { description: text(v, "description") } : {}), ...(text(v, "image_url") ? { imageUrl: text(v, "image_url") } : {}), ...(text(v, "sap_material_id") ? { sapMaterialId: text(v, "sap_material_id") } : {}) };
      const target = product && ["active", "published"].includes(product.catalogStatus) ? product : product ? await tx.product.update({ where: { id: product.id, catalogStatus: "pending_review" }, data: productData }) : await tx.product.create({ data: { ...productData, catalogStatus: "pending_review" } });
      const variantData = { unitSize: text(v, "unit_size"), unit: text(v, "unit"), unitsPerCase: numberValue(v, "units_per_case")!, unitWeightKg: numberValue(v, "unit_weight_kg")! };
      const existingVariant = resolved.variantId ? await tx.variant.findUnique({ where: { id: String(resolved.variantId) } }) : await tx.variant.findFirst({ where: { productId: target.id, unitSize: { equals: variantData.unitSize, mode: "insensitive" }, unitsPerCase: variantData.unitsPerCase } });
      if (existingVariant && (!resolved.variantId || existingVariant.catalogStatus !== "pending_review" || existingVariant.productId !== target.id)) throw new ImportServiceError("existing_variant_requires_draft_id", 409);
      const variant = resolved.variantId
        ? await tx.variant.update({ where: { id: String(resolved.variantId), catalogStatus: "pending_review" }, data: variantData })
        : await tx.variant.create({ data: { ...variantData, productId: target.id, catalogStatus: "pending_review" } });
      return { target, variant, action: resolved.variantId ? "updated" as const : "created" as const };
    });
    await audit(db, actorStaffId, jobId, "Variant", result.variant.id, "import.product_applied", mode);
    return { action: result.action, subjectType: "Variant", subjectId: result.variant.id };
  }
  if (type === "salespeople") {
    const result = await inTransaction(db, async (tx) => {
      const existing = resolved.existingId ? await tx.staffUser.findUnique({ where: { id: String(resolved.existingId) } }) : null;
      if (existing && mode === "create_only") throw new ImportServiceError("already_exists", 409);
      if (!existing && mode === "update_only") throw new ImportServiceError("not_found", 404);
      let salesRepId = existing?.salesRepId ?? null;
      if (salesRepId) await tx.salesRep.update({ where: { id: salesRepId }, data: { name: text(v, "name"), phone: String(resolved.phone), territory: text(v, "territory") || null } });
      else salesRepId = (await tx.salesRep.create({ data: { name: text(v, "name"), phone: String(resolved.phone), territory: text(v, "territory") || null } })).id;
      const staff = existing
        ? await tx.staffUser.update({ where: { id: existing.id }, data: { name: text(v, "name"), phone: String(resolved.phone), email: text(v, "email").toLowerCase(), employeeRef: text(v, "employee_ref"), salesRepId, ...(text(v, "status") ? { status: lower(text(v, "status")) as "active" | "suspended" | "revoked" } : {}) } })
        : await tx.staffUser.create({ data: { name: text(v, "name"), phone: String(resolved.phone), email: text(v, "email").toLowerCase(), employeeRef: text(v, "employee_ref"), salesRepId } });
      return { staff, action: existing ? "updated" as const : "created" as const };
    });
    await audit(db, actorStaffId, jobId, "StaffUser", result.staff.id, "import.salesperson_applied", mode);
    return { action: result.action, subjectType: "StaffUser", subjectId: result.staff.id, managerEmployeeRef: text(v, "manager_employee_ref") };
  }
  if (type === "assignments") {
    const retailer = await db.retailer.update({ where: { id: String(resolved.retailerId) }, data: { salesRepId: String(resolved.salesRepId) } });
    await audit(db, actorStaffId, jobId, "Retailer", retailer.id, "import.assignment_applied", mode);
    return { action: "updated" as const, subjectType: "Retailer", subjectId: retailer.id };
  }
  if (type === "inventory") {
    const snapshot = await upsertInventorySnapshot(db, { productId: String(resolved.productId), variantId: resolved.variantId ? String(resolved.variantId) : null, sapMaterialId: text(v, "sap_material_id"), warehouseCode: text(v, "warehouse_code"), onHand: numberValue(v, "on_hand")!, committed: numberValue(v, "committed") ?? 0, syncedAt: dateValue(v, "synced_at")!, source: "import" });
    await audit(db, actorStaffId, jobId, "InventorySnapshot", snapshot.id, "import.inventory_applied", mode);
    return { action: resolved.existingId ? "updated" as const : "created" as const, subjectType: "InventorySnapshot", subjectId: snapshot.id };
  }
  if (type === "pricing") {
    const variant = await db.variant.findUnique({ where: { id: String(resolved.variantId) } });
    if (variant?.catalogStatus === "pending_review") throw new ImportServiceError("draft_commercial_configuration_required", 409);
    const price = await db.priceList.upsert({ where: { tierId_variantId: { tierId: String(resolved.tierId), variantId: String(resolved.variantId) } }, update: { price: numberValue(v, "price")!, rateBasis: "case" }, create: { tierId: String(resolved.tierId), variantId: String(resolved.variantId), productId: (await db.variant.findUnique({ where: { id: String(resolved.variantId) }, select: { productId: true } }))!.productId, price: numberValue(v, "price")! } });
    await audit(db, actorStaffId, jobId, "PriceList", price.id, "import.pricing_applied", mode);
    return { action: resolved.existingId ? "updated" as const : "created" as const, subjectType: "PriceList", subjectId: price.id };
  }
  if (type === "sap_mappings") {
    const entityType = String(resolved.entityType);
    const id = String(resolved.entityId);
    const entity = entityType === "retailer"
      ? await db.retailer.update({ where: { id }, data: { sapCustomerId: text(v, "sap_code") } })
      : await db.product.update({ where: { id }, data: { sapMaterialId: text(v, "sap_code") } });
    await audit(db, actorStaffId, jobId, entityType === "retailer" ? "Retailer" : "Product", id, "import.sap_mapping_applied", mode);
    return { action: "updated" as const, subjectType: entityType === "retailer" ? "Retailer" : "Product", subjectId: entity.id };
  }
  throw new ImportServiceError("unsupported_import_type", 400);
}

export async function applyImport(database: PrismaClient, jobId: string, actorStaffId: string, confirm: boolean) {
  if (!confirm) throw new ImportServiceError("explicit_confirmation_required", 400);
  return database.$transaction(async db => {
  await db.$queryRaw`SELECT 1 FROM "ImportJob" WHERE "id" = ${jobId} FOR UPDATE`;
  const job = await db.importJob.findUnique({ where: { id: jobId } });
  if (!job) throw new ImportServiceError("import_not_found", 404);
  if (job.status === "completed") {
    const saved = job.result as JsonObject ?? {};
    return { ...saved, job, errors: Array.isArray(saved.rows) ? (saved.rows as JsonObject[]).filter(row => row.status === "failed") : [] };
  }
  if (!isImportType(job.importType) || !job.mode || !allowedModes(job.importType).includes(job.mode as ImportMode)) throw new ImportServiceError("invalid_import_job", 409);
  if (!["preview", "completed_with_errors", "applying"].includes(job.status)) throw new ImportServiceError("import_not_applyable", 409);
  const mode = job.mode as ImportMode;
  const rawRows = ((job.preview as JsonObject | null)?.rawRows ?? []) as RawImportRow[];
  const previousRows = ((job.result as JsonObject | null)?.rows ?? []) as JsonObject[];
  const ownedVariantIds = new Set(previousRows.filter((row) => row.status === "created" && row.subjectType === "Variant" && typeof row.subjectId === "string").map((row) => String(row.subjectId)));
  const rows = await validateRows(db, job.importType, rawRows, mode, ownedVariantIds);
  const previousByRow = new Map(previousRows.map(row => [row.rowNumber, row]));
  await db.importJob.update({ where: { id: job.id }, data: { status: "applying", startedAt: new Date(), result: { phase: "applying" } as Prisma.InputJsonValue } });
  const results: JsonObject[] = [];
  for (const row of rows) {
    const previous = previousByRow.get(row.rowNumber);
    if (previous && (previous.status === "created" || previous.status === "updated")) {
      results.push(previous);
      continue;
    }
    // A manager-link failure does not undo the successfully imported identity.
    // Retry only that second step, not the person's create-only row.
    if (previous?.subjectId && previous.managerEmployeeRef && previous.identityStatus) {
      results.push({ ...previous, status: previous.identityStatus, errors: [] });
      continue;
    }
    if (row.errors.length) {
      results.push({ rowNumber: row.rowNumber, status: "failed", values: row.values, errors: row.errors });
      continue;
    }
    await db.$executeRaw`SAVEPOINT import_row`;
    try {
      const applied = await applyRow(db, job.importType, row, mode, job.id, actorStaffId);
      results.push({ rowNumber: row.rowNumber, status: applied.action, subjectType: applied.subjectType, subjectId: applied.subjectId, values: row.values });
      if ("managerEmployeeRef" in applied && applied.managerEmployeeRef) results[results.length - 1].managerEmployeeRef = applied.managerEmployeeRef;
      await db.$executeRaw`RELEASE SAVEPOINT import_row`;
    } catch (error) {
      await db.$executeRaw`ROLLBACK TO SAVEPOINT import_row`;
      await db.$executeRaw`RELEASE SAVEPOINT import_row`;
      results.push({ rowNumber: row.rowNumber, status: "failed", values: row.values, errors: [error instanceof ImportServiceError ? error.code : error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" ? "catalog_identity_exists" : "row_apply_failed"] });
    }
  }
  // Manager links are applied after all salesperson identities exist, which
  // permits a single file to contain a manager and their new direct reports.
  if (job.importType === "salespeople") {
    const refToStaff = new Map((await db.staffUser.findMany({ select: { id: true, employeeRef: true } })).map((staff) => [lower(staff.employeeRef ?? ""), staff.id]));
    const hierarchy = new HierarchyService(db);
    for (const result of results) {
      const managerRef = typeof result.managerEmployeeRef === "string" ? result.managerEmployeeRef : "";
      if (!managerRef || result.status === "failed") continue;
      const managerId = refToStaff.get(lower(managerRef));
      result.identityStatus = result.identityStatus ?? result.status;
      if (!managerId) { result.status = "failed"; result.errors = ["manager_not_found_after_apply"]; continue; }
      await db.$executeRaw`SAVEPOINT import_manager`;
      try {
        await hierarchy.setManager({ employeeId: String(result.subjectId), managerId, actorStaffId });
        await db.$executeRaw`RELEASE SAVEPOINT import_manager`;
        delete result.managerEmployeeRef;
        delete result.identityStatus;
      } catch {
        await db.$executeRaw`ROLLBACK TO SAVEPOINT import_manager`;
        await db.$executeRaw`RELEASE SAVEPOINT import_manager`;
        result.status = "failed"; result.errors = ["manager_assignment_rejected"];
      }
    }
  }
  const resultCounts = {
    totalRows: results.length,
    createdRows: results.filter((r) => r.status === "created").length,
    updatedRows: results.filter((r) => r.status === "updated").length,
    failedRows: results.filter((r) => r.status === "failed").length,
    skippedRows: 0,
  };
  const status = resultCounts.failedRows ? "completed_with_errors" : "completed";
  const updated = await db.importJob.update({ where: { id: job.id }, data: { status, ...resultCounts, completedAt: new Date(), result: { phase: "complete", ...resultCounts, rows: results } as Prisma.InputJsonValue } });
  await audit(db, actorStaffId, job.id, "ImportJob", job.id, "import.applied", mode);
  return { job: updated, ...resultCounts, errors: results.filter((r) => r.status === "failed") };
  }, {timeout:120000,maxWait:10000});
}

export async function listImports(db: Db) {
  return db.importJob.findMany({ orderBy: { createdAt: "desc" }, take: 50, select: { id: true, importType: true, fileName: true, status: true, mode: true, totalRows: true, validRows: true, failedRows: true, createdRows: true, updatedRows: true, createdAt: true, completedAt: true } });
}

export async function errorCsv(db: Db, jobId: string) {
  const job = await db.importJob.findUnique({ where: { id: jobId }, select: { id: true, fileName: true, result: true, preview: true } });
  if (!job) throw new ImportServiceError("import_not_found", 404);
  const resultRows = (job.result as JsonObject | null)?.rows;
  const previewRows = (job.preview as JsonObject | null)?.rows;
  const rows = (resultRows ?? previewRows ?? []) as JsonObject[];
  return { fileName: `${job.fileName.replace(/\.[^.]+$/, "")}-errors.csv`, csv: rows.filter((row) => row.status === "failed" || (Array.isArray(row.errors) && row.errors.length > 0)).map((row) => ({ row_number: row.rowNumber, reason: Array.isArray(row.errors) ? row.errors.join("; ") : "Import failed", ...((row.values as JsonObject) ?? {}) })) };
}
