export const IMPORT_TYPES = [
  "retailers",
  "products",
  "salespeople",
  "assignments",
  "inventory",
  "pricing",
  "sap_mappings",
] as const;

export type ImportType = (typeof IMPORT_TYPES)[number];
export type ImportMode = "upsert" | "create_only" | "update_only";

export const IMPORT_DEFINITIONS: Record<ImportType, {
  label: string;
  description: string;
  required: string[];
  optional: string[];
  example: Record<string, string>;
}> = {
  retailers: {
    label: "Retailers",
    description: "Retailer master data and commercial settings. New retailers need delivery_city verified from the shop address.",
    required: ["name", "phone", "shop_address", "tier"],
    optional: ["delivery_city", "credit_limit", "salesperson_employee_ref", "sap_customer_id"],
    example: {
      name: "Import QA Kirana",
      phone: "9899999901",
      shop_address: "18 Market Road, Indore",
      delivery_city: "Indore",
      tier: "Gold",
      credit_limit: "50000",
      salesperson_employee_ref: "SALES-001",
      sap_customer_id: "CUST-IMPORT-001",
    },
  },
  products: {
    label: "Products / SKUs",
    description: "Product master rows. A row with brand is one complete sellable SKU. A row without brand remains a legacy draft.",
    required: ["product_name", "category", "unit_size", "unit", "units_per_case", "unit_weight_kg"],
    optional: ["product_id", "variant_id", "description", "image_url", "sap_material_id", "brand", "product_group", "pack_size", "outer_pack", "purchase_rate", "purchase_rate_basis", "list_rate", "selling_rate_basis", "gst_percent", "opening_stock", "warehouse_code", "billing_rule", "routing_bag_equivalent", "active"],
    example: {
      product_name: "Gagan Toor Dal",
      category: "Daal",
      description: "Premium split pigeon peas",
      image_url: "https://example.invalid/gagan-toor-dal-1kg.jpg",
      sap_material_id: "MAT-IMPORT-001",
      unit_size: "1 kg",
      unit: "kg",
      units_per_case: "30",
      unit_weight_kg: "1",
    },
  },
  salespeople: {
    label: "Salespeople",
    description: "Staff identities linked to the existing salesperson model.",
    required: ["name", "phone", "email", "employee_ref"],
    optional: ["territory", "manager_employee_ref", "status"],
    example: {
      name: "Import QA Salesperson",
      phone: "9899999902",
      email: "import-qa-sales@gagan.test",
      employee_ref: "IMPORT-SALES-001",
      territory: "Indore East",
      manager_employee_ref: "MGR-001",
      status: "active",
    },
  },
  assignments: {
    label: "Retailer assignments",
    description: "Connect an existing retailer to an existing salesperson.",
    required: ["retailer_phone", "salesperson_employee_ref"],
    optional: [],
    example: { retailer_phone: "9812345678", salesperson_employee_ref: "SALES-001" },
  },
  inventory: {
    label: "Inventory",
    description: "Warehouse inventory snapshots using the canonical stock calculation.",
    required: ["warehouse_code", "sap_material_id", "product_name", "unit_size", "on_hand"],
    optional: ["units_per_case", "variant_id", "committed", "synced_at"],
    example: {
      warehouse_code: "WH-001",
      sap_material_id: "MAT-IMPORT-001",
      product_name: "Gagan Toor Dal",
      unit_size: "1 kg",
      on_hand: "240",
      committed: "12",
      synced_at: "2026-09-03T09:00:00.000Z",
    },
  },
  pricing: {
    label: "Pricing",
    description: "Tier price rows for an existing sellable variant.",
    required: ["tier", "product_name", "unit_size", "price"],
    optional: ["units_per_case", "variant_id"],
    example: { tier: "Gold", product_name: "Gagan Toor Dal", unit_size: "1 kg", price: "3150" },
  },
  sap_mappings: {
    label: "SAP mappings",
    description: "Prepare canonical retailer/product identifiers for a future SAP connector.",
    required: ["entity_type", "gagan_key", "sap_code"],
    optional: [],
    example: { entity_type: "retailer", gagan_key: "9812345678", sap_code: "CUST-0001" },
  },
};

export function allHeaders(type: ImportType) {
  return [...IMPORT_DEFINITIONS[type].required, ...IMPORT_DEFINITIONS[type].optional];
}
