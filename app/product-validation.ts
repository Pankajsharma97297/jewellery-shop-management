// Product validation and conversion utilities

export const PRODUCT_TYPES = ["Gold", "Silver", "Diamond"] as const;
export type ProductType = (typeof PRODUCT_TYPES)[number];
export const PRODUCT_CATEGORY_SUGGESTIONS = ["Gold", "Silver", "Diamond", "Other"] as const;

// Record as stored in Supabase
export type ProductRecord = {
  id: string;
  name: string;
  product_type: ProductType;
  category: string;
  purity: string;
  gross_weight: number;
  net_weight: number;
  stock_qty: number;
  purchase_price?: number;
  sale_price: number;
  making_charge?: number;
  wastage?: number;
  gst_rate?: number | null;
  barcode?: string | null;
  image_url?: string | null;
  low_stock_threshold?: number | null;
  is_active?: boolean;
};

// Draft used in the UI before saving
export type ProductDraft = {
  clientId: string;
  name: string;
  product_type: string;
  category: string;
  purity: string;
  gross_weight: string;
  net_weight: string;
  purchase_price: string;
  sale_price: string;
  making_charge: string;
  gst_rate: string;
  image_url: string;
};

export type ProductFieldKey = "name" | "product_type" | "category" | "purity" | "gross_weight" | "net_weight" | "purchase_price" | "sale_price" | "making_charge";
export type ProductFieldErrors = Partial<Record<ProductFieldKey, string>>;

export type ValidatedProductPayload = {
  name: string;
  product_type: ProductType;
  category: string;
  purity: string;
  gross_weight: number;
  net_weight: number;
  purchase_price: number;
  sale_price: number;
  making_charge: number;
  gst_rate: number | null;
  image_url: string | null;
};

export function normalizeDefaultGst(
  value: string | number | null | undefined,
): string {
  if (value === null || value === undefined) return "";
  const trimmed = String(value).trim();
  if (!trimmed) return "";
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) return "";
  return String(Math.round((parsed + Number.EPSILON) * 100) / 100);
}

export function createEmptyProductDraft(
  defaultGstRate: string,
  clientId?: string,
): ProductDraft {
  return {
    clientId:
      clientId ??
      (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `draft-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
    name: "",
        product_type: "Gold",
        category: "",
    purity: "22K",
    gross_weight: "",
    net_weight: "",
    purchase_price: "",
    sale_price: "",
    making_charge: "",
    gst_rate: normalizeDefaultGst(defaultGstRate),
    image_url: "",
  };
}

export function productToDraft(
  product: ProductRecord,
  defaultGstRate: string,
): ProductDraft {
  return {
    clientId: product.id,
    name: product.name ?? "",
    product_type:
      product.product_type === "Silver"
        ? "Silver"
        : product.product_type === "Diamond"
          ? "Diamond"
          : "Gold",
    category: product.category ?? "",
    purity: product.purity ?? "",
    gross_weight: String(product.gross_weight ?? ""),
    net_weight: String(product.net_weight ?? ""),
    purchase_price:
      product.purchase_price !== undefined && product.purchase_price !== null
        ? String(product.purchase_price)
        : "",
    sale_price: String(product.sale_price ?? ""),
    making_charge:
      product.making_charge !== undefined && product.making_charge !== null
        ? String(product.making_charge)
        : "",
    gst_rate:
      product.gst_rate !== undefined && product.gst_rate !== null
        ? String(product.gst_rate)
        : normalizeDefaultGst(defaultGstRate),
    image_url: product.image_url ?? "",
  };
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function parseRequiredNonNegative(
  raw: string,
  decimals: number,
  label: string,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: `${label} is required.` };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { ok: false, error: `${label} must be 0 or greater.` };
  }
  return { ok: true, value: roundTo(parsed, decimals) };
}

export function validateProductDraft(
  draft: ProductDraft,
): { valid: true; payload: ValidatedProductPayload } | { valid: false; errors: ProductFieldErrors } {
  const errors: ProductFieldErrors = {};

  const name = draft.name.trim();
  if (!name) errors.name = "Product name is required.";

  const productType =
    PRODUCT_TYPES.find((type) => type === draft.product_type) ?? null;
  if (!productType) errors.product_type = "Select Gold, Silver, or Diamond.";
  const category = draft.category.trim();
  if (!category) errors.category = "Category is required.";
  else if (category.length > 80) errors.category = "Category must be 80 characters or fewer.";

  const purity = draft.purity.trim();
  if (!purity) errors.purity = "Purity is required.";
  else if (purity.length > 40) errors.purity = "Purity must be 40 characters or fewer.";

  const grossResult = parseRequiredNonNegative(draft.gross_weight, 3, "Gross weight");
  if (!grossResult.ok) errors.gross_weight = grossResult.error;

  const netResult = parseRequiredNonNegative(draft.net_weight, 3, "Net weight");
  if (!netResult.ok) errors.net_weight = netResult.error;
  else if (grossResult.ok && netResult.value > grossResult.value) {
    errors.net_weight = `Net weight (${netResult.value}g) cannot exceed gross weight (${grossResult.value}g).`;
  }

  const saleResult = parseRequiredNonNegative(draft.sale_price, 2, "Sale price");
  if (!saleResult.ok) errors.sale_price = saleResult.error;

  const purchaseResult = parseRequiredNonNegative(draft.purchase_price, 2, "Purchase price");
  if (!purchaseResult.ok) errors.purchase_price = purchaseResult.error;

  const makingResult = parseRequiredNonNegative(draft.making_charge, 2, "Making charge");
  if (!makingResult.ok) errors.making_charge = makingResult.error;

  const gstRaw = draft.gst_rate.trim();
  const parsedGst = gstRaw ? Number(gstRaw) : null;
  const gstRate =
    parsedGst !== null && Number.isFinite(parsedGst) && parsedGst >= 0 && parsedGst <= 100
      ? roundTo(parsedGst, 2)
      : null;

  if (
    Object.keys(errors).length > 0 ||
    !productType ||
    !grossResult.ok ||
    !netResult.ok ||
    !saleResult.ok ||
    !purchaseResult.ok ||
    !makingResult.ok
  ) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    payload: {
      name,
      product_type: productType,
      category,
      purity,
      gross_weight: grossResult.value,
      net_weight: netResult.value,
      purchase_price: purchaseResult.value,
      sale_price: saleResult.value,
      making_charge: makingResult.value,
      gst_rate: gstRate,
      image_url: draft.image_url || null,
    },
  };
}

export function formatProductDatabaseError(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes("products_check")) {
    return "Net weight cannot exceed gross weight (check constraint products_check). Verify Gross Weight and Net Weight for every item.";
  }
  if (lower.includes("products_category_check")) {
    return "Enter a product category between 1 and 80 characters.";
  }
  if (lower.includes("products_gross_weight_check")) {
    return "Gross weight must be 0 or greater.";
  }
  if (lower.includes("products_stock_qty_check")) {
    return "Stock quantity must be a whole number (0 or greater).";
  }
  if (lower.includes("products_purchase_price_check")) {
    return "Purchase price must be 0 or greater.";
  }
  if (lower.includes("products_sale_price_check")) {
    return "Sale price must be 0 or greater.";
  }
  if (lower.includes("products_making_charge_check")) {
    return "Making charge must be 0 or greater.";
  }
  if (lower.includes("products_wastage_check")) {
    return "Wastage must be 0 or greater.";
  }
  if (lower.includes("products_gst_rate_check")) {
    return "GST % must be between 0 and 100.";
  }
  if (lower.includes("gst_rate")) {
    return "Supabase products table is missing the gst_rate column. Apply migration 20261127130000_products_gst_and_batch.sql in Supabase first.";
  }
  if (lower.includes("product_type") || lower.includes("products_category_check")) {
    return "Product schema is out of date. Apply migration 20261127153000_product_inventory_management.sql in Supabase first.";
  }
  if (lower.includes("bucket") || lower.includes("storage")) {
    return "Product image storage is not ready. Apply migration 20261127153000_product_inventory_management.sql in Supabase first.";
  }
  if (lower.includes("row-level security") || lower.includes("permission")) {
    return "You do not have active Products permission to save products.";
  }
  return message;
}
