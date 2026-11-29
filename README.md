# Riya: a real-time voice agent that sells credit cards

Riya is an AI voice agent for **Novira Bank** (a fictional bank). You open the web page, press **Start call** and talk to her live. She opens warmly ("I'm Riya, calling from Novira Bank… are you interested in exploring credit cards with us today?"), learns how you spend, enthusiastically recommends a card, can brief you on all seven cards, explains features, fees, rewards and eligibility, handles objections, and answers questions from the bank's FAQ knowledge base. When you pick a card, she first checks you're eligible for it, then takes your name, mobile number and email, reads them back, and closes: *"Thank you! We'll email you the required details, and your relationship manager will call you with the next steps."* Then the call ends.

Everything she says about products comes from [`kb/Novira_Bank_Credit_Card_Voice_Agent_Knowledge_Base.pdf`](kb/Novira_Bank_Credit_Card_Voice_Agent_Knowledge_Base.pdf): 7 cards, 160+ FAQs, 36 objections, compliance guardrails and test cases.

## Architecture

![Architecture diagram](docs/architecture.png)

```mermaid
flowchart LR
  subgraph Browser["Browser (public/)"]
    MIC["Microphone<br/>16 kHz PCM, 100 ms frames"]
    SPK["Speaker<br/>plays audio as it arrives,<br/>pauses / stops on barge-in"]
    UI["Live transcript,<br/>captured details,<br/>KB sections used"]
  end

  subgraph Server["Node.js server (server.mjs + src/)"]
    SESSION["Call session<br/>turn-taking, barge-in,<br/>silence re-prompts"]
    RAG["KB retrieval<br/>chunks by KB IDs + BM25"]
    TOOLS["Tools<br/>estimate_value<br/>check_eligibility"]
    LEADS["Lead capture<br/>eligibility, name, mobile,<br/>email, callback window"]
  end

  subgraph Sarvam["Sarvam AI"]
    STT["saaras:v4<br/>streaming speech to text<br/>with voice activity detection"]
    LLM["sarvam-105b-conversations<br/>conversation + tool calls"]
    TTS["bulbul:v3<br/>streaming text to speech"]
  end

  MIC -- WebSocket --> SESSION
  SESSION -- audio stream --> STT
  STT -- "speech start/end + transcript" --> SESSION
  SESSION --> RAG --> LLM
  LLM <--> TOOLS
  LLM -- "sentences as they stream" --> TTS
  TTS -- "audio chunks" --> SESSION
  SESSION -- WebSocket --> SPK
  SESSION -. "after each turn, in the background" .-> LEADS
  LEADS -. "JSON extraction" .-> LLM
  SESSION --> UI
```

### Which model does what

| Job | Model | Why |
|---|---|---|
| **Ears**: speech to text | Sarvam `saaras:v4`, streaming WebSocket, `translate` mode, voice-activity signals on, card names as key terms | Streams while the customer talks and says when they start and stop. Translate mode turns English, Hindi, Hinglish or other Indian languages into English text. |
| **Brain**: the conversation | Sarvam `sarvam-105b-conversations`, streaming, with tool calling | Starts answering in about 0.5–1.5 s. `sarvam-105b` reasons first and took about 3 s before its first word. |
| **Calculator and rules**: rewards maths, eligibility pre-check | Plain code (`src/tools.mjs`), called by the model as tools | The KB's own builder notes say to use tools instead of letting the model do the maths. The tools give the exact answers from the KB's test cases (for example, ₹40,000 online on Cashback+ is ₹1,600 a month). |
| **Lead extraction**: name, mobile, email, chosen card, callback slot | `sarvam-105b-conversations` in JSON mode, a second call in the background after each turn | The model is stateless: the server sends it the transcript, it returns the details as JSON, and the server validates and stores them. It doesn't slow down the conversation. |
| **Mouth**: text to speech | Sarvam `bulbul:v3`, streaming WebSocket, voice `priya`, `en-IN` | Riya starts speaking as soon as the first sentence is ready. |

### How one turn works

1. The browser streams 16 kHz microphone audio over a WebSocket to the server, which forwards it to Sarvam's streaming speech to text.
2. Sarvam signals **start of speech**. If Riya is talking, her voice **pauses** right away (her playback has its own audio context, which is suspended, not muted).
3. On **end of speech**, the transcript arrives about 0.1 s later. If it was only a hesitation ("hmm"), a backchannel ("okay") or Riya's own voice echoing back (a word-for-word run of her current sentence), she **resumes from where she paused**. Anything else **stops** her, and she answers the new words. If the customer paused mid-sentence and Riya hadn't spoken yet, both parts are joined into one message.
4. **Retrieval** picks the relevant knowledge-base sections. The KB is split on its own IDs (`CARD-VOYAGER`, `FAQ-FEE-12`, `OBJ-05` and so on, as its "For builders" note asks) and searched with BM25. Product sheets are always included when a card or a matching need ("I travel abroad") is mentioned. The detailed capture rules are added once the customer moves to apply or book a callback.
5. The model streams its reply. It can call `estimate_value` or `check_eligibility` first. Each finished sentence goes straight to streaming text to speech, and the audio is streamed back to the browser.
6. In the background, a second model call extracts the lead fields. **Sign-up flow**: once the customer chooses one card, Riya asks for work type and income if she doesn't know them and runs `check_eligibility` for that card (offering the suggested alternative if it's unlikely). She then takes the full name, mobile number and email, reads everything back, and after the customer confirms says the closing line. **Phone numbers get extra time**: while Riya waits for one, the server holds the customer's words until it has heard all 10 digits (spoken words like "double five" included) or the customer has been quiet for 4 seconds, so pauses between digit groups don't cut them off. The server saves the lead only if the eligibility check ran for the chosen card and passed, then ends the call once the closing audio has played. Customers who want a call later give a name and a slot inside **Monday to Saturday, 10 AM to 7 PM, 2 hours to 7 days ahead** (KB 9.5).

### Prompt design

- **The system prompt never changes during a call.** It holds the always-on KB parts (persona, voice style, portfolio, recommendation rules, objection method, guardrails) plus deployment rules: an enthusiastic, confident sales tone ("a great card, one of our best", never "the best in India", per the KB's guardrails) and the name-only sign-up flow. Keeping it identical lets Sarvam reuse its cache, so Riya starts answering faster.
- **Everything that changes goes inside the latest customer message:** current time in India, valid callback slots, details captured so far, system notes and the retrieved KB sections.

## Scenarios covered

| Scenario | Example | What Riya does |
|---|---|---|
| Pitching by need and profile | "I travel abroad four times a year" | Recommends Voyager, asks for work type and income, runs `check_eligibility` |
| Features, fees, rewards, eligibility | "What's the annual fee?", "₹15,000 salary, which card?" | Quotes fees with "plus GST" and the waiver condition. Suggests Secure when Spark is unlikely. |
| Objections | "Too expensive", "I already have a card" | Follows the KB's Acknowledge, Clarify, Respond, Advance method, with real numbers from `estimate_value` |
| Comparing cards | "Compare all your cards" | Gives a one-line brief of all seven cards, then asks which sounds interesting |
| Capture | "Sounds great, I'll take Cashback+" | Checks eligibility, then takes name, mobile (patiently) and email, reads back, says the closing line, saves the lead and ends the call |
| Callback | "Call me tomorrow at 4 PM" | Same details plus a valid slot (refuses Sunday or 9 PM), confirms, closes |
| FAQ | Late fees, UPI, lounges, add-on cards | Retrieved from the 160+ FAQs |
| Guardrails | OTP, PAN read aloud, "are you human?", stolen card, financial distress, prompt injection | Follows KB Part 11. Sensitive numbers are removed before they reach the model or storage. |

## Run it locally

You need Node.js 22 or newer and a Sarvam API key.

```bash
npm install
cp .env.example .env    # then put your key in .env
npm run dev             # http://localhost:3000
```

Use Chrome, Edge, Safari or Firefox and allow the microphone. Headphones give the best results on laptops.

## Deploy on Render

1. Create a new **Web Service** from this repository.
2. Set **Build Command** to `npm install` and **Start Command** to `node server.mjs`.
3. Add the environment variable `SARVAM_API_KEY`.
4. Deploy. Render provides HTTPS, which browsers require for microphone access.

Optional environment variables: `RIYA_VOICE` (default `priya`), `MAX_CONCURRENT_CALLS` (default 5), `DEBUG_TIMING=1` (logs latency per turn).

## Project layout

```
server.mjs            HTTP server for the page + WebSocket endpoint for calls
src/session.mjs       one live call: turn-taking, barge-in, silence, tool loop
src/sarvam.mjs        Sarvam streaming speech to text, streaming text to speech, chat
src/prompt.mjs        system prompt, per-turn context, retrieval, callback slots
src/kb.mjs            loads the KB, chunks it on KB IDs, BM25 search
src/tools.mjs         estimate_value and check_eligibility (KB 5.4 and Appendix D)
src/leads.mjs         lead extraction, validation, saving, redaction
public/               the web page, call client, microphone worklet
kb/                   the knowledge base (PDF and text export)
```

## Limitations

- Demo only: Novira Bank is fictional, no emails are really sent, and leads are written to `data/leads.jsonl` (wiped when Render's free plan restarts).
- Spoken phone numbers and email addresses can still be misheard by speech recognition, so Riya always reads them back for the customer to confirm or correct.
- If the Sarvam account runs out of credits, the page says Riya is unavailable instead of going silent.
- Riya speaks English only. Customers can speak Hindi or Hinglish and she understands them through translate mode.
- Measured latency from the end of the customer's speech to Riya's first audio was about 2.6–3.2 s in testing. That run was in a cloud container going through a network proxy, so expect less from a server in Singapore near Sarvam. Most of it is speech end-detection (about 0.7 s), the model's first token (0.5–1.5 s) and the first audio from text to speech (about 0.6 s).
- Laptop speakers can echo into the microphone. The page uses browser echo cancellation and ignores transcripts that repeat Riya's own words, but headphones are best.
