import {
  REGION_ALIASES,
  SYNONYM_GROUPS,
  normalize,
  normalizeRegion,
} from "../support/funding-logic.mjs";
/**
 * Scripted responses for an explicit, free preview.
 * These completions are scripted. They make no network calls.
 */
import { randomUUID } from "node:crypto";

export function textFrame(text) {
  return `data: ${JSON.stringify({
    choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }],
  })}\n\ndata: [DONE]\n\n`;
}

export function toolFrame(name, args) {
  return `data: ${JSON.stringify({
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id: randomUUID(),
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
  })}\n\ndata: [DONE]\n\n`;
}

/**
 * A scripted stand-in for the model's judgment: pick search terms by looking
 * for known vocabulary in the visitor's words. Real models do this far better;
 * this only keeps the free preview's results relevant to the prompt.
 */
export function scriptedSearchTerms(text) {
  const haystack = normalize(text);
  const keywords = [];
  for (const group of SYNONYM_GROUPS) {
    const term = group.find((item) => haystack.includes(normalize(item)));
    if (term && keywords.length < 5) keywords.push(term);
  }
  const alias = Object.keys(REGION_ALIASES)
    .concat(["nj", "ny"])
    .sort((a, b) => b.length - a.length)
    .find((name) => haystack.includes(normalize(name)));
  const region = alias ? normalizeRegion(alias).toUpperCase() : "";
  const profile = scriptedProfile(text);
  const days = haystack.match(/ (?:next|within|in) (?:the next )?(\d{1,3}) days /)?.[1];
  const soon = days ? Number(days) : / this month | next month /.test(haystack) ? 31 : undefined;
  return {
    keywords,
    region: region === "US" ? "" : region,
    ...(Object.keys(profile).length ? { profile } : {}),
    ...(soon ? { openWithinDays: Math.min(366, Math.max(1, soon)) } : {}),
  };
}

/** Dollar amounts like "$200,000", "$1.5M" or "$30k". */
function dollars(match) {
  if (!match) return undefined;
  const value = Number(match[1].replaceAll(",", ""));
  const unit = (match[2] ?? "").toLowerCase();
  const scale = unit.startsWith("m") ? 1e6 : unit === "k" ? 1e3 : 1;
  return Number.isFinite(value) ? Math.round(value * scale) : undefined;
}

/**
 * The facts a model would pass as the search profile, read with simple
 * patterns. Only what the visitor actually wrote; nothing is guessed.
 */
export function scriptedProfile(text) {
  const lower = text.toLowerCase();
  const profile = {};
  if (/501\s*\(?\s*c\s*\)?\s*\(?\s*3\s*\)?/.test(lower)) profile.orgType = "nonprofit-501c3";
  else if (/fiscal(ly)? sponsor/.test(lower)) profile.orgType = "fiscally-sponsored";
  else if (/\b(teacher|educator|postdoc|researcher|phd student)\b/.test(lower)) profile.orgType = "individual";
  else if (/\b(startup|company|llc|inc)\b/.test(lower)) profile.orgType = "for-profit";
  const age = lower.match(/\b(?:i'?m|i am)\s+(?:an?\s+)?(\d{2})[- ]year[- ]old/);
  if (age) profile.founderAge = Number(age[1]);
  const years = lower.match(/\b(\d{1,3})[- ]years?[- ](?:old|running|operating|in operation)/);
  if (years && !age) profile.yearsOperating = Number(years[1]);
  else if (/\b(just started|this year|brand new|newly formed)\b/.test(lower)) profile.yearsOperating = 0;
  const budget = dollars(
    lower.match(/\$\s?([\d,.]+)\s*(k|m|million)?\s*(?:annual\s+|yearly\s+)?budget/) ??
      lower.match(/budget (?:of |about |around |is )?\$\s?([\d,.]+)\s*(k|m|million)?/),
  );
  if (budget) profile.annualBudget = budget;
  if (/\bprototype\b/.test(lower)) profile.stage = "prototype";
  else if (/\brevenue\b/.test(lower)) profile.stage = "revenue";
  else if (/\b(just an idea|an idea|idea stage)\b/.test(lower)) profile.stage = "idea";
  if (/\bnyu\b/.test(lower)) profile.affiliation = "NYU";
  if (/\bnca\b|accredited children'?s advocacy/.test(lower)) profile.affiliation = "NCA member";
  return profile;
}

/**
 * The lane a model would pick from the visitor's own words. Clear startup or
 * nonprofit wording wins over the page's lane setting; with neither (or both),
 * the setting decides.
 */
const STARTUP_WORDS =
  /\b(start-?ups?|company|companies|co-?founders?|founders?|founding|llc|inc|seed|pre-?seed|series [ab]|venture|vcs?|investors?|angel|accelerators?|sbir|sttr|biotech|medtech|healthtech|fintech|saas|for-profit)\b/;
const NONPROFIT_WORDS =
  /\b(non-?profits?|not-for-profit|501\s*\(?c\)?\s*\(?3\)?|charity|charities|charitable|fiscal(ly)? sponsor(ed)?|ngos?)\b/;
export function scriptedLane(text, fallback = "nonprofit") {
  const lower = text.toLowerCase();
  const startup = STARTUP_WORDS.test(lower);
  const nonprofit = NONPROFIT_WORDS.test(lower);
  if (startup && !nonprofit) return "startup";
  if (nonprofit && !startup) return "nonprofit";
  return fallback;
}

/** A request with nothing to search on gets one question back, as the skill says. */
export function needsClarifying(text) {
  const terms = scriptedSearchTerms(text);
  return (
    terms.keywords.length === 0 &&
    !terms.region &&
    !terms.profile &&
    !/funder id fund-/.test(text) &&
    text.trim().split(/\s+/).length < 12
  );
}

/** What the preview says when the curated list has nothing that fits. */
export function noMatchAnswer(args, observation = {}) {
  const topic = args.keywords?.length ? ` for ${args.keywords.join(", ")}` : "";
  const where = args.region ? ` in ${args.region}` : "";
  const ruledOut = observation.excluded?.length ?? 0;
  return [
    `Scripted preview: none of the hand-checked ${args.lane} funders fit${topic}${where} yet.`,
    ruledOut
      ? `${ruledOut} were ruled out by what you told me (open the Details to see why).`
      : "",
    "The list is small and still growing, so this is a gap in coverage, not a sign that no funding exists. Try broader words, or switch lanes if that was wrong.",
  ]
    .filter(Boolean)
    .join(" ");
}

/** A letter of inquiry built only from the funder's record. */
export function scriptedLetter(record) {
  const amount =
    record.amountMax != null
      ? `a grant of [amount, up to $${record.amountMax.toLocaleString("en-US")}]`
      : "[amount]";
  return [
    `Scripted preview: a draft letter of inquiry to ${record.title}, built only from its record. Replace every [bracketed] part, and check the funder's own instructions first: ${record.canonicalUrl}`,
    "",
    "---",
    "",
    `Dear ${record.title.split(":")[0]} team,`,
    "",
    `I am writing on behalf of [organization name], [one-sentence mission]. We are requesting ${amount} to support [program name], which [what the program does and for whom].`,
    "",
    `Your focus on ${record.focus.filter((f) => f !== "broad-mission").slice(0, 3).join(", ")} matches our work: [one or two sentences connecting the program to that focus, with a concrete result such as the number of people served].`,
    "",
    `We understand that ${record.eligibility.charAt(0).toLowerCase()}${record.eligibility.slice(1)} [Confirm that you meet this.]`,
    "",
    "We would welcome the chance to send a full proposal or to talk about the program.",
    "",
    "Sincerely,",
    "[Name], [title]",
    "[Email] · [phone]",
    "",
    "---",
    "",
    `Timing: ${record.deadline}. Checked ${record.retrievedAt}; confirm on the source page before sending.`,
  ].join("\n");
}

/** Follow the same small recipe so the harness is easy to inspect. */
export function fixtureCompletion(payload) {
  if (payload.messages[0].content.startsWith("Review a funding"))
    return textFrame(
      "Scripted review: these matches come from the curated funder list. Confirm any amount or deadline on the funder's own page.",
    );

  const contextMessage = payload.messages.find(
    (message) =>
      message.role === "user" &&
      message.content.startsWith("Application context for this search:\n"),
  );
  const context = contextMessage
    ? JSON.parse(contextMessage.content.split("\n").slice(1).join("\n"))
    : {};
  let records = context.fixedWorkflowEvidence ?? [];
  let lastSearch;
  for (const message of payload.messages) {
    if (message.role !== "tool") continue;
    try {
      const observation = JSON.parse(message.content);
      if (Array.isArray(observation.records)) {
        records = observation.records;
        lastSearch = observation;
      }
    } catch {
      // Skill text is an observation too, but it is not a source batch.
    }
  }
  const answer = () =>
    textFrame(
      "Scripted preview: these funders come from the curated list (checked on the date shown). Confirm deadlines on each source page.\n\n" +
        records
          .slice(0, 3)
          .map((record) => `- [${record.title}](${record.canonicalUrl}) (${record.awardRange})`)
          .join("\n"),
    );
  if (payload.tool_choice === "none") return answer();
  const last = payload.messages.at(-1);
  const previousCall = [...payload.messages]
    .reverse()
    .find((message) => message.role === "assistant" && message.tool_calls)
    ?.tool_calls.at(-1);
  const user = [...payload.messages]
    .reverse()
    .find(
      (message) =>
        message.role === "user" &&
        !message.content.startsWith("Application context for this search:\n"),
    );

  const userText = user?.content ?? "";
  const letterFor = userText.match(/funder id (fund-[a-z0-9-]+)/)?.[1];
  if (last.role === "user" && !letterFor && needsClarifying(userText))
    return textFrame(
      "Happy to help. Is this for a nonprofit or a startup, and what is the money for? It also helps to know where you are (for example NJ or NYC), how long you've been operating, and your annual budget or stage.",
    );
  if (last.role === "user")
    return toolFrame("read_skill", { name: "funding-lanes" });
  if (previousCall?.function.name === "read_skill" && letterFor)
    return toolFrame("search_funders", {
      lane: letterFor.startsWith("fund-su-") ? "startup" : "nonprofit",
      count: 1,
      keywords: [],
      region: "",
      ids: [letterFor],
    });
  if (previousCall?.function.name === "search_funders" && letterFor && records[0])
    return textFrame(scriptedLetter(records[0]));
  if (previousCall?.function.name === "read_skill")
    return toolFrame("search_funders", {
      lane: scriptedLane(user?.content ?? "", context.requestedListing?.lane ?? "nonprofit"),
      count: context.requestedListing?.count ?? 3,
      ...scriptedSearchTerms(user?.content ?? ""),
    });
  // A search that found nothing gets an honest answer, not unrelated funders.
  if (previousCall?.function.name === "search_funders" && records.length === 0)
    return textFrame(noMatchAnswer(JSON.parse(previousCall.function.arguments), lastSearch));
  if (previousCall?.function.name === "search_funders")
    return toolFrame("propose_matches", {
      recommendations: records.slice(0, 3).map((record) => ({
        sourceId: record.id,
        note: "A scripted recommendation from the returned record.",
      })),
    });
  if (
    previousCall?.function.name === "propose_matches" &&
    user?.content.toLowerCase().includes("save")
  )
    return toolFrame("save_shortlist", {
      sourceIds: records.slice(0, 3).map((record) => record.id),
    });
  return answer();
}
