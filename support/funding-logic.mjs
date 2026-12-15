/**
 * Pure funding logic shared by the funder source, the evaluations and the
 * browser UI: deadline timing, award formatting, eligibility checks and
 * keyword matching. No I/O, so every rule here is unit-tested directly.
 */

export const ORG_TYPES = Object.freeze([
  "nonprofit-501c3",
  "fiscally-sponsored",
  "school",
  "library",
  "government",
  "faith-based",
  "for-profit",
  "individual",
]);
export const STAGES = Object.freeze([
  "idea",
  "prototype",
  "revenue",
  "seed",
  "series-a-plus",
]);
export const CYCLES = Object.freeze([
  "rolling",
  "annual",
  "multiple",
  "by-invitation",
  "unknown",
]);

const DAY_MS = 86400000;
const isoDate = /^\d{4}-\d{2}-\d{2}$/;

/** Today's date as YYYY-MM-DD in UTC. Pass `now` in tests. */
export function todayIso(now = new Date()) {
  return new Date(now).toISOString().slice(0, 10);
}

function daysBetween(fromIso, toIso) {
  return Math.round((Date.parse(toIso) - Date.parse(fromIso)) / DAY_MS);
}

/**
 * Where a funder's deadline stands on `today`. Deadlines are stored as
 * concrete dates plus a cycle, so "closes in 12 days" and "passed, usually
 * recurs" are computed, never typed by hand.
 */
export function funderTiming(record, today = todayIso()) {
  const cycle = CYCLES.includes(record.cycle) ? record.cycle : "unknown";
  const dates = (record.deadlines ?? []).filter((d) => isoDate.test(d)).sort();
  const next = dates.find((date) => date >= today);
  if (next) {
    const daysUntil = daysBetween(today, next);
    return {
      status: "upcoming",
      cycle,
      nextDeadline: next,
      daysUntil,
      label:
        daysUntil === 0
          ? `closes today (${next})`
          : `closes ${next} (${daysUntil} day${daysUntil === 1 ? "" : "s"})`,
    };
  }
  if (cycle === "rolling")
    return { status: "rolling", cycle, label: "rolling: apply any time" };
  if (cycle === "by-invitation")
    return {
      status: "by-invitation",
      cycle,
      label: "by invitation or open call only",
    };
  const last = dates.at(-1);
  if (last)
    return {
      status: "passed",
      cycle,
      lastDeadline: last,
      label: `last deadline ${last} passed${
        ["annual", "multiple"].includes(cycle) ? "; usually recurs" : ""
      }`,
    };
  return { status: "unknown", cycle, label: "deadline not published" };
}

const money = (value) =>
  value >= 1000000
    ? `$${(value / 1000000).toLocaleString("en-US", { maximumFractionDigits: 2 })}M`
    : `$${value.toLocaleString("en-US")}`;

/** "$10,000 to $100,000", "up to $305,000" or "amount not published". */
export function formatAmount(record) {
  const { amountMin: min = null, amountMax: max = null } = record;
  if (min != null && max != null)
    return min === max ? money(max) : `${money(min)} to ${money(max)}`;
  if (max != null) return `up to ${money(max)}`;
  if (min != null) return `from ${money(min)}`;
  return "amount not published";
}

/**
 * Compare a funder's published requirements with what the visitor told us.
 * A requirement the visitor's profile does not answer is "unclear", never
 * a silent pass: the agent should ask, not assume.
 */
export function checkEligibility(record, profile = {}) {
  const req = record.requirements ?? {};
  const fails = [];
  const unknowns = [];
  const has = (value) => value !== undefined && value !== null && value !== "";
  if (req.orgTypes?.length) {
    if (!has(profile.orgType)) unknowns.push(`must be one of: ${req.orgTypes.join(", ")}`);
    else if (!req.orgTypes.includes(profile.orgType))
      fails.push(`open to ${req.orgTypes.join(", ")}, not ${profile.orgType}`);
  }
  if (has(req.minYearsOperating)) {
    if (!has(profile.yearsOperating))
      unknowns.push(`needs at least ${req.minYearsOperating} years operating`);
    else if (profile.yearsOperating < req.minYearsOperating)
      fails.push(
        `needs at least ${req.minYearsOperating} years operating (you have ${profile.yearsOperating})`,
      );
  }
  if (has(req.minAnnualBudget)) {
    if (!has(profile.annualBudget))
      unknowns.push(`needs an annual budget of at least ${money(req.minAnnualBudget)}`);
    else if (profile.annualBudget < req.minAnnualBudget)
      fails.push(`needs an annual budget of at least ${money(req.minAnnualBudget)}`);
  }
  if (has(req.maxAnnualBudget)) {
    if (!has(profile.annualBudget))
      unknowns.push(`only for budgets up to ${money(req.maxAnnualBudget)}`);
    else if (profile.annualBudget > req.maxAnnualBudget)
      fails.push(`only for budgets up to ${money(req.maxAnnualBudget)}`);
  }
  if (req.stages?.length) {
    if (!has(profile.stage)) unknowns.push(`stage must be: ${req.stages.join(", ")}`);
    else if (!req.stages.includes(profile.stage))
      fails.push(`for ${req.stages.join(", ")} stage, not ${profile.stage}`);
  }
  if (has(req.affiliation)) {
    if (!has(profile.affiliation))
      unknowns.push(`only for ${req.affiliation} affiliates`);
    else if (normalize(profile.affiliation) !== normalize(req.affiliation))
      fails.push(`only for ${req.affiliation} affiliates`);
  }
  if (has(req.maxFounderAge)) {
    if (!has(profile.founderAge))
      unknowns.push(`founders must be ${req.maxFounderAge} or younger`);
    else if (profile.founderAge > req.maxFounderAge)
      fails.push(`founders must be ${req.maxFounderAge} or younger`);
  }
  if (fails.length) return { verdict: "ineligible", reasons: fails };
  if (unknowns.length) return { verdict: "unclear", reasons: unknowns };
  return { verdict: "eligible", reasons: [] };
}

// ------------------------------------------------------------------ matching

/** Lowercase, keep letters and digits, single spaces. */
export function normalize(text) {
  return ` ${String(text).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
}

/**
 * Each group is a set of interchangeable search terms. A keyword matches a
 * record when any member of its group appears in the record as whole words,
 * so "ai" no longer matches "aimed" and "after-school" finds
 * "out-of-school time".
 */
export const SYNONYM_GROUPS = Object.freeze([
  ["after school", "afterschool", "out of school", "out of school time", "ost", "summer"],
  ["tutoring", "tutor", "tutors", "homework help", "academic support"],
  ["youth", "kids", "children", "child", "teens", "teen", "young people", "k 12"],
  ["literacy", "reading", "books", "readers"],
  ["health", "healthcare", "wellness", "wellbeing", "medical", "public health"],
  ["cancer", "oncology", "patient", "patients", "patient support", "serious illness"],
  ["mental health", "behavioral health", "counseling"],
  ["food", "hunger", "food security", "food insecurity", "nutrition", "pantry", "food bank"],
  ["arts", "art", "music", "theater", "theatre", "dance", "culture", "cultural", "artists"],
  ["stem", "science", "engineering", "math", "steam", "coding", "computer science"],
  ["environment", "environmental", "climate", "sustainability", "conservation", "green", "clean energy"],
  ["ai", "artificial intelligence", "machine learning", "ml"],
  ["edtech", "education technology", "learning technology", "learning tools"],
  ["education", "school", "schools", "learning", "teachers", "teacher", "classroom", "educators"],
  ["student founder", "student founders", "undergraduate", "college founders", "university"],
  ["sponsorship", "sponsor", "sponsors", "event", "events", "5k", "gala", "fundraiser"],
  ["child advocacy", "children s advocacy", "advocacy center", "child abuse", "child protection"],
  ["family services", "families", "foster", "foster care"],
  ["women", "woman", "female", "women founders", "women owned", "women led"],
  ["black founders", "founders of color", "underrepresented", "diverse founders", "minority owned"],
  ["healthtech", "health tech", "digital health", "medtech", "biotech", "life sciences", "biomedical"],
  ["deep tech", "deeptech", "hard tech", "hardware"],
  ["microgrant", "micro grant", "small grant", "small grants"],
  ["sports", "athletics", "youth sports", "physical activity"],
  ["domestic violence", "intimate partner violence", "survivors", "abuse survivors"],
  ["pets", "pet", "animals", "animal"],
  ["advertising", "ads", "marketing", "outreach"],
  ["volunteers", "volunteer", "volunteering"],
  ["technology", "software", "digital", "tech"],
  ["non dilutive", "grant", "grants", "prize", "prizes", "equity free"],
]);

const groupIndex = new Map();
for (const group of SYNONYM_GROUPS)
  for (const term of group) {
    const key = normalize(term);
    groupIndex.set(key, [...(groupIndex.get(key) ?? []), ...group]);
  }

/** The whole-word phrases a keyword stands for, including plurals. */
export function expandKeyword(keyword) {
  const base = normalize(keyword);
  const variants = new Set([base]);
  if (base.endsWith("s ") && base.length > 4) variants.add(`${base.slice(0, -2)} `);
  else variants.add(`${base.slice(0, -1)}s `);
  for (const variant of [...variants])
    for (const term of groupIndex.get(variant) ?? []) variants.add(normalize(term));
  return [...variants].filter((v) => v.trim());
}

export function recordText(record) {
  return normalize(
    [record.title, record.summary, record.eligibility, ...(record.focus ?? [])].join(" "),
  );
}

export function keywordMatches(keyword, text) {
  return expandKeyword(keyword).some((phrase) => text.includes(phrase));
}

// ------------------------------------------------------------------ regions

export const REGION_ALIASES = Object.freeze({
  "new jersey": "nj",
  "jersey": "nj",
  "newark": "nj",
  "jersey city": "nj",
  "princeton": "nj",
  "new york": "ny",
  "new york city": "ny",
  "nyc": "ny",
  "brooklyn": "ny",
  "manhattan": "ny",
  "queens": "ny",
  "bronx": "ny",
  "staten island": "ny",
  "long island": "ny",
  "united states": "us",
  "usa": "us",
  "national": "us",
  "nationwide": "us",
});

/** Turn "New Jersey", "NYC" or "nj" into a lowercase region code. */
export function normalizeRegion(region) {
  const key = normalize(region).trim();
  return REGION_ALIASES[key] ?? key;
}
