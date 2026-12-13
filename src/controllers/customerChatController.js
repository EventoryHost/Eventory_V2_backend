import jwt from "jsonwebtoken";
import Customer from "../models/Customer.js";
import AnonChatUser from "../models/AnonChatUser.js";
import ChatSession from "../models/ChatSession.js";
import ChatMessage from "../models/ChatMessage.js";
import ChatEnquiry from "../models/ChatEnquiry.js";
import { handleBotTurn } from "../services/chatBotEngine.js";
import {
  notifyHelpRequest,
  notifyBookingTicket,
  notifyHelpCallBack,
  notifyHelpMessage,
  notifyHelpWhatsApp,
  notifyAreaWaitlist,
  notifyVendorContact,
  notifyHelpSorted,
  notifyHelpResolvedByCustomer,
} from "../services/chatSlackNotifier.js";
import AreaWaitlist from "../models/AreaWaitlist.js";
import Booking from "../models/Booking.js";
import { raiseBookingIssue } from "../services/bookingIssueService.js";
import { holdCharge, saveCharge, snapshot as chargeSnapshot } from "../services/extraChargeService.js";
import { contextFromDeal, notifyVendor } from "../services/vendorNotificationService.js";
import HelpConversation from "../models/HelpConversation.js";
import { lookupArea } from "../services/areaLookupService.js";
import { resolveArea } from "../utils/helpServiceAreas.js";
import {
  callBackDeadline,
  checkLate,
  claimGuestHelpData,
  customerSnapshot,
  isOffHours,
  loadTicketMessages,
  nextTicket,
  nextGrievance,
  recordTicketMessage,
  recordTranscript,
  serializeHelpRequest,
} from "../services/helpRequestService.js";
import { room } from "../config/socket.js";
import { generateISTId } from "../utils/idGenerator.js";

/**
 * Anonymous Chat / lead-gen chatbot — Phase 6. Public homepage widget,
 * works for both an anonymous visitor and an already-logged-in customer
 * (mirrors V1's anon_customer-admin / customer-admin split), reusing the
 * same "valid token wins, otherwise fall back to a client-supplied id"
 * soft-auth shape as customerAuth.js's identifyCartOwner — not that exact
 * middleware (its guest id comes from a header meant for the cart), but
 * the same underlying pattern, since the client's own spec has the
 * frontend hold anon_id in localStorage and send it in the request body.
 *
 * Deliberately excludes V1's admin-facing endpoints (getAllAnonymousChats,
 * getAnonymousChatDetails) — those back an admin inbox UI that doesn't
 * exist in this codebase (see info.txt PART 5 Flag #2, still open) and
 * this task is scoped to customer-side backend only.
 */

// Verifies a customer access token if present, WITHOUT ever 401ing — same
// soft-auth philosophy as identifyCartOwner, just checking the JWT
// directly here rather than importing that cart-specific middleware.
async function resolveLoggedInCustomer(req) {
  const authHeader = req.headers.authorization || "";
  const [scheme, headerToken] = authHeader.split(" ");
  const token = (scheme === "Bearer" && headerToken) || req.cookies?.accessToken;
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.role !== "customer") return null;
    const customer = await Customer.findOne({ id: decoded.id }).lean();
    return customer && !customer.isDeactivated ? customer : null;
  } catch {
    return null;
  }
}

/**
 * Resolves who is chatting: a logged-in Customer (token wins) or an
 * anonymous visitor identified by the anon_id the frontend generated and
 * persisted in localStorage per the client's own spec (sent in the body
 * for /send and /init, as a query/param for the read endpoints). Never
 * throws/401s — an anon_id is minted server-side if none was supplied, so
 * the widget always has something to work with.
 */
async function resolveChatIdentity(req, bodyOrQuery) {
  const customer = await resolveLoggedInCustomer(req);
  if (customer) {
    return { chatType: "customer-admin", customerId: customer._id, customer };
  }

  let anonId = (bodyOrQuery.anon_id || bodyOrQuery.anonId || "").toString().trim();
  if (!anonId) {
    anonId = generateISTId("ANON");
  }

  await AnonChatUser.findOneAndUpdate(
    { anonId },
    { $setOnInsert: { anonId }, $set: { lastSeenAt: new Date() } },
    { upsert: true }
  );

  return { chatType: "anon-admin", anonId };
}

function toEnquiryFilter(identity) {
  return identity.chatType === "customer-admin"
    ? { customerId: identity.customerId }
    : { anonId: identity.anonId };
}

/**
 * @desc Initialize (or resume) a chat session, and send the automated
 * greeting exactly once per session (guarded by
 * ChatSession.isAutoInitialised — a page refresh / reconnect never
 * re-triggers it).
 * POST /api/customer/chat/init
 */
export const initChat = async (req, res) => {
  try {
    const identity = await resolveChatIdentity(req, req.body || {});
    const io = req.app.get("io");

    const findQuery = { chatStatus: "ACTIVE", ...toEnquiryFilter(identity) };
    let chat = await ChatSession.findOne(findQuery);
    let isNewChat = false;

    if (!chat) {
      isNewChat = true;
      chat = await ChatSession.create({
        chatId: generateISTId("CHAT"),
        chatType: identity.chatType,
        chatStatus: "ACTIVE",
        source: req.body?.source || null,
        ...(identity.chatType === "customer-admin" ? { customerId: identity.customerId } : { anonId: identity.anonId }),
      });
    }

    if (!chat.isAutoInitialised) {
      chat.isAutoInitialised = true;
      await chat.save();

      // Same two-message drip the client's spec/V1 uses — small delays so
      // the widget feels conversational rather than dumping both at once.
      setTimeout(async () => {
        const greeting = await ChatMessage.create({
          chatId: chat.chatId,
          sender: "bot",
          senderId: "bot",
          messageType: "text",
          messageContent:
            "Hey there! Welcome to Eventory - your personal event planning companion. Let's get your dream event rolling. It'll only take 2 minutes!",
        });
        if (io) io.to(room(chat.chatId)).emit("new_message", greeting.toObject());
      }, 500);

      setTimeout(async () => {
        const optionsMsg = await ChatMessage.create({
          chatId: chat.chatId,
          sender: "bot",
          senderId: "bot",
          messageType: "options",
          messageContent: "First things first - what are we celebrating?",
          options: [
            { label: "Birthday", value: "Birthday" },
            { label: "Anniversary", value: "Anniversary" },
            { label: "Social Gathering", value: "Social Gathering" },
            { label: "Corporate Event", value: "Corporate Event" },
            { label: "Something else", value: "Something else" },
          ],
        });
        if (io) io.to(room(chat.chatId)).emit("new_message", optionsMsg.toObject());
      }, 2500);
    }

    return res.status(200).json({
      success: true,
      chatId: chat.chatId,
      chatType: chat.chatType,
      anonId: identity.anonId || null,
      isNew: isNewChat,
    });
  } catch (error) {
    console.error("[customerChatController] initChat error:", error);
    return res.status(500).json({ success: false, message: "Failed to initialize chat" });
  }
};

/**
 * @desc Send a message — saves it, emits it over the chat's socket room,
 * and (for a real user message, not a bot-authored one) advances the
 * chatbot's state machine for a reply.
 * POST /api/customer/chat/send
 */
export const sendMessage = async (req, res) => {
  try {
    const { chatId, message_content: messageContent, message_type: messageType } = req.body;

    if (!chatId || !messageContent) {
      return res.status(400).json({ success: false, message: "chatId and message_content are required" });
    }

    const chat = await ChatSession.findOne({ chatId });
    if (!chat) {
      return res.status(404).json({ success: false, message: "Chat not found" });
    }

    const identity =
      chat.chatType === "customer-admin"
        ? { chatType: "customer-admin", customerId: chat.customerId }
        : { chatType: "anon-admin", anonId: chat.anonId };

    const sender = identity.chatType === "customer-admin" ? "customer" : "anonymous_customer";
    const senderId = identity.chatType === "customer-admin" ? String(identity.customerId) : identity.anonId;

    const userMsg = await ChatMessage.create({
      chatId,
      sender,
      senderId,
      messageType: messageType || "text",
      messageContent,
    });

    chat.lastMessageAt = new Date();
    await chat.save();

    const io = req.app.get("io");
    if (io) io.to(room(chatId)).emit("new_message", userMsg.toObject());

    if (identity.chatType === "anon-admin") {
      AnonChatUser.findOneAndUpdate({ anonId: identity.anonId }, { lastSeenAt: new Date() }).catch(() => {});
    }

    // Advance the bot state machine — fire-and-forget from the response's
    // perspective (bot replies stream in over the socket), but awaited
    // here so a synchronous test/poller can rely on messages existing
    // right after this call returns.
    await handleBotTurn(chatId, identity, messageContent, io);

    return res.status(201).json({ success: true, message: userMsg, chatId });
  } catch (error) {
    console.error("[customerChatController] sendMessage error:", error);
    return res.status(500).json({ success: false, message: "Failed to send message" });
  }
};

/**
 * @desc Paginated message history for a chat, oldest to newest.
 * GET /api/customer/chat/:chatId/messages?cursor=&limit=
 */
export const getMessages = async (req, res) => {
  try {
    const { chatId } = req.params;
    const limit = Math.min(parseInt(req.query.limit, 10) || 30, 100);
    const { cursor } = req.query;

    const query = { chatId };
    if (cursor) query._id = { $lt: cursor };

    const messages = await ChatMessage.find(query)
      .sort({ _id: -1 })
      .limit(limit + 1)
      .lean();

    let hasMore = false;
    let nextCursor = null;
    if (messages.length > limit) {
      hasMore = true;
      nextCursor = messages[limit]._id;
      messages.pop();
    }

    return res.status(200).json({ success: true, messages: messages.reverse(), hasMore, nextCursor });
  } catch (error) {
    console.error("[customerChatController] getMessages error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch messages" });
  }
};

/**
 * @desc Current chat status for this identity (ACTIVE / FINISHED / NONE) —
 * lets the widget resume an in-progress chat on page load.
 * GET /api/customer/chat/status?anon_id=
 */
export const getChatStatus = async (req, res) => {
  try {
    const identity = await resolveChatIdentity(req, req.query || {});

    const active = await ChatSession.findOne({ chatStatus: "ACTIVE", ...toEnquiryFilter(identity) });
    if (active) {
      return res.status(200).json({ success: true, status: "ACTIVE", chatId: active.chatId, anonId: identity.anonId || null });
    }

    const finished = await ChatSession.findOne({ chatStatus: "FINISHED", ...toEnquiryFilter(identity) }).sort({ updatedAt: -1 });
    if (finished) {
      return res.status(200).json({ success: true, status: "FINISHED", chatId: finished.chatId, anonId: identity.anonId || null });
    }

    return res.status(200).json({ success: true, status: "NONE", anonId: identity.anonId || null });
  } catch (error) {
    console.error("[customerChatController] getChatStatus error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch chat status" });
  }
};

/**
 * @desc Ends the current active chat (e.g. widget "start over") and closes
 * any still-open ChatEnquiry so a later /init starts a genuinely fresh
 * conversation instead of resuming a half-finished one.
 * POST /api/customer/chat/reset
 */
export const resetChat = async (req, res) => {
  try {
    const identity = await resolveChatIdentity(req, req.body || {});

    const chat = await ChatSession.findOne({ chatStatus: "ACTIVE", ...toEnquiryFilter(identity) });
    if (!chat) {
      return res.status(404).json({ success: false, message: "No active chat found to reset" });
    }

    chat.chatStatus = "FINISHED";
    await chat.save();

    await ChatEnquiry.updateMany({ status: { $nin: ["CLOSED", "CONVERTED"] }, ...toEnquiryFilter(identity) }, { status: "CLOSED" });

    return res.status(200).json({ success: true, message: "Chat reset successfully", chatId: chat.chatId });
  } catch (error) {
    console.error("[customerChatController] resetChat error:", error);
    return res.status(500).json({ success: false, message: "Failed to reset chat" });
  }
};

/**
 * @desc Help panel hand-off — the customer's brief for an Event Manager
 * (frontend HelpBriefCard). Stored as a ChatEnquiry lead (source
 * "help_panel") and posted to the same Slack channel as chatbot leads.
 * Public: anonymous visitors can send one; a valid token links it to the
 * customer instead.
 * @route POST /api/customer/chat/help-request
 */
export const createHelpRequest = async (req, res) => {
  try {
    const identity = await resolveChatIdentity(req, req.body);
    const b = req.body;
    const owner = toEnquiryFilter(identity);
    // Logged in from the brief ("Log in to send"): the guest chat it was
    // raised in moves to the account first, so the ticket stays on it.
    if (identity.customer && b.anon_id) await claimGuestHelpData(String(b.anon_id).trim(), identity.customer);

    // A ticket belongs to the chat it was raised in, one per chat: sending
    // the brief again (a double tap, a retry) returns the same ticket.
    let conversationId = null;
    if (b.conversationId) {
      const chat = await HelpConversation.findOne({ conversationId: b.conversationId }, { customerId: 1, anonId: 1 }).lean();
      const mine =
        !chat ||
        (identity.customerId ? String(chat.customerId) === String(identity.customerId) : chat.anonId === identity.anonId && !chat.customerId);
      if (mine) {
        conversationId = b.conversationId;
        const existing = await ChatEnquiry.findOne({ source: "help_panel", conversationId, ...owner });
        if (existing) {
          return res.status(200).json({
            success: true,
            enquiryId: existing.enquiryId,
            anonId: identity.anonId ?? null,
            request: serializeHelpRequest(existing, { late: false, messages: await loadTicketMessages(existing) }),
          });
        }
      }
    }

    const ticket = await nextTicket();
    const enquiry = await ChatEnquiry.create({
      ticket,
      ...owner,
      conversationId,
      customer: customerSnapshot(identity.customer, b.phone || null),
      ticketStatus: "open",
      source: "help_panel",
      eventType: b.occasion,
      guestCount: b.guests,
      budgetOption: "Yes",
      budgetRange: b.budget,
      servicesNeeded: [b.vendorType || "Not sure yet"],
      city: b.area || null,
      eventDateRaw: b.date || null,
      replyMode: b.replyMode,
      bestTimeToCall: b.replyMode === "call-me" ? b.callTime || null : null,
      phoneNumber: b.replyMode === "call-me" ? b.phone : null,
      customerName: identity.customer?.name || null,
      pageUrl: b.pageUrl || null,
      hasReferencePhoto: Boolean(b.hasPhoto),
      // Figma 9.6: an unserved area still sends; the team checks travel.
      areaServed: b.area ? resolveArea(b.area).serviceable : null,
      transcript: b.transcript || [],
      status: b.replyMode === "call-me" ? "FLOW_COMPLETE" : "STEP_8_HANDOFF",
      createdOffHours: isOffHours(),
      // "Call me" is a call back from the start (Figma 07): one request, one
      // ref, and a promise that follows the call-time chip.
      callBack:
        b.replyMode === "call-me"
          ? {
              requestId: generateISTId("CB"),
              ticket,
              phone: b.phone,
              window: b.callTime && b.callTime !== "As soon as possible" ? b.callTime : null,
              callBy: callBackDeadline(b.callTime),
            }
          : null,
    });

    // The chat now carries its ticket, even before the panel's next save —
    // and exists from now on, so it's in Your chats if that save never lands.
    if (conversationId) {
      await HelpConversation.updateOne(
        { conversationId },
        {
          $set: { enquiryId: enquiry.enquiryId, ticket },
          $setOnInsert: {
            conversationId,
            ...(identity.customerId ? { customerId: String(identity.customerId), anonId: null } : { anonId: identity.anonId, customerId: null }),
            title: `${b.occasion} · ${b.guests} guests · ${b.budget}`,
            preview: "Sent to the Event Manager team",
            items: [],
            lastMessageAt: new Date(),
          },
        },
        { upsert: true }
      );
    }

    // Saved first; Slack is only a notification. Fire-and-forget, same as
    // the chatbot's: a Slack failure must never fail the customer's request.
    notifyHelpRequest(enquiry)
      .then(() => ChatEnquiry.updateOne({ _id: enquiry._id }, { $set: { slackNotifiedAt: new Date() } }))
      .catch((err) => console.error("[createHelpRequest] Slack notify failed:", err.message));

    return res.status(201).json({
      success: true,
      enquiryId: enquiry.enquiryId,
      anonId: identity.anonId ?? null,
      request: serializeHelpRequest(enquiry, { late: false, messages: [] }),
    });
  } catch (error) {
    console.error("createHelpRequest error:", error);
    return res.status(500).json({ success: false, message: "Could not send your request" });
  }
};

/**
 * @desc Booking help (help panel on a booking page): a request about the
 * customer's own bookings — a change, a question for a vendor, an invoice
 * update — for the booking's assigned Event Manager (the Event Manager
 * team when none is assigned). Same ticket, thread, polling and call back
 * as the brief; one ticket per chat.
 * @route POST /api/customer/chat/booking-help
 */
export const createBookingHelpRequest = async (req, res) => {
  try {
    const customer = await resolveLoggedInCustomer(req);
    if (!customer) return res.status(401).json({ success: false, message: "Sign in to ask about a booking" });
    const b = req.body;

    const bookings = await Booking.find({ customerId: customer._id, bookingId: { $in: b.bookingRefs } }).lean();
    if (bookings.length !== new Set(b.bookingRefs).size) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }

    // One ticket per chat: sending again returns the same one.
    let conversationId = null;
    if (b.conversationId) {
      const chat = await HelpConversation.findOne({ conversationId: b.conversationId }, { customerId: 1 }).lean();
      if (!chat || String(chat.customerId) === String(customer._id)) {
        conversationId = b.conversationId;
        const existing = await ChatEnquiry.findOne({ source: "help_panel", conversationId, customerId: customer._id });
        if (existing) {
          return res.status(200).json({
            success: true,
            enquiryId: existing.enquiryId,
            request: serializeHelpRequest(existing, { late: false, messages: await loadTicketMessages(existing) }),
          });
        }
      }
    }

    const first = bookings[0];
    // Name and id from the same booking, so the admin panel's assignment
    // dropdown shows who it is.
    const emBooking = bookings.find((x) => x.assignedEmName);
    const emName = emBooking?.assignedEmName || null;
    const emId = emBooking?.assignedEmId || null;
    // Event-day problem reports carry their own GRV refs.
    const report = b.report ?? null;

    // "Ask about this charge": the charge must still be waiting for the
    // customer — checked before a ticket is made, held once it exists.
    let chargeLine = null;
    if (report?.extraChargeId) {
      if (!report.packageRef) {
        return res.status(400).json({ success: false, message: "Say which booking the charge is on (report.packageRef)" });
      }
      const onBooking = bookings.find((x) => x.bookingId === report.packageRef);
      const charge = (onBooking?.extraCharges || []).find((c) => String(c._id) === report.extraChargeId);
      if (!charge) return res.status(404).json({ success: false, message: "Extra charge not found" });
      if (charge.status !== "Pending") {
        return res.status(409).json({
          success: false,
          code: "CHARGE_NOT_OPEN",
          chargeStatus: charge.status,
          message: charge.status === "OnHold" ? "You've already asked about this charge." : `This charge is already ${charge.status.toLowerCase()}.`,
        });
      }
      chargeLine = `Charge: ${charge.title} · ₹${Number(charge.total).toLocaleString("en-IN", { maximumFractionDigits: 2 })} (incl. GST) · on hold until sorted`;
    }

    const ticket = report ? await nextGrievance() : await nextTicket();
    const enquiry = await ChatEnquiry.create({
      ticket,
      customerId: customer._id,
      conversationId,
      customer: customerSnapshot(customer),
      customerName: customer.name || null,
      ticketStatus: "open",
      source: "help_panel",
      kind: report ? "report" : "request",
      report,
      bookingRefs: bookings.map((x) => x.bookingId),
      topic: b.topic,
      assignedEmName: emName,
      assignedEmId: emId,
      eventType: first.eventType || null,
      eventDateRaw: first.eventDate ? new Date(first.eventDate).toDateString() : null,
      city: first.location || null,
      replyMode: "reply-here",
      pageUrl: b.pageUrl || null,
      transcript: [
        ...(b.transcript || []),
        ...(b.details || []).map((d) => `Detail: ${d}`),
        ...(chargeLine ? [chargeLine] : []),
      ].slice(-20),
      status: "STEP_8_HANDOFF",
      createdOffHours: isOffHours(),
    });
    // The chat is listed in Your chats from now on, even if the panel's own
    // save never lands (they closed the page): created here when it's new.
    if (conversationId) {
      await HelpConversation.updateOne(
        { conversationId },
        {
          $set: { enquiryId: enquiry.enquiryId, ticket },
          $setOnInsert: {
            conversationId,
            customerId: String(customer._id),
            anonId: null,
            title: b.topic,
            preview: b.text.slice(0, 200),
            items: [],
            lastMessageAt: new Date(),
          },
        },
        { upsert: true }
      );
    }
    // The request itself is the ticket's first message.
    await recordTicketMessage(enquiry, {
      role: "customer",
      text: b.text,
      clientId: b.clientId,
      senderId: customer.id ?? null,
      senderName: customer.name ?? null,
      via: "help_request",
    });

    // The charge goes on hold with this ticket: not payable until Eventory
    // approves or removes it. If it changed in the meantime (approved a
    // moment ago), the ticket still stands and the answer says so.
    let chargeHold = null;
    if (report?.extraChargeId) {
      try {
        const doc = await Booking.findOne({ customerId: customer._id, bookingId: report.packageRef });
        const charge = doc?.extraCharges.id(report.extraChargeId);
        const loaded = charge && chargeSnapshot(doc, charge);
        const by = { kind: "Customer", id: String(customer._id), name: customer.name || null };
        const held = charge ? holdCharge(doc, charge._id, by, { ticket }) : { error: { message: "Extra charge not found" } };
        const saved = held.error ? held : await saveCharge(doc, charge, loaded);
        chargeHold = { held: !saved.error, status: charge?.status ?? null };
        if (saved.error) {
          console.error(`[createBookingHelpRequest] ${ticket}: could not hold charge ${report.extraChargeId}: ${saved.error.message}`);
        } else {
          notifyVendor("payments.extraChargeOnHold", {
            ...contextFromDeal(doc),
            chargeTitle: charge.title,
            amount: charge.total,
            dedupeKey: `extraCharge.held:${charge._id}`,
          });
        }
      } catch (err) {
        console.error("[createBookingHelpRequest] charge hold failed:", err.message);
        chargeHold = { held: false, status: null };
      }
    }

    // A report is also the booking's own issue record (Booking.issues).
    if (report?.packageRef) {
      try {
        const doc = await Booking.findOne({ customerId: customer._id, bookingId: report.packageRef });
        const category = ["noshow", "late", "behav"].includes(report.issue)
          ? "Booking"
          : report.issue === "extra" || report.extraChargeId
            ? "Payment"
            : ["missing", "wrong", "quality"].includes(report.issue)
              ? "Items"
              : "Other";
        const raised = doc && raiseBookingIssue(doc, { category, description: `${report.label} (${ticket}): ${b.text}` }, "Customer");
        if (raised && !raised.error) await doc.save();
        // The vendor hears about it too; safety reports get their own alert.
        // (A held charge already told them, above.)
        if (doc && !report.extraChargeId) {
          notifyVendor(report.issue === "safety" ? "support.safetyReported" : "support.issueReported", {
            ...contextFromDeal(doc),
            issueText: report.label,
            dedupeKey: `support.report:${ticket}`,
          });
        }
      } catch (err) {
        console.error("[createBookingHelpRequest] issue record failed:", err.message);
      }
    }
    // The ticket's one Slack parent post, sent from here (not the panel) so
    // it exists before anything else on the ticket — every later update
    // threads under it. Fire-and-forget: Slack never fails the request.
    notifyBookingTicket(enquiry, { text: b.text, details: [...(b.details || []), ...(chargeLine ? [chargeLine] : [])] })
      .then(() => ChatEnquiry.updateOne({ _id: enquiry._id }, { $set: { slackNotifiedAt: new Date() } }))
      .catch((err) => console.error("[createBookingHelpRequest] Slack notify failed:", err.message));

    const fresh = await ChatEnquiry.findById(enquiry._id);
    return res.status(201).json({
      success: true,
      enquiryId: enquiry.enquiryId,
      request: serializeHelpRequest(fresh, { late: false, messages: await loadTicketMessages(fresh) }),
      ...(chargeHold ? { chargeHold } : {}),
    });
  } catch (error) {
    console.error("createBookingHelpRequest error:", error);
    return res.status(500).json({ success: false, message: "Could not send your request" });
  }
};

/**
 * @desc Event-day report: the customer says it's sorted. The team closes
 * the ticket once they've checked with the vendor.
 * @route POST /api/customer/chat/help-request/:enquiryId/sorted
 */
export const markHelpRequestSorted = async (req, res) => {
  try {
    const enquiry = await findOwnHelpRequest(req, req.body || {});
    if (!enquiry) return res.status(404).json({ success: false, message: "Request not found" });
    if (!enquiry.customerSortedAt) {
      enquiry.customerSortedAt = new Date();
      await enquiry.save();
      notifyHelpSorted(enquiry).catch((err) => console.error("[markHelpRequestSorted] Slack notify failed:", err.message));
    }
    const late = await checkLate(enquiry);
    return res.json({ success: true, request: serializeHelpRequest(enquiry, { late, messages: await loadTicketMessages(enquiry) }) });
  } catch (error) {
    console.error("markHelpRequestSorted error:", error);
    return res.status(500).json({ success: false, message: "Could not update that" });
  }
};

/**
 * @desc The customer marks their ticket resolved from the help panel. It
 * moves to Resolved in Your chats and the team sees it in the ticket's
 * Slack thread; writing in the chat again reopens it.
 * @route POST /api/customer/chat/help-request/:enquiryId/resolve
 */
export const resolveHelpRequest = async (req, res) => {
  try {
    const enquiry = await findOwnHelpRequest(req, req.body || {});
    if (!enquiry) return res.status(404).json({ success: false, message: "Request not found" });
    if (enquiry.ticketStatus !== "closed") {
      enquiry.ticketStatus = "closed";
      enquiry.resolvedAt = new Date();
      enquiry.resolvedBy = "customer";
      await enquiry.save();
      notifyHelpResolvedByCustomer(enquiry).catch((err) =>
        console.error("[resolveHelpRequest] Slack notify failed:", err.message)
      );
    }
    return res.json({
      success: true,
      request: serializeHelpRequest(enquiry, { late: false, messages: await loadTicketMessages(enquiry) }),
    });
  } catch (error) {
    console.error("resolveHelpRequest error:", error);
    return res.status(500).json({ success: false, message: "Could not update that" });
  }
};

/**
 * @desc Event day: the customer opened a vendor's on-ground number. The
 * Event Manager is told, so they can step in.
 * @route POST /api/customer/chat/booking-help/contact
 */
export const noteVendorContact = async (req, res) => {
  try {
    const customer = await resolveLoggedInCustomer(req);
    if (!customer) return res.status(401).json({ success: false, message: "Sign in first" });
    const booking = await Booking.findOne({ customerId: customer._id, bookingId: req.body.bookingRef }).lean();
    if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });
    notifyVendorContact(booking, customer).catch((err) => console.error("[noteVendorContact] Slack notify failed:", err.message));
    return res.json({ success: true, notedAt: new Date() });
  } catch (error) {
    console.error("noteVendorContact error:", error);
    return res.status(500).json({ success: false, message: "Could not note that" });
  }
};

/**
 * The caller's own help request, or null. Unlike resolveChatIdentity this
 * never mints an anon id: a request is only visible to the customer token
 * or anon_id that sent it.
 */
async function findOwnHelpRequest(req, input) {
  const customer = await resolveLoggedInCustomer(req);
  const anonId = (input.anon_id || "").toString().trim();
  if (!customer && !anonId) return null;
  // Raised as a guest, then signed in: the ticket moves to the account.
  if (customer && anonId) await claimGuestHelpData(anonId, customer);
  return ChatEnquiry.findOne({
    enquiryId: req.params.enquiryId,
    source: "help_panel",
    ...(customer ? { customerId: customer._id } : { anonId }),
  });
}

/**
 * @desc Help panel thread after the brief: Event Manager replies, the
 * customer's own follow-ups, call back and whether it's now late (30 min,
 * no reply — flags the team lead once). Polled by the panel.
 * @route GET /api/customer/chat/help-request/:enquiryId?anon_id=
 */
export const getHelpRequest = async (req, res) => {
  try {
    const enquiry = await findOwnHelpRequest(req, req.query || {});
    if (!enquiry) return res.status(404).json({ success: false, message: "Request not found" });
    // ?seen=1: the chat is open in front of them, so replies so far are read.
    if (req.query.seen === "1") {
      enquiry.customerSeenAt = new Date();
      await ChatEnquiry.updateOne({ _id: enquiry._id }, { $set: { customerSeenAt: enquiry.customerSeenAt } });
    }
    const late = await checkLate(enquiry);
    const messages = await loadTicketMessages(enquiry);
    return res.json({ success: true, request: serializeHelpRequest(enquiry, { late, messages }) });
  } catch (error) {
    console.error("getHelpRequest error:", error);
    return res.status(500).json({ success: false, message: "Could not load your request" });
  }
};

/**
 * @desc Customer writes again in the help thread; the team sees it on Slack.
 * @route POST /api/customer/chat/help-request/:enquiryId/messages
 */
export const postHelpRequestMessage = async (req, res) => {
  try {
    const enquiry = await findOwnHelpRequest(req, req.body);
    if (!enquiry) return res.status(404).json({ success: false, message: "Request not found" });
    // Stored in the ticket's chat before Slack hears about it.
    const saved = await recordTicketMessage(enquiry, {
      role: "customer",
      text: req.body.text,
      clientId: req.body.clientId,
      senderId: enquiry.customer?.code ?? enquiry.anonId ?? null,
      senderName: enquiry.customer?.name ?? enquiry.customerName ?? null,
      via: "help_request",
    });
    // Writing again after it was resolved reopens it.
    const reopened = !saved.isRetry && enquiry.ticketStatus === "closed";
    if (reopened) {
      enquiry.ticketStatus = enquiry.firstReplyAt ? "replied" : "open";
      enquiry.resolvedAt = null;
      enquiry.resolvedBy = null;
      await ChatEnquiry.updateOne(
        { _id: enquiry._id },
        { $set: { ticketStatus: enquiry.ticketStatus, resolvedAt: null, resolvedBy: null } }
      );
    }
    if (!saved.isRetry) {
      notifyHelpMessage(enquiry, saved.text, { reopened }).catch((err) =>
        console.error("[postHelpRequestMessage] Slack notify failed:", err.message)
      );
    }
    return res.status(201).json({
      success: true,
      message: { messageId: saved.messageId, from: "customer", text: saved.text, sentAt: saved.sentAt },
    });
  } catch (error) {
    console.error("postHelpRequestMessage error:", error);
    return res.status(500).json({ success: false, message: "Could not send your message" });
  }
};

/**
 * @desc "Get a call back" from the status card: within 30 min in hours,
 * 9:30 AM IST otherwise. One call back per request — asking again returns
 * the existing one.
 * @route POST /api/customer/chat/help-request/:enquiryId/call-back
 */
export const requestHelpCallBack = async (req, res) => {
  try {
    const enquiry = await findOwnHelpRequest(req, req.body);
    if (!enquiry) return res.status(404).json({ success: false, message: "Request not found" });
    if (!enquiry.callBack) {
      const window = req.body.window && req.body.window !== "As soon as possible" ? req.body.window : null;
      enquiry.callBack = {
        requestId: generateISTId("CB"),
        ticket: await nextTicket(),
        phone: req.body.phone,
        window,
        note: req.body.note || null,
        callBy: callBackDeadline(window),
      };
      if (!enquiry.phoneNumber) enquiry.phoneNumber = req.body.phone;
      await enquiry.save();
      notifyHelpCallBack(enquiry).catch((err) =>
        console.error("[requestHelpCallBack] Slack notify failed:", err.message)
      );
    }
    const messages = await loadTicketMessages(enquiry);
    return res.status(201).json({ success: true, request: serializeHelpRequest(enquiry, { late: false, messages }) });
  } catch (error) {
    console.error("requestHelpCallBack error:", error);
    return res.status(500).json({ success: false, message: "Could not request a call back" });
  }
};

/**
 * @desc The customer opened WhatsApp from this ticket: noted on it once
 * and the team told on Slack, so whoever answers on WhatsApp has it.
 * @route POST /api/customer/chat/help-request/:enquiryId/whatsapp
 */
export const continueHelpOnWhatsApp = async (req, res) => {
  try {
    const enquiry = await findOwnHelpRequest(req, req.body);
    if (!enquiry) return res.status(404).json({ success: false, message: "Request not found" });
    if (!enquiry.whatsappAt) {
      const now = new Date();
      // Conditional, so a double tap only tells the team once.
      const marked = await ChatEnquiry.updateOne({ _id: enquiry._id, whatsappAt: null }, { $set: { whatsappAt: now } });
      if (marked.modifiedCount) {
        enquiry.whatsappAt = now;
        notifyHelpWhatsApp(enquiry).catch((err) =>
          console.error("[continueHelpOnWhatsApp] Slack notify failed:", err.message)
        );
      }
    }
    const messages = await loadTicketMessages(enquiry);
    const late = await checkLate(enquiry);
    return res.json({ success: true, request: serializeHelpRequest(enquiry, { late, messages }) });
  } catch (error) {
    console.error("continueHelpOnWhatsApp error:", error);
    return res.status(500).json({ success: false, message: "Could not note that" });
  }
};

/**
 * @desc Help panel location step (Figma "09"): served, not served (with the
 * closest areas we cover), or ambiguous ("Sector 15" — which city?).
 * Public; no identity needed.
 * @route GET /api/customer/chat/area-check?area=
 */
export const checkHelpArea = async (req, res) => {
  try {
    const area = await lookupArea(req.query.area);
    return res.json({ success: true, area });
  } catch (error) {
    console.error("checkHelpArea error:", error);
    return res.status(500).json({ success: false, message: "Could not check that area" });
  }
};

/**
 * @desc "Notify me when Eventory begins serving {area}" — stores the lead
 * (one per phone + area; repeats refresh it) and posts it to Slack.
 * @route POST /api/customer/chat/area-waitlist
 */
export const joinAreaWaitlist = async (req, res) => {
  try {
    const identity = await resolveChatIdentity(req, req.body);
    const b = req.body;
    const phone = b.phone.replace(/\D/g, "").slice(-10);
    const area = resolveArea(b.area);
    const entry = await AreaWaitlist.findOneAndUpdate(
      { phone, areaKey: b.area.trim().toLowerCase() },
      {
        $set: {
          area: b.area.trim(),
          pincode: area.pincode,
          areaSource: b.areaSource || "typed",
          consent: true,
          customerId: identity.customerId ?? null,
          anonId: identity.anonId ?? null,
          // Only what this request says — a repeat sign-up never wipes
          // the plan an earlier one recorded.
          ...Object.fromEntries(
            Object.entries({
              customerName: identity.customer?.name,
              occasion: b.occasion,
              guests: b.guests,
              budget: b.budget,
              requestText: b.requestText,
              pageUrl: b.pageUrl,
            }).filter(([, v]) => v)
          ),
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    notifyAreaWaitlist(entry).catch((err) => console.error("[joinAreaWaitlist] Slack notify failed:", err.message));
    return res.status(201).json({ success: true, anonId: identity.anonId ?? null });
  } catch (error) {
    console.error("joinAreaWaitlist error:", error);
    return res.status(500).json({ success: false, message: "Could not save that" });
  }
};

// ---- Help panel conversations ("Your chats") ----

const CONVERSATION_ID = /^[A-Za-z0-9-]{8,64}$/;
// Generous for a rule-based thread with package cards; stops abuse.
const MAX_CONVERSATION_BYTES = 1_000_000;

const textOf = (item) => (typeof item?.text === "string" ? item.text : null);
const isMessage = (item) => ["me", "assistant", "event-manager"].includes(item?.kind);

function conversationSummary(c) {
  return {
    conversationId: c.conversationId,
    title: c.title,
    preview: c.preview,
    ticket: c.ticket,
    enquiryId: c.enquiryId,
    lastMessageAt: c.lastMessageAt,
  };
}

/** Whose conversations these are; signing in claims this browser's anonymous ones. */
async function conversationOwner(req, input) {
  const customer = await resolveLoggedInCustomer(req);
  const anonId = (input.anon_id || "").toString().trim();
  if (customer) {
    if (anonId) await claimGuestHelpData(anonId, customer);
    return { customerId: customer._id };
  }
  return anonId ? { anonId, customerId: null } : null;
}

/**
 * @desc The customer's help panel chats, newest first.
 * @route GET /api/customer/chat/help-conversations?anon_id=
 */
export const listHelpConversations = async (req, res) => {
  try {
    const owner = await conversationOwner(req, req.query || {});
    if (!owner) return res.json({ success: true, conversations: [] });
    const rows = await HelpConversation.find(owner, { items: 0, state: 0 })
      .sort({ lastMessageAt: -1 })
      .limit(30)
      .lean();
    // Open = a ticket the team hasn't resolved; assistant-only chats and
    // resolved tickets are Resolved. Unread = an Event Manager wrote after
    // the customer last had the chat open.
    const enquiryIds = rows.map((r) => r.enquiryId).filter(Boolean);
    const tickets = enquiryIds.length
      ? await ChatEnquiry.find(
          { enquiryId: { $in: enquiryIds }, source: "help_panel" },
          { enquiryId: 1, ticketStatus: 1, lastMessageAt: 1, lastMessageFrom: 1, customerSeenAt: 1, assignedEmName: 1 }
        ).lean()
      : [];
    const byId = new Map(tickets.map((t) => [t.enquiryId, t]));
    const conversations = rows.map((r) => {
      const t = r.enquiryId ? byId.get(r.enquiryId) : null;
      const unread = Boolean(
        t &&
          t.lastMessageFrom === "event_manager" &&
          t.lastMessageAt &&
          (!t.customerSeenAt || t.lastMessageAt > t.customerSeenAt)
      );
      return {
        ...conversationSummary(r),
        status: t && t.ticketStatus !== "closed" ? "open" : "resolved",
        unread,
        // For the site's "Event Manager replied" popup: which reply it is
        // (shown once per reply) and who sent it.
        replyAt: unread ? t.lastMessageAt : null,
        emName: unread ? t.assignedEmName || null : null,
      };
    });
    return res.json({ success: true, conversations });
  } catch (error) {
    console.error("listHelpConversations error:", error);
    return res.status(500).json({ success: false, message: "Could not load your chats" });
  }
};

/**
 * @desc One help panel chat, to resume it.
 * @route GET /api/customer/chat/help-conversations/:conversationId?anon_id=
 */
export const getHelpConversation = async (req, res) => {
  try {
    const owner = await conversationOwner(req, req.query || {});
    const c = owner && (await HelpConversation.findOne({ conversationId: req.params.conversationId, ...owner }).lean());
    if (!c) return res.status(404).json({ success: false, message: "Chat not found" });
    return res.json({ success: true, conversation: { ...conversationSummary(c), items: c.items, state: c.state } });
  } catch (error) {
    console.error("getHelpConversation error:", error);
    return res.status(500).json({ success: false, message: "Could not load that chat" });
  }
};

/**
 * @desc Saves the panel's thread (created on first save). Someone else's
 * conversation id is a 404, never an overwrite.
 * @route PUT /api/customer/chat/help-conversations/:conversationId
 */
export const saveHelpConversation = async (req, res) => {
  try {
    const { conversationId } = req.params;
    if (!CONVERSATION_ID.test(conversationId)) return res.status(400).json({ success: false, message: "Bad chat id" });
    const b = req.body;
    if (JSON.stringify(b.items).length > MAX_CONVERSATION_BYTES) {
      return res.status(413).json({ success: false, message: "Chat too long to save" });
    }
    const identity = await resolveChatIdentity(req, b);
    const owner = identity.customerId ? { customerId: identity.customerId } : { anonId: identity.anonId, customerId: null };

    const existing = await HelpConversation.findOne({ conversationId }, { items: 0, state: 0 }).lean();
    const mine =
      existing &&
      (owner.customerId ? String(existing.customerId) === String(owner.customerId) : existing.anonId === owner.anonId && !existing.customerId);
    if (existing && !mine) return res.status(404).json({ success: false, message: "Chat not found" });

    const messages = b.items.filter(isMessage);
    const title = textOf(messages.find((i) => i.kind === "me" && !i.photoUrl)) ?? textOf(messages[0]);
    const preview = textOf(messages[messages.length - 1]);
    await HelpConversation.updateOne(
      { conversationId },
      {
        $set: {
          ...owner,
          items: b.items,
          state: b.state ?? null,
          title: title?.slice(0, 200) ?? null,
          preview: preview?.slice(0, 200) ?? null,
          ...(b.enquiryId ? { enquiryId: b.enquiryId } : {}),
          ...(b.ticket ? { ticket: b.ticket } : {}),
          ...(existing?.preview !== preview || !existing ? { lastMessageAt: new Date() } : {}),
        },
        $setOnInsert: { conversationId },
      },
      { upsert: true }
    );
    // Every message line, one document each, for the Event Manager side.
    const saved = await HelpConversation.findOne(
      { conversationId },
      { conversationId: 1, enquiryId: 1, ticket: 1, customerId: 1, anonId: 1 }
    ).lean();
    await recordTranscript(saved, b.items);
    return res.json({ success: true, anonId: identity.anonId ?? null });
  } catch (error) {
    console.error("saveHelpConversation error:", error);
    return res.status(500).json({ success: false, message: "Could not save this chat" });
  }
};
