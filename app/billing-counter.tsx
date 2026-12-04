"use client";

import { useRef, useState, type Dispatch, type SetStateAction, type FormEvent } from "react";
import Image from "next/image";
import ProductImage from "./product-image";
import { UI_TEXT, type Language } from "./i18n";

export type CounterProduct = {
  id: string;
  name: string;
  product_type?: string;
  category: string;
  purity: string;
  gross_weight: number;
  net_weight: number;
  stock_qty: number;
  sale_price: number;
  image_url?: string | null;
  barcode?: string | null;
  making_charge?: number;
  wastage?: number;
  gst_rate?: number | null;
  is_active?: boolean;
};

export type CounterCustomer = {
  id: string;
  name: string;
  phone: string;
  address?: string;
  gst_number?: string;
};

export type CounterItem = {
  product_id: string | null;
  is_custom?: boolean;
  hsn_code?: string;
  name: string;
  category: string;
  purity: string;
  gross_weight: number;
  net_weight: number;
  stone_weight?: number;
  rate: number;
  making: number;
  wastage: number;
  qty: number;
  stock_qty: number;
};

const cash = (n: number) =>
  `₹${(Number(n) || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

const CATEGORY_FILTER_OPTIONS: { key: string; hi: string; en: string }[] = [
  { key: "All", hi: "सभी", en: "All" },
  { key: "Gold", hi: "सोना", en: "Gold" },
  { key: "Diamond", hi: "हीरा", en: "Diamond" },
  { key: "Silver", hi: "चांदी", en: "Silver" },
  { key: "Chains", hi: "चेन", en: "Chains" },
  { key: "Rings", hi: "अंगूठी", en: "Rings" },
  { key: "Earrings", hi: "झुमके", en: "Earrings" },
];

const emptyCustomForm = {
  name: "",
  category: "Gold",
  purity: "22K",
  hsn_code: "711319",
  qty: "1",
  gross_weight: "",
  net_weight: "",
  stone_weight: "0",
  rate: "",
  making: "0",
  wastage: "0",
};

export default function BillingCounter(p: {
  lang?: Language;
  products: CounterProduct[];
  customers: CounterCustomer[];
  items: CounterItem[];
  setItems: Dispatch<SetStateAction<CounterItem[]>>;
  customerId: string;
  selectCustomer: (id: string) => void;
  customerName: string;
  phone: string;
  address: string;
  gst: string;
  currentDate: Date | null;
  query: string;
  setQuery: (value: string) => void;
  category: string;
  setCategory: (value: string) => void;
  search: string;
  setSearch: (value: string) => void;
  discount: number;
  setDiscount: (value: number) => void;
  taxRate: string;
  setTaxRate: (value: string) => void;
  making: number;
  wastage: number;
  subtotal: number;
  tax: number;
  total: number;
  payment: string;
  setPayment: (value: string) => void;
  received: number;
  setReceived: (value: number) => void;
  invoicePrefix: string;
  shopGst?: string;
  editingInvoice: string | null;
  onCancelEdit: () => void;
  onNewCustomer: () => void;
  onNewBill: () => void;
  onSave: () => void;
  onPrint: () => void;
  onNotice: (message: string) => void;
}) {
  const lang = p.lang ?? "hi";
  const t = UI_TEXT[lang];

  const results = p.customers.filter(
    (c) =>
      !p.query ||
      `${c.name} ${c.phone ?? ""}`
        .toLowerCase()
        .includes(p.query.toLowerCase()),
  );
  const products = p.products.filter(
    (x) =>
      x.is_active !== false &&
      x.stock_qty > 0 &&
      (p.category === "All" ||
        x.product_type?.toLowerCase() === p.category.toLowerCase() ||
        x.category.toLowerCase() === p.category.toLowerCase() ||
        (["Chains", "Rings", "Earrings"].includes(p.category) &&
          x.name.toLowerCase().includes(p.category.toLowerCase()))) &&
      `${x.name} ${x.product_type ?? ""} ${x.category} ${x.purity} ${x.barcode ?? ""}`
        .toLowerCase()
        .includes(p.search.toLowerCase()),
  );
  const add = (x: CounterProduct) => {
    const old = p.items.find((i) => !i.is_custom && i.product_id === x.id);
    if (old) {
      if (old.qty >= x.stock_qty)
        return p.onNotice(
          lang === "hi"
            ? "उपलब्ध स्टॉक सीमा पूरी हो गई है"
            : "Available stock limit reached",
        );
      p.setItems((v) =>
        v.map((i) =>
          !i.is_custom && i.product_id === x.id ? { ...i, qty: i.qty + 1 } : i,
        ),
      );
      return;
    }
    p.setItems((v) => [
      ...v,
      {
        product_id: x.id,
        is_custom: false,
        hsn_code: "711319",
        name: x.name,
        category: x.category,
        purity: x.purity,
        gross_weight: Number(x.gross_weight),
        net_weight: Number(x.net_weight),
        stone_weight: 0,
        rate: x.net_weight
          ? Math.round(x.sale_price / x.net_weight)
          : x.sale_price,
        making: Number(x.making_charge ?? 0),
        wastage: Number(x.wastage ?? 0),
        qty: 1,
        stock_qty: x.stock_qty,
      },
    ]);
  };

  const [selected, setSelected] = useState(-1);
  const [editingItemIndex, setEditingItemIndex] = useState<number | null>(null);
  const [showCustomForm, setShowCustomForm] = useState(false);
  const [customForm, setCustomForm] = useState(emptyCustomForm);
  const [customerMissingError, setCustomerMissingError] = useState(false);
  const discountInputRef = useRef<HTMLInputElement | null>(null);
  const customerSelectRef = useRef<HTMLSelectElement | null>(null);
  const showCustomerError = customerMissingError && !p.customerId;

  const promptCustomerSelection = () => {
    setCustomerMissingError(true);
    customerSelectRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    customerSelectRef.current?.focus();
    p.onNotice(t.selectCustomerError);
  };

  const edit = () => {
    if (!p.items[selected])
      return p.onNotice(
        lang === "hi"
          ? "पहले बिल से कोई आइटम चुनें"
          : "Select a bill item first",
      );
    setEditingItemIndex(selected);
  };

  const addCustomItem = (e: FormEvent) => {
    e.preventDefault();
    const name = customForm.name.trim();
    if (!name) {
      return p.onNotice(
        lang === "hi" ? "कस्टम आइटम का नाम लिखें" : "Enter custom item name",
      );
    }
    const qty = Math.max(1, Math.round(Number(customForm.qty) || 1));
    const gross = Math.max(0, Number(customForm.gross_weight) || 0);
    const net =
      customForm.net_weight.trim() !== ""
        ? Math.max(0, Number(customForm.net_weight) || 0)
        : gross;
    const stone = Math.max(0, Number(customForm.stone_weight) || 0);
    const rate = Math.max(0, Number(customForm.rate) || 0);
    const making = Math.max(0, Number(customForm.making) || 0);
    const wastage = Math.max(0, Number(customForm.wastage) || 0);

    p.setItems((v) => [
      ...v,
      {
        product_id: null,
        is_custom: true,
        hsn_code: customForm.hsn_code.trim() || "711319",
        name,
        category: customForm.category || "Gold",
        purity: customForm.purity.trim() || "22K",
        gross_weight: gross,
        net_weight: net,
        stone_weight: stone,
        rate,
        making,
        wastage,
        qty,
        stock_qty: 999999,
      },
    ]);
    setCustomForm(emptyCustomForm);
    setShowCustomForm(false);
    p.onNotice(
      lang === "hi"
        ? `"${name}" कस्टम बिल में जोड़ा गया`
        : `"${name}" added to bill`,
    );
  };

  const customPreviewTotal = (() => {
    const qty = Math.max(1, Math.round(Number(customForm.qty) || 1));
    const net =
      customForm.net_weight.trim() !== ""
        ? Math.max(0, Number(customForm.net_weight) || 0)
        : Math.max(0, Number(customForm.gross_weight) || 0);
    const rate = Math.max(0, Number(customForm.rate) || 0);
    const making = Math.max(0, Number(customForm.making) || 0);
    const wastage = Math.max(0, Number(customForm.wastage) || 0);
    return (rate * net + making + wastage) * qty;
  })();

  return (
    <div className="counter-screen">
      {p.editingInvoice && (
        <div className="billing-edit-banner">
          <b>
            {t.editingBannerPrefix} {p.editingInvoice}
          </b>
          <span>{t.editingBannerHint}</span>
          <button type="button" onClick={p.onCancelEdit}>
            {t.cancelEditBtn}
          </button>
        </div>
      )}
      <div className="counter-grid">
        <section className="counter-products">
          <div className="counter-search">
            <input
              placeholder={t.searchJewelleryPlaceholder}
              value={p.search}
              onChange={(e) => p.setSearch(e.target.value)}
            />
            <button
              type="button"
              className="counter-barcode-btn"
              title={t.scanBarcode}
              onClick={() => {
                const v = window.prompt(t.scanBarcode);
                if (v) p.setSearch(v);
              }}
            >
              ▥
            </button>
            <button
              type="button"
              className="custom-item-trigger"
              onClick={() => setShowCustomForm(true)}
            >
              <span>＋</span>
              {lang === "hi" ? "कस्टम आइटम" : "Custom Item"}
            </button>
          </div>
          <div className="category-filters">
            {CATEGORY_FILTER_OPTIONS.map((c) => (
              <button
                type="button"
                className={p.category === c.key ? "selected" : ""}
                key={c.key}
                onClick={() => p.setCategory(c.key)}
              >
                {lang === "hi" ? c.hi : c.en}
              </button>
            ))}
          </div>
          <div className="counter-product-grid">
            {products.map((x) => (
              <button
                type="button"
                className="counter-product"
                key={x.id}
                onClick={() => add(x)}
              >
                <span className="counter-product-image">
                  <ProductImage
                    src={x.image_url}
                    alt={x.name}
                    width={180}
                    height={115}
                    className="counter-product-thumb"
                  />
                </span>
                <b>{x.name}</b>
                <strong>{cash(x.sale_price)}</strong>
                <small>
                  {x.purity} · {x.net_weight}g · {x.stock_qty} {t.inStock}
                </small>
              </button>
            ))}
          </div>
          {!products.length && (
            <div className="counter-empty">
              {t.noStockProducts}
              <br />
              {t.canUseCustomBtn}
            </div>
          )}
        </section>

        <section className="counter-bill">
          <div className="counter-bill-head">
            <span>{t.billColHash}</span>
            <span>{t.billColItem}</span>
            <span>{t.billColQty}</span>
            <span>{t.billColRate}</span>
            <span>{t.billColAmount}</span>
          </div>
          <div className="counter-lines">
            {p.items.map((x, i) => (
              <div
                className={
                  selected === i ? "counter-line selected" : "counter-line"
                }
                key={`${x.product_id ?? "custom"}-${i}`}
                onClick={() => {
                  setSelected(i);
                  setEditingItemIndex(null);
                }}
              >
                <span>{i + 1}</span>
                <b>
                  {x.name}
                  <small>
                    {x.net_weight}g · {x.purity}
                    {x.is_custom
                      ? lang === "hi"
                        ? " · कस्टम"
                        : " · Custom"
                      : ""}
                  </small>
                </b>
                <input
                  aria-label="Quantity"
                  type="number"
                  min="1"
                  max={x.is_custom ? undefined : x.stock_qty}
                  value={x.qty}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) =>
                    p.setItems((v) =>
                      v.map((item, j) =>
                        j === i
                          ? {
                              ...item,
                              qty: item.is_custom
                                ? Math.max(1, Number(e.target.value))
                                : Math.min(
                                    item.stock_qty,
                                    Math.max(1, Number(e.target.value)),
                                  ),
                            }
                          : item,
                      ),
                    )
                  }
                />
                <input
                  aria-label="Rate per gram"
                  type="number"
                  value={x.rate}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) =>
                    p.setItems((v) =>
                      v.map((item, j) =>
                        j === i
                          ? { ...item, rate: Number(e.target.value) }
                          : item,
                      ),
                    )
                  }
                />
                <strong>
                  {cash((x.rate * x.net_weight + x.making + x.wastage) * x.qty)}
                </strong>
              </div>
            ))}
            {!p.items.length && (
              <div className="counter-empty">{t.selectJewelleryStart}</div>
            )}
          </div>
          <div className="counter-controls">
            <button
              type="button"
              onClick={() => {
                p.setItems((v) => v.filter((_, i) => i !== selected));
                setEditingItemIndex(null);
                setSelected(-1);
              }}
            >
              ▤ &nbsp;{t.removeBtn}
            </button>
            <button type="button" onClick={edit}>
              ✎ &nbsp;{t.editItemBtn}
            </button>
            <button
              type="button"
              onClick={() => {
                discountInputRef.current?.focus();
                discountInputRef.current?.select();
              }}
            >
              % &nbsp;{t.discountBtn}
            </button>
            <button type="button" onClick={() => setShowCustomForm(true)}>
              ＋ &nbsp;{lang === "hi" ? "कस्टम" : "Custom"}
            </button>
          </div>
          {editingItemIndex !== null && p.items[editingItemIndex] && (
            <div className="counter-item-editor">
              <b>
                {lang === "hi" ? "संपादित करें:" : "Edit"}{" "}
                {p.items[editingItemIndex].name}
              </b>
              <label>
                {t.customItemPurity}
                <input
                  value={p.items[editingItemIndex].purity}
                  onChange={(e) =>
                    p.setItems((v) =>
                      v.map((item, i) =>
                        i === editingItemIndex
                          ? { ...item, purity: e.target.value }
                          : item,
                      ),
                    )
                  }
                />
              </label>
              <label>
                {t.customItemHsn}
                <input
                  value={p.items[editingItemIndex].hsn_code ?? "711319"}
                  onChange={(e) =>
                    p.setItems((v) =>
                      v.map((item, i) =>
                        i === editingItemIndex
                          ? { ...item, hsn_code: e.target.value }
                          : item,
                      ),
                    )
                  }
                />
              </label>
              <label>
                {t.customItemGrossWt}
                <input
                  type="number"
                  min="0"
                  step="0.001"
                  value={p.items[editingItemIndex].gross_weight}
                  onChange={(e) =>
                    p.setItems((v) =>
                      v.map((item, i) =>
                        i === editingItemIndex
                          ? { ...item, gross_weight: Number(e.target.value) }
                          : item,
                      ),
                    )
                  }
                />
              </label>
              <label>
                {t.customItemNetWt}
                <input
                  type="number"
                  min="0"
                  step="0.001"
                  value={p.items[editingItemIndex].net_weight}
                  onChange={(e) =>
                    p.setItems((v) =>
                      v.map((item, i) =>
                        i === editingItemIndex
                          ? { ...item, net_weight: Number(e.target.value) }
                          : item,
                      ),
                    )
                  }
                />
              </label>
              <label>
                {t.customItemStoneWt}
                <input
                  type="number"
                  min="0"
                  step="0.001"
                  value={p.items[editingItemIndex].stone_weight ?? 0}
                  onChange={(e) =>
                    p.setItems((v) =>
                      v.map((item, i) =>
                        i === editingItemIndex
                          ? { ...item, stone_weight: Number(e.target.value) }
                          : item,
                      ),
                    )
                  }
                />
              </label>
              <label>
                {t.customItemRate}
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={p.items[editingItemIndex].rate}
                  onChange={(e) =>
                    p.setItems((v) =>
                      v.map((item, i) =>
                        i === editingItemIndex
                          ? { ...item, rate: Number(e.target.value) }
                          : item,
                      ),
                    )
                  }
                />
              </label>
              <label>
                {t.customItemMaking}
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={p.items[editingItemIndex].making}
                  onChange={(e) =>
                    p.setItems((v) =>
                      v.map((item, i) =>
                        i === editingItemIndex
                          ? { ...item, making: Number(e.target.value) }
                          : item,
                      ),
                    )
                  }
                />
              </label>
              <label>
                {t.customItemWastage}
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={p.items[editingItemIndex].wastage}
                  onChange={(e) =>
                    p.setItems((v) =>
                      v.map((item, i) =>
                        i === editingItemIndex
                          ? { ...item, wastage: Number(e.target.value) }
                          : item,
                      ),
                    )
                  }
                />
              </label>
              <button
                type="button"
                className="text-btn"
                onClick={() => setEditingItemIndex(null)}
              >
                {t.doneBtn}
              </button>
            </div>
          )}
          <div className="counter-totals">
            <div>
              <span>{t.subtotalLabel}</span>
              <b>{cash(p.subtotal)}</b>
            </div>
            <div>
              <span className="totals-inline-label">
                {t.discountLabel}
                <span className="totals-chip-input">
                  <i>₹</i>
                  <input
                    ref={discountInputRef}
                    aria-label="Discount amount"
                    type="number"
                    min="0"
                    step="1"
                    value={p.discount || ""}
                    placeholder="0"
                    onChange={(e) =>
                      p.setDiscount(Math.max(0, Number(e.target.value) || 0))
                    }
                  />
                </span>
              </span>
              <b className="discount-value">− {cash(p.discount)}</b>
            </div>
            <div>
              <span>{t.makingChargesLabel}</span>
              <b>{cash(p.making)}</b>
            </div>
            <div>
              <span className="totals-inline-label">
                GST
                <span className="totals-chip-input totals-gst-chip">
                  <input
                    aria-label="GST rate"
                    type="number"
                    min="0"
                    max="100"
                    step="0.01"
                    value={p.taxRate}
                    onChange={(e) => p.setTaxRate(e.target.value)}
                  />
                  <i>%</i>
                </span>
              </span>
              <b className="gst-value">{cash(p.tax)}</b>
            </div>
            <div className="counter-grand">
              <span>{t.totalAmountLabel}</span>
              <b>{cash(p.total)}</b>
            </div>
          </div>
        </section>

        <aside className="counter-preview">
          <div className="preview-paper">
            <div className="preview-brand">
              <Image
                src="/naveen-jewellers-logo.png"
                alt="Naveen Jewellers"
                width={2206}
                height={713}
                style={{ width: 92, height: "auto" }}
              />
              <strong>नवीन ज्वेलर्स</strong>
              <span>रतलामी सोने, चांदी के फैन्सी आभूषणों के निर्माता एवं विक्रेता</span>
              <small>C1/31 आवास नगर, देवास (म.प्र.)</small>
              {p.shopGst?.trim() && <small>GST NO. {p.shopGst.trim()}</small>}
            </div>
            <div className="preview-meta">
              <span>
                {lang === "hi" ? "बिल नं.:" : "Invoice No:"}{" "}
                {p.editingInvoice ?? `${p.invoicePrefix} · सेव पर बनेगा`}
              </span>
              <span>{p.currentDate?.toLocaleDateString("en-IN")}</span>
            </div>
            <div className={`preview-customer${showCustomerError ? " preview-customer-required" : ""}`}>
              <label>
                {t.previewCustomerLabel} <span className="required-star">*</span>
              </label>
              <input
                value={p.query}
                placeholder={t.searchNameMobilePlaceholder}
                onChange={(e) => p.setQuery(e.target.value)}
              />
              <select
                ref={customerSelectRef}
                value={p.customerId}
                onChange={(e) => {
                  p.selectCustomer(e.target.value);
                  if (e.target.value) setCustomerMissingError(false);
                }}
              >
                <option value="">{t.selectCustomerOption}</option>
                {results.map((c) => (
                  <option value={c.id} key={c.id}>
                    {c.name} · {c.phone}
                  </option>
                ))}
              </select>
              {p.query && (
                <div className="customer-results">
                  {results.slice(0, 5).map((c) => (
                    <button
                      type="button"
                      key={c.id}
                      onClick={() => {
                        p.selectCustomer(c.id);
                        p.setQuery("");
                        setCustomerMissingError(false);
                      }}
                    >
                      {c.name} · {c.phone}
                    </button>
                  ))}
                  {!results.length && (
                    <span>
                      {lang === "hi"
                        ? "कोई ग्राहक नहीं मिला"
                        : "No customer match"}
                    </span>
                  )}
                </div>
              )}
              <button
                type="button"
                className="new-customer-inline"
                onClick={p.onNewCustomer}
              >
                {t.addCustomerInline}
              </button>
              {p.customerId ? (
                <div>
                  {`${p.customerName} · ${p.phone || (lang === "hi" ? "मोबाइल नहीं" : "No mobile")}`}
                  {p.address && (
                    <>
                      <br />
                      {p.address}
                    </>
                  )}
                  {p.gst && (
                    <>
                      <br />
                      GSTIN {p.gst}
                    </>
                  )}
                </div>
              ) : (
                <div
                  className={`customer-required-msg${showCustomerError ? " error" : ""}`}
                >
                  {t.customerRequiredHint}
                </div>
              )}
            </div>
            <table className="preview-table">
              <thead>
                <tr>
                  <th>{t.billColItem}</th>
                  <th>{t.billColQty}</th>
                  <th>{t.billColRate}</th>
                  <th>{t.billColAmount}</th>
                </tr>
              </thead>
              <tbody>
                {p.items.map((x, i) => (
                  <tr key={i}>
                    <td>
                      {x.name}
                      <small>
                        {x.net_weight}g {x.purity}
                      </small>
                    </td>
                    <td>{x.qty}</td>
                    <td>{cash(x.rate)}</td>
                    <td>
                      {cash(
                        (x.rate * x.net_weight + x.making + x.wastage) * x.qty,
                      )}
                    </td>
                  </tr>
                ))}
                {!p.items.length && (
                  <tr>
                    <td colSpan={4} className="preview-empty">
                      {t.noItemsAdded}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            <div className="preview-totals">
              <span>
                {t.subtotalLabel} <b>{cash(p.subtotal)}</b>
              </span>
              <span>
                {t.discountLabel} <b>− {cash(p.discount)}</b>
              </span>
              <span>
                {t.makingChargesLabel} <b>{cash(p.making)}</b>
              </span>
              <span>
                {t.wastageChargesLabel} <b>{cash(p.wastage)}</b>
              </span>
              <span>
                GST ({p.taxRate || "0"}%) <b>{cash(p.tax)}</b>
              </span>
              <strong>
                {t.grandTotalLabel} <b>{cash(p.total)}</b>
              </strong>
            </div>
            <div className="preview-thanks">
              {t.paymentCol}: {p.payment}
              <br />
              {t.thankYouPrint}
            </div>
          </div>
        </aside>
      </div>

      <div className="counter-bottom">
        <section className="counter-pay">
          <b>{t.paymentModeTitle}</b>
          <div>
            {[
              { label: t.cashMode, value: "Cash", icon: "▣" },
              { label: t.cardMode, value: "Card", icon: "▰" },
              { label: t.upiMode, value: "UPI", icon: "◈" },
              { label: t.splitMode, value: "Split", icon: "↕" },
            ].map((x) => (
              <button
                type="button"
                className={p.payment === x.value ? "pay-selected" : ""}
                key={x.value}
                onClick={() => p.setPayment(x.value)}
              >
                <span>{x.icon}</span>
                {x.label}
              </button>
            ))}
          </div>
        </section>
        <section className="counter-received">
          <label>
            {t.receivedAmountLabel}
            <input
              type="number"
              min="0"
              value={p.received}
              onChange={(e) => p.setReceived(Number(e.target.value))}
            />
          </label>
          <label>
            {t.changeReturnLabel}
            <input
              readOnly
              value={cash(Math.max(0, p.received - p.total))}
            />
          </label>
        </section>
        <section className="counter-actions">
          <button
            type="button"
            className={!p.customerId ? "needs-customer" : ""}
            title={!p.customerId ? t.selectCustomerError : ""}
            onClick={() => {
              if (!p.customerId) {
                promptCustomerSelection();
                return;
              }
              p.onPrint();
            }}
          >
            ▣<span>{t.printReceiptBtn}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              if (!p.items.length) {
                p.onSave();
                return;
              }
              if (!p.customerId) {
                promptCustomerSelection();
                return;
              }
              p.onSave();
            }}
          >
            ▤<span>{p.editingInvoice ? t.updateBillBtn : t.saveBillBtn}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setEditingItemIndex(null);
              setSelected(-1);
              setCustomerMissingError(false);
              p.setItems([]);
              p.setDiscount(0);
              p.setReceived(0);
              p.selectCustomer("");
              p.onNewBill();
            }}
          >
            ✓<span>{t.newBillBtn}</span>
          </button>
        </section>
      </div>

      {showCustomForm && (
        <div
          className="modal-backdrop"
          onClick={() => setShowCustomForm(false)}
        >
          <div
            className="modal modal-wide custom-item-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="custom-item-modal-head">
              <div className="custom-item-modal-badge">◇</div>
              <div>
                <h2>{t.addCustomItemTitle}</h2>
                <p>{t.addCustomItemDesc}</p>
              </div>
              <button
                type="button"
                className="custom-item-close"
                onClick={() => setShowCustomForm(false)}
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <form onSubmit={addCustomItem} className="custom-item-form">
              <div className="custom-item-section">
                <div className="custom-item-section-title">
                  {lang === "hi" ? "1. आइटम विवरण" : "1. Item Details"}
                </div>
                <div className="custom-item-grid custom-item-grid-details">
                  <div className="product-field custom-span-2">
                    <label className="field-label">{t.customItemName}</label>
                    <input
                      className="form-input"
                      required
                      autoFocus
                      value={customForm.name}
                      onChange={(e) =>
                        setCustomForm({ ...customForm, name: e.target.value })
                      }
                      placeholder={
                        lang === "hi"
                          ? "जैसे: सोने की नथ / चांदी पायल"
                          : "e.g. Gold Nosepin, Silver Payal"
                      }
                    />
                  </div>
                  <div className="product-field">
                    <label className="field-label">{t.customItemMetal}</label>
                    <input
                      className="form-input"
                      type="text"
                      list="custom-metal-category-options"
                      value={customForm.category}
                      onChange={(e) => {
                        const val = e.target.value;
                        const lower = val.trim().toLowerCase();
                        setCustomForm({
                          ...customForm,
                          category: val,
                          purity:
                            lower === "silver"
                              ? "925"
                              : lower === "diamond"
                                ? "VVS1"
                                : lower === "gold"
                                  ? "22K"
                                  : customForm.purity,
                        });
                      }}
                      placeholder={
                        lang === "hi"
                          ? "जैसे: Gold, Silver, Ring, Chain"
                          : "e.g. Gold, Silver, Ring, Chain"
                      }
                    />
                    <datalist id="custom-metal-category-options">
                      <option value="Gold" />
                      <option value="Silver" />
                      <option value="Diamond" />
                      <option value="Ring" />
                      <option value="Necklace" />
                      <option value="Chain" />
                      <option value="Earrings" />
                      <option value="Nosepin" />
                      <option value="Bangles" />
                      <option value="Payal" />
                      <option value="Other" />
                    </datalist>
                  </div>
                  <div className="product-field">
                    <label className="field-label">{t.customItemPurity}</label>
                    <input
                      className="form-input"
                      value={customForm.purity}
                      onChange={(e) =>
                        setCustomForm({ ...customForm, purity: e.target.value })
                      }
                      placeholder="22K / 18K / 925"
                    />
                  </div>
                  <div className="product-field">
                    <label className="field-label">{t.customItemHsn}</label>
                    <input
                      className="form-input"
                      value={customForm.hsn_code}
                      onChange={(e) =>
                        setCustomForm({ ...customForm, hsn_code: e.target.value })
                      }
                      placeholder="711319"
                    />
                  </div>
                </div>
              </div>

              <div className="custom-item-section">
                <div className="custom-item-section-title">
                  {lang === "hi" ? "2. वजन और मात्रा" : "2. Weights & Quantity"}
                </div>
                <div className="custom-item-grid custom-item-grid-4">
                  <div className="product-field">
                    <label className="field-label">{t.customItemQty}</label>
                    <input
                      className="form-input"
                      type="number"
                      min="1"
                      step="1"
                      value={customForm.qty}
                      onChange={(e) =>
                        setCustomForm({ ...customForm, qty: e.target.value })
                      }
                    />
                  </div>
                  <div className="product-field">
                    <label className="field-label">{t.customItemGrossWt}</label>
                    <input
                      className="form-input"
                      type="number"
                      min="0"
                      step="0.001"
                      value={customForm.gross_weight}
                      onChange={(e) =>
                        setCustomForm({
                          ...customForm,
                          gross_weight: e.target.value,
                        })
                      }
                      placeholder="0.000"
                    />
                  </div>
                  <div className="product-field">
                    <label className="field-label">{t.customItemNetWt}</label>
                    <input
                      className="form-input"
                      type="number"
                      min="0"
                      step="0.001"
                      value={customForm.net_weight}
                      onChange={(e) =>
                        setCustomForm({
                          ...customForm,
                          net_weight: e.target.value,
                        })
                      }
                      placeholder="0.000"
                    />
                  </div>
                  <div className="product-field">
                    <label className="field-label">{t.customItemStoneWt}</label>
                    <input
                      className="form-input"
                      type="number"
                      min="0"
                      step="0.001"
                      value={customForm.stone_weight}
                      onChange={(e) =>
                        setCustomForm({
                          ...customForm,
                          stone_weight: e.target.value,
                        })
                      }
                      placeholder="0.000"
                    />
                  </div>
                </div>
              </div>

              <div className="custom-item-section">
                <div className="custom-item-section-title">
                  {lang === "hi" ? "3. दर और शुल्क (₹)" : "3. Rate & Charges (₹)"}
                </div>
                <div className="custom-item-grid custom-item-grid-3">
                  <div className="product-field">
                    <label className="field-label">{t.customItemRate}</label>
                    <input
                      className="form-input"
                      type="number"
                      min="0"
                      step="0.01"
                      value={customForm.rate}
                      onChange={(e) =>
                        setCustomForm({ ...customForm, rate: e.target.value })
                      }
                      placeholder="0.00"
                    />
                  </div>
                  <div className="product-field">
                    <label className="field-label">{t.customItemMaking}</label>
                    <input
                      className="form-input"
                      type="number"
                      min="0"
                      step="0.01"
                      value={customForm.making}
                      onChange={(e) =>
                        setCustomForm({ ...customForm, making: e.target.value })
                      }
                      placeholder="0.00"
                    />
                  </div>
                  <div className="product-field">
                    <label className="field-label">{t.customItemWastage}</label>
                    <input
                      className="form-input"
                      type="number"
                      min="0"
                      step="0.01"
                      value={customForm.wastage}
                      onChange={(e) =>
                        setCustomForm({ ...customForm, wastage: e.target.value })
                      }
                      placeholder="0.00"
                    />
                  </div>
                </div>
              </div>

              <div className="custom-item-footer">
                <div className="custom-item-total-preview">
                  <span>{lang === "hi" ? "कुल आइटम राशि" : "Line Total"}</span>
                  <b>{cash(customPreviewTotal)}</b>
                </div>
                <div className="product-edit-actions">
                  <button
                    type="button"
                    className="secondary-btn"
                    onClick={() => setShowCustomForm(false)}
                  >
                    {t.cancel}
                  </button>
                  <button type="submit" className="primary-btn">
                    ＋ {t.addToBillBtn}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
