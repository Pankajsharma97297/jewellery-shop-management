"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createBrowserClient } from "@supabase/ssr";
import type { SupabaseClient, User } from "@supabase/supabase-js";
import {
  clearOfflineActiveUserId,
  getOfflineActiveUserId,
  OFFLINE_ACCESS_MAX_AGE_MS,
  readOfflineAuthorization,
  saveOfflineAuthorization,
  setOfflineActiveUserId,
} from "./offline-store";

export const AVAILABLE_SHOP_PERMISSIONS = [
  "dashboard",
  "billing",
  "products",
  "customers",
  "suppliers",
  "purchases",
  "sales",
  "reports",
  "settings",
  "admin-management",
] as const;

export type ShopRole = "" | "owner" | "admin";
export type ShopAccessStatus = "checking" | "allowed" | "pending" | "inactive" | "error";

export type AuthActionResult = {
  ok: boolean;
  kind?: "error" | "success" | "info";
  message?: string;
};

type AuthContextValue = {
  db: SupabaseClient | null;
  credentialsConfigured: boolean;
  authUser: User | null;
  authLoading: boolean;
  shopAccess: ShopAccessStatus;
  shopAccessError: string;
  shopRole: ShopRole;
  shopMemberName: string;
  shopPermissions: string[];
  offlineAuthorization: boolean;
  signIn: (email: string, password: string) => Promise<AuthActionResult>;
  register: (email: string, password: string) => Promise<AuthActionResult>;
  signOut: () => Promise<void>;
  revalidateAccess: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_PUBLISHABLE_KEY = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
const HAS_CREDENTIALS = Boolean(SUPABASE_URL && SUPABASE_PUBLISHABLE_KEY);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [db, setDb] = useState<SupabaseClient | null>(null);
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(HAS_CREDENTIALS);
  const [shopAccess, setShopAccess] = useState<ShopAccessStatus>("checking");
  const [shopAccessError, setShopAccessError] = useState("");
  const [shopRole, setShopRole] = useState<ShopRole>("");
  const [shopMemberName, setShopMemberName] = useState("");
  const [shopPermissions, setShopPermissions] = useState<string[]>([]);
  const [offlineAuthorization, setOfflineAuthorization] = useState(false);
  const [offlineAuthorizationExpiresAt, setOfflineAuthorizationExpiresAt] =
    useState<number | null>(null);
  const offlineAuthorizationRef = useRef(false);

  // Tracks the user ID whose shop_members role & permissions were already verified
  // for this session so tab navigation, token refresh, or focus events do not re-check.
  const verifiedUserIdRef = useRef<string | null>(null);
  const inFlightVerifyRef = useRef<{ userId: string; promise: Promise<void> } | null>(null);
  const activeUserIdRef = useRef<string | null>(null);
  const explicitSignOutRef = useRef(false);

  const resetMembershipState = useCallback(() => {
    verifiedUserIdRef.current = null;
    inFlightVerifyRef.current = null;
    setShopRole("");
    setShopMemberName("");
    setShopPermissions([]);
    setShopAccess("checking");
    setShopAccessError("");
    offlineAuthorizationRef.current = false;
    setOfflineAuthorization(false);
    setOfflineAuthorizationExpiresAt(null);
  }, []);

  const applyOfflineAuthorization = useCallback(
    async (user: User, networkMessage: string) => {
      try {
        const workspace = await readOfflineAuthorization(user.id);
        if (activeUserIdRef.current !== user.id) return;
        if (!workspace) {
          verifiedUserIdRef.current = null;
          setShopRole("");
          setShopPermissions([]);
          setShopAccess("error");
          setShopAccessError(
            `${networkMessage} No unexpired authorization is saved for this account on this device.`,
          );
          offlineAuthorizationRef.current = false;
          setOfflineAuthorization(false);
          setOfflineAuthorizationExpiresAt(null);
          return;
        }
        verifiedUserIdRef.current = null;
        setShopRole(workspace.role);
        setShopMemberName(
          workspace.fullName?.trim() ||
            (typeof user.user_metadata?.full_name === "string" ? user.user_metadata.full_name.trim() : "") ||
            user.email?.split("@")[0] ||
            "",
        );
        setShopPermissions(workspace.permissions);
        setShopAccess("allowed");
        setShopAccessError("");
        offlineAuthorizationRef.current = true;
        setOfflineAuthorization(true);
        setOfflineAuthorizationExpiresAt(
          workspace.authorizationVerifiedAt + OFFLINE_ACCESS_MAX_AGE_MS,
        );
      } catch (error) {
        if (activeUserIdRef.current !== user.id) return;
        verifiedUserIdRef.current = null;
        setShopRole("");
        setShopPermissions([]);
        setShopAccess("error");
        setShopAccessError(
          `${networkMessage} Could not read this device's offline authorization: ${
            error instanceof Error ? error.message : "Unknown storage error"
          }`,
        );
        offlineAuthorizationRef.current = false;
        setOfflineAuthorization(false);
        setOfflineAuthorizationExpiresAt(null);
      }
    },
    [],
  );

  const verifyMembership = useCallback(
    async (client: SupabaseClient, user: User | null, force = false) => {
      if (!user) {
        activeUserIdRef.current = null;
        resetMembershipState();
        return;
      }

      activeUserIdRef.current = user.id;

      if (!force && verifiedUserIdRef.current === user.id) {
        return;
      }

      if (!force && inFlightVerifyRef.current?.userId === user.id) {
        await inFlightVerifyRef.current.promise;
        return;
      }

      if (verifiedUserIdRef.current !== user.id && !offlineAuthorizationRef.current) {
        setShopAccess("checking");
        setShopAccessError("");
      }

      const promise = (async () => {
        if (typeof navigator !== "undefined" && !navigator.onLine) {
          await applyOfflineAuthorization(user, "Offline mode.");
          return;
        }
        let membershipResult;
        try {
          membershipResult = await client
            .from("shop_members")
            .select("role,status,permissions,full_name")
            .eq("user_id", user.id)
            .maybeSingle();
        } catch (error) {
          const message = error instanceof Error ? error.message : "Network request failed.";
          if (!navigator.onLine || /network|fetch|timeout|load failed/i.test(message)) {
            await applyOfflineAuthorization(user, `Could not verify shop membership: ${message}`);
          } else {
            verifiedUserIdRef.current = null;
            setShopRole("");
            setShopPermissions([]);
            setShopAccess("error");
            setShopAccessError(message);
            offlineAuthorizationRef.current = false;
            setOfflineAuthorization(false);
            setOfflineAuthorizationExpiresAt(null);
          }
          return;
        }

        // Ignore stale verification results if the signed-in user changed mid-request.
        if (activeUserIdRef.current !== user.id) return;

        if (membershipResult.error) {
          const message = membershipResult.error.message;
          if (!navigator.onLine || /network|fetch|timeout|load failed/i.test(message)) {
            await applyOfflineAuthorization(user, `Could not verify shop membership: ${message}`);
            return;
          }
          verifiedUserIdRef.current = null;
          setShopRole("");
          setShopPermissions([]);
          setShopAccess("error");
          setShopAccessError(message);
          offlineAuthorizationRef.current = false;
          setOfflineAuthorization(false);
          setOfflineAuthorizationExpiresAt(null);
          return;
        }

        if (!membershipResult.data) {
          verifiedUserIdRef.current = null;
          setShopRole("");
          setShopPermissions([]);
          setShopAccess("pending");
          setShopAccessError("");
          offlineAuthorizationRef.current = false;
          setOfflineAuthorization(false);
          setOfflineAuthorizationExpiresAt(null);
          return;
        }

        if (membershipResult.data.status !== "active") {
          verifiedUserIdRef.current = null;
          setShopRole("");
          setShopPermissions([]);
          setShopAccess("inactive");
          setShopAccessError("");
          offlineAuthorizationRef.current = false;
          setOfflineAuthorization(false);
          setOfflineAuthorizationExpiresAt(null);
          return;
        }

        const role = membershipResult.data.role;
        if (role !== "owner" && role !== "admin") {
          verifiedUserIdRef.current = null;
          setShopRole("");
          setShopPermissions([]);
          setShopAccess("error");
          setShopAccessError("This membership has an unsupported role.");
          offlineAuthorizationRef.current = false;
          setOfflineAuthorization(false);
          setOfflineAuthorizationExpiresAt(null);
          return;
        }

        const savedPermissions = Array.isArray(membershipResult.data.permissions)
          ? membershipResult.data.permissions.filter(
              (permission): permission is string => typeof permission === "string"
            )
          : [];
        const resolvedPermissions =
          role === "owner" ? [...AVAILABLE_SHOP_PERMISSIONS] : savedPermissions;

        const memberFullName =
          (typeof membershipResult.data.full_name === "string" ? membershipResult.data.full_name.trim() : "") ||
          (typeof user.user_metadata?.full_name === "string" ? user.user_metadata.full_name.trim() : "") ||
          user.email?.split("@")[0] ||
          "";

        verifiedUserIdRef.current = user.id;
        setOfflineActiveUserId(user.id);
        setShopRole(role);
        setShopMemberName(memberFullName);
        setShopPermissions(resolvedPermissions);
        setShopAccess("allowed");
        setShopAccessError("");
        offlineAuthorizationRef.current = false;
        setOfflineAuthorization(false);
        setOfflineAuthorizationExpiresAt(null);
        try {
          await saveOfflineAuthorization({
            userId: user.id,
            role,
            email: user.email ?? undefined,
            fullName: memberFullName,
            permissions: resolvedPermissions,
          });
        } catch (error) {
          if (activeUserIdRef.current === user.id) {
            setShopAccessError(
              `Shop access is verified, but offline authorization could not be saved: ${
                error instanceof Error ? error.message : "Unknown storage error"
              }`,
            );
          }
        }
      })();

      inFlightVerifyRef.current = { userId: user.id, promise };
      try {
        await promise;
      } finally {
        if (inFlightVerifyRef.current?.promise === promise) {
          inFlightVerifyRef.current = null;
        }
      }
    },
    [applyOfflineAuthorization, resetMembershipState]
  );

  useEffect(() => {
    if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
      return;
    }

    let mounted = true;
    const client = createBrowserClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

    const tryRestoreOfflineUser = async (): Promise<User | null> => {
      if (explicitSignOutRef.current) return null;
      const savedUserId = getOfflineActiveUserId();
      if (!savedUserId) return null;
      try {
        const workspace = await readOfflineAuthorization(savedUserId);
        if (!workspace) return null;
        return {
          id: workspace.userId,
          email: workspace.email ?? "",
          app_metadata: {},
          user_metadata: { full_name: workspace.fullName ?? "" },
          aud: "authenticated",
          created_at: new Date(workspace.authorizationVerifiedAt).toISOString(),
        } as User;
      } catch {
        return null;
      }
    };

    const bootstrapSession = async () => {
      setDb(client);
      let initialUser: User | null = null;
      let sessionErrorMessage = "";
      try {
        const { data, error } = await client.auth.getSession();
        if (!mounted) return;
        if (error) sessionErrorMessage = error.message;
        else initialUser = data.session?.user ?? null;
      } catch (err) {
        if (!mounted) return;
        sessionErrorMessage = err instanceof Error ? err.message : "Network request failed";
      }

      if (!initialUser && (typeof navigator === "undefined" || !navigator.onLine || /fetch|network|timeout|connect|load failed|offline/i.test(sessionErrorMessage))) {
        initialUser = await tryRestoreOfflineUser();
        if (!mounted) return;
      }

      if (!initialUser) {
        setAuthUser(null);
        resetMembershipState();
        setAuthLoading(false);
        return;
      }

      setAuthUser(initialUser);
      setAuthLoading(false);
      await verifyMembership(client, initialUser, false);
    };

    void bootstrapSession();

    const {
      data: { subscription },
    } = client.auth.onAuthStateChange((event, session) => {
      if (!mounted) return;

      if (event === "TOKEN_REFRESHED") {
        // Keep current user, role, and mounted dashboard intact on token refresh.
        return;
      }

      const nextUser = session?.user ?? null;
      if ((event === "SIGNED_OUT" || !nextUser) && !explicitSignOutRef.current && typeof navigator !== "undefined" && !navigator.onLine) {
        void tryRestoreOfflineUser().then((offlineUser) => {
          if (!mounted || !offlineUser) return;
          setAuthUser(offlineUser);
          setAuthLoading(false);
          void applyOfflineAuthorization(offlineUser, "Offline mode.");
        });
        return;
      }

      if (nextUser) {
        explicitSignOutRef.current = false;
      }
      setAuthUser((current) =>
        current?.id === nextUser?.id && current?.email === nextUser?.email ? current : nextUser
      );
      setAuthLoading(false);

      if (event === "SIGNED_OUT" || !nextUser) {
        activeUserIdRef.current = null;
        resetMembershipState();
        return;
      }

      if (event === "INITIAL_SESSION" || event === "SIGNED_IN" || event === "USER_UPDATED") {
        void verifyMembership(client, nextUser, false);
      }
    });

    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  }, [applyOfflineAuthorization, resetMembershipState, verifyMembership]);

  useEffect(() => {
    if (!db || !authUser) return;
    const handleOnline = () => {
      verifiedUserIdRef.current = null;
      void (async () => {
        try {
          const { data } = await db.auth.getSession();
          const activeUser = data.session?.user ?? authUser;
          await verifyMembership(db, activeUser, true);
        } catch {
          await verifyMembership(db, authUser, true);
        }
      })();
    };
    window.addEventListener("online", handleOnline);
    return () => window.removeEventListener("online", handleOnline);
  }, [db, authUser, verifyMembership]);

  useEffect(() => {
    if (!offlineAuthorization || offlineAuthorizationExpiresAt === null) return;
    // Clamp timer chunks below Chromium/Node's 32-bit signed setTimeout limit (~24.8 days),
    // otherwise a 30-day delay overflows and fires immediately after 1ms.
    const MAX_TIMER_CHUNK_MS = 24 * 60 * 60 * 1000;
    let timer = 0;

    const scheduleExpiryCheck = () => {
      const remaining = offlineAuthorizationExpiresAt - Date.now();
      if (remaining <= 0) {
        verifiedUserIdRef.current = null;
        offlineAuthorizationRef.current = false;
        setOfflineAuthorization(false);
        setOfflineAuthorizationExpiresAt(null);
        setShopRole("");
        setShopPermissions([]);
        setShopAccess("error");
        setShopAccessError("Offline authorization expired. Reconnect and verify shop access to continue.");
        return;
      }
      timer = window.setTimeout(
        scheduleExpiryCheck,
        Math.min(remaining, MAX_TIMER_CHUNK_MS),
      );
    };

    scheduleExpiryCheck();
    return () => window.clearTimeout(timer);
  }, [offlineAuthorization, offlineAuthorizationExpiresAt]);

  const signIn = useCallback(
    async (email: string, password: string): Promise<AuthActionResult> => {
      if (!db) {
        return { ok: false, kind: "error", message: "Supabase is not configured." };
      }
      const { error } = await db.auth.signInWithPassword({
        email: email.trim(),
        password,
      });
      if (error) {
        const emailUnconfirmed = error.message.toLowerCase().includes("email not confirmed");
        return {
          ok: false,
          kind: "error",
          message: emailUnconfirmed
            ? "Supabase requires email confirmation for this account. Confirm it in Supabase Auth → Users, or disable email confirmation in Auth → Providers → Email for immediate sign-in."
            : `Sign in failed: ${error.message}`,
        };
      }
      return { ok: true };
    },
    [db]
  );

  const register = useCallback(
    async (email: string, password: string): Promise<AuthActionResult> => {
      if (!db) {
        return { ok: false, kind: "error", message: "Supabase is not configured." };
      }
      const { data, error } = await db.auth.signUp({
        email: email.trim(),
        password,
      });
      if (error) {
        return {
          ok: false,
          kind: "error",
          message: `Registration failed: ${error.message}`,
        };
      }
      if (data.session) {
        return {
          ok: true,
          kind: "success",
          message:
            "Registration complete; you are signed in. If no owner exists and migration 004 is applied, the earliest Auth account is the owner.",
        };
      }
      return {
        ok: true,
        kind: "info",
        message:
          "Supabase did not start a session. Email confirmation is likely enabled. Confirm this account in Supabase Auth → Users, or disable Auth → Providers → Email → Confirm email for instant registration and sign-in.",
      };
    },
    [db]
  );

  const signOut = useCallback(async () => {
    explicitSignOutRef.current = true;
    clearOfflineActiveUserId();
    if (!db) return;
    const { error } = await db.auth.signOut();
    if (error && navigator.onLine) {
      setShopAccessError(`Sign out failed: ${error.message}`);
    } else {
      setAuthUser(null);
      activeUserIdRef.current = null;
      resetMembershipState();
    }
  }, [db, resetMembershipState]);

  const revalidateAccess = useCallback(async () => {
    if (!db) return;
    const { data, error } = await db.auth.getUser();
    if (error || !data.user) {
      setAuthUser(null);
      activeUserIdRef.current = null;
      resetMembershipState();
      return;
    }
    setAuthUser(data.user);
    await verifyMembership(db, data.user, true);
  }, [db, resetMembershipState, verifyMembership]);

  const value = useMemo<AuthContextValue>(
    () => ({
      db,
      credentialsConfigured: HAS_CREDENTIALS,
      authUser,
      authLoading,
      shopAccess,
      shopAccessError,
      shopRole,
      shopMemberName,
      shopPermissions,
      offlineAuthorization,
      signIn,
      register,
      signOut,
      revalidateAccess,
    }),
    [
      db,
      authUser,
      authLoading,
      shopAccess,
      shopAccessError,
      shopRole,
      shopMemberName,
      shopPermissions,
      offlineAuthorization,
      signIn,
      register,
      signOut,
      revalidateAccess,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return ctx;
}
