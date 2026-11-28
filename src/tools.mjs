// The two calculation tools from the KB (Appendix D.3), implemented in code so Riya never
// does reward maths or eligibility rules in her head. Figures come from KB 5.4 and D.1/D.2.

const GST = 0.18;
const CARDS = {
  SPARK:   { name: "Spark", fee: 0, waiverSpend: null, sal: [21, 60, 20000], se: [21, 65, 300000], ntc: true },
  SECURE:  { name: "Secure", fee: 0, waiverSpend: null, sal: [18, 200, 0], se: [18, 200, 0], ntc: true },
  CBPLUS:  { name: "Cashback+", fee: 499, waiverSpend: 150000, sal: [21, 60, 30000], se: [21, 65, 500000], ntc: false },
  DRIVE:   { name: "Drive", fee: 499, waiverSpend: 100000, sal: [21, 60, 25000], se: [21, 65, 400000], ntc: false },
  VOYAGER: { name: "Voyager", fee: 2999, waiverSpend: 400000, sal: [21, 60, 75000], se: [21, 65, 1000000], ntc: false },
  RESERVE: { name: "Reserve", fee: 10000, waiverSpend: 1000000, sal: [25, 65, 250000], se: [25, 65, 4000000], ntc: false },
  BIZ:     { name: "Business Edge", fee: 999, waiverSpend: 200000, sal: null, se: [25, 65, 600000], ntc: false },
};
const LADDER = ["RESERVE", "VOYAGER", "CBPLUS", "DRIVE", "SPARK"]; // highest income minimum first

const round = (n) => Math.round(n);

export function estimateValue(a) {
  const card = CARDS[a.card_id];
  if (!card) return { error: "unknown card_id" };
  const s = Object.fromEntries(["online5", "online_and_upi", "other", "fuel", "commute", "travel", "business", "rewards_portal"].map((k) => [k, Math.max(0, Number(a[k]) || 0)]));
  const foreignYear = Math.max(0, Number(a.foreign_spend_per_year) || 0);
  const monthlySpend = Object.values(s).reduce((x, y) => x + y, 0);
  const caps = [];
  let monthly = 0, unit = "rupees of cashback", firstYearBonus = 0, forexSaving = 0;

  switch (a.card_id) {
    case "SPARK": {
      const raw = 0.01 * (s.online5 + s.online_and_upi) + 0.005 * (s.other + s.fuel + s.commute + s.travel + s.business + s.rewards_portal);
      monthly = Math.min(500, raw); if (raw > 500) caps.push("500 rupees per cycle cap reached");
      firstYearBonus = 250; break;
    }
    case "SECURE": {
      const raw = 0.005 * monthlySpend;
      monthly = Math.min(300, raw); if (raw > 300) caps.push("300 rupees per cycle cap reached");
      break;
    }
    case "CBPLUS": {
      const top = Math.min(s.online5, 30000);
      monthly = 0.05 * top + 0.01 * Math.max(0, s.online5 - 30000) + 0.01 * (monthlySpend - s.online5);
      if (s.online5 > 30000) caps.push("5% stops at 30,000 rupees of online spends (1,500 rupees); the rest earns 1%");
      firstYearBonus = 500; break;
    }
    case "DRIVE": {
      const fuelCb = Math.min(400, 0.03 * s.fuel); if (0.03 * s.fuel > 400) caps.push("fuel cashback capped at 400 rupees per cycle");
      const surcharge = Math.min(250, 0.01 * s.fuel);
      const commute = Math.min(200, 0.02 * Math.min(s.commute, 10000)) + 0.005 * Math.max(0, s.commute - 10000);
      if (s.commute > 10000) caps.push("2% on commute stops at 10,000 rupees; the rest earns 0.5%");
      monthly = fuelCb + surcharge + commute + 0.005 * (monthlySpend - s.fuel - s.commute);
      firstYearBonus = 500; break;
    }
    case "VOYAGER": {
      unit = "Miles (each worth up to 1 rupee on travel)";
      const travelTop = Math.min(s.travel, 100000);
      monthly = 0.05 * travelTop + 0.02 * (monthlySpend - travelTop);
      const yearSpend = monthlySpend * 12;
      const milestone = (yearSpend >= 300000 ? 2500 : 0) + (yearSpend >= 600000 ? 5000 : 0);
      if (milestone) caps.push(`plus ${milestone} milestone Miles a year`);
      monthly += milestone / 12;
      firstYearBonus = 3000;
      forexSaving = 0.0236 * foreignYear;
      break;
    }
    case "RESERVE": {
      unit = "Reward Points (each worth up to 1 rupee on travel and vouchers)";
      monthly = 0.03 * monthlySpend + Math.min(15000, 0.12 * s.rewards_portal);
      if (0.12 * s.rewards_portal > 15000) caps.push("portal bonus capped at 15,000 points a month");
      firstYearBonus = 10000;
      forexSaving = 0.0296 * foreignYear;
      break;
    }
    case "BIZ": {
      const top = Math.min(s.business, 100000);
      monthly = 0.02 * top + 0.01 * (Math.max(0, s.business - 100000) + monthlySpend - s.business);
      if (s.business > 100000) caps.push("2% stops at 1 lakh rupees of business spends (2,000 rupees); the rest earns 1%");
      firstYearBonus = 1000; break;
    }
  }
  const feeInclGst = round(card.fee * (1 + GST));
  const waiverLikely = card.waiverSpend !== null && monthlySpend * 12 >= card.waiverSpend;
  const annual = monthly * 12;
  return {
    card: card.name,
    monthly_value: round(monthly), annual_value: round(annual), unit,
    first_year_welcome_bonus: firstYearBonus,
    annual_forex_saving_rupees: forexSaving ? round(forexSaving) : undefined,
    annual_fee_incl_gst: feeInclGst,
    fee_waived_at_annual_spend: card.waiverSpend,
    waiver_likely: card.fee ? waiverLikely : "not needed (lifetime free)",
    caps_and_notes: caps,
    reminder: "Say these as rough estimates ('about'), with the fee plus GST and its waiver condition.",
  };
}

// KB Appendix D.2. Output is LIKELY, UNLIKELY or NOT_ELIGIBLE, never "approved".
export function checkEligibility(a) {
  const card = CARDS[a.card_id];
  if (!card) return { error: "unknown card_id" };
  const age = Number(a.age) || null;
  const emp = String(a.employment_type || "").toUpperCase();
  const reasons = [];
  if (age !== null && age < 18) return { status: "NOT_ELIGIBLE", reasons: ["Cards are for people aged 18 and over."], alternative_card_id: null };
  if (a.card_id === "SECURE") return { status: "LIKELY", reasons: ["Anyone 18+ with a PAN who can open an FD of 10,000 rupees or more."], alternative_card_id: null };
  if (a.credit_history === "issues") return { status: "UNLIKELY", reasons: ["Self-reported defaults or a low score."], alternative_card_id: "SECURE" };
  if (a.credit_history === "none" && !card.ntc) return { status: "UNLIKELY", reasons: ["With no credit history only Spark (with income proof) and Secure are likely."], alternative_card_id: "SPARK" };
  if (a.card_id === "BIZ" && emp !== "SELF_EMPLOYED") return { status: "UNLIKELY", reasons: ["Business Edge is only for self-employed people and business owners."], alternative_card_id: null };
  if (emp !== "SALARIED" && emp !== "SELF_EMPLOYED") {
    return { status: "UNLIKELY", reasons: ["Without salaried or self-employed income, Secure (FD-backed) is the right start."], alternative_card_id: "SECURE" };
  }
  const rule = emp === "SALARIED" ? card.sal : card.se;
  const [minAge, maxAge, minIncome] = rule;
  if (age !== null && (age < minAge || age > maxAge)) return { status: "UNLIKELY", reasons: [`${card.name} is for ages ${minAge} to ${maxAge}.`], alternative_card_id: "SECURE" };
  const income = emp === "SALARIED" ? Number(a.monthly_income) : Number(a.annual_itr);
  const route = (a.card_id === "VOYAGER" && a.card_to_card) || (a.card_id === "RESERVE" && a.wealth_relationship);
  if (!route && income && income < minIncome) {
    const field = emp === "SALARIED" ? "monthly_income" : "annual_itr";
    const alt = LADDER.find((id) => { const r = emp === "SALARIED" ? CARDS[id].sal : CARDS[id].se; return r && income >= r[2]; }) ?? "SECURE";
    reasons.push(`${card.name} needs ${emp === "SALARIED" ? "a net monthly income" : "an annual ITR"} of at least ${minIncome.toLocaleString("en-IN")} rupees.`);
    return { status: "UNLIKELY", reasons, alternative_card_id: alt, checked: field };
  }
  if (!income && !route) reasons.push("Income not given yet; ask for it before saying more.");
  if (a.card_id === "BIZ" && Number(a.business_years) > 0 && Number(a.business_years) < 2) return { status: "UNLIKELY", reasons: ["Business Edge needs 2+ years in business."], alternative_card_id: "SPARK" };
  return { status: income || route ? "LIKELY" : "UNKNOWN", reasons, alternative_card_id: null, reminder: "This is a pre-check, not approval; the credit team decides." };
}

const CARD_ENUM = Object.keys(CARDS);
export const TOOL_DEFS = [
  { type: "function", function: {
    name: "estimate_value",
    description: "Calculate the cashback, Miles or points a customer would earn on a Novira card from their monthly spends, plus the fee and waiver. ALWAYS call this before saying any rupee amount of rewards or savings. Never do this maths yourself.",
    parameters: { type: "object", required: ["card_id"], properties: {
      card_id: { type: "string", enum: CARD_ENUM },
      online5: { type: "number", description: "Monthly rupees on online shopping, food delivery, grocery apps and OTT" },
      online_and_upi: { type: "number", description: "Monthly rupees on other online or UPI merchant payments" },
      other: { type: "number", description: "Monthly rupees on all other eligible spends" },
      fuel: { type: "number", description: "Monthly rupees on fuel" },
      commute: { type: "number", description: "Monthly rupees on FASTag, cabs, parking, EV charging" },
      travel: { type: "number", description: "Monthly rupees on flights and hotels" },
      business: { type: "number", description: "Monthly rupees on software, ads, telecom, office supplies, business travel" },
      rewards_portal: { type: "number", description: "Monthly rupees spent on the Novira Rewards portal (Reserve)" },
      foreign_spend_per_year: { type: "number", description: "Yearly rupees spent in foreign currency" },
    } },
  } },
  { type: "function", function: {
    name: "check_eligibility",
    description: "Pre-check whether a customer is likely to qualify for a card, using the KB rules. Call it before recommending a card once you know employment type and income, and before starting an application.",
    parameters: { type: "object", required: ["card_id"], properties: {
      card_id: { type: "string", enum: CARD_ENUM },
      age: { type: "number" },
      employment_type: { type: "string", enum: ["SALARIED", "SELF_EMPLOYED", "STUDENT", "HOMEMAKER", "RETIRED"] },
      monthly_income: { type: "number", description: "Net monthly take-home in rupees (salaried)" },
      annual_itr: { type: "number", description: "Annual ITR income in rupees (self-employed)" },
      credit_history: { type: "string", enum: ["none", "clean", "issues"] },
      business_years: { type: "number" },
      card_to_card: { type: "boolean", description: "Holds another bank's card 12+ months with a 2 lakh+ limit" },
      wealth_relationship: { type: "boolean", description: "Novira Wealth relationship of 30 lakh+" },
    } },
  } },
];

export function runTool(name, argsJson) {
  let args = {};
  try { args = JSON.parse(argsJson || "{}"); } catch { return { error: "bad arguments" }; }
  if (name === "estimate_value") return estimateValue(args);
  if (name === "check_eligibility") return checkEligibility(args);
  return { error: `unknown tool ${name}` };
}
