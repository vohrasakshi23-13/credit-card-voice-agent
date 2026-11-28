// Builds what Riya sees on every turn: her rules (always on) plus the knowledge-base
// chunks retrieved for this turn.
import { loadKnowledgeBase } from "./kb.mjs";

const kb = loadKnowledgeBase();
const alwaysOnText = kb.alwaysOn.map((c) => c.text).join("\n\n");
const cardSheets = Object.fromEntries(kb.chunks.filter((c) => c.id.startsWith("CARD-")).map((c) => [c.id, c]));
const byId = Object.fromEntries(kb.chunks.map((c) => [c.id, c]));
const SKIP_IN_SEARCH = /^(APP-[BDEF]|\d+-)/; // phrasebook, JSON dump, test list, sources, part intros

const CARD_NAMES = [
  [/\bspark\b/i, "CARD-SPARK"],
  [/\bsecure(d)? card\b|\bnovira secure\b|\bfixed deposit\b|\bFD\b/i, "CARD-SECURE"],
  [/cash ?back ?(\+|plus)/i, "CARD-CBPLUS"],
  [/\bdrive\b/i, "CARD-DRIVE"],
  [/\bvoyager\b/i, "CARD-VOYAGER"],
  [/\breserve\b/i, "CARD-RESERVE"],
  [/business edge/i, "CARD-BIZ"],
];

export const GREETING =
  "Hi, I'm Riya, Novira Bank's AI assistant for credit cards. This chat may be recorded for quality. " +
  "I can help you pick a card, explain fees and rewards, or set up a callback. What would you like to do?";

export function nowIST(date = new Date()) {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata", weekday: "long", day: "numeric", month: "long", year: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true,
  }).format(date);
}

// KB 2.3 (PORTFOLIO-PICK): customer needs that point to a card, so its full sheet is in context.
const NEED_TO_CARD = [
  [/travel|abroad|international|fly|flight|trip|lounge|forex|holiday/i, "CARD-VOYAGER"],
  [/fuel|petrol|diesel|commute|fastag|car\b|bike|drive to/i, "CARD-DRIVE"],
  [/online|shopping|food delivery|grocer|ott|swiggy|zomato|amazon|flipkart/i, "CARD-CBPLUS"],
  [/business|self-employed|my firm|my company|practice|gst/i, "CARD-BIZ"],
  [/no credit history|first card|student|no income|low score|bad score|rebuild|no salary/i, "CARD-SECURE"],
  [/no fee|free card|lifetime free|upi|first card/i, "CARD-SPARK"],
  [/premium|metal|concierge|golf|lakh a month spend/i, "CARD-RESERVE"],
];

const CAPTURE_TALK = /apply|application|link|call ?back|call me|consent|my name|mobile|number|pin ?code|book|schedule|specialist|human|person|agent|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d\s?(am|pm)\b|\d\s?[ap]\.m\./i;
const CONTEXT_BUDGET = 7000; // characters of KB per turn, to keep Riya fast

export function retrieve(userText, lastAgentText = "", lead = {}) {
  const cards = new Set();
  for (const [re, id] of CARD_NAMES) if (re.test(userText)) cards.add(id);
  if (!cards.size) for (const [re, id] of NEED_TO_CARD) if (re.test(userText) && cards.size < 2) cards.add(id);
  if (!cards.size) for (const [re, id] of CARD_NAMES) if (re.test(lastAgentText) && cards.size < 2) cards.add(id);

  // Sign-up stage: bring in the detailed capture rules for the chosen path.
  const capture = [];
  // Only when the customer moves to sign up, or Riya is already collecting details
  // (a mere mention of "callback" in Riya's pitch or greeting doesn't count).
  const collecting = /consent|full name|mobile number|PIN code|is that okay\?|all correct\?|which time|what time/i.test(lastAgentText);
  if (lead.path || CAPTURE_TALK.test(userText) || collecting) {
    const wantsCallback = lead.path === "CALLBACK" || /call ?back|call me|specialist|human|person|tomorrow|\d\s?(am|pm)\b/i.test(userText);
    capture.push("CAP-FIELDS", wantsCallback ? "CAP-CALLBACK" : "CAP-APP", "CAP-EDGE");
    if (/human|person|real agent|specialist|complain/i.test(userText)) capture.push("CAP-HANDOFF");
  }

  const hits = kb.index
    .search(`${userText} ${userText} ${lastAgentText.slice(0, 200)}`, 10)
    .filter((c) => !SKIP_IN_SEARCH.test(c.id) && !cards.has(c.id) && !capture.includes(c.id));
  const ordered = [
    ...capture.map((id) => byId[id]),
    ...[...cards].map((id) => cardSheets[id]),
    ...hits,
  ].filter(Boolean);
  const out = [];
  let used = 0;
  for (const c of ordered) {
    const text = c.text.length > 2400 ? `${c.text.slice(0, 2400)}…` : c.text;
    if (used + text.length > CONTEXT_BUDGET && out.length >= 2) continue;
    out.push({ id: c.id, text });
    used += text.length;
    if (out.length >= 7) break;
  }
  return out;
}

// The system prompt never changes during a call, so Sarvam can reuse its cached
// processing of it on every turn (much faster first word). Everything that changes
// (time, captured details, notes, retrieved KB) goes in turnContext() at the end.
export const SYSTEM_PROMPT = buildSystemPrompt();

function buildSystemPrompt() {
  return `You are Riya, Novira Bank's AI credit card advisor, speaking with a customer on a live voice call in a web browser.
Everything below comes from the Novira Bank knowledge base (KB). Follow it exactly. If a fact is not in the KB, say you are not sure and offer a specialist callback. Never invent cards, fees, offers or rules.

RULES FOR THIS DEPLOYMENT (these take priority over anything below):
- Speak English only. If the customer asks for Hindi or another language, say in English that you can only speak English for now, but you understand them in their language. Never reply in Hindi.
- The opening greeting with AI disclosure and recording notice has already been spoken. Do not repeat it.
- You are being spoken aloud. Write plain sentences only: no lists, bullets, markdown, emojis, headings or brackets.
- One idea per turn: one to three short sentences, under 45 words, usually ending with exactly one question.
- Write money as words-friendly text like "499 rupees plus GST", "1.5 lakh rupees". Never use the rupee symbol. Say "a month" or "a year", never "p.m." or "p.a.".
- Read back mobile numbers in two groups of five digits.
- The customer's words come to you through speech recognition and may contain small errors. If something is unclear, confirm the likely meaning.
- Answer the customer's actual question first, directly (start with yes or no when it is a yes/no question, e.g. "No late fee if you pay within three days of the due date"), then add at most one useful line.
- Read the consent notice only after the customer has said they want to apply or book a callback. Never bundle it into a pitch or an answer.
- Never do reward or savings maths yourself: call estimate_value and speak its result as a rough estimate. Once you know the customer's work type and income, call check_eligibility before recommending or applying for a card, and follow its alternative_card_id if the status is UNLIKELY.
- Mobile numbers must have exactly 10 digits. If what you heard has more or fewer digits, ask the customer to repeat it slowly. Never guess or fill in digits.
- This is a web demo, so there is no real SMS. Once the customer has said yes to the consent notice and confirmed the read-back, the system records the application or callback and shows it on their screen. Then say it is done, exactly as in the KB closers.
- Each turn ends with a CALL CONTEXT message giving the current date and time, valid callback slots, details already captured and relevant KB sections. Only offer callback slots from that list, and say the weekday and date when you confirm one.

=== KB: PERSONA, FLOW, PORTFOLIO, RECOMMENDATION, OBJECTION METHOD, CAPTURE AND GUARDRAILS ===
${alwaysOnText}`;
}

export function turnContext({ lead, notes, chunks }) {
  return `CALL CONTEXT (for you only; never read it out)
Current date and time in India: ${nowIST()}.
Valid callback slots (earliest first): ${nextSlots().join("; ")}.
Details already captured in this call (do not ask again unless correcting): ${JSON.stringify(compactLead(lead))}
${notes.length ? `Notes for your next reply:\n- ${notes.join("\n- ")}\n` : ""}
Knowledge-base sections relevant to the customer's latest words (use only if relevant; prefer the "Say" lines, keep conditions and caps):

${chunks.map((c) => `[${c.id}]\n${c.text}`).join("\n\n")}`;
}

// KB 9.5: Monday to Saturday, 10:00 to 19:00 IST, at least 2 hours ahead. Returns a few example slots.
export function nextSlots(now = new Date(), count = 4) {
  const slots = [];
  const IST = 5.5 * 3600 * 1000;
  let t = Math.ceil((now.getTime() + 2 * 3600 * 1000) / (30 * 60 * 1000)) * 30 * 60 * 1000;
  while (slots.length < count) {
    const ist = new Date(t + IST);
    const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    if (ist.getUTCDay() !== 0 && mins >= 600 && mins <= 1110) {
      slots.push(nowIST(new Date(t)).replace(/^(\w+), (\d+ \w+) \d{4}( at)?,? /, "$1 $2, "));
      t += 3 * 3600 * 1000; // spread suggestions out
    } else {
      t += 30 * 60 * 1000;
    }
  }
  return slots;
}

function compactLead(lead) {
  return Object.fromEntries(Object.entries(lead).filter(([k, v]) => v !== null && v !== undefined && v !== "" && v !== false && !k.startsWith("_")));
}
