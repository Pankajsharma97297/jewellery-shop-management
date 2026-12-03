export type OfflineRole = "owner" | "admin";
export type OfflineOperationStatus =
  | "pending"
  | "syncing"
  | "blocked"
  | "conflict"
  | "synced";

export type OfflineOperation = {
  id: string;
  userId: string;
  kind: string;
  payload: Record<string, unknown>;
  dependencies: string[];
  createdAt: number;
  updatedAt: number;
  attempts: number;
  status: OfflineOperationStatus;
  error?: string;
  result?: unknown;
};

export type OfflineWorkspace = {
  userId: string;
  role: OfflineRole;
  email?: string;
  fullName?: string;
  permissions: string[];
  authorizationVerifiedAt: number;
  dataCachedAt: number | null;
  appliedOperationIds: string[];
  sales: unknown[];
  products: unknown[];
  customers: unknown[];
  suppliers: unknown[];
  purchases: unknown[];
};

export type OfflineWorkspaceData = Pick<
  OfflineWorkspace,
  "sales" | "products" | "customers" | "suppliers" | "purchases"
>;

export const OFFLINE_ACCESS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const OFFLINE_QUEUE_CHANGE_EVENT = "naveen-offline-queue-change";
const OFFLINE_ACTIVE_USER_KEY = "naveen-offline-user-id";

export function setOfflineActiveUserId(userId: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(OFFLINE_ACTIVE_USER_KEY, userId);
  } catch {
    // Ignore storage quota errors.
  }
}

export function getOfflineActiveUserId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(OFFLINE_ACTIVE_USER_KEY);
  } catch {
    return null;
  }
}

export function clearOfflineActiveUserId(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(OFFLINE_ACTIVE_USER_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function createOfflineOperation(
  userId: string,
  kind: string,
  payload: Record<string, unknown>,
  dependencies: string[] = [],
): OfflineOperation {
  if (typeof crypto === "undefined" || typeof crypto.randomUUID !== "function") {
    throw new Error("Secure random IDs are required for offline operations.");
  }
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    userId,
    kind,
    payload,
    dependencies,
    createdAt: now,
    updatedAt: now,
    attempts: 0,
    status: "pending",
  };
}

export function pendingProductDependencies(
  operations: OfflineOperation[],
  productId: string,
): string[] {
  const touchesProduct = (operation: OfflineOperation): boolean => {
    const payload = operation.payload;
    if (
      (operation.kind === "product.create" || operation.kind === "product.update") &&
      payload.id === productId
    ) {
      return true;
    }
    if (operation.kind === "stock.adjust" && payload.product_id === productId) {
      return true;
    }
    if (!Array.isArray(payload.items)) return false;
    return payload.items.some((item) => {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
      const line = item as Record<string, unknown>;
      return line.product_id === productId || (line.new_product === true && line.id === productId);
    });
  };
  return operations
    .filter((operation) => operation.status !== "synced" && touchesProduct(operation))
    .map((operation) => operation.id);
}

const DATABASE_NAME = "naveen-jewellers-private-data";
const DATABASE_VERSION = 1;
const WORKSPACE_STORE = "workspaces";
const OPERATION_STORE = "operations";

let databasePromise: Promise<IDBDatabase> | null = null;
let broadcastChannel: BroadcastChannel | null = null;

function getBroadcastChannel(): BroadcastChannel | null {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") {
    return null;
  }
  broadcastChannel ??= new BroadcastChannel("naveen-jewellers-offline-queue");
  return broadcastChannel;
}

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("This browser does not support offline storage."));
  }
  if (databasePromise) return databasePromise;

  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(WORKSPACE_STORE)) {
        database.createObjectStore(WORKSPACE_STORE, { keyPath: "userId" });
      }
      if (!database.objectStoreNames.contains(OPERATION_STORE)) {
        const operations = database.createObjectStore(OPERATION_STORE, {
          keyPath: "id",
        });
        operations.createIndex("userId", "userId", { unique: false });
      }
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error("Could not open offline storage."));
    request.onblocked = () => reject(new Error("Offline storage upgrade is blocked by another tab."));
  }).catch((error: unknown) => {
    databasePromise = null;
    throw error;
  });
  databasePromise = opening;
  return opening;
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("Offline storage transaction failed."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("Offline storage transaction was aborted."));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("Offline storage request failed."));
  });
}

function notifyQueueChanged(userId: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(OFFLINE_QUEUE_CHANGE_EVENT, { detail: { userId } }),
    );
  }
  getBroadcastChannel()?.postMessage({ userId });
}

export async function saveOfflineAuthorization(input: {
  userId: string;
  role: OfflineRole;
  email?: string;
  fullName?: string;
  permissions: string[];
  verifiedAt?: number;
}): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(WORKSPACE_STORE, "readwrite");
  const completed = transactionComplete(transaction);
  const store = transaction.objectStore(WORKSPACE_STORE);
  const current = (await requestResult(
    store.get(input.userId),
  )) as OfflineWorkspace | undefined;

  store.put({
    userId: input.userId,
    role: input.role,
    email: input.email ?? current?.email,
    fullName: input.fullName ?? current?.fullName,
    permissions: input.permissions,
    authorizationVerifiedAt: input.verifiedAt ?? Date.now(),
    dataCachedAt: current?.dataCachedAt ?? null,
    appliedOperationIds: current?.appliedOperationIds ?? [],
    sales: current?.sales ?? [],
    products: current?.products ?? [],
    customers: current?.customers ?? [],
    suppliers: current?.suppliers ?? [],
    purchases: current?.purchases ?? [],
  } satisfies OfflineWorkspace);
  await completed;
}

export async function readOfflineAuthorization(
  userId: string,
  now = Date.now(),
): Promise<OfflineWorkspace | null> {
  const database = await openDatabase();
  const transaction = database.transaction(WORKSPACE_STORE, "readonly");
  const completed = transactionComplete(transaction);
  const workspace = (await requestResult(
    transaction.objectStore(WORKSPACE_STORE).get(userId),
  )) as OfflineWorkspace | undefined;
  await completed;
  const age = workspace ? now - workspace.authorizationVerifiedAt : null;
  if (
    !workspace ||
    workspace.userId !== userId ||
    (workspace.role !== "owner" && workspace.role !== "admin") ||
    !Array.isArray(workspace.permissions) ||
    age === null ||
    age < 0 ||
    age > OFFLINE_ACCESS_MAX_AGE_MS
  ) {
    return null;
  }
  return workspace;
}

export async function saveOfflineWorkspace(
  workspace: OfflineWorkspace,
): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(WORKSPACE_STORE, "readwrite");
  const completed = transactionComplete(transaction);
  transaction.objectStore(WORKSPACE_STORE).put(workspace);
  await completed;
}

export async function saveOfflineWorkspaceData(
  userId: string,
  data: OfflineWorkspaceData,
  appliedOperationIds?: string[],
): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(WORKSPACE_STORE, "readwrite");
  const completed = transactionComplete(transaction);
  const store = transaction.objectStore(WORKSPACE_STORE);
  const current = (await requestResult(
    store.get(userId),
  )) as OfflineWorkspace | undefined;
  if (!current) {
    await completed;
    throw new Error("Offline authorization is not saved for this account.");
  }
  store.put({
    ...current,
    ...data,
    appliedOperationIds: appliedOperationIds ?? current.appliedOperationIds ?? [],
    dataCachedAt: Date.now(),
  } satisfies OfflineWorkspace);
  await completed;
}

export async function readOfflineWorkspace(
  userId: string,
): Promise<OfflineWorkspace | null> {
  const database = await openDatabase();
  const transaction = database.transaction(WORKSPACE_STORE, "readonly");
  const completed = transactionComplete(transaction);
  const workspace = (await requestResult(
    transaction.objectStore(WORKSPACE_STORE).get(userId),
  )) as OfflineWorkspace | undefined;
  await completed;
  return workspace ?? null;
}

export async function enqueueOfflineOperations(
  operations: OfflineOperation[],
): Promise<void> {
  if (!operations.length) return;
  const database = await openDatabase();
  const transaction = database.transaction(OPERATION_STORE, "readwrite");
  const completed = transactionComplete(transaction);
  const store = transaction.objectStore(OPERATION_STORE);
  for (const operation of operations) {
    store.add(operation);
  }
  await completed;
  for (const userId of new Set(operations.map((operation) => operation.userId))) {
    notifyQueueChanged(userId);
  }
}

export async function listOfflineOperations(
  userId: string,
): Promise<OfflineOperation[]> {
  const database = await openDatabase();
  const transaction = database.transaction(OPERATION_STORE, "readonly");
  const completed = transactionComplete(transaction);
  const operations = (await requestResult(
    transaction.objectStore(OPERATION_STORE).index("userId").getAll(userId),
  )) as OfflineOperation[];
  await completed;
  return operations.sort((left, right) => left.createdAt - right.createdAt);
}

export async function updateOfflineOperation(
  operation: OfflineOperation,
): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(OPERATION_STORE, "readwrite");
  const completed = transactionComplete(transaction);
  transaction.objectStore(OPERATION_STORE).put(operation);
  await completed;
  notifyQueueChanged(operation.userId);
}

export async function countPendingOfflineOperations(
  userId: string,
): Promise<number> {
  const operations = await listOfflineOperations(userId);
  return operations.filter((operation) => operation.status !== "synced").length;
}

export async function retryOfflineOperation(operationId: string): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(OPERATION_STORE, "readwrite");
  const completed = transactionComplete(transaction);
  const store = transaction.objectStore(OPERATION_STORE);
  const operation = (await requestResult(
    store.get(operationId),
  )) as OfflineOperation | undefined;
  if (!operation || operation.status !== "conflict") {
    await completed;
    return;
  }
  store.put({
    ...operation,
    status: "pending",
    error: undefined,
    updatedAt: Date.now(),
  } satisfies OfflineOperation);
  await completed;
  notifyQueueChanged(operation.userId);
}

export async function discardConflictedOfflineOperation(
  operationId: string,
): Promise<boolean> {
  const database = await openDatabase();
  const transaction = database.transaction(OPERATION_STORE, "readwrite");
  const completed = transactionComplete(transaction);
  const store = transaction.objectStore(OPERATION_STORE);
  const operation = (await requestResult(
    store.get(operationId),
  )) as OfflineOperation | undefined;
  if (!operation || operation.status !== "conflict") {
    await completed;
    return false;
  }
  const operations = (await requestResult(
    store.index("userId").getAll(operation.userId),
  )) as OfflineOperation[];
  const hasUnresolvedDependents = operations.some(
    (candidate) =>
      candidate.status !== "synced" &&
      candidate.dependencies.includes(operationId),
  );
  if (hasUnresolvedDependents) {
    await completed;
    return false;
  }
  store.delete(operationId);
  await completed;
  notifyQueueChanged(operation.userId);
  return true;
}

export function subscribeToOfflineQueue(
  userId: string,
  callback: () => void,
): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onWindowChange = (event: Event) => {
    const detail = (event as CustomEvent<{ userId?: string }>).detail;
    if (detail?.userId === userId) callback();
  };
  const onBroadcastChange = (event: MessageEvent<{ userId?: string }>) => {
    if (event.data?.userId === userId) callback();
  };
  window.addEventListener(OFFLINE_QUEUE_CHANGE_EVENT, onWindowChange);
  const channel = getBroadcastChannel();
  channel?.addEventListener("message", onBroadcastChange);
  return () => {
    window.removeEventListener(OFFLINE_QUEUE_CHANGE_EVENT, onWindowChange);
    channel?.removeEventListener("message", onBroadcastChange);
  };
}
