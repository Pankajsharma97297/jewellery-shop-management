"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import Image from "next/image";
import BillingCounter, { type CounterItem } from "./billing-counter";
import NavigationIcon from "./navigation-icon";
import ProductsSection from "./products-section";
import ProductImage from "./product-image";
import { AVAILABLE_SHOP_PERMISSIONS, useAuth } from "./auth-context";
import type { ProductRecord } from "./product-validation";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  DEFAULT_LANGUAGE,
  LANGUAGE_STORAGE_KEY,
  PERMISSION_LABELS,
  SECTION_LABELS,
  UI_TEXT,
  numberToIndianWords,
  type Language,
} from "./i18n";
import {
  discardConflictedOfflineOperation,
  createOfflineOperation,
  enqueueOfflineOperations,
  listOfflineOperations,
  pendingProductDependencies,
  readOfflineWorkspace,
  retryOfflineOperation,
  saveOfflineWorkspaceData,
  subscribeToOfflineQueue,
  type OfflineOperation,
} from "./offline-store";
import { syncPendingOfflineOperations } from "./offline-sync";
import { applyOfflineOperationToWorkspace } from "./offline-data";
import type { OfflineWorkspaceData } from "./offline-store";

type Sale = { id: string; invoice_no: string; customer_id?: string|null; customer_name: string; customer_phone?:string|null; total: number; subtotal?: number; discount?: number; tax?: number; received_amount?: number; items?: Item[]; payment_mode: string; created_at: string; offline_pending?: boolean };
type Product = ProductRecord;
type Customer = { id: string; name: string; phone: string; address?: string; gst_number?: string; outstanding: number };
type Supplier = { id: string; name: string; phone: string; address: string; gst_number?: string | null };
type Purchase = { id: string; supplier_name: string; total: number; created_at: string };
type ShopMember = {
  user_id: string;
  email: string | null;
  full_name: string;
  mobile_number: string | null;
  role: "owner" | "admin";
  status: "active" | "inactive";
  permissions: string[];
  created_at: string;
};
type Item = CounterItem;
type AdminFormData = { full_name: string; email: string; mobile_number: string; role: "admin"; status: "active" | "inactive"; permissions: string[]; password: string; password_confirm: string };
type AdminApiResult = { error?: string; members?: ShopMember[]; member?: ShopMember; emailChangePending?: boolean; passwordChanged?: boolean; deleted_user_id?: string };
const money = (n: number) => `₹${(Number(n) || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const roundMoney = (amount: number) => Math.round((Number(amount) + Number.EPSILON) * 100) / 100;
const normalizeGstin = (value: string) => value.trim().replace(/\s+/g, "").toUpperCase();
const gstinPattern = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const isNetworkFailureMessage = (message?: string | null) =>
  (typeof navigator !== "undefined" && !navigator.onLine) ||
  /failed to fetch|networkerror|network request failed|load failed|timeout|fetch/i.test(message ?? "");
const productQuantity = (items: Item[] | undefined, productId: string | null | undefined) =>
  !productId
    ? 0
    : (items ?? []).reduce(
        (quantity, item) =>
          !item.is_custom && item.product_id === productId
            ? quantity + Number(item.qty || 0)
            : quantity,
        0,
      );
const initialProducts: Product[] = [];
const sections = [
  { id: "Overview", label: "Dashboard", path: "dashboard", icon: "dashboard" },
  { id: "Billing", label: "Billing", path: "billing", icon: "receipt" },
  { id: "Inventory", label: "Products", path: "products", icon: "box" },
  { id: "Customers", label: "Customers", path: "customers", icon: "users" },
  { id: "Suppliers", label: "Suppliers", path: "suppliers", icon: "store" },
  { id: "Purchases", label: "Purchases", path: "purchases", icon: "cart" },
  { id: "Invoices", label: "Sales", path: "sales", icon: "chart" },
  { id: "Reports", label: "Reports", path: "reports", icon: "report" },
  { id: "AdminManagement", label: "Admin Management", path: "admin-management", icon: "users" },
  { id: "Settings", label: "Settings", path: "settings", icon: "settings" },
] as const;
type DashboardSection = typeof sections[number]["id"];
const permissionForSection: Record<DashboardSection, string> = {
  Overview: "dashboard",
  Billing: "billing",
  Inventory: "products",
  Customers: "customers",
  Suppliers: "suppliers",
  Purchases: "purchases",
  Invoices: "sales",
  Reports: "reports",
  AdminManagement: "admin-management",
  Settings: "settings",
};
const permissionOptions = [
  { id: "dashboard", label: "Dashboard" },
  { id: "billing", label: "Billing" },
  { id: "products", label: "Products" },
  { id: "customers", label: "Customers" },
  { id: "suppliers", label: "Suppliers" },
  { id: "purchases", label: "Purchases" },
  { id: "sales", label: "Sales / Invoice History" },
  { id: "reports", label: "Reports" },
  { id: "settings", label: "Settings" },
  { id: "admin-management", label: "Manage other admins" },
] as const;
const initialAdminPermissions = ["dashboard", "billing"];
const emptyAdminForm: AdminFormData = {
  full_name: "",
  email: "",
  mobile_number: "",
  role: "admin",
  status: "active",
  permissions: initialAdminPermissions,
  password: "",
  password_confirm: "",
};
const sectionPaths: Record<DashboardSection, string> = {
  Overview: "dashboard",
  Billing: "billing",
  Inventory: "products",
  Customers: "customers",
  Suppliers: "suppliers",
  Purchases: "purchases",
  Invoices: "sales",
  Reports: "reports",
  AdminManagement: "admin-management",
  Settings: "settings",
};
const sectionFromHash = (hash: string): DashboardSection | null => {
  const path = hash.replace(/^#/, "").toLowerCase();
  return sections.find(section => section.path === path || section.id.toLowerCase() === path)?.id ?? null;
};
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
async function adminApiRequest(db: SupabaseClient, method: "GET" | "POST" | "PATCH" | "DELETE", payload?: Record<string, unknown>): Promise<AdminApiResult> {
  const { data: sessionData, error: sessionError } = await db.auth.getSession();
  if (sessionError) throw new Error(`Could not verify the current session: ${sessionError.message}`);
  const accessToken = sessionData.session?.access_token;
  if (!accessToken) throw new Error("Sign in again before managing admin accounts.");

  const response = await fetch("/api/admin-users", {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(payload ? { "Content-Type": "application/json" } : {}),
    },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new Error(`Admin management returned an unreadable response (${response.status}).`);
  }
  if (!isRecord(result)) throw new Error("Admin management returned an invalid response.");
  if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : `Admin request failed (${response.status}).`);
  return result as AdminApiResult;
}
export default function Home() {
  const {
    db,
    credentialsConfigured,
    authUser,
    authLoading,
    shopAccess,
    shopAccessError,
    shopRole,
    shopMemberName,
    shopPermissions,
    offlineAuthorization,
    signIn,
    register: registerUser,
    signOut,
    revalidateAccess,
  } = useAuth();
  const authUserId = authUser?.id ?? null;

  const [routeSection, setSectionState] = useState<DashboardSection>("Overview");
  const [routeReady, setRouteReady] = useState(false);
  const [lang, setLang] = useState<Language>(DEFAULT_LANGUAGE);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [today, setToday] = useState<Date | null>(null);
  const [notice, setNotice] = useState("");
  const [online, setOnline] = useState(true);
  const [offlineOperations, setOfflineOperations] = useState<OfflineOperation[]>([]);
  const [offlineOperationsUserId, setOfflineOperationsUserId] = useState<string | null>(null);
  const [appliedOfflineOperationIds, setAppliedOfflineOperationIds] = useState<string[]>([]);
  const [offlineStorageError, setOfflineStorageError] = useState("");
  const [workspaceOwnerId, setWorkspaceOwnerId] = useState<string | null>(null);
  const [authorizedDataLoaded, setAuthorizedDataLoaded] = useState(false);
  const [syncingOffline, setSyncingOffline] = useState(false);
  const [authMode,setAuthMode]=useState<"signIn"|"register">("signIn");
  const [authFeedback,setAuthFeedback]=useState<{kind:"error"|"success"|"info";message:string}|null>(null);
  const [loginEmail,setLoginEmail]=useState("");
  const [loginPassword,setLoginPassword]=useState("");
  const [loginBusy,setLoginBusy]=useState(false);
  const [dbStatus, setDbStatus] = useState(credentialsConfigured ? "Connecting to cloud" : "Cloud credentials missing");
  const [shopMembers, setShopMembers] = useState<ShopMember[]>([]);
  const [adminStatus, setAdminStatus] = useState("");
  const [adminBusy, setAdminBusy] = useState(false);
  const [adminSearch, setAdminSearch] = useState("");
  const [showAddAdmin, setShowAddAdmin] = useState(false);
  const [adminForm, setAdminForm] = useState<AdminFormData>(emptyAdminForm);
  const [editingAdmin, setEditingAdmin] = useState<ShopMember | null>(null);
  const [editingAdminForm, setEditingAdminForm] = useState<AdminFormData>(emptyAdminForm);
  const [sales, setSales] = useState<Sale[]>([]);
  const [editingSale, setEditingSale] = useState<Sale | null>(null);
  const [salesOffset, setSalesOffset] = useState(0);
  const [hasMoreSales, setHasMoreSales] = useState(false);
  const [loadingMoreSales, setLoadingMoreSales] = useState(false);
  const [printSale,setPrintSale]=useState<Sale|null>(null);
  const [products, setProducts] = useState<Product[]>(initialProducts);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [search, setSearch] = useState("");
  const [cart, setCart] = useState<Item[]>([]);
  const [customer, setCustomer] = useState("");
  const [customerId, setCustomerId] = useState("");
  const [customerAddress, setCustomerAddress] = useState("");
  const [customerGst, setCustomerGst] = useState("");
  const [customerQuery, setCustomerQuery] = useState("");
  const [category, setCategory] = useState("All");
  const [received, setReceived] = useState(0);
  const [receivedTouched, setReceivedTouched] = useState(false);
  const [phone, setPhone] = useState("");
  const [payment, setPayment] = useState("Cash");
  const [discount, setDiscount] = useState(0);
  const [taxRate, setTaxRate] = useState("3");
  const [modal, setModal] = useState("");
  const [filter, setFilter] = useState("");
  const [customerForm, setCustomerForm] = useState({ name: "", phone: "", address: "", gst_number: "" });
  const [supplierForm, setSupplierForm] = useState({ name: "", phone: "", address: "", gst_number: "" });
  const [editingCustomerId, setEditingCustomerId] = useState<string | null>(null);
  const [editingSupplierId, setEditingSupplierId] = useState<string | null>(null);
  const [purchaseForm, setPurchaseForm] = useState({ supplier_name: "", product_name: "", category: "Gold", purity: "22K", gross_weight: "", net_weight: "", total: "" });
  const [settings, setSettings] = useState({ phone: "", email: "", address: "C /13 आसाम नगर, देवास (म.प्र.) · महात्मा गांधी चौक, ग्राम मिश्रा, जिला देवास (म.प्र.)", invoice_prefix: "NJ/26-27", gst: "23DDUPS158J1ZT", tax: "3" });
  const t = UI_TEXT[lang];

  // Prevent repeated data fetches and role re-checks when switching tabs.
  const loadedShopUserIdRef = useRef<string | null>(null);
  const loadedAdminsUserIdRef = useRef<string | null>(null);
  const dataLoadedOfflineRef = useRef(false);
  const autoSyncAttemptedRef = useRef("");
  const userMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!userMenuOpen) return;
    const handleOutsideClick = (event: MouseEvent | TouchEvent) => {
      const target = event.target;
      if (userMenuRef.current && target instanceof Node && !userMenuRef.current.contains(target)) {
        setUserMenuOpen(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setUserMenuOpen(false);
    };
    document.addEventListener("mousedown", handleOutsideClick);
    document.addEventListener("touchstart", handleOutsideClick);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
      document.removeEventListener("touchstart", handleOutsideClick);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [userMenuOpen]);

  const navigateToSection = useCallback((nextSection: DashboardSection) => {
    setSectionState((current) => (current === nextSection ? current : nextSection));
    if (typeof window === "undefined") return;
    const hash = `#${sectionPaths[nextSection]}`;
    if (window.location.hash !== hash) {
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${window.location.search}${hash}`
      );
    }
  }, []);

  useEffect(() => {
    const syncSectionFromLocation = () => {
      const nextSection = sectionFromHash(window.location.hash);
      if (nextSection) {
        setSectionState((current) => (current === nextSection ? current : nextSection));
        return;
      }
      const fallbackHash = `#${sectionPaths.Overview}`;
      if (window.location.hash !== fallbackHash) {
        window.history.replaceState(
          window.history.state,
          "",
          `${window.location.pathname}${window.location.search}${fallbackHash}`
        );
      }
      setSectionState("Overview");
    };
    const initialRouteTimer = window.setTimeout(() => {
      syncSectionFromLocation();
      setRouteReady(true);
    }, 0);
    window.addEventListener("hashchange", syncSectionFromLocation);
    return () => {
      window.clearTimeout(initialRouteTimer);
      window.removeEventListener("hashchange", syncSectionFromLocation);
    };
  }, []);
  const setSection = navigateToSection;

  useEffect(() => {
    const updateTime = () => setToday(new Date());
    const firstUpdate = window.setTimeout(updateTime, 0);
    const timer = window.setInterval(updateTime, 60_000);
    const onlineHandler = () => {
      const nextOnline = navigator.onLine;
      setOnline(nextOnline);
      if (nextOnline) {
        autoSyncAttemptedRef.current = "";
        loadedShopUserIdRef.current = null;
        dataLoadedOfflineRef.current = false;
      }
    };
    window.addEventListener("online", onlineHandler);
    window.addEventListener("offline", onlineHandler);
    const initialOnline = window.setTimeout(() => setOnline(navigator.onLine), 0);
    return () => {
      window.clearTimeout(firstUpdate);
      window.clearTimeout(initialOnline);
      window.clearInterval(timer);
      window.removeEventListener("online", onlineHandler);
      window.removeEventListener("offline", onlineHandler);
    };
  }, []);

  useEffect(() => {
    if (!authUserId) {
      loadedShopUserIdRef.current = null;
      loadedAdminsUserIdRef.current = null;
      dataLoadedOfflineRef.current = false;
      const resetTimer = window.setTimeout(() => {
        setShopMembers([]);
        setAdminStatus("");
        setSales([]);
        setProducts(initialProducts);
        setCustomers([]);
        setSuppliers([]);
        setPurchases([]);
        setWorkspaceOwnerId(null);
        setAuthorizedDataLoaded(false);
        setAppliedOfflineOperationIds([]);
        setOfflineStorageError("");
        setDbStatus(credentialsConfigured ? "Connecting to cloud" : "Cloud credentials missing");
      }, 0);
      return () => window.clearTimeout(resetTimer);
    }

    if (!db || shopAccess !== "allowed") return;

    const clearOtherUsersData = () => {
      setSales([]);
      setProducts(initialProducts);
      setCustomers([]);
      setSuppliers([]);
      setPurchases([]);
      setAuthorizedDataLoaded(false);
      setAppliedOfflineOperationIds([]);
      setOfflineStorageError("");
    };

    if (workspaceOwnerId !== authUserId) clearOtherUsersData();

    if (!online) {
      if (loadedShopUserIdRef.current === authUserId) return;
      let live = true;
      loadedShopUserIdRef.current = authUserId;
      dataLoadedOfflineRef.current = true;
      void (async () => {
        try {
          const [workspace, queuedOperations] = await Promise.all([
            readOfflineWorkspace(authUserId),
            listOfflineOperations(authUserId),
          ]);
          if (!live) return;
          setWorkspaceOwnerId(authUserId);
          let data: OfflineWorkspaceData = {
            sales: workspace?.sales ?? [],
            products: workspace?.products ?? [],
            customers: workspace?.customers ?? [],
            suppliers: workspace?.suppliers ?? [],
            purchases: workspace?.purchases ?? [],
          };
          const appliedIds = new Set(workspace?.appliedOperationIds ?? []);
          const unappliedOperations = queuedOperations.filter(
            (operation) => !appliedIds.has(operation.id),
          );
          for (const operation of unappliedOperations) {
            data = applyOfflineOperationToWorkspace(data, operation);
          }
          setAppliedOfflineOperationIds([
            ...appliedIds,
            ...unappliedOperations.map((operation) => operation.id),
          ]);
          if (!workspace?.dataCachedAt && queuedOperations.length === 0) {
            setAuthorizedDataLoaded(false);
            setDbStatus("Offline · no authorized data snapshot is available on this device");
            return;
          }
          setSales(data.sales as Sale[]);
          setProducts(data.products as Product[]);
          setCustomers(data.customers as Customer[]);
          setSuppliers(data.suppliers as Supplier[]);
          setPurchases(data.purchases as Purchase[]);
          setAuthorizedDataLoaded(true);
          setDbStatus(
            workspace?.dataCachedAt
              ? "Offline · using authorized shop data saved on this device"
              : "Offline · showing queued changes without a prior data snapshot",
          );
        } catch (error) {
          if (!live) return;
          setAuthorizedDataLoaded(false);
          const message = error instanceof Error ? error.message : "Unknown storage error";
          setOfflineStorageError(`Could not load authorized offline data: ${message}`);
          setDbStatus("Offline · local shop data could not be opened");
        }
      })();
      return () => {
        live = false;
      };
    }

    if (dataLoadedOfflineRef.current) {
      loadedShopUserIdRef.current = null;
      dataLoadedOfflineRef.current = false;
    }
    if (loadedShopUserIdRef.current === authUserId) return;

    let live = true;
    loadedShopUserIdRef.current = authUserId;
    const resolvedPermissions = shopRole === "owner" ? [...AVAILABLE_SHOP_PERMISSIONS] : shopPermissions;
    const allows = (permission: string) => shopRole === "owner" || resolvedPermissions.includes(permission);

    void (async () => {
      setDbStatus("Loading authorized shop data");
      const [salesResult, productsResult, customersResult, suppliersResult, purchasesResult] = await Promise.all([
        allows("sales") || allows("reports") || allows("dashboard")
          ? db.from("sales").select("*").order("created_at", { ascending: false }).limit(30)
          : Promise.resolve({ data: [] as Sale[], error: null }),
        allows("products") || allows("billing") || allows("purchases") || allows("reports") || allows("dashboard")
          ? db.from("products").select("*").order("name")
          : Promise.resolve({ data: [] as Product[], error: null }),
        allows("customers") || allows("billing") || allows("reports") || allows("dashboard")
          ? db.from("customers").select("*").order("name")
          : Promise.resolve({ data: [] as Customer[], error: null }),
        allows("suppliers") || allows("purchases") || allows("reports")
          ? db.from("suppliers").select("*").order("name")
          : Promise.resolve({ data: [] as Supplier[], error: null }),
        allows("purchases") || allows("reports") || allows("dashboard")
          ? db.from("purchases").select("*").order("created_at", { ascending: false }).limit(30)
          : Promise.resolve({ data: [] as Purchase[], error: null }),
      ]);
      if (!live) return;
      if (!salesResult.error && salesResult.data) {
        setSales(salesResult.data as Sale[]);
        setSalesOffset(salesResult.data.length);
        setHasMoreSales(salesResult.data.length === 30);
      }
      if (!productsResult.error && productsResult.data) setProducts(productsResult.data as Product[]);
      if (!customersResult.error && customersResult.data) setCustomers(customersResult.data as Customer[]);
      if (!suppliersResult.error && suppliersResult.data) setSuppliers(suppliersResult.data as Supplier[]);
      if (!purchasesResult.error && purchasesResult.data) setPurchases(purchasesResult.data as Purchase[]);
      const errors = [
        salesResult.error && `sales: ${salesResult.error.message}`,
        productsResult.error && `products: ${productsResult.error.message}`,
        customersResult.error && `customers: ${customersResult.error.message}`,
        suppliersResult.error && `suppliers: ${suppliersResult.error.message}`,
        purchasesResult.error && `purchases: ${purchasesResult.error.message}`,
      ].filter(Boolean);
      if (errors.length) {
        const hasNetworkError = errors.some((err) => isNetworkFailureMessage(String(err)));
        if (hasNetworkError) {
          try {
            const [workspace, queuedOperations] = await Promise.all([
              readOfflineWorkspace(authUserId),
              listOfflineOperations(authUserId),
            ]);
            if (!live) return;
            if (workspace?.dataCachedAt || queuedOperations.length > 0) {
              setWorkspaceOwnerId(authUserId);
              let data: OfflineWorkspaceData = {
                sales: workspace?.sales ?? [],
                products: workspace?.products ?? [],
                customers: workspace?.customers ?? [],
                suppliers: workspace?.suppliers ?? [],
                purchases: workspace?.purchases ?? [],
              };
              const appliedIds = new Set(workspace?.appliedOperationIds ?? []);
              const unappliedOperations = queuedOperations.filter(
                (operation) => !appliedIds.has(operation.id),
              );
              for (const operation of unappliedOperations) {
                data = applyOfflineOperationToWorkspace(data, operation);
              }
              setAppliedOfflineOperationIds([
                ...appliedIds,
                ...unappliedOperations.map((operation) => operation.id),
              ]);
              setSales(data.sales as Sale[]);
              setProducts(data.products as Product[]);
              setCustomers(data.customers as Customer[]);
              setSuppliers(data.suppliers as Supplier[]);
              setPurchases(data.purchases as Purchase[]);
              setAuthorizedDataLoaded(true);
              setOnline(false);
              dataLoadedOfflineRef.current = true;
              setDbStatus("Offline · using local device data");
              return;
            }
          } catch {
            // Fall through to standard error status.
          }
        }
        loadedShopUserIdRef.current = null;
        if (workspaceOwnerId !== authUserId) {
          setWorkspaceOwnerId(authUserId);
          setAuthorizedDataLoaded(false);
        }
      } else {
        let data: OfflineWorkspaceData = {
          sales: salesResult.data ?? [],
          products: productsResult.data ?? [],
          customers: customersResult.data ?? [],
          suppliers: suppliersResult.data ?? [],
          purchases: purchasesResult.data ?? [],
        };
        try {
          const queuedOperations = await listOfflineOperations(authUserId);
          const unappliedOperations = queuedOperations.filter(
            (operation) => operation.status !== "synced",
          );
          for (const operation of unappliedOperations) {
            data = applyOfflineOperationToWorkspace(data, operation);
          }
          setAppliedOfflineOperationIds(queuedOperations.map((operation) => operation.id));
        } catch (error) {
          setOfflineStorageError(
            `Could not reconcile the offline queue with live data: ${
              error instanceof Error ? error.message : "Local storage failed"
            }`,
          );
        }
        setSales(data.sales as Sale[]);
        setProducts(data.products as Product[]);
        setCustomers(data.customers as Customer[]);
        setSuppliers(data.suppliers as Supplier[]);
        setPurchases(data.purchases as Purchase[]);
        setWorkspaceOwnerId(authUserId);
        setAuthorizedDataLoaded(true);
        setOfflineStorageError("");
      }
      setDbStatus(errors.length ? `Database access error · ${errors.join("; ")}` : "Supabase connected · live data");
    })();
    return () => {
      live = false;
    };
  }, [
    db,
    credentialsConfigured,
    authUserId,
    shopAccess,
    shopRole,
    shopPermissions,
    online,
    workspaceOwnerId,
  ]);

  useEffect(() => {
    if (!authUserId) {
      return;
    }
    let active = true;
    const refreshQueue = () => {
      void listOfflineOperations(authUserId)
        .then((operations) => {
          if (active) {
            setOfflineOperations(operations);
            setOfflineOperationsUserId(authUserId);
          }
        })
        .catch((error: unknown) => {
          if (!active) return;
          setOfflineStorageError(
            `Could not read the offline sync queue: ${
              error instanceof Error ? error.message : "Unknown storage error"
            }`,
          );
        });
    };
    const unsubscribe = subscribeToOfflineQueue(authUserId, refreshQueue);
    refreshQueue();
    return () => {
      active = false;
      unsubscribe();
    };
  }, [authUserId]);

  useEffect(() => {
    if (
      !authUserId ||
      shopAccess !== "allowed" ||
      !authorizedDataLoaded ||
      workspaceOwnerId !== authUserId
    ) {
      return;
    }
    let active = true;
    void saveOfflineWorkspaceData(authUserId, {
      sales,
      products,
      customers,
      suppliers,
      purchases,
    }, appliedOfflineOperationIds).catch((error: unknown) => {
      if (!active) return;
      setOfflineStorageError(
        `Could not save authorized shop data for offline use: ${
          error instanceof Error ? error.message : "Unknown storage error"
        }`,
      );
    });
    return () => {
      active = false;
    };
  }, [
    authUserId,
    shopAccess,
    authorizedDataLoaded,
    workspaceOwnerId,
    sales,
    products,
    customers,
    suppliers,
    purchases,
    appliedOfflineOperationIds,
  ]);

  const loadAdminMembers = useCallback(
    async (force = false) => {
      if (!db || !authUserId || (shopRole !== "owner" && !shopPermissions.includes("admin-management"))) return;
      if (!force && loadedAdminsUserIdRef.current === authUserId) return;

      loadedAdminsUserIdRef.current = authUserId;
      setAdminStatus("Loading administrator accounts…");
      try {
        const result = await adminApiRequest(db, "GET");
        if (!Array.isArray(result.members)) {
          loadedAdminsUserIdRef.current = null;
          setAdminStatus("Supabase returned an invalid administrator list.");
          return;
        }
        setShopMembers(result.members);
        setAdminStatus("");
      } catch (error) {
        loadedAdminsUserIdRef.current = null;
        setAdminStatus(`Could not load administrator accounts: ${error instanceof Error ? error.message : "Unknown server error"}`);
      }
    },
    [db, authUserId, shopRole, shopPermissions]
  );

  useEffect(() => {
    if (routeSection !== "AdminManagement" || shopAccess !== "allowed") return;
    const timer = window.setTimeout(() => {
      void loadAdminMembers(false);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [routeSection, shopAccess, loadAdminMembers]);

  const subtotal = roundMoney(cart.reduce((a, x) => a + x.rate * x.net_weight * x.qty, 0));
  const makingTotal = roundMoney(cart.reduce((a,x)=>a+x.making*x.qty,0));
  const wastageTotal = roundMoney(cart.reduce((a,x)=>a+x.wastage*x.qty,0));
  const discountAmount = roundMoney(Math.min(Math.max(0,Number(discount)),subtotal+makingTotal+wastageTotal));
  const taxableAmount = roundMoney(subtotal + makingTotal + wastageTotal - discountAmount);
  const numericTaxRate = Number(taxRate);
  const taxRateIsValid =
    taxRate.trim() !== "" &&
    Number.isFinite(numericTaxRate) &&
    numericTaxRate >= 0 &&
    numericTaxRate <= 100;
  const taxRateValue = taxRateIsValid ? numericTaxRate : 0;
  const tax = roundMoney(taxableAmount * taxRateValue / 100);
  const total = roundMoney(taxableAmount + tax);
  const receivedAmount = roundMoney(receivedTouched ? received : total);
  const activeProducts = products.filter((product) => product.is_active !== false);
  const billingProducts = activeProducts.map((product) => ({
    ...product,
    stock_qty:
      product.stock_qty +
      productQuantity(editingSale?.items, product.id),
  }));
  const stockValue = activeProducts.reduce((a, p) => a + Number(p.sale_price) * Number(p.stock_qty), 0);
  const salesToday = today ? sales.filter(s => new Date(s.created_at).toDateString() === today.toDateString()).reduce((a, s) => a + Number(s.total), 0) : 0;
  const activeOfflineOperations = useMemo(
    () => (offlineOperationsUserId === authUserId ? offlineOperations : []),
    [offlineOperationsUserId, offlineOperations, authUserId],
  );
  const pendingSyncCount = activeOfflineOperations.filter((operation) => operation.status !== "synced").length;
  const conflictCount = activeOfflineOperations.filter((operation) => operation.status === "conflict").length;
  const syncableOperationCount = activeOfflineOperations.filter(
    (operation) =>
      operation.status === "pending" ||
      operation.status === "syncing" ||
      operation.status === "blocked",
  ).length;
  const offlineSyncQueueKey = `${authUserId ?? ""}:${activeOfflineOperations
    .filter((operation) => operation.status !== "synced")
    .map((operation) => `${operation.id}:${operation.status === "conflict" ? "conflict" : "queued"}`)
    .join("|")}`;
  const canManageAdmins = shopRole === "owner" || shopPermissions.includes("admin-management");
  const canEditExistingSales = shopRole === "owner" || shopPermissions.includes("billing");
  const canManageCustomers = shopRole === "owner" || shopPermissions.includes("customers");
  const canManageSuppliers = shopRole === "owner" || shopPermissions.includes("suppliers");
  const visibleSections = sections.filter(item => shopRole === "owner" || shopPermissions.includes(permissionForSection[item.id]));
  const section = visibleSections.some(item => item.id === routeSection) ? routeSection : visibleSections[0]?.id ?? routeSection;
  const currentSectionLabel = SECTION_LABELS[lang][section] ?? "Dashboard";
  const filteredShopMembers = shopMembers.filter(member =>
    `${member.full_name} ${member.email ?? ""}`.toLowerCase().includes(adminSearch.trim().toLowerCase())
  );
  const printableSale = printSale ?? sales[0];
  const printableCustomer = printableSale?.customer_id
    ? customers.find((customerRow) => customerRow.id === printableSale.customer_id)
    : undefined;
  const printableCustomerAddress = printableSale
    ? (printableCustomer?.address ?? "")
    : customerAddress;
  const printableCustomerPhone = printableSale
    ? (printableSale.customer_phone ?? printableCustomer?.phone ?? "")
    : phone;
  const printableCustomerGst = printableSale
    ? (printableCustomer?.gst_number ?? "")
    : customerGst;
  useEffect(() => {
    if (shopAccess !== "allowed" || section === routeSection) return;
    const hash = `#${sectionPaths[section]}`;
    if (window.location.hash !== hash) {
      window.history.replaceState({ section }, "", `${window.location.pathname}${window.location.search}${hash}`);
    }
  }, [shopAccess, shopRole, shopPermissions, section, routeSection]);
  const flash = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(""), 3800);
  }, []);
  const markOfflineOperationsApplied = useCallback((operationIds: string[]) => {
    if (!operationIds.length) return;
    setAppliedOfflineOperationIds((current) => [
      ...new Set([...current, ...operationIds]),
    ]);
  }, []);
  const loadMoreSales = async () => {
    if (!db || loadingMoreSales || !hasMoreSales) return;
    setLoadingMoreSales(true);
    const { data, error } = await db.from("sales").select("*").order("created_at", { ascending: false }).range(salesOffset, salesOffset + 29);
    setLoadingMoreSales(false);
    if (error) return flash(`Could not load older invoices: ${error.message}`);
    if (!data) return flash("Supabase returned no invoice history page.");
    setSales(current => [...current, ...data as Sale[]]);
    setSalesOffset(current => current + data.length);
    setHasMoreSales(data.length === 30);
  };
  const createAdmin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!db || !canManageAdmins) {
      setAdminStatus("You do not have permission to manage administrator accounts.");
      return;
    }
    if (adminForm.password.length < 8) {
      setAdminStatus("Password must be at least 8 characters.");
      return;
    }
    if (adminForm.password !== adminForm.password_confirm) {
      setAdminStatus("Password and confirmation do not match.");
      return;
    }
    if (!adminForm.permissions.length) {
      setAdminStatus("Select at least one section permission.");
      return;
    }
    setAdminBusy(true);
    try {
      const result = await adminApiRequest(db, "POST", { ...adminForm, email: adminForm.email.trim() });
      const createdMember = result.member;
      if (!createdMember) throw new Error("Supabase did not return the created admin profile.");
      setShopMembers(current => [...current.filter(member => member.user_id !== createdMember.user_id), createdMember]);
      setAdminForm({ ...emptyAdminForm, permissions: [...initialAdminPermissions] });
      setShowAddAdmin(false);
      setAdminStatus(`Created the Supabase Auth account and admin profile for ${createdMember.email}. The email is confirmed for immediate sign-in; share the password securely.`);
    } catch (error) {
      setAdminStatus(`Admin account was not created: ${error instanceof Error ? error.message : "Unknown server error"}`);
    } finally {
      setAdminBusy(false);
    }
  };
  const saveAdminEdit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!db || !canManageAdmins || !editingAdmin) return;
    if (!editingAdminForm.permissions.length) {
      setAdminStatus("Select at least one section permission.");
      return;
    }
    if (editingAdminForm.password && editingAdminForm.password.length < 8) {
      setAdminStatus("A new password must be at least 8 characters.");
      return;
    }
    if (editingAdminForm.password !== editingAdminForm.password_confirm) {
      setAdminStatus("Password and confirmation do not match.");
      return;
    }
    setAdminBusy(true);
    setAdminStatus("");
    try {
      const result = await adminApiRequest(db, "PATCH", {
        ...editingAdminForm,
        user_id: editingAdmin.user_id,
        email: editingAdminForm.email.trim(),
      });
      const updatedMember = result.member;
      if (!updatedMember) throw new Error("The server did not return the updated admin profile.");
      setShopMembers(current => current.map(member => member.user_id === updatedMember.user_id ? updatedMember : member));
      setEditingAdmin(null);
      setAdminStatus(result.emailChangePending
        ? "Admin details saved. The email address will change after the new address is confirmed."
        : result.passwordChanged
          ? "Admin details and password updated."
          : "Admin details updated.");
    } catch (error) {
      setAdminStatus(`Admin account was not fully updated: ${error instanceof Error ? error.message : "Unknown server error"}`);
    } finally {
      setAdminBusy(false);
    }
  };
  const setAdminStatusFor = async (member: ShopMember, status: "active" | "inactive") => {
    if (!db || !canManageAdmins || member.role === "owner" || member.user_id === authUser?.id) return;
    setAdminBusy(true);
    setAdminStatus("");
    try {
      const result = await adminApiRequest(db, "PATCH", {
        user_id: member.user_id,
        full_name: member.full_name,
        email: member.email ?? "",
        mobile_number: member.mobile_number ?? "",
        role: "admin",
        status,
        permissions: member.permissions,
        password: "",
        password_confirm: "",
      });
      const updatedMember = result.member;
      if (!updatedMember) throw new Error("The server did not return the updated admin profile.");
      setShopMembers(current => current.map(row => row.user_id === member.user_id ? updatedMember : row));
      setAdminStatus(`${member.full_name || member.email || "Admin"} ${status === "active" ? "activated" : "deactivated"}.`);
    } catch (error) {
      setAdminStatus(`Account status was not changed: ${error instanceof Error ? error.message : "Unknown server error"}`);
    } finally {
      setAdminBusy(false);
    }
  };
  const deleteAdmin = async (member: ShopMember) => {
    if (!db || !canManageAdmins || member.role === "owner" || member.user_id === authUser?.id) return;
    if (!window.confirm(`Permanently delete ${member.full_name || member.email || "this admin"} and their Supabase Auth account?`)) return;
    setAdminBusy(true);
    setAdminStatus("");
    try {
      const result = await adminApiRequest(db, "DELETE", { user_id: member.user_id });
      if (result.deleted_user_id !== member.user_id) throw new Error("Supabase did not confirm deletion of the selected account.");
      setShopMembers(current => current.filter(row => row.user_id !== member.user_id));
      setAdminStatus(`${member.full_name || member.email || "Admin"} and their Auth account were deleted.`);
    } catch (error) {
      setAdminStatus(`Admin account was not deleted: ${error instanceof Error ? error.message : "Unknown server error"}`);
    } finally {
      setAdminBusy(false);
    }
  };
  const resetBillForm = () => {
    setEditingSale(null);
    setPrintSale(null);
    setCart([]);
    setCustomer("");
    setCustomerId("");
    setCustomerAddress("");
    setCustomerGst("");
    setPhone("");
    setCustomerQuery("");
    setDiscount(0);
    setReceived(0);
    setReceivedTouched(false);
    setPayment("Cash");
  };
  const cancelSaleEdit = () => {
    resetBillForm();
    navigateToSection("Invoices");
  };
  const startEditingSale = (sale: Sale) => {
    if (!online) return flash("Reconnect to the internet before editing a saved invoice.");
    if (!db || shopAccess !== "allowed") {
      return flash("A verified billing account is required to edit this invoice.");
    }
    if (shopRole !== "owner" && !shopPermissions.includes("billing")) {
      return flash("Billing permission is required to edit this invoice.");
    }
    if (sale.offline_pending) {
      return flash("Sync this pending invoice before editing it.");
    }
    const items = Array.isArray(sale.items) ? sale.items : [];
    if (!items.length) return flash("This invoice has no editable item details.");

    const savedQuantities = new Map<string, number>();
    for (const item of items) {
      if (!item.product_id || item.is_custom) continue;
      savedQuantities.set(
        item.product_id,
        (savedQuantities.get(item.product_id) ?? 0) + Number(item.qty || 0),
      );
    }
    setEditingSale(sale);
    setCart(
      items.map((item) => {
        if (!item.product_id || item.is_custom) {
          return {
            ...item,
            product_id: null,
            is_custom: true,
            qty: Number(item.qty || 1),
            stock_qty: 999999,
          };
        }
        const product = products.find((candidate) => candidate.id === item.product_id);
        return {
          ...item,
          qty: Number(item.qty || 1),
          stock_qty:
            Number(product?.stock_qty ?? item.stock_qty ?? 0) +
            (savedQuantities.get(item.product_id) ?? 0),
        };
      }),
    );
    const selectedCustomer = customers.find(
      (candidate) => candidate.id === sale.customer_id,
    );
    setCustomer(
      selectedCustomer?.name ??
        (sale.customer_id && sale.customer_name ? sale.customer_name : ""),
    );
    setCustomerId(sale.customer_id ?? "");
    setPhone(sale.customer_phone ?? selectedCustomer?.phone ?? "");
    setCustomerAddress(selectedCustomer?.address ?? "");
    setCustomerGst(selectedCustomer?.gst_number ?? "");
    setCustomerQuery("");
    setDiscount(Number(sale.discount ?? 0));
    const itemSubtotal = items.reduce(
      (amount, item) =>
        amount + Number(item.rate) * Number(item.net_weight) * Number(item.qty),
      0,
    );
    const charges = items.reduce(
      (amount, item) =>
        amount + (Number(item.making) + Number(item.wastage)) * Number(item.qty),
      0,
    );
    const taxableAmount = Math.max(
      0,
      itemSubtotal + charges - Number(sale.discount ?? 0),
    );
    const savedTaxRate = taxableAmount
      ? (Number(sale.tax ?? 0) / taxableAmount) * 100
      : 0;
    setTaxRate(Math.min(100, Math.max(0, savedTaxRate)).toFixed(4));
    setPayment(sale.payment_mode || "Cash");
    setReceived(Number(sale.received_amount ?? 0));
    setReceivedTouched(true);
    setCategory("All");
    setSearch("");
    setPrintSale(null);
    navigateToSection("Billing");
    flash(`Editing invoice ${sale.invoice_no}`);
  };
  const commitSale = async () => {
    if (!cart.length) return flash(lang === "hi" ? "बिल सेव करने से पहले कम से कम एक आइटम जोड़ें।" : "Add an item before saving the invoice.");
    if (!customerId) return flash(t.selectCustomerError);
    if (!taxRateIsValid) return flash(lang === "hi" ? "0 से 100 के बीच सही GST % डालें।" : "Enter a GST rate between 0 and 100.");
    const invoiceNo =
      editingSale?.invoice_no ??
      `${settings.invoice_prefix}/${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    if (!db || !authUserId || shopAccess !== "allowed") {
      return flash("A verified shop account is required before saving the invoice.");
    }
    if (cart.some((line) => {
      if (line.qty < 1) return true;
      if (line.is_custom || !line.product_id) return false;
      const currentProduct = products.find((product) => product.id === line.product_id);
      const previouslyBilled = productQuantity(editingSale?.items, line.product_id);
      return (
        !currentProduct ||
        (currentProduct.is_active === false && line.qty > previouslyBilled) ||
        line.qty > currentProduct.stock_qty + previouslyBilled
      );
    })) {
      return flash(lang === "hi" ? "मात्रा उपलब्ध स्टॉक से अधिक है।" : "Quantity exceeds the available stock saved on this device.");
    }
    const payload = {
      invoice_no: invoiceNo,
      customer_id: customerId || null,
      customer_name: customer,
      customer_phone: phone,
      subtotal,
      discount: discountAmount,
      tax,
      total,
      payment_mode: payment,
      received_amount: Math.min(Math.max(0, Number(receivedAmount)), total),
      items: cart,
    };
    const saveSaleLocally = async () => {
      try {
        const dependencies = new Set<string>();
        if (customerId) {
          activeOfflineOperations
            .filter(
              (operation) =>
                operation.status !== "synced" &&
                operation.kind.startsWith("customer.create.") &&
                operation.payload.id === customerId,
            )
            .forEach((operation) => dependencies.add(operation.id));
        }
        for (const line of cart) {
          if (!line.is_custom && line.product_id) {
            pendingProductDependencies(activeOfflineOperations, line.product_id).forEach(
              (dependencyId) => dependencies.add(dependencyId),
            );
          }
        }
        const operation = createOfflineOperation(
          authUserId,
          "sale.create",
          payload,
          [...dependencies],
        );
        await enqueueOfflineOperations([operation]);
        markOfflineOperationsApplied([operation.id]);
        const now = new Date().toISOString();
        const localSale = {
          ...payload,
          id: operation.id,
          created_at: now,
          offline_pending: true,
        } as Sale;
        setSales((current) => [localSale, ...current]);
        setSalesOffset((current) => current + 1);
        setProducts((current) =>
          current.map((product) => {
            const line = cart.find((item) => !item.is_custom && item.product_id === product.id);
            return line
              ? { ...product, stock_qty: Math.max(0, product.stock_qty - line.qty) }
              : product;
          }),
        );
        if (customerId) {
          setCustomers((current) =>
            current.map((item) =>
              item.id === customerId
                ? {
                    ...item,
                    outstanding: Math.max(
                      0,
                      Number(item.outstanding) + total - Number(receivedAmount),
                    ),
                  }
                : item,
            ),
          );
        }
        resetBillForm();
        navigateToSection("Invoices");
        flash(
          lang === "hi"
            ? `बिल ${invoiceNo} ऑफलाइन सेव हुआ · इंटरनेट आने पर सिंक होगा`
            : `Invoice ${invoiceNo} saved on this device · pending sync`,
        );
      } catch (error) {
        flash(`Invoice was not saved offline: ${error instanceof Error ? error.message : "Local storage failed"}`);
      }
    };
    if (editingSale) {
      if (!online) {
        return flash("Reconnect to the internet before updating a saved invoice.");
      }
      if (!dbStatus.includes("connected")) {
        return flash("The cloud database is not ready. The invoice was not updated.");
      }

      let response;
      try {
        response = await db.rpc("update_sale", {
          p_sale_id: editingSale.id,
          p_sale: payload,
        });
      } catch (error) {
        return flash(
          `Invoice was not updated: ${
            error instanceof Error ? error.message : "Network request failed."
          }`,
        );
      }
      if (response.error) {
        return flash(`Invoice was not updated: ${response.error.message}`);
      }
      if (!response.data) {
        return flash("Supabase returned no updated invoice record.");
      }

      const updatedSale = {
        ...payload,
        ...response.data,
        id: editingSale.id,
        created_at: editingSale.created_at,
      } as Sale;
      setSales((current) =>
        current.map((sale) => (sale.id === updatedSale.id ? updatedSale : sale)),
      );
      const adjustProductStock = (current: Product[]) =>
        current.map((product) => ({
          ...product,
          stock_qty:
            product.stock_qty +
            productQuantity(editingSale.items, product.id) -
            productQuantity(cart, product.id),
        }));
      const oldDue = Math.max(
        0,
        Number(editingSale.total) - Number(editingSale.received_amount ?? 0),
      );
      const newDue = Math.max(0, total - payload.received_amount);
      const adjustCustomerBalance = (current: Customer[]) =>
        current.map((customerRow) => {
          if (customerRow.id === editingSale.customer_id && customerRow.id === customerId) {
            return {
              ...customerRow,
              outstanding: Math.max(0, customerRow.outstanding + newDue - oldDue),
            };
          }
          if (customerRow.id === editingSale.customer_id) {
            return {
              ...customerRow,
              outstanding: Math.max(0, customerRow.outstanding - oldDue),
            };
          }
          if (customerRow.id === customerId) {
            return {
              ...customerRow,
              outstanding: customerRow.outstanding + newDue,
            };
          }
          return customerRow;
        });
      const [productsRefresh, customersRefresh] = await Promise.all([
        db.from("products").select("*").order("name"),
        db.from("customers").select("*").order("name"),
      ]);
      if (productsRefresh.error) setProducts(adjustProductStock);
      else setProducts(productsRefresh.data as Product[]);
      if (customersRefresh.error) setCustomers(adjustCustomerBalance);
      else setCustomers(customersRefresh.data as Customer[]);
      resetBillForm();
      navigateToSection("Invoices");
      const refreshError = [
        productsRefresh.error && `inventory refresh failed: ${productsRefresh.error.message}`,
        customersRefresh.error && `customer refresh failed: ${customersRefresh.error.message}`,
      ].filter(Boolean);
      flash(
        refreshError.length
          ? `Invoice ${invoiceNo} updated; ${refreshError.join("; ")}. Reload to verify current balances.`
          : `Invoice ${invoiceNo} updated successfully.`,
      );
      return;
    }
    if (!online || !dbStatus.includes("connected")) {
      await saveSaleLocally();
      return;
    }
    let data: Sale | null = null;
    let rpcError: { message: string } | null = null;
    try {
      const result = await db.rpc("record_sale", { p_sale: payload });
      data = result.data as Sale | null;
      rpcError = result.error;
    } catch (networkErr) {
      rpcError = { message: networkErr instanceof Error ? networkErr.message : "Failed to fetch" };
    }
    if (rpcError) {
      if (isNetworkFailureMessage(rpcError.message)) {
        setOnline(false);
        await saveSaleLocally();
        return;
      }
      return flash(`Invoice not saved: ${rpcError.message}.`);
    }
    if (!data) return flash("Supabase returned no saved invoice record. Check invoice history before retrying.");
    const saved = { ...payload, ...data, id: data.id, created_at: data.created_at } as Sale;
    setSales(v => [saved, ...v]);
    setSalesOffset(v => v + 1);
    setProducts(v => v.map(p => {
      const line = cart.find(x => !x.is_custom && x.product_id === p.id);
      return line ? { ...p, stock_qty: Math.max(0, p.stock_qty - line.qty) } : p;
    }));
    resetBillForm();
    navigateToSection("Invoices");
    flash(
      lang === "hi"
        ? `बिल ${invoiceNo} सेव हो गया और स्टॉक अपडेट हो गया`
        : `Invoice ${invoiceNo} saved and stock deducted`,
    );
  };
  const syncOffline = useCallback(async () => {
    if (!db || !authUserId || !online) {
      return flash("Sync requires an active internet connection and the signed-in shop account.");
    }
    if (shopAccess !== "allowed" || offlineAuthorization) {
      return flash("Waiting for Supabase to revalidate this account's shop permissions before sync.");
    }
    if (!syncableOperationCount && !conflictCount) {
      return flash("There are no offline operations waiting to sync.");
    }

    autoSyncAttemptedRef.current = offlineSyncQueueKey;
    setSyncingOffline(true);
    try {
      for (const operation of activeOfflineOperations) {
        if (operation.status === "conflict") {
          await retryOfflineOperation(operation.id);
        }
      }
      const result = await syncPendingOfflineOperations(db, authUserId);
      const operations = await listOfflineOperations(authUserId);
      setOfflineOperations(operations);
      let refreshError = "";
      if (result.synced > 0) {
        const allows = (permission: string) =>
          shopRole === "owner" || shopPermissions.includes(permission);
        const refreshErrors: string[] = [];
        let refreshedData: OfflineWorkspaceData = {
          sales,
          products,
          customers,
          suppliers,
          purchases,
        };
        if (allows("sales") || allows("reports") || allows("dashboard")) {
          const response = await db
            .from("sales")
            .select("*")
            .order("created_at", { ascending: false })
            .limit(30);
          if (response.error) refreshErrors.push(`sales: ${response.error.message}`);
          else {
            refreshedData.sales = response.data ?? [];
            setSalesOffset(response.data?.length ?? 0);
            setHasMoreSales((response.data?.length ?? 0) === 30);
          }
        }
        if (allows("products") || allows("billing") || allows("purchases") || allows("reports") || allows("dashboard")) {
          const response = await db.from("products").select("*").order("name");
          if (response.error) refreshErrors.push(`products: ${response.error.message}`);
          else refreshedData.products = response.data ?? [];
        }
        if (allows("customers") || allows("billing") || allows("reports") || allows("dashboard")) {
          const response = await db.from("customers").select("*").order("name");
          if (response.error) refreshErrors.push(`customers: ${response.error.message}`);
          else refreshedData.customers = response.data ?? [];
        }
        if (allows("suppliers") || allows("purchases") || allows("reports")) {
          const response = await db.from("suppliers").select("*").order("name");
          if (response.error) refreshErrors.push(`suppliers: ${response.error.message}`);
          else refreshedData.suppliers = response.data ?? [];
        }
        if (allows("purchases") || allows("reports") || allows("dashboard")) {
          const response = await db
            .from("purchases")
            .select("*")
            .order("created_at", { ascending: false })
            .limit(30);
          if (response.error) refreshErrors.push(`purchases: ${response.error.message}`);
          else refreshedData.purchases = response.data ?? [];
        }
        if (refreshErrors.length) {
          refreshError = `Sync completed, but refreshing shop data failed: ${refreshErrors.join("; ")}`;
        } else {
          for (const operation of operations) {
            if (operation.status !== "synced") {
              refreshedData = applyOfflineOperationToWorkspace(refreshedData, operation);
            }
          }
          setSales(refreshedData.sales as Sale[]);
          setProducts(refreshedData.products as Product[]);
          setCustomers(refreshedData.customers as Customer[]);
          setSuppliers(refreshedData.suppliers as Supplier[]);
          setPurchases(refreshedData.purchases as Purchase[]);
          setAppliedOfflineOperationIds(operations.map((operation) => operation.id));
        }
      }
      if (result.conflicts) {
        flash(`${result.synced} operation(s) synced; ${result.conflicts} need attention.${refreshError?` ${refreshError}`:""}`);
      } else if (result.synced) {
        flash(refreshError || `${result.synced} offline operation(s) synced successfully.`);
      } else {
        flash(refreshError || "No offline operations were ready to sync.");
      }
    } catch (error) {
      flash(`Sync stopped safely: ${error instanceof Error ? error.message : "Unknown sync error"}`);
    } finally {
      setSyncingOffline(false);
    }
  }, [
    db,
    authUserId,
    online,
    shopAccess,
    offlineAuthorization,
    shopRole,
    shopPermissions,
    activeOfflineOperations,
    conflictCount,
    syncableOperationCount,
    offlineSyncQueueKey,
    sales,
    products,
    customers,
    suppliers,
    purchases,
    flash,
  ]);
  useEffect(() => {
    if (
      online &&
      shopAccess === "allowed" &&
      !offlineAuthorization &&
      syncableOperationCount > 0 &&
      !syncingOffline &&
      autoSyncAttemptedRef.current !== offlineSyncQueueKey
    ) {
      autoSyncAttemptedRef.current = offlineSyncQueueKey;
      const timer = window.setTimeout(() => void syncOffline(), 0);
      return () => window.clearTimeout(timer);
    }
  }, [
    online,
    shopAccess,
    offlineAuthorization,
    syncableOperationCount,
    offlineSyncQueueKey,
    syncingOffline,
    syncOffline,
  ]);
  const doPrint = (s?: Sale) => { if(s)setPrintSale(s);window.setTimeout(()=>window.print(),80); };
  const printDraft=()=>{if(!customerId)return flash(t.selectCustomerError);if(!taxRateIsValid)return flash(lang === "hi" ? "0 से 100 के बीच सही GST % डालें।" : "Enter a GST rate between 0 and 100.");setPrintSale({id:editingSale?.id??"draft",invoice_no:editingSale?.invoice_no??`${settings.invoice_prefix}/DRAFT`,customer_id:customerId,customer_name:customer,customer_phone:phone,subtotal,discount:discountAmount,tax,total,received_amount:Math.min(Number(receivedAmount),total),payment_mode:payment,created_at:editingSale?.created_at??new Date().toISOString(),items:cart});window.setTimeout(()=>window.print(),80)};
  const refreshCustomerList = async (): Promise<string | null> => {
    if (!db) return "Cloud database is not configured.";
    const { data, error } = await db.from("customers").select("*").order("name");
    if (error) return error.message;
    if (!data) return "Supabase returned no customer list.";
    setCustomers(data as Customer[]);
    return null;
  };
  const refreshSupplierList = async (): Promise<string | null> => {
    if (!db) return "Cloud database is not configured.";
    const { data, error } = await db.from("suppliers").select("*").order("name");
    if (error) return error.message;
    if (!data) return "Supabase returned no supplier list.";
    setSuppliers(data as Supplier[]);
    return null;
  };
  const openNewCustomer = () => {
    setEditingCustomerId(null);
    setCustomerForm({ name: "", phone: "", address: "", gst_number: "" });
    setModal("customer");
  };
  const openEditCustomer = (record: Customer) => {
    setEditingCustomerId(record.id);
    setCustomerForm({
      name: record.name,
      phone: record.phone ?? "",
      address: record.address ?? "",
      gst_number: record.gst_number ?? "",
    });
    setModal("customer-edit");
  };
  const openNewSupplier = () => {
    setEditingSupplierId(null);
    setSupplierForm({ name: "", phone: "", address: "", gst_number: "" });
    setModal("supplier");
  };
  const openEditSupplier = (record: Supplier) => {
    setEditingSupplierId(record.id);
    setSupplierForm({
      name: record.name,
      phone: record.phone ?? "",
      address: record.address ?? "",
      gst_number: record.gst_number ?? "",
    });
    setModal("supplier-edit");
  };
  const addCustomer = async () => {
    const name = customerForm.name.trim();
    const gstNumber = normalizeGstin(customerForm.gst_number);
    if (!name) return flash("Enter customer name.");
    if (gstNumber && !gstinPattern.test(gstNumber)) {
      return flash("Enter a valid 15-character GSTIN for the customer.");
    }
    if ((modal === "customer" || modal === "customer-edit") && !canManageCustomers) {
      return flash("Customer management permission is required.");
    }
    if (modal === "customer-billing" && shopRole !== "owner" && !shopPermissions.includes("billing")) {
      return flash("Billing permission is required to add a customer from billing.");
    }
    if (!db || !authUserId || shopAccess !== "allowed") {
      return flash("A verified shop account is required before saving a customer.");
    }
    if (modal === "customer-edit" && editingCustomerId) {
      if (!online) return flash("Customer editing needs an internet connection; no changes were saved.");
      const { data, error } = await db.rpc("update_customer_profile", {
        p_customer_id: editingCustomerId,
        p_name: name,
        p_phone: customerForm.phone.trim() || null,
        p_address: customerForm.address.trim() || null,
        p_gst_number: gstNumber || null,
      });
      if (error) return flash(`Could not update customer: ${error.message}`);
      if (!data) return flash("Customer was not updated: Supabase returned no saved record.");
      const updatedCustomer = { ...data, outstanding: Number(data.outstanding ?? 0) } as Customer;
      setCustomers((current) => current.map((record) => record.id === updatedCustomer.id ? updatedCustomer : record));
      if (customerId === updatedCustomer.id) {
        setCustomer(updatedCustomer.name);
        setPhone(updatedCustomer.phone ?? "");
        setCustomerAddress(updatedCustomer.address ?? "");
        setCustomerGst(updatedCustomer.gst_number ?? "");
      }
      setEditingCustomerId(null);
      setModal("");
      const refreshError = await refreshCustomerList();
      flash(refreshError
        ? `Customer updated, but the list could not be refreshed: ${refreshError}`
        : "Customer updated successfully.");
      return;
    }
    const operationKind =
      modal === "customer-billing"
        ? "customer.create.billing"
        : "customer.create.manager";
    const saveCustomerLocally = async () => {
      try {
        const newCustomerId = crypto.randomUUID();
        const customerRecord: Customer = {
          id: newCustomerId,
          name,
          phone: customerForm.phone.trim(),
          address: customerForm.address.trim(),
          gst_number: gstNumber,
          outstanding: 0,
        };
        const operation = createOfflineOperation(authUserId, operationKind, customerRecord);
        await enqueueOfflineOperations([operation]);
        markOfflineOperationsApplied([operation.id]);
        setCustomers((current) => [customerRecord, ...current]);
        if(modal==="customer-billing"){setCustomerId(newCustomerId);setCustomer(name);setPhone(customerRecord.phone);setCustomerAddress(customerRecord.address??"");setCustomerGst(customerRecord.gst_number??"");setCustomerQuery("")}
        setModal(""); setCustomerForm({ name: "", phone: "", address: "", gst_number: "" });
        flash(lang === "hi" ? "ग्राहक ऑफलाइन सेव हुआ · इंटरनेट पर सिंक होगा" : "Customer saved on this device · pending sync");
      } catch (error) {
        flash(`Customer was not saved offline: ${error instanceof Error ? error.message : "Local storage failed"}`);
      }
    };
    if (!online) {
      await saveCustomerLocally();
      return;
    }
    const customerPayload = {
      ...customerForm,
      name,
      phone: customerForm.phone.trim(),
      address: customerForm.address.trim(),
      gst_number: gstNumber || null,
    };
    let data: Customer | null = null;
    let error: { message: string } | null = null;
    try {
      const result = modal === "customer-billing"
        ? await db.rpc("create_billing_customer", { p_customer: customerPayload })
        : await db.from("customers").insert(customerPayload).select().single();
      data = result.data as Customer | null;
      error = result.error;
    } catch (networkErr) {
      error = { message: networkErr instanceof Error ? networkErr.message : "Failed to fetch" };
    }
    if (error) {
      if (isNetworkFailureMessage(error.message)) {
        setOnline(false);
        await saveCustomerLocally();
        return;
      }
      return flash(`Could not save customer: ${error.message}`);
    }
    if (!data) return flash("Customer was not saved: Supabase returned no saved record.");
    const savedCustomer = { ...data, outstanding: Number(data.outstanding ?? 0) } as Customer;
    setCustomers((current) => [savedCustomer, ...current.filter((record) => record.id !== savedCustomer.id)]);
    if(modal==="customer-billing"){setCustomerId(data.id);setCustomer(data.name);setPhone(data.phone??"");setCustomerAddress(data.address??"");setCustomerGst(data.gst_number??"");setCustomerQuery("");}
    setModal(""); setCustomerForm({ name: "", phone: "", address: "", gst_number: "" });
    const refreshError = await refreshCustomerList();
    flash(refreshError
      ? `Customer saved, but the list could not be refreshed: ${refreshError}`
      : lang === "hi" ? "ग्राहक सेव हो गया" : "Customer saved and list refreshed.");
  };
  const deleteCustomer = async (record: Customer) => {
    if (!canManageCustomers) return flash("Customer management permission is required.");
    if (!db || !authUserId || shopAccess !== "allowed") {
      return flash("A verified shop account is required before deleting a customer.");
    }
    if (!online) return flash("Customer deletion needs an internet connection; no changes were made.");
    if (!window.confirm(`Delete customer "${record.name}"? Linked invoices or payment records prevent deletion.`)) return;
    const { error } = await db.rpc("delete_customer_if_unlinked", { p_customer_id: record.id });
    if (error) return flash(`Could not delete customer: ${error.message}`);
    setCustomers((current) => current.filter((customerRecord) => customerRecord.id !== record.id));
    if (customerId === record.id) {
      setCustomerId("");
      setCustomer("");
      setPhone("");
      setCustomerAddress("");
      setCustomerGst("");
    }
    const refreshError = await refreshCustomerList();
    flash(refreshError
      ? `Customer deleted, but the list could not be refreshed: ${refreshError}`
      : "Customer deleted successfully.");
  };
  const addSupplier = async () => {
    const name = supplierForm.name.trim();
    const gstNumber = normalizeGstin(supplierForm.gst_number);
    if (!name) return flash("Enter supplier name.");
    if (gstNumber && !gstinPattern.test(gstNumber)) {
      return flash("Enter a valid 15-character GSTIN for the supplier.");
    }
    if (!canManageSuppliers) return flash("Supplier management permission is required.");
    if (!db || !authUserId || shopAccess !== "allowed") {
      return flash("A verified shop account is required before saving a supplier.");
    }
    if (!online) return flash("Supplier changes need an internet connection; no changes were saved.");
    const supplierPayload = {
      name,
      phone: supplierForm.phone.trim(),
      address: supplierForm.address.trim(),
      gst_number: gstNumber || null,
    };
    if (modal === "supplier-edit" && editingSupplierId) {
      const { data, error } = await db.rpc("update_supplier_profile", {
        p_supplier_id: editingSupplierId,
        p_name: supplierPayload.name,
        p_phone: supplierPayload.phone || null,
        p_address: supplierPayload.address || null,
        p_gst_number: supplierPayload.gst_number,
      });
      if (error) return flash(`Could not update supplier: ${error.message}`);
      if (!data) return flash("Supplier was not updated: Supabase returned no saved record.");
      const updatedSupplier = data as Supplier;
      const previousName = suppliers.find((record) => record.id === updatedSupplier.id)?.name;
      setSuppliers((current) => current.map((record) => record.id === updatedSupplier.id ? updatedSupplier : record));
      if (previousName && previousName !== updatedSupplier.name) {
        setPurchases((current) => current.map((purchase) => purchase.supplier_name.trim().toLowerCase() === previousName.trim().toLowerCase()
          ? { ...purchase, supplier_name: updatedSupplier.name }
          : purchase));
      }
      setEditingSupplierId(null);
      setModal("");
      const refreshError = await refreshSupplierList();
      flash(refreshError
        ? `Supplier updated, but the list could not be refreshed: ${refreshError}`
        : "Supplier updated successfully.");
      return;
    }
    const { data, error } = await db.from("suppliers").insert(supplierPayload).select("*").single();
    if (error) return flash(`Could not save supplier: ${error.message}`);
    if (!data) return flash("Supplier was not saved: Supabase returned no saved record.");
    const savedSupplier = data as Supplier;
    setSuppliers((current) => [savedSupplier, ...current.filter((record) => record.id !== savedSupplier.id)]);
    setModal("");
    setSupplierForm({ name: "", phone: "", address: "", gst_number: "" });
    const refreshError = await refreshSupplierList();
    flash(refreshError
      ? `Supplier saved, but the list could not be refreshed: ${refreshError}`
      : "Supplier saved and list refreshed.");
  };
  const deleteSupplier = async (record: Supplier) => {
    if (!canManageSuppliers) return flash("Supplier management permission is required.");
    if (!db || !authUserId || shopAccess !== "allowed") {
      return flash("A verified shop account is required before deleting a supplier.");
    }
    if (!online) return flash("Supplier deletion needs an internet connection; no changes were made.");
    if (!window.confirm(`Delete supplier "${record.name}"? Linked purchase records prevent deletion.`)) return;
    const { error } = await db.rpc("delete_supplier_if_unlinked", { p_supplier_id: record.id });
    if (error) return flash(`Could not delete supplier: ${error.message}`);
    setSuppliers((current) => current.filter((supplierRecord) => supplierRecord.id !== record.id));
    const refreshError = await refreshSupplierList();
    flash(refreshError
      ? `Supplier deleted, but the list could not be refreshed: ${refreshError}`
      : "Supplier deleted successfully.");
  };
  const savePurchase = async () => {
    if (!db || !authUserId || shopAccess !== "allowed") {
      return flash("A verified shop account is required before saving a purchase.");
    }
    const payload = { supplier_name: purchaseForm.supplier_name, total: Number(purchaseForm.total), items: [{ name:purchaseForm.product_name, category:purchaseForm.category, purity:purchaseForm.purity, gross_weight:Number(purchaseForm.gross_weight), net_weight:Number(purchaseForm.net_weight), purchase_price:Number(purchaseForm.total), sale_price:0, qty:1 }] };
    if (!online) {
      const productId = crypto.randomUUID();
      const purchaseId = crypto.randomUUID();
      const productType = ["Gold", "Silver", "Diamond"].includes(purchaseForm.category)
        ? purchaseForm.category
        : "Gold";
      const purchasePayload = {
        id: purchaseId,
        supplier_name: purchaseForm.supplier_name.trim(),
        total: Number(purchaseForm.total),
        items: [{
          id: productId,
          new_product: true,
          name: purchaseForm.product_name.trim(),
          product_type: productType,
          category: purchaseForm.category.trim(),
          purity: purchaseForm.purity.trim(),
          gross_weight: Number(purchaseForm.gross_weight),
          net_weight: Number(purchaseForm.net_weight),
          purchase_price: Number(purchaseForm.total),
          sale_price: 0,
          qty: 1,
        }],
      };
      if (
        !purchasePayload.supplier_name ||
        !purchasePayload.items[0].name ||
        !purchasePayload.items[0].category ||
        !purchasePayload.items[0].purity ||
        !Number.isFinite(purchasePayload.total) ||
        purchasePayload.total < 0 ||
        !Number.isFinite(purchasePayload.items[0].gross_weight) ||
        !Number.isFinite(purchasePayload.items[0].net_weight) ||
        purchasePayload.items[0].gross_weight < 0 ||
        purchasePayload.items[0].net_weight < 0 ||
        purchasePayload.items[0].net_weight > purchasePayload.items[0].gross_weight
      ) {
        return flash("Enter valid supplier, product, weight, and purchase amount details.");
      }
      try {
        const operation = createOfflineOperation(authUserId, "purchase.create", purchasePayload);
        await enqueueOfflineOperations([operation]);
        markOfflineOperationsApplied([operation.id]);
        const localProduct: Product = {
          id: productId,
          name: purchasePayload.items[0].name,
          product_type: productType as Product["product_type"],
          category: purchasePayload.items[0].category,
          purity: purchasePayload.items[0].purity,
          gross_weight: purchasePayload.items[0].gross_weight,
          net_weight: purchasePayload.items[0].net_weight,
          stock_qty: 1,
          purchase_price: purchasePayload.items[0].purchase_price,
          sale_price: 0,
        };
        const localPurchase: Purchase = {
          id: purchaseId,
          supplier_name: purchasePayload.supplier_name,
          total: purchasePayload.total,
          created_at: new Date().toISOString(),
        };
        setProducts((current) =>
          [...current, localProduct].sort((left, right) => left.name.localeCompare(right.name)),
        );
        setPurchases((current) => [localPurchase, ...current]);
        setModal("");
        flash("Purchase and new stock saved on this device · pending sync");
      } catch (error) {
        flash(`Purchase was not saved offline: ${error instanceof Error ? error.message : "Local storage failed"}`);
      }
      return;
    }
    const { data, error } = await db.rpc("record_purchase", {p_purchase:payload});
    if (error) return flash(`Could not save purchase: ${error.message}`);
    const [productsResult,purchasesResult]=await Promise.all([db.from("products").select("*").order("name"),db.from("purchases").select("*").order("created_at",{ascending:false}).limit(30)]);
    if(productsResult.error||purchasesResult.error)return flash("Purchase saved, but refreshing inventory failed. Reload the page to see updated stock.");
    setProducts(productsResult.data as Product[]);setPurchases(purchasesResult.data as Purchase[]);setModal(""); flash(`Purchase ${data.id} recorded and stock updated`);
  };
  const saveSettings = () => { localStorage.setItem("naveen-settings", JSON.stringify(settings)); setTaxRate(settings.tax); flash(lang === "hi" ? "सेटिंग्स इस डिवाइस पर सेव हो गईं" : "Settings saved on this device"); };
  const toggleLanguage = (nextLang: Language) => {
    setLang(nextLang);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, nextLang);
  };
  useEffect(() => {
    const preloadTemplate = new window.Image();
    preloadTemplate.src = "/naveen-jewellers-invoice-template.jpg";
    const savedLang = localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (savedLang === "en" || savedLang === "hi") {
      window.setTimeout(() => setLang(savedLang), 0);
    }
    const raw = localStorage.getItem("naveen-settings");
    if (!raw) return;
    window.setTimeout(() => {
      try {
        const parsed = JSON.parse(raw) as Partial<typeof settings>;
        setSettings((current) => ({ ...current, ...parsed }));
        if (parsed.tax !== undefined && Number.isFinite(Number(parsed.tax))) {
          setTaxRate(parsed.tax);
        }
      } catch {
        // Ignore malformed local settings.
      }
    }, 0);
  }, []);

  const login=async(e:FormEvent<HTMLFormElement>)=>{
    e.preventDefault();
    setLoginBusy(true);
    setAuthFeedback(null);
    const result = await signIn(loginEmail, loginPassword);
    setLoginBusy(false);
    if(!result.ok && result.message){
      setAuthFeedback({kind:result.kind??"error",message:result.message});
    }
  };
  const register=async(e:FormEvent<HTMLFormElement>)=>{
    e.preventDefault();
    setLoginBusy(true);
    setAuthFeedback(null);
    const result = await registerUser(loginEmail, loginPassword);
    setLoginBusy(false);
    if(result.message){
      setAuthFeedback({kind:result.kind??"info",message:result.message});
    }
  };
  if(!routeReady||authLoading)return <div className="auth-screen">{lang==="hi"?"सुरक्षित शॉप एक्सेस लोड हो रहा है…":"Loading secure shop access…"}</div>;
  if(!authUser)return <div className="auth-screen"><form className="auth-card" onSubmit={authMode==="signIn"?login:register}>
    <Image src="/naveen-jewellers-logo.png" alt="Naveen Jewellers" width={2206} height={713} style={{width:180,height:"auto"}} priority/>
    <h1>नवीन ज्वेलर्स</h1>
    <p>{authMode==="signIn"?(lang==="hi"?"दुकान रिकॉर्ड खोलने के लिए लॉगिन करें":"Sign in to access shop records"):(lang==="hi"?"नया लॉगिन अकाउंट बनाएं":"Register a login account")}</p>
    {authFeedback&&<div className={`auth-feedback auth-${authFeedback.kind}`} role="status">{authFeedback.message}</div>}
    <label>{lang==="hi"?"ईमेल (Email)":"Email"}<input type="email" autoComplete="email" required value={loginEmail} onChange={e=>setLoginEmail(e.target.value)}/></label>
    <label>{lang==="hi"?"पासवर्ड (Password)":"Password"}<input type="password" autoComplete={authMode==="register"?"new-password":"current-password"} minLength={authMode==="register"?6:undefined} required value={loginPassword} onChange={e=>setLoginPassword(e.target.value)}/></label>
    <button disabled={loginBusy}>{loginBusy?(lang==="hi"?"कृपया प्रतीक्षा करें…":authMode==="register"?"Registering…":"Signing in…"):authMode==="register"?(lang==="hi"?"रजिस्टर करें":"Register"):(lang==="hi"?"लॉगिन करें":"Sign in")}</button>
    <button className="auth-switch-btn" type="button" disabled={loginBusy} onClick={()=>{setAuthMode(authMode==="signIn"?"register":"signIn");setAuthFeedback(null)}}>{authMode==="signIn"?(lang==="hi"?"नया अकाउंट बनाएं":"Need an account? Register"):(lang==="hi"?"पहले से अकाउंट है? लॉगिन करें":"Already registered? Sign in")}</button>
    <small>{authMode==="register"?"For instant signup, disable Supabase Auth → Providers → Email → Confirm email. Migration 004 makes the earliest account owner; later accounts still need owner access.":"पहला अकाउंट मालिक (Owner) बनता है; अन्य स्टाफ को एडमिन एक्सेस चाहिए।"}</small>
  </form></div>;
  if(authUser&&shopAccess!=="allowed")return <div className="auth-screen"><section className="auth-card">
    <Image src="/naveen-jewellers-logo.png" alt="Naveen Jewellers" width={2206} height={713} style={{width:180,height:"auto"}} priority/>
    <h1>{shopAccess==="checking"?(lang==="hi"?"एक्सेस जांच हो रही है…":"Checking access…"):shopAccess==="pending"?(lang==="hi"?"शॉप एक्सेस पेंडिंग है":"Shop access pending"):shopAccess==="inactive"?(lang==="hi"?"अकाउंट निष्क्रिय है":"Shop account deactivated"):(lang==="hi"?"शॉप एक्सेस सत्यापित नहीं हो सका":"Unable to verify shop access")}</h1>
    <p>{shopAccess==="pending"?"आपका लॉगिन सही है, लेकिन यह अकाउंट इस दुकान का सदस्य नहीं है। मालिक से एडमिन एक्सेस जोड़ने को कहें।":shopAccess==="inactive"?"यह एडमिन अकाउंट बंद किया गया है।":shopAccess==="error"?`सत्यापन त्रुटि: ${shopAccessError}`:"एक्सेस जांचा जा रहा है।"}</p>
    <button type="button" disabled={!online} onClick={()=>void revalidateAccess()}>{lang==="hi"?"पुनः प्रयास करें":"Verify access again"}</button>
    <button type="button" onClick={()=>void signOut()}>{t.signOutBtn}</button>
  </section></div>;

  const displayUserName =
    shopMemberName ||
    shopMembers.find((member) => member.user_id === authUser?.id)?.full_name?.trim() ||
    (shopRole === "owner" ? (lang === "hi" ? "नवीन (मालिक)" : "Owner") : (lang === "hi" ? "एडमिन" : "Admin"));
  const userInitials = displayUserName
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("") || "NJ";

  return <div className="app-shell">
    <header className="topbar counter-topbar">
      <div className="topbar-left" aria-hidden="true" />
      <div className="counter-title">
        <NjdLogoIcon />
        <Image
          src="/naveen-jewellers-logo.png"
          alt="नवीन ज्वेलर्स"
          width={2206}
          height={713}
          className="counter-brand-wordmark"
          priority
        />
      </div>
      <div className="top-actions" aria-label="Shop actions">
        <span className={`status-pill ${online ? "online" : "offline"}`}>
          <i />
          {online ? t.online : t.offline}
        </span>
        <button
          type="button"
          className="lang-toggle-btn"
          onClick={() => toggleLanguage(lang === "hi" ? "en" : "hi")}
          title={lang === "hi" ? "Switch to English" : "हिन्दी में बदलें"}
        >
          {lang === "hi" ? "हिन्दी / EN" : "EN / हिन्दी"}
        </button>
        <div className="user-menu-wrap" ref={userMenuRef}>
          <button
            type="button"
            className="user-menu-trigger"
            aria-expanded={userMenuOpen}
            onClick={() => setUserMenuOpen((open) => !open)}
          >
            <span className="mini-avatar">{userInitials}</span>
            <span className="user-menu-name">{displayUserName}</span>
            <span className="user-menu-caret">▾</span>
          </button>
          {userMenuOpen && (
            <div className="user-menu-dropdown" role="menu">
              <div className="user-menu-meta">
                <b>{displayUserName}</b>
                <small>{authUser.email}</small>
              </div>
              <button
                type="button"
                className="user-menu-signout"
                role="menuitem"
                onClick={() => {
                  setUserMenuOpen(false);
                  void signOut();
                }}
              >
                ↪ {t.signOutBtn}
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
    <nav className="primary-nav" aria-label="Dashboard navigation">
      {visibleSections.map(item=><button key={item.id} type="button" className={`primary-nav-link ${section===item.id?"active":""}`} aria-current={section===item.id?"page":undefined} onClick={()=>navigateToSection(item.id)}>
        <span className="nav-icon"><NavigationIcon name={item.icon}/></span><span>{SECTION_LABELS[lang][item.id]}</span>{item.id==="Invoices"&&<small>{sales.length}</small>}
      </button>)}
    </nav>
    <main className="main-area">
      <div className="page-content">
        <div className="welcome-row"><div><div className="eyebrow">{today?.toLocaleDateString(lang==="hi"?"hi-IN":"en-IN",{weekday:"long",day:"2-digit",month:"long",year:"numeric"}).toUpperCase()}</div><h1>{section === "Overview" ? t.goodMorning : currentSectionLabel}</h1><p>{section === "Overview" ? t.overviewSubtitle : `${t.managePrefix}${currentSectionLabel}${t.manageSuffix}`}</p></div>{section==="Overview"&&<button className="primary-btn" onClick={()=>navigateToSection("Billing")}><span>＋</span> {t.newInvoice}</button>}</div>
        {notice&&<div className="toast">✓ &nbsp;{notice}<button onClick={()=>setNotice("")}>×</button></div>}
      <div className={`offline-status-strip ${online?"online":"offline"}`} aria-live="polite">
        <span><i/>{online?t.online:t.offline}</span><span>{pendingSyncCount} {t.pendingSync}</span>
        {syncingOffline&&<span>{t.syncing}</span>}
      </div>
        {offlineAuthorization&&<div className="connection-note offline-access-note"><span>◈</span><div><b>{lang==="hi"?"ऑफलाइन मोड सक्रिय है":"Offline authorization in use"}</b><small>{lang==="hi"?"लोकल स्टोरेज में सहेजे गए डेटा के साथ काम चल रहा है। इंटरनेट आने पर बदलाव अपने आप सिंक होंगे।":"Working with locally verified shop data. Changes will sync with Supabase when internet returns."}</small></div></div>}
        {shopAccess==="allowed"&&shopAccessError&&<div className="connection-note" role="alert"><span>!</span><div><b>Offline authorization could not be saved</b><small>{shopAccessError}</small></div></div>}
        {dbStatus!=="Supabase connected · live data"&&<div className="connection-note"><span>◈</span><div><b>{dbStatus}</b><small>{online?"Confirm all Supabase migrations were applied and this user has an active shop membership.":lang==="hi"?"इस डिवाइस पर सहेजे गए डेटा के साथ ऑफलाइन कार्य जारी है।":"Working offline with locally stored device data."}</small></div><button type="button" onClick={()=>setSection("Settings")}>{t.setupBtn}</button></div>}
        {offlineStorageError&&<div className="connection-note" role="alert"><span>!</span><div><b>Offline storage issue</b><small>{offlineStorageError}</small></div></div>}
        {pendingSyncCount>0&&<section className="offline-queue-panel" aria-label="Offline synchronization queue">
          <div className="offline-queue-heading">
            <div><b>{pendingSyncCount} {t.pendingSync}</b><span>{conflictCount?`${conflictCount} ${lang==="hi"?"बदलावों पर ध्यान आवश्यक है":"operation(s) need attention."}`:online?t.waitingSecureSync:t.waitingForSync}</span></div>
            <button type="button" className="secondary-btn" disabled={!online||offlineAuthorization||syncingOffline} onClick={()=>void syncOffline()}>{syncingOffline?t.syncing:conflictCount?t.retryConflictsSync:t.syncNow}</button>
          </div>
          {activeOfflineOperations.filter((operation)=>operation.status!=="synced").map((operation)=><div className="offline-queue-item" key={operation.id}>
            <div><b>{operation.kind}</b><span>{operation.status==="conflict"?operation.error??"Sync conflict":operation.status==="blocked"?operation.error??"Waiting for a prerequisite":operation.status==="syncing"?"Sync in progress":"Queued on this device"}</span></div>
            {operation.status==="conflict"&&<div className="offline-queue-actions">
              <button type="button" className="text-btn" onClick={()=>void retryOfflineOperation(operation.id).then(()=>flash("Operation queued for retry")).catch((error:unknown)=>flash(`Could not retry operation: ${error instanceof Error?error.message:"Local storage failed"}`))}>Retry</button>
              <button type="button" className="text-btn" onClick={()=>void (async()=>{
                if(!window.confirm("Discard this operation from this device? It will not be sent to Supabase. Re-enter it after resolving the conflict."))return;
                try {
                  const discarded=await discardConflictedOfflineOperation(operation.id);
                  flash(discarded?"Operation discarded locally.":"Cannot discard while another queued operation depends on it.");
                } catch(error) {
                  flash(`Could not discard operation: ${error instanceof Error?error.message:"Local storage failed"}`);
                }
              })()}>Discard</button>
            </div>}
          </div>)}
        </section>}
        {section==="Overview"&&<>
          <div className="metrics-grid">
            <Metric title={t.salesToday} value={money(salesToday)} change={`${sales.filter(s=>today&&new Date(s.created_at).toDateString()===today.toDateString()).length} ${t.invoicesLabel}`} sub={t.recordedToday} tone="neutral" icon="↗"/>
            <Metric title={t.stockValue} value={money(stockValue)} change={`${activeProducts.length} ${t.itemsLabel}`} sub={t.atCurrentPrice} tone="neutral" icon="◇"/>
            <Metric title={t.purchasesMonth} value={money(purchases.reduce((a,p)=>a+Number(p.total),0))} change={`${purchases.length} ${t.entriesLabel}`} sub={t.recordedThisMonth} tone="neutral" icon="↙"/>
            <Metric title={t.pendingPayments} value={money(customers.reduce((a,c)=>a+Number(c.outstanding||0),0))} change={t.viewDues} sub={t.acrossCustomers} tone="warn" icon="◷"/>
          </div>
          <section className="panel dashboard-products">
            <div className="panel-head">
              <div><h2>{t.inventoryTitle}</h2><p>{t.inventoryDesc}</p></div>
              <button type="button" className="text-btn" onClick={()=>navigateToSection("Inventory")}>{t.viewProducts}</button>
            </div>
            <div className="dashboard-product-grid">
              {activeProducts.slice(0, 8).map(product => (
                <button type="button" className="dashboard-product-card" key={product.id} onClick={() => navigateToSection("Inventory")}>
                  <div className="dashboard-product-media">
                    <ProductImage src={product.image_url} alt={`${product.name} product`} width={320} height={200} className="dashboard-product-image"/>
                    {product.purity && <span className="dashboard-product-purity">{product.purity}</span>}
                  </div>
                  <div className="dashboard-product-info">
                    <b>{product.name}</b>
                    <div className="dashboard-product-price">{money(Number(product.sale_price || 0))}</div>
                    <div className="dashboard-product-meta">
                      <span>{product.product_type} · {product.net_weight}g</span>
                      <em className={product.stock_qty <= (product.low_stock_threshold ?? 1) ? "low" : "ok"}>
                        {product.stock_qty} {t.inStock}
                      </em>
                    </div>
                  </div>
                </button>
              ))}
              {!activeProducts.length && <p className="small-copy">{t.noActiveProducts}</p>}
            </div>
          </section>
          <div className="overview-grid"><section className="panel sales-panel"><div className="panel-head"><div><h2>{t.salesOverview}</h2><p>{t.revenueRecorded}</p></div><select className="select-compact" defaultValue="week"><option value="week">{t.thisWeek}</option><option value="month">{t.thisMonth}</option><option value="year">{t.thisYear}</option></select></div><div className="chart-summary"><b>{money(salesToday)}</b><small>{t.todaysSalesSub}</small></div>{sales.length?<div className="real-sales-list">{sales.slice(0,7).map(s=><div key={s.id}><span>{s.invoice_no}</span><i><em style={{width:`${Math.max(4,Math.min(100,Number(s.total)/(Math.max(...sales.map(x=>Number(x.total)))||1)*100))}%`}}/></i><b>{money(Number(s.total))}</b></div>)}</div>:<div className="empty">{t.noSalesYet}</div>}</section><section className="panel mix-panel"><div className="panel-head"><div><h2>{t.businessActivity}</h2><p>{t.liveRecords}</p></div><button className="dots" onClick={()=>setSection("Reports")}>•••</button></div><div className="activity-total">{sales.length}</div><div className="activity-label">{t.invoicesRecorded}</div><div className="activity-row"><span>{t.productsInStock}</span><b>{activeProducts.length}</b></div><div className="activity-row"><span>{t.customerRecords}</span><b>{customers.length}</b></div></section></div>
          <section className="panel transactions"><div className="panel-head"><div><h2>{t.recentTransactions}</h2><p>{t.latestSales}</p></div><button className="text-btn" onClick={()=>setSection("Invoices")}>{t.viewAllInvoices} <span>→</span></button></div><div className="table-wrap"><table><thead><tr><th>{t.invoiceCol}</th><th>{t.customerCol}</th><th>{t.dateTimeCol}</th><th>{t.paymentCol}</th><th className="right">{t.amountCol}</th><th/></tr></thead><tbody>{sales.slice(0,5).map(s=><tr key={s.id}><td><b className="invoice-number">{s.invoice_no}</b></td><td><span className="customer-initial">{s.customer_name.slice(0,1)}</span>{s.customer_name}</td><td>{new Date(s.created_at).toLocaleString("en-IN",{day:"2-digit",month:"short",hour:"2-digit",minute:"2-digit"})}</td><td><span className="pay-tag">{s.payment_mode}</span></td><td className="right amount-cell">{money(Number(s.total))}</td><td><button className="row-more" onClick={()=>doPrint(s)}>↗</button></td></tr>)}</tbody></table>{!sales.length&&<div className="empty">{t.noInvoicesYet}</div>}</div></section>
          <div className="bottom-status"><span><i/> {dbStatus}</span><span>GSTIN&nbsp; {settings.gst}</span></div>
        </>}
        {section==="Billing"&&<BillingCounter
          lang={lang}
          products={billingProducts}
          customers={customers}
          items={cart}
          setItems={setCart}
          customerId={customerId}
          selectCustomer={(id)=>{const c=customers.find(x=>x.id===id);setCustomerId(c?.id??"");setCustomer(c?.name??"");setPhone(c?.phone??"");setCustomerAddress(c?.address??"");setCustomerGst(c?.gst_number??"");setCustomerQuery("")}}
          customerName={customer}
          phone={phone}
          address={customerAddress}
          gst={customerGst}
          currentDate={today}
          query={customerQuery}
          setQuery={setCustomerQuery}
          category={category}
          setCategory={setCategory}
          search={search}
          setSearch={setSearch}
          discount={discountAmount}
          setDiscount={setDiscount}
          taxRate={taxRate}
          setTaxRate={setTaxRate}
          making={makingTotal}
          wastage={wastageTotal}
          subtotal={subtotal}
          tax={tax}
          total={total}
          payment={payment}
          setPayment={setPayment}
          received={receivedAmount}
          setReceived={(value)=>{setReceived(value);setReceivedTouched(true)}}
          invoicePrefix={settings.invoice_prefix}
          editingInvoice={editingSale?.invoice_no ?? null}
          onCancelEdit={cancelSaleEdit}
          onNewCustomer={()=>setModal("customer-billing")}
          onNewBill={()=>{resetBillForm();setCustomerQuery("");setReceivedTouched(false);setPayment("Cash")}}
          onSave={commitSale}
          onPrint={printDraft}
          onNotice={flash}
        />}
        {section==="Invoices"&&<section className="panel module-panel">
          <ModuleHead title={t.invoiceHistory} desc={t.invoiceHistoryDesc} action={t.exportCsv} onAction={()=>downloadCsv("invoices.csv",["Invoice","Customer","Amount","Payment","Date"],sales.map(s=>[s.invoice_no,s.customer_name,s.total,s.payment_mode,s.created_at]))}/>
          <input className="search-input module-search" placeholder={`⌕  ${t.searchInvoiceCustomer}`} value={filter} onChange={e=>setFilter(e.target.value)}/>
          <div className="table-wrap">
            <table><thead><tr><th>{t.invoiceCol}</th><th>{t.customerCol}</th><th>{t.dateCol}</th><th>{t.paymentCol}</th><th className="right">{t.totalCol}</th><th/></tr></thead>
              <tbody>{sales.filter(s=>`${s.invoice_no} ${s.customer_name}`.toLowerCase().includes(filter.toLowerCase())).map(s=><tr key={s.id}>
                <td><b className="invoice-number">{s.invoice_no}</b></td><td>{s.customer_name}</td><td>{new Date(s.created_at).toLocaleDateString("en-IN")}</td>
                <td><span className="pay-tag">{s.payment_mode}</span></td><td className="right amount-cell">{money(s.total)}</td>
                <td className="invoice-actions">
                  {canEditExistingSales&&<button className="text-btn" type="button" disabled={!online||Boolean(s.offline_pending)} onClick={()=>startEditingSale(s)}>{t.edit}</button>}
                  <button className="text-btn" type="button" onClick={()=>doPrint(s)}>{t.reprint}</button>
                </td>
              </tr>)}</tbody>
            </table>
            {!sales.length&&<EmptyModule message={t.noInvoicesYet} action={t.createFirstInvoice} onAction={()=>setSection("Billing")}/>}
          </div>
          {hasMoreSales&&<div className="invoice-load-more"><button className="secondary-btn" disabled={loadingMoreSales} onClick={()=>void loadMoreSales()}>{loadingMoreSales?t.loading:t.loadOlderInvoices}</button></div>}
        </section>}
        {section==="Inventory"&&<ProductsSection
          db={db}
          authUserId={authUserId}
          online={online}
          lang={lang}
          offlineOperations={activeOfflineOperations}
          products={products}
          defaultGst={settings.tax}
          onProductsChange={setProducts}
          onOfflineOperationsApplied={markOfflineOperationsApplied}
          onNotice={flash}
          onSessionExpired={revalidateAccess}
        />}
        {section==="Customers"&&<section className="panel module-panel"><ModuleHead title={t.customersTitle} desc={t.customersDesc} action={canManageCustomers?t.addCustomer:undefined} onAction={openNewCustomer}/><input className="search-input module-search" placeholder={`⌕  ${t.searchCustomers}`} value={filter} onChange={e=>setFilter(e.target.value)}/><div className="table-wrap"><table><thead><tr><th>{t.customerCol}</th><th>{t.phoneCol}</th><th>{t.gstCol}</th><th>{t.addressCol}</th><th>{t.invoicesCountCol}</th><th>{t.lastPurchaseCol}</th><th className="right">{t.outstandingCol}</th>{canManageCustomers&&<th>{t.actionsCol}</th>}</tr></thead><tbody>{customers.filter(c=>`${c.name} ${c.phone} ${c.gst_number??""} ${c.address??""}`.toLowerCase().includes(filter.toLowerCase())).map(c=>{const cs=sales.filter(x=>x.customer_id===c.id||(!x.customer_id&&x.customer_name===c.name));return <tr key={c.id}><td><span className="customer-initial">{c.name.slice(0,1)}</span><b>{c.name}</b></td><td>{c.phone||"—"}</td><td>{c.gst_number||"—"}</td><td>{c.address||"—"}</td><td>{cs.length}</td><td>{cs[0]?new Date(cs[0].created_at).toLocaleDateString("en-IN"):"—"}</td><td className="right amount-cell">{money(c.outstanding||0)}</td>{canManageCustomers&&<td className="admin-actions"><button className="text-btn" type="button" onClick={()=>openEditCustomer(c)}>{t.edit}</button><button className="text-btn danger-text" type="button" onClick={()=>void deleteCustomer(c)}>{t.delete}</button></td>}</tr>})}</tbody></table>{!customers.length&&<EmptyModule message={t.noCustomersMsg} action={canManageCustomers?t.addCustomer:undefined} onAction={openNewCustomer}/>}</div></section>}
        {section==="Suppliers"&&<section className="panel module-panel"><ModuleHead title={t.suppliersTitle} desc={t.suppliersDesc} action={canManageSuppliers?t.addSupplier:undefined} onAction={openNewSupplier}/><input className="search-input module-search" placeholder={`⌕  ${t.searchSuppliers}`} value={filter} onChange={e=>setFilter(e.target.value)}/><div className="table-wrap"><table><thead><tr><th>{t.supplierCol}</th><th>{t.phoneCol}</th><th>{t.gstCol}</th><th>{t.addressCol}</th><th>{t.purchasesCountCol}</th><th className="right">{t.totalPurchasedCol}</th>{canManageSuppliers&&<th>{t.actionsCol}</th>}</tr></thead><tbody>{suppliers.filter(s=>`${s.name} ${s.phone} ${s.gst_number??""} ${s.address??""}`.toLowerCase().includes(filter.toLowerCase())).map(s=>{const ps=purchases.filter(p=>p.supplier_name===s.name);return <tr key={s.id}><td><b>{s.name}</b></td><td>{s.phone||"—"}</td><td>{s.gst_number||"—"}</td><td>{s.address||"—"}</td><td>{ps.length}</td><td className="right amount-cell">{money(ps.reduce((a,p)=>a+Number(p.total),0))}</td>{canManageSuppliers&&<td className="admin-actions"><button className="text-btn" type="button" onClick={()=>openEditSupplier(s)}>{t.edit}</button><button className="text-btn danger-text" type="button" onClick={()=>void deleteSupplier(s)}>{t.delete}</button></td>}</tr>})}</tbody></table>{!suppliers.length&&<EmptyModule message={t.noSuppliersMsg} action={canManageSuppliers?t.addSupplier:undefined} onAction={openNewSupplier}/>}</div></section>}
        {section==="Purchases"&&<section className="panel module-panel"><ModuleHead title={t.purchasesTitle} desc={t.purchasesDesc} action={t.recordPurchase} onAction={()=>setModal("purchase")}/><div className="table-wrap"><table><thead><tr><th>{t.supplierCol}</th><th>{t.dateCol}</th><th>{t.itemsCol}</th><th className="right">{t.purchaseTotalCol}</th></tr></thead><tbody>{purchases.map(p=><tr key={p.id}><td><b>{p.supplier_name}</b></td><td>{new Date(p.created_at).toLocaleDateString("en-IN")}</td><td>{Array.isArray((p as Purchase&{items?:unknown[]}).items)?(p as Purchase&{items:unknown[]}).items.length:1}</td><td className="right amount-cell">{money(p.total)}</td></tr>)}</tbody></table>{!purchases.length&&<EmptyModule message={t.noPurchasesMsg} action={t.recordPurchase} onAction={()=>setModal("purchase")}/>}</div></section>}
        {section==="Reports"&&<><div className="metrics-grid"><Metric title={t.grossSales} value={money(sales.reduce((a,s)=>a+Number(s.total),0))} change={`${sales.length} ${t.invoicesLabel}`} sub={t.allInvoices} tone="up" icon="↗"/><Metric title={t.gstCollected} value={money(sales.reduce((a,s)=>a+Number(s.tax||0),0))} change={t.salesTax} sub={t.fromSavedInvoices} tone="neutral" icon="▥"/><Metric title={t.purchasesTitle} value={money(purchases.reduce((a,p)=>a+Number(p.total),0))} change={`${purchases.length} ${t.entriesLabel}`} sub={t.recordedCosts} tone="neutral" icon="↙"/><Metric title={t.estimatedMargin} value={money(sales.reduce((a,s)=>a+Number(s.total),0)-purchases.reduce((a,p)=>a+Number(p.total),0))} change={t.salesMinusPurchases} sub={t.beforeOperating} tone="warn" icon="◈"/></div><section className="panel module-panel"><ModuleHead title={t.reportsTitle} desc={t.reportsDesc}/><div className="report-cards"><ReportCard icon="↗" title={t.salesReport} desc={t.salesReportDesc} action={t.downloadCsv} onClick={()=>downloadCsv("sales-report.csv",["Invoice","Customer","Total","Payment","Date"],sales.map(s=>[s.invoice_no,s.customer_name,s.total,s.payment_mode,s.created_at]))}/><ReportCard icon="◇" title={t.stockReport} desc={t.stockReportDesc} action={t.downloadCsv} onClick={()=>downloadCsv("stock-report.csv",["Product","Category","Purity","Gross weight","Net weight","Quantity","Sale price"],activeProducts.map(p=>[p.name,p.category,p.purity,p.gross_weight,p.net_weight,p.stock_qty,p.sale_price]))}/><ReportCard icon="↙" title={t.purchaseReport} desc={t.purchaseReportDesc} action={t.downloadCsv} onClick={()=>downloadCsv("purchase-report.csv",["Supplier","Total","Date"],purchases.map(p=>[p.supplier_name,p.total,p.created_at]))}/></div></section></>}
        {section==="AdminManagement"&&<section className="panel module-panel admin-management-panel">
          <div className="panel-head module-heading">
            <div><h2>{t.adminTitle}</h2><p>{t.adminDesc}</p></div>
            <button className="primary-btn" onClick={()=>{setShowAddAdmin(value=>!value);setAdminStatus("");setAdminForm({ ...emptyAdminForm, permissions:[...initialAdminPermissions] });}}>
              {showAddAdmin?t.cancel:t.addAdmin}
            </button>
          </div>
          {showAddAdmin&&<form className="admin-editor" onSubmit={createAdmin}>
            <h3>Create admin account</h3>
            <div className="admin-form-grid">
              <label>Full Name<input className="form-input" required minLength={2} maxLength={120} value={adminForm.full_name} onChange={event=>setAdminForm({...adminForm,full_name:event.target.value})}/></label>
              <label>Email Address<input className="form-input" type="email" autoComplete="email" required value={adminForm.email} onChange={event=>setAdminForm({...adminForm,email:event.target.value})}/></label>
              <label>Password<input className="form-input" type="password" autoComplete="new-password" minLength={8} required value={adminForm.password} onChange={event=>setAdminForm({...adminForm,password:event.target.value})}/></label>
              <label>Confirm Password<input className="form-input" type="password" autoComplete="new-password" minLength={8} required value={adminForm.password_confirm} onChange={event=>setAdminForm({...adminForm,password_confirm:event.target.value})}/></label>
              <label>Mobile Number (optional)<input className="form-input" type="tel" maxLength={30} value={adminForm.mobile_number} onChange={event=>setAdminForm({...adminForm,mobile_number:event.target.value})}/></label>
              <label>Role<select className="form-input" value={adminForm.role} disabled><option value="admin">Admin</option></select></label>
            </div>
            <fieldset className="permission-picker"><legend>Section permissions</legend>
              {permissionOptions.map(option=><label key={option.id}><input type="checkbox" checked={adminForm.permissions.includes(option.id)} onChange={event=>setAdminForm(current=>({...current,permissions:event.target.checked?[...new Set([...current.permissions,option.id])]:current.permissions.filter(permission=>permission!==option.id)}))}/>{PERMISSION_LABELS[lang][option.id] ?? option.label}</label>)}
            </fieldset>
            <button className="primary-btn" type="submit" disabled={adminBusy}>{adminBusy?"Creating account…":"Create Admin"}</button>
            <p className="small-copy">The account is created in Supabase Auth. The password is never written to the shop database; share it with the admin securely.</p>
          </form>}
          {editingAdmin&&<form className="admin-editor" onSubmit={saveAdminEdit}>
            <h3>Edit {editingAdmin.full_name || editingAdmin.email || "admin"}</h3>
            <div className="admin-form-grid">
              <label>Full Name<input className="form-input" required minLength={2} maxLength={120} value={editingAdminForm.full_name} onChange={event=>setEditingAdminForm({...editingAdminForm,full_name:event.target.value})}/></label>
              <label>Email Address<input className="form-input" type="email" autoComplete="email" required value={editingAdminForm.email} onChange={event=>setEditingAdminForm({...editingAdminForm,email:event.target.value})}/></label>
              <label>Mobile Number (optional)<input className="form-input" type="tel" maxLength={30} value={editingAdminForm.mobile_number} onChange={event=>setEditingAdminForm({...editingAdminForm,mobile_number:event.target.value})}/></label>
              <label>Role<select className="form-input" value={editingAdminForm.role} disabled><option value="admin">Admin</option></select></label>
              <label>Account Status<select className="form-input" value={editingAdminForm.status} onChange={event=>setEditingAdminForm({...editingAdminForm,status:event.target.value as "active"|"inactive"})}><option value="active">Active</option><option value="inactive">Inactive</option></select></label>
              <label>New Password (optional)<input className="form-input" type="password" autoComplete="new-password" minLength={8} value={editingAdminForm.password} onChange={event=>setEditingAdminForm({...editingAdminForm,password:event.target.value})}/></label>
              <label>Confirm New Password<input className="form-input" type="password" autoComplete="new-password" minLength={8} value={editingAdminForm.password_confirm} onChange={event=>setEditingAdminForm({...editingAdminForm,password_confirm:event.target.value})}/></label>
            </div>
            <fieldset className="permission-picker"><legend>Section permissions</legend>
              {permissionOptions.map(option=><label key={option.id}><input type="checkbox" checked={editingAdminForm.permissions.includes(option.id)} onChange={event=>setEditingAdminForm(current=>({...current,permissions:event.target.checked?[...new Set([...current.permissions,option.id])]:current.permissions.filter(permission=>permission!==option.id)}))}/>{PERMISSION_LABELS[lang][option.id] ?? option.label}</label>)}
            </fieldset>
            <div className="admin-editor-actions"><button className="primary-btn" type="submit" disabled={adminBusy}>{adminBusy?"Saving…":"Save changes"}</button><button className="secondary-btn" type="button" onClick={()=>setEditingAdmin(null)}>{t.cancel}</button></div>
            <p className="small-copy">If email confirmation is enabled in Supabase, the new email remains pending until it is confirmed. Password changes are sent directly to Supabase Auth.</p>
          </form>}
          {adminStatus&&<p className="admin-status" role="status">{adminStatus}</p>}
          <div className="admin-list-toolbar">
            <input className="search-input" type="search" placeholder="Search admins by name or email" value={adminSearch} onChange={event=>setAdminSearch(event.target.value)}/>
            <span>{shopMembers.filter(member=>member.role==="admin").length} admin account(s)</span>
          </div>
          <div className="table-wrap">
            <table className="admin-table"><thead><tr><th>ADMIN NAME</th><th>EMAIL</th><th>MOBILE</th><th>ROLE</th><th>STATUS</th><th>CREATED</th><th>ACTIONS</th></tr></thead>
              <tbody>{filteredShopMembers.map(member=><tr key={member.user_id}>
                <td><b>{member.full_name||"—"}</b>{member.user_id===authUser?.id&&<small className="admin-self-label">You</small>}</td>
                <td>{member.email||"—"}</td><td>{member.mobile_number||"—"}</td>
                <td><span className="purity-tag">{member.role==="owner"?"Owner":"Admin"}</span></td>
                <td><span className={`admin-status-pill ${member.status}`}>{member.status==="active"?"Active":"Inactive"}</span></td>
                <td>{member.created_at?new Date(member.created_at).toLocaleDateString("en-IN"):"—"}</td>
                <td className="admin-actions">
                  {member.role==="owner"?<span className="small-copy">Primary Owner</span>:<>
                    <button className="text-btn" type="button" onClick={()=>{setEditingAdmin(member);setEditingAdminForm({full_name:member.full_name,email:member.email??"",mobile_number:member.mobile_number??"",role:"admin",status:member.status,permissions:[...member.permissions],password:"",password_confirm:""});setAdminStatus("");}}>{t.edit}</button>
                    <button className="text-btn" type="button" disabled={adminBusy||member.user_id===authUser?.id} onClick={()=>void setAdminStatusFor(member,member.status==="active"?"inactive":"active")}>{member.status==="active"?"Deactivate":"Activate"}</button>
                    <button className="text-btn danger-text" type="button" disabled={adminBusy||member.user_id===authUser?.id} onClick={()=>void deleteAdmin(member)}>{t.delete}</button>
                  </>}
                </td>
              </tr>)}</tbody>
            </table>
            {!filteredShopMembers.length&&<div className="empty-block"><div>◇</div><p>{adminSearch?"No admin matches that search.":"No admin accounts are available."}</p></div>}
            {!adminSearch&&shopMembers.every(member=>member.role!=="admin")&&<div className="empty-block"><p>No additional admin accounts have been created.</p></div>}
          </div>
        </section>}
        {section==="Settings"&&<div className="settings-grid">
          <section className="panel settings-panel">
            <div className="panel-head"><div><h2>{t.settingsShopTitle}</h2><p>{t.settingsShopDesc}</p></div></div>
            <label className="field-label">{t.languageLabel}</label>
            <select className="form-input" value={lang} onChange={e=>toggleLanguage(e.target.value as Language)}>
              <option value="hi">हिन्दी (Hindi)</option>
              <option value="en">English</option>
            </select>
            <label className="field-label">{t.shopNameLabel}</label><input className="form-input" value="नवीन ज्वेलर्स" readOnly/>
            <label className="field-label">{t.shopAddressLabel}</label><textarea className="form-input" rows={2} value={settings.address} onChange={e=>setSettings({...settings,address:e.target.value})}/>
            <div className="settings-two">
              <div><label className="field-label">{t.gstNumberLabel}</label><input className="form-input" value={settings.gst} onChange={e=>setSettings({...settings,gst:e.target.value})}/></div>
              <div><label className="field-label">{t.contactPhoneLabel}</label><input className="form-input" placeholder={lang==="hi"?"मोबाइल नंबर लिखें":"Add shop number"} value={settings.phone} onChange={e=>setSettings({...settings,phone:e.target.value})}/></div>
            </div>
            <div className="settings-two">
              <div><label className="field-label">{t.invoicePrefixLabel}</label><input className="form-input" value={settings.invoice_prefix} onChange={e=>setSettings({...settings,invoice_prefix:e.target.value})}/></div>
              <div><label className="field-label">{t.defaultGstLabel}</label><select className="form-input" value={settings.tax} onChange={e=>setSettings({...settings,tax:e.target.value})}><option value="0">0%</option><option value="3">3%</option><option value="5">5%</option></select></div>
            </div>
            <button className="primary-btn" onClick={saveSettings}>{t.saveSettings}</button>
          </section>
          <section className="panel settings-panel">
            <div className="panel-head"><div><h2>{t.dataSyncTitle}</h2><p>{t.dataSyncDesc}</p></div></div>
            <div className="setting-row"><div className="setting-status">◈</div><div><b>{t.supabaseDbLabel}</b><span>{dbStatus}</span></div><i className={dbStatus.includes("connected")?"setting-good":"setting-pending"}/></div>
            <div className="setting-row"><div className="setting-status">⇄</div><div><b>{t.shopRoleLabel}</b><span>{shopRole || "Loading role"} ({authUser.email})</span></div><i className={shopRole?"setting-good":"setting-pending"}/></div>
            <div className="setting-row"><div className="setting-status">⇄</div><div><b>{t.offlineOpsLabel}</b><span>{pendingSyncCount} {t.pendingOpsDesc}</span></div><i className={pendingSyncCount?"setting-pending":"setting-good"}/></div>
            <p className="small-copy">{t.offlineNoteText}</p>
            <div className="settings-action-row">
              <button className="secondary-btn" disabled={!online||offlineAuthorization||syncingOffline} onClick={()=>void syncOffline()}>{syncingOffline?t.syncing:`⟳  ${t.syncNow}`}</button>
              <button className="secondary-btn" type="button" onClick={()=>void signOut()}>↪ {t.signOutBtn}</button>
            </div>
            <div className="settings-divider"/><h3>{t.localExportTitle}</h3><p className="small-copy">{t.localExportDesc}</p>
            <button className="secondary-btn" onClick={()=>downloadCsv("naveen-invoices-backup.csv",["Invoice","Customer","Amount","Payment","Date"],sales.map(s=>[s.invoice_no,s.customer_name,s.total,s.payment_mode,s.created_at]))}>{t.exportInvoiceData}</button>
            <a className="migration-link" href="/supabase/migration-custom-bill-items.sql" download>Download custom bill items migration →</a>
            <a className="migration-link" href="/supabase/migration.sql" download>Download Supabase setup migration →</a>
            <a className="migration-link" href="/supabase/migration-atomic-billing.sql" download>Download atomic billing migration →</a>
            <a className="migration-link" href="/supabase/migration-shop-admin-roles.sql" download>Download owner/admin roles migration →</a>
            <a className="migration-link" href="/supabase/migration-first-user-owner-bootstrap.sql" download>Download first-user owner migration →</a>
            <a className="migration-link" href="/supabase/migration-admin-user-management.sql" download>Download admin management and permissions migration →</a>
            <a className="migration-link" href="/supabase/migration-shop-member-status.sql" download>Download shop member status repair migration →</a>
            <a className="migration-link" href="/supabase/migration-products-gst.sql" download>Download products GST & batch insert migration →</a>
            <a className="migration-link" href="/supabase/migration-product-inventory-management.sql" download>Download product inventory and stock history migration →</a>
            <a className="migration-link" href="/supabase/migration-diamond-product-type.sql" download>Download Diamond product type migration →</a>
            <a className="migration-link" href="/supabase/migration-offline-operation-sync.sql" download>Download offline operation sync migration →</a>
            <a className="migration-link" href="/supabase/migration-edit-sales-archive-products.sql" download>Download invoice editing and product archive migration →</a>
            <a className="migration-link" href="/supabase/migration-offline-operation-receipts-repair.sql" download>Download offline receipt repair migration →</a>
            <a className="migration-link" href="/supabase/migration-customer-supplier-management.sql" download>Download customer & supplier management migration →</a>
          </section>
        </div>}
      </div>
    </main>
    {modal&&<div className="modal-backdrop" onClick={()=>setModal("")}><div className="modal" onClick={e=>e.stopPropagation()}><div className="modal-title"><div><h2>{modal==="customer-edit"?(lang==="hi"?"ग्राहक बदलें":"Edit customer"):modal==="customer"||modal==="customer-billing"?(lang==="hi"?"नया ग्राहक जोड़ें":"Add customer"):modal==="supplier-edit"?(lang==="hi"?"सप्लायर बदलें":"Edit supplier"):modal==="supplier"?(lang==="hi"?"नया सप्लायर जोड़ें":"Add supplier"):(lang==="hi"?"खरीद दर्ज करें":"Record a purchase")}</h2><p>{lang==="hi"?"आगे बढ़ने के लिए विवरण भरें":"Enter the details below to continue"}</p></div><button type="button" onClick={()=>setModal("")}>×</button></div>
      {(modal==="customer"||modal==="customer-billing"||modal==="customer-edit")&&<><label className="field-label" htmlFor="customer-name">{lang==="hi"?"ग्राहक का नाम":"CUSTOMER NAME"}</label><input id="customer-name" className="form-input" required maxLength={120} value={customerForm.name} onChange={e=>setCustomerForm({...customerForm,name:e.target.value})}/><label className="field-label" htmlFor="customer-phone">{t.phoneCol}</label><input id="customer-phone" className="form-input" type="tel" maxLength={30} value={customerForm.phone} onChange={e=>setCustomerForm({...customerForm,phone:e.target.value})}/><label className="field-label" htmlFor="customer-address">{t.addressCol}</label><textarea id="customer-address" className="form-input" rows={2} maxLength={500} value={customerForm.address} onChange={e=>setCustomerForm({...customerForm,address:e.target.value})}/><label className="field-label" htmlFor="customer-gstin">{lang==="hi"?"GST नंबर (वैकल्पिक)":"GST NUMBER (OPTIONAL)"}</label><input id="customer-gstin" className="form-input" maxLength={15} autoCapitalize="characters" value={customerForm.gst_number} onChange={e=>setCustomerForm({...customerForm,gst_number:e.target.value})}/><button className="primary-btn full-btn" type="button" onClick={()=>void addCustomer()}>{modal==="customer-edit"?t.saveChanges:(lang==="hi"?"ग्राहक सेव करें":"Save customer")}</button></>}
      {(modal==="supplier"||modal==="supplier-edit")&&<><label className="field-label" htmlFor="supplier-name">{lang==="hi"?"सप्लायर का नाम":"SUPPLIER NAME"}</label><input id="supplier-name" className="form-input" required maxLength={120} value={supplierForm.name} onChange={e=>setSupplierForm({...supplierForm,name:e.target.value})}/><label className="field-label" htmlFor="supplier-phone">{t.phoneCol}</label><input id="supplier-phone" className="form-input" type="tel" maxLength={30} value={supplierForm.phone} onChange={e=>setSupplierForm({...supplierForm,phone:e.target.value})}/><label className="field-label" htmlFor="supplier-address">{t.addressCol}</label><textarea id="supplier-address" className="form-input" rows={2} maxLength={500} value={supplierForm.address} onChange={e=>setSupplierForm({...supplierForm,address:e.target.value})}/><label className="field-label" htmlFor="supplier-gstin">{lang==="hi"?"GST नंबर (वैकल्पिक)":"GST NUMBER (OPTIONAL)"}</label><input id="supplier-gstin" className="form-input" maxLength={15} autoCapitalize="characters" value={supplierForm.gst_number} onChange={e=>setSupplierForm({...supplierForm,gst_number:e.target.value})}/><button className="primary-btn full-btn" type="button" onClick={()=>void addSupplier()}>{modal==="supplier-edit"?t.saveChanges:(lang==="hi"?"सप्लायर सेव करें":"Save supplier")}</button></>}
      {modal==="purchase"&&<><label className="field-label">{t.supplierCol}</label><input className="form-input" list="supplier-list" value={purchaseForm.supplier_name} onChange={e=>setPurchaseForm({...purchaseForm,supplier_name:e.target.value})}/><datalist id="supplier-list">{suppliers.map(s=><option key={s.id} value={s.name}/>)}</datalist><label className="field-label">{lang==="hi"?"आइटम का नाम":"ITEM NAME"}</label><input className="form-input" value={purchaseForm.product_name} onChange={e=>setPurchaseForm({...purchaseForm,product_name:e.target.value})}/><div className="settings-two"><div><label className="field-label">{lang==="hi"?"प्रकार":"CATEGORY"}</label><select className="form-input" value={purchaseForm.category} onChange={e=>setPurchaseForm({...purchaseForm,category:e.target.value})}><option>Gold</option><option>Silver</option></select></div><div><label className="field-label">{lang==="hi"?"शुद्धता":"PURITY"}</label><input className="form-input" value={purchaseForm.purity} onChange={e=>setPurchaseForm({...purchaseForm,purity:e.target.value})}/></div></div><div className="settings-two"><div><label className="field-label">{lang==="hi"?"ग्रॉस वजन (g)":"GROSS WEIGHT"}</label><input className="form-input" type="number" value={purchaseForm.gross_weight} onChange={e=>setPurchaseForm({...purchaseForm,gross_weight:e.target.value})}/></div><div><label className="field-label">{lang==="hi"?"नेट वजन (g)":"NET WEIGHT"}</label><input className="form-input" type="number" value={purchaseForm.net_weight} onChange={e=>setPurchaseForm({...purchaseForm,net_weight:e.target.value})}/></div></div><label className="field-label">{lang==="hi"?"कुल खरीद राशि (₹)":"PURCHASE TOTAL (₹)"}</label><input className="form-input" type="number" value={purchaseForm.total} onChange={e=>setPurchaseForm({...purchaseForm,total:e.target.value})}/><button className="primary-btn full-btn" onClick={savePurchase}>{lang==="hi"?"खरीद सेव करें · स्टॉक बढ़ाएं":"Save purchase · update stock"}</button></>}
    </div></div>}
    <div className="print-document"><InvoicePrint sale={printableSale} settings={settings} cart={cart} customer={customer} customerAddress={printableCustomerAddress} customerPhone={printableCustomerPhone} customerGst={printableCustomerGst} total={total} subtotal={subtotal} tax={tax} taxRate={taxRateValue} discount={Number(discount)}/></div>
  </div>;
}

function NjdLogoIcon() {
  return (
    <svg
      className="njd-logo-icon"
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="njdGold" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#fff0a8" />
          <stop offset="50%" stopColor="#e8b84b" />
          <stop offset="100%" stopColor="#b87e1e" />
        </linearGradient>
      </defs>
      <polygon
        points="32,3 58,18 58,46 32,61 6,46 6,18"
        fill="#4d0d0d"
        stroke="url(#njdGold)"
        strokeWidth="3"
      />
      <polygon
        points="24,14 40,14 44,19 32,27 20,19"
        fill="url(#njdGold)"
      />
      <text
        x="32"
        y="46"
        textAnchor="middle"
        fill="url(#njdGold)"
        fontFamily="Georgia, serif"
        fontWeight="700"
        fontSize="17"
        letterSpacing="0.5"
      >
        NJD
      </text>
    </svg>
  );
}

function Metric({title,value,change,sub,tone,icon}:{title:string;value:string;change:string;sub:string;tone:string;icon:string}) { return <div className="metric-card"><div className="metric-top"><span>{title}</span><i>{icon}</i></div><div className="metric-value">{value}</div><div className="metric-foot"><span className={`metric-change ${tone}`}>{change}</span><span>{sub}</span></div><div className="metric-spark"><span/></div></div>; }
function ModuleHead({title,desc,action,onAction}:{title:string;desc:string;action?:string;onAction?:()=>void}) { return <div className="panel-head module-heading"><div><h2>{title}</h2><p>{desc}</p></div>{action&&<button className={action.startsWith("＋")?"primary-btn":"secondary-btn"} onClick={onAction}>{action}</button>}</div>; }
function EmptyModule({message,action,onAction}:{message:string;action?:string;onAction?:()=>void}) { return <div className="empty-block"><div>◇</div><p>{message}</p>{action&&onAction&&<button className="text-btn" onClick={onAction}>{action} →</button>}</div>; }
function ReportCard({icon,title,desc,action,onClick}:{icon:string;title:string;desc:string;action:string;onClick:()=>void}) { return <div className="report-card"><div className="report-icon">{icon}</div><b>{title}</b><p>{desc}</p><button className="text-btn" onClick={onClick}>{action} ↓</button></div>; }
function downloadCsv(name:string,headers:string[],rows:unknown[][]) { const csv=[headers,...rows].map(row=>row.map(x=>`"${String(x??"").replaceAll('"','""')}"`).join(",")).join("\n"); const a=document.createElement("a"); a.href=URL.createObjectURL(new Blob([csv],{type:"text/csv;charset=utf-8"}));a.download=name;a.click();URL.revokeObjectURL(a.href); }
function InvoicePrint({
  sale,
  settings,
  cart,
  customer,
  customerAddress,
  customerPhone,
  customerGst,
  total,
  subtotal,
  tax,
  taxRate,
  discount,
}: {
  sale: Sale | undefined;
  settings: { gst: string; phone: string };
  cart: Item[];
  customer: string;
  customerAddress: string;
  customerPhone: string;
  customerGst: string;
  total: number;
  subtotal: number;
  tax: number;
  taxRate: number;
  discount: number;
}) {
  const printed = sale;
  const rows = (printed?.items as Item[] | undefined) ?? cart;
  const itemSubtotal = rows.reduce((sum, item) => sum + item.rate * item.net_weight * item.qty, 0);
  const makingAmount = rows.reduce((sum, item) => sum + item.making * item.qty, 0);
  const wastageAmount = rows.reduce((sum, item) => sum + item.wastage * item.qty, 0);
  const totalGrossWt = rows.reduce((sum, item) => sum + Number(item.gross_weight || 0) * item.qty, 0);
  const totalNetWt = rows.reduce((sum, item) => sum + Number(item.net_weight || 0) * item.qty, 0);
  const grossItemAmount = itemSubtotal + makingAmount + wastageAmount;
  const savedSubtotal = Number(printed?.subtotal ?? subtotal);
  const savedDiscount = Number(printed?.discount ?? discount);
  const legacySubtotalIncludesCharges = Boolean(
    printed && Math.abs(savedSubtotal - (itemSubtotal + makingAmount + wastageAmount)) < 0.01,
  );
  const invoiceSubtotal = legacySubtotalIncludesCharges ? itemSubtotal : savedSubtotal;
  const taxableAmount = Math.max(
    0,
    savedSubtotal + (legacySubtotalIncludesCharges ? 0 : makingAmount + wastageAmount) - savedDiscount,
  );
  const invoiceTax = Number(printed?.tax ?? tax);
  const invoiceTaxRate = printed
    ? taxableAmount
      ? (invoiceTax * 100) / taxableAmount
      : 0
    : taxRate;
  const invoiceDate = printed?.created_at
    ? new Date(printed.created_at).toLocaleDateString("en-IN")
    : new Date().toLocaleDateString("en-IN");
  const exactTotal = taxableAmount + invoiceTax;
  const invoiceTotal = Number(printed?.total ?? total);
  const roundOff = Math.round((invoiceTotal - exactTotal) * 100) / 100;
  const receivedAmount = Math.min(
    Number(printed?.received_amount ?? (printed ? 0 : invoiceTotal)),
    invoiceTotal,
  );
  const balanceDue = Math.max(0, invoiceTotal - receivedAmount);
  const amountWords = numberToIndianWords(invoiceTotal);
  const fmtDec = (n: number, d = 2) =>
    (Number(n) || 0).toLocaleString("en-IN", {
      minimumFractionDigits: d,
      maximumFractionDigits: d,
    });

  return (
    <div className="invoice-paper">
      <Image
        src="/naveen-jewellers-invoice-template.jpg"
        alt=""
        aria-hidden="true"
        width={768}
        height={1092}
        unoptimized
        loading="eager"
        className="paper-template"
      />
      <div className="paper-gst">GST NO. {settings.gst}</div>
      {settings.phone.trim() && <div className="paper-contact">☎ {settings.phone}</div>}
      <div className="paper-date">दिनाँक : {invoiceDate}</div>
      <div className="paper-content">
        <div className="paper-meta-box">
          <div className="paper-meta-col">
            <div><span>Doc. No.</span><b>: {printed?.invoice_no || "DRAFT"}</b></div>
            <div><span>Name</span><b>: {printed?.customer_name || customer || "—"}</b></div>
            <div><span>Address</span><b>: {customerAddress || "—"}</b></div>
            <div><span>State &amp; Code</span><b>: 23 - MADHYA PRADESH</b></div>
            <div><span>Mob.</span><b>: {customerPhone || printed?.customer_phone || "—"}</b></div>
          </div>
          <div className="paper-meta-col">
            <div><span>Date</span><b>: {invoiceDate}</b></div>
            <div><span>Place Of Supply</span><b>: 23 - M.P.</b></div>
            <div><span>Party GSTIN No.</span><b>: {customerGst || "NA"}</b></div>
            <div><span>Payment Mode</span><b>: {printed?.payment_mode || "Cash"}</b></div>
          </div>
        </div>

        <div className="paper-table-box">
          <table className="paper-table">
            <thead>
              <tr>
                <th>HSN<br />Code</th>
                <th>Particulars<br /><span>Purity &nbsp; Pcs</span></th>
                <th>G. Wt.</th>
                <th>Net Wt.</th>
                <th>Dia/Stn<br />Wt</th>
                <th>Rate</th>
                <th>Making</th>
                <th>Oth</th>
                <th>Amount</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((item, index) => {
                const lineAmount = (item.rate * item.net_weight + item.making + item.wastage) * item.qty;
                return (
                  <tr key={index} className="paper-item-row">
                    <td>{item.hsn_code || "711319"}</td>
                    <td>
                      <b>{item.name}</b>
                      <small>{item.purity || "—"} &nbsp;&nbsp; {item.qty}</small>
                    </td>
                    <td className="num">{Number(item.gross_weight || 0).toFixed(3)}</td>
                    <td className="num">{Number(item.net_weight || 0).toFixed(3)}</td>
                    <td className="num">{item.stone_weight ? Number(item.stone_weight).toFixed(3) : ""}</td>
                    <td className="num">{Math.round(Number(item.rate || 0))}</td>
                    <td className="num">{item.making ? fmtDec(item.making, 0) : ""}</td>
                    <td className="num">{item.wastage ? fmtDec(item.wastage, 0) : ""}</td>
                    <td className="num">{fmtDec(lineAmount, 0)}</td>
                  </tr>
                );
              })}
              {!rows.length && (
                <tr className="paper-item-row">
                  <td colSpan={9} className="paper-empty-cell">कोई आइटम नहीं</td>
                </tr>
              )}
              <tr className="paper-filler-row" aria-hidden="true">
                <td /><td /><td /><td /><td /><td /><td /><td /><td />
              </tr>
              <tr className="paper-subtotal-row">
                <td />
                <td />
                <td className="num">=======<br /><b>{totalGrossWt.toFixed(3)}</b></td>
                <td className="num">=======<br /><b>{totalNetWt.toFixed(3)}</b></td>
                <td />
                <td />
                <td />
                <td />
                <td className="num">========<br /><b>{fmtDec(grossItemAmount, 0)}</b></td>
              </tr>
            </tbody>
          </table>
        </div>

        <div className="paper-footer">
          <div className="paper-words">
            <div><b>Rs.:</b> {amountWords}</div>
            <div className="paper-pay-lines">
              <span>By {printed?.payment_mode || "Cash"}: <b>{fmtDec(receivedAmount)}</b></span>
              {balanceDue > 0 && <span>Balance Due: <b>{fmtDec(balanceDue)}</b></span>}
            </div>
          </div>
          <div className="paper-totals">
            <span><i>Gross Amount</i><b>{fmtDec(invoiceSubtotal + makingAmount + wastageAmount)}</b></span>
            <span><i>Less Disc.</i><b>{fmtDec(savedDiscount)}</b></span>
            <span><i>SGST ({(invoiceTaxRate / 2).toFixed(2)}%)</i><b>{fmtDec(invoiceTax / 2)}</b></span>
            <span><i>CGST ({(invoiceTaxRate / 2).toFixed(2)}%)</i><b>{fmtDec(invoiceTax / 2)}</b></span>
            <span><i>IGST</i><b>0.00</b></span>
            <span className="paper-subtotal-line"><i>Subtotal</i><b>{fmtDec(taxableAmount + invoiceTax)}</b></span>
            <span><i>Received Amt</i><b>{fmtDec(receivedAmount)}</b></span>
            <span><i>Round Off</i><b>{fmtDec(roundOff)}</b></span>
            <strong><i>Net Payable</i><b>{fmtDec(invoiceTotal)}</b></strong>
          </div>
        </div>
      </div>
    </div>
  );
}
