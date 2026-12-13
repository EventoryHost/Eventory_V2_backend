# Admin and vendor route authentication

_Added 2026-12-05 (branch `feature/EVTY-item322`)._

Until now every `/api/admin/*` route and most vendor `/api/bookings/*` routes
accepted calls from anyone. Both now check who is calling. Each check is rolled
out behind a switch so no existing client breaks on deploy:

| env var | `report` (default) | `enforce` | `off` |
|---|---|---|---|
| `ADMIN_AUTH_MODE` | logs `[admin-auth:report]` for each call without a valid admin credential, lets it through | 401 | no check |
| `VENDOR_AUTH_MODE` (existing) | logs `[vendor-auth:report]`, lets it through | 401 / 403 | no check |
| `UPLOAD_AUTH_MODE` (frontend `/api/upload`) | logs non-image uploads without a token | without a token: images ≤ 10 MB only | — |

Switch a mode to `enforce` once its report log is quiet.

## Admin (`/api/admin/*`, middlewares/adminAuth.js)

Accepted credentials (either one):

- `Authorization: Bearer <token>`: the token the admin portal already gets at sign-in from the V1 backend (`emtoken` in its localStorage). Its role must be `rmadmin`, `sales_admin` or `business`, and it must carry the matching id.
  - It is verified with `ADMIN_JWT_SECRET`, or `JWT_SECRET` when that isn't set. **Set `ADMIN_JWT_SECRET` to the V1 backend's `JWT_SECRET` if the two differ.**
- `X-Admin-Key: <ADMIN_API_KEY>`: for scripts or a server-side proxy. The key must be at least 32 characters, or it is never accepted.

Vendor and customer tokens are never admin credentials.

**What the admin portal needs before `enforce`:** `src/services/v2api.ts` (`get`/`post`/`put`/`del`) must send `Authorization: Bearer ${localStorage.getItem("emtoken")}`.

Once it does, actions are recorded against the signed-in person (`req.admin`):
- an extra charge's audit trail;
- a payment settlement's `by`.

A self-declared `adminName` is used only when there's no token.

Known gaps:
- V1 admin tokens have no expiry. Adding one is a V1 change.
- The admin socket (`auth: { role: "em" }`) is not covered.

## Vendor bookings (`/api/bookings/*`)

Every route now runs `requireVendor`:
- `/:bookingId…` routes check that the booking belongs to the token's vendor (`ownerOfBooking`).
- `/vendor/:vendorId` routes check that the id (`VEN…` or `_id`) is the token's vendor.

The vendor app already sends `Authorization: Bearer <token>` on every call. The web vendor dashboard now sends `localStorage.vendor_token`.

The extra-charge routes keep `alwaysEnforce`.

## Payments needing settlement (`/api/admin/payments`)

- `GET /needs-settlement?status=open|settled|all` lists paid orders that could not be credited to an instalment:
  - `already_paid`: the customer paid twice and is owed `amount`;
  - `missing`: the booking or instalment no longer exists;
  - `error`.
  - `owed` sums the unsettled rows.
- `POST /:paymentId/settle` takes `{ milestoneId (Combined), bookingId?, action: refunded | credited_manually | no_action, reference?, note }` and records what was done. The refund itself is made in Cashfree. Each amount is recorded once; a second attempt returns `409 ALREADY_SETTLED`.
