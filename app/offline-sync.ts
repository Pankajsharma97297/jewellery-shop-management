import type { SupabaseClient } from "@supabase/supabase-js";
import {
  listOfflineOperations,
  updateOfflineOperation,
  type OfflineOperation,
} from "./offline-store";

type SyncResult = {
  attempted: number;
  synced: number;
  conflicts: number;
  pending: number;
};

type SyncError = {
  code?: string;
  message?: string;
  details?: string | null;
  hint?: string | null;
};

const activeSyncs = new Map<string, Promise<SyncResult>>();

function isNetworkFailure(error: SyncError): boolean {
  const message = (error.message ?? "").toLowerCase();
  return (
    (typeof navigator !== "undefined" && !navigator.onLine) ||
    error.code === "FETCH_ERROR" ||
    message.includes("failed to fetch") ||
    message.includes("networkerror") ||
    message.includes("network request failed") ||
    message.includes("load failed") ||
    message.includes("timeout")
  );
}

function formatSyncError(error: SyncError): string {
  const message = error.message?.trim() || "Supabase rejected the operation.";
  const diagnostics = [
    error.code && `Code: ${error.code}`,
    error.details && `Details: ${error.details.trim()}`,
    error.hint && `Hint: ${error.hint.trim()}`,
  ].filter(Boolean);
  return [message, ...diagnostics].join(" · ").slice(0, 1200);
}

async function runSync(
  db: SupabaseClient,
  userId: string,
): Promise<SyncResult> {
  if (typeof navigator === "undefined" || !navigator.onLine) {
    return { attempted: 0, synced: 0, conflicts: 0, pending: 0 };
  }
  const operations = await listOfflineOperations(userId);
  const operationById = new Map(operations.map((operation) => [operation.id, operation]));
  let attempted = 0;
  let synced = 0;
  let conflicts = 0;

  for (const original of operations) {
    if (!navigator.onLine) break;
    if (original.status === "synced" || original.status === "conflict") continue;

    const operation: OfflineOperation =
      original.status === "syncing"
        ? { ...original, status: "pending" }
        : original;
    const unresolvedDependencies = operation.dependencies
      .map((dependencyId) => operationById.get(dependencyId))
      .filter((dependency) => dependency?.status !== "synced");
    if (unresolvedDependencies.length) {
      if (operation.status !== "blocked") {
        await updateOfflineOperation({
          ...operation,
          status: "blocked",
          error: "Waiting for a prerequisite operation to sync.",
          updatedAt: Date.now(),
        });
      }
      continue;
    }

    const syncingOperation = {
      ...operation,
      status: "syncing" as const,
      attempts: operation.attempts + 1,
      updatedAt: Date.now(),
      error: undefined,
    };
    await updateOfflineOperation(syncingOperation);
    attempted += 1;

    let data: unknown;
    let error: SyncError | null = null;
    try {
      const response = await db.rpc("apply_offline_operation", {
        p_operation_id: operation.id,
        p_kind: operation.kind,
        p_payload: operation.payload,
      });
      data = response.data;
      error = response.error;
    } catch (requestError) {
      error = {
        message:
          requestError instanceof Error
            ? requestError.message
            : "Network request failed.",
      };
    }

    if (error) {
      const networkFailure = isNetworkFailure(error);
      const failedOperation: OfflineOperation = {
        ...syncingOperation,
        status: networkFailure ? "pending" : "conflict",
        error: formatSyncError(error),
        updatedAt: Date.now(),
      };
      await updateOfflineOperation(failedOperation);
      if (!networkFailure) conflicts += 1;
      if (networkFailure) break;
      continue;
    }

    const syncedOperation: OfflineOperation = {
      ...syncingOperation,
      status: "synced",
      result: data,
      updatedAt: Date.now(),
    };
    await updateOfflineOperation(syncedOperation);
    operationById.set(operation.id, syncedOperation);
    synced += 1;
  }

  const finalOperations = await listOfflineOperations(userId);
  return {
    attempted,
    synced,
    conflicts,
    pending: finalOperations.filter((operation) => operation.status !== "synced")
      .length,
  };
}

export function syncPendingOfflineOperations(
  db: SupabaseClient,
  userId: string,
): Promise<SyncResult> {
  const existingSync = activeSyncs.get(userId);
  if (existingSync) return existingSync;

  const sync = runSync(db, userId).finally(() => {
    activeSyncs.delete(userId);
  });
  activeSyncs.set(userId, sync);
  return sync;
}
