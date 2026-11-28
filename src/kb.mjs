// Loads the Novira knowledge base, splits it into chunks on its own IDs (as the KB's
// "For builders" note asks), and provides keyword search (BM25) over those chunks.
import { readFileSync } from "node:fs";

const KB_PATH = new URL("../kb/novira-kb.txt", import.meta.url);

// Sections that are always in Riya's system prompt. Kept under ~20k characters on purpose:
// Sarvam's first-token time roughly triples above that. Everything else is retrieved per turn.
const ALWAYS_ON = [
  /^1\.[12] /,                  // persona, voice style
  /^2\.[1-4] /,                 // portfolio at a glance
  /^5\.3 /,                     // recommendation rules
  /^8\.1 /,                     // objection method
  /^11\.[1-5] /,                // guardrails, vulnerable customers, escalation, scope
  // The KB's capture procedure (Part 9: mobile, city, PIN, SMS link) is replaced by the
  // simpler sign-up flow in prompt.mjs, so it is not included here.
];

// Detailed capture rules, added to the turn context once the conversation reaches sign-up.
export const CAPTURE_IDS = ["CAP-FIELDS", "CAP-APP", "CAP-CALLBACK", "CAP-EDGE", "CAP-HANDOFF", "G-DATA"];

const PART_TITLE = /^(\d{1,2})\. (How to use|Agent persona|Novira Bank and the card|Product sheets|Fees, charges|Pitching by|Pitch scripts|Explaining features|Objection handling|Capturing interest|FAQ knowledge base|Compliance guardrails|Sample end-to-end|Appendices)/;
const SUBSECTION = /^\d{1,2}\.\d{1,2} \S/;
const ITEM = /^((?:OBJ-\d+)|(?:FAQ-[A-Z]+-\d+)|(?:CONV-\d+)|(?:T-\d+)) · /;
const APPENDIX = /^Appendix [A-F] · /;
const FOOTER = /^Novira Bank Credit Card Voice Agent Knowledge Base\s+\d+ \/ \d+\s*$/;

function cleanLines(raw) {
  const lines = raw.replace(/\f/g, "\n").split("\n");
  const start = lines.findIndex((l) => /^0\. How to use this knowledge base\s*$/.test(l));
  return lines.slice(start).filter((l) => !FOOTER.test(l));
}

// Layout text keeps table rows on one line with wide gaps; turn the gaps into " | ".
function tidy(lines) {
  return lines
    .map((l) => l.replace(/^\s+/, "").replace(/\s{3,}/g, " | ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function idFrom(heading) {
  const item = heading.match(ITEM);
  if (item) return item[1];
  const paren = heading.match(/\(([A-Z][A-Z0-9-]+)\)\s*$/);
  if (paren) return paren[1];
  const app = heading.match(/\((APP-[A-F])\)/);
  if (app) return app[1];
  return heading.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 40);
}

export function loadKnowledgeBase() {
  const lines = cleanLines(readFileSync(KB_PATH, "utf8"));
  const chunks = [];
  let part = "";
  let current = null;
  const flush = () => {
    if (current && current.lines.length) {
      const text = tidy(current.lines);
      if (text.length > 20) chunks.push({ id: current.id, title: current.title, part: current.part, text });
    }
  };
  for (const line of lines) {
    if (PART_TITLE.test(line)) {
      flush();
      part = line.trim();
      current = { id: idFrom(line), title: line.trim(), part, lines: [line] };
    } else if (SUBSECTION.test(line) || APPENDIX.test(line) || ITEM.test(line)) {
      flush();
      current = { id: idFrom(line), title: line.trim(), part, lines: [line] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  flush();

  const alwaysOn = chunks.filter((c) => ALWAYS_ON.some((re) => re.test(c.title)));
  const searchable = chunks.filter((c) => !alwaysOn.includes(c) && !/^T-\d+$/.test(c.id));
  return { chunks, alwaysOn, index: buildIndex(searchable) };
}

// ---------- BM25 keyword search ----------

const STOP = new Set("a an and are as at be but by can do does for from have how i if in is it its me my of on or so that the their them there this to was we what when where which who why will with you your yes no ok okay please tell about would like want get".split(" "));

// Spoken phrases that should match KB terms.
const SYNONYMS = [
  [/cash ?back ?plus|cashback\+/g, " cashback+ cbplus "],
  [/business edge/g, " business edge biz "],
  [/lounges?/g, " lounge "],
  [/foreign|abroad|international|overseas/g, " forex international abroad "],
  [/petrol|diesel/g, " fuel "],
  [/stolen|lost my card|fraud/g, " stolen lost fraud block "],
  [/cibil|credit score/g, " credit score cibil "],
  [/add ?on|family card|spouse|wife|husband/g, " add-on addon "],
  [/emi\b|instal+ment/g, " emi instalment "],
];

export function tokenize(text) {
  let t = ` ${text.toLowerCase()} `;
  for (const [re, rep] of SYNONYMS) t = t.replace(re, rep);
  return t
    .replace(/₹/g, " ")
    .split(/[^a-z0-9+]+/)
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map((w) => (w.length > 4 && w.endsWith("s") ? w.slice(0, -1) : w));
}

function buildIndex(docs) {
  const k1 = 1.4, b = 0.7;
  const df = new Map();
  const toks = docs.map((d) => {
    const tokens = tokenize(`${d.title} ${d.title} ${d.id.replace(/-/g, " ")} ${d.text}`);
    for (const w of new Set(tokens)) df.set(w, (df.get(w) ?? 0) + 1);
    return tokens;
  });
  const avg = toks.reduce((s, t) => s + t.length, 0) / Math.max(1, toks.length);
  const tf = toks.map((t) => t.reduce((m, w) => m.set(w, (m.get(w) ?? 0) + 1), new Map()));
  const N = docs.length;
  return {
    docs,
    search(query, k = 5) {
      const q = [...new Set(tokenize(query))];
      const scored = docs.map((d, i) => {
        let s = 0;
        for (const w of q) {
          const f = tf[i].get(w);
          if (!f) continue;
          const idf = Math.log(1 + (N - df.get(w) + 0.5) / (df.get(w) + 0.5));
          s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * toks[i].length) / avg)));
        }
        return { d, s };
      });
      return scored.filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, k).map((x) => x.d);
    },
  };
}
