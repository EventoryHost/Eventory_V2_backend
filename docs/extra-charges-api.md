# Event-day extra charges — API for the vendor app

_Added 2026-12-04 (branch `feature/booking-details-event-day`). Swagger has the same routes under **Bookings** / **Customer Bookings** / **Admin Bookings**._

## What it is

On the event day the customer sometimes asks the vendor for something the package doesn't cover ("a second flower arch"). The vendor raises an **extra charge** for it, with a reason and a proof photo. The customer approves it on their booking page, or asks Eventory about it. **Nothing is payable until it is approved.**

```
            raise (vendor / Eventory)
                    │
                 Pending ──── customer: "This looks right" ───► Approved ──► paid with the next payment
                    │                                              ▲
                    │ customer: "Something's not right"            │ Eventory approves (note required)
                    ▼                                              │
                  OnHold ──────────────────────────────────────────┘
                    │
   Eventory removes │  (also Approved-but-unpaid)        vendor withdraws (Pending / OnHold only)
                    ▼                                                  ▼
                 Removed                                           Withdrawn
```

## Money rules

- The vendor enters the price **before GST**. The server adds GST at the booking's rate (`pricing.taxRatePct`), calculated exactly as the booking's own pricing breakdown does. When the package's GST is inclusive, nothing is added (`taxIncluded: true`).
- **No Eventory service fee** is added to extra charges. The vendor's usual commission on payout still applies.
- **Pending / OnHold / Removed / Withdrawn charges change nothing.** The booking total, pricing and payment plan stay as they are.
- **Approving a charge**:
  - adds `amount` to `pricing.additionalCharges`, so the vendor app's existing "Additional Charges" breakdown row includes it;
  - adds `total` to `totalAmount`;
  - adds one payment milestone of exactly `total`. That milestone has `extraChargeId` set to the charge's `_id` and the title `"Extra: <title>"`. It is due on the event day, or "now" if the charge is approved later, and it is `PaymentDue` immediately if the vendor already tapped "Request payment".
- **Removing an approved, unpaid charge** reverses all three exactly. A paid charge cannot be removed; that needs a refund.
- While **any charge on the event is Pending**, the customer can't make the payment that settles a package (the final payment). They must approve or ask about every charge first. Earlier instalments and approved charges can still be paid.

## Endpoints the vendor app calls

Both routes **always require the vendor's token** (`Authorization: Bearer <token from OTP login>`), whatever `VENDOR_AUTH_MODE` is set to. The booking must belong to that vendor (401 without a valid token, 403 for another vendor's booking).

### Raise — `POST /api/bookings/:bookingId/extra-charges`

```json
{
  "title": "Extra balloon photo wall",
  "reason": "You asked for a balloon wall near the stage for photos.",
  "amount": 2400,
  "proofPhotos": ["https://<bucket>/.../wall.jpg"]
}
```

| field | rules |
|---|---|
| `title` | required, 2–80 chars; the customer reads it as-is |
| `reason` | optional, ≤ 500 chars |
| `amount` | required, rupees **before GST**, > 0, ≤ 5,00,000, at most 2 decimals |
| `proofPhotos` | optional, ≤ 5 `https` URLs (upload first, same as setup photos) |

Accepted only on a **Confirmed** booking, from the start of the event's IST day until **48 hours after the event ends**. At most 20 charges per booking.

`201` → `{ status: "SUCCESS", charge, booking }`. With 18% GST, `charge` has `amount 2400, tax 432, total 2832, status "Pending"`.

Errors:
- `400`: validation failed, or the booking isn't Confirmed.
- `409 CHARGE_WINDOW`: outside the window.
- `409`: the 20-charge limit is reached.

### Withdraw — `DELETE /api/bookings/:bookingId/extra-charges/:chargeId`

Body (optional): `{ "note": "Added by mistake" }`. Works on **Pending or OnHold** charges only.

`200` → `{ status: "SUCCESS", charge, booking }`.

Errors:
- `409 CHARGE_NOT_OPEN`: the charge is already approved, removed or withdrawn.
- `409 CHARGE_CHANGED`: the charge changed at the same moment; refresh and retry.

## What the vendor app reads

`GET /api/bookings/:bookingId` (and every booking response) now includes `extraCharges[]`:

| field | meaning |
|---|---|
| `_id`, `title`, `reason`, `proofPhotos` | as raised |
| `amount`, `taxRatePct`, `taxIncluded`, `tax`, `total` | `total` is what the customer approves and pays |
| `status` | `Pending` · `Approved` · `OnHold` · `Removed` · `Withdrawn` |
| `raisedBy` / `decidedBy` | `{ kind: "Vendor" \| "Customer" \| "Admin", id, name }` |
| `raisedAt`, `decidedAt`, `decisionNote` | `decisionNote` is set when Eventory approves or removes (always has a note) |
| `holdTicket`, `heldAt` | the customer's help ticket while OnHold |
| `milestoneId` | the payment milestone collecting it, once Approved |
| `history[]` | audit trail: `raised`, `approved`, `held`, `removed`, `withdrawn`, `paid`, `repriced` |

A charge is **paid** when its milestone (`paymentMilestones[]` entry with that `_id`) has `status: "Received"`.

Suggested vendor-app copy for the statuses:
- Pending: "Waiting for customer"
- OnHold: "Customer asked about it · Eventory is checking"
- Approved: "Approved · collected with the next payment"
- Approved and paid: "Paid"
- Removed: "Removed by Eventory"
- Withdrawn: "Withdrawn"

## Changes to existing vendor routes

| route | change |
|---|---|
| `PUT /api/bookings/:bookingId` | `pricing.additionalCharges` can no longer be **changed** (400). Sending the current value back is fine. The app never sent it anyway. |
| `PUT /api/bookings/:bookingId` with `paymentMilestones` | An approved charge's unpaid milestone is **kept exactly as it is**. A copy the app sends back, matched by id or by title, is ignored. The plan the app sends must cover the rest of the total. |
| `PUT /api/bookings/:bookingId` with `pricing` only | A repricing moves the final instalment as before, but never a charge's milestone. |
| `PUT /api/bookings/:bookingId/payment-milestones` | The percentage re-split leaves charge milestones out. Their amounts are excluded from the outstanding balance that gets split. |
| `PUT /api/bookings/:bookingId/complete` | `409 CHARGES_OPEN` while any charge is Pending or OnHold. |

## Vendor inbox notifications (new types)

| type | when | push |
|---|---|---|
| `payments.extraChargeApproved` | the customer (or Eventory, "in person") approved it | yes |
| `payments.extraChargeOnHold` | the customer asked about it, so it's on hold | yes |
| `payments.extraChargeRemoved` | Eventory removed it (body includes the note) | no |

All three target `{ kind: "booking", id: bookingId }`.

## Customer and Eventory routes (for reference)

- `POST /api/customer/bookings/:bookingId/extra-charges/:chargeId/approve` `{ expectedTotal }`: the customer approves. Returns `409 AMOUNT_CHANGED` if the total moved.
- `POST /api/customer/chat/booking-help` with `report.extraChargeId` (and `report.packageRef`): "Ask about this charge". This creates a GRV ticket and puts the charge **OnHold**.
- `GET /api/admin/bookings/extra-charges[?status=]`: the queue of Pending and OnHold charges.
- `POST /api/admin/bookings/:bookingId/extra-charges`: Eventory raises a charge for the vendor. No time window applies.
- `POST /api/admin/bookings/:bookingId/extra-charges/:chargeId/approve` `{ note, adminName? }`: from Pending or OnHold.
- `POST /api/admin/bookings/:bookingId/extra-charges/:chargeId/remove` `{ note, adminName? }`: Pending, OnHold, or Approved-unpaid.

The `/api/admin/*` routes now check an admin credential (see `admin-and-vendor-auth.md`; report mode until the admin portal sends its token). With a token, the acting admin is taken from it; without one, `adminName` is whatever the caller sends.
