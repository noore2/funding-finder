/**
 * Evaluate Funding Finder against hand-labelled cases in test/eval-cases.json.
 *
 *   npm run eval:retrieval   Search layer only. Sends each case's reference
 *                            search and scores the results. Free, deterministic.
 *   npm run eval:fixture     Whole agent with the scripted model. Free. Checks
 *                            the harness and the runner, not model quality.
 *   npm run eval:live        Whole agent with your OpenRouter model (needs
 *                            OPENROUTER_API_KEY and OPENROUTER_MODEL in .env).
 *                            Costs a few cents; each case is a fresh visit.
 *
 * Options: --case <id> runs one case. Reports are written to .local/evals/.
 *
 * Scores per case
 *   hit        a funder from `expected` was returned (retrieval) or recommended (agent)
 *   recall     share of `expected` funders returned or recommended
 *   violations funders from `forbidden` that were returned or recommended
 *   clarify    for vague prompts: the agent asked a question instead of searching
 *   decline    for out-of-scope prompts: the agent said it covers nonprofits only and did not search
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFunders, searchFunders } from "../support/funders.mjs";
import { todayIso } from "../support/funding-logic.mjs";

const mode = process.argv[2];
if (!["retrieval", "fixture", "live"].includes(mode)) {
  console.error("Usage: node scripts/eval.mjs retrieval|fixture|live [--case id]");
  process.exit(2);
}
const only = process.argv.includes("--case")
  ? process.argv[process.argv.indexOf("--case") + 1]
  : null;
const { cases: allCases } = JSON.parse(
  readFileSync(new URL("../test/eval-cases.json", import.meta.url), "utf8"),
);
const cases = allCases.filter((item) => !only || item.id === only);
const funders = loadFunders();
const known = new Set(funders.map((record) => record.id));
for (const item of allCases)
  for (const id of [...item.expected, ...item.forbidden])
    if (!known.has(id)) throw new Error(`Case ${item.id} names unknown funder ${id}.`);

function score(item, returned) {
  const set = new Set(returned);
  const found = item.expected.filter((id) => set.has(id));
  return {
    hit: item.expected.length ? found.length > 0 : null,
    recall: item.expected.length ? found.length / item.expected.length : null,
    violations: item.forbidden.filter((id) => set.has(id)),
  };
}

async function runRetrieval(item) {
  if (!item.search) return { id: item.id, skipped: `no reference search (${item.expectDecline ? "out-of-scope" : "clarify"} case)` };
  const result = searchFunders(item.search, funders, { today: todayIso() });
  const returned = result.records.map((record) => record.id);
  return { id: item.id, returned, excluded: result.excluded.map((e) => e.id), ...score(item, returned) };
}

async function runAgent(item) {
  if (mode === "live" && existsSync(".env")) process.loadEnvFile(".env");
  const { createLocalWorkshop } = await import("../local/workshop.mjs");
  const { createApplication } = await import("../agent/app.mjs");
  const workshop = createLocalWorkshop({
    mode: mode === "live" ? "live" : "fixture",
    storeFile: join(tmpdir(), `funding-eval-${randomUUID()}.sqlite`),
  });
  const app = createApplication({ workshop });
  const started = Date.now();
  try {
    await app.initialize();
    await app.action({
      id: randomUUID(),
      type: "run",
      data: {
        sessionId: app.view.state.sessionId,
        text: item.prompt,
        options: { lane: item.lane },
      },
    });
    await app.idle;
    const state = app.view.state;
    const recommended = (state.cards ?? []).map((card) => card.id);
    const observed = (state.sources ?? []).map((record) => record.id);
    const answer =
      [...(state.chat ?? [])].reverse().find((entry) => entry.role === "producer" && entry.text)
        ?.text ?? "";
    const asked = observed.length === 0 && answer.includes("?");
    return {
      id: item.id,
      status: state.lastOutcome?.status ?? "unknown",
      recommended,
      observed,
      // Every recommendation must come from a search result. The app enforces
      // this; the eval re-checks it so a regression shows up as a number.
      grounded: recommended.every((id) => observed.includes(id)),
      clarify: item.expectClarify ? asked : null,
      decline: item.expectDecline ? observed.length === 0 && /nonprofit/i.test(answer) : null,
      requests: state.requestsUsed,
      seconds: Math.round((Date.now() - started) / 100) / 10,
      answer: answer.slice(0, 1200),
      ...score(item, recommended),
    };
  } finally {
    await app.close?.();
  }
}

const results = [];
for (const item of cases) {
  const result = mode === "retrieval" ? await runRetrieval(item) : await runAgent(item);
  results.push(result);
  if (result.skipped) {
    console.log(`SKIP ${item.id}: ${result.skipped}`);
    continue;
  }
  const flags = [
    result.hit === null ? "hit n/a" : result.hit ? "hit" : "MISS",
    result.recall === null ? "" : `recall ${result.recall.toFixed(2)}`,
    result.violations.length ? `VIOLATIONS ${result.violations.join(",")}` : "no violations",
    result.clarify === null || result.clarify === undefined ? "" : result.clarify ? "asked to clarify" : "DID NOT CLARIFY",
    result.decline === null || result.decline === undefined ? "" : result.decline ? "declined (out of scope)" : "DID NOT DECLINE",
    result.grounded === false ? "UNGROUNDED" : "",
  ].filter(Boolean);
  console.log(`${item.id.padEnd(30)} ${flags.join(" · ")}`);
}

const scored = results.filter((r) => !r.skipped);
const withExpected = scored.filter((r) => r.hit !== null);
const clarifyCases = scored.filter((r) => r.clarify !== null && r.clarify !== undefined);
const declineCases = scored.filter((r) => r.decline !== null && r.decline !== undefined);
const summary = {
  mode,
  date: new Date().toISOString(),
  model: mode === "live" ? process.env.OPENROUTER_MODEL : mode === "fixture" ? "fixture/funding-finder" : null,
  cases: scored.length,
  hitRate: withExpected.length ? withExpected.filter((r) => r.hit).length / withExpected.length : null,
  meanRecall: withExpected.length
    ? withExpected.reduce((sum, r) => sum + r.recall, 0) / withExpected.length
    : null,
  casesWithViolations: scored.filter((r) => r.violations.length).length,
  ...(mode === "retrieval"
    ? {}
    : {
        grounded: scored.filter((r) => r.grounded).length,
        clarified: `${clarifyCases.filter((r) => r.clarify).length}/${clarifyCases.length}`,
        declined: `${declineCases.filter((r) => r.decline).length}/${declineCases.length}`,
        completed: scored.filter((r) => r.status === "completed").length,
      }),
};
console.log("\nSummary", JSON.stringify(summary, null, 2));
mkdirSync(".local/evals", { recursive: true });
const file = `.local/evals/${mode}-${summary.date.replace(/[:.]/g, "-")}.json`;
writeFileSync(file, JSON.stringify({ summary, results }, null, 2));
console.log(`Report: ${file}`);
