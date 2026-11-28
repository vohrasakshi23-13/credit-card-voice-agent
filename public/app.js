// Browser side of the call: streams the mic to the server and plays Riya's voice as it arrives.
const $ = (id) => document.getElementById(id);
const callBtn = $("call"), statusEl = $("status"), log = $("log"), leadEl = $("lead"), kbEl = $("kb"), savedEl = $("saved");

const TTS_RATE = 24000;
let ws, ctx, micStream, micNode, gain;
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
  gain = ctx.createGain();
  gain.connect(ctx.destination);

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
      gain.gain.setTargetAtTime(1, ctx.currentTime, 0.05);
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
    case "duck":
      gain.gain.setTargetAtTime(0.15, ctx.currentTime, 0.03);
      break;
    case "unduck":
      gain.gain.setTargetAtTime(1, ctx.currentTime, 0.05);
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
        : `✅ Application link sent (demo) · ${m.leadId}`;
      break;
    case "error":
      setStatus(m.message);
      break;
    case "ended":
      setStatus(m.reason === "error" ? "Call ended because of an error." : "Call ended. Thanks for trying Riya!");
      break;
  }
}

// ---------- playback ----------
function playPcm(buf) {
  const pcm = new Int16Array(buf);
  const audio = ctx.createBuffer(1, pcm.length, TTS_RATE);
  const ch = audio.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 0x8000;
  const src = ctx.createBufferSource();
  src.buffer = audio;
  src.connect(gain);
  playHead = Math.max(playHead, ctx.currentTime + 0.04);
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

const LABELS = { full_name: "Name", mobile: "Mobile", city: "City", pin_code: "PIN code", employment_type: "Work", income_band: "Income band", date_of_birth: "Date of birth", card_interest: "Card", path: "Next step", callback_slot_start: "Callback", consent_given: "Consent", details_confirmed: "Details confirmed" };
function renderLead(lead) {
  const rows = Object.entries(LABELS)
    .filter(([k]) => lead[k] !== null && lead[k] !== undefined && lead[k] !== "")
    .map(([k, label]) => {
      let v = lead[k];
      if (k === "mobile") v = `${v.slice(0, 5)} ${v.slice(5)}`;
      if (k === "callback_slot_start") v = formatSlot(v);
      if (typeof v === "boolean") v = v ? "Yes" : "Not yet";
      if (k === "path") v = v === "CALLBACK" ? "Callback" : "Application link";
      return `<dt>${label}</dt><dd>${escapeHtml(String(v))}</dd>`;
    });
  leadEl.innerHTML = rows.length ? rows.join("") : "<p class='muted'>Details appear here once you share them with Riya.</p>";
}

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
  ws = null;
  callBtn.disabled = false;
  callBtn.classList.remove("live");
  callBtn.querySelector("span").textContent = "Start call";
  if (!/ended|error|busy|blocked/i.test(statusEl.textContent)) setStatus("Call ended.");
}
