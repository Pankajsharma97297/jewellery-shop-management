import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";

const availablePermissions = [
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

type Permission = (typeof availablePermissions)[number];
type Membership = {
  user_id: string;
  role: "owner" | "admin";
  status: "active" | "inactive";
  permissions: Permission[];
  email: string | null;
  full_name: string;
  mobile_number: string | null;
};
type AdminContext = {
  actorId: string;
  membership: Membership;
  service: SupabaseClient;
};

const jsonError = (message: string, status: number) =>
  NextResponse.json({ error: message }, { status });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePermissions(value: unknown): Permission[] | null {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !availablePermissions.includes(item as Permission))) {
    return null;
  }
  return [...new Set(value as Permission[])];
}

async function getOwnerContext(request: Request): Promise<
  { context: AdminContext; error?: never } | { context?: never; error: NextResponse }
> {
  const token = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return { error: jsonError("A signed-in session is required.", 401) };

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !publishableKey || !serviceRoleKey) {
    return { error: jsonError("Admin management is not configured. Set the server-only Supabase service role key.", 503) };
  }

  const verifier = createClient(url, publishableKey, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  });
  const { data: userData, error: authError } = await verifier.auth.getUser(token);
  if (authError || !userData.user) return { error: jsonError("The session is invalid or expired.", 401) };

  const service = createClient(url, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  });
  const { data: membership, error: membershipError } = await service
    .from("shop_members")
    .select("user_id,role,status,permissions,email,full_name,mobile_number")
    .eq("user_id", userData.user.id)
    .maybeSingle();

  if (membershipError) {
    return { error: jsonError(`Could not verify shop administrator access: ${membershipError.message}`, 503) };
  }
  if (!membership || membership.status !== "active") {
    return { error: jsonError("This account does not have active shop access.", 403) };
  }
  const member = membership as Membership;
  if (member.role !== "owner" && !member.permissions.includes("admin-management")) {
    return { error: jsonError("Administrator management permission is required.", 403) };
  }

  return { context: { actorId: userData.user.id, membership: member, service } };
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json();
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

type ValidatedProfile =
  | { fullName: string; email: string; mobile: string | null; permissions: Permission[] }
  | { error: string };

function validateProfile(body: Record<string, unknown>): ValidatedProfile {
  const fullName = typeof body.full_name === "string" ? body.full_name.trim() : "";
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const mobile = typeof body.mobile_number === "string" ? body.mobile_number.trim() : "";
  const permissions = parsePermissions(body.permissions);
  if (fullName.length < 2 || fullName.length > 120) return { error: "Enter a full name between 2 and 120 characters." };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return { error: "Enter a valid email address." };
  if (mobile.length > 30) return { error: "Mobile number must be 30 characters or fewer." };
  if (!permissions) return { error: "One or more selected permissions are invalid." };
  if (permissions.length === 0) return { error: "Select at least one section permission." };
  return { fullName, email, mobile: mobile || null, permissions };
}

export async function GET(request: Request) {
  const auth = await getOwnerContext(request);
  if (auth.error) return auth.error;

  const { data, error } = await auth.context.service
    .from("shop_members")
    .select("user_id,email,full_name,mobile_number,role,status,permissions,created_at")
    .order("created_at", { ascending: true });

  if (error) return jsonError(`Could not load administrator accounts: ${error.message}`, 502);
  return NextResponse.json({ members: data ?? [] });
}

export async function POST(request: Request) {
  const auth = await getOwnerContext(request);
  if (auth.error) return auth.error;
  const body = await readJson(request);
  if (!body) return jsonError("Request body must be valid JSON.", 400);
  const profile = validateProfile(body);
  if ("error" in profile) return jsonError(profile.error, 400);
  if (body.role !== "admin") return jsonError("New accounts can only be created with the Admin role.", 400);

  const password = typeof body.password === "string" ? body.password : "";
  const passwordConfirm = typeof body.password_confirm === "string" ? body.password_confirm : "";
  if (password.length < 8 || password.length > 72) return jsonError("Password must be between 8 and 72 characters.", 400);
  if (password !== passwordConfirm) return jsonError("Password and confirmation do not match.", 400);

  const { data: createdAuth, error: createError } = await auth.context.service.auth.admin.createUser({
    email: profile.email,
    password,
    email_confirm: true,
    user_metadata: { full_name: profile.fullName, phone: profile.mobile },
  });
  if (createError) return jsonError(`Could not create Supabase Auth user: ${createError.message}`, 400);
  if (!createdAuth.user) return jsonError("Supabase Auth returned no created user.", 502);

  const { data: member, error: insertError } = await auth.context.service
    .from("shop_members")
    .insert({
      user_id: createdAuth.user.id,
      email: createdAuth.user.email,
      full_name: profile.fullName,
      mobile_number: profile.mobile,
      role: "admin",
      status: "active",
      permissions: profile.permissions,
    })
    .select("user_id,email,full_name,mobile_number,role,status,permissions,created_at")
    .single();

  if (insertError || !member) {
    const { error: cleanupError } = await auth.context.service.auth.admin.deleteUser(createdAuth.user.id);
    if (cleanupError) {
      console.error("Could not roll back an Auth account after membership creation failed.", cleanupError);
      return jsonError("The Auth user was created but membership setup and automatic cleanup failed. Contact the system owner before retrying.", 500);
    }
    return jsonError(`Admin profile was not saved; the new Auth user was removed. ${insertError?.message ?? "Supabase returned no profile."}`, 502);
  }

  return NextResponse.json({ member }, { status: 201 });
}

export async function PATCH(request: Request) {
  const auth = await getOwnerContext(request);
  if (auth.error) return auth.error;
  const body = await readJson(request);
  if (!body) return jsonError("Request body must be valid JSON.", 400);

  const userId = typeof body.user_id === "string" ? body.user_id : "";
  if (!userId) return jsonError("Admin user ID is required.", 400);
  const profile = validateProfile(body);
  if ("error" in profile) return jsonError(profile.error, 400);
  if (body.role !== undefined && body.role !== "admin") return jsonError("The primary Owner role cannot be assigned or changed here.", 400);
  if (body.status !== "active" && body.status !== "inactive") return jsonError("Account status must be active or inactive.", 400);

  const { data: existing, error: loadError } = await auth.context.service
    .from("shop_members")
    .select("user_id,role,status,permissions,email,full_name,mobile_number")
    .eq("user_id", userId)
    .maybeSingle();
  if (loadError) return jsonError(`Could not load the selected account: ${loadError.message}`, 502);
  if (!existing) return jsonError("The selected shop account no longer exists.", 404);
  if (existing.role === "owner") return jsonError("The primary Owner account cannot be edited or deactivated.", 403);
  if (userId === auth.context.actorId && body.status === "inactive") return jsonError("You cannot deactivate your own account.", 403);

  const password = typeof body.password === "string" ? body.password : "";
  const passwordConfirm = typeof body.password_confirm === "string" ? body.password_confirm : "";
  if (password && (password.length < 8 || password.length > 72)) return jsonError("Password must be between 8 and 72 characters.", 400);
  if (password && password !== passwordConfirm) return jsonError("Password and confirmation do not match.", 400);

  const authUpdate: { email?: string; password?: string; user_metadata: Record<string, string | null> } = {
    user_metadata: { full_name: profile.fullName, phone: profile.mobile },
  };
  if (profile.email !== (existing.email ?? "").toLowerCase()) authUpdate.email = profile.email;
  if (password) authUpdate.password = password;

  const { data: authUpdated, error: authUpdateError } = await auth.context.service.auth.admin.updateUserById(userId, authUpdate);
  if (authUpdateError) return jsonError(`Supabase Auth was not updated: ${authUpdateError.message}`, 400);

  const emailChangePending = (authUpdated.user.email ?? "").toLowerCase() !== profile.email;
  const profileUpdate = {
    email: authUpdated.user.email,
    full_name: profile.fullName,
    mobile_number: profile.mobile,
    permissions: profile.permissions,
    status: body.status,
    updated_at: new Date().toISOString(),
  };
  const { data: updatedMember, error: profileError } = await auth.context.service
    .from("shop_members")
    .update(profileUpdate)
    .eq("user_id", userId)
    .select("user_id,email,full_name,mobile_number,role,status,permissions,created_at")
    .single();

  if (profileError || !updatedMember) {
    console.error("Supabase Auth was updated but the corresponding shop profile update failed.", profileError);
    return jsonError("Supabase Auth was updated, but the admin profile was not. Reload and verify this account before continuing.", 502);
  }

  return NextResponse.json({
    member: updatedMember,
    emailChangePending,
    passwordChanged: Boolean(password),
  });
}

export async function DELETE(request: Request) {
  const auth = await getOwnerContext(request);
  if (auth.error) return auth.error;
  const body = await readJson(request);
  if (!body) return jsonError("Request body must be valid JSON.", 400);
  const userId = typeof body.user_id === "string" ? body.user_id : "";
  if (!userId) return jsonError("Admin user ID is required.", 400);
  if (userId === auth.context.actorId) return jsonError("You cannot delete your own account.", 403);

  const { data: member, error: memberError } = await auth.context.service
    .from("shop_members")
    .select("user_id,role")
    .eq("user_id", userId)
    .maybeSingle();
  if (memberError) return jsonError(`Could not verify the selected account: ${memberError.message}`, 502);
  if (!member) return jsonError("The selected shop account no longer exists.", 404);
  if (member.role === "owner") return jsonError("The primary Owner account cannot be deleted.", 403);

  const { error: deleteError } = await auth.context.service.auth.admin.deleteUser(userId);
  if (deleteError) return jsonError(`Could not delete the Supabase Auth user: ${deleteError.message}`, 502);
  return NextResponse.json({ deleted_user_id: userId });
}
