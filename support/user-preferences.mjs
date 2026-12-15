/**
 * Durable user-preferences and a funder shortlist.
 * Storage and retrieval are separate from the model's conversation history.
 */
import Ajv from "ajv/dist/2020.js";
import { isDeepStrictEqual } from "node:util";
import { HarnessError } from "../agent/pi-mini.mjs";
import { RESOURCE_LIMITS_FOR_HARNESS_TESTING } from "./limits.mjs";

const funderRecordSchema = {
  type: "object",
  required: [
    "id", "kind", "upstreamId", "title", "canonicalUrl", "retrievedAt",
    "evidenceLevel", "lane", "focus", "regions", "awardRange", "deadline",
    "effort", "eligibility", "summary",
  ],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 128 },
    kind: { const: "funder" },
    upstreamId: { type: "string", pattern: "^[a-z0-9-]+$", maxLength: 80 },
    title: { type: "string", minLength: 1, maxLength: 200 },
    canonicalUrl: { type: "string", minLength: 1, maxLength: 2048 },
    retrievedAt: { type: "string", maxLength: 80 },
    // "sample" marks placeholder data; "curated" means a person verified it.
    evidenceLevel: { enum: ["sample", "curated"] },
    lane: { enum: ["nonprofit", "startup"] },
    focus: { type: "array", maxItems: 12, items: { type: "string", minLength: 1, maxLength: 40 } },
    regions: { type: "array", maxItems: 12, items: { type: "string", minLength: 1, maxLength: 40 } },
    awardRange: { type: "string", maxLength: 200 },
    deadline: { type: "string", maxLength: 200 },
    effort: { enum: ["low", "medium", "high"] },
    eligibility: { type: "string", maxLength: 500 },
    summary: { type: "string", maxLength: 600 },
    // Structured fields (v2). Optional here so shortlists saved before v2
    // still load; support/funders.mjs requires them for the bundled dataset.
    amountMin: { type: ["integer", "null"], minimum: 0 },
    amountMax: { type: ["integer", "null"], minimum: 0 },
    cycle: { enum: ["rolling", "annual", "multiple", "by-invitation", "unknown"] },
    deadlines: {
      type: "array",
      maxItems: 12,
      items: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    },
    dilutive: { type: ["boolean", "null"] },
    requirements: {
      type: "object",
      additionalProperties: false,
      properties: {
        orgTypes: {
          type: "array",
          maxItems: 8,
          items: {
            enum: [
              "nonprofit-501c3", "fiscally-sponsored", "school", "library",
              "government", "faith-based", "for-profit", "individual",
            ],
          },
        },
        minYearsOperating: { type: "number", minimum: 0 },
        minAnnualBudget: { type: "integer", minimum: 0 },
        maxAnnualBudget: { type: "integer", minimum: 0 },
        stages: {
          type: "array",
          maxItems: 5,
          items: { enum: ["idea", "prototype", "revenue", "seed", "series-a-plus"] },
        },
        affiliation: { type: "string", maxLength: 40 },
        maxFounderAge: { type: "integer", minimum: 0 },
      },
    },
  },
};
const validateUserPreferencesValue = new Ajv({ strict: false }).compile({
  type: "object",
  required: ["version", "preferences", "entries"],
  additionalProperties: false,
  properties: {
    version: { const: "funding-memory.v1" },
    preferences: {
      type: "object",
      required: ["topic"],
      additionalProperties: false,
      properties: { topic: { type: "string", maxLength: 256 } },
    },
    entries: {
      type: "array",
      maxItems: RESOURCE_LIMITS_FOR_HARNESS_TESTING.userPreferencesEntries,
      items: funderRecordSchema,
    },
  },
});
const validateFunderRecord = new Ajv({ strict: false }).compile(
  funderRecordSchema,
);

/** Accept only complete funder records. A URL is a citation, never a fetch command. */
export function requireFunderRecord(record) {
  if (!validateFunderRecord(record))
    throw new HarnessError(
      "FUNDER_RECORD",
      "The funder dataset returned an invalid record.",
    );
  let url;
  try {
    url = new URL(record.canonicalUrl);
  } catch {
    throw new HarnessError("FUNDER_LINK", "The funder dataset returned an invalid citation.");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    !Number.isFinite(Date.parse(record.retrievedAt))
  )
    throw new HarnessError("FUNDER_LINK", "The funder dataset returned an unsupported citation.");
  return structuredClone(record);
}

export const emptyUserPreferences = () => ({
  version: "funding-memory.v1",
  preferences: { topic: "" },
  entries: [],
});

function checkedValue(value) {
  if (!validateUserPreferencesValue(value))
    throw new HarnessError(
      "USER_PREFERENCES_SCHEMA",
      "The saved user-preferences have an unsupported shape. Existing data was retained.",
    );
  const ids = new Set();
  for (const record of value.entries) {
    requireFunderRecord(record);
    if (ids.has(record.id))
      throw new HarnessError(
        "USER_PREFERENCES_SCHEMA",
        "Saved funder identities repeat.",
      );
    ids.add(record.id);
  }
  return structuredClone(value);
}

/** Conditional saves protect changes made by another view or visit. */
export function createUserPreferences(workshop, publishUserPreferencesState) {
  let savedUserPreferencesValue = emptyUserPreferences(),
    savedUserPreferencesEtag = null,
    userPreferencesLoaded = false,
    pendingUserPreferencesValue = null;

  function publish(status = "saved", error = null) {
    publishUserPreferencesState({
      value: structuredClone(savedUserPreferencesValue),
      etag: savedUserPreferencesEtag,
      loaded: userPreferencesLoaded,
      status,
      error,
      pending: pendingUserPreferencesValue
        ? structuredClone(pendingUserPreferencesValue)
        : null,
    });
  }

  async function load(signal) {
    try {
      const object = await workshop.loadUserPreferences(signal);
      savedUserPreferencesValue = object
        ? checkedValue(object.value)
        : emptyUserPreferences();
      savedUserPreferencesEtag = object?.etag ?? null;
      if (
        pendingUserPreferencesValue &&
        isDeepStrictEqual(
          savedUserPreferencesValue,
          pendingUserPreferencesValue,
        )
      )
        pendingUserPreferencesValue = null;
      userPreferencesLoaded = true;
      publish(object ? "saved" : "empty");
      return structuredClone(savedUserPreferencesValue);
    } catch (error) {
      publish("unavailable", workshop.cleanError(error));
      throw error;
    }
  }

  function propose(toolName, args, evidence) {
    if (!userPreferencesLoaded)
      throw new HarnessError(
        "USER_PREFERENCES_UNAVAILABLE",
        "Reload the user-preferences before saving.",
      );
    const proposedUserPreferencesValue = structuredClone(
      savedUserPreferencesValue,
    );
    let userPreferencesChangeSummary;
    if (toolName === "remember_profile") {
      proposedUserPreferencesValue.preferences.topic = args.topic;
      userPreferencesChangeSummary = `Remember profile: ${args.topic || "(empty)"}`;
    } else if (toolName === "save_shortlist") {
      const known = new Map(
        [...savedUserPreferencesValue.entries, ...evidence.values()].map(
          (record) => [record.id, record],
        ),
      );
      const additions = args.sourceIds.map((id) => {
        const source = known.get(id);
        if (!source)
          throw new HarnessError(
            "UNKNOWN_SOURCE",
            "Save only observed funder IDs.",
          );
        return requireFunderRecord(source);
      });
      const combined = new Map(
        proposedUserPreferencesValue.entries.map((record) => [
          record.id,
          record,
        ]),
      );
      for (const record of additions) combined.set(record.id, record);
      proposedUserPreferencesValue.entries = [...combined.values()];
      userPreferencesChangeSummary = `Save ${additions.length} funder${additions.length === 1 ? "" : "s"} to the shortlist.`;
    } else
      throw new HarnessError(
        "UNKNOWN_WRITE",
        "This user-preferences action is unavailable.",
      );
    checkedValue(proposedUserPreferencesValue);
    return {
      toolName,
      args: structuredClone(args),
      value: proposedUserPreferencesValue,
      etag: savedUserPreferencesEtag,
      summary: userPreferencesChangeSummary,
    };
  }

  async function commit(proposal, signal) {
    if (proposal.etag !== savedUserPreferencesEtag)
      throw new HarnessError(
        "STORAGE_CONFLICT",
        "The user-preferences changed after approval.",
      );
    pendingUserPreferencesValue = structuredClone(proposal.value);
    publish("saving");
    try {
      const object = await workshop.saveUserPreferences(
        proposal.value,
        proposal.etag,
        signal,
      );
      savedUserPreferencesValue = checkedValue(object.value);
      savedUserPreferencesEtag = object.etag;
      pendingUserPreferencesValue = null;
      publish();
      return {
        saved: true,
        entries: savedUserPreferencesValue.entries.length,
        preferences: savedUserPreferencesValue.preferences,
      };
    } catch (error) {
      publish("save failed", workshop.cleanError(error));
      throw error;
    }
  }

  return {
    load,
    propose,
    commit,
    get value() {
      return structuredClone(savedUserPreferencesValue);
    },
    get etag() {
      return savedUserPreferencesEtag;
    },
    get loaded() {
      return userPreferencesLoaded;
    },
  };
}
