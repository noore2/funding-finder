import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDailyCap, readConfig, startPublicServer } from "../server/public.mjs";

const quiet = { info() {}, warn() {} };

async function start(t, overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "ff-public-"));
  const config = { ...readConfig({}), port: 0, host: "127.0.0.1", dataDir, demoDelayMs: 0, ...overrides };
  const server = await startPublicServer(config, { env: {}, log: quiet });
  t.after(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { server, base: `http://127.0.0.1:${server.port}` };
}

const cookieOf = (response) => response.headers.get("set-cookie")?.split(";")[0];

async function ask(base, cookie, text) {
  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json();
  const response = await fetch(`${base}/api/actions`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({
      id: crypto.randomUUID(), type: "run",
      data: { sessionId: state.sessionId, text, options: {} },
    }),
  });
  assert.equal(response.status, 200);
  for (let i = 0; i < 100; i += 1) {
    const now = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json();
    if (now.lastOutcome?.status === "completed") return now;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error("The run did not finish.");
}

test("the public config defaults to the free demo and refuses a keyless live mode", () => {
  assert.equal(readConfig({}).mode, "demo");
  assert.throws(() => readConfig({ PUBLIC_MODE: "live" }), /OPENROUTER_API_KEY/);
  assert.equal(
    readConfig({ PUBLIC_MODE: "live", OPENROUTER_API_KEY: "k", OPENROUTER_MODEL: "m/x" }).mode,
    "live",
  );
});

test("each visitor gets a private session, kept across requests", async (t) => {
  const { server, base } = await start(t);
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  const alice = cookieOf(page);
  const bob = cookieOf(await fetch(`${base}/`));
  assert.match(alice, /^ff_visitor=[a-f0-9]{32}$/);
  assert.notEqual(alice, bob);

  const aliceState = await ask(base, alice, "After-school tutoring nonprofit in New Jersey");
  const bobState = await (await fetch(`${base}/api/state`, { headers: { cookie: bob } })).json();
  assert.ok(aliceState.cards.length > 0);
  assert.equal(bobState.cards.length, 0, "Bob must not see Alice's results");
  assert.ok(!JSON.stringify(bobState.chat).includes("tutoring"));
  assert.notEqual(aliceState.sessionId, bobState.sessionId);
  const again = await (await fetch(`${base}/api/state`, { headers: { cookie: alice } })).json();
  assert.equal(again.sessionId, aliceState.sessionId);
  assert.equal(server.sessions.size, 2);
});

test("new sessions are rate-limited per network and capped in total", async (t) => {
  const { base } = await start(t, { newSessionsPerIpPerHour: 2, maxSessions: 50 });
  const statuses = [];
  for (let i = 0; i < 3; i += 1) {
    const cookie = cookieOf(await fetch(`${base}/`));
    statuses.push((await fetch(`${base}/api/state`, { headers: { cookie } })).status);
  }
  assert.deepEqual(statuses, [200, 200, 429]);
});

test("a full server closes the least recently used idle session to make room", async (t) => {
  const { server, base } = await start(t, { maxSessions: 1 });
  const first = cookieOf(await fetch(`${base}/`));
  await fetch(`${base}/api/state`, { headers: { cookie: first } });
  const second = cookieOf(await fetch(`${base}/`));
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: second } })).status, 200);
  assert.equal(server.sessions.size, 1);
  assert.ok(server.sessions.has(second.split("=")[1]));
});

test("the daily cap refuses model requests past the limit and resets the next day", async () => {
  let now = Date.parse("2026-11-19T10:00:00Z");
  const cap = createDailyCap(2, () => now);
  const fetcher = cap.wrap(async () => "sent");
  assert.equal(await fetcher(), "sent");
  assert.equal(await fetcher(), "sent");
  await assert.rejects(fetcher(), { code: "DAILY_CAP" });
  assert.equal(cap.reached, true);
  now += 86400000;
  assert.equal(cap.reached, false);
  assert.equal(await fetcher(), "sent");
});
