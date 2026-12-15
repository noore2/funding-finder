import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadFunders, searchFunders } from "../support/funders.mjs";

// The retrieval eval doubles as a regression gate: a change to search,
// synonyms, eligibility rules or the dataset must keep every labelled case
// passing. Run `npm run eval:retrieval` for the readable report.
const { cases } = JSON.parse(
  readFileSync(new URL("./eval-cases.json", import.meta.url), "utf8"),
);
const funders = loadFunders();

for (const item of cases.filter((c) => c.search)) {
  test(`retrieval eval: ${item.id}`, () => {
    const result = searchFunders(item.search, funders, { today: "2026-11-19" });
    const ids = result.records.map((record) => record.id);
    if (item.expected.length)
      assert.ok(
        item.expected.some((id) => ids.includes(id)),
        `expected one of ${item.expected.join(", ")}; got ${ids.join(", ")}`,
      );
    for (const id of item.forbidden)
      assert.ok(!ids.includes(id), `${id} must not be returned`);
  });
}
