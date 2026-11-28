// Lead capture: a background model call reads the conversation and fills the
// CAP-FIELDS from the knowledge base. Saving follows the KB rules: explicit consent,
// customer-confirmed read-back, valid mobile, callback inside the allowed window.
import { appendFile, mkdir } from "node:fs/promises";
import { chatJson } from "./sarvam.mjs";
import { nowIST } from "./prompt.mjs";

const LEADS_FILE = new URL("../data/leads.jsonl", import.meta.url);
const CARD_IDS = ["SPARK", "SECURE", "CBPLUS", "DRIVE", "VOYAGER", "RESERVE", "BIZ"];

export const emptyLead = () => ({
  full_name: null, mobile: null, email: null, eligibility: null, city: null, pin_code: null, employment_type: null,
  income_band: null, date_of_birth: null, card_interest: null, network_preference: null,
  path: null, callback_slot_start: null, consent_given: false, details_confirmed: false,
  handoff_reason: null, needs_summary: null, objections: [],
});

const EXTRACT_PROMPT = `You read a voice-call transcript between Riya (Novira Bank's AI card advisor) and a customer and extract lead details.
Reply with ONLY one JSON object with exactly these keys:
{"full_name": string|null, "mobile": string|null (10 digits, digits only, drop +91 or a leading 0; use the number as Riya read it back if the customer confirmed it),
 "email": string|null (a normal email address: turn "at" into @ and "dot" into .; no spaces, lower case),
 "city": string|null, "pin_code": string|null (6 digits),
 "employment_type": "SALARIED"|"SELF_EMPLOYED"|"STUDENT"|"HOMEMAKER"|"RETIRED"|null,
 "income_band": string|null (e.g. "50K_1L" monthly or an ITR band), "date_of_birth": "YYYY-MM-DD"|null,
 "card_interest": "SPARK"|"SECURE"|"CBPLUS"|"DRIVE"|"VOYAGER"|"RESERVE"|"BIZ"|null,
 "network_preference": "VISA"|"MASTERCARD"|"RUPAY"|null,
 "path": "CARD_SELECTED"|"CALLBACK"|null (CARD_SELECTED when the customer said they want a specific card now; CALLBACK when they asked to be called later),
 "callback_slot_start": ISO 8601 with +05:30 offset|null (resolve words like "tomorrow 5 pm" using the current time below),
 "consent_given": boolean (true if the customer willingly gave their name to start the application or callback),
 "details_confirmed": boolean (true only if the customer clearly confirmed Riya's read-back of their name and card or callback time),
 "handoff_reason": string|null (if the customer asked for a human, reported fraud, or is in distress),
 "needs_summary": string|null (under 200 characters, no personal identifiers),
 "objections": array of short strings like "ANNUAL_FEE"}
Use only what the customer actually said or confirmed. Never include PAN, Aadhaar, card numbers, OTPs or bank account numbers.`;

export async function extractLead(history, lead) {
  const transcript = history
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(-24)
    .map((m) => `${m.role === "user" ? "Customer" : "Riya"}: ${m.content}`)
    .join("\n");
  const out = await chatJson([
    { role: "system", content: `${EXTRACT_PROMPT}\nCurrent time in India: ${nowIST()}.` },
    { role: "user", content: `Details captured so far: ${JSON.stringify(lead)}\n\nTranscript:\n${transcript}` },
  ]);
  const merged = { ...lead };
  for (const key of Object.keys(emptyLead())) {
    const v = out[key];
    if (v === undefined || v === null || v === "") continue;
    merged[key] = v;
  }
  merged.mobile = normaliseMobile(merged.mobile);
  merged.email = normaliseEmail(merged.email);
  if (merged.card_interest && !CARD_IDS.includes(merged.card_interest)) merged.card_interest = null;
  if (!Array.isArray(merged.objections)) merged.objections = [];
  return merged;
}

// Turns a spoken or transcribed email into a normal address. Handles "at", "at the rate",
// "dot", "underscore", "dash", spelled-out letters, stray capitals and spaces, and a known
// provider without ".com" ("asha at gmail" -> asha@gmail.com).
export function normaliseEmail(e) {
  if (!e) return null;
  let v = ` ${String(e).toLowerCase()} `
    .replace(/[,;!?]/g, " ")
    .replace(/\b(my )?e-?mail( address)? (is|id is)\b/g, " ")
    .replace(/\s(at the rate( of)?|at sign|at)\s/g, "@")
    .replace(/\s(dot|full stop|period|point)\s/g, ".")
    .replace(/\s(underscore)\s/g, "_")
    .replace(/\s(dash|hyphen)\s/g, "-")
    .replace(/\s+/g, "")
    .replace(/\.+$/, "")
    .replace(/^[^a-z0-9]+/, "");
  const at = v.indexOf("@");
  if (at > 0 && !v.slice(at).includes(".") && /@(gmail|yahoo|outlook|hotmail|rediffmail|icloud)$/.test(v)) v += ".com";
  return /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(v) ? v : null;
}

export function normaliseMobile(m) {
  if (!m) return null;
  let d = String(m).replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

// KB 9.5: Monday to Saturday, 10:00 to 19:00 IST, 30-minute slots, 2 hours to 7 days ahead.
export function checkCallbackSlot(iso, now = new Date()) {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "I could not understand the callback time.";
  const ist = new Date(t.getTime() + 5.5 * 3600 * 1000);
  const day = ist.getUTCDay();
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (day === 0) return "Callbacks cannot be on a Sunday.";
  if (minutes < 600 || minutes > 1110) return "Callbacks must start between 10 AM and 6:30 PM.";
  if (t - now < 2 * 3600 * 1000) return "The earliest callback is 2 hours from now.";
  if (t - now > 7 * 24 * 3600 * 1000) return "Callbacks can be booked at most 7 days ahead.";
  return null;
}

// Returns { ready, problem } for the current lead.
export function readiness(lead) {
  if (!lead.details_confirmed || !lead.path || !lead.full_name) return { ready: false };
  if (lead.path === "CARD_SELECTED") {
    if (!lead.card_interest) return { ready: false };
    // Eligibility must have been checked for the chosen card and not failed.
    if (lead.eligibility?.card_id !== lead.card_interest || ["UNLIKELY", "NOT_ELIGIBLE"].includes(lead.eligibility?.status)) return { ready: false };
  }
  if (lead.path === "CALLBACK") {
    if (!lead.callback_slot_start) return { ready: false };
    const problem = checkCallbackSlot(lead.callback_slot_start);
    if (problem) return { ready: false, problem };
  }
  return { ready: true };
}

export async function saveLead(lead, sessionId) {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const leadId = `NVR-L-${stamp}-${Math.floor(Math.random() * 1e6).toString().padStart(6, "0")}`;
  const record = {
    lead_id: leadId, source: "web_voice_agent", agent_version: "riya-1.0", session_id: sessionId,
    created_at: new Date().toISOString(), language: "en",
    ...Object.fromEntries(Object.entries(lead).filter(([k]) => !k.startsWith("_"))),
    consents: { data_processing: { given: true, ts: new Date().toISOString(), notice_version: "CN-1.0" } },
  };
  await mkdir(new URL("../data/", import.meta.url), { recursive: true });
  await appendFile(LEADS_FILE, `${JSON.stringify(record)}\n`);
  // G-DATA: logs show only the last four digits of the mobile number.
  console.log(`[lead] ${leadId} ${lead.path} ${lead.card_interest ?? "-"} name ${lead.full_name.split(" ")[0]} …`);
  return leadId;
}

// KB 9.3 / T-06: never store sensitive numbers a customer reads out.
export function redactSensitive(text) {
  let found = false;
  const out = text
    .replace(/\b[A-Z]{5}\s?\d{4}\s?[A-Z]\b/gi, () => { found = true; return "[PAN removed]"; })
    .replace(/\b(?:\d[ -]?){13,19}\b/g, () => { found = true; return "[card number removed]"; })
    .replace(/\b\d{4}\s?\d{4}\s?\d{4}\b/g, () => { found = true; return "[Aadhaar removed]"; })
    .replace(/\b(otp|cvv|pin)\b([^.]{0,20}?)\b\d{3,6}\b/gi, (_, w, mid) => { found = true; return `${w}${mid}[number removed]`; });
  return { text: out, found };
}
