// Browser side of the call: streams the mic to the server and plays Riya's voice as it arrives.
const $ = (id) => document.getElementById(id);
const callBtn = $("call"), statusEl = $("status"), log = $("log"), leadEl = $("lead"), kbEl = $("kb"), savedEl = $("saved");

const TTS_RATE = 24000;
let ws, ctx, playCtx, micStream, micNode, gain;
let playHead = 0, sources = new Set(), currentTurn = 0, audioEnded = false, agentBubble = null;

callBtn.onclick = () => (ws ? endCall() : startCall());

async function startCall() {
  callBtn.disabled = true;
  setStatus("Connecting…");
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
  } catch {
    setStatus("Microphone blocked. Allow microphone access and try again.");
    callBtn.disabled = false;
    return;
  }
  ctx = new AudioContext();
  await ctx.audioWorklet.addModule("mic-worklet.js");
  micNode = new AudioWorkletNode(ctx, "mic-processor");
  ctx.createMediaStreamSource(micStream).connect(micNode);
  // Riya's voice plays in its own audio context so it can be paused (not just muted)
  // while the customer talks, and resumed from the same word if it was only noise.
  playCtx = new AudioContext();
  gain = playCtx.createGain();
  gain.connect(playCtx.destination);

  log.innerHTML = "";
  savedEl.hidden = true;
  renderLead({});
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  ws.binaryType = "arraybuffer";
  ws.onopen = () => {
    micNode.port.onmessage = (e) => ws?.readyState === 1 && ws.send(e.data);
    callBtn.disabled = false;
    callBtn.classList.add("live");
    callBtn.querySelector("span").textContent = "End call";
    setStatus("Riya is speaking…");
  };
  ws.onmessage = (e) => (typeof e.data === "string" ? onMessage(JSON.parse(e.data)) : playPcm(e.data));
  ws.onclose = () => cleanup();
}

function onMessage(m) {
  switch (m.type) {
    case "agent_start":
      currentTurn = m.turnId; audioEnded = false; agentBubble = null;
      if (playCtx.state === "suspended") playCtx.resume();
      setStatus("Riya is speaking…");
      break;
    case "agent_text":
      if (m.turnId !== currentTurn) break;
      if (!agentBubble) agentBubble = addBubble("agent", "");
      if (m.text) agentBubble.textContent += m.text;
      break;
    case "agent_audio_end":
      if (m.turnId === currentTurn) { audioEnded = true; maybePlaybackDone(); }
      break;
    case "user_text":
      addBubble("user", m.text === "(silence)" ? "…" : m.text);
      setStatus("Riya is thinking…");
      break;
    case "listening":
      setStatus("Listening…");
      break;
    case "status":
      setStatus(m.text);
      break;
    case "pause":
      playCtx.suspend();  // also holds back audio that hasn't started yet
      setStatus("Listening… (Riya paused)");
      break;
    case "resume":
      if (playCtx.state === "suspended") { playCtx.resume(); setStatus("Riya is speaking…"); }
      break;
    case "stop":
      stopPlayback();
      if (agentBubble) agentBubble.classList.add("cut");
      break;
    case "kb":
      kbEl.innerHTML = m.ids.map((id) => `<code>${id}</code>`).join(" ") || "<em>none</em>";
      break;
    case "lead":
      renderLead(m.lead);
      break;
    case "lead_saved":
      renderLead(m.lead);
      savedEl.hidden = false;
      savedEl.textContent = m.lead.path === "CALLBACK"
        ? `✅ Callback booked · ${m.leadId} · ${formatSlot(m.lead.callback_slot_start)}`
        : `✅ Application started for ${cardName(m.lead.card_interest)} · ${m.leadId}`;
      break;
    case "error":
      setStatus(m.message);
      break;
    case "ended":
      if (m.reason === "error" && /unavailable|problem|busy/i.test(statusEl.textContent)) { setTimeout(() => ws?.close(), 500); break; }
      setStatus(m.reason === "error" ? "Call ended because of an error."
        : m.reason === "completed" ? "Call completed. Your relationship manager will be in touch!"
        : "Call ended. Thanks for trying Riya!");
      setTimeout(() => ws?.close(), 500);
      break;
  }
}

// ---------- playback ----------
function playPcm(buf) {
  const pcm = new Int16Array(buf);
  const audio = playCtx.createBuffer(1, pcm.length, TTS_RATE);
  const ch = audio.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 0x8000;
  const src = playCtx.createBufferSource();
  src.buffer = audio;
  src.connect(gain);
  playHead = Math.max(playHead, playCtx.currentTime + 0.04);
  src.start(playHead);
  playHead += audio.duration;
  sources.add(src);
  src.onended = () => { sources.delete(src); maybePlaybackDone(); };
}

function maybePlaybackDone() {
  if (audioEnded && sources.size === 0 && ws?.readyState === 1) {
    audioEnded = false;
    ws.send(JSON.stringify({ type: "playback_done", turnId: currentTurn }));
    setStatus("Listening… just speak");
  }
}

function stopPlayback() {
  for (const s of sources) { s.onended = null; try { s.stop(); } catch {} }
  sources.clear();
  playHead = 0;
  audioEnded = false;
  if (playCtx?.state === "suspended") playCtx.resume();
}

// ---------- UI ----------
function addBubble(who, text) {
  const div = document.createElement("div");
  div.className = `bubble ${who}`;
  div.textContent = text;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
  return div;
}

function setStatus(text) { statusEl.textContent = text; }

const LABELS = { full_name: "Name", mobile: "Mobile", email: "Email", city: "City", pin_code: "PIN code", employment_type: "Work", income_band: "Income band", date_of_birth: "Date of birth", card_interest: "Card", eligibility: "Eligibility check", path: "Next step", callback_slot_start: "Callback", consent_given: "Consent", details_confirmed: "Details confirmed" };
function renderLead(lead) {
  const rows = Object.entries(LABELS)
    .filter(([k]) => lead[k] !== null && lead[k] !== undefined && lead[k] !== "")
    .map(([k, label]) => {
      let v = lead[k];
      if (k === "mobile") v = `${v.slice(0, 5)} ${v.slice(5)}`;
      if (k === "callback_slot_start") v = formatSlot(v);
      if (typeof v === "boolean") v = v ? "Yes" : "Not yet";
      if (k === "path") v = v === "CALLBACK" ? "Callback" : "Card chosen";
      if (k === "card_interest") v = cardName(v);
      if (k === "eligibility") v = `${cardName(v.card_id)}: ${v.status === "LIKELY" ? "Likely eligible ✓" : v.status === "UNLIKELY" ? "Unlikely" : v.status}`;
      return `<dt>${label}</dt><dd>${escapeHtml(String(v))}</dd>`;
    });
  leadEl.innerHTML = rows.length ? rows.join("") : "<p class='muted'>Details appear here once you share them with Riya.</p>";
}

const CARD_NAMES = { SPARK: "Novira Spark", SECURE: "Novira Secure", CBPLUS: "Novira Cashback+", DRIVE: "Novira Drive", VOYAGER: "Novira Voyager", RESERVE: "Novira Reserve", BIZ: "Novira Business Edge" };
function cardName(id) { return CARD_NAMES[id] ?? id; }

function formatSlot(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
}

function escapeHtml(s) { return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]); }

function endCall() {
  try { ws?.send(JSON.stringify({ type: "end" })); } catch {}
  ws?.close();
}

function cleanup() {
  stopPlayback();
  micStream?.getTracks().forEach((t) => t.stop());
  ctx?.close();
  playCtx?.close();
  ws = null;
  callBtn.disabled = false;
  callBtn.classList.remove("live");
  callBtn.querySelector("span").textContent = "Start call";
  if (!/ended|completed|error|busy|blocked|unavailable|problem/i.test(statusEl.textContent)) setStatus("Call ended.");
}
