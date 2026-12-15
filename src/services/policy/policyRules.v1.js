/**
 * V2 CANCELLATION, LMC, COMMITMENT, FULFILMENT & FAILURE/REPLACEMENT RULES — v1
 *
 * All rates, thresholds, F/M/S matrices, LMC clamps, C0-C5 & milestone copy,
 * P25/P50/P75 service profile seeds, and band failure/replacement ceilings live
 * here as pure configuration (attached to RULES_V1.v2Policy and persisted inside
 * CommercialRuleSet.rules).
 */

export const POLICY_RULES_V1 = {
  version: "POL-1.0",

  fmsClasses: {
    F: {
      code: "F",
      name: "Flexible",
      shortDesc: "Reusable inventory / easily resold scope",
      description:
        "Appropriate for modular catalogue packages, non-perishable rental units, standard AV equipment, and easily re-assignable bookings.",
    },
    M: {
      code: "M",
      name: "Moderate",
      shortDesc: "Reserved calendar slot / moderate prep or manpower",
      description:
        "Appropriate for dedicated crew/date blocks, partial pre-event preparation, standard setup decor, and scheduled staffing.",
    },
    S: {
      code: "S",
      name: "Strict",
      shortDesc: "Bespoke, perishable, exclusive or highly time-sensitive",
      description:
        "Appropriate for custom-fabricated themes, fresh florals, perishable catering raw materials, exclusive headline artists, or peak venue blocks.",
    },
  },

  // Customer service cancellation matrix on AffectedValue (never applied to Eventory fee).
  // R5 represents execution started/completed: policy baseline equals R4 while
  // CommitmentFloor (including ExecutedValue) can reach 100% of AffectedValue.
  fmsMatrix: {
    F: { R0: 0.0, R1: 0.05, R2: 0.1, R3: 0.25, R4: 0.5, R5: 0.5 },
    M: { R0: 0.05, R1: 0.1, R2: 0.2, R3: 0.4, R4: 0.7, R5: 0.7 },
    S: { R0: 0.1, R1: 0.2, R2: 0.35, R3: 0.6, R4: 0.9, R5: 0.9 },
  },

  rebookability: {
    r4CutoffHours: 24,
    zones: [
      { code: "R0", label: "Early (High Rebookability)", rule: "daysRemaining >= P75" },
      { code: "R1", label: "Normal (Moderate-High Rebookability)", rule: "P50 <= daysRemaining < P75" },
      { code: "R2", label: "Compressed (Moderate-Low Rebookability)", rule: "P25 <= daysRemaining < P50" },
      { code: "R3", label: "Urgent (Low Rebookability)", rule: "daysRemaining < P25 and hoursRemaining > r4CutoffHours" },
      { code: "R4", label: "Very Late / Event-Eve Pre-Execution", rule: "hoursRemaining <= r4CutoffHours before execution starts" },
      { code: "R5", label: "Execution Started / Completed", rule: "Commitment C4/C5 active — actual earned/committed economics up to 100%" },
    ],
  },

  // Confirmed business override: 75% Vendor / 25% Eventory on residual above verified CommitmentFloor.
  residualSplit: {
    vendorShare: 0.75,
    eventoryShare: 0.25,
  },

  // Separate Eventory Service Fee retention rates (do NOT apply F/M/S rates to service fee).
  serviceFeeRetention: {
    unconfirmedVendor: 0.0,
    R0: 0.5,
    R1: 0.5,
    R2: 0.75,
    R3: 1.0,
    R4: 1.0,
    R5: 1.0,
    acceptedLmcRetention: 1.0,
  },

  // Eligible customer changes inside the Free Change Window waive internal LMC modifier.
  freeChangeWindow: {
    eligibleZones: ["R0"],
    fallbackMinDaysBeforeEvent: null, // null => rely on service profile P75 (R0); overridden if >= freeChangeWindowDays
    allowConfirmedVendorFreeChangesOnly: false,
  },

  lmc: {
    urgencyCutoffsDays: {
      U0MinDaysExclusive: 7, // > 7 days -> U0 (when service_ready_by unaffected)
      U1MinDaysInclusive: 4, // 4..7 days -> U1
      U2MinHoursExclusive: 24, // > 24h and < 4 days (1..3 days) -> U2
      // <= 24h, same day, or service_ready_by affected -> U3
    },
    matrix: {
      U0: { D0: "NONE", D1: "SIMPLE", D2: "COORDINATED", D3: "COMPLEX" },
      U1: { D0: "SIMPLE", D1: "SIMPLE", D2: "COORDINATED", D3: "COMPLEX" },
      U2: { D0: "COORDINATED", D1: "COORDINATED", D2: "COMPLEX", D3: "CRITICAL" },
      U3: { D0: "COMPLEX", D1: "COMPLEX", D2: "CRITICAL", D3: "CRITICAL" },
    },
    classes: {
      NONE: { code: "NONE", label: "Standard Change (No LMC Modifier)", rate: 0, min: 0, max: 0 },
      SIMPLE: { code: "SIMPLE", label: "Simple Change", rate: 0.005, min: 100, max: 300 },
      COORDINATED: { code: "COORDINATED", label: "Coordinated Change", rate: 0.01, min: 300, max: 750 },
      COMPLEX: { code: "COMPLEX", label: "Complex Change", rate: 0.015, min: 500, max: 1500 },
      CRITICAL: { code: "CRITICAL", label: "Critical Change", rate: 0.02, min: 750, max: 2500 },
    },
    maxPctOfAffectedValue: 0.1,
    customerFacingNote:
      "LMC adjustment is rolled internally into the consolidated Eventory Service Fee and never billed as a separate convenience line item.",
  },

  failureAndReplacement: {
    severityMultipliers: {
      S1: 0.25,
      S2: 0.5,
      S3: 1.0,
      S4: 1.0,
    },
    severityDescriptions: {
      S1: "Minor failure / delay recovered before readiness with minimal scope impact (25% of failure ceiling).",
      S2: "Material defect, delay past readiness grace, or partial unrecovered variance without full replacement (50% of failure ceiling).",
      S3: "Severe failure requiring vendor replacement or losing primary event scope (100% of failure ceiling).",
      S4: "Confirmed no-show, abandonment, or safety/fraud critical breach (100% automatic; approved emergency waiver only).",
    },
    severityThresholds: {
      readyBreachGraceMinutes: 30,
      materialScopePct: 0.15,
      severeScopePct: 0.5,
      noShowHoursBeforeEvent: 2,
    },
    bandCeilings: {
      MICRO: { failurePct: 0.2, failureCap: 750, protectPct: 0.25, protectCap: 1000 },
      ENTRY: { failurePct: 0.2, failureCap: 1500, protectPct: 0.25, protectCap: 2000 },
      CORE: { failurePct: 0.25, failureCap: 2500, protectPct: 0.25, protectCap: 3000 },
      GROWTH: { failurePct: 0.25, failureCap: 3500, protectPct: 0.25, protectCap: 4000 },
      PREMIUM: { failurePct: 0.25, failureCap: 5000, protectPct: 0.25, protectCap: 5000 },
      HIGH: { failurePct: 0.25, failureCap: 6000, protectPct: 0.25, protectCap: 6000 },
      LARGE: { failurePct: 0.25, failureCap: 7500, protectPct: 0.2, protectCap: 7500 },
      ENTERPRISE: { failurePct: 0.2, failureCap: 15000, protectPct: 0.15, protectCap: 15000 },
    },
  },

  // Initial seed service profiles until calibrated via DB / CSV Percentile Analyzer
  serviceProfiles: {
    decorator_standard: {
      key: "decorator_standard",
      label: "Standard Decoration",
      vendorType: "Decorator",
      defaultFms: "M",
      p25Days: 1,
      p50Days: 3,
      p75Days: 5,
      sampleSize: 0,
      source: "SEED",
      lastCalibratedAt: null,
    },
    decorator_custom: {
      key: "decorator_custom",
      label: "Custom / Bespoke Decoration",
      vendorType: "Decorator",
      defaultFms: "S",
      p25Days: 3,
      p50Days: 7,
      p75Days: 14,
      sampleSize: 0,
      source: "SEED",
      lastCalibratedAt: null,
    },
    caterer_standard: {
      key: "caterer_standard",
      label: "Standard Catering",
      vendorType: "Caterer",
      defaultFms: "M",
      p25Days: 3,
      p50Days: 7,
      p75Days: 14,
      sampleSize: 0,
      source: "SEED",
      lastCalibratedAt: null,
    },
    caterer_bespoke: {
      key: "caterer_bespoke",
      label: "Custom / Perishable Menu Catering",
      vendorType: "Caterer",
      defaultFms: "S",
      p25Days: 5,
      p50Days: 10,
      p75Days: 21,
      sampleSize: 0,
      source: "SEED",
      lastCalibratedAt: null,
    },
    pav_standard: {
      key: "pav_standard",
      label: "Production / AV / Photography & Lighting",
      vendorType: "PAV",
      defaultFms: "F",
      p25Days: 3,
      p50Days: 7,
      p75Days: 14,
      sampleSize: 0,
      source: "SEED",
      lastCalibratedAt: null,
    },
    dj_artist: {
      key: "dj_artist",
      label: "DJ / Live Performing Artist",
      vendorType: "DJArtist",
      defaultFms: "M",
      p25Days: 5,
      p50Days: 14,
      p75Days: 30,
      sampleSize: 0,
      source: "SEED",
      lastCalibratedAt: null,
    },
    makeup_artist: {
      key: "makeup_artist",
      label: "Makeup & Styling Artist",
      vendorType: "MakeupArtist",
      defaultFms: "S",
      p25Days: 7,
      p50Days: 15,
      p75Days: 30,
      sampleSize: 0,
      source: "SEED",
      lastCalibratedAt: null,
    },
    venue_provider: {
      key: "venue_provider",
      label: "Venue / Banquet Hall",
      vendorType: "VenueProvider",
      defaultFms: "S",
      p25Days: 10,
      p50Days: 25,
      p75Days: 60,
      sampleSize: 0,
      source: "SEED",
      lastCalibratedAt: null,
    },
    photographer_wedding: {
      key: "photographer_wedding",
      label: "Wedding Photography (Reference Profile)",
      vendorType: "PAV",
      defaultFms: "S",
      p25Days: 90,
      p50Days: 180,
      p75Days: 240,
      sampleSize: 0,
      source: "SEED",
      lastCalibratedAt: null,
    },
    props_rental: {
      key: "props_rental",
      label: "Reusable Props & Rentals",
      vendorType: "Decorator",
      defaultFms: "F",
      p25Days: 1,
      p50Days: 3,
      p75Days: 7,
      sampleSize: 0,
      source: "SEED",
      lastCalibratedAt: null,
    },
  },

  defaultProfileByVendorType: {
    Decorator: "decorator_standard",
    Caterer: "caterer_standard",
    PAV: "pav_standard",
    DJArtist: "dj_artist",
    MakeupArtist: "makeup_artist",
    VenueProvider: "venue_provider",
    Photographer: "photographer_wedding",
    PropsRental: "props_rental",
  },

  // C0-C5 internal commitment meanings by vendor type
  commitmentStagesByVendorType: {
    VenueProvider: {
      C0: "Booking request / slot soft-held pending confirmation",
      C1: "Date & event hall slot exclusively blocked",
      C2: "Floor plan, capacity & utility/power brief signed off",
      C3: "Exclusive hall lock + housekeeping & utilities allocated",
      C4: "Venue handover open & event running",
      C5: "Event concluded & venue premises cleared",
    },
    Decorator: {
      C0: "Package accepted; scope open for detailing",
      C1: "Date & installation crew calendar blocked",
      C2: "Custom theme fabrication or non-stock orders placed",
      C3: "Fresh florals/perishables procured or setup truck loaded",
      C4: "On-site rigging, florals, or backdrop installation started",
      C5: "Installation completed and post-event teardown wrapped",
    },
    Caterer: {
      C0: "Menu package accepted; final guest count pending",
      C1: "Kitchen production slot & staffing headcount reserved",
      C2: "Menu & guest count locked; culinary team scheduled",
      C3: "Raw perishable ingredients procured or mise-en-place started",
      C4: "Live cooking, buffet staging, or food service started",
      C5: "Meal service completed and service ware cleared",
    },
    PAV: {
      C0: "Technical package accepted; rider/layout pending",
      C1: "AV, lighting & rigging hardware inventory blocked",
      C2: "Patch list, power load & truss plan confirmed",
      C3: "Equipment tested, flight-cased & crew dispatched",
      C4: "Load-in, staging, sound/light check or show live",
      C5: "Event finished and AV equipment struck/packed",
    },
    DJArtist: {
      C0: "Performance booking received; rider confirmation pending",
      C1: "Artist calendar exclusively blocked (competing dates declined)",
      C2: "Technical rider, travel & cue sheet confirmed",
      C3: "Travel ticketed / console rig packed / exclusive performance lock",
      C4: "Load-in, soundcheck, or live performance underway",
      C5: "Performance concluded & artist console packed",
    },
    MakeupArtist: {
      C0: "Look booking accepted; schedule/preferences pending",
      C1: "Lead artist & assistant slot blocked exclusively",
      C2: "Look trial / shade kit / venue schedule confirmed",
      C3: "Consumables prepped & artist dispatched for booking",
      C4: "Makeup application, hair styling, or draping started",
      C5: "All scheduled looks & touch-ups completed",
    },
    Photographer: {
      C0: "Shoot coverage requested",
      C1: "Lead photographer & crew calendar blocked",
      C2: "Shot list & itinerary confirmed",
      C3: "Camera gear prepped, batteries/cards staged & crew assigned",
      C4: "On-site event coverage started",
      C5: "Event shoot wrapped & raw media backed up",
    },
    PropsRental: {
      C0: "Rental manifest requested",
      C1: "Inventory items reserved from warehouse stock",
      C2: "Rental manifest & delivery window locked",
      C3: "Props pulled, wrapped & loaded for dispatch",
      C4: "Props delivered / handed over at venue",
      C5: "Props returned and checked back into inventory",
    },
  },

  // Fulfilment milestones (Before Event + On Event Day) decoupled from C0-C5
  fulfilmentMilestones: [
    { key: "BOOKING_CONFIRMED", phase: "BEFORE_EVENT", order: 1, label: "Booking Confirmed", defaultPrompt: "Confirm booking and reserve event slot", legacyField: null },
    { key: "SCOPE_LOCKED", phase: "BEFORE_EVENT", order: 2, label: "Scope Locked", defaultPrompt: "Lock final specifications, menu, or technical brief", legacyField: null },
    { key: "PREPARATION_STARTED", phase: "BEFORE_EVENT", order: 3, label: "Preparation Started", defaultPrompt: "Confirm procurement, kitchen prep, or hardware staging started", legacyField: null },
    { key: "DISPATCHED", phase: "EVENT_DAY", order: 4, label: "Team Dispatched", defaultPrompt: "Mark team / vehicle dispatched to venue", legacyField: null },
    { key: "ARRIVED", phase: "EVENT_DAY", order: 5, label: "Arrived at Venue", defaultPrompt: "Check in upon arrival at venue", legacyField: "checkedInAt" },
    { key: "ON_SITE_HANDOVER", phase: "EVENT_DAY", order: 6, label: "Site Handover Done", defaultPrompt: "Confirm venue access, power, or kitchen handover received", legacyField: null },
    { key: "EXECUTION_STARTED", phase: "EVENT_DAY", order: 7, label: "Execution Started", defaultPrompt: "Start on-site setup, cooking, soundcheck, or service", legacyField: null, triggersCommitment: "C4" },
    { key: "SERVICE_READY", phase: "EVENT_DAY", order: 8, label: "Service Ready", defaultPrompt: "Mark setup / service ready for customer inspection", legacyField: "setupCompletedAt" },
    { key: "CUSTOMER_READY_CONFIRMED", phase: "EVENT_DAY", order: 9, label: "Customer Confirmed Ready", defaultPrompt: "Confirm customer inspected and approved readiness", legacyField: null },
    { key: "SERVICE_COMPLETED", phase: "EVENT_DAY", order: 10, label: "Service Completed", defaultPrompt: "Mark main event service delivered", legacyField: null, triggersCommitment: "C5" },
    { key: "TEARDOWN_STARTED", phase: "EVENT_DAY", order: 11, label: "Teardown Started", defaultPrompt: "Start pack-down / strike", legacyField: null },
    { key: "TEARDOWN_COMPLETED", phase: "EVENT_DAY", order: 12, label: "Teardown Completed", defaultPrompt: "Complete teardown and clear venue", legacyField: "teardownCompletedAt" },
  ],
};

export default POLICY_RULES_V1;
