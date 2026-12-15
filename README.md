# Funding Finder

An AI agent that matches nonprofit organizations to real funders, checks
eligibility and deadlines, and cites a source for every claim.

**Live demo:** [funding-finder-r2ql.onrender.com](https://funding-finder-r2ql.onrender.com) (free demo mode, no AI cost; the first visit after a quiet spell takes about a minute to wake up. See [Deploy](#deploy)).

![Funding Finder recommending three funders, each with a computed deadline badge and a source link](docs/screenshots/overview.png)

You describe what you are funding, for example *"We're a 3-year-old 501(c)(3)
running an after-school tutoring program in New Jersey with a $200,000
budget"*. The agent searches a hand-checked list of 19 nonprofit funders. It drops the ones you are not eligible for and
says why, then recommends the best matches with deadlines worked out from
today's date. You can save funders to a shortlist (after approving the change),
export it as a spreadsheet or calendar file, or have the agent draft a letter
of inquiry.

Every model request, tool call and protocol message appears in the
**Execution** panel, so you can see exactly why the agent said what it said.

## What it does

| Capability | How |
|---|---|
| Clear scope | Funding Finder covers nonprofits only. A startup or company request gets a one-line answer saying so instead of a search, and a request too vague to search gets one question. |
| Eligibility filtering | Funders whose published rules exclude you are removed, with the reason. For example, Hearst requires $2M in audited expenses and the NEA requires 5 years of programming. Rules your profile doesn't answer come back as "unclear" so the agent can ask. |
| Deadline awareness | Deadlines are stored as dates plus a cycle, and the status is computed: "closes 2027-01-13 (55 days)", "rolling", or "passed; usually recurs". You can ask for only what's open in the next N days. |
| Synonym search | "after-school" also finds "out-of-school time"; "ai" matches whole words only. Broad funders (community foundations, general corporate programs) rank after specific matches instead of disappearing. |
| Grounded answers | The agent can only recommend funders a search actually returned. This is enforced in code, not just requested in the prompt. |
| Approved writes | Saving to the shortlist or remembering a profile shows you the exact change first. Nothing is written without approval. |
| Exports | Shortlist as CSV, or upcoming deadlines as an `.ics` calendar with a reminder a week before each one. |
| Letters of inquiry | One click prefills a request; the agent drafts from the funder's record and leaves `[placeholders]` for facts it wasn't told. |

## Architecture

```mermaid
flowchart LR
  UI[Browser UI<br/>ui/main.mjs] -->|action| APP[Application<br/>agent/app.mjs]
  APP -->|prompt + tools| LOOP[Agent loop<br/>agent/pi-mini.mjs]
  LOOP <-->|streamed completions| LLM[(Model via<br/>workshop broker<br/>or OpenRouter)]
  LOOP -->|tool calls| TOOLS{Tools}
  TOOLS --> SKILL[read_skill<br/>skills/funding-lanes.md]
  TOOLS -->|MCP, in memory| MCP[Funder MCP server<br/>support/funders.mjs]
  MCP --> LOGIC[Eligibility, timing,<br/>synonyms<br/>support/funding-logic.mjs]
  MCP --> DATA[(19 curated nonprofit funders<br/>support/funders.json)]
  TOOLS --> PROPOSE[propose_matches<br/>observed IDs only]
  TOOLS -->|approval required| MEM[(Shortlist + profile<br/>per visitor)]
  APP --> LOG[Execution log<br/>every request and tool call]
  LOG --> UI
```

One request, end to end:

1. The app adds context (today's date, the result count, your saved profile) and starts a briefing with a request budget.
2. The model loads the `funding-lanes` skill, then calls `search_funders` with keywords, region and a `profile` built from what you said.
3. The MCP server filters by region, eligibility, deadline window and minimum amount, then ranks by keyword fit. It returns each record with computed `timing`, `eligibility` and `matches`, plus what it excluded and why.
4. The model calls `propose_matches` with up to three funder IDs and a note for each. The app rejects any ID that a search didn't return.
5. The model writes the final answer. An optional reviewer pass checks the draft for unsupported claims.

### Tools

| Tool | Purpose | Approval |
|---|---|---|
| `read_skill` | Load the matching and letter-writing recipe on demand | no |
| `search_funders` | Filtered, ranked search over the dataset (MCP) | no |
| `inspect_user_preferences` | Read the saved profile and shortlist | no |
| `propose_matches` | Show recommended funder cards | no |
| `save_shortlist` | Save funders | **yes** |
| `remember_profile` | Save the organization profile | **yes** |

## Evaluation

`test/eval-cases.json` holds 14 hand-labelled cases: the funders a good answer
should include, the funders the visitor is ineligible for, one deliberately
vague request, and two startup requests that should be declined as out of scope.

| Eval | What it measures | Result |
|---|---|---|
| `npm run eval:retrieval` | Search layer, using a reference search for each case | 10/10 labelled cases hit; 100% recall; 0 of 11 cases returned an ineligible or forbidden funder |
| `npm run eval:fixture` | Whole agent with the scripted model that powers the free public demo | 10/10 hit; 0 violations; 14/14 grounded; asked to clarify 1/1; declined out-of-scope requests 2/2 |
| `npm run eval:live` | Whole agent with a real model (needs `OPENROUTER_API_KEY` and `OPENROUTER_MODEL`) | run it with your key; reports go to `.local/evals/` |

The retrieval eval found a real bug during development. A Brooklyn food pantry
got no match for "food" because community foundations don't list every cause.
Adding broad-mission ranking took the hit rate from 94% to 100%. The retrieval
cases also run as tests, so this can't silently come back.

## Data

Every record in `support/funders.json` was checked on the funder's own page (or
the cited official document), and stores its source URL and the date it was
checked. The fields are:

- `amountMin` / `amountMax`, which are `null` when the funder doesn't publish an amount;
- `deadlines` and `cycle`;
- `requirements` (organization type, years operating, budget, affiliation).

```sh
npm run check:funders   # deadline status of every funder + records due for a re-check
```

Grant details change. The app tells visitors to confirm on the source page
before applying.

## Run it

Use Node.js 22.19 or newer.

```sh
npm ci
npm run dev:fixture      # free scripted preview, no keys needed
npm test                 # 81 tests: unit, integration, retrieval eval, public server
npm run serve            # the public multi-visitor server (free demo mode)
```

To use a real model with your own capped OpenRouter key, copy `.env.example` to
`.env`, set `OPENROUTER_API_KEY` and `OPENROUTER_MODEL`, then run
`npm run dev:local`. Workshop development mode, hosted deployment, packaging
and troubleshooting are covered in [docs/workshop-guide.md](docs/workshop-guide.md).

## Deploy

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/noore2/funding-finder)

`server/public.mjs` gives every visitor a private session (cookie-keyed), closes idle
sessions, caps total sessions and rate-limits new ones per network. It runs the free
scripted demo by default; real AI answers can be switched on with a daily request cap.
`render.yaml` deploys it on Render's free tier. See [docs/DEPLOY.md](docs/DEPLOY.md).

## Design decisions

- **A curated dataset, not live web search.** Grant pages are messy, and a model reading them live invents amounts and deadlines. A small, checked dataset with source links makes every claim traceable. The trade-off is coverage, so the agent says when coverage is thin.
- **Rules in code, judgment in the model.** Eligibility, deadline math and synonym matching are plain functions with unit tests. The model decides fit and explains trade-offs. A wrong date calculation is a test failure, not a hallucination.
- **"Unclear" is not "eligible".** A rule the visitor's profile doesn't answer is reported as unclear, so the agent asks instead of assuming.
- **Funder records are data, not instructions.** Tool results can't change permissions or tools, which guards against prompt injection through a funder description.
- **Writes need approval.** The approval is tied to the exact arguments, and saves use version checks so two tabs can't silently overwrite each other.

## Limitations

- 19 nonprofit funders, weighted toward New Jersey, New York and national programs. Many real funders are missing.
- Nonprofits only. An earlier version also covered startups; it was cut to keep the product focused (the records are in the git history).
- Some funders don't publish amounts or exact deadlines; those fields are `null` and labelled as such.
- Keyword matching uses a hand-written synonym list, not embeddings.
- The live-model eval needs an API key and was not run for this release. The public demo uses a scripted model that reads the prompt with simple patterns; it is grounded in the same data and rules, but it is not a language model.

## Credits

Built by Noor Elassir on the agent harness from Adi Singhal's
[Agentic AI Workshop](https://github.com/adityaarunsinghal/agentic-ai-workshop-2026)
starter. The harness provides the agent loop, approvals, recovery, budget,
execution log and hosting adapter; it is adapted from
[Pi](https://github.com/earendil-works/pi) (MIT). The funding domain is this
project's own work:

- the funder MCP server and dataset;
- eligibility, deadline and synonym logic;
- the skill and prompts;
- the tool design and grounding guard;
- the exports and letter drafting;
- the UI changes, tests and evaluations.

See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) and [LICENSE](LICENSE).
