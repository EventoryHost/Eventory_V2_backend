# Customer WhatsApp templates — submit in Interakt

Create these 21 templates in **Interakt → Templates → Create template** (templates 15–19 at the end were added from the customer notification brief). Customers manage bookings on the **Eventory website**, so the copy points there, never to an app. There are 14 notifications, but booking status (4a/4b) and booking cancelled (7a/7b) each have one template per outcome. Submit them to Meta for approval, and once each is **Approved** put its **code name** into `.env`.

The code name is the part of the template's dashboard URL between `template/` and `/view`. The display name won't work.

## Rules that apply to every template

- **Category:** `Utility`. Each one is a transactional update about something the customer did or booked. None of them contain offers, discounts or calls to buy. If Meta re-categorises one as Marketing (it happens most often to welcome messages), see the note under template 1.
- **Language:** English (`en`), unless you change `WHATSAPP_TEMPLATE_LANGUAGE`. Every template must be approved in that language.
- **Header / footer / buttons:** none. The backend sends body variables only. If you add a header or a button that has a variable, the send will fail until the code is changed to supply it. Static footers (for example "Eventory") are fine.
- **Variables:** use exactly the number listed, in exactly the order listed. The backend fills `{{1}}`, `{{2}}`, … in this order (the source of truth is [src/constants/customerWhatsAppTypes.js](../../src/constants/customerWhatsAppTypes.js)).
- **Meta rules the copy below already follows:**
  - the body doesn't start or end with a variable
  - no two variables sit next to each other
  - every variable has enough fixed text around it
- **Sample values:** Interakt asks for a sample for each variable when you submit. Use the samples given here.
- Values never contain line breaks. The backend strips newlines, tabs and runs of spaces, which WhatsApp rejects, and replaces an empty value with `-`.

---

### 1. Welcome message
`WHATSAPP_TEMPLATE_WELCOME` · suggested name `eventory_welcome` · **Utility**

> Hi {{1}}, your Eventory account is set up and WhatsApp updates are on. We'll message you here about your enquiries, bookings, payments and event reminders. You can turn these updates off anytime from your Eventory profile.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |

**When it's sent:** once per customer, when they register, or when they first opt in to WhatsApp, whichever comes first with consent in place. It's usually the opt-in, because the phone number isn't collected at signup.
**Note:** Meta sometimes classifies welcome messages as **Marketing**. If that happens, it can still be approved as Marketing; marketing messages cost more and are subject to Meta's marketing-message limits. Alternatively, drop the env var and the welcome won't be sent.

### 2. New vendor response
`WHATSAPP_TEMPLATE_VENDOR_RESPONSE` · suggested name `eventory_vendor_response` · **Utility**

> Hi {{1}}, {{2}} has responded to your enquiry for your {{3}} on {{4}}. Enquiry ID: {{5}} — visit the Eventory website to review their proposal.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Vendor name (point-of-contact name, never the business name) | Ravi Kumar |
| {{3}} | Event type | Wedding |
| {{4}} | Event date | 14 Dec 2026 |
| {{5}} | Enquiry ID | ENQ20261110101500123 |

### 3. Booking request submitted
`WHATSAPP_TEMPLATE_BOOKING_REQUEST` · suggested name `eventory_booking_request` · **Utility**

> Hi {{1}}, we've received your booking request {{2}} with {{3}} for your {{4}} on {{5}}. The vendor will review it, and we'll update you here as soon as they respond.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Booking ID | EVT20261110101500123 |
| {{3}} | Vendor name | Ravi Kumar |
| {{4}} | Event type | Wedding |
| {{5}} | Event date | 14 Dec 2026 |

### 4. Booking status update — two templates

The vendor's answer is sent with one of two templates, depending on the outcome. Both take the same four variables in the same order.

#### 4a. Booking accepted
`WHATSAPP_TEMPLATE_BOOKING_ACCEPTED` · suggested name `eventory_booking_accepted` · **Utility**

> Hi {{1}}, good news — your booking {{2}} with {{3}} for {{4}} has been accepted by the vendor. Your date is reserved, and you can see the booking details and payment schedule on the Eventory website.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Booking ID | EVT20261110101500123 |
| {{3}} | Vendor name | Ravi Kumar |
| {{4}} | Event date | 14 Dec 2026 |

**When it's sent:** the vendor accepts the booking, or Eventory confirms it on the vendor's behalf.

#### 4b. Booking declined
`WHATSAPP_TEMPLATE_BOOKING_DECLINED` · suggested name `eventory_booking_declined` · **Utility**

> Hi {{1}}, your booking request {{2}} with {{3}} for {{4}} has been declined by the vendor. You can explore other vendors for your event on the Eventory website.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Booking ID | EVT20261110101500123 |
| {{3}} | Vendor name | Ravi Kumar |
| {{4}} | Event date | 14 Dec 2026 |

**When it's sent:** the vendor declines the booking request.

### 5. Booking modification request
`WHATSAPP_TEMPLATE_BOOKING_MODIFICATION` · suggested name `eventory_booking_modification` · **Utility**

> Hi {{1}}, {{2}} has updated the proposal for your booking {{3}} on {{4}}. Please review the changes on the Eventory website — your action may be required to keep the booking moving.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Vendor name | Ravi Kumar |
| {{3}} | Booking ID | EVT20261110101500123 |
| {{4}} | Event date | 14 Dec 2026 |

### 6. Booking modification confirmed
`WHATSAPP_TEMPLATE_BOOKING_MODIFIED` · suggested name `eventory_booking_modified` · **Utility**

> Hi {{1}}, the updated details of your booking {{2}} with {{3}} for {{4}} are now agreed and confirmed. You can view the final booking on the Eventory website.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Booking ID | EVT20261110101500123 |
| {{3}} | Vendor name | Ravi Kumar |
| {{4}} | Event date | 14 Dec 2026 |

### 7. Booking cancelled — two templates

Which template is used depends on who cancelled. Both take the same four variables in the same order.

#### 7a. Cancelled by the customer
`WHATSAPP_TEMPLATE_BOOKING_CANCELLED_BY_CUSTOMER` · suggested name `eventory_booking_cancelled_customer` · **Utility**

> Hi {{1}}, as you requested, your booking {{2}} with {{3}} for {{4}} has been cancelled. If a refund applies under the cancellation policy, we'll keep you updated on it here. You can view the details on the Eventory website.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Booking ID | EVT20261110101500123 |
| {{3}} | Vendor name | Ravi Kumar |
| {{4}} | Event date | 14 Dec 2026 |

**When it's sent:** the customer cancels the booking.

#### 7b. Cancelled by the vendor
`WHATSAPP_TEMPLATE_BOOKING_CANCELLED_BY_VENDOR` · suggested name `eventory_booking_cancelled_vendor` · **Utility**

> Hi {{1}}, we're sorry — {{3}} has cancelled your booking {{2}} for {{4}}. If a refund applies, we'll keep you updated on it here. You can find other vendors for your event on the Eventory website.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Booking ID | EVT20261110101500123 |
| {{3}} | Vendor name | Ravi Kumar |
| {{4}} | Event date | 14 Dec 2026 |

**When it's sent:** the vendor cancels the booking.

Note that in 7b, {{3}} appears before {{2}} in the sentence. That's fine: the numbers say which value goes where, and the backend always sends them in the order {{1}}, {{2}}, {{3}}, {{4}}.

### 8. Payment successful
`WHATSAPP_TEMPLATE_PAYMENT_SUCCESS` · suggested name `eventory_payment_success` · **Utility**

> Hi {{1}}, we've received your payment of {{2}} for {{3}}. Transaction reference: {{4}}. Thank you for booking with Eventory.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Amount | ₹5,000 |
| {{3}} | `booking <ID>` (or several IDs, comma-separated, for a multi-vendor checkout) | booking EVT20261110101500123 |
| {{4}} | Cashfree order ID | PAY20261110101500123 |

### 9. Payment failed
`WHATSAPP_TEMPLATE_PAYMENT_FAILED` · suggested name `eventory_payment_failed` · **Utility**

> Hi {{1}}, your payment of {{2}} for {{3}} could not be completed. If any amount was deducted, it is usually reversed automatically by your bank — contact Eventory support if it isn't. You can try the payment again on the Eventory website.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Amount | ₹5,000 |
| {{3}} | `booking <ID>`, or `order <Cashfree order ID>` when no booking exists yet | booking EVT20261110101500123 |

Only sent when Cashfree itself reports the payment failed or the order expired or was terminated. It's never sent for a timeout or an uncertain status.

### 10. Payment reminder
`WHATSAPP_TEMPLATE_PAYMENT_REMINDER` · suggested name `eventory_payment_reminder` · **Utility**

> Hi {{1}}, a payment of {{2}} ({{3}}) for your booking {{4}} is due on {{5}}. You can pay securely on the Eventory website. Please ignore this message if you've already paid.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Amount due | ₹15,000 |
| {{3}} | Instalment title, as the vendor named it | Advance 2 |
| {{4}} | Booking ID | EVT20261110101500123 |
| {{5}} | Due date | 1 Dec 2026 |

**Button:** Call to action → *Visit website*, text **Pay now**, URL type **Dynamic**: `https://eventory.in/bookings/{{1}}` (sample `EVT20261110101500123`). This `{{1}}` is the **button's own** placeholder — WhatsApp numbers button variables separately from the message text, so it is not the text's {{1}} (customer name). The code fills it with the booking ID, the same value as the text's {{4}}; the page asks the customer to sign in if needed, then shows the booking with its **Pay** action. Sent only while `WHATSAPP_PAYMENT_LINK_BUTTON=true` — turn that on only after this template, with the button, is approved, or every send is rejected.

### 11. Refund initiated
`WHATSAPP_TEMPLATE_REFUND_INITIATED` · suggested name `eventory_refund_initiated` · **Utility**

> Hi {{1}}, we've started processing your refund of {{2}} for booking {{3}}. We'll message you again once it has been completed.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Refund amount | ₹4,000 |
| {{3}} | Booking ID | EVT20261110101500123 |

### 12. Refund completed
`WHATSAPP_TEMPLATE_REFUND_COMPLETED` · suggested name `eventory_refund_completed` · **Utility**

> Hi {{1}}, your refund of {{2}} for booking {{3}} has been processed. Depending on your bank, it may take a few working days to show in your account.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Refund amount | ₹4,000 |
| {{3}} | Booking ID | EVT20261110101500123 |

### 13. Upcoming event reminder (day before)
`WHATSAPP_TEMPLATE_EVENT_REMINDER` · suggested name `eventory_event_reminder` · **Utility**

> Hi {{1}}, a reminder that your {{2}} is tomorrow, {{3}}. Start time: {{4}}. Your vendor {{5}} is booked for it. Booking ID: {{6}} — you'll find all the details on the Eventory website.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Event type | Wedding |
| {{3}} | Event date | 14 Dec 2026 |
| {{4}} | Start time, or `as per your booking` | 6:00 PM |
| {{5}} | Vendor name | Ravi Kumar |
| {{6}} | Booking ID | EVT20261110101500123 |

### 14. Event-day reminder
`WHATSAPP_TEMPLATE_EVENT_DAY` · suggested name `eventory_event_day` · **Utility**

> Hi {{1}}, today is the day of your {{2}}! Start time: {{3}}. {{4}} is booked for it. Booking ID: {{5}} — visit the Eventory website for your booking details and your vendor's on-ground contact.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Event type | Wedding |
| {{3}} | Start time, or `as per your booking` | 6:00 PM |
| {{4}} | Vendor name | Ravi Kumar |
| {{5}} | Booking ID | EVT20261110101500123 |

---

## Added from the customer notification brief

These five come from the "Customer WhatsApp Notifications" brief. Each has a real trigger in the backend today. All are **Utility**, have no buttons, and point customers to the website.

### 15. Customisation request received
`WHATSAPP_TEMPLATE_CUSTOMISATION_RECEIVED` · suggested name `eventory_customisation_received` · **Utility** · brief 4.1

> Hi {{1}}, we've received your customisation request for booking {{2}} ({{3}}).
>
> Requested: {{4}}
>
> The vendor will review it and share their response shortly. We'll keep you updated here, and you can track it on the Eventory website.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Booking ID | EVT20261110101500123 |
| {{3}} | Package name | Golden Floral Decor |
| {{4}} | The requests just sent, comma-separated (cut at 200 characters) | Add Balloon arch, Change Backdrop colour |

**When it's sent:** a booking is created with customisation requests (sent alongside "booking request submitted"), or the customer sends more requests later from Review Proposal.

### 16. Customisation request rejected
`WHATSAPP_TEMPLATE_CUSTOMISATION_REJECTED` · suggested name `eventory_customisation_rejected` · **Utility** · brief 4.4 (version A)

> Hi {{1}}, unfortunately {{2}} is unable to accommodate part of your customisation request: {{3}} (booking {{4}}).
>
> Vendor's note: {{5}}
>
> Please review the updated proposal on the Eventory website — you can go ahead without these items, or explore similar packages from other vendors.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Vendor name | Ravi Kumar |
| {{3}} | The requests the vendor turned down | Add Fog machine |
| {{4}} | Booking ID | EVT20261110101500123 |
| {{5}} | The vendor's reason, or `not specified` | The venue doesn't allow fog machines |

**When it's sent:** the vendor's proposal turns down at least one request. It replaces "booking modification request" for that round, so the customer gets one message, not two.

### 17. Proposal approved by customer
`WHATSAPP_TEMPLATE_PROPOSAL_APPROVED` · suggested name `eventory_proposal_approved` · **Utility** · brief 10.7 / 4.3

> Hi {{1}}, your approval for booking {{2}} has been shared with {{3}}. The vendor will now confirm your booking, and we'll update you here as soon as they do. You can track it on the Eventory website.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Booking ID | EVT20261110101500123 |
| {{3}} | Vendor name | Ravi Kumar |

**When it's sent:** the customer accepts the vendor's proposal on a booking the vendor hasn't confirmed yet. On a booking that was already confirmed, "booking modification confirmed" (6) is sent instead.

### 18. Payment schedule ready
`WHATSAPP_TEMPLATE_PAYMENT_SCHEDULE` · suggested name `eventory_payment_schedule` · **Utility** · brief 8.3 / 10.3 / 10.6B

> Hi {{1}}, the payment schedule for your booking {{2}} ({{3}}) is ready.
>
> Package amount: {{4}}
> Next payment: {{5}}, due on {{6}}
>
> You can review the full schedule and pay securely on the Eventory website.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Booking ID | EVT20261110101500123 |
| {{3}} | Package name | Golden Floral Decor |
| {{4}} | Booking total | ₹50,000 |
| {{5}} | Next unpaid instalment | ₹15,000 |
| {{6}} | Its due date, or `as per your booking` | 20 Nov 2026 |

**When it's sent:** the vendor adds or changes the payment plan without also deciding requests (if they decide requests in the same save, 5 or 16 goes out instead). Not sent when everything is already paid.

### 19. Payment due / overdue
`WHATSAPP_TEMPLATE_PAYMENT_OVERDUE` · suggested name `eventory_payment_overdue` · **Utility** · brief 10.8 / 10.9

> Hi {{1}}, your payment of {{2}} ({{3}}) for booking {{4}}, due {{5}}, is still pending. Please complete it on the Eventory website to keep your booking on track. If you've already paid, please ignore this message.

| Var | Value | Sample |
|---|---|---|
| {{1}} | Customer's first name | Asha |
| {{2}} | Amount due | ₹15,000 |
| {{3}} | Instalment title, as the vendor named it | Advance 2 |
| {{4}} | Booking ID | EVT20261110101500123 |
| {{5}} | Due date | 1 Dec 2026 |

**Button:** Call to action → *Visit website*, text **Pay now**, URL type **Dynamic**: `https://eventory.in/bookings/{{1}}` (sample `EVT20261110101500123`). This `{{1}}` is the **button's own** placeholder — WhatsApp numbers button variables separately from the message text, so it is not the text's {{1}} (customer name). The code fills it with the booking ID, the same value as the text's {{4}}; the page asks the customer to sign in if needed, then shows the booking with its **Pay** action. Sent only while `WHATSAPP_PAYMENT_LINK_BUTTON=true` — turn that on only after this template, with the button, is approved, or every send is rejected.

**When it's sent:** once per instalment, on the first run after its due date passes (within 3 days of it), during the 09:00–21:00 IST window. The same eligibility rules as the payment reminder (10) apply. One template covers the first and later instalments, because {{3}} names which one it is.

---

## If Meta asks for wording changes

You can change the wording freely, as long as the **number and order of variables stays the same**. To change a variable itself (add, remove or reorder one), update `variables` in [src/constants/customerWhatsAppTypes.js](../../src/constants/customerWhatsAppTypes.js) and the matching values in [src/services/customerWhatsAppEvents.js](../../src/services/customerWhatsAppEvents.js) in the same change.
