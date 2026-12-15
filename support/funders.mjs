/**
 * The funder source. A real MCP client and server exchange protocol messages
 * in process, but the data is a bundled file: no network request is made.
 * Every record in support/funders.json was checked on its source page.
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import Ajv from "ajv";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { HarnessError } from "../agent/pi-mini.mjs";
import { observeMcp } from "../agent/workshop.mjs";
import { requireFunderRecord } from "./user-preferences.mjs";
import {
  ORG_TYPES,
  STAGES,
  checkEligibility,
  funderTiming,
  keywordMatches,
  normalizeRegion,
  recordText,
  todayIso,
} from "./funding-logic.mjs";

export const funderTool = {
  name: "search_funders",
  description: [
    "Search the curated funder dataset for one lane (nonprofit or startup).",
    "Keywords match whole words and common synonyms (\"after-school\" also finds \"out-of-school time\"). Use keywords [] for no keyword filter and region \"\" for any region; a state name, a code like NJ, or NYC all work, and national funders always count.",
    "Pass profile with whatever the visitor told you (organization type, years operating, annual budget, stage, affiliation, founder age): funders whose published rules exclude them are removed and listed under excluded with the reason, and unanswered rules come back as eligibility \"unclear\" so you can ask.",
    "openWithinDays keeps only funders with a deadline in that window or rolling applications. minAmount drops funders whose published maximum is lower. ids fetches specific funders by id and ignores the other filters.",
    "Each result comes with timing (computed from today's date), eligibility, and matches: the keywords it matched, or \"broad mission\" for general funders that rank after specific matches. Records with evidenceLevel \"sample\" are placeholders, not real funders.",
  ].join(" "),
  inputSchema: {
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    properties: {
      lane: { type: "string", enum: ["nonprofit", "startup"] },
      count: { type: "integer", minimum: 1, maximum: 12 },
      keywords: {
        type: "array",
        maxItems: 5,
        items: { type: "string", minLength: 2, maxLength: 40 },
      },
      region: { type: "string", maxLength: 40 },
      profile: {
        type: "object",
        additionalProperties: false,
        properties: {
          orgType: { type: "string", enum: [...ORG_TYPES] },
          yearsOperating: { type: "number", minimum: 0, maximum: 200 },
          annualBudget: { type: "integer", minimum: 0 },
          stage: { type: "string", enum: [...STAGES] },
          affiliation: { type: "string", maxLength: 40 },
          founderAge: { type: "integer", minimum: 10, maximum: 120 },
        },
      },
      openWithinDays: { type: "integer", minimum: 1, maximum: 366 },
      minAmount: { type: "integer", minimum: 0 },
      ids: {
        type: "array",
        maxItems: 5,
        items: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
    required: ["lane", "count", "keywords", "region"],
    additionalProperties: false,
  },
};
const validArguments = new Ajv({ strict: false }).compile(
  funderTool.inputSchema,
);

const STRUCTURED_FIELDS = [
  "amountMin", "amountMax", "cycle", "deadlines", "dilutive", "requirements",
];

/** Read and check the whole dataset once. A bad entry stops the app early. */
export function loadFunders(
  file = new URL("./funders.json", import.meta.url),
) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(raw.funders) || raw.funders.length === 0)
    throw new Error("support/funders.json must contain a funders array.");
  const ids = new Set();
  return raw.funders.map((entry) => {
    const record = requireFunderRecord(entry);
    if (ids.has(record.id))
      throw new Error(
        `Duplicate funder id in support/funders.json: ${record.id}`,
      );
    const missing = STRUCTURED_FIELDS.filter((field) => !(field in record));
    if (missing.length)
      throw new Error(
        `Funder ${record.id} is missing structured fields: ${missing.join(", ")}.`,
      );
    if (
      record.amountMin != null &&
      record.amountMax != null &&
      record.amountMin > record.amountMax
    )
      throw new Error(`Funder ${record.id} has amountMin above amountMax.`);
    ids.add(record.id);
    return record;
  });
}

const withDigest = (record) => ({
  ...structuredClone(record),
  contentDigest: createHash("sha256").update(JSON.stringify(record)).digest("hex"),
});

/**
 * Narrow the dataset to candidates and say what was dropped and why. The
 * model decides which candidates fit; this function never invents or pads.
 * Order: lane, region, eligibility, deadline window, amount, then keywords.
 */
export function searchFunders(args, funders = loadFunders(), { today = todayIso() } = {}) {
  if (!validArguments(args))
    throw new HarnessError(
      "FUNDER_ARGUMENTS",
      "Use a lane, a count from 1 to 12, up to five keywords, a region, and optionally profile, openWithinDays, minAmount or ids.",
    );
  const losses = [];
  const excluded = [];
  const matchReasons = new Map();
  const profile = args.profile ?? {};
  const assess = (record) => ({
    timing: funderTiming(record, today),
    eligibility: checkEligibility(record, profile),
  });
  const finish = (picked) => {
    const records = picked.map(withDigest);
    const timing = {};
    const eligibility = {};
    for (const record of picked) {
      const view = assess(record);
      timing[record.id] = view.timing;
      eligibility[record.id] = view.eligibility;
    }
    const matches = {};
    for (const record of picked) matches[record.id] = matchReasons.get(record.id) ?? [];
    return { records, losses, excluded: excluded.slice(0, 12), timing, eligibility, matches, today };
  };

  if (args.ids?.length) {
    const picked = [];
    for (const id of args.ids) {
      const record = funders.find((item) => item.id === id);
      if (!record) losses.push({ reason: `No funder has id ${id}.` });
      else picked.push(record);
    }
    return finish(picked.slice(0, args.count));
  }

  let candidates = funders.filter((record) => record.lane === args.lane);
  const region = normalizeRegion(args.region);
  if (region) {
    // A national funder ("US") serves every region.
    const regional = candidates.filter((record) =>
      record.regions.some((item) => {
        const value = normalizeRegion(item);
        return value === region || value === "us";
      }),
    );
    if (regional.length === 0)
      losses.push({ reason: `No ${args.lane} funders cover region ${args.region}.` });
    candidates = regional;
  }

  if (args.profile) {
    candidates = candidates.filter((record) => {
      const verdict = checkEligibility(record, profile);
      if (verdict.verdict !== "ineligible") return true;
      excluded.push({ id: record.id, title: record.title, reasons: verdict.reasons });
      return false;
    });
    if (excluded.length)
      losses.push({
        reason: `${excluded.length} funder${excluded.length === 1 ? " was" : "s were"} excluded by the visitor's profile; see excluded.`,
      });
  }

  if (args.openWithinDays) {
    const before = candidates.length;
    candidates = candidates.filter((record) => {
      const timing = funderTiming(record, today);
      return (
        timing.status === "rolling" ||
        (timing.status === "upcoming" && timing.daysUntil <= args.openWithinDays)
      );
    });
    if (before > candidates.length)
      losses.push({
        reason: `${before - candidates.length} funders dropped: no deadline in the next ${args.openWithinDays} days and not rolling.`,
      });
  }

  if (args.minAmount) {
    const before = candidates.length;
    candidates = candidates.filter(
      (record) => record.amountMax == null || record.amountMax >= args.minAmount,
    );
    if (before > candidates.length)
      losses.push({
        reason: `${before - candidates.length} funders dropped: published maximum below $${args.minAmount.toLocaleString("en-US")}.`,
      });
  }

  const keywords = args.keywords.map((keyword) => keyword.trim()).filter(Boolean);
  // A keyword that matches few candidates says more than one that matches
  // most of them ("child advocacy" vs "grant"), so rarer matches weigh more.
  const texts = new Map(candidates.map((record) => [record.id, recordText(record)]));
  const weight = new Map(
    keywords.map((keyword) => {
      const df = candidates.filter((record) => keywordMatches(keyword, texts.get(record.id))).length;
      return [keyword, 1 + Math.log((candidates.length + 1) / (df + 1))];
    }),
  );
  const scored = candidates.map((record) => {
    const text = texts.get(record.id);
    const matchedKeywords = keywords.filter((keyword) => keywordMatches(keyword, text));
    const hits = matchedKeywords.length;
    const fit = matchedKeywords.reduce((sum, keyword) => sum + weight.get(keyword), 0);
    // Funders with a broad mission (community foundations, general
    // accelerators) rarely list every cause, so they rank after real keyword
    // matches instead of disappearing. Their match is labelled as broad.
    const broad = record.focus.includes("broad-mission");
    const { timing, eligibility } = assess(record);
    // Keyword fit dominates; region specificity, a near deadline and a
    // confirmed eligibility only break ties.
    const score =
      fit * 10 +
      (hits === 0 && broad ? 5 : 0) +
      (region && region !== "us" &&
      record.regions.some((item) => normalizeRegion(item) === region) ? 2 : 0) +
      (timing.status === "upcoming" && timing.daysUntil <= 120 ? 1 : 0) +
      (timing.status === "rolling" ? 1 : 0) +
      (eligibility.verdict === "eligible" ? 1 : 0);
    return { record, hits, broad, score, matchedKeywords };
  });
  // With keywords, drop records that match none (unless their mission is
  // broad) instead of padding the result.
  const matched = keywords.length
    ? scored.filter((item) => item.hits > 0 || item.broad)
    : scored;
  for (const item of matched)
    matchReasons.set(
      item.record.id,
      item.hits ? item.matchedKeywords : keywords.length ? ["broad mission: funds many causes"] : [],
    );
  if (keywords.length && !matched.some((item) => item.hits > 0) && scored.length > 0)
    losses.push({ reason: "No funders matched those keywords." });
  matched.sort(
    (a, b) => b.score - a.score || a.record.title.localeCompare(b.record.title),
  );
  const picked = matched.slice(0, args.count).map(({ record }) => record);
  if (picked.length < args.count && picked.length > 0)
    losses.push({
      reason: `Only ${picked.length} curated funders match these filters.`,
    });
  return finish(picked);
}

export function createFunderSource({ fixture = false } = {}) {
  const funders = loadFunders();
  const source = fixture ? "fixture" : "funder dataset";
  const server = new Server(
    { name: fixture ? "fixture-funders" : "local-funders", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  const client = new Client({ name: "funders-client", version: "1.0.0" });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [funderTool],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (
      request.params.name !== "search_funders" ||
      !validArguments(request.params.arguments)
    )
      throw new Error("Use search_funders with its advertised arguments.");
    const result = searchFunders(request.params.arguments, funders);
    const batch = {
      schemaVersion: "funders.sources.v1",
      today: result.today,
      records: result.records,
      timing: result.timing,
      eligibility: result.eligibility,
      matches: result.matches,
      excluded: result.excluded,
      completeForRequestedScope: result.losses.length === 0,
    };
    return {
      content: [{ type: "text", text: JSON.stringify(batch) }],
      structuredContent: batch,
      _meta: { "funders.sources": { fixture, losses: result.losses } },
    };
  });
  let connected;
  async function discover(signal, observation) {
    connected ??= (async () => {
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await observeMcp(
        observation,
        { method: "initialize", transport: "in-memory", actor: "harness", source },
        () => client.connect(clientTransport),
      );
    })();
    await connected;
    const catalog = await observeMcp(
      observation,
      {
        method: "tools/list",
        transport: "in-memory",
        actor: "harness",
        source,
        request: {},
      },
      () => client.listTools({}, { signal, timeout: 5000 }),
    );
    return catalog.tools.find((tool) => tool.name === "search_funders");
  }
  return {
    discover,
    async searchFunders(args, signal, observation) {
      await discover(signal, observation);
      const request = { name: "search_funders", arguments: args };
      return observeMcp(
        observation,
        {
          method: "tools/call",
          transport: "in-memory",
          actor: "tool",
          source,
          request,
        },
        () => client.callTool(request, undefined, { signal, timeout: 30000 }),
      );
    },
    async close() {
      await connected?.catch(() => {});
      await client.close();
      await server.close();
    },
  };
}
