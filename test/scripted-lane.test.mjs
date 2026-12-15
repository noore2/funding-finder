import assert from "node:assert/strict";
import test from "node:test";

import { noMatchAnswer, scriptedLane, scriptedSearchTerms } from "../local/fixture.mjs";
import { searchFunders } from "../support/funders.mjs";

// The eval cases name their lane up front, so they never test lane choice.
// These cases do: the visitor's words decide it, and the page setting is only
// the fallback.
const LANE_CASES = [
  ["I'm looking for funding for my biotech startup", "nonprofit", "startup"],
  ["Funding for my medtech company in NJ", "nonprofit", "startup"],
  ["I'm a student founder at NYU building an AI tutor", "nonprofit", "startup"],
  ["We're raising a pre-seed round", "nonprofit", "startup"],
  ["We're a 501(c)(3) food pantry in Newark", "startup", "nonprofit"],
  ["Our charity runs youth sports in Brooklyn", "startup", "nonprofit"],
  ["We run an after-school tutoring program in NJ", "nonprofit", "nonprofit"],
  ["We run an after-school tutoring program in NJ", "startup", "startup"],
  ["Our nonprofit startup incubator needs support", "startup", "startup"],
];

for (const [text, setting, expected] of LANE_CASES) {
  test(`lane: "${text}" with the page set to ${setting} searches ${expected}`, () => {
    assert.equal(scriptedLane(text, setting), expected);
  });
}

test("a biotech startup gets federal health research funding, not nonprofit grants", () => {
  const text = "I'm looking for funding for my biotech startup";
  const result = searchFunders({
    lane: scriptedLane(text, "nonprofit"),
    count: 3,
    ...scriptedSearchTerms(text),
  });
  const ids = result.records.map((record) => record.id);
  assert.ok(ids.includes("fund-su-nih-sbir"), `expected NIH SBIR in ${ids}`);
  assert.ok(ids.every((id) => id.startsWith("fund-su-")), `nonprofit funder in ${ids}`);
});

test("an empty search is reported as a coverage gap, not filled with unrelated funders", () => {
  const text = noMatchAnswer(
    { lane: "nonprofit", keywords: ["biotech"], region: "NJ" },
    { excluded: [{ id: "a" }, { id: "b" }] },
  );
  assert.match(text, /none of the hand-checked nonprofit funders fit for biotech in NJ/);
  assert.match(text, /2 were ruled out/);
  assert.match(text, /gap in coverage/);
});
