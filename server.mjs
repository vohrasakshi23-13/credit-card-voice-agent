// Web server: serves the page in public/ and runs one live voice session per WebSocket.
// Start with: node --env-file=.env server.mjs   (on Render: node server.mjs, key set in Environment)
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { WebSocketServer } from "ws";
import { CallSession } from "./src/session.mjs";

const PORT = Number(process.env.PORT) || 3000;
const MAX_CALLS = Number(process.env.MAX_CONCURRENT_CALLS) || 5;
const PUBLIC_DIR = new URL("./public/", import.meta.url).pathname;
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".pdf": "application/pdf" };

const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  if (path === "/healthz") return res.end("ok");
  const file = normalize(join(PUBLIC_DIR, path === "/" ? "index.html" : path));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  try {
    const body = await readFile(file);
    res.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "Cache-Control": "no-cache" });
    res.end(body);
  } catch {
    res.writeHead(404); res.end("Not found");
  }
});

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 1 << 20 });
let active = 0;

wss.on("connection", (ws) => {
  if (active >= MAX_CALLS) {
    ws.send(JSON.stringify({ type: "error", message: "Riya is busy with other callers right now. Please try again in a few minutes." }));
    return ws.close();
  }
  active += 1;
  let session;
  try {
    session = new CallSession(ws);
  } catch (err) {
    console.error("could not start call:", err.message);
    ws.send(JSON.stringify({ type: "error", message: "Could not start the call." }));
    active -= 1;
    return ws.close();
  }
  ws.on("message", (data, isBinary) => {
    if (isBinary) return session.onMicAudio(data);
    try { session.onBrowserMessage(JSON.parse(data)); } catch {}
  });
  ws.on("close", () => { active -= 1; session.close("disconnected"); });
});

server.listen(PORT, () => console.log(`Riya is listening on http://localhost:${PORT}`));
