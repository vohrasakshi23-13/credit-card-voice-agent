// Thin wrappers around Sarvam's three APIs.
// - Speech to text and text to speech stream over WebSockets (Node's built-in WebSocket).
// - Chat uses the official sarvamai SDK with streaming.
import { SarvamAIClient } from "sarvamai";

const API_KEY = process.env.SARVAM_API_KEY;
if (!API_KEY) throw new Error("SARVAM_API_KEY is not set");

export const MODELS = {
  stt: "saaras:v4",
  chat: "sarvam-105b-conversations",
  tts: "bulbul:v3",
};
export const VOICE = process.env.RIYA_VOICE || "priya";
export const TTS_SAMPLE_RATE = 24000;

const sdk = new SarvamAIClient({ apiSubscriptionKey: API_KEY });
const authProtocol = () => [`api-subscription-key.${API_KEY}`];

// ---------- Speech to text (streaming, with voice-activity events) ----------
// onEvent receives { kind: "start" | "end" } or { kind: "transcript", text, language }.
export function openSpeechToText(onEvent, onError) {
  const query = new URLSearchParams({
    "language-code": "unknown",   // auto-detect: English, Hindi, Hinglish, other Indian languages
    model: MODELS.stt,
    mode: "translate",            // whatever the customer speaks, Riya receives English text
    input_audio_codec: "pcm_s16le",
    sample_rate: "16000",
    vad_signals: "true",
    // Words speech recognition should expect (it misheard "Spark" as "spa" without these).
    keyterms: JSON.stringify(["Novira", "Riya", "Spark", "Secure", "Cashback plus", "Drive", "Voyager", "Reserve", "Business Edge", "RuPay", "UPI", "GST", "EMI", "CIBIL", "lounge", "forex", "gmail"]),
  });
  const ws = new WebSocket(`wss://api.sarvam.ai/speech-to-text/ws?${query}`, authProtocol());
  const queue = [];
  const send = (pcm) => {
    const msg = JSON.stringify({ audio: { data: Buffer.from(pcm).toString("base64"), sample_rate: 16000, encoding: "audio/wav" } });
    if (ws.readyState === WebSocket.OPEN) ws.send(msg);
    else if (ws.readyState === WebSocket.CONNECTING && queue.length < 50) queue.push(msg);
  };
  ws.onopen = () => { for (const m of queue.splice(0)) ws.send(m); };
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === "events") {
      if (msg.data?.signal_type === "START_SPEECH") onEvent({ kind: "start" });
      if (msg.data?.signal_type === "END_SPEECH") onEvent({ kind: "end" });
    } else if (msg.type === "data") {
      onEvent({ kind: "transcript", text: (msg.data?.transcript ?? "").trim(), language: msg.data?.language_code });
    } else if (msg.type === "error") {
      onError(new Error(msg.data?.message || msg.data?.error || "speech-to-text error"));
    }
  };
  ws.onerror = () => onError(new Error("speech-to-text connection error"));
  ws.onclose = (e) => { if (e.code !== 1000 && e.code !== 1005) onError(new Error(`speech-to-text closed (${e.code})`)); };
  return { send, close: () => { try { ws.close(); } catch {} } };
}

// ---------- Text to speech (streaming) ----------
// Returns a socket you feed text into; audio arrives as raw 16-bit PCM at 24 kHz.
export function openTextToSpeech() {
  const ws = new WebSocket(`wss://api.sarvam.ai/text-to-speech/ws?model=${MODELS.tts}&send_completion_event=true`, authProtocol());
  const handlers = { audio: () => {}, done: () => {}, error: () => {} };
  const pending = [];
  let open = false;
  const sendJson = (obj) => (open ? ws.send(JSON.stringify(obj)) : pending.push(obj));
  ws.onopen = () => {
    open = true;
    ws.send(JSON.stringify({ type: "config", data: {
      language_code: "en-IN", speaker: VOICE, output_audio_codec: "linear16", speech_sample_rate: TTS_SAMPLE_RATE,
      enable_preprocessing: true, pace: 1.05, min_buffer_size: 40, max_chunk_length: 160,
    } }));
    for (const m of pending.splice(0)) ws.send(JSON.stringify(m));
  };
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === "audio") handlers.audio(Buffer.from(msg.data.audio, "base64"));
    else if (msg.type === "event" && msg.data?.event_type === "final") handlers.done();
    else if (msg.type === "error") handlers.error(new Error(msg.data?.message || "text-to-speech error"));
  };
  ws.onerror = () => handlers.error(new Error("text-to-speech connection error"));
  const ping = setInterval(() => open && ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: "ping" })), 20000);
  ws.onclose = () => { clearInterval(ping); open = false; };
  return {
    get alive() { return ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN; },
    on(event, fn) { handlers[event] = fn; },
    speak(text) { if (text.trim()) sendJson({ type: "text", data: { text } }); },
    flush() { sendJson({ type: "flush" }); },
    close() { clearInterval(ping); try { ws.close(); } catch {} },
  };
}

// ---------- Chat ----------
// Yields { text } pieces as they stream, then { toolCalls } if the model asked for tools.
export async function* chatStream(messages, signal, tools) {
  const stream = await sdk.chat.completions(
    { model: MODELS.chat, messages, stream: true, temperature: 0.3, max_tokens: 350, ...(tools ? { tools, tool_choice: "auto" } : {}) },
    { abortSignal: signal, maxRetries: 1 },
  );
  const calls = [];
  for await (const chunk of stream) {
    const delta = chunk.choices?.[0]?.delta ?? {};
    if (delta.content) yield { text: delta.content };
    for (const tc of delta.tool_calls ?? []) {
      const i = tc.index ?? calls.length;
      calls[i] ??= { id: tc.id, type: "function", function: { name: "", arguments: "" } };
      if (tc.id) calls[i].id = tc.id;
      if (tc.function?.name) calls[i].function.name += tc.function.name;
      if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
    }
  }
  if (calls.length) yield { toolCalls: calls.filter(Boolean) };
}

export async function chatJson(messages) {
  const res = await sdk.chat.completions(
    { model: MODELS.chat, messages, temperature: 0, max_tokens: 500, response_format: { type: "json_object" } },
    { maxRetries: 1, timeoutInSeconds: 20 },
  );
  const text = res.choices?.[0]?.message?.content ?? "";
  const match = text.match(/\{[\s\S]*\}/);
  return match ? JSON.parse(match[0]) : {};
}
