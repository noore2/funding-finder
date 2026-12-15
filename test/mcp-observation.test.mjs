import test from "node:test";
import assert from "node:assert/strict";
import { createFunderSource } from "../support/funders.mjs";
import { createWorkshop } from "../agent/workshop.mjs";
import manifest from "../workshop-app.json" with { type: "json" };

const search = (count, lane = "nonprofit") => ({
  lane, count, keywords: [], region: "",
});

test("actual in-memory MCP discovery and calls have paired, correlated observations", async (t) => {
  const entries = [];
  const source = createFunderSource({ fixture: true });
  t.after(() => source.close());
  const observation = {
    taskId: "briefing-1",
    operationId: "model-request-1",
    toolCallId: "tool-call-1",
    notify: (entry) => entries.push(entry),
  };
  const tool = await source.discover(undefined, observation);
  assert.equal(tool.name, "search_funders");
  const result = await source.searchFunders(search(2), undefined, observation);
  assert.equal(result.structuredContent.records.length, 2);
  await assert.rejects(() => source.searchFunders(search(13), undefined, observation));

  const starts = entries.filter((entry) => entry.type === "mcp.request_start");
  assert.deepEqual(starts.map((entry) => entry.method), [
    "initialize", "tools/list", "tools/list", "tools/call", "tools/list", "tools/call",
  ]);
  for (const start of starts) {
    const end = entries.find((entry) =>
      entry.type === "mcp.request_end" && entry.mcpRequestId === start.id,
    );
    assert.ok(end);
    assert.equal(end.parentId, start.id);
    assert.equal(end.taskId, observation.taskId);
    assert.equal(end.operationId, observation.operationId);
    assert.equal(end.toolCallId, observation.toolCallId);
    assert.equal(start.transport, "in-memory");
    assert.equal(start.actor, start.method === "tools/call" ? "tool" : "harness");
  }
  assert.equal(entries.at(-1).status, "failed");
  const succeeded = entries.find((entry) =>
    entry.type === "mcp.request_end" && entry.method === "tools/call" &&
    entry.status === "completed",
  );
  assert.deepEqual(succeeded.result, result);

  // An observer cannot suppress a real result or cause an extra execution.
  const observed = await source.searchFunders(search(1), undefined, {
    notify: () => { throw new Error("Broken observer."); },
  });
  assert.equal(observed.structuredContent.records.length, 1);
});

test("the hosted adapter serves funder search in process and contacts only the bootstrap route", async (t) => {
  const entries = [];
  const paths = [];
  const workshop = createWorkshop({
    env: {
      WORKSHOP_RUNTIME: "hosted",
      WORKSHOP_RUN_ID: "test-visit",
      WORKSHOP_BROKER_URL: "https://broker.example",
      WORKSHOP_RUN_TOKEN: "synthetic-private-workshop-token",
    },
    fetcher: async (url) => {
      paths.push(new URL(url).pathname);
      if (new URL(url).pathname === "/v1/bootstrap")
        return Response.json({
          contractVersion: manifest.schemaVersion,
          runId: "test-visit",
          mode: "hosted",
          expiresAt: new Date(Date.now() + 60000).toISOString(),
          inference: { selection: { modelId: manifest.inference.defaultModel, profileId: "deepseek-auto" } },
          services: {},
        });
      assert.fail(`The hosted funder source must not call ${url}`);
    },
  });
  t.after(() => workshop.close());
  const observation = {
    taskId: "briefing-hosted",
    operationId: "model-hosted",
    toolCallId: "tool-hosted",
    notify: (entry) => entries.push(entry),
  };
  await workshop.bootstrap();
  const tool = await workshop.discover(undefined, observation);
  assert.equal(tool.name, "search_funders");
  const result = await workshop.searchFunders(search(2, "startup"), undefined, observation);
  assert.equal(result.structuredContent.records.length, 2);
  assert.deepEqual(paths, ["/v1/bootstrap"]);
  assert.ok(entries.length > 0);
  assert.ok(entries.every((entry) => entry.transport === "in-memory"));
  assert.ok(entries.every((entry) => entry.taskId === "briefing-hosted"));
  // Search before a live visit exists is refused.
  const idle = createWorkshop({ env: {}, fetcher: () => assert.fail("no network") });
  await assert.rejects(() => idle.searchFunders(search(1)), { code: "SESSION_EXPIRED" });
  await idle.close();
});
