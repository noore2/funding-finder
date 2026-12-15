import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { createApplication } from "../agent/app.mjs";
import { createLocalWorkshop } from "../local/workshop.mjs";
import { createLocalStore } from "../local/store.mjs";
import { readFileSync } from "node:fs";
import { createFunderSource, loadFunders, searchFunders } from "../support/funders.mjs";
import { ACTION_FIELDS } from "../support/action-fields.mjs";
import { emptyUserPreferences } from "../support/user-preferences.mjs";
import { serveApp } from "../ui/view.mjs";
import { textFrame } from "../local/fixture.mjs";
import manifest from "../workshop-app.json" with { type: "json" };

const noNetwork = () => {
  throw new Error("A fixture attempted an external request.");
};
function application(t, options = {}) {
  const workshop = createLocalWorkshop({
    mode: "fixture",
    env: {},
    fetcher: noNetwork,
    fixtureDelay: 1,
    ...options,
  });
  const app = createApplication({ workshop });
  t.after(async () => {
    await app.close();
    await app.view.close();
  });
  return app;
}
function action(app, type, data = {}) {
  return app.action({ id: randomUUID(), type, data });
}
async function run(app, options = {}, text = "Suggest useful funders for youth programs.") {
  await app.initialize();
  await action(app, "run", {
    text,
    options,
    sessionId: app.view.state.sessionId,
  });
  await app.idle;
  return app.view.state;
}
async function until(read) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const result = read();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Expected local state did not arrive.");
}

async function records(app, type) {
  await app.view.execution.flush();
  const matches = [];
  let cursor;
  do {
    const page = app.view.execution.list({ view: "protocol", limit: 100, cursor });
    for (const entry of page.records)
      if (entry.type === type)
        matches.push(await app.view.execution.get(entry.id));
    cursor = page.nextCursor;
  } while (cursor);
  return matches.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

test("the fixture runs discovery, tools and complete observations without a network", async (t) => {
  const app = application(t);
  const state = await run(app);
  assert.equal(state.runtimeMode, "fixture");
  assert.equal(state.fixture, true);
  assert.equal(state.lastOutcome.status, "completed");
  assert.equal(state.requestsUsed, 4);
  assert.equal(state.cards.length, 3);
  assert.deepEqual(
    (await records(app, "tool_execution_start")).map((e) => e.toolName),
    ["read_skill", "search_funders", "propose_matches"],
  );
  const requests = await records(app, "app.request_start");
  const last = requests.at(-1).payload.messages;
  assert.ok(
    last.some((m) => m.role === "tool" && m.content.includes('"fund-np-')),
  );
  assert.equal(state.usage, null);
});

test("fixed control fetches before its one model request", async (t) => {
  const app = application(t);
  const state = await run(app, { control: "fixed" });
  assert.equal(state.lastOutcome.status, "completed");
  assert.equal(state.requestsUsed, 1);
  const [request] = await records(app, "app.request_start");
  assert.equal(request.payload.tool_choice, "none");
  assert.ok(
    request.payload.messages[1].content.includes("fixedWorkflowEvidence"),
  );
});

test("a denied save changes no preferences; approval persists the exact proposal", async (t) => {
  const app = application(t);
  await run(app);
  const sourceId = app.view.state.cards[0].id;
  await action(app, "save_links", { sourceIds: [sourceId] });
  const denied = await until(() => app.view.state.approval);
  await action(app, "approve", { approvalId: denied.id, accepted: false });
  await app.idle;
  assert.equal(app.view.state.userPreferences.value.entries.length, 0);

  await action(app, "save_links", { sourceIds: [sourceId] });
  const approved = await until(() => app.view.state.approval);
  await action(app, "approve", { approvalId: approved.id, accepted: true });
  await app.idle;
  assert.deepEqual(
    app.view.state.userPreferences.value.entries.map((e) => e.id),
    [sourceId],
  );
  assert.equal(app.view.state.userPreferences.status, "saved");
  assert.equal(app.view.state.requestsUsed, 4);
});

test("saved context and the current override are separate", async (t) => {
  const app = application(t);
  await app.initialize();
  await action(app, "remember", { topic: "distributed systems" });
  const approval = await until(() => app.view.state.approval);
  await action(app, "approve", { approvalId: approval.id, accepted: true });
  await app.idle;
  const state = await run(app, { topic: "agent tools" });
  const [request] = await records(app, "app.request_start");
  const context = JSON.parse(
    request.payload.messages[1].content.split("\n").slice(1).join("\n"),
  );
  assert.equal(context.savedPreferences.topic, "distributed systems");
  assert.equal(context.effectiveTopic, "agent tools");
  assert.equal(
    state.userPreferences.value.preferences.topic,
    "distributed systems",
  );
});

test("the reviewer receives its own context within the shared budget", async (t) => {
  const app = application(t);
  const state = await run(app, { reviewer: true });
  assert.equal(state.lastOutcome.status, "completed");
  assert.equal(state.requestsUsed, 5);
  const review = (await records(app, "app.request_start")).find(
    (e) => e.role === "reviewer",
  );
  assert.equal(review.payload.tools.length, 0);
  assert.ok(review.payload.messages[0].content.startsWith("Review a funding"));
});

test("stop cancels an in-flight fixture request and retains the input", async (t) => {
  const app = application(t, { fixtureDelay: 500 });
  await app.initialize();
  await action(app, "run", {
    text: "Keep my question.",
    options: {},
    sessionId: app.view.state.sessionId,
  });
  await until(() => app.view.state.requestsUsed === 1);
  await action(app, "stop", { briefingId: app.view.state.activeId });
  await app.idle;
  assert.equal(app.view.state.lastOutcome.status, "cancelled");
  assert.ok(app.view.state.chat.some((m) => m.text === "Keep my question."));
  assert.equal(app.view.state.requestsUsed, 1);
});

test("local modes fail before execution when hosted configuration is present", () => {
  for (const mode of ["live", "fixture", "development"])
    for (const env of [
      { WORKSHOP_RUNTIME: "hosted" },
      { WORKSHOP_RUN_TOKEN: "synthetic-hosted-token" },
      { WORKSHOP_BROKER_URL: "http://127.0.0.1:1" },
    ])
      assert.throws(
        () => createLocalWorkshop({ mode, env }),
        /hosted workshop/,
      );
  assert.throws(
    () => createLocalWorkshop({ mode: "live", env: {} }),
    /requires OPENROUTER/,
  );
  assert.throws(
    () => createLocalWorkshop({ env: {} }),
    /explicit fixture, live, or development/,
  );
});

test("live adapter sends the explicit model and full request, with no fallback", async (t) => {
  const requests = [];
  const env = {
    OPENROUTER_API_KEY: "synthetic-local-key",
    OPENROUTER_MODEL: manifest.inference.defaultModel,
  };
  const app = application(t, {
    mode: "live",
    env,
    storeFile: ":memory:",
    fetcher: async (url, init) => {
      assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
      requests.push(JSON.parse(init.body));
      assert.equal(init.headers.authorization, "Bearer synthetic-local-key");
      return new Response(textFrame("An injected test response."), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  await app.initialize();
  assert.equal(requests.length, 0);
  const state = await run(app, {}, "My complete question: café, 東京.");
  assert.equal(state.lastOutcome.status, "completed");
  assert.equal(state.runtimeMode, "local");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, manifest.inference.defaultModel);
  assert.equal(requests[0].provider.allow_fallbacks, false);
  assert.equal(requests[0].plugins[0].enabled, false);
  assert.ok(
    requests[0].messages.some(
      (m) => m.content === "My complete question: café, 東京.",
    ),
  );
  assert.ok(!JSON.stringify(state).includes("synthetic-local-key"));
});

test("a provider failure makes one attempt and stays visible", async (t) => {
  let requests = 0;
  const app = application(t, {
    mode: "live",
    env: {
      OPENROUTER_API_KEY: "synthetic-key",
      OPENROUTER_MODEL: manifest.inference.defaultModel,
    },
    storeFile: ":memory:",
    fetcher: async () => {
      requests++;
      return new Response("Unavailable", { status: 503 });
    },
  });
  const state = await run(app);
  assert.equal(requests, 1);
  assert.equal(state.lastOutcome.status, "failed");
  assert.match(state.lastOutcome.message, /HTTP 503/);
  assert.equal(state.requestsUsed, 1);
});

test("the funder source answers through real MCP calls and reports losses", async (t) => {
  const source = createFunderSource({ fixture: false });
  t.after(() => source.close());
  const declaration = await source.discover();
  assert.equal(
    declaration.inputSchema.$schema,
    "http://json-schema.org/draft-07/schema#",
  );
  const response = await source.searchFunders({
    lane: "nonprofit", count: 3, keywords: ["youth"], region: "NJ",
  });
  const found = response.structuredContent.records;
  assert.ok(found.length > 0 && found.length <= 3);
  assert.ok(found.every((record) => record.lane === "nonprofit"));
  // A request that matches nothing says so. Only broad-mission funders come
  // back, each labelled as a broad match rather than a keyword match.
  const none = await source.searchFunders({
    lane: "nonprofit", count: 12, keywords: ["zzzz-no-match"], region: "",
  });
  for (const record of none.structuredContent.records) {
    assert.ok(record.focus.includes("broad-mission"), record.id);
    assert.match(none.structuredContent.matches[record.id][0], /broad mission/);
  }
  assert.equal(none.structuredContent.completeForRequestedScope, false);
  assert.ok(none._meta["funders.sources"].losses.length > 0);
  await assert.rejects(() => source.searchFunders({
    lane: "nonprofit", count: 13, keywords: [], region: "",
  }));
  await assert.rejects(() => source.searchFunders({
    lane: "government", count: 2, keywords: [], region: "",
  }));
  // The startup lane was retired: Funding Finder covers nonprofits only.
  await assert.rejects(() => source.searchFunders({
    lane: "startup", count: 2, keywords: [], region: "",
  }));
});

test("funder search filters by lane, region and keywords", () => {
  const funders = loadFunders();
  const all = searchFunders(
    { lane: "nonprofit", count: 12, keywords: [], region: "" }, funders,
  );
  assert.ok(all.records.length > 0);
  assert.ok(all.records.every((record) => record.lane === "nonprofit"));
  const regional = searchFunders(
    { lane: "nonprofit", count: 12, keywords: [], region: "NY" }, funders,
  );
  assert.ok(regional.records.every((record) =>
    record.regions.some((region) => ["ny", "us"].includes(region.toLowerCase())),
  ));
  const none = searchFunders(
    { lane: "nonprofit", count: 5, keywords: ["zzzz-no-match"], region: "" }, funders,
  );
  assert.ok(none.records.every((record) => record.focus.includes("broad-mission")));
  assert.ok(none.losses.some((loss) => /No funders matched/.test(loss.reason)));
  // A specific match always outranks a broad one.
  const specific = searchFunders(
    { lane: "nonprofit", count: 12, keywords: ["literacy"], region: "" }, funders,
  );
  const firstBroad = specific.records.findIndex((r) => r.focus.includes("broad-mission"));
  assert.ok(firstBroad >= 1);
  assert.ok(specific.records.slice(0, firstBroad).some((r) => r.id === "fund-np-dollar-general-literacy"));
});

test("every value the page can send passes the page's own preflight rules", () => {
  // The browser checks inputs against ACTION_FIELDS before sending. A stale
  // rule here blocks Ask even though the server would accept the request.
  const html = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8");
  const selectOptions = (id) => {
    const select = html.match(new RegExp(`<select\\s+id="${id}"[\\s\\S]*?</select>`));
    assert.ok(select, `select #${id} is missing from the page`);
    return [...select[0].matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);
  };
  for (const [field, id] of [
    ["data.options.lane", "lane"],
    ["data.options.control", "control"],
    ["data.options.permission", "permission"],
  ]) {
    const values = selectOptions(id);
    assert.ok(values.length > 0);
    for (const value of values)
      assert.ok(ACTION_FIELDS[field].valid(value), `${field} rejects its own option "${value}"`);
  }
  assert.ok(ACTION_FIELDS["data.options.count"].valid(5));
  assert.ok(ACTION_FIELDS["data.options.topic"].valid(""));
  assert.ok(!ACTION_FIELDS["data.options.lane"].valid("top"));
});

test("local preferences survive reopening and reject a stale writer", (t) => {
  const directory = mkdtempSync(resolve(tmpdir(), "harness-preferences-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = resolve(directory, "preferences.sqlite");
  const first = createLocalStore(filename);
  const value = emptyUserPreferences();
  value.preferences.topic = "reliable tools";
  const saved = first.save(value, null);
  first.close();
  const second = createLocalStore(filename);
  try {
    assert.deepEqual(second.load().value, value);
    assert.throws(
      () => second.save(emptyUserPreferences(), null),
      /changed after/,
    );
    assert.equal(second.load().etag, saved.etag);
    assert.deepEqual(second.load().value, value);
  } finally {
    second.close();
  }
});

test("the packaged HTTP UI is ready locally and exposes only declared source", async () => {
  const app = createApplication({
    workshop: createLocalWorkshop({
      mode: "fixture",
      env: {},
      fetcher: noNetwork,
    }),
  });
  const runtime = await serveApp(app, { host: "127.0.0.1", port: 0 });
  try {
    const origin = `http://127.0.0.1:${runtime.port}`;
    assert.equal((await fetch(`${origin}/healthz`)).status, 200);
    const state = await (await fetch(`${origin}/api/state`)).json();
    assert.equal(state.phase, "idle");
    assert.equal(state.runtimeMode, "fixture");
    assert.equal((await fetch(`${origin}/api/source?path=.env`)).status, 404);
    assert.equal(
      (await fetch(`${origin}/api/source?path=local/workshop.mjs`)).status,
      200,
    );
  } finally {
    await runtime.close();
  }
});

test("every bundled funder is curated, cited and dated", () => {
  const funders = loadFunders();
  assert.ok(funders.length > 0);
  assert.ok(funders.every((f) => f.lane === "nonprofit"));
  for (const funder of funders) {
    assert.equal(funder.evidenceLevel, "curated", `${funder.id} is still a placeholder`);
    assert.equal(new URL(funder.canonicalUrl).protocol, "https:", funder.id);
    assert.doesNotMatch(funder.canonicalUrl, /example\.(org|com)/, funder.id);
    assert.match(funder.retrievedAt, /^\d{4}-\d{2}-\d{2}$/, funder.id);
  }
});

test("the scripted demo asks one question when a request is too vague to search", async (t) => {
  const workshop = createLocalWorkshop({ mode: "fixture" });
  const app = createApplication({ workshop });
  t.after(() => app.close());
  await app.initialize();
  await app.action({
    id: randomUUID(), type: "run",
    data: { sessionId: app.view.state.sessionId, text: "I need funding.", options: {} },
  });
  await app.idle;
  assert.equal(app.view.state.sources.length, 0);
  const answer = app.view.state.chat.filter((m) => m.role === "producer" && m.text).at(-1).text;
  assert.match(answer, /What does your nonprofit do/);
});

test("the scripted demo drafts a letter only from the funder's record", async (t) => {
  const workshop = createLocalWorkshop({ mode: "fixture" });
  const app = createApplication({ workshop });
  t.after(() => app.close());
  await app.initialize();
  await app.action({
    id: randomUUID(), type: "run",
    data: {
      sessionId: app.view.state.sessionId,
      text: "Draft a short letter of inquiry to The Pinkerton Foundation (funder id fund-np-pinkerton).",
      options: {},
    },
  });
  await app.idle;
  assert.deepEqual(app.view.state.sources.map((s) => s.id), ["fund-np-pinkerton"]);
  const letter = app.view.state.chat.filter((m) => m.role === "producer" && m.text).at(-1).text;
  assert.match(letter, /Dear The Pinkerton Foundation team/);
  assert.match(letter, /\[organization name\]/);
  assert.match(letter, /thepinkertonfoundation\.org/);
});
