# Deploying Funding Finder

Funding Finder runs as one small Node server (`npm run serve`) that any host
with Node 22 can run. This guide covers [Render](https://render.com), which has
a free tier and deploys straight from GitHub.

## What the public server does

`server/public.mjs` sits in front of the app:

- **One private session per visitor.** A random, HttpOnly cookie maps each browser to its own agent. Visitors never see each other's chats or shortlists.
- **Free by default.** `PUBLIC_MODE=demo` uses the scripted model over the real funder data, so there are no API calls and no cost.
- **Protection for a shared machine:**
  - idle sessions close after 30 minutes;
  - at most 100 live sessions, with the least recently used idle one closed first;
  - new sessions are limited to 30 per network per hour.
- **Locked-down headers.** The page can't be framed by other sites, and the content security policy is strict.
- **Health check** at `/healthz`.

## Deploy on Render (about 5 minutes)

1. Sign in at [dashboard.render.com](https://dashboard.render.com) with GitHub.
2. Choose **New → Blueprint**, pick the `funding-finder` repository, and confirm. Render reads `render.yaml`, which sets:
   - the build: `npm ci && npm run build`;
   - the start: `npm run serve`;
   - the free plan and the health check.
3. Wait for the first build (2–3 minutes). Your site is at `https://funding-finder-XXXX.onrender.com`.

Every push to `main` redeploys automatically.

### Free-tier behaviour

- The service sleeps after 15 minutes without visitors, and the next visit takes about a minute to wake it.
- The free tier includes 750 instance hours a month, enough for one always-available service.
- Saved shortlists live on the instance's disk. They reset when the service restarts or redeploys. That's fine for a demo; add a Render disk or a database if you need them to last.

## Turning on real AI answers later

Live mode is built in but off. It spends money on your OpenRouter key, so:

1. Create a dedicated OpenRouter key with a **credit limit** (for example $5) in your OpenRouter settings.
2. In Render → your service → **Environment**, set:
   - `PUBLIC_MODE` = `live`
   - `OPENROUTER_API_KEY` = your key (as a secret)
   - `OPENROUTER_MODEL` = a model ID, for example `deepseek/deepseek-v4.1-flash`
   - optional: `DAILY_REQUEST_CAP` (default 200 model requests a day across all visitors)
3. Save. Render restarts the service.

When the daily cap is reached, new visitors get the free demo until midnight UTC.
Never commit the key to the repository.

## All settings

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_MODE` | `demo` | `demo` (scripted, free) or `live` (your OpenRouter model) |
| `PORT` | `8080` | Port to listen on (Render sets this) |
| `MAX_SESSIONS` | `100` | Live sessions kept in memory |
| `IDLE_MINUTES` | `30` | Close a session after this long without requests |
| `NEW_SESSIONS_PER_IP_PER_HOUR` | `30` | New sessions allowed per network per hour |
| `DAILY_REQUEST_CAP` | `200` | Live mode only: model requests per UTC day |
| `DATA_DIR` | `.local/public` | Where per-visitor shortlist files are stored |
| `RETENTION_DAYS` | `30` | Delete visitor files untouched for this long |
| `DEMO_DELAY_MS` | `150` | Pause between scripted steps, so the demo reads naturally |

## Run the public server on your own computer

```sh
npm ci
npm run serve        # http://localhost:8080, free demo
```

## Other hosts

Any host that runs `npm ci && npm run build` and then `npm run serve` with
Node 22.19 or newer works (Railway, Fly.io, a VPS). Point its health check at
`/healthz`.
