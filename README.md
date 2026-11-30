# Naveen Jewellers Shop Management

Next.js app for authenticated shop management and jewellery billing. Online writes use Supabase transactions; supported offline writes are stored in a per-user IndexedDB queue and validated again by Supabase when synchronized.

## Supabase setup

Before applying migrations to an existing project, link the Supabase CLI to the intended project and inspect its history:

```bash
supabase migration list --linked
supabase db push --dry-run
```

Compare the remote migration history with the timestamped files in `supabase/migrations/`. If versions are missing, divergent, or otherwise unreconciled, stop and resolve the history before pushing. Do not use `db reset` or force migration repair as a shortcut. After confirming the dry-run includes only intended pending migrations, apply them with:

```bash
supabase db push
```

For a new project, apply every migration in timestamp order: `202611270001_initial_schema.sql`, `202611270002_atomic_billing.sql`, `202611270003_shop_admin_roles.sql`, `202611270004_first_user_owner_bootstrap.sql`, `202611270005_admin_user_management.sql`, `20261127121456_shop_member_status.sql`, `20261127130000_products_gst_and_batch.sql`, `20261127153000_product_inventory_management.sql`, `20261127161500_products_diamond_type.sql`, `20261127170000_offline_operation_sync.sql`, `20261127174800_edit_sales_archive_products.sql`, `20261127183000_repair_offline_operation_receipts.sql`, and `20261127190000_customer_supplier_management.sql`. The inventory migration adds Gold/Silver product type, free-form category, low-stock thresholds, atomic stock adjustments, movement history, the secure product batch RPC, and the product-images Storage bucket/policies. The Diamond migration adds Diamond product type. The offline sync migration adds an authenticated, idempotent operation endpoint and a private receipt table. The invoice editing migration adds the default-active `is_active` flag, a history-preserving product archive/restore operation, and an atomic invoice update that reconciles stock, customer balances, invoice lines, and the recorded payment. The receipt repair migration safely adds the missing payload column to existing receipt tables and preserves retries for older receipts. The customer/supplier migration adds supplier GST and permission-checked profile updates and deletes that protect invoice and purchase history. Archived products remain in the database and can be restored. The migrations preserve the weight and non-negative price constraints. If migrations are pending on an existing project, follow the linked CLI dry-run and never rerun migrations already recorded remotely.

Migration 004 promotes the earliest existing Supabase Auth account to owner, or makes the first account registered after migration the owner if there are no Auth accounts. Create the first account in **Authentication → Users**, or use **Register** if email signups are enabled. There is no default email or password.

Configure `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` in the local/server environment. For Admin Management, also set `SUPABASE_SERVICE_ROLE_KEY` as a server-only environment variable in the deployment and local server configuration. Never use a `NEXT_PUBLIC_` prefix for this key, and never send it to the browser. Restart/redeploy after setting environment variables. Admins only see assigned sections; inactive membership is rejected by the app and RLS policies.

Sign in with the owner account and open **Admin Management**. The owner can create actual Supabase Auth users with a password, assign section permissions, edit profiles, change a password, deactivate/reactivate, or delete an admin account. Accounts created by the owner are email-confirmed for immediate sign-in; share the initial password securely. Email changes remain pending until Supabase confirms the new address. The Owner account cannot be edited or deleted. An admin must be explicitly granted **Manage other admins** to use those management actions.

Hosted Supabase projects require email confirmation by default. To allow immediate signup/sign-in for a controlled test, disable **Authentication → Providers → Email → Confirm email**. This changes future signups; confirm an already-created unconfirmed account under **Authentication → Users** (or use its confirmation email). For a public production app, keep confirmation enabled and configure email delivery.

The SQL migrations are downloadable from **Settings → Data & sync**. Products are created with zero starting stock; use the Stock adjustment action to record received inventory and set each product's low-stock threshold. Billing deducts quantity atomically from stock, and a database trigger records quantity and net-weight changes for the Stock Movement History. Product image files are stored in the `product-images` bucket with a 5 MB limit and product-permission upload policies.

### Offline use

1. Apply `20261127170000_offline_operation_sync.sql`, `20261127174800_edit_sales_archive_products.sql`, and `20261127183000_repair_offline_operation_receipts.sql` in timestamp order after the other migrations. Existing deployments must first follow the linked migration-history dry-run instructions above.
2. Sign in while online and let the app load the data this account is permitted to access. Offline access is only available to that same signed-in account on that browser/device, using an authorization lease that expires after 24 hours.
3. If connectivity is lost, the app shell and static assets are served by the PWA service worker. Authorized shop data and pending operations are stored in IndexedDB partitioned by Supabase user ID; customer, billing, and inventory records are never stored in the public service-worker cache. Only HTTPS public images from the `product-images` bucket are cached separately. The image cache refreshes from the network, expires after 30 days, and keeps at most 300 entries; signed URLs, authenticated image requests, and API responses are excluded. Open Billing while online once after installing/updating the app so its product images can load and be cached. The browser's local profile is not encrypted, so use device-level account security.
4. Offline billing, customer creation, product creation/editing, stock adjustments, and purchase entry are queued locally. Product image uploads, supplier creation, and stock movement history require internet. Queue entries remain visible after failures; conflicts require retry after correction or explicit discard.
5. When the browser reconnects, it revalidates shop membership and syncs operations in dependency order. The server checks current permissions and stock in the same transaction as each operation. Each operation UUID is recorded with its payload/result so a retry after a lost response does not create a duplicate invoice, customer, purchase, or stock adjustment. A conflict is retained for review rather than silently discarded.

`record_sale` creates the invoice, invoice lines, payment entry, customer balance update, and stock deductions in one database transaction; any failure rolls the operation back. The offline RPC wraps those existing guarded writes and stores the idempotency receipt in the same database transaction. Admin Management APIs authenticate the signed-in Supabase user and check active admin-management permission on the server before using the server-only service role key.

## Run locally

```bash
npm install
npm run dev
```

Run `npm run build` to validate the production build.
