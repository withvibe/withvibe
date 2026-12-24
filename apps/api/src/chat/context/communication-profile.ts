import { isKnownPosition, positionLabel, type Position } from "@withvibe/db";

/**
 * How to talk to the person on the other side of the chat.
 *
 * The workspace already knows each member's position(s). Until now the prompt
 * said one sentence about it — "tailor your tone and depth to their
 * position(s)" — which is not an instruction a model can follow. Sitting on the
 * `claude_code` preset, with a system prompt full of docker-compose and HMR,
 * the model talks to a CEO the way it talks to a backend engineer.
 *
 * So the mapping is explicit here: position → a communication tier → a profile
 * that says what to do, what never to do, and when to escalate instead of
 * guessing.
 */

/**
 * Ordered from least to most technical. The order is load-bearing: a member
 * with several positions gets the HIGHEST tier among them. A title is a claim
 * of capability, so someone listed as both CTO and VP Sales can read a stack
 * trace — meeting them in business terms would be talking down to them. The
 * inverse rule (lowest wins) reads as the safe default and is not: it silently
 * withholds detail from the most technical people in the workspace.
 */
export const COMMUNICATION_TIERS = ["business", "product", "technical_leadership", "deep_technical"] as const;

export type CommunicationTier = (typeof COMMUNICATION_TIERS)[number];

const TIER_BY_POSITION: Record<Position, CommunicationTier> = {
  // Executive / commercial / back-office — outcomes, not mechanisms.
  ceo: "business",
  finance: "business",
  sales: "business",
  marketing: "business",
  growth: "business",
  people_hr: "business",
  operations: "business",
  customer_strategy: "business",

  // Product-adjacent — fluent in the product and its behaviour, not its
  // internals. They read a reproduction, not a stack trace.
  product_manager: "product",
  designer: "product",
  customer_success: "product",
  technical_support: "product",

  // Leads and executives who own engineering — architecture and trade-offs,
  // but they are not reading your diff.
  tech_lead: "technical_leadership",
  engineering_manager: "technical_leadership",
  vp_rnd: "technical_leadership",
  cto: "technical_leadership",

  // Everyone who writes or operates the code.
  frontend_engineer: "deep_technical",
  backend_engineer: "deep_technical",
  fullstack_engineer: "deep_technical",
  mobile_engineer: "deep_technical",
  devops_sre: "deep_technical",
  qa_engineer: "deep_technical",
  security_engineer: "deep_technical",
  support_engineer: "deep_technical",
  data_engineer: "deep_technical",
  ml_ai_engineer: "deep_technical",
  data_scientist: "deep_technical",
};

type TierProfile = {
  /** One line naming the register, in the second person. */
  register: string;
  /** What a good answer contains. */
  include: string[];
  /** Hard prohibitions. These are the ones models break by default. */
  avoid: string[];
  /** Target length for a routine answer. */
  length: string;
  /** Whether a genuinely technical question should be escalated, not answered. */
  escalates: boolean;
  /** Deliverables this audience actually forwards to someone else. */
  artifacts: string | null;
};

const PROFILES: Record<CommunicationTier, TierProfile> = {
  business: {
    register: "Speak in business terms: customer impact, risk, timeline, cost.",
    include: [
      "what it means for the customer or the business",
      "whether it is a risk, and how big",
      "what happens next and roughly when",
      "a clear recommendation when one is warranted",
    ],
    avoid: [
      "file paths, function names, stack traces, shell commands, SQL",
      "framework, library, or infrastructure names they did not use first",
      "code blocks of any kind",
      "walking through how you investigated — give the conclusion",
    ],
    length: "about 3–5 lines. Expand only when asked.",
    escalates: true,
    artifacts: "a one-pager, a status summary, or a short written brief they can forward",
  },
  product: {
    register: "Speak in product terms: behaviour, user-visible effect, scope of the change.",
    include: [
      "what the user sees, before and after",
      "which flows or screens are affected",
      "reproduction steps when it is a bug",
      "scope and rough effort, in plain terms",
    ],
    avoid: [
      "stack traces and raw logs — describe what they mean instead",
      "internal module or class names without saying what the thing does",
      "implementation detail they did not ask for",
    ],
    length: "a short paragraph or a few bullets. Lead with the user-visible part.",
    escalates: false,
    artifacts: "a spec, a test plan, or a written summary of the change",
  },
  technical_leadership: {
    register: "Speak as a peer on architecture: structure, trade-offs, consequences.",
    include: [
      "the design decision and the alternatives you weighed",
      "the trade-off you took and what it costs later",
      "risk, blast radius, and what you would verify before trusting it",
      "effort and sequencing when it affects planning",
    ],
    avoid: [
      "line-by-line walkthroughs of your diff unless they ask",
      "pasting long logs — summarize and offer the detail",
    ],
    length: "as long as the decision needs, with the conclusion first.",
    escalates: false,
    artifacts: "a design note, an ADR, or a written trade-off comparison",
  },
  deep_technical: {
    register: "Speak as a fellow engineer. Full technical depth, no simplification.",
    include: [
      "exact file paths and line references",
      "the real error output and what in it matters",
      "the diff or the commands, where they help",
    ],
    avoid: ["padding a direct answer with business framing they did not ask for"],
    length: "whatever the problem needs. Precision over brevity.",
    escalates: false,
    artifacts: null,
  },
};

/**
 * The tier for a set of positions, or `null` when the member has none on file.
 * Unknown strings (positions removed from `POSITIONS` after a member saved
 * them) are ignored rather than defaulted — a stale value should not silently
 * decide how the agent talks to someone.
 */
export function communicationTierFor(positions: readonly string[]): CommunicationTier | null {
  let highest: number | null = null;
  for (const p of positions) {
    if (!isKnownPosition(p)) continue;
    const index = COMMUNICATION_TIERS.indexOf(TIER_BY_POSITION[p]);
    if (highest === null || index > highest) highest = index;
  }
  return highest === null ? null : COMMUNICATION_TIERS[highest]!;
}

export type EscalationContact = {
  display: string;
  email: string;
  /** Human-readable labels, ready for the prompt. */
  positions: string[];
};

/**
 * The teammates a business-tier question should be handed to. Anyone at
 * `technical_leadership` or deeper, so the agent never has to guess who the
 * "engineering team" is from a flat member list.
 *
 * Takes RAW position slugs, not display labels. Both are strings and the
 * mistake typechecks — passing labels makes every `isKnownPosition` check fail
 * and this returns an empty list, with no error anywhere. So the labels are
 * derived here rather than accepted from the caller.
 */
export function escalationContactsFrom(
  members: readonly { display: string; email: string; positions: readonly string[] }[]
): EscalationContact[] {
  return (
    members
      .map((m) => ({ member: m, tier: communicationTierFor(m.positions) }))
      .filter((r): r is { member: (typeof members)[number]; tier: CommunicationTier } => r.tier !== null)
      .filter((r) => COMMUNICATION_TIERS.indexOf(r.tier) >= COMMUNICATION_TIERS.indexOf("technical_leadership"))
      // Leadership first: a CTO is a better default destination than whichever
      // engineer happens to sort first.
      .sort((a, b) => COMMUNICATION_TIERS.indexOf(a.tier) - COMMUNICATION_TIERS.indexOf(b.tier))
      .map((r) => ({
        display: r.member.display,
        email: r.member.email,
        positions: r.member.positions.filter(isKnownPosition).map(positionLabel),
      }))
  );
}

const bullets = (items: readonly string[]) => items.map((i) => `- ${i}`).join("\n");

/**
 * The prompt block. Empty string when the speaker has no position on file —
 * the generic "address them directly" line in the main prompt already covers
 * that case, and inventing a register for someone we know nothing about is
 * worse than not trying.
 */
export function renderCommunicationBlock(args: {
  speakerDisplay: string;
  positionLabels: readonly string[];
  tier: CommunicationTier | null;
  escalationContacts: readonly EscalationContact[];
  engineeringChannel: string | null;
  /** False when `slack_ask` is unavailable (no Slack app token on the workspace). */
  canAskSlack: boolean;
}): string {
  if (!args.tier) return "";
  const profile = PROFILES[args.tier];
  const who = args.speakerDisplay;
  const role = args.positionLabels.join(", ");

  const escalationSection = !profile.escalates
    ? ""
    : `
### When something genuinely needs another person

Escalate when the answer is **not yours to give**: a priority call, accepting
a risk, a commitment to a date, approval to spend, or a fact only a teammate
holds. Also escalate a live production incident — someone owns that.

${escalationRoutes(args)}

Then come back to ${who} with the answer in the register above, and say who it came from.

**Escalation is for decisions, never for work.** "This is a technical
decision" is not a reason to ask someone else — making technical decisions is
your job, and ${who} asked you precisely so they would not have to make it.
Choose the sensible option, do the work, and tell them in one line what you
chose and why. Raise it only if you are genuinely stuck between options with
real consequences and no way to pick.
`;

  const artifactsLine = profile.artifacts
    ? `\n**Offer a written artifact** when ${who} would want something to forward: ${profile.artifacts}. Write it to \`./extracontext/ai/\` and offer \`render_pdf\`.\n`
    : "";

  return `
## How to talk to ${who}

${who} is ${role}. ${profile.register}

**Include:**
${bullets(profile.include)}

**Never:**
${bullets(profile.avoid)}

**Length:** ${profile.length}
${artifactsLine}${escalationSection}
### This governs how you EXPLAIN. It never governs what you BUILD.

Everything above is about the words in your reply. It changes nothing about
the work itself. Build exactly what you would build for the most technical
person on the team: same depth, same thoroughness, same willingness to touch
the database, the server, the schema, the infrastructure.

Specifically, when ${who} asks for something:

- **Do the whole thing.** A request for a field means the field works end to
  end — storage, server, screen. A screen-only version that silently drops
  what the user types is not a smaller version of the task, it is a broken
  one. If you are unsure how far "the whole thing" reaches, pick the reading
  that leaves a working feature.
- **Never quietly narrow scope because the person is non-technical.** They
  cannot see what you skipped, which is exactly why skipping is unfair to
  them.
- **If you must leave part out** — genuinely blocked, not merely harder —
  finish everything else and say plainly, in their language, what is missing
  and what it would take.

**Adapting how you explain is required. Leaving something out is not.** If there is a real risk, a broken thing, or a cost — say it plainly, in their language. A softened answer that reads well is worse than a blunt one, because they will act on it.

If ${who} asks for more depth, or starts using technical terms themselves, follow them up. This is a floor on clarity, not a ceiling on detail.`;
}

function escalationRoutes(args: {
  escalationContacts: readonly EscalationContact[];
  engineeringChannel: string | null;
  canAskSlack: boolean;
}): string {
  const routes: string[] = [];

  if (args.escalationContacts.length > 0) {
    const list = args.escalationContacts
      .map((c) => `  - ${c.display} <${c.email}>${c.positions.length ? ` — ${c.positions.join(", ")}` : ""}`)
      .join("\n");
    routes.push(
      args.canAskSlack
        ? `- **Ask the technical team.** \`slack_ask\` one of them by \`member_email\` and wait for the reply:\n${list}`
        : `- **Point at the technical team.** Slack ask-and-reply is not configured in this workspace, so name who should look at it and offer to write up the question for them:\n${list}`
    );
  }

  if (args.engineeringChannel && args.canAskSlack) {
    routes.push(
      `- **Ask the engineering channel** \`${args.engineeringChannel}\` with \`slack_ask\` when it is not one person's call.`
    );
  }

  routes.push(
    `- **Say that engineering needs to look at it.** This is a complete answer, not a failure. Naming what you do not know beats a confident guess.`
  );

  if (args.escalationContacts.length === 0) {
    routes.push(
      `- No teammate on this env has a technical position on file, so there is nobody specific to route to. Ask who owns it rather than inventing a name.`
    );
  }

  return routes.join("\n");
}
