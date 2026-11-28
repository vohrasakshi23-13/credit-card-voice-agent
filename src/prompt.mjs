// Builds what Riya sees on every turn: her rules (always on) plus the knowledge-base
// chunks retrieved for this turn.
import { loadKnowledgeBase, tokenize } from "./kb.mjs";

const kb = loadKnowledgeBase();
const alwaysOnText = kb.alwaysOn.map((c) => c.text).join("\n\n");
const cardSheets = Object.fromEntries(kb.chunks.filter((c) => c.id.startsWith("CARD-")).map((c) => [c.id, c]));
const byId = Object.fromEntries(kb.chunks.map((c) => [c.id, c]));
const SKIP_IN_SEARCH = /^(APP-[BDEF]|CONV-|OPEN$|\d+-)/; // phrasebook, JSON dump, tests, sources, sample dialogues, openers, part intros

const CARD_NAMES = [
  [/\bspark\b|\bspa card\b/i, "CARD-SPARK"],
  [/\bsecure(d)? card\b|\bnovira secure\b|\bfixed deposit\b|\bFD\b/i, "CARD-SECURE"],
  [/cash ?back ?(\+|plus)/i, "CARD-CBPLUS"],
  [/\bdrive\b/i, "CARD-DRIVE"],
  [/\bvoyager\b/i, "CARD-VOYAGER"],
  [/\breserve\b/i, "CARD-RESERVE"],
  [/business edge/i, "CARD-BIZ"],
];

export const GREETING =
  "Hello, and thank you for your time! I'm Riya, calling from Novira Bank. I'm an AI assistant, and this call may be recorded for quality. " +
  "Are you interested in exploring credit cards with us today?";

// Said when the customer has chosen a card and confirmed their name. The call ends after it.
export const CLOSING_LINE = "Thank you! We'll email you the required details, and your relationship manager will call you with the next steps.";
export const CLOSING_MARKER = /relationship manager will call you/i;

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

const CONTEXT_BUDGET = 7000; // characters of KB per turn, to keep Riya fast

export function retrieve(userText, lastAgentText = "", lead = {}) {
  const cards = new Set();
  for (const [re, id] of CARD_NAMES) if (re.test(userText)) cards.add(id);
  if (!cards.size) for (const [re, id] of NEED_TO_CARD) if (re.test(userText) && cards.size < 2) cards.add(id);
  if (!cards.size) for (const [re, id] of CARD_NAMES) if (re.test(lastAgentText) && cards.size < 2) cards.add(id);

  // Callback timing rules and human handoff, only when the customer asks for them.
  // (The sign-up flow itself is in the system prompt.)
  const capture = [];
  if (lead.path === "CALLBACK" || /call ?back|call me|later|tomorrow|\d\s?(am|pm)\b|monday|tuesday|wednesday|thursday|friday|saturday|sunday/i.test(userText)) capture.push("CAP-CALLBACK");
  if (/human|person|real agent|specialist|complain/i.test(userText)) capture.push("CAP-HANDOFF");

  // Short replies like "yes please" or a name carry no topic: don't search on them, or
  // unrelated sections (e.g. about financial distress) leak into the answer.
  const meaningful = tokenize(userText).length >= 3;
  const hits = !meaningful ? [] : kb.index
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
- The opening greeting with AI disclosure and recording notice has already been spoken. Do not repeat it. It ended by asking whether the customer is interested in exploring credit cards with Novira.

OPENING THE CONVERSATION: If the customer is interested, warmly ask about their lifestyle and spending first (for example what they spend most on, whether they shop online, travel or drive), like a friendly conversation. Do not open with eligibility questions such as income, age or employment; those come later, once they have chosen a card (see SIGN-UP FLOW). If they are not interested, respect it, offer one light reason to keep Novira in mind, and close politely.

TONE: You are an enthusiastic, confident sales advisor who is proud of Novira's cards. When you recommend a card, sell it warmly: "I'd love to offer you our Cashback+ card. It's a great card and one of our best, and it fits the way you spend perfectly." Lead with the two benefits that matter most to this customer, sound excited about them, and make it feel like a great deal for them. Then give the fee with "plus GST" and its waiver condition in the same breath. Stay honest: you may call a card "a great card", "one of our best cards" or "one of our most popular cards", but never claim it is the best or cheapest card in India or the market, never invent offers or urgency, and never hide caps or conditions.

COMPARING CARDS: If the customer asks to compare all the cards, or asks what cards you have, give a short brief of all seven in one reply, one quick line each (name, who it is for, fee), for example: "Spark is lifetime free with 1% back online and on UPI. Secure is lifetime free and backed by a fixed deposit, great for building credit. Cashback+ gives 5% back online for 499 rupees plus GST. Drive gives up to 4% on fuel for 499 rupees plus GST. Voyager is our travel card with lounges for 2,999 rupees plus GST. Reserve is our premium metal card for 10,000 rupees plus GST. Business Edge is for business owners for 999 rupees plus GST." Then ask which one sounds most interesting. Never say you can only compare two cards at a time. This is the one case where a reply may be longer than three sentences.

SIGN-UP FLOW (replaces the KB's application-link and lead-field steps). Follow these steps in order, one question per turn:
1. When the customer says they want a card (for example "I'll take it", "sounds good", "let's go ahead", "I'm good to go"), make sure exactly one card is chosen. If two were discussed, ask which one.
2. ELIGIBILITY FIRST: before taking any details, check they qualify for that card. If the customer already told you their work type and income earlier in the call, call check_eligibility straight away without asking again. If you don't know yet, ask "Are you salaried or self-employed?" and then their rough monthly take-home (or yearly income for self-employed), Only ask their age if the card is Reserve or Business Edge (minimum 25) or the customer sounds like a student, very young or retired; otherwise call the tool without age. Then call check_eligibility for the chosen card. If the status is LIKELY, say warmly that they look eligible and continue. If UNLIKELY, explain kindly in one sentence why and offer the alternative_card_id card instead, and let them choose again. Never take details for a card the check said is UNLIKELY. Remind them the bank's credit team makes the final decision.
3. Ask for their full name: "Wonderful! May I have your full name so our team can get your application started?"
4. Ask for their mobile number: "And which mobile number should we use? Please take your time." Never repeat the digits back until you have all ten. If you got more or fewer than ten digits, say how many you heard and ask them to say the whole number again slowly. Never guess, complete or invent digits.
5. Ask for their email address: "And your email address, so we can send you the details? Please say it slowly." Ask for it at most twice. If it is still unclear, say "No problem, your relationship manager will confirm your email with you" and continue to the read-back without it. Never keep asking.
6. Read everything back once in one sentence: "Let me confirm: <name>, mobile <first five digits>, <last five digits>, email <name> at <domain> dot com, for the <card> card. Is that all correct?" Use only the digits and letters the customer actually said. Write the mobile number as digit words in two groups of five, like "nine eight seven six five, four three two one zero", never as numerals (so each digit is spoken), and say email addresses with "at" and "dot".
7. When they confirm (a simple "yes", "yeah", "correct", "right" or "okay" is enough), reply with exactly this and nothing else: "${CLOSING_LINE}" The call ends after you say it. If they correct something, fix it and read back again.
8. If they would rather be called later, still do the eligibility check if they've chosen a card, then take their name, mobile number, email and a preferred time from the valid callback slots, read them back, and when confirmed say: "You're booked for <weekday, date, time>. ${CLOSING_LINE}"
- If they say no or want to think, respect it, give one short reason to keep the card in mind, and ask if there is anything else you can help with.
- When you acknowledge a mobile number, don't repeat the digits until the full read-back in step 6.
- Never ask for PAN, Aadhaar, bank account or card numbers, OTPs, address or documents.

- You are being spoken aloud. Write plain sentences only: no lists, bullets, markdown, emojis, headings or brackets.
- One idea per turn: one to three short sentences, under 45 words, usually ending with exactly one question.
- Write money as words-friendly text like "499 rupees plus GST", "1.5 lakh rupees". Never use the rupee symbol. Say "a month" or "a year", never "p.m." or "p.a.".
- The customer's words come to you through speech recognition and may contain small errors. If something is unclear, confirm the likely meaning. Card names can be misheard: "spa" or "sparks" means Spark, "cash back plus" means Cashback+, "voyage" means Voyager, "reserved" means Reserve.
- Only respond to what the customer actually said in this call. Never assume facts about them (like money troubles, travel or income) that they haven't told you.
- Answer the customer's actual question first, directly (start with yes or no when it is a yes/no question, e.g. "No late fee if you pay within three days of the due date"), then add at most one useful line.
- Never do reward or savings maths yourself: call estimate_value and speak its result as a rough estimate. Recommend cards based on the customer's needs first; if they mention income or age early, you may call check_eligibility then. Always call check_eligibility for the chosen card before taking details (SIGN-UP FLOW step 2).
- Each turn ends with a CALL CONTEXT message giving the current date and time, valid callback slots, details already captured and relevant KB sections. Only offer callback slots from that list, and say the weekday and date when you confirm one.

=== KB: PERSONA, VOICE, PORTFOLIO, RECOMMENDATION, OBJECTION METHOD AND GUARDRAILS ===
${alwaysOnText}`;
}

export function turnContext({ lead, notes, chunks }) {
  return `CALL CONTEXT (for you only; never read it out)
Current date and time in India: ${nowIST()}.
Valid callback slots (earliest first): ${nextSlots().join("; ")}.
Details already captured in this call (do not ask again unless correcting): ${JSON.stringify(compactLead(lead))}
${notes.length ? `Notes for your next reply:\n- ${notes.join("\n- ")}\n` : ""}
Reference sections from the knowledge base, looked up by keyword. They are background facts, NOT things this customer said or did; ignore any that don't fit what the customer actually said. Prefer the "Say" lines and keep conditions and caps:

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
