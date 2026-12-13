# Final bill, auto-complete and the final invoice

Product decisions of 2026-12-05. The code lives in `src/utils/finalBill.js`
(rules), `src/services/customerWhatsAppScheduler.js` (WhatsApp),
`src/services/notificationScheduler.js` (vendor reminders, auto-complete) and
`src/services/invoiceService.js` (final invoice). The customer booking page
applies the same rules (frontend `utils/eventDay.ts`: `finalBillOpensAt`,
`paymentPlan`).

## What the final bill is

All of the following, across every booking of the event (one event group),
collected as **one payment**:

- every unpaid instalment due **on or after the event's first IST day**;
- every approved event-day **extra charge** (milestones with `extraChargeId`).

Instalments due before the event day keep their own dates and reminders.

## When it opens

| Situation | Bill opens at |
|---|---|
| Every vendor has finished day-of steps: `setupCompletedAt` or `teardownCompletedAt` set, or the booking is `Completed` | the event's end (the latest booking end, overnight events included) |
| Otherwise | event end **+ 2 hours** (`BILL_FALLBACK_MS`), whatever the vendors tapped |

A teardown on the next day doesn't hold the bill up. Before the bill opens,
the customer isn't asked to pay it ("Opens when your event ends at …" /
"Opens once every vendor has finished, by … at the latest") and nobody calls
it overdue.

**Vendor app note:** a vendor's **Request payment** no longer opens the
event-day bill early. It still works for instalments due before the event
day.

## Reminders

**Customer WhatsApp:**

- The per-booking `paymentReminder` / `paymentOverdue` no longer fire for
  final-bill instalments.
- Instead, one message per **event**:
  - `whatsappFinalBill`: once the bill opens. It reuses the approved
    `paymentReminder` template with milestone "Final bill", the summed amount
    and all booking refs. Dedupe key: `finalBill:<eventKey>`. It's skipped if
    it would only go out 3+ days after the chase date.
  - `whatsappFinalBillOverdue`: `paymentOverdue` with dedupe key
    `finalBillOverdue:<eventKey>`. It goes out from the later of the IST day
    after the event and bill-open + 12 h, for up to 3 days.
- `<eventKey>` is `g:<eventGroupId>`, or `d:<customer>:<type>:<day>` for
  bookings without a group.

**Vendor overdue reminders:** a final-bill instalment counts as overdue only
from the IST day after the event. Before this change, an approved extra charge
(due "now") was flagged overdue during the event itself.

## Auto-complete

The `autoCompleteBookings` job runs in the notification scheduler (every
5 minutes). It looks at `Confirmed` bookings whose event was in the last 30
days. A booking is completed when **all** of these hold:

1. the event has ended;
2. it is fully paid (`isFullyPaid`);
3. no extra charge is Pending / On hold;
4. no change or customisation request is Pending;
5. no event-day request is Pending;
6. no issue (query) is Open;
7. teardown is marked done, **or** 48 h have passed since the event ended
   (`AUTO_COMPLETE_FALLBACK_MS`).

On completion it does the following:

- sets `status: "Completed"` and `completedAt`;
- adds a booking note, e.g. `[Eventory stamp] Completed automatically: fully
  paid and teardown done, nothing open.`;
- clears the vendor's open action items for the booking.

The effects are the same as `PUT /api/admin/bookings/:id/complete`. Eventory
bookings count towards the vendor's completed-bookings and GMV counters, and
the customer can leave a review.

**Switch:** `BOOKING_AUTO_COMPLETE=off` turns the job off. Admin completion
still works either way.

## Final invoice

`GET /api/customer/bookings/:bookingId/invoice` (customer token; the booking
must be the customer's own):

| Booking | Returns |
|---|---|
| Nothing paid | 400 "nothing to invoice" (unchanged) |
| Partly paid | the provisional invoice, as before |
| Fully paid | the **final invoice** PDF |

The final invoice lists:

- package base and add-ons;
- each approved extra charge as `Extra: <title>`;
- discounts and tax;
- the "Service & security fee";
- a Round-off (≤ ₹100) or Adjustments line, so the total equals what was received;
- every payment;
- the amount due (₹0).

Final invoices are stored in the `final_invoices` collection
(`FinalInvoice`), one document per revision:

- The same invoice is reused while `totalReceived` and the lines are unchanged.
- A later change (e.g. a refund adjustment) creates revision + 1.
- Earlier revisions and the provisional invoice stay as a record.

Invoices are **per booking** (per vendor). On a multi-vendor event the
customer page lists one download per vendor.

## Tests

`npm run test:final-bill` runs 15 tests: the rules, reminders, auto-complete
including the 48 h fallback and the off switch, and invoice revisions.
