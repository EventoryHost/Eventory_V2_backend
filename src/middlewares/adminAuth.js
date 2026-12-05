import crypto from "crypto";
import jwt from "jsonwebtoken";

/**
 * Authentication for every /api/admin/* route.
 *
 * Until now these routes had none: anyone who found the URL could read and
 * change bookings, payouts and vendors. The admin portal (Eventory-Business)
 * signs its people in against the V1 backend, which issues a JWT with
 * role "rmadmin" (Event Managers), "sales_admin" or "business", and keeps
 * it in localStorage as `emtoken` — but it doesn't send it to V2 yet.
 *
 * Accepted credentials (either):
 *   Authorization: Bearer <V1 admin token>  — verified with ADMIN_JWT_SECRET,
 *                                             or JWT_SECRET when that's unset
 *   X-Admin-Key: <ADMIN_API_KEY>            — for scripts / a server-side proxy
 *
 * Vendor tokens (no role) and customer tokens (role "customer") are never
 * admin credentials.
 *
 * Rolled out behind ADMIN_AUTH_MODE, like VENDOR_AUTH_MODE, so the portal
 * keeps working until it sends the token:
 *   report  (default) — never blocks; logs each call without a valid
 *                       credential, so the remaining callers can be found.
 *   enforce           — 401 without a valid credential.
 *   off               — no checks.
 *
 * Who acted: req.admin = { id, name, role } once authenticated. Handlers
 * prefer it over the self-declared `adminName` in the body.
 */

export const ADMIN_ROLES = ["rmadmin", "sales_admin", "business"];

const mode = () => {
  const m = String(process.env.ADMIN_AUTH_MODE || "report").toLowerCase();
  return m === "enforce" || m === "off" ? m : "report";
};

const sameSecret = (given, expected) => {
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/** The admin a request is authenticated as, or why it is not. */
export const authenticateAdmin = (req) => {
  const key = req.headers["x-admin-key"];
  if (key) {
    const expected = process.env.ADMIN_API_KEY;
    if (expected && expected.length >= 32 && sameSecret(key, expected)) {
      return { admin: { id: "api-key", name: null, role: "api-key" } };
    }
    return { error: "invalid admin key" };
  }

  const [scheme, token] = String(req.headers.authorization || "").split(" ");
  if (scheme !== "Bearer" || !token) return { error: "missing credential" };
  const secret = process.env.ADMIN_JWT_SECRET || process.env.JWT_SECRET;
  try {
    const decoded = jwt.verify(token, secret, { algorithms: ["HS256"] });
    if (!ADMIN_ROLES.includes(decoded.role)) return { error: decoded.role ? `a ${decoded.role} token` : "a vendor token" };
    const id = decoded.em_id || decoded.sales_ex_id || decoded.business_admin_id || null;
    if (!id) return { error: "admin token without an id" };
    return { admin: { id: String(id), name: decoded.contact_name || decoded.user_name || null, role: decoded.role } };
  } catch (err) {
    return { error: err.name === "TokenExpiredError" ? "expired token" : "invalid token" };
  }
};

export const requireAdmin = (req, res, next) => {
  const current = mode();
  if (current === "off") return next();
  // CORS preflight carries no credentials.
  if (req.method === "OPTIONS") return next();

  const auth = authenticateAdmin(req);
  if (auth.admin) {
    req.admin = auth.admin;
    return next();
  }
  // Never logs the credential itself.
  console.warn(`[admin-auth:${current}] 401 ${auth.error} — ${req.method} ${req.originalUrl} ip=${req.ip}`);
  if (current === "enforce") {
    return res.status(401).json({ success: false, status: "FAILED", message: "Admin authentication required" });
  }
  return next();
};

/** Who acted: the authenticated admin's name, else what the caller says. */
export const actingAdminName = (req, declared) => req.admin?.name || declared || null;

export default requireAdmin;
