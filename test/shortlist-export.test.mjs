import test from "node:test";
import assert from "node:assert/strict";
import { shortlistCsv, shortlistIcs } from "../ui/shortlist-export.mjs";
import { loadFunders } from "../support/funders.mjs";

const TODAY = "2026-11-19";
const byId = (id) => loadFunders().find((record) => record.id === id);

test("the shortlist CSV has one quoted row per funder and neutralizes formulas", () => {
  const entries = [byId("fund-np-pacf-community"), byId("fund-np-hfnj")];
  const csv = shortlistCsv(
    [...entries, { ...entries[0], id: "x", title: "=HYPERLINK(\"bad\")" }],
    TODAY,
  );
  const lines = csv.trim().split("\r\n");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^"Funder","Lane","Award"/);
  assert.match(lines[1], /"closes 2027-01-13 \(55 days\)","2027-01-13"/);
  assert.match(lines[2], /"closes today \(2026-11-19\)","2026-11-19"/);
  assert.doesNotMatch(lines[0], /equity/i);
  assert.match(lines[3], /^"'=HYPERLINK\(""bad""\)"/);
});

test("the calendar file holds only upcoming deadlines, folded and escaped", () => {
  const ics = shortlistIcs(
    [byId("fund-np-hfnj"), byId("fund-np-pseg-neighborhood-partners")],
    TODAY,
    new Date("2026-11-19T12:00:00Z"),
  );
  assert.ok(ics.startsWith("BEGIN:VCALENDAR\r\n"));
  assert.equal((ics.match(/BEGIN:VEVENT/g) ?? []).length, 4, "four upcoming HFNJ dates, no past PSEG date");
  assert.match(ics, /DTSTART;VALUE=DATE:20270210/);
  assert.match(ics, /TRIGGER:-P7D/);
  for (const line of ics.split("\r\n")) assert.ok(line.length <= 75, line);
  assert.equal(shortlistIcs([byId("fund-np-pseg-neighborhood-partners")], TODAY), null);
});
