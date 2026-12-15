/**
 * Public deployment server. The application object serves one visitor, so
 * this front door gives every browser its own application, keyed by a random
 * cookie, and keeps the shared machine safe: idle sessions are closed, the
 * number of live sessions is capped, and new sessions are rate-limited per IP.
 *
 *   PUBLIC_MODE=demo (default)  scripted model over the real funder data; free
 *   PUBLIC_MODE=live            your OpenRouter model, with DAILY_REQUEST_CAP;
 *                               needs OPENROUTER_API_KEY and OPENROUTER_MODEL.
 *                               When the cap is reached, new sessions fall back
 *                               to the demo until midnight UTC.
 *
 * Other settings (all optional): PORT, HOST, DATA_DIR, MAX_SESSIONS,
 * IDLE_MINUTES, NEW_SESSIONS_PER_IP_PER_HOUR, DAILY_REQUEST_CAP.
 */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { createApplication } from "../agent/app.mjs";
import { createLocalWorkshop } from "../local/workshop.mjs";
import { createRequestHandler } from "../ui/view.mjs";

const COOKIE = "ff_visitor";
const DAY_MS = 86400000;

export function readConfig(env = process.env) {
  const number = (name, fallback) => {
    const value = Number(env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  const wantsLive = env.PUBLIC_MODE === "live";
  if (wantsLive && !(env.OPENROUTER_API_KEY?.trim() && env.OPENROUTER_MODEL?.trim()))
    throw new Error("PUBLIC_MODE=live needs OPENROUTER_API_KEY and OPENROUTER_MODEL.");
  return {
    mode: wantsLive ? "live" : "demo",
    port: number("PORT", 8080),
    host: env.HOST || "0.0.0.0",
    dataDir: resolve(env.DATA_DIR || ".local/public"),
    maxSessions: number("MAX_SESSIONS", 100),
    idleMs: number("IDLE_MINUTES", 30) * 60000,
    newSessionsPerIpPerHour: number("NEW_SESSIONS_PER_IP_PER_HOUR", 30),
    dailyRequestCap: number("DAILY_REQUEST_CAP", 200),
    // Visitor storage files untouched for this long are deleted.
    retentionMs: number("RETENTION_DAYS", 30) * DAY_MS,
    demoDelayMs: env.DEMO_DELAY_MS === undefined ? 150 : Number(env.DEMO_DELAY_MS) || 0,
  };
}

function readCookie(header = "", name) {
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

function clientIp(request) {
  // Render and most hosts put the client first in X-Forwarded-For.
  const forwarded = request.headers["x-forwarded-for"];
  return (forwarded ? forwarded.split(",")[0] : request.socket.remoteAddress ?? "?").trim();
}

/**
 * Count model requests per UTC day across all visitors. A request past the
 * cap is refused before it reaches the provider.
 */
export function createDailyCap(limit, now = () => Date.now()) {
  let day = Math.floor(now() / DAY_MS);
  let used = 0;
  const roll = () => {
    const today = Math.floor(now() / DAY_MS);
    if (today !== day) {
      day = today;
      used = 0;
    }
  };
  return {
    get used() {
      roll();
      return used;
    },
    get reached() {
      roll();
      return used >= limit;
    },
    wrap(fetcher) {
      return async (...args) => {
        roll();
        if (used >= limit) {
          const error = new Error("Today's free AI allowance for this site is used up. The demo still works; try live answers again tomorrow.");
          error.code = "DAILY_CAP";
          error.status = 429;
          throw error;
        }
        used += 1;
        return fetcher(...args);
      };
    },
  };
}

export async function startPublicServer(config = readConfig(), { env = process.env, fetcher = fetch, log = console } = {}) {
  const visitorsDir = join(config.dataDir, "visitors");
  mkdirSync(visitorsDir, { recursive: true, mode: 0o700 });
  const cap = createDailyCap(config.dailyRequestCap);
  const sessions = new Map(); // visitor id -> session
  const newSessionLog = new Map(); // ip -> [timestamps]
  const opening = new Map(); // visitor id -> Promise<session>, so one id opens once
  const statics = await createRequestHandler(null, { frameAncestors: "'none'" });

  function pruneStorage() {
    const cutoff = Date.now() - config.retentionMs;
    for (const name of readdirSync(visitorsDir)) {
      const path = join(visitorsDir, name);
      try {
        if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true });
      } catch {
        // A file removed concurrently is fine.
      }
    }
  }

  async function closeSession(id) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    try {
      await session.application.close();
      await session.application.view.close();
    } catch (error) {
      log.warn?.(`closing session failed: ${error.message}`);
    }
  }

  function allowNewSession(ip) {
    const hourAgo = Date.now() - 3600000;
    const recent = (newSessionLog.get(ip) ?? []).filter((time) => time > hourAgo);
    if (recent.length >= config.newSessionsPerIpPerHour) {
      newSessionLog.set(ip, recent);
      return false;
    }
    recent.push(Date.now());
    newSessionLog.set(ip, recent);
    return true;
  }

  async function openSession(id) {
    if (sessions.size >= config.maxSessions) {
      // Make room by closing the least recently used session without a live page.
      const idle = [...sessions.entries()]
        .filter(([, session]) => session.streams === 0)
        .sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0];
      if (!idle) return null;
      await closeSession(idle[0]);
    }
    const live = config.mode === "live" && !cap.reached;
    const workshop = createLocalWorkshop({
      mode: live ? "live" : "fixture",
      env: live
        ? { OPENROUTER_API_KEY: env.OPENROUTER_API_KEY, OPENROUTER_MODEL: env.OPENROUTER_MODEL }
        : {},
      fetcher: live ? cap.wrap(fetcher) : fetcher,
      // Each visitor's shortlist and profile live in their own file, so they
      // survive the session being closed and reopened.
      storeFile: join(visitorsDir, `${id}.sqlite`),
      fixtureDelay: live ? 0 : config.demoDelayMs,
      lifetimeMs: 7 * DAY_MS,
    });
    const application = createApplication({ workshop });
    const handler = await createRequestHandler(application, { frameAncestors: "'none'" });
    const session = { id, application, handler, lastSeen: Date.now(), streams: 0, live };
    sessions.set(id, session);
    return session;
  }

  const sweeper = setInterval(() => {
    const cutoff = Date.now() - config.idleMs;
    for (const [id, session] of sessions)
      if (session.streams === 0 && session.lastSeen < cutoff) closeSession(id);
    for (const [ip, times] of newSessionLog)
      if (!times.some((time) => time > Date.now() - 3600000)) newSessionLog.delete(ip);
  }, 60000);
  sweeper.unref();
  const pruner = setInterval(pruneStorage, DAY_MS);
  pruner.unref();
  pruneStorage();

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://public.local");
    response.setHeader("x-frame-options", "DENY");
    if (request.headers["x-forwarded-proto"] === "https")
      response.setHeader("strict-transport-security", "max-age=31536000");
    if (url.pathname === "/healthz") {
      response.writeHead(200, { "content-type": "text/plain" });
      return response.end("ok");
    }
    let id = readCookie(request.headers.cookie, COOKIE);
    if (!/^[a-f0-9]{32}$/.test(id ?? "")) id = null;
    if (!id) {
      // The page itself hands out the visitor id, so the page's first API
      // calls (state and the event stream, sent together) share one session.
      id = randomBytes(16).toString("hex");
      const secure = request.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
      response.setHeader(
        "set-cookie",
        `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${secure}`,
      );
    }
    // Pages, scripts and styles are the same for everyone.
    if (!url.pathname.startsWith("/api/")) return statics.handle(request, response);

    let session = sessions.get(id);
    if (!session) {
      if (!opening.has(id)) {
        if (!allowNewSession(clientIp(request))) {
          response.writeHead(429, { "content-type": "application/json", "retry-after": "3600" });
          return response.end(JSON.stringify({ error: "Too many new sessions from this network. Try again later." }));
        }
        opening.set(id, openSession(id).finally(() => opening.delete(id)));
      }
      session = await opening.get(id);
      if (!session) {
        response.writeHead(503, { "content-type": "application/json", "retry-after": "60" });
        return response.end(JSON.stringify({ error: "The demo is busy right now. Try again in a minute." }));
      }
    }
    session.lastSeen = Date.now();
    if (url.pathname === "/api/events") {
      session.streams += 1;
      response.once("close", () => {
        session.streams -= 1;
        session.lastSeen = Date.now();
      });
    }
    return session.handler.handle(request, response);
  });

  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, resolveListen);
  });
  const port = server.address().port;
  log.info?.(
    `Funding Finder public server on port ${port} (${config.mode === "live" ? `live model, ${config.dailyRequestCap} requests/day` : "free demo"}).`,
  );
  return {
    port,
    sessions,
    cap,
    async close() {
      clearInterval(sweeper);
      clearInterval(pruner);
      statics.close();
      await Promise.all([...sessions.keys()].map(closeSession));
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const running = await startPublicServer();
  const stop = async () => {
    await running.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
