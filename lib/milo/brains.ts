// Real brains for real capabilities.
//
// WHY THIS FILE EXISTS
// Until now every capability in lib/engine.ts returned hardcoded template text:
// the "market research brief" was the same five bullets for every business, and
// the candle seller and the SaaS founder got identical copy. That is the single
// biggest gap between "an AI employee" and "a form that fills itself in".
//
// This module asks a live model for the actual content of each kind, validates
// the shape it gets back, and falls back to the deterministic template when the
// model is unavailable, slow, or returns something unusable.
//
// THE RULES THAT KEEP IT HONEST
//   · Nothing invented that could be a lie: no fake prices, testimonials,
//     statistics, awards, or competitor claims. The prompt says so, and the
//     guard in lib/harness.ts checks the output.
//   · A model failure is never disguised as success. It degrades to the
//     template and says `engine: "template"` so the UI can tell the user which
//     one they got.
//   · Output size is capped. A model that rambles costs the user latency and
//     tokens, and nobody reads a 2000-word FAQ.
//   · Ads are still drafts. This module writes the brief; nothing here can
//     spend money and nothing here reaches an ad network.
//
// The artifact shape is unchanged: { title, summary, blocks[], markdown }.
// Everything downstream (Documents, the run view, the slides) already reads it,
// so this is a drop-in replacement for runCapability().

import { nvidiaChat, extractJson, modelId, isConfigured } from "@/lib/nvidia";
import type { Artifact } from "@/lib/engine";

/** Kinds worth spending a model call on. Everything else stays deterministic. */
export const LIVE_KINDS = new Set([
  "idea.generate",
  "idea.validate",
  "research.market",
  "research.competitors",
  "plan.business",
  "plan.pitch",
  "brand.name",
  "doc.catalogue",
  "support.faq",
  "outreach.draft",
  "social.draft",
  "email.reply",
  "report.weekly",
  "ad.plan",
  "leads.find",
  "site.generate",
]);

/**
 * How long a single capability may spend on the model.
 *
 * Chosen against the measured latency budget: the chat stream has a 120s wall
 * and an autonomous run does 2–3 capabilities inside a 300s function. 45s per
 * capability leaves room for a fallback and the rest of the run to finish. A
 * model that needs longer than this is not usable for interactive work, so we
 * stop waiting rather than leave the user on a spinner.
 */
const CAP_TIMEOUT_MS = 45_000;

/** A spec field is what the model must return. Kept deliberately small. */
type Spec = {
  /** Headline for the artifact — what the model writes first. */
  title: string;
  /** One sentence the user reads before opening anything. */
  summary: string;
  /** between 2 and 6 sections, each a heading and 2–5 sentences or bullets */
  blocks: string;
  /** anything kind-specific the UI or a later step needs */
  extra?: string;
};

const SPECS: Record<string, Spec> = {
  "idea.generate": {
    title: "5 ideas for {subject}",
    summary: "Five concrete businesses this person could start, each with a named buyer and a price.",
    blocks:
      "Exactly 5 sections. Each heading is the idea name. Each body states: who buys it, what it costs, why it wins, and the first step this week. Specific to the niche and budget given.",
  },
  "idea.validate": {
    title: "Honest read on {subject}",
    summary: "Whether this is worth the next month, what could kill it, and the cheapest test.",
    blocks:
      "Sections: Verdict (say plainly if it is weak), Riskiest assumption, Cheapest test that would prove it wrong, What would make me say no.",
  },
  "research.market": {
    title: "Market brief — {subject}",
    summary: "Who is buying, what they pay, and the channel that reaches them cheapest.",
    blocks:
      "Sections: Demand signals, Who pays and how much, Where they already are, The wedge, What I could not verify. Never state a market size you cannot source — say 'not verified' instead.",
  },
  "research.competitors": {
    title: "Competitor teardown — {subject}",
    summary: "How the alternatives are positioned, where they are weak, and where you fit.",
    blocks:
      "3-5 named competitor types (describe by positioning, not invented company names). Each body: what they offer, who they serve, their weakness. Then a final section: the gap you can own.",
  },
  "plan.business": {
    title: "Plan — {subject}",
    summary: "The model, the price, the costs, and the first 30 days in order.",
    blocks:
      "Sections: What is sold and to whom, Pricing and unit economics, Costs to start, First 30 days (a numbered week-by-week list), What has to be true for month 3. Do not invent precise costs — give ranges and say what to confirm.",
  },
  "plan.pitch": {
    title: "Pitch — {subject}",
    summary: "A 6-slide narrative with a real ask.",
    blocks:
      "6 sections, one per slide: Problem, What you do, Why now, Traction (say 'none yet' if none), Market and model, The ask. Short lines. No buzzwords.",
  },
  "brand.name": {
    title: "Name directions — {subject}",
    summary: "Five name candidates with the reasoning, and how to check one is free.",
    blocks:
      "5 sections, candidate name as heading, body: why it fits, the risk (spelling, meaning in another language), and what to check before committing. Then one section on how to test a name in a week for under $50.",
  },
  "doc.catalogue": {
    title: "Catalogue — {subject}",
    summary: "Products, prices and how they are described to a buyer.",
    blocks:
      "One section per product: name, one-line description a buyer would read, price framing, and what makes it different. If no price was given, say 'price to be set' rather than inventing one.",
  },
  "support.faq": {
    title: "Answers — {subject}",
    summary: "The questions customers actually ask, answered in the owner's voice.",
    blocks:
      "5-8 sections, question as heading, answer 1-3 sentences. Cover: price, delivery time, returns, what happens if something is wrong, and how to reach a human. Do not promise policies the owner has not set — phrase as 'we' only where obvious.",
  },
  "outreach.draft": {
    title: "Outreach — {subject}",
    summary: "A short, specific message that does not read like a template.",
    blocks:
      "Sections: The message (under 120 words, one clear ask, no hype), Subject line options (3), Who to send it to and why them, Follow-up after 4 days (2 sentences), What not to say.",
  },
  "social.draft": {
    title: "Posts — {subject}",
    summary: "Three posts that sound like a person, not a brand account.",
    blocks:
      "3 sections, one per post. Each body is the post text ready to paste, under 60 words, plus a one-line note on why it should work. No hashtag spam, no emoji strings, no 'game-changer'.",
  },
  "email.reply": {
    title: "Reply — {subject}",
    summary: "An answer that resolves the question and keeps the customer.",
    blocks:
      "Sections: The reply (under 140 words, plain, warm, no corporate filler), What I assumed, What to change if that assumption is wrong.",
  },
  "report.weekly": {
    title: "This week — {subject}",
    summary: "What moved, what did not, and the one thing to do next.",
    blocks:
      "Sections: Scoreboard (list the metrics that matter for this business), What moved and why, What stalled, The one thing next week. Never invent numbers — if you have no data say 'no data yet' and say what to start measuring.",
  },
  "ad.plan": {
    title: "Ad brief — {subject}",
    summary: "A brief you launch yourself. Nothing here is live and nothing has been spent.",
    blocks:
      "Sections in this order: Who to target (one narrow audience, and why narrow at this budget); Ad A — the problem (write the actual headline and first line, 2 sentences max); Ad B — the proof (a real customer's words framed as copy, or a concrete fact about the product); Ad C — the offer (price and what they get, written plainly); Budget, honestly (one ad set, how many days before judging, what to spend per day); Kill criteria (three numbers that mean stop). Write the ad copy itself, ready to paste — never describe what an ad could say.",
  },
  "leads.find": {
    title: "Where your buyers are — {subject}",
    summary: "Specific places to find people with the problem, and the first message.",
    blocks:
      "Sections: Where they already gather (name the kind of place: a subreddit category, a local group, a directory), What to look for in a prospect, The first message, How to qualify in 60 seconds. Do not invent URLs or company names.",
  },
  "site.generate": {
    title: "Site copy — {subject}",
    summary: "The words for the page: headline, subhead, sections, FAQ.",
    blocks:
      "Sections: Headline and subhead, then 3 body sections, then 3 FAQs. Short paragraphs. Buyers are busy. No invented prices, guarantees or awards.",
  },
};

/**
 * Blocks that MUST appear in the finished artifact, whatever the model returns.
 *
 * Some statements are not content the model gets to decide about. "Foundly does
 * not spend your money" is a fact about the product; if the model drops it, the
 * brief reads like a campaign we ran. So these are prepended after generation
 * and any model block that duplicates them is removed.
 *
 * This is deliberately structural rather than a prompt instruction: prompts are
 * suggestions, and a disclosure that depends on a model remembering it is not a
 * disclosure.
 */
const REQUIRED_BLOCKS: Record<string, { heading: string; body: string }[]> = {
  "ad.plan": [
    {
      heading: "This is a brief, not a campaign",
      body:
        "Foundly does not run ads, has no ad account connected to this business, and has not spent any money. " +
        "You take this to Instagram or Google yourself and decide what to launch, at what price, for how long.",
    },
  ],
};

/**
 * Summaries that are a statement of fact about the product, not content.
 *
 * The model writes a nice summary, but for ads the summary is the line a reader
 * sees first — and it must never imply we ran a campaign. So it is pinned, the
 * same way the disclosure block is.
 */
const REQUIRED_SUMMARY: Record<string, string> = {
  "ad.plan": "A brief you launch yourself. Nothing here is live and nothing has been spent.",
};

/** Pull the subject out of whatever the caller passed. */
function subjectOf(inputs: Record<string, string>): string {
  return (
    inputs.businessName || inputs.business || inputs.idea || inputs.niche ||
    inputs.name || inputs.topic || inputs.product || "your business"
  ).slice(0, 120);
}

/**
 * Everything the user told us, as one block of brief. Sending only the "idea"
 * field and dropping the audience/price/tone is what made outputs generic.
 */
function briefOf(inputs: Record<string, string>): string {
  const skip = new Set(["op", "kind"]);
  const lines = Object.entries(inputs)
    .filter(([k, v]) => v && String(v).trim() && !skip.has(k))
    .map(([k, v]) => `${k}: ${String(v).slice(0, 400)}`);
  return lines.length ? lines.join("\n") : "(no details given — work from the subject above)";
}

function promptFor(kind: string, spec: Spec, inputs: Record<string, string>) {
  const subject = subjectOf(inputs);
  return `You are Milo, an operator working for the owner of a small business. Write the actual content for this job — not advice about how to do it, and not a description of what you would write.

JOB: ${kind}
WHAT THIS JOB PRODUCES: ${spec.summary}
STRUCTURE: ${spec.blocks}

BRIEF
${briefOf(inputs)}

HARD RULES
- Return ONLY JSON: {"title":"","summary":"","blocks":[{"heading":"","body":""}]}
- "blocks" holds 2 to 6 entries. Each body is 1 to 4 sentences, or a short "\\n- " bulleted list. No markdown headings inside body.
- Be specific to the brief. A candle seller and a SaaS founder must get different words. Never write [placeholder] or TODO.
- NEVER invent a price, statistic, award, testimonial, guarantee, competitor revenue or legal/financial claim. If a number is not in the brief, describe the decision instead of the number.
- British spelling is fine, be direct, no hype adjectives ("game-changing", "seamless", "revolutionary" are banned).
- The owner reads this on a phone: sentences must be short.`;
}

/** Reject the outputs that are worse than the template. */
function validate(raw: any): { title: string; summary: string; blocks: { heading: string; body: string }[] } | null {
  if (!raw || typeof raw !== "object") return null;
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  if (!title || title.length < 4 || title.length > 200) return null;
  if (!summary || summary.length < 10 || summary.length > 600) return null;
  if (!Array.isArray(raw.blocks)) return null;

  const blocks = raw.blocks
    .filter((b: any) => b && typeof b.heading === "string" && typeof b.body === "string")
    .map((b: any) => ({
      heading: b.heading.trim().slice(0, 120),
      body: b.body.trim().slice(0, 2400),
    }))
    .filter((b: Block) => b.heading.length > 1 && b.body.length > 10)
    .slice(0, 6);

  if (blocks.length < 2) return null;
  return { title, summary, blocks };
}

/**
 * Banned-content guard.
 *
 * The prompt says "never invent prices, testimonials or statistics". Models
 * still do it, so the output is checked for the tells: a guarantee, a percentage
 * the brief never contained, a fake testimonial, an award. When it trips we keep
 * the template — a plausible-sounding invented statistic on a customer-facing
 * page is worse than bland but true copy.
 */
const TELLS: [string, RegExp][] = [
  ["testimonial", /\b(?:"[^"]{15,}"\s*—\s*[A-Z][a-z]+|as seen in|featured in)\b/i],
  ["guarantee", /\b(?:we guarantee|100% (?:satisfaction|money[- ]back)|risk[- ]free|guaranteed results)\b/i],
  ["award", /\b(?:award[- ]winning|#1 (?:rated|choice)|best[- ]selling in)\b/i],
  ["why-now market number", /\b\d{2,}% (?:of|annual|growth|market)\b/i],
];

function tripsGuard(text: string): string | null {
  for (const [name, re] of TELLS) if (re.test(text)) return name;
  return null;
}

/**
 * Add the mandatory blocks and remove model-written duplicates.
 *
 * Duplicate detection is on the heading only, because that is the part a reader
 * would see repeated; a model that heads a section "This is a brief, not a
 * campaign" is trying to write the disclosure itself, and ours wins.
 */
function withRequired(kind: string, blocks: Block[]): Block[] {
  const required = REQUIRED_BLOCKS[kind];
  if (!required?.length) return blocks;

  const requiredKeys = required.map((r) => r.heading.toLowerCase());
  const kept = blocks.filter((b) => {
    const h = b.heading.toLowerCase();
    return !requiredKeys.some((k) => h.includes(k.slice(0, 18)) || k.includes(h.slice(0, 18)));
  });

  // Budget: never let the artifact exceed 6 sections once ours are added.
  return [...required, ...kept].slice(0, 6);
}

/**
 * Ask the model for a real artifact.
 *
 * Returns `null` on any failure so the caller can fall back. The caller is
 * responsible for recording which engine actually produced the text — we never
 * report a fallback as a model result.
 */
export async function liveArtifact(
  kind: string,
  inputs: Record<string, string>
): Promise<Artifact | null> {
  const spec = SPECS[kind];
  if (!spec || !isConfigured()) return null;

  const r = await nvidiaChat({
    messages: [{ role: "user", content: promptFor(kind, spec, inputs) }],
    json: true,
    temperature: 0.55,
    maxTokens: 1600,
    timeoutMs: CAP_TIMEOUT_MS,
  });

  if (!r.ok) return null;

  const parsed = extractJson<any>(r.text);
  const clean = validate(parsed);
  if (!clean) return null;

  const joined = [clean.title, clean.summary, ...clean.blocks.map((b) => `${b.heading} ${b.body}`)].join("\n");
  const tripped = tripsGuard(joined);
  if (tripped) {
    // Keep the shape but drop the offending block rather than losing everything.
    const safeBlocks = clean.blocks.filter((b: Block) => !tripsGuard(`${b.heading} ${b.body}`));
    if (safeBlocks.length < 2) return null;
    const summary = REQUIRED_SUMMARY[kind] ?? clean.summary;
    return toArtifact(clean.title, summary, withRequired(kind, safeBlocks), r.model, "model, some claims removed");
  }

  const summary = REQUIRED_SUMMARY[kind] ?? clean.summary;
  return toArtifact(clean.title, summary, withRequired(kind, clean.blocks), r.model, "model");
}

type Block = { heading: string; body: string };

function toArtifact(
  title: string,
  summary: string,
  blocks: Block[],
  model: string,
  note: string
): Artifact {
  const markdown = [`# ${title}`, "", summary, "", ...blocks.map((b) => `## ${b.heading}\n\n${b.body}\n`)].join("\n");
  return {
    title,
    summary,
    blocks,
    markdown,
    meta: { engine: note, model, generated_at: new Date().toISOString(), live: true },
  };
}

/** For tests and diagnostics: which kinds will actually call a model. */
export function liveKinds(): string[] {
  return [...LIVE_KINDS].filter((k) => k in SPECS);
}

export { modelId as liveModelId };
