/**
 * Turn the saved shortlist into files the visitor can keep: a CSV for a
 * spreadsheet and an .ics calendar with one all-day event per upcoming
 * deadline. Pure functions, so they are unit-tested without a browser.
 */
import { formatAmount, funderTiming, todayIso } from "../support/funding-logic.mjs";

const COLUMNS = [
  ["Funder", (r) => r.title],
  ["Lane", (r) => r.lane],
  ["Award", (r) => r.awardRange],
  ["Award (structured)", (r) => (r.amountMax !== undefined ? formatAmount(r) : "")],
  ["Deadline status", (r, t) => t.label],
  ["Next deadline", (r, t) => t.nextDeadline ?? ""],
  ["Deadline details", (r) => r.deadline],
  ["Effort", (r) => r.effort],
  ["Takes equity", (r) => (r.dilutive === true ? "yes" : r.dilutive === false ? "no" : "")],
  ["Eligibility", (r) => r.eligibility],
  ["Source", (r) => r.canonicalUrl],
  ["Checked on", (r) => r.retrievedAt],
];

function csvCell(value) {
  const text = String(value ?? "");
  // Quote everything; neutralize spreadsheet formulas from data.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function shortlistCsv(entries, today = todayIso()) {
  const header = COLUMNS.map(([name]) => csvCell(name)).join(",");
  const rows = entries.map((record) => {
    const timing = funderTiming(record, today);
    return COLUMNS.map(([, read]) => csvCell(read(record, timing))).join(",");
  });
  return [header, ...rows].join("\r\n") + "\r\n";
}

function icsText(value) {
  return String(value ?? "")
    .replaceAll("\\", "\\\\")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,")
    .replace(/\r?\n/g, "\\n");
}

/** Fold lines longer than 75 octets, as RFC 5545 requires. */
function fold(line) {
  const parts = [];
  let rest = line;
  while (rest.length > 74) {
    parts.push(rest.slice(0, 74));
    rest = ` ${rest.slice(74)}`;
  }
  parts.push(rest);
  return parts.join("\r\n");
}

/** One all-day event per upcoming deadline. Returns null when there are none. */
export function shortlistIcs(entries, today = todayIso(), stamp = new Date()) {
  const events = [];
  for (const record of entries) {
    for (const date of (record.deadlines ?? []).filter((d) => d >= today)) {
      const day = date.replaceAll("-", "");
      const next = new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10).replaceAll("-", "");
      events.push(
        [
          "BEGIN:VEVENT",
          `UID:${record.id}-${day}@funding-finder`,
          `DTSTAMP:${stamp.toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`,
          `DTSTART;VALUE=DATE:${day}`,
          `DTEND;VALUE=DATE:${next}`,
          `SUMMARY:${icsText(`Deadline: ${record.title}`)}`,
          `DESCRIPTION:${icsText(`${record.awardRange}\n${record.deadline}\nConfirm on the source page before applying.`)}`,
          `URL:${icsText(record.canonicalUrl)}`,
          "BEGIN:VALARM",
          "ACTION:DISPLAY",
          "TRIGGER:-P7D",
          `DESCRIPTION:${icsText(`One week until ${record.title} deadline`)}`,
          "END:VALARM",
          "END:VEVENT",
        ]
          .map(fold)
          .join("\r\n"),
      );
    }
  }
  if (!events.length) return null;
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Funding Finder//Shortlist//EN",
    "CALSCALE:GREGORIAN",
    ...events,
    "END:VCALENDAR",
  ].join("\r\n") + "\r\n";
}
