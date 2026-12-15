import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";

import { createApplication } from "../agent/app.mjs";
import { OUT_OF_SCOPE_ANSWER, isOutOfScope, noMatchAnswer } from "../local/fixture.mjs";
import { createLocalWorkshop } from "../local/workshop.mjs";

// Funding Finder covers nonprofits only. Requests worded as a startup or
// company get a one-line scope answer; nonprofit wording always wins.
const SCOPE_CASES = [
  ["I'm looking for funding for my biotech startup", true],
  ["Funding for my medtech company in NJ", true],
  ["I'm a student founder at NYU building an AI tutor", true],
  ["We're raising a pre-seed round", true],
  ["We're a 501(c)(3) food pantry in Newark", false],
  ["Our charity runs youth sports in Brooklyn", false],
  ["We run an after-school tutoring program in NJ", false],
  ["Our nonprofit startup incubator needs support", false],
];

for (const [text, outOfScope] of SCOPE_CASES) {
  test(`scope: "${text}" is ${outOfScope ? "out of scope" : "searched"}`, () => {
    assert.equal(isOutOfScope(text), outOfScope);
  });
}

test("a startup question gets the scope answer and no search", async (t) => {
  const workshop = createLocalWorkshop({ mode: "fixture" });
  const app = createApplication({ workshop });
  t.after(() => app.close());
  await app.initialize();
  await app.action({
    id: randomUUID(),
    type: "run",
    data: {
      sessionId: app.view.state.sessionId,
      text: "I'm looking for funding for my biotech startup",
      options: {},
    },
  });
  await app.idle;
  assert.equal(app.view.state.sources.length, 0);
  const answer = app.view.state.chat.filter((m) => m.role === "producer" && m.text).at(-1).text;
  assert.equal(answer, OUT_OF_SCOPE_ANSWER);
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
