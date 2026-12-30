import mongoose from "mongoose";
import { generateISTId } from "../utils/idGenerator.js";
import policySchema from "./schemas/policySchema.js";
import {
  EmActionSchema,
  PackageReviewEventSchema,
} from "./schemas/emActionSchema.js";
import { PackageCommercialSchema } from "./schemas/commercialSchemas.js";
import { PackagePolicyProfileSchema } from "./schemas/policyV2Schemas.js";

/**
 * The package lifecycle.
 *
 *   Draft ──submit──> Under Review ──┬── approve ──────> Approved ──go-live──> Live ⇄ Paused
 *                                    ├── raise-action ─> Action Required ──resubmit──> Under Review
 *                                    └── reject ───────> Deleted
 *
 * A package stays editable while it is Under Review, and resubmitting it there
 * simply puts the revision back in front of the EM.
 *
 * Pause and resume move a published package between Live and Paused: a paused
 * package leaves the marketplace but keeps its review, and resuming needs no
 * new approval. Paused is frozen for editing, like Live.
 *
 * "Approved" is deliberately distinct from "Live": the EM clears a package for
 * sale, the vendor decides when it actually appears on the marketplace.
 */
export const PACKAGE_STATUSES = [
  "Draft",
  "Under Review",
  "Action Required",
  "Approved",
  "Live",
  "Deleted",
  "Paused",
];

/** Statuses in which the vendor may still edit the package. */
export const EDITABLE_STATUSES = ["Draft", "Action Required"];

const packageOptions = {
  discriminatorKey: "vendorType", // This will store the vendor type (e.g., 'Caterer')
  timestamps: true,
};

const PackageSchema = new mongoose.Schema(
  {
    vendorId: {
      type: String,
      ref: "Vendor",
      required: true,
    },
    packageStatus: {
      type: String,
      enum: PACKAGE_STATUSES,
      default: "Draft",
    },
    bookingSettings: {
      bookingType: {
        type: String,
        enum: ["Ready-to-Book", "Enquiry/Quote"],
      },

      paymentType: {
        type: String,
        enum: ["Free", "Token"],
      },

      token: {
        tokenType: {
          type: String,
          enum: ["Percentage", "Fixed"],
        },

        value: {
          type: Number,
          min: 0,
        },
      },
    },
    availabilitySettings: {
      weeklyAvailability: {
        type: [String],
        enum: [
          "Monday",
          "Tuesday",
          "Wednesday",
          "Thursday",
          "Friday",
          "Saturday",
          "Sunday",
        ],
        default: [],
      },

      repeatType: {
        type: String,
        enum: ["30 DAYS", "3 MONTHS", "CUSTOM"],
      },

      customDateRange: {
        startDate: Date,
        endDate: Date,
      },

      workMode: {
        type: String,
        enum: ["FULL_DAY", "TIME_SLOTS"],
        default: "FULL_DAY",
      },

      timeSlots: [
        {
          startTime: String, // "10:00 AM"
          endTime: String,   // "02:00 PM"
        },
      ],
    },
    paymentMilestones: {
      milestones: [
        {
          title: {
            type: String,
            required: true,
          },
          percentage: {
            type: Number,
            required: true,
            min: 0,
            max: 100,
          },
          // FREE TEXT, kept as-is for backward compatibility: every
          // existing package stores its timing here as a phrase ("2 days
          // before the event", "On the event day"), and vendor UIs still
          // post it. Parsed at quote time by utils/milestoneDueDate.js.
          dueDays: {
            type: String,
          },

          // STRUCTURED timing (added 2026-09-25) — the unambiguous form of
          // the same thing. dueDays is unvalidated free text, so a vendor
          // writing a phrasing the parser doesn't recognise silently gets
          // no due date at all; these two fields remove the guesswork
          // whenever the UI sends them.
          //
          // dueOffsetDays is a magnitude in days, always >= 0; the
          // direction lives in dueOffsetFrom:
          //   { dueOffsetFrom: "BeforeEvent", dueOffsetDays: 2 }  -> event - 2
          //   { dueOffsetFrom: "AfterEvent",  dueOffsetDays: 1 }  -> event + 1
          //   { dueOffsetFrom: "OnEvent" }                        -> event date
          //   { dueOffsetFrom: "OnBooking" }                      -> booking date
          // OnEvent/OnBooking ignore dueOffsetDays entirely.
          //
          // When present these WIN over dueDays; when absent the free-text
          // parser runs exactly as before, so nothing already saved changes
          // behaviour. See computeMilestoneDueDate for that precedence.
          dueOffsetFrom: {
            type: String,
            enum: ["BeforeEvent", "AfterEvent", "OnEvent", "OnBooking"],
            default: null,
          },
          dueOffsetDays: {
            type: Number,
            min: 0,
            default: null,
            // BeforeEvent/AfterEvent are meaningless without a magnitude,
            // and silently resolving them to "0 days" would quietly make a
            // milestone due on the event date the vendor did not choose.
            // OnEvent/OnBooking ignore this field, so they never require it.
            validate: {
              validator: function requiresDaysForOffsetDirections(value) {
                const from = this.dueOffsetFrom;
                if (from !== "BeforeEvent" && from !== "AfterEvent") return true;
                return value != null && Number.isFinite(Number(value));
              },
              message: "dueOffsetDays is required when dueOffsetFrom is BeforeEvent or AfterEvent",
            },
          },
        },
      ],
    },
    bookingCapacity: {
      dailyCapacity: {
        type: Number,
        default: 1,
      },
      simultaneousBookings: {
        type: Number,
        default: 1,
      }
    },
    availabilityCalendar: [
      {
        date: { type: Date },
        status: { type: String, enum: ["Available", "Blocked", "Booked"] },
      },
    ],
    // Groups the variants of one logical package. Every variant is its own
    // document; siblings are tied together by sharing this id rather than by
    // matching on the (mutable, user-typed) step1_eventAndCrew.packageName.
    packageGroupId: {
      type: String,
      required: true,
      default: () => generateISTId("PKG_GRP"),
      index: true,
    },
    variantType: {
      type: String,
      default: "Premium",
    },
    completedSteps: [{ type: Number }],

    // -- Step 1: Event & Crew (Mostly Shared) --
    step1_eventAndCrew: {
      packageName: { type: String, required: true },
      eventCategories: [{ type: String }],
      poc: { type: String },
      duration: {
        minHours: { type: Number },
        maxHours: { type: Number },
      },
      crewSize: {
        minPeople: { type: Number },
        maxPeople: { type: Number },
        roles: [{ type: String }],
      },
      capacity: {
        minGuests: { type: Number },
        maxGuests: { type: Number },
      },
      venueNeeds: {
        power: { type: Boolean, default: false },
        ac: { type: Boolean, default: false },
        stage: { type: Boolean, default: false },
        lighting: { type: Boolean, default: false },
        security: { type: Boolean, default: false },
        // Free-form venue requirements the vendor picks or types. This is what
        // the app sends; the flags above cover only the original five, and
        // `venueNeedsList` below is the older sibling field, kept for packages
        // saved before the list moved inside `venueNeeds`.
        requirements: [{ type: String }],
        customText: { type: String },
      },
      venueNeedsList: [{ type: String }],
      tastingSession: { type: Boolean, default: false },
      tastingSessionCost: { type: Number },
      // Makeup Artist specific
      durationPerPerson: { type: Number },
      durationOfSetup: { type: Number },
      atHomeService: { type: Boolean, default: false },
      trialOffered: { type: Boolean, default: false },
      trialCost: { type: Number },
      parallelServicingPossible: { type: Boolean, default: false },
      // DJ Artist specific
      audienceCapacity: {
        min: { type: Number },
        max: { type: Number },
      },
      performers: {
        count: { type: Number },
        performingArtists: [
          {
            name: { type: String },
            size: { type: Number },
          },
        ],
      },
      supportingCrew: { type: Number },
      visitingIncluded: { type: Boolean, default: false },
      experience: { type: String },
      // PAV specific
      crewBreakdown: {
        photographers: { type: Number, default: 0 },
        videographers: { type: Number, default: 0 },
        otherAssistants: { type: Number, default: 0 },
        otherRoles: { type: String, trim: true },
        editors: { type: Number, default: 0 },
      },
    },

    // -- Step 3: Policies & Charges (Mostly Shared) --
    step3_policiesAndCharges: {
      teamAndEquipment: {
        price: { type: Number },
        billingUnit: { type: String },
      },
      overtimeCharges: {
        price: { type: Number },
        billingUnit: { type: String },
      },
      packagePricing: {
        price: { type: Number },
        billingUnit: { type: String },
        noOfPeople: { type: String },
        // Pre-discount price — added 2026-09-01 for the PDP variants
        // section's strikethrough pricing (e.g. "₹46,000 ₹42,000"), per the
        // frontend team's own spec. Only meaningful when it's greater than
        // `price` above (a real discount in effect); left null otherwise.
        // The vendor's package-creation form is expected to only populate
        // this when actually offering a discount — updatePackageStep
        // already writes step3_policiesAndCharges.* generically from
        // whatever the form sends, so no controller change was needed for
        // vendors to start setting this once their form adds a field for
        // it. Nothing here enforces originalPrice > price — a vendor
        // entering a strikethrough lower than the real price is a
        // data-entry mistake, not something to silently coerce or reject.
        originalPrice: { type: Number, default: null },
      },
      // Whether the quoted prices are inclusive of GST.
      gstInclusive: { type: Boolean, default: false },
      // GST rate as a whole-number percentage (e.g. 5 or 18).
      gstRatePercent: { type: Number },
      // Policies and other documents (template / uploaded files / written text).
      cancellationPolicy: policySchema,
      lastMinutePolicy: policySchema,
      generalPolicies: [policySchema],
      policyProfile: { type: PackagePolicyProfileSchema, default: null },
      lastMinuteChargesDocUrl: { type: String },
      lastMinuteChargesDescription: { type: String },
      guestTiers: [
        {
          maxGuests: { type: Number },
          price: { type: Number },
        },
      ],
      dynamicPricing: {
        weekends: {
          enabled: { type: Boolean, default: false },
          price: { type: Number },
          percentage: { type: Number },
        },
        weddingSeason: {
          enabled: { type: Boolean, default: false },
          price: { type: Number },
          percentage: { type: Number },
        },
        festivals: {
          enabled: { type: Boolean, default: false },
          percentage: { type: Number },
          details: { type: mongoose.Schema.Types.Mixed },
        },
        customDates: {
          enabled: { type: Boolean, default: false },
          price: { type: Number },
          percentage: { type: Number },
          startDate: { type: String },
          endDate: { type: String },
        },
      },
      policiesDocUrl: { type: String },
      cancellationDocUrl: { type: String },
      // PAV Specific
      dateRangeDynamicPricing: [
        {
          fromDate: { type: Date },
          toDate: { type: Date },
          price: { type: Number },
        },
      ],
    },

    // -- Step 4: Sample Media (Shared) --
    step4_sampleMedia: {
      media: [
        {
          url: { type: String },
          type: { type: String, enum: ["image", "video"] },
          fileName: { type: String },
          size: { type: Number },
        },
      ],
      socialMediaLinks: {
        youtube: { type: String },
        instagram: { type: String },
        spotify: { type: String },
        facebook: { type: String },
        twitter: { type: String },
        other: { type: String },
      },
    },
    // The review the EM is building, and once raised, the fixes the vendor has
    // to clear. Each raised action is also appended to reviewHistory, so the
    // audit trail survives a resubmit.
    emAction: { type: EmActionSchema, default: null },

    submission: {
      count: { type: Number, default: 0 },
      submittedAt: { type: Date, default: null },
      lastDecisionAt: { type: Date, default: null },
    },

    reviewHistory: { type: [PackageReviewEventSchema], default: [] },

    assignedEmId: { type: String, default: null },
    assignedEmName: { type: String, default: null },

    // Commercial Engine inputs + publication baseline (PRD §6, §13) — see
    // models/schemas/commercialSchemas.js and services/commercial/.
    // select:false — holds B2B, verified B2C, market benchmark and category,
    // which customers must never see; every package read that is sent to a
    // customer stays clean by default. Engine code selects "+commercial".
    commercial: { type: PackageCommercialSchema, default: () => ({}), select: false },
    deletedAt: { type: Date, default: null },
  },
  packageOptions
);

function stampDeletedAtOnUpdate() {
  const update = this.getUpdate();
  if (!update || Array.isArray(update)) return;
  const status = update.$set?.packageStatus ?? update.packageStatus;
  if (status === undefined) return;
  update.$set = {
    ...update.$set,
    deletedAt: status === "Deleted" ? new Date() : null,
  };
}

PackageSchema.pre(
  ["findOneAndUpdate", "updateOne", "updateMany"],
  stampDeletedAtOnUpdate
);

PackageSchema.pre("save", function () {
  if (this.isModified("packageStatus")) {
    this.deletedAt = this.packageStatus === "Deleted" ? new Date() : null;
  }
});

// Loading every variant of one logical package (the common read).
PackageSchema.index({ packageGroupId: 1, variantType: 1 });
// Listing a vendor's packages, optionally filtered by status.
PackageSchema.index({ vendorId: 1, packageStatus: 1 });
PackageSchema.index({ packageStatus: 1, deletedAt: 1 });

const Package = mongoose.model("Package", PackageSchema);

export default Package;
