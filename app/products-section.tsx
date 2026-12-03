"use client";

import { useRef, useState, type FormEvent } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import ProductImage from "./product-image";
import { UI_TEXT, type Language } from "./i18n";
import {
  createOfflineOperation,
  enqueueOfflineOperations,
  pendingProductDependencies,
  type OfflineOperation,
} from "./offline-store";
import {
  createEmptyProductDraft,
  formatProductDatabaseError,
  normalizeDefaultGst,
  PRODUCT_CATEGORY_SUGGESTIONS,
  PRODUCT_TYPES,
  productToDraft,
  validateProductDraft,
  type ProductDraft,
  type ProductFieldErrors,
  type ProductFieldKey,
  type ProductType,
  type ProductRecord,
  type ValidatedProductPayload,
} from "./product-validation";

type ProductsSectionProps = {
  db: SupabaseClient | null;
  authUserId: string | null;
  online: boolean;
  lang?: Language;
  offlineOperations: OfflineOperation[];
  products: ProductRecord[];
  defaultGst: string;
  onProductsChange: (nextProducts: ProductRecord[]) => void;
  onOfflineOperationsApplied: (operationIds: string[]) => void;
  onNotice: (message: string) => void;
  onSessionExpired?: () => Promise<void>;
};

type UploadedProductImage = { path: string; url: string };
type StockMovement = {
  id: string;
  product_id: string;
  quantity_change: number;
  stock_after: number;
  weight_change: number;
  weight_after: number;
  reason: string;
  created_at: string;
};

function validateProductImage(file: File): string | null {
  const allowedTypes = ["image/jpeg", "image/png", "image/webp", "image/avif"];
  if (!allowedTypes.includes(file.type)) return "Choose a JPG, PNG, WebP, or AVIF image.";
  if (file.size > 5 * 1024 * 1024) return "Product images must be 5 MB or smaller.";
  return null;
}

async function fileToCompactDataUrl(file: File): Promise<string> {
  const rawUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("Could not read image file."));
    reader.readAsDataURL(file);
  });
  if (typeof document === "undefined") return rawUrl;
  return new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 480;
      const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) return resolve(rawUrl);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", 0.78));
    };
    img.onerror = () => resolve(rawUrl);
    img.src = rawUrl;
  });
}

const money = (value: number) =>
  `₹${(Number(value) || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

async function uploadProductImage(
  db: SupabaseClient,
  file: File,
): Promise<UploadedProductImage> {
  const imageError = validateProductImage(file);
  if (imageError) throw new Error(imageError);

  const { data: sessionData, error: sessionError } = await db.auth.getSession();
  if (sessionError) throw new Error(`Could not verify session for image upload: ${sessionError.message}`);
  const userId = sessionData.session?.user.id;
  if (!userId) throw new Error("Sign in again before uploading a product image.");

  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "-").slice(-100) || "product-image";
  const path = `${userId}/${crypto.randomUUID()}-${safeName}`;
  const { data, error } = await db.storage
    .from("product-images")
    .upload(path, file, { contentType: file.type, upsert: false });
  if (error) {
    throw new Error(
      error.message.toLowerCase().includes("bucket")
        ? "Product image storage is unavailable. Apply the product inventory migration first."
        : error.message,
    );
  }

  const { data: publicUrl } = db.storage.from("product-images").getPublicUrl(data.path);
  return { path: data.path, url: publicUrl.publicUrl };
}

async function removeUploadedImages(db: SupabaseClient, paths: string[]): Promise<string | null> {
  if (!paths.length) return null;
  const { error } = await db.storage.from("product-images").remove(paths);
  return error?.message ?? null;
}

function downloadProductsCsv(filename: string, headers: string[], rows: unknown[][]) {
  const csv = [headers, ...rows]
    .map((row) =>
      row.map((value) => `"${String(value ?? "").replaceAll('"', '""')}"`).join(","),
    )
    .join("\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function TrashIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      width="15"
      height="15"
    >
      <path d="M3 6h18" />
      <path d="M8 6V4h8v2" />
      <path d="M19 6l-1 14H6L5 6" />
      <path d="M10 11v6M14 11v6" />
    </svg>
  );
}

function ProductFieldsGrid({
  draft,
  errors,
  disabled,
  idPrefix,
  onChange,
  imageFile,
  onImageChange,
  imageError,
}: {
  draft: ProductDraft;
  errors: ProductFieldErrors;
  disabled: boolean;
  idPrefix: string;
  onChange: (field: ProductFieldKey, value: string) => void;
  imageFile?: File | null;
  onImageChange: (file: File | null) => void;
  imageError?: string;
}) {
  const fieldClass = (hasError?: string) =>
    `form-input${hasError ? " input-invalid" : ""}`;

  return (
    <div className="product-fields-grid">
      <div className="product-field">
        <label className="field-label" htmlFor={`${idPrefix}-type`}>
          PRODUCT TYPE <span className="required-mark">*</span>
        </label>
        <select
          id={`${idPrefix}-type`}
          className={fieldClass(errors.product_type)}
          value={draft.product_type}
          disabled={disabled}
          onChange={(event) => {
            const type = event.target.value as ProductType;
            onChange("product_type", type);
            onChange(
              "purity",
              type === "Silver" ? "925" : type === "Diamond" ? "" : "22K",
            );
          }}
        >
          {PRODUCT_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}
        </select>
        {errors.product_type && <span className="field-error">{errors.product_type}</span>}
      </div>

      <div className="product-field product-field-wide">
        <label className="field-label" htmlFor={`${idPrefix}-name`}>
          PRODUCT NAME <span className="required-mark">*</span>
        </label>
        <input
          id={`${idPrefix}-name`}
          className={fieldClass(errors.name)}
          type="text"
          value={draft.name}
          disabled={disabled}
          onChange={(event) => onChange("name", event.target.value)}
          placeholder="e.g. 22K Gold Necklace"
        />
        {errors.name && <span className="field-error">{errors.name}</span>}
      </div>

      <div className="product-field">
        <label className="field-label" htmlFor={`${idPrefix}-category`}>
          CATEGORY <span className="required-mark">*</span>
        </label>
        <input
          id={`${idPrefix}-category`}
          className={fieldClass(errors.category)}
          type="text"
          list={`${idPrefix}-category-options`}
          value={draft.category}
          disabled={disabled}
          onChange={(event) => onChange("category", event.target.value)}
          placeholder="e.g. Necklace, Ring"
        />
        <datalist id={`${idPrefix}-category-options`}>
          {PRODUCT_CATEGORY_SUGGESTIONS.map((category) => (
            <option key={category} value={category} />
          ))}
        </datalist>
        {errors.category && <span className="field-error">{errors.category}</span>}
      </div>

      <div className="product-field">
        <label className="field-label" htmlFor={`${idPrefix}-image`}>
          PRODUCT IMAGE
        </label>
        <input
          id={`${idPrefix}-image`}
          className="form-input"
          type="file"
          accept="image/*"
          disabled={disabled}
          onChange={(event) => onImageChange(event.target.files?.[0] ?? null)}
        />
        {imageFile && <span className="product-file-name">{imageFile.name}</span>}
        {imageError && <span className="field-error">{imageError}</span>}
        {!imageFile && draft.image_url && (
          <ProductImage
            className="product-image-preview"
            src={draft.image_url}
            alt="Current product"
            width={96}
            height={64}
          />
        )}
      </div>

      <div className="product-field">
        <label className="field-label" htmlFor={`${idPrefix}-purity`}>
          {draft.product_type === "Diamond" ? "PURITY / GRADE" : "PURITY"}{" "}
          <span className="required-mark">*</span>
        </label>
        <input
          id={`${idPrefix}-purity`}
          className={fieldClass(errors.purity)}
          type="text"
          list={`${idPrefix}-purity-options`}
          value={draft.purity}
          disabled={disabled}
          onChange={(event) => onChange("purity", event.target.value)}
          placeholder={
            draft.product_type === "Silver"
              ? "e.g. 925"
              : draft.product_type === "Diamond"
                ? "e.g. VVS1, VS1"
                : "e.g. 22K"
          }
        />
        <datalist id={`${idPrefix}-purity-options`}>
          {(draft.product_type === "Silver"
            ? ["800", "925", "999"]
            : draft.product_type === "Diamond"
              ? ["D", "E", "F", "VVS1", "VVS2", "VS1", "VS2", "SI1", "SI2"]
              : ["14K", "18K", "20K", "22K", "24K"]
          ).map((purity) => (
            <option key={purity} value={purity} />
          ))}
        </datalist>
        {errors.purity && <span className="field-error">{errors.purity}</span>}
      </div>

      <div className="product-field">
        <label className="field-label" htmlFor={`${idPrefix}-gross`}>
          GROSS WT. (G) <span className="required-mark">*</span>
        </label>
        <input
          id={`${idPrefix}-gross`}
          className={fieldClass(errors.gross_weight)}
          type="number"
          step="0.001"
          min="0"
          value={draft.gross_weight}
          disabled={disabled}
          onChange={(event) => onChange("gross_weight", event.target.value)}
          placeholder="0.000"
        />
        {errors.gross_weight && <span className="field-error">{errors.gross_weight}</span>}
      </div>

      <div className="product-field">
        <label className="field-label" htmlFor={`${idPrefix}-net`}>
          NET WT. (G) <span className="required-mark">*</span>
        </label>
        <input
          id={`${idPrefix}-net`}
          className={fieldClass(errors.net_weight)}
          type="number"
          step="0.001"
          min="0"
          value={draft.net_weight}
          disabled={disabled}
          onChange={(event) => onChange("net_weight", event.target.value)}
          placeholder="<= Gross Wt."
        />
        {errors.net_weight && <span className="field-error">{errors.net_weight}</span>}
      </div>

      <div className="product-field">
        <label className="field-label" htmlFor={`${idPrefix}-sale`}>
          SELLING PRICE (₹) <span className="required-mark">*</span>
        </label>
        <input
          id={`${idPrefix}-sale`}
          className={fieldClass(errors.sale_price)}
          type="number"
          step="0.01"
          min="0"
          value={draft.sale_price}
          disabled={disabled}
          onChange={(event) => onChange("sale_price", event.target.value)}
          placeholder="0.00"
        />
        {errors.sale_price && <span className="field-error">{errors.sale_price}</span>}
      </div>

      <div className="product-field">
        <label className="field-label" htmlFor={`${idPrefix}-purchase`}>
          PURCHASE PRICE (₹) <span className="required-mark">*</span>
        </label>
        <input
          id={`${idPrefix}-purchase`}
          className={fieldClass(errors.purchase_price)}
          type="number"
          step="0.01"
          min="0"
          value={draft.purchase_price}
          disabled={disabled}
          onChange={(event) => onChange("purchase_price", event.target.value)}
          placeholder="0.00"
        />
        {errors.purchase_price && (
          <span className="field-error">{errors.purchase_price}</span>
        )}
      </div>

      <div className="product-field">
        <label className="field-label" htmlFor={`${idPrefix}-making`}>
          MAKING CHARGES (₹) <span className="required-mark">*</span>
        </label>
        <input
          id={`${idPrefix}-making`}
          className={fieldClass(errors.making_charge)}
          type="number"
          step="0.01"
          min="0"
          value={draft.making_charge}
          disabled={disabled}
          onChange={(event) => onChange("making_charge", event.target.value)}
          placeholder="0.00"
        />
        {errors.making_charge && (
          <span className="field-error">{errors.making_charge}</span>
        )}
      </div>

    </div>
  );
}

export default function ProductsSection({
  db,
  authUserId,
  online,
  lang = "hi",
  offlineOperations,
  products,
  defaultGst,
  onProductsChange,
  onOfflineOperationsApplied,
  onNotice,
  onSessionExpired,
}: ProductsSectionProps) {
  const t = UI_TEXT[lang];
  const [searchTerm, setSearchTerm] = useState("");
  const [showArchivedProducts, setShowArchivedProducts] = useState(false);
  const [showAddForm, setShowAddForm] = useState(false);
  const [drafts, setDrafts] = useState<ProductDraft[]>(() => [
    createEmptyProductDraft(defaultGst),
  ]);
  const [draftImages, setDraftImages] = useState<Record<string, File>>({});
  const [draftImageErrors, setDraftImageErrors] = useState<Record<string, string>>({});
  const [draftErrors, setDraftErrors] = useState<Record<string, ProductFieldErrors>>({});
  const [batchError, setBatchError] = useState("");
  const [batchSuccess, setBatchSuccess] = useState("");
  const [savingBatch, setSavingBatch] = useState(false);
  const savingBatchRef = useRef(false);

  const [editingProduct, setEditingProduct] = useState<ProductRecord | null>(null);
  const [editDraft, setEditDraft] = useState<ProductDraft>(() =>
    createEmptyProductDraft(defaultGst)
  );
  const [editErrors, setEditErrors] = useState<ProductFieldErrors>({});
  const [editSubmitError, setEditSubmitError] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const savingEditRef = useRef(false);
  const [editImage, setEditImage] = useState<File | null>(null);
  const [editImageError, setEditImageError] = useState("");
  const [stockAdjustProduct, setStockAdjustProduct] = useState<ProductRecord | null>(null);
  const [stockDelta, setStockDelta] = useState("");
  const [stockReason, setStockReason] = useState("");
  const [stockThreshold, setStockThreshold] = useState("");
  const [stockAdjustError, setStockAdjustError] = useState("");
  const [savingStockAdjustment, setSavingStockAdjustment] = useState(false);
  const [stockMovements, setStockMovements] = useState<StockMovement[]>([]);
  const [stockReportOpen, setStockReportOpen] = useState(false);
  const [stockReportError, setStockReportError] = useState("");
  const [loadingStockReport, setLoadingStockReport] = useState(false);

  const normalizedDefaultGst = normalizeDefaultGst(defaultGst);
  const activeProductCount = products.filter((product) => product.is_active !== false).length;
  const archivedProductCount = products.length - activeProductCount;

  const openAddForm = () => {
    setDrafts([createEmptyProductDraft(normalizedDefaultGst)]);
    setDraftImages({});
    setDraftImageErrors({});
    setDraftErrors({});
    setBatchError("");
    setBatchSuccess("");
    setShowAddForm(true);
  };

  const closeAddForm = () => {
    if (savingBatchRef.current) return;
    setShowAddForm(false);
    setDraftImages({});
    setDraftImageErrors({});
    setBatchError("");
    setDraftErrors({});
  };

  const addAnotherProduct = () => {
    if (savingBatchRef.current) return;
    setDrafts((current) => [...current, createEmptyProductDraft(normalizedDefaultGst)]);
    setBatchError("");
  };

  const removeDraft = (clientId: string) => {
    if (savingBatchRef.current) return;
    setDrafts((current) => {
      if (current.length <= 1) return current;
      return current.filter((item) => item.clientId !== clientId);
    });
    setDraftErrors((current) => {
      if (!current[clientId]) return current;
      const next = { ...current };
      delete next[clientId];
      return next;
    });
    setDraftImages((current) => {
      if (!current[clientId]) return current;
      const next = { ...current };
      delete next[clientId];
      return next;
    });
    setDraftImageErrors((current) => {
      if (!current[clientId]) return current;
      const next = { ...current };
      delete next[clientId];
      return next;
    });
  };

  const setProductAvailability = async (
    product: ProductRecord,
    isActive: boolean,
  ) => {
    if (!db || !online) {
      onNotice("Product archive and restore require an internet connection.");
      return;
    }
    if (pendingProductDependencies(offlineOperations, product.id).length > 0) {
      onNotice("Sync or resolve this product's pending operations before changing its availability.");
      return;
    }
    const action = isActive ? "restore" : "delete";
    const message = isActive
      ? `Restore "${product.name}" to active inventory?`
      : `Delete "${product.name}" from active inventory? Its product record, stock movements, invoices, and purchases will be retained and it can be restored later.`;
    if (!window.confirm(message)) return;

    try {
      const { data, error } = await db.rpc("set_product_active", {
        p_product_id: product.id,
        p_is_active: isActive,
      });
      if (error) throw new Error(error.message);
      if (!data) throw new Error("Supabase returned no product availability record.");
      onProductsChange(
        products.map((current) =>
          current.id === product.id ? (data as ProductRecord) : current,
        ),
      );
      onNotice(
        isActive
          ? `"${product.name}" restored to active inventory.`
          : `"${product.name}" removed from active inventory; history was retained.`,
      );
    } catch (error) {
      onNotice(
        `Could not ${action} product: ${
          error instanceof Error ? error.message : "Unexpected Supabase error"
        }`,
      );
    }
  };

  const updateDraftImage = (clientId: string, file: File | null) => {
    setDraftImages((current) => {
      if (!file) {
        const next = { ...current };
        delete next[clientId];
        return next;
      }
      return { ...current, [clientId]: file };
    });
    setDraftImageErrors((current) => {
      const next = { ...current };
      const error = file ? validateProductImage(file) : null;
      if (error) next[clientId] = error;
      else delete next[clientId];
      return next;
    });
    setBatchError("");
  };

  const updateDraftField = (
    clientId: string,
    field: ProductFieldKey,
    value: string
  ) => {
    setDrafts((current) =>
      current.map((item) =>
        item.clientId === clientId ? { ...item, [field]: value } : item
      )
    );
    setDraftErrors((current) => {
      const existing = current[clientId];
      if (!existing) return current;
      const nextFieldErrors = { ...existing };
      delete nextFieldErrors[field];
      if (field === "gross_weight") {
        delete nextFieldErrors.net_weight;
      }
      if (Object.keys(nextFieldErrors).length === 0) {
        const next = { ...current };
        delete next[clientId];
        return next;
      }
      return { ...current, [clientId]: nextFieldErrors };
    });
    setBatchError("");
  };

  const refreshProductsList = async (): Promise<ProductRecord[] | null> => {
    if (!db) return null;
    const { data, error } = await db.from("products").select("*").order("name");
    if (error || !data) return null;
    const rows = data as ProductRecord[];
    onProductsChange(rows);
    return rows;
  };

  const handleSaveAll = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (savingBatchRef.current) return;

    setBatchError("");
    setBatchSuccess("");

    const nextErrors: Record<string, ProductFieldErrors> = {};
    const nextImageErrors: Record<string, string> = {};
    const validPayloads: ValidatedProductPayload[] = [];

    for (const draft of drafts) {
      const result = validateProductDraft(draft);
      const imageFile = draftImages[draft.clientId];
      const imageError = imageFile ? validateProductImage(imageFile) : null;
      if (imageError) nextImageErrors[draft.clientId] = imageError;
      if (!result.valid) {
        nextErrors[draft.clientId] = result.errors;
      } else {
        validPayloads.push(result.payload);
      }
    }

    const invalidCount = Object.keys(nextErrors).length;
    setDraftImageErrors(nextImageErrors);
    if (invalidCount > 0 || Object.keys(nextImageErrors).length > 0) {
      setDraftErrors(nextErrors);
      const formsWithErrors = new Set([
        ...Object.keys(nextErrors),
        ...Object.keys(nextImageErrors),
      ]).size;
      setBatchError(
        `Please fix validation errors in ${formsWithErrors} product ${
          formsWithErrors === 1 ? "form" : "forms"
        } before saving.`
      );
      return;
    }

    if (!db) {
      setBatchError("Cloud database is not configured. Products were not saved.");
      return;
    }

    if (!online) {
      if (!authUserId) {
        setBatchError("The signed-in shop account is unavailable. Products were not saved.");
        return;
      }
      savingBatchRef.current = true;
      setSavingBatch(true);
      try {
        const offlineProducts: ProductRecord[] = [];
        const operations: OfflineOperation[] = [];
        for (let index = 0; index < validPayloads.length; index += 1) {
          const payload = validPayloads[index];
          const draft = drafts[index];
          const file = draftImages[draft.clientId];
          const imageUrl = file ? await fileToCompactDataUrl(file) : payload.image_url;
          const product: ProductRecord = {
            ...payload,
            image_url: imageUrl,
            id: crypto.randomUUID(),
            stock_qty: 0,
          };
          offlineProducts.push(product);
          operations.push(
            createOfflineOperation(authUserId, "product.create", product),
          );
        }
        await enqueueOfflineOperations(operations);
        onOfflineOperationsApplied(operations.map((operation) => operation.id));
        onProductsChange(
          [...offlineProducts, ...products].sort((a, b) => a.name.localeCompare(b.name)),
        );
        const count = offlineProducts.length;
        const successMessage = `${count} ${count === 1 ? "product" : "products"} saved on this device and waiting to sync.`;
        setShowAddForm(false);
        setDrafts([createEmptyProductDraft(normalizedDefaultGst)]);
        setDraftImages({});
        setDraftImageErrors({});
        setDraftErrors({});
        setBatchError("");
        setBatchSuccess(successMessage);
        onNotice(successMessage);
      } catch (error) {
        setBatchError(
          `Could not save products offline: ${
            error instanceof Error ? error.message : "Local storage failed"
          }`,
        );
      } finally {
        savingBatchRef.current = false;
        setSavingBatch(false);
      }
      return;
    }

    savingBatchRef.current = true;
    setSavingBatch(true);

    const uploadedPaths: string[] = [];
    try {
      let savedRows: ProductRecord[] | null = null;
      let saveError: { message: string; code?: string } | null = null;

      const payloadsWithImages: ValidatedProductPayload[] = [];
      for (let index = 0; index < validPayloads.length; index += 1) {
        const payload = validPayloads[index];
        const draft = drafts[index];
        const file = draftImages[draft.clientId];
        if (!file) {
          payloadsWithImages.push(payload);
          continue;
        }
        const uploaded = await uploadProductImage(db, file);
        uploadedPaths.push(uploaded.path);
        payloadsWithImages.push({ ...payload, image_url: uploaded.url });
      }

      const rpcResult = await db.rpc("create_products_batch", {
        p_products: payloadsWithImages,
      });

      if (rpcResult.error) {
        const isMissingRpc =
          rpcResult.error.code === "PGRST202" ||
          rpcResult.error.code === "42883" ||
          rpcResult.error.message.toLowerCase().includes("create_products_batch");

        if (isMissingRpc) {
          // Single atomic INSERT statement in PostgreSQL protected by RLS.
          const insertResult = await db
            .from("products")
            .insert(payloadsWithImages)
            .select("*");
          savedRows = (insertResult.data as ProductRecord[] | null) ?? null;
          saveError = insertResult.error;
        } else {
          saveError = rpcResult.error;
        }
      } else {
        savedRows = (rpcResult.data as ProductRecord[] | null) ?? null;
      }

      if (saveError) {
        const lower = saveError.message.toLowerCase();
        if (lower.includes("jwt") || lower.includes("expired") || lower.includes("not authenticated")) {
          void onSessionExpired?.();
        }
        const formatted = formatProductDatabaseError(saveError.message);
        const cleanupError = await removeUploadedImages(db, uploadedPaths);
        setBatchError(
          `Could not save products: ${formatted}${
            cleanupError ? ` Image cleanup also failed: ${cleanupError}` : ""
          }`,
        );
        return;
      }

      if (!savedRows || savedRows.length !== payloadsWithImages.length) {
        const cleanupError = await removeUploadedImages(db, uploadedPaths);
        setBatchError(
          `Supabase did not confirm saving all products. Refresh and verify inventory before retrying.${
            cleanupError ? ` Image cleanup also failed: ${cleanupError}` : ""
          }`
        );
        return;
      }

      const refreshed = await refreshProductsList();
      if (!refreshed) {
        onProductsChange(
          [...savedRows, ...products].sort((a, b) => a.name.localeCompare(b.name))
        );
      }

      const count = savedRows.length;
      const successMessage = `${count} ${count === 1 ? "product" : "products"} saved successfully.`;
      setShowAddForm(false);
      setDrafts([createEmptyProductDraft(normalizedDefaultGst)]);
      setDraftImages({});
      setDraftImageErrors({});
      setDraftErrors({});
      setBatchError("");
      setBatchSuccess(successMessage);
      onNotice(successMessage);
    } catch (error) {
      const cleanupError = await removeUploadedImages(db, uploadedPaths);
      setBatchError(
        `Could not save products: ${
          error instanceof Error ? error.message : "Unexpected error"
        }${cleanupError ? ` Image cleanup also failed: ${cleanupError}` : ""}`
      );
    } finally {
      savingBatchRef.current = false;
      setSavingBatch(false);
    }
  };

  const openEditModal = (product: ProductRecord) => {
    setEditingProduct(product);
    setEditDraft(productToDraft(product, normalizedDefaultGst));
    setEditImage(null);
    setEditImageError("");
    setEditErrors({});
    setEditSubmitError("");
  };

  const closeEditModal = () => {
    if (savingEditRef.current) return;
    setEditingProduct(null);
    setEditImage(null);
    setEditImageError("");
    setEditErrors({});
    setEditSubmitError("");
  };

  const updateEditField = (field: ProductFieldKey, value: string) => {
    setEditDraft((current) => ({ ...current, [field]: value }));
    setEditErrors((current) => {
      if (!current[field] && !(field === "gross_weight" && current.net_weight)) {
        return current;
      }
      const next = { ...current };
      delete next[field];
      if (field === "gross_weight") {
        delete next.net_weight;
      }
      return next;
    });
    setEditSubmitError("");
  };

  const handleSaveEdit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editingProduct || savingEditRef.current) return;

    const imageError = editImage ? validateProductImage(editImage) : null;
    setEditImageError(imageError ?? "");
    if (imageError) {
      setEditSubmitError("Fix the highlighted product image error before saving.");
      return;
    }

    const validation = validateProductDraft(editDraft);
    if (!validation.valid) {
      setEditErrors(validation.errors);
      setEditSubmitError("Fix the highlighted validation errors before saving.");
      return;
    }

    if (!db) {
      setEditSubmitError("Cloud database is not configured. Changes were not saved.");
      return;
    }

    if (!online) {
      if (!authUserId) {
        setEditSubmitError("The signed-in shop account is unavailable. Changes were not saved.");
        return;
      }
      if (
        offlineOperations.some(
          (operation) =>
            operation.status !== "synced" &&
            operation.kind === "product.update" &&
            operation.payload.id === editingProduct.id,
        )
      ) {
        setEditSubmitError("This product already has an offline edit waiting to sync. Sync or resolve it before editing again.");
        return;
      }

      setSavingEdit(true);
      savingEditRef.current = true;
      try {
        const offlineImageUrl = editImage ? await fileToCompactDataUrl(editImage) : validation.payload.image_url;
        const offlinePayload = { ...validation.payload, image_url: offlineImageUrl };
        const expected = {
          name: editingProduct.name,
          product_type: editingProduct.product_type,
          category: editingProduct.category,
          purity: editingProduct.purity,
          gross_weight: Number(editingProduct.gross_weight),
          net_weight: Number(editingProduct.net_weight),
          purchase_price: Number(editingProduct.purchase_price ?? 0),
          sale_price: Number(editingProduct.sale_price),
          making_charge: Number(editingProduct.making_charge ?? 0),
          gst_rate: editingProduct.gst_rate ?? null,
          image_url: editingProduct.image_url ?? null,
        };
        const operation = createOfflineOperation(
          authUserId,
          "product.update",
          { id: editingProduct.id, ...offlinePayload, expected },
          pendingProductDependencies(offlineOperations, editingProduct.id),
        );
        await enqueueOfflineOperations([operation]);
        onOfflineOperationsApplied([operation.id]);
        const updatedProduct = {
          ...editingProduct,
          ...offlinePayload,
          updated_at: new Date().toISOString(),
        };
        onProductsChange(
          products.map((product) =>
            product.id === editingProduct.id ? updatedProduct : product,
          ),
        );
        setEditingProduct(null);
        onNotice(`Changes to "${updatedProduct.name}" saved on this device · pending sync`);
      } catch (error) {
        setEditSubmitError(
          `Could not save product offline: ${
            error instanceof Error ? error.message : "Local storage failed"
          }`,
        );
      } finally {
        savingEditRef.current = false;
        setSavingEdit(false);
      }
      return;
    }

    savingEditRef.current = true;
    setSavingEdit(true);
    setEditSubmitError("");

    let uploadedPath: string | null = null;
    try {
      let payload = validation.payload;
      if (editImage) {
        const uploaded = await uploadProductImage(db, editImage);
        uploadedPath = uploaded.path;
        payload = { ...payload, image_url: uploaded.url };
      }
      const { data, error } = await db
        .from("products")
        .update(payload)
        .eq("id", editingProduct.id)
        .select("*")
        .single();

      if (error) {
        const lower = error.message.toLowerCase();
        if (lower.includes("jwt") || lower.includes("expired")) {
          void onSessionExpired?.();
        }
        const cleanupError = uploadedPath ? await removeUploadedImages(db, [uploadedPath]) : null;
        setEditSubmitError(
          `Could not update product: ${formatProductDatabaseError(error.message)}${
            cleanupError ? ` Image cleanup also failed: ${cleanupError}` : ""
          }`,
        );
        return;
      }

      if (!data) {
        setEditSubmitError("Supabase returned no updated product record.");
        return;
      }

      const refreshed = await refreshProductsList();
      if (!refreshed) {
        onProductsChange(
          products.map((item) =>
            item.id === editingProduct.id ? (data as ProductRecord) : item
          )
        );
      }

      setEditingProduct(null);
      onNotice(`Updated "${(data as ProductRecord).name}"`);
    } catch (error) {
      const cleanupError = uploadedPath ? await removeUploadedImages(db, [uploadedPath]) : null;
      setEditSubmitError(
        `Could not update product: ${
          error instanceof Error ? error.message : "Unexpected error"
        }${cleanupError ? ` Image cleanup also failed: ${cleanupError}` : ""}`
      );
    } finally {
      savingEditRef.current = false;
      setSavingEdit(false);
    }
  };

  const openStockAdjustment = (product: ProductRecord) => {
    setStockAdjustProduct(product);
    setStockDelta("");
    setStockReason("");
    setStockThreshold(String(product.low_stock_threshold ?? 1));
    setStockAdjustError("");
  };

  const saveStockAdjustment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!db || !stockAdjustProduct || savingStockAdjustment) return;
    const delta = stockDelta.trim() ? Number(stockDelta) : 0;
    const threshold = Number(stockThreshold);
    if (!Number.isInteger(delta)) {
      setStockAdjustError("Stock change must be a whole number.");
      return;
    }
    if (!Number.isInteger(threshold) || threshold < 0) {
      setStockAdjustError("Low-stock alert quantity must be a whole number of 0 or greater.");
      return;
    }
    if (stockReason.trim().length > 200) {
      setStockAdjustError("Reason must be 200 characters or fewer.");
      return;
    }
    if (!online) {
      if (!authUserId) {
        setStockAdjustError("The signed-in shop account is unavailable. Stock was not changed.");
        return;
      }
      const nextStock = stockAdjustProduct.stock_qty + delta;
      if (nextStock < 0) {
        setStockAdjustError("Stock cannot be reduced below the quantity saved on this device.");
        return;
      }
      setSavingStockAdjustment(true);
      setStockAdjustError("");
      try {
        const operation = createOfflineOperation(
          authUserId,
          "stock.adjust",
          {
            product_id: stockAdjustProduct.id,
            quantity_delta: delta,
            reason: stockReason.trim() || "Manual stock adjustment",
            low_stock_threshold: threshold,
          },
          pendingProductDependencies(offlineOperations, stockAdjustProduct.id),
        );
        await enqueueOfflineOperations([operation]);
        onOfflineOperationsApplied([operation.id]);
        const updatedProduct = {
          ...stockAdjustProduct,
          stock_qty: nextStock,
          low_stock_threshold: threshold,
        };
        onProductsChange(
          products.map((product) =>
            product.id === updatedProduct.id ? updatedProduct : product,
          ),
        );
        setStockAdjustProduct(null);
        onNotice(`Stock change for "${updatedProduct.name}" saved on this device · pending sync`);
      } catch (error) {
        setStockAdjustError(
          `Stock was not changed offline: ${
            error instanceof Error ? error.message : "Local storage failed"
          }`,
        );
      } finally {
        setSavingStockAdjustment(false);
      }
      return;
    }
    setSavingStockAdjustment(true);
    setStockAdjustError("");
    try {
      const { data, error } = await db.rpc("adjust_product_stock", {
        p_product_id: stockAdjustProduct.id,
        p_quantity_delta: delta,
        p_reason: stockReason.trim() || "Manual stock adjustment",
        p_low_stock_threshold: threshold,
      });
      if (error) {
        const detail = error.message.toLowerCase().includes("adjust_product_stock")
          ? "Apply migration 20261127153000_product_inventory_management.sql in Supabase first."
          : error.message;
        setStockAdjustError(`Stock was not changed: ${detail}`);
        return;
      }
      if (!data) {
        setStockAdjustError("Supabase returned no updated stock record.");
        return;
      }
      const updatedProduct = data as ProductRecord;
      onProductsChange(products.map((product) =>
        product.id === updatedProduct.id ? updatedProduct : product
      ));
      setStockAdjustProduct(null);
      onNotice(`Stock updated for "${updatedProduct.name}"`);
    } catch (error) {
      setStockAdjustError(
        `Stock was not changed: ${error instanceof Error ? error.message : "Unexpected error"}`,
      );
    } finally {
      setSavingStockAdjustment(false);
    }
  };

  const openStockReport = async () => {
    if (!db || loadingStockReport) return;
    setStockReportOpen(true);
    setStockReportError("");
    if (!online) {
      setStockReportError("Stock movement history is not available offline.");
      return;
    }
    setLoadingStockReport(true);
    try {
      const { data, error } = await db
        .from("stock_movements")
        .select("id,product_id,quantity_change,stock_after,weight_change,weight_after,reason,created_at")
        .order("created_at", { ascending: false })
        .limit(500);
      if (error) {
        setStockReportError(
          error.message.toLowerCase().includes("stock_movements")
            ? "Apply migration 20261127153000_product_inventory_management.sql to enable stock movement history."
            : `Could not load stock movements: ${error.message}`,
        );
        return;
      }
      setStockMovements((data ?? []) as StockMovement[]);
    } catch (error) {
      setStockReportError(
        `Could not load stock movements: ${error instanceof Error ? error.message : "Unexpected error"}`,
      );
    } finally {
      setLoadingStockReport(false);
    }
  };

  const exportStockReport = () => {
    const rows = products.map((product) => [
      product.name,
      product.product_type,
      product.category,
      product.purity,
      product.gross_weight,
      product.net_weight,
      product.stock_qty,
      Number(product.net_weight) * Number(product.stock_qty),
      product.low_stock_threshold ?? 1,
      product.sale_price,
      product.purchase_price ?? 0,
    ]);
    downloadProductsCsv(
      "stock-report.csv",
      ["Product", "Type", "Category", "Purity", "Gross weight (g)", "Net weight (g)", "Available quantity", "Available net weight (g)", "Low-stock threshold", "Selling price", "Purchase price"],
      rows,
    );
  };

  const exportMovementReport = () => {
    downloadProductsCsv(
      "stock-movements.csv",
      ["Product", "Type", "Category", "Quantity change", "Stock after", "Weight change (g)", "Weight after (g)", "Reason", "Date"],
      stockMovements.map((movement) => {
        const product = products.find((item) => item.id === movement.product_id);
        return [
          product?.name ?? "Unknown product",
          product?.product_type ?? "",
          product?.category ?? "",
          movement.quantity_change,
          movement.stock_after,
          movement.weight_change,
          movement.weight_after,
          movement.reason,
          movement.created_at,
        ];
      }),
    );
  };

  const filteredProducts = products.filter(
    (product) =>
      (product.is_active !== false) !== showArchivedProducts &&
      `${product.name} ${product.product_type} ${product.category} ${product.purity}`
        .toLowerCase()
        .includes(searchTerm.trim().toLowerCase()),
  );
  const lowStockProducts = products.filter(
    (product) =>
      product.is_active !== false &&
      product.stock_qty <= (product.low_stock_threshold ?? 1),
  );

  return (
    <section className="panel module-panel products-panel">
      <div className="panel-head module-heading">
        <div>
          <h2>{t.productsTitle}</h2>
          <p>{t.productsDesc}</p>
        </div>
        {showAddForm ? (
          <button
            type="button"
            className="secondary-btn"
            disabled={savingBatch}
            onClick={closeAddForm}
          >
            {t.cancel}
          </button>
        ) : (
          <button type="button" className="primary-btn" onClick={openAddForm}>
            {t.addProductBtn}
          </button>
        )}
      </div>

      {lowStockProducts.length > 0 && (
        <div className="product-banner product-banner-warning" role="status">
          <span>
            {t.lowStockWarning} {lowStockProducts.length} {t.productsAtMin}
          </span>
          <button type="button" className="text-btn" onClick={() => setSearchTerm("")}>
            {t.viewInventory}
          </button>
        </div>
      )}

      <div className="product-report-actions">
        <button type="button" className="secondary-btn" onClick={exportStockReport}>
          {t.downloadStockReport}
        </button>
        <button type="button" className="secondary-btn" onClick={() => void openStockReport()}>
          {t.stockMovementHistory}
        </button>
      </div>

      {batchSuccess && !showAddForm && (
        <div className="product-banner product-banner-success" role="status">
          <span>✓ {batchSuccess}</span>
          <button type="button" onClick={() => setBatchSuccess("")} aria-label="Dismiss">
            ×
          </button>
        </div>
      )}

      {showAddForm && (
        <form className="product-batch-editor" onSubmit={handleSaveAll} noValidate>
          <div className="product-batch-head">
            <div>
              <h3>Add Products</h3>
              <p>New items start with zero stock. Use Stock adjustment to record received inventory.</p>
            </div>
            <span className="record-count">
              {drafts.length} {drafts.length === 1 ? "product" : "products"} in batch
            </span>
          </div>

          <div className="product-draft-list">
            {drafts.map((draft, index) => {
              const rowErrors = draftErrors[draft.clientId] ?? {};
              const hasRowErrors = Object.keys(rowErrors).length > 0;
              return (
                <div
                  key={draft.clientId}
                  className={`product-draft-card${
                    hasRowErrors ? " product-draft-card-error" : ""
                  }`}
                >
                  <div className="product-draft-card-head">
                    <strong>Product #{index + 1}</strong>
                    <button
                      type="button"
                      className="product-remove-btn"
                      disabled={drafts.length <= 1 || savingBatch}
                      aria-disabled={drafts.length <= 1 || savingBatch}
                      title={
                        drafts.length <= 1
                          ? "At least one product form is required"
                          : `Remove product #${index + 1}`
                      }
                      onClick={() => removeDraft(draft.clientId)}
                    >
                      <TrashIcon />
                      <span>Remove</span>
                    </button>
                  </div>

                  <ProductFieldsGrid
                    draft={draft}
                    errors={rowErrors}
                    disabled={savingBatch}
                    idPrefix={`add-product-${draft.clientId}`}
                    onChange={(field, value) =>
                      updateDraftField(draft.clientId, field, value)
                    }
                    imageFile={draftImages[draft.clientId] ?? null}
                    imageError={draftImageErrors[draft.clientId]}
                    onImageChange={(file) => updateDraftImage(draft.clientId, file)}
                  />
                </div>
              );
            })}
          </div>

          {batchError && (
            <div className="product-banner product-banner-error" role="alert">
              <span>{batchError}</span>
            </div>
          )}

          <div className="product-batch-actions">
            <button
              type="button"
              className="secondary-btn"
              disabled={savingBatch}
              onClick={addAnotherProduct}
            >
              {t.addAnotherProduct}
            </button>
            <div className="product-batch-submit-group">
              <button
                type="button"
                className="secondary-btn"
                disabled={savingBatch}
                onClick={closeAddForm}
              >
                {t.cancel}
              </button>
              <button type="submit" className="primary-btn" disabled={savingBatch}>
                {savingBatch
                  ? `${t.loading}`
                  : t.saveAllProducts}
              </button>
            </div>
          </div>
        </form>
      )}

      <div className="products-toolbar">
        <input
          className="search-input module-search"
          type="search"
          placeholder={t.searchProductsPlaceholder}
          value={searchTerm}
          onChange={(event) => setSearchTerm(event.target.value)}
        />
        <span className="record-count">
          {filteredProducts.length} of{" "}
          {showArchivedProducts ? archivedProductCount : activeProductCount}{" "}
          {showArchivedProducts ? "archived" : "active"} products
        </span>
        <button
          type="button"
          className="secondary-btn"
          onClick={() => setShowArchivedProducts((current) => !current)}
        >
          {showArchivedProducts
            ? `Active products (${activeProductCount})`
            : `Archived products (${archivedProductCount})`}
        </button>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>PRODUCT</th>
              <th>TYPE</th>
              <th>CATEGORY</th>
              <th>PURITY</th>
              <th>GROSS WT.</th>
              <th>NET WT.</th>
              <th>AVAILABLE STOCK</th>
              <th>AVAILABLE WT.</th>
              <th className="right">SALE PRICE</th>
              <th>ACTIONS</th>
            </tr>
          </thead>
          <tbody>
            {filteredProducts.map((product) => (
              <tr key={product.id}>
                <td>
                  <ProductImage
                    className="product-table-image"
                    src={product.image_url}
                    alt={`${product.name} product`}
                    width={44}
                    height={36}
                  />
                  <b>{product.name}</b>
                </td>
                <td>{product.product_type}</td>
                <td>{product.category}</td>
                <td>
                  <span className="purity-tag">{product.purity || "—"}</span>
                </td>
                <td>{product.gross_weight} g</td>
                <td>{product.net_weight} g</td>
                <td>
                  <span className={product.stock_qty <= (product.low_stock_threshold ?? 1) ? "stock-low" : "stock-ok"}>
                    {product.stock_qty}
                  </span>
                </td>
                <td>{(Number(product.net_weight) * Number(product.stock_qty)).toFixed(3)} g</td>
                <td className="right amount-cell">{money(product.sale_price)}</td>
                <td>
                  {product.is_active === false ? (
                    <button
                      type="button"
                      className="text-btn"
                      onClick={() => void setProductAvailability(product, true)}
                    >
                      {t.restoreBtn}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="text-btn"
                        title={`Adjust stock for ${product.name}`}
                        onClick={() => openStockAdjustment(product)}
                      >
                        {t.stockAdjustBtn}
                      </button>
                      <button
                        type="button"
                        className="row-more"
                        title={`Edit ${product.name}`}
                        aria-label={`Edit ${product.name}`}
                        onClick={() => openEditModal(product)}
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        className="text-btn danger-text"
                        onClick={() => void setProductAvailability(product, false)}
                      >
                        {t.delete}
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {!filteredProducts.length && (
          <div className="empty-block">
            <div>◇</div>
            <p>
              {searchTerm.trim()
                ? "No products match that search."
                : "No products in inventory yet."}
            </p>
            {!searchTerm.trim() && !showAddForm && (
              <button type="button" className="text-btn" onClick={openAddForm}>
                Add your first product →
              </button>
            )}
          </div>
        )}
      </div>

      {editingProduct && (
        <div className="modal-backdrop" onClick={closeEditModal}>
          <div className="modal modal-wide" onClick={(event) => event.stopPropagation()}>
            <div className="modal-title">
              <div>
                <h2>Edit product</h2>
                <p>Update product details and inventory values</p>
              </div>
              <button type="button" onClick={closeEditModal} aria-label="Close">
                ×
              </button>
            </div>
            <form onSubmit={handleSaveEdit} noValidate>
              <ProductFieldsGrid
                draft={editDraft}
                errors={editErrors}
                disabled={savingEdit}
                idPrefix={`edit-product-${editingProduct.id}`}
                onChange={updateEditField}
                imageFile={editImage}
                imageError={editImageError}
                onImageChange={(file) => {
                  setEditImage(file);
                  setEditImageError(file ? validateProductImage(file) ?? "" : "");
                  setEditSubmitError("");
                }}
              />
              {editSubmitError && (
                <div className="product-banner product-banner-error" role="alert">
                  <span>{editSubmitError}</span>
                </div>
              )}
              <div className="product-edit-actions">
                <button
                  type="button"
                  className="secondary-btn"
                  disabled={savingEdit}
                  onClick={closeEditModal}
                >
                  {t.cancel}
                </button>
                <button type="submit" className="primary-btn" disabled={savingEdit}>
                  {savingEdit ? t.loading : t.saveChanges}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {stockAdjustProduct && (
        <div className="modal-backdrop" onClick={() => !savingStockAdjustment && setStockAdjustProduct(null)}>
          <div className="modal stock-adjust-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-title">
              <div>
                <h2>Stock adjustment</h2>
                <p>{stockAdjustProduct.name} · current stock {stockAdjustProduct.stock_qty}</p>
              </div>
              <button
                type="button"
                onClick={() => setStockAdjustProduct(null)}
                disabled={savingStockAdjustment}
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <form onSubmit={saveStockAdjustment} className="stock-adjust-form">
              <label>
                Quantity change
                <input
                  className="form-input"
                  type="number"
                  step="1"
                  value={stockDelta}
                  onChange={(event) => setStockDelta(event.target.value)}
                  placeholder="Use a positive or negative whole number"
                />
              </label>
              <label>
                Low-stock alert at quantity
                <input
                  className="form-input"
                  type="number"
                  step="1"
                  min="0"
                  required
                  value={stockThreshold}
                  onChange={(event) => setStockThreshold(event.target.value)}
                />
              </label>
              <label>
                Reason (optional)
                <input
                  className="form-input"
                  type="text"
                  maxLength={200}
                  value={stockReason}
                  onChange={(event) => setStockReason(event.target.value)}
                  placeholder="e.g. Received stock, correction"
                />
              </label>
              {stockAdjustError && (
                <div className="product-banner product-banner-error" role="alert">
                  {stockAdjustError}
                </div>
              )}
              <div className="product-edit-actions">
                <button
                  type="button"
                  className="secondary-btn"
                  disabled={savingStockAdjustment}
                  onClick={() => setStockAdjustProduct(null)}
                >
                  Cancel
                </button>
                <button type="submit" className="primary-btn" disabled={savingStockAdjustment}>
                  {savingStockAdjustment ? "Saving…" : "Save stock adjustment"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {stockReportOpen && (
        <div className="modal-backdrop" onClick={() => setStockReportOpen(false)}>
          <div className="modal modal-wide stock-report-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-title">
              <div>
                <h2>Stock movement history</h2>
                <p>Latest 500 recorded stock and weight changes</p>
              </div>
              <button type="button" onClick={() => setStockReportOpen(false)} aria-label="Close">
                ×
              </button>
            </div>
            {stockReportError && (
              <div className="product-banner product-banner-error" role="alert">
                {stockReportError}
              </div>
            )}
            {loadingStockReport ? (
              <p>Loading stock movements…</p>
            ) : stockMovements.length === 0 && !stockReportError ? (
              <div className="empty-block">No stock movements have been recorded yet.</div>
            ) : (
              <>
                <div className="table-wrap">
                  <table className="stock-movement-table">
                    <thead>
                      <tr>
                        <th>PRODUCT</th><th>QUANTITY CHANGE</th><th>STOCK AFTER</th>
                        <th>WEIGHT CHANGE</th><th>REASON</th><th>DATE</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stockMovements.map((movement) => {
                        const product = products.find((item) => item.id === movement.product_id);
                        return (
                          <tr key={movement.id}>
                            <td>{product?.name ?? "Unknown product"}</td>
                            <td>{movement.quantity_change > 0 ? "+" : ""}{movement.quantity_change}</td>
                            <td>{movement.stock_after}</td>
                            <td>{Number(movement.weight_change).toFixed(3)} g</td>
                            <td>{movement.reason}</td>
                            <td>{new Date(movement.created_at).toLocaleString("en-IN")}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div className="product-edit-actions">
                  <button type="button" className="secondary-btn" onClick={exportMovementReport}>
                    Download movement report
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}