// One live call: browser mic -> streaming speech to text -> chat (with KB retrieval)
// -> streaming text to speech -> browser speakers. Handles barge-in, silence and lead capture.
import { randomUUID } from "node:crypto";
import { openSpeechToText, openTextToSpeech, chatStream } from "./sarvam.mjs";
import { GREETING, SYSTEM_PROMPT, CLOSING_MARKER, retrieve, turnContext } from "./prompt.mjs";
import { emptyLead, extractLead, readiness, saveLead, redactSensitive, normaliseEmail } from "./leads.mjs";
import { TOOL_DEFS, runTool } from "./tools.mjs";

const MAX_CALL_MS = 10 * 60 * 1000;
const SILENCE_MS = 9000;
const HESITATION = /^(hmm+|hm+|uh+|um+|ah+|mm+|er+|uh-huh)[.!?,]*$/i;          // never a turn on its own
const BACKCHANNEL = /^(oh+|okay|ok|yes|yeah|right|sure|haan|achha|i see)[.!?,]*$/i; // ignored while Riya talks
const DEBUG = process.env.DEBUG_TIMING === "1";

export class CallSession {
  constructor(browser) {
    this.id = randomUUID().slice(0, 8);
    this.browser = browser;
    this.history = [];
    this.lead = emptyLead();
    this.leadId = null;
    this.notes = [];
    this.turnSeq = 0;
    this.turn = null;           // the agent turn currently generating or playing
    this.paused = false;
    this.reprompts = 0;
    this.closed = false;
    this.spareTts = openTextToSpeech();
    this.stt = openSpeechToText((e) => this.onSpeech(e), (err) => this.fail(err));
    this.maxTimer = setTimeout(() => this.endCall("time"), MAX_CALL_MS);
    console.log(`[call ${this.id}] started`);
    this.speakFixed(GREETING);
  }

  send(obj) {
    if (this.browser.readyState === 1) this.browser.send(JSON.stringify(obj));
  }

  onMicAudio(pcm) {
    if (!this.closed) this.stt.send(pcm);
  }

  onBrowserMessage(msg) {
    if (msg.type === "playback_done" && this.turn && msg.turnId === this.turn.id) {
      this.turn.playing = false;
      if (this.turn.endAfter) return this.finishCall();
      if (!this.turn.generating) {
        this.turn = null;
        this.armSilenceTimer();
      }
    } else if (msg.type === "end") {
      this.close("user");
    }
  }

  // ---------- speech events ----------
  onSpeech(e) {
    // Once Riya is saying the closing line, let it finish; the call ends after it.
    if (this.closed || this.turn?.endAfter) return;
    if (e.kind === "start") {
      clearTimeout(this.silenceTimer);
      clearTimeout(this.phoneTimer);
      clearTimeout(this.emailTimer);
      // Pause Riya the moment the customer starts talking; resume if it was only noise.
      if (this.turn) { this.paused = true; this.send({ type: "pause" }); }
      this.send({ type: "listening" });
      return;
    }
    if (e.kind === "end") {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = setTimeout(() => this.resume(), 2500);
      return;
    }
    // transcript
    const raw = e.text;
    if (!raw || HESITATION.test(raw)) return this.resume();
    // A lone "yes"/"okay" while Riya is mid-sentence is just the customer listening. But once
    // her reply is fully written and ends with a question, it is the answer: act on it.
    const answeringQuestion = this.turn && !this.turn.generating && this.turn.text.includes("?");
    if (this.turn && (this.isEcho(raw) || (BACKCHANNEL.test(raw) && !answeringQuestion))) return this.resume();
    // Riya asked for a mobile number: give the customer time to say all ten digits.
    if (this.collectingPhone) { this.paused = false; this.interrupt(); return this.collectDigits(raw); }
    // Riya asked for an email: give the customer time to finish it (they pause between parts).
    if (this.collectingEmail) { this.paused = false; this.interrupt(); return this.collectEmail(raw); }
    const { text, found } = redactSensitive(raw);
    if (found) this.notes.push("The customer started reading out a sensitive number (PAN, Aadhaar, card number, OTP or similar). It was removed. Politely stop them: \"Please don't share that here. You'll enter it securely in the link.\" Never repeat it.");
    clearTimeout(this.resumeTimer);
    this.paused = false;
    this.reprompts = 0;
    this.interrupt();
    this.startTurn(text);
  }

  // Riya's own voice leaking from the speakers into the mic: the transcript repeats a run
  // of her current sentence word for word. (Single shared words like "card" don't count.)
  isEcho(text) {
    const norm = (t) => (t.toLowerCase().match(/[a-z0-9']+/g) ?? []);
    const spoken = ` ${norm(this.turn?.text ?? "").join(" ")} `;
    const words = norm(text);
    if (words.length < 4 || spoken.length < 5) return false;
    const trigrams = words.slice(0, -2).map((_, i) => words.slice(i, i + 3).join(" "));
    const hits = trigrams.filter((g) => spoken.includes(` ${g} `)).length;
    return hits / trigrams.length >= 0.6;
  }

  collectDigits(text) {
    this.phoneBuffer = `${this.phoneBuffer ?? ""} ${text}`.trim();
    const digits = spokenDigits(this.phoneBuffer);
    clearTimeout(this.phoneTimer);
    clearTimeout(this.silenceTimer);
    const done = () => {
      const heard = this.phoneBuffer;
      this.phoneBuffer = "";
      this.collectingPhone = false;
      const d = spokenDigits(heard);
      if (d.length === 10) this.heardMobile = d;
      this.notes.push(d.length === 10
        ? `Mobile number digits heard: ${d}. Treat this as the mobile number.`
        : `Only ${d.length} digits were heard for the mobile number (${d || "none"}). Ask the customer to say all ten digits again slowly.`);
      this.startTurn(heard);
    };
    // Ten digits, or the customer said something that isn't a number: answer now.
    if (digits.length >= 10 || digits.length === 0) return done();
    this.send({ type: "status", text: "Listening… take your time with the number" });
    this.phoneTimer = setTimeout(done, 4000);
  }

  collectEmail(text) {
    this.emailBuffer = `${this.emailBuffer ?? ""} ${text}`.trim();
    clearTimeout(this.emailTimer);
    clearTimeout(this.silenceTimer);
    const done = () => {
      const heard = this.emailBuffer;
      this.emailBuffer = "";
      this.collectingEmail = false;
      const email = normaliseEmail(heard);
      if (email) {
        this.heardEmail = email;
        this.emailTries = 0;
        const spoken = email.replace("@", " at ").replace(/\./g, " dot ").replace(/_/g, " underscore ").replace(/-/g, " dash ").replace(/\s+/g, " ").trim();
        this.notes.push(`Email address heard: ${email}. Treat this as the customer's email and move on to the read-back. When you read it back, say it exactly as: "${spoken}".`);
      } else {
        this.emailTries = (this.emailTries ?? 0) + 1;
        this.notes.push(this.emailTries < 2
          ? `Speech recognition could not make out a full email address from: "${heard}". Ask once more, asking them to say it slowly, for example "asha dot rao at gmail dot com".`
          : `The email address still could not be understood ("${heard}"). Do not ask for it again. Say kindly that your relationship manager will confirm the email with them, and move on to the read-back without the email.`);
      }
      this.startTurn(heard);
    };
    // Looks complete (has an @ or "at" plus a domain ending) or clearly isn't an email: answer now.
    const complete = /(@|\bat\b)[^@]*(\.|\bdot\s+)(com|in|org|net|co|edu|gov|io)\b/i.test(this.emailBuffer);
    const notEmail = !/(@|\bat\b|\bdot\b|\.|gmail|yahoo|outlook|hotmail)/i.test(this.emailBuffer) && this.emailBuffer.split(/\s+/).length > 4;
    if (complete || notEmail) return done();
    this.send({ type: "status", text: "Listening… take your time with the email" });
    this.emailTimer = setTimeout(done, 4000);
  }

  resume() {
    if (this.paused) { this.paused = false; this.send({ type: "resume" }); }
  }

  // ---------- agent turns ----------
  takeTts() {
    const tts = this.spareTts?.alive ? this.spareTts : openTextToSpeech();
    this.spareTts = openTextToSpeech();
    return tts;
  }

  newTurn() {
    const turn = { id: ++this.turnSeq, text: "", generating: true, playing: true, abort: new AbortController(), tts: this.takeTts() };
    turn.tts.on("audio", (pcm) => {
      if (DEBUG && turn.t0 && !turn.firstAudio) { turn.firstAudio = Date.now(); console.log(`[timing ${this.id}] first audio +${turn.firstAudio - turn.t0} ms`); }
      if (this.turn === turn && this.browser.readyState === 1) { turn.audioSent = true; this.browser.send(pcm); }
    });
    turn.tts.on("done", () => { if (this.turn === turn) this.send({ type: "agent_audio_end", turnId: turn.id }); turn.tts.close(); });
    turn.tts.on("error", (err) => {
      console.error(`[call ${this.id}] tts:`, err.message);
      if (isOutOfCredits(err)) this.outOfCredits();
    });
    this.turn = turn;
    this.send({ type: "agent_start", turnId: turn.id });
    return turn;
  }

  speakFixed(text, { endAfter = false } = {}) {
    const turn = this.newTurn();
    turn.endAfter = endAfter;
    turn.text = text;
    turn.tts.speak(text);
    turn.tts.flush();
    turn.generating = false;
    this.history.push({ role: "assistant", content: text });
    this.send({ type: "agent_text", turnId: turn.id, text, final: true });
  }

  interrupt() {
    const turn = this.turn;
    if (!turn) return;
    turn.abort.abort();
    turn.tts.close();
    this.send({ type: "stop", turnId: turn.id });
    // If the customer heard part of the reply, keep that part. If they heard nothing,
    // drop it so their next words join their previous message as one turn.
    if (turn.generating && turn.text && turn.audioSent) this.history.push({ role: "assistant", content: `${turn.text.trim()}…` });
    this.turn = null;
  }

  async startTurn(userText) {
    clearTimeout(this.silenceTimer);
    // If the customer spoke again before Riya said anything, treat both as one message.
    const last = this.history.at(-1);
    if (last?.role === "user") last.content = `${last.content} ${userText}`;
    else this.history.push({ role: "user", content: userText });
    this.send({ type: "user_text", text: userText });

    // A card was chosen but its eligibility hasn't been checked yet: remind Riya (checked
    // now, at the start of the turn, so the reminder is never out of date).
    if (this.lead.path && this.lead.card_interest && this.eligibility?.card_id !== this.lead.card_interest) {
      this.notes.push(`The customer chose ${this.lead.card_interest} but its eligibility has not been checked yet. Ask for work type and income if unknown, then call check_eligibility for it before taking any details.`);
    }
    // Sign-up answers are often just a name or an email, which the model sometimes fails to
    // connect to its own question; spell it out so Riya never asks the same thing twice.
    const prevAgent = [...this.history].reverse().find((m) => m.role === "assistant")?.content ?? "";
    const prevQuestion = (prevAgent.match(/[^.!?]*\?/g) ?? []).at(-1) ?? "";
    const field = /full name|your name/i.test(prevQuestion) ? "full name"
      : /(mobile|phone) number/i.test(prevQuestion) ? "mobile number"
      : /e-?mail/i.test(prevQuestion) ? "email address" : null;
    if (field && !/is that (all )?(correct|right)/i.test(prevQuestion)) {
      this.notes.push(`The customer is answering your question about their ${field}. If the answer looks like a ${field}, accept it, don't ask for it again, and move to the next sign-up step.`);
    }
    const turn = this.newTurn();
    const lastAgent = [...this.history].reverse().find((m) => m.role === "assistant")?.content ?? "";
    const chunks = retrieve(this.history.at(-1).content, lastAgent, this.lead);
    // The per-turn context rides inside the latest customer message, so everything before
    // it (system prompt + earlier turns) is identical to last turn and Sarvam's cache applies.
    const messages = [
      { role: "system", content: SYSTEM_PROMPT },
      ...this.history.slice(-30, -1),
      { role: "user", content: `${turnContext({ lead: this.lead, notes: this.notes.splice(0), chunks })}\n\nCUSTOMER SAID: ${this.history.at(-1).content}` },
    ];
    this.send({ type: "kb", ids: chunks.map((c) => c.id) });
    if (process.env.DEBUG_MESSAGES === "1") console.log(`[messages ${this.id}]`, JSON.stringify(messages.slice(1).map((m) => ({ role: m.role, content: m.content.length > 300 ? `${m.content.slice(0, 900)}…` : m.content }))));

    let buffer = "";
    let spokeAny = false;
    const t0 = (turn.t0 = Date.now());
    try {
      // Up to two tool rounds (estimate_value / check_eligibility), then the spoken answer.
      for (let round = 0; round < 3; round++) {
        let toolCalls = null;
        for await (const piece of chatStream(messages, turn.abort.signal, round < 2 ? TOOL_DEFS : undefined)) {
          if (this.turn !== turn) return;
          if (piece.toolCalls) { toolCalls = piece.toolCalls; continue; }
          if (DEBUG && !turn.text) console.log(`[timing ${this.id}] first token +${Date.now() - t0} ms`);
          const clean = piece.text.replace(/[*#_`>]/g, "").replace(/₹\s?/g, "");
          turn.text += clean;
          buffer += clean;
          this.send({ type: "agent_text", turnId: turn.id, text: clean });
          // Send whole sentences (or, for the very first piece, a clause) to the voice,
          // so Riya starts speaking early but still sounds natural.
          const cut = lastSentenceBreak(buffer, !spokeAny);
          if (cut > 0) {
            if (DEBUG && !spokeAny) console.log(`[timing ${this.id}] first text to voice +${Date.now() - t0} ms: "${buffer.slice(0, cut)}"`);
            turn.tts.speak(buffer.slice(0, cut)); buffer = buffer.slice(cut); spokeAny = true;
          }
        }
        if (!toolCalls) break;
        messages.push({ role: "assistant", content: turn.text || null, tool_calls: toolCalls });
        for (const call of toolCalls) {
          const result = runTool(call.function.name, call.function.arguments);
          if (call.function.name === "check_eligibility" && result.status) {
            try { this.eligibility = { card_id: JSON.parse(call.function.arguments).card_id, status: result.status }; } catch {}
          }
          if (DEBUG) console.log(`[tool ${this.id}] ${call.function.name}(${call.function.arguments}) -> ${JSON.stringify(result)}`);
          this.send({ type: "tool", name: call.function.name, args: call.function.arguments, result });
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
        }
      }
    } catch (err) {
      if (turn.abort.signal.aborted) return;
      console.error(`[call ${this.id}] chat:`, err.message);
      if (isOutOfCredits(err)) return this.outOfCredits();
      if (!turn.text) { turn.text = "Sorry, I had a small technical glitch. Could you say that again?"; buffer = turn.text; this.send({ type: "agent_text", turnId: turn.id, text: turn.text }); }
    }
    if (this.turn !== turn) return;
    if (!turn.text.trim()) { turn.text = "Sorry, could you say that again?"; buffer = turn.text; this.send({ type: "agent_text", turnId: turn.id, text: turn.text }); }
    turn.tts.speak(buffer);
    turn.tts.flush();
    turn.generating = false;
    turn.text = turn.text.trim();
    this.history.push({ role: "assistant", content: turn.text });
    this.send({ type: "agent_text", turnId: turn.id, final: true });
    // Riya asked for a mobile number: collect digits patiently on the next turn.
    const lastQuestion = (turn.text.match(/[^.!?]*\?/g) ?? []).at(-1) ?? "";
    this.collectingPhone = /(mobile|phone) number/i.test(lastQuestion) && !/is that (all )?(correct|right)|confirm/i.test(turn.text);
    this.collectingEmail = /e-?mail/i.test(lastQuestion) && !/is that (all )?(correct|right)|confirm/i.test(turn.text);
    this.phoneBuffer = "";
    // Riya said the closing line: end the call once the customer has heard it.
    if (CLOSING_MARKER.test(turn.text)) { turn.endAfter = true; clearTimeout(this.silenceTimer); }
    this.updateLead();
    if (!turn.playing) {
      if (turn.endAfter) return this.finishCall();
      this.turn = null;
      this.armSilenceTimer();
    }
  }

  // Wait for the last lead extraction (so the lead is saved), then end the call.
  async finishCall() {
    if (this.finishing) return;
    this.finishing = true;
    clearTimeout(this.silenceTimer);
    for (let i = 0; i < 40 && (this.extracting || this.extractAgain); i++) await new Promise((r) => setTimeout(r, 250));
    this.close("completed");
  }

  armSilenceTimer() {
    clearTimeout(this.silenceTimer);
    if (this.closed || this.reprompts >= 2) return;
    this.silenceTimer = setTimeout(() => {
      if (this.turn || this.closed) return;
      this.reprompts += 1;
      this.notes.push(this.reprompts === 1
        ? "The customer has been silent for a while. Re-prompt gently in one short sentence."
        : "The customer is still silent. Offer to book a callback instead, and close politely if they don't respond.");
      this.startTurn("(silence)");
    }, SILENCE_MS);
  }

  // ---------- lead capture (background, adds no delay to the conversation) ----------
  async updateLead() {
    if (this.extracting) { this.extractAgain = true; return; }
    this.extracting = true;
    try {
      this.lead = await extractLead(this.history.filter((m) => m.content !== "(silence)"), this.lead);
      this.lead.eligibility = this.eligibility ?? null;
      // Prefer what the server parsed directly from speech when extraction missed it.
      if (!this.lead.email && this.heardEmail) this.lead.email = this.heardEmail;
      if (!this.lead.mobile && this.heardMobile && /^[6-9]/.test(this.heardMobile)) this.lead.mobile = this.heardMobile;

      const { ready, problem } = readiness(this.lead);
      this.send({ type: "lead", lead: this.lead, leadId: this.leadId });
      if (problem && this.lead._lastProblem !== problem) {
        this.lead._lastProblem = problem;
        this.notes.push(`The requested callback time cannot be booked: ${problem} Offer two valid slots (Monday to Saturday, 10 AM to 7 PM, at least 2 hours from now, within 7 days).`);
      }
      if (ready && !this.leadId) {
        this.leadId = await saveLead(this.lead, this.id);
        this.send({ type: "lead_saved", leadId: this.leadId, lead: this.lead });
      }
    } catch (err) {
      console.error(`[call ${this.id}] lead extraction:`, err.message);
    } finally {
      this.extracting = false;
      if (this.extractAgain) { this.extractAgain = false; this.updateLead(); }
    }
  }

  endCall(reason) {
    if (this.closed) return;
    this.interrupt();
    if (reason === "time") this.speakFixed("We've reached the time limit for this demo call. Thanks for talking to me, and have a great day!", { endAfter: true });
    else this.close(reason);
  }

  // The Sarvam account has no credits left: tell the visitor plainly instead of going silent.
  outOfCredits() {
    if (this.closed) return;
    console.error(`[call ${this.id}] Sarvam account is out of credits`);
    this.send({ type: "error", message: "Riya is unavailable right now because the voice service has run out of credits. Please try again later." });
    this.close("error");
  }

  fail(err) {
    if (isOutOfCredits(err)) return this.outOfCredits();
    console.error(`[call ${this.id}]`, err.message);
    this.send({ type: "error", message: "The voice service had a problem. Please refresh and start the call again." });
    this.close("error");
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.maxTimer);
    clearTimeout(this.silenceTimer);
    clearTimeout(this.resumeTimer);
    this.turn?.abort.abort();
    this.turn?.tts.close();
    this.spareTts?.close();
    this.stt.close();
    this.send({ type: "ended", reason });
    console.log(`[call ${this.id}] ended (${reason}), ${this.history.length} messages, lead ${this.leadId ?? "none"}`);
  }
}

function lastSentenceBreak(text, first) {
  let idx = -1;
  const re = /[.!?](?=\s)/g;
  let m;
  while ((m = re.exec(text))) idx = m.index + 1;
  if (idx > 0) return idx;
  // No full stop yet: break at a comma so speech can start (sooner for the first piece).
  const minLen = first ? 30 : 140;
  if (text.length > minLen) {
    const comma = text.lastIndexOf(", ");
    if (comma > (first ? 20 : 60)) return comma + 1;
  }
  return -1;
}

// Count the digits in what the customer said, including spoken words
// ("nine eight", "double five", "triple zero").
const DIGIT_WORDS = { zero: "0", oh: "0", o: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9" };
export function spokenDigits(text) {
  let out = "";
  let repeat = 1;
  for (const tok of text.toLowerCase().match(/[a-z]+|\d/g) ?? []) {
    if (tok === "double") { repeat = 2; continue; }
    if (tok === "triple") { repeat = 3; continue; }
    const d = /\d/.test(tok) ? tok : DIGIT_WORDS[tok];
    if (d !== undefined) out += d.repeat(repeat);
    repeat = 1;
  }
  return out;
}

function isOutOfCredits(err) {
  return err?.statusCode === 402 || /credits? (exhausted|available)|insufficient_quota/i.test(`${err?.message ?? ""} ${JSON.stringify(err?.body ?? "")}`);
}
