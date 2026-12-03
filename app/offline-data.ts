import type { OfflineOperation, OfflineWorkspaceData } from "./offline-store";

type Row = Record<string, unknown>;

function isRow(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rows(values: unknown[]): Row[] {
  return values.filter(isRow);
}

function upsertById(values: unknown[], row: Row): unknown[] {
  const id = row.id;
  return [
    row,
    ...values.filter((value) => !isRow(value) || value.id !== id),
  ];
}

function upsertSale(values: unknown[], sale: Row): unknown[] {
  return [
    sale,
    ...values.filter(
      (value) =>
        !isRow(value) ||
        (value.id !== sale.id && value.invoice_no !== sale.invoice_no),
    ),
  ];
}

function recordSaleStock(data: OfflineWorkspaceData, operation: OfflineOperation): OfflineWorkspaceData {
  const items = operation.payload.items;
  if (!Array.isArray(items)) return data;
  const decrements = new Map<string, number>();
  for (const item of items) {
    if (!isRow(item) || typeof item.product_id !== "string" || !item.product_id || item.is_custom === true) continue;
    const quantity = Number(item.qty);
    if (Number.isInteger(quantity) && quantity > 0) {
      decrements.set(
        item.product_id,
        (decrements.get(item.product_id) ?? 0) + quantity,
      );
    }
  }
  return {
    ...data,
    products: rows(data.products).map((product) => {
      const quantity = decrements.get(String(product.id));
      if (quantity === undefined) return product;
      return {
        ...product,
        stock_qty: Math.max(0, Number(product.stock_qty) - quantity),
      };
    }),
  };
}

export function applyOfflineOperationToWorkspace(
  current: OfflineWorkspaceData,
  operation: OfflineOperation,
): OfflineWorkspaceData {
  const result = isRow(operation.result) ? operation.result : null;
  const payload = operation.payload;

  if (operation.kind === "sale.create") {
    if (operation.status === "synced" && result) {
      return { ...current, sales: upsertSale(current.sales, result) };
    }
    const sale = {
      ...payload,
      id: operation.id,
      created_at: new Date(operation.createdAt).toISOString(),
      offline_pending: true,
    };
    let data = { ...current, sales: upsertSale(current.sales, sale) };
    data = recordSaleStock(data, operation);
    if (typeof payload.customer_id === "string" && payload.customer_id) {
      data = {
        ...data,
        customers: rows(data.customers).map((customer) =>
          customer.id === payload.customer_id
            ? {
                ...customer,
                outstanding: Math.max(
                  0,
                  Number(customer.outstanding ?? 0) +
                    Number(payload.total ?? 0) -
                    Number(payload.received_amount ?? 0),
                ),
              }
            : customer,
        ),
      };
    }
    return data;
  }

  if (operation.kind.startsWith("customer.create.")) {
    const customer = operation.status === "synced" && result
      ? result
      : { ...payload, outstanding: 0 };
    return { ...current, customers: upsertById(current.customers, customer) };
  }

  if (operation.kind === "product.create") {
    const product = operation.status === "synced" && result
      ? result
      : payload;
    return { ...current, products: upsertById(current.products, product) };
  }

  if (operation.kind === "product.update") {
    const product = operation.status === "synced" && result
      ? result
      : (() => {
          const changes = Object.fromEntries(
            Object.entries(payload).filter(([key]) => key !== "expected"),
          );
          return {
            ...rows(current.products).find((row) => row.id === payload.id),
            ...changes,
          };
        })();
    return { ...current, products: upsertById(current.products, product) };
  }

  if (operation.kind === "stock.adjust") {
    if (operation.status === "synced" && result) {
      return { ...current, products: upsertById(current.products, result) };
    }
    return {
      ...current,
      products: rows(current.products).map((product) =>
        product.id === payload.product_id
          ? {
              ...product,
              stock_qty: Number(product.stock_qty) + Number(payload.quantity_delta),
              low_stock_threshold: Number(payload.low_stock_threshold),
            }
          : product,
      ),
    };
  }

  if (operation.kind === "purchase.create") {
    if (operation.status === "synced" && result) {
      const purchase = isRow(result.purchase) ? result.purchase : null;
      const savedProducts = Array.isArray(result.products)
        ? result.products.filter(isRow)
        : [];
      return {
        ...current,
        purchases: purchase
          ? upsertById(current.purchases, purchase)
          : current.purchases,
        products: savedProducts.reduce(
          (products, product) => upsertById(products, product),
          current.products,
        ),
      };
    }

    const purchase: Row = {
      id: payload.id,
      supplier_name: payload.supplier_name,
      total: payload.total,
      items: payload.items,
      created_at: new Date(operation.createdAt).toISOString(),
      offline_pending: true,
    };
    let nextProducts = current.products;
    if (Array.isArray(payload.items)) {
      for (const item of payload.items) {
        if (!isRow(item)) continue;
        if (item.new_product === true) {
          nextProducts = upsertById(nextProducts, {
            ...item,
            id: item.id,
            stock_qty: Number(item.qty ?? 1),
          });
        } else if (typeof item.product_id === "string") {
          nextProducts = rows(nextProducts).map((product) =>
            product.id === item.product_id
              ? { ...product, stock_qty: Number(product.stock_qty) + Number(item.qty ?? 1) }
              : product,
          );
        }
      }
    }
    return {
      ...current,
      purchases: upsertById(current.purchases, purchase),
      products: nextProducts,
    };
  }

  return current;
}
