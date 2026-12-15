import test from "node:test";
import assert from "node:assert/strict";
import {
  checkEligibility,
  expandKeyword,
  formatAmount,
  funderTiming,
  keywordMatches,
  normalize,
  normalizeRegion,
  todayIso,
} from "../support/funding-logic.mjs";
import { loadFunders, searchFunders } from "../support/funders.mjs";

const TODAY = "2026-11-19";
const base = {
  id: "fund-test",
  title: "Test Fund",
  summary: "Funds programs.",
  eligibility: "",
  focus: [],
};

test("deadline timing is computed from dates and the cycle", () => {
  const upcoming = funderTiming(
    { ...base, cycle: "annual", deadlines: ["2026-01-10", "2027-01-13"] },
    TODAY,
  );
  assert.equal(upcoming.status, "upcoming");
  assert.equal(upcoming.nextDeadline, "2027-01-13");
  assert.equal(upcoming.daysUntil, 55);
  assert.equal(
    funderTiming({ ...base, cycle: "annual", deadlines: [TODAY] }, TODAY).label,
    `closes today (${TODAY})`,
  );
  const passed = funderTiming(
    { ...base, cycle: "annual", deadlines: ["2026-06-30"] },
    TODAY,
  );
  assert.equal(passed.status, "passed");
  assert.match(passed.label, /usually recurs/);
  // A one-off deadline that passed is not promised to come back.
  assert.doesNotMatch(
    funderTiming({ ...base, cycle: "unknown", deadlines: ["2026-06-30"] }, TODAY).label,
    /recurs/,
  );
  assert.equal(funderTiming({ ...base, cycle: "rolling", deadlines: [] }, TODAY).status, "rolling");
  assert.equal(funderTiming({ ...base, cycle: "by-invitation", deadlines: [] }, TODAY).status, "by-invitation");
  assert.equal(funderTiming({ ...base }, TODAY).status, "unknown");
  assert.equal(todayIso(new Date("2026-11-19T23:00:00Z")), TODAY);
});

test("award amounts are formatted without guessing", () => {
  assert.equal(formatAmount({ amountMin: 10000, amountMax: 100000 }), "$10,000 to $100,000");
  assert.equal(formatAmount({ amountMin: null, amountMax: 305000 }), "up to $305,000");
  assert.equal(formatAmount({ amountMin: 500000, amountMax: 500000 }), "$500,000");
  assert.equal(formatAmount({ amountMin: null, amountMax: 2000000 }), "up to $2M");
  assert.equal(formatAmount({ amountMin: null, amountMax: null }), "amount not published");
});

test("eligibility separates failed rules from unanswered ones", () => {
  const record = {
    ...base,
    requirements: {
      orgTypes: ["nonprofit-501c3"],
      minYearsOperating: 5,
      minAnnualBudget: 20000,
    },
  };
  assert.equal(
    checkEligibility(record, { orgType: "nonprofit-501c3", yearsOperating: 6, annualBudget: 50000 }).verdict,
    "eligible",
  );
  const young = checkEligibility(record, { orgType: "nonprofit-501c3", yearsOperating: 2 });
  assert.equal(young.verdict, "ineligible");
  assert.match(young.reasons[0], /at least 5 years/);
  const unknown = checkEligibility(record, { orgType: "nonprofit-501c3" });
  assert.equal(unknown.verdict, "unclear");
  assert.equal(unknown.reasons.length, 2);
  assert.equal(
    checkEligibility({ ...base, requirements: { affiliation: "NYU" } }, { affiliation: "nyu" }).verdict,
    "eligible",
  );
  assert.equal(
    checkEligibility({ ...base, requirements: { maxFounderAge: 22 } }, { founderAge: 25 }).verdict,
    "ineligible",
  );
  assert.equal(checkEligibility(base, {}).verdict, "eligible");
});

test("keywords match whole words and synonyms, not fragments", () => {
  const text = normalize("Not aimed at undergraduates. Out-of-school time programs for teens.");
  assert.ok(!keywordMatches("ai", normalize("Not aimed at anyone")));
  assert.ok(keywordMatches("ai", normalize("Machine learning startups")));
  assert.ok(keywordMatches("after-school", text));
  assert.ok(keywordMatches("youth", text));
  assert.ok(keywordMatches("programs", normalize("one program")));
  assert.ok(expandKeyword("Kids").includes(" youth "));
  assert.equal(normalizeRegion("New Jersey"), "nj");
  assert.equal(normalizeRegion("NYC"), "ny");
  assert.equal(normalizeRegion("Brooklyn"), "ny");
  assert.equal(normalizeRegion("NJ"), "nj");
});

test("search excludes ineligible funders and explains why", () => {
  const funders = loadFunders();
  const result = searchFunders(
    {
      lane: "nonprofit", count: 12, keywords: [], region: "",
      profile: { orgType: "nonprofit-501c3", yearsOperating: 1, annualBudget: 50000 },
    },
    funders,
    { today: TODAY },
  );
  assert.ok(result.excluded.length > 0);
  const hearst = result.excluded.find((item) => item.id === "fund-np-hearst");
  assert.ok(hearst, "a $50,000 nonprofit cannot meet Hearst's $2M floor");
  assert.match(hearst.reasons.join(" "), /\$2M/);
  assert.ok(!result.records.some((record) => record.id === "fund-np-hearst"));
  for (const record of result.records) {
    assert.ok(result.timing[record.id], `timing for ${record.id}`);
    assert.notEqual(result.eligibility[record.id].verdict, "ineligible");
  }
});

test("search filters by deadline window, amount and id", () => {
  const funders = loadFunders();
  const soon = searchFunders(
    { lane: "startup", count: 12, keywords: [], region: "", openWithinDays: 120 },
    funders,
    { today: TODAY },
  );
  for (const record of soon.records) {
    const timing = soon.timing[record.id];
    assert.ok(
      timing.status === "rolling" || (timing.status === "upcoming" && timing.daysUntil <= 120),
      `${record.id} is ${timing.label}`,
    );
  }
  const big = searchFunders(
    { lane: "startup", count: 12, keywords: [], region: "", minAmount: 200000 },
    funders,
    { today: TODAY },
  );
  assert.ok(big.records.every((record) => record.amountMax == null || record.amountMax >= 200000));
  assert.ok(!big.records.some((record) => record.id === "fund-su-z-fellows"));
  const byId = searchFunders(
    { lane: "nonprofit", count: 2, keywords: [], region: "", ids: ["fund-np-pinkerton", "nope"] },
    funders,
    { today: TODAY },
  );
  assert.deepEqual(byId.records.map((record) => record.id), ["fund-np-pinkerton"]);
  assert.match(byId.losses[0].reason, /No funder has id nope/);
});

test("region names, aliases and national funders all resolve", () => {
  const funders = loadFunders();
  const byName = searchFunders(
    { lane: "nonprofit", count: 12, keywords: [], region: "New York City" },
    funders,
    { today: TODAY },
  );
  const byCode = searchFunders(
    { lane: "nonprofit", count: 12, keywords: [], region: "NY" },
    funders,
    { today: TODAY },
  );
  assert.deepEqual(
    byName.records.map((record) => record.id).sort(),
    byCode.records.map((record) => record.id).sort(),
  );
  assert.ok(byName.records.some((record) => record.regions.includes("US")));
  assert.ok(!byName.records.some((record) => record.id === "fund-np-hfnj"));
});

test("every bundled funder carries structured, consistent data", () => {
  for (const record of loadFunders()) {
    assert.ok(Array.isArray(record.deadlines), record.id);
    for (const date of record.deadlines)
      assert.ok(Number.isFinite(Date.parse(date)), `${record.id}: ${date}`);
    if (record.lane === "startup")
      assert.ok(record.dilutive === true || record.dilutive === false, `${record.id} must say whether it is dilutive`);
  }
});
