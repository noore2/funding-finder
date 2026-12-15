/**
 * Maintenance report for the curated dataset: what each funder's deadline
 * looks like today and which records are due for a re-check.
 *   npm run check:funders              report only
 *   npm run check:funders -- --strict  exit 1 when any record is stale
 *   npm run check:funders -- --days 60 change the staleness window
 */
import { loadFunders } from "../support/funders.mjs";
import { funderTiming, formatAmount, todayIso } from "../support/funding-logic.mjs";

const args = process.argv.slice(2);
const windowDays = Number(args[args.indexOf("--days") + 1]) || 90;
const strict = args.includes("--strict");
const today = todayIso();
const ageDays = (iso) => Math.round((Date.parse(today) - Date.parse(iso)) / 86400000);

const rows = loadFunders().map((record) => ({
  id: record.id,
  lane: record.lane,
  checked: record.retrievedAt,
  age: ageDays(record.retrievedAt),
  timing: funderTiming(record, today).label,
  amount: formatAmount(record),
}));
const stale = rows.filter((row) => row.age > windowDays);
const passed = rows.filter((row) => row.timing.startsWith("last deadline"));

console.log(`Funder dataset on ${today}: ${rows.length} records.`);
console.table(rows.map(({ id, checked, age, timing }) => ({ id, checked, "age (days)": age, timing })));
console.log(`${stale.length} record(s) not checked in the last ${windowDays} days.`);
for (const row of stale) console.log(`  re-check: ${row.id} (last checked ${row.checked})`);
console.log(`${passed.length} record(s) whose last known deadline has passed; look for the next cycle's dates.`);
for (const row of passed) console.log(`  next cycle?: ${row.id} (${row.timing})`);
if (strict && stale.length) process.exitCode = 1;
