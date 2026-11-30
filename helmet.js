// helmet.js — lets the ESP32 helmet use the same MotoSafe assistant as the app.
// Plugged into server.js (zero npm dependencies, Node 18+).
//
//   POST /api/helmet/voice      helmet → raw 16 kHz 16-bit mono PCM (the question)
//                               ← raw 16 kHz 16-bit mono PCM (the spoken answer), streamed
//                               headers in:  x-device-id, x-access-code, x-helmet-battery (optional)
//                               headers out: x-transcript, x-reply, x-action (URL-encoded)
//   POST /api/helmet/ask        { deviceId, message }  — same as above but typed (testing); ?format=json for text
//   POST /api/context           app → { deviceId, context:{ phone:{battery,pluggedIn}, loc:{lat,lon} } }
//   GET  /api/helmet/events     app ← long-poll ?deviceId=&after=  → { events:[{id,ts,kind,...}], last }
//   GET  /api/helmet/state      ?deviceId=  → what the server knows (app online, helmet seen, context age)
//
// "App" questions (phone battery, where am I, helmet battery) are answered from the context the app
// keeps posting. "App" commands (navigate to X, call my emergency contact) are passed to the app
// as events; the app's bridge hook (useHelmetBridge.js) acts on them.

const SR = 16000;
const TTS_PROVIDER = (process.env.TTS_PROVIDER || "groq").toLowerCase();          // groq | google | off
const TTS_BASE = (process.env.TTS_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, "");
const TTS_MODEL = process.env.TTS_MODEL || "canopylabs/orpheus-v1-english";
const TTS_VOICE = process.env.TTS_VOICE || "hannah";
const GOOGLE_TTS_KEY = process.env.GOOGLE_TTS_KEY || "";
const CONTEXT_FRESH_MS = 5 * 60 * 1000;      // older phone data is not presented as current
const APP_ONLINE_MS = 90 * 1000;             // app polled within this time → it can act on commands
const MAX_PCM = 1024 * 1024;                 // ~32 s of audio

// ── per-device memory (one Render instance → a Map is enough) ──
const devices = new Map();
function dev(id) {
  id = String(id || "helmet01").slice(0, 40).replace(/[^\w.-]/g, "") || "helmet01";
  if (!devices.has(id)) devices.set(id, { id, ctx: null, ctxAt: 0, helmetAt: 0, helmetBattery: null, appAt: 0, events: [], nextId: 1, waiters: [], history: [] });
  return devices.get(id);
}
function pushEvent(d, ev) {
  const e = { id: d.nextId++, ts: Date.now(), ...ev };
  d.events.push(e);
  if (d.events.length > 50) d.events.shift();
  const w = d.waiters; d.waiters = [];
  w.forEach((fn) => fn());
  return e;
}
function rememberContext(deviceId, ctx) {
  if (!deviceId || !ctx || typeof ctx !== "object") return;
  const d = dev(deviceId);
  d.ctx = ctx; d.ctxAt = Date.now(); d.appAt = Date.now();
}

// ── intents the app performs (before the AI) ──
function appIntent(text) {
  const t = String(text || "").trim().replace(/[.?!،۔]+$/u, "");
  let m;
  if (/^(stop|end|cancel|close)\s+(the\s+)?(navigation|route|directions)$/i.test(t)) return { action: "stop_navigation" };
  if ((m = t.match(/^(?:please\s+)?(?:navigate|take me|directions|direction|route|go|drive|ride|guide me|show me the way)\s+(?:me\s+)?(?:to|till|towards)\s+(.+)$/i))) return { action: "navigate", query: m[1].trim() };
  if ((m = t.match(/^(?:navigate|navigation)\s+(.+)$/i))) return { action: "navigate", query: m[1].trim() };
  if ((m = t.match(/^(?:show me|find|take me to)\s+(?:the\s+)?(?:nearest|closest)\s+(.+?)(?:\s+near me)?$/i))) return { action: "navigate", query: "nearest " + m[1].trim() };
  if ((m = t.match(/^(.+?)\s+(?:le chalo|ly chalo|jana hai|jaana hai|ka rasta|ka raasta)$/i))) return { action: "navigate", query: m[1].trim() };
  if (/^(please\s+)?(call|phone|ring)\s+(my\s+)?(emergency contact|emergency|guardian|parents?|mom|mother|dad|father)\b/i.test(t)) return { action: "call_emergency" };
  if (/^(send|share)\s+(my\s+)?(location|sos)\b|^(sos|help me|emergency)$/i.test(t)) return { action: "sos" };
  return null;
}
function intentReply(it, appOnline) {
  if (!appOnline) return "Your phone app is not connected, so I can't do that right now. Open the MotoSafe app and try again.";
  if (it.action === "navigate") return `Okay, starting directions to ${it.query} on your phone.`;
  if (it.action === "stop_navigation") return "Okay, stopping navigation.";
  if (it.action === "call_emergency") return "Okay, calling your emergency contact from your phone.";
  if (it.action === "sos") return "Okay, sending your location to your emergency contacts.";
  return "Okay.";
}

// ── context lines for the AI (what the phone + helmet know right now) ──
function contextForAnswer(d, helmetBattery) {
  const fresh = d.ctx && Date.now() - d.ctxAt < CONTEXT_FRESH_MS;
  const c = fresh ? { ...d.ctx } : {};
  c.helmet = { connected: true, battery: helmetBattery !== null && helmetBattery !== undefined ? helmetBattery : d.helmetBattery };
  if (c.helmet.battery === null || c.helmet.battery === undefined) delete c.helmet.battery;
  return c;
}

// ── WAV helpers ──
function pcmToWav(pcm, rate = SR) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8);
  h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
// Any PCM/float WAV → 16 kHz 16-bit mono PCM (what the helmet plays)
function wavTo16k(buf) {
  if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF") throw new Error("TTS did not return a WAV file");
  let p = 12, fmt = null, data = null;
  while (p + 8 <= buf.length) {
    const id = buf.toString("ascii", p, p + 4); let size = buf.readUInt32LE(p + 4);
    if (id === "data" && (size === 0 || size === 0xffffffff || p + 8 + size > buf.length)) size = buf.length - p - 8;   // streamed WAV
    if (id === "fmt ") fmt = { tag: buf.readUInt16LE(p + 8), ch: buf.readUInt16LE(p + 10), rate: buf.readUInt32LE(p + 12), bits: buf.readUInt16LE(p + 22) };
    if (id === "data") { data = buf.subarray(p + 8, p + 8 + size); break; }
    p += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error("bad WAV from TTS");
  const bps = fmt.bits / 8, frame = bps * fmt.ch, n = Math.floor(data.length / frame);
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let c = 0; c < fmt.ch; c++) {
      const o = i * frame + c * bps;
      if (fmt.tag === 3 && fmt.bits === 32) s += data.readFloatLE(o);
      else if (fmt.bits === 16) s += data.readInt16LE(o) / 32768;
      else if (fmt.bits === 32) s += data.readInt32LE(o) / 2147483648;
      else if (fmt.bits === 24) s += data.readIntLE(o, 3) / 8388608;
      else if (fmt.bits === 8) s += (data[o] - 128) / 128;
    }
    mono[i] = s / fmt.ch;
  }
  const ratio = fmt.rate / SR, outN = Math.floor(n / ratio), out = Buffer.alloc(outN * 2);
  for (let i = 0; i < outN; i++) {
    const a = i * ratio, b = a + ratio;                 // average the source samples this output sample covers
    let s = 0, k = 0;
    for (let j = Math.floor(a); j < Math.min(n, Math.ceil(b)); j++) { s += mono[j]; k++; }
    const v = Math.max(-1, Math.min(1, k ? s / k : 0));
    out.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  return out;
}

// split into pieces of at most `max` characters, on sentence / comma / word boundaries
function splitText(text, max = 190) {
  const out = []; let rest = String(text || "").trim();
  while (rest.length > max) {
    let cut = Math.max(rest.lastIndexOf(". ", max), rest.lastIndexOf("? ", max), rest.lastIndexOf("! ", max));
    if (cut < 40) cut = rest.lastIndexOf(", ", max);
    if (cut < 40) cut = rest.lastIndexOf(" ", max);
    if (cut < 1) cut = max - 1;
    out.push(rest.slice(0, cut + 1).trim()); rest = rest.slice(cut + 1).trim();
  }
  if (rest) out.push(rest);
  return out;
}

// text → 16 kHz PCM (one piece)
async function ttsPiece(text, key) {
  if (TTS_PROVIDER === "google" || (TTS_PROVIDER === "auto" && GOOGLE_TTS_KEY)) {
    const lang = /[؀-ۿ]/.test(text) ? "ur-IN" : (process.env.GOOGLE_TTS_LANG || "en-IN");
    const r = await fetch(`https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(GOOGLE_TTS_KEY)}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: { text }, voice: { languageCode: lang }, audioConfig: { audioEncoding: "LINEAR16", sampleRateHertz: SR, speakingRate: 1.05 } }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j.error && j.error.message) || `Google TTS ${r.status}`);
    return wavTo16k(Buffer.from(j.audioContent || "", "base64"));
  }
  const r = await fetch(`${TTS_BASE}/audio/speech`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.TTS_API_KEY || key}` },
    body: JSON.stringify({ model: TTS_MODEL, voice: TTS_VOICE, input: text, response_format: "wav" }),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => "");
    let msg = t.slice(0, 200); try { msg = JSON.parse(t).error.message; } catch (_) {}
    throw new Error(`TTS ${r.status}: ${msg}`);
  }
  return wavTo16k(Buffer.from(await r.arrayBuffer()));
}

// ── install into server.js ──
module.exports = function install({ answer, transcribe, send, readBody, authorized, KEY, STT_KEY, GHOSTS }) {

  async function speakTo(res, text, meta) {
    res.writeHead(200, {
      "content-type": "application/octet-stream",          // raw PCM s16le 16 kHz mono
      "x-sample-rate": String(SR),
      "x-transcript": encodeURIComponent(meta.transcript || "").slice(0, 1500),
      "x-reply": encodeURIComponent(text || "").slice(0, 1500),
      "x-action": meta.action || "",
      "access-control-allow-origin": "*",
      "access-control-expose-headers": "x-transcript, x-reply, x-action, x-sample-rate",
      "cache-control": "no-store",
    });
    if (!text || TTS_PROVIDER === "off") return res.end();
    const pieces = splitText(text);
    // synthesize all pieces in parallel, send them in order as soon as each is ready
    const jobs = pieces.map((p) => ttsPiece(p, KEY).catch((e) => { console.log("[tts] failed:", e.message); return null; }));
    let any = false;
    for (const j of jobs) {
      const pcm = await j;
      if (pcm && pcm.length) { any = true; res.write(pcm); }
    }
    if (!any) console.log("[tts] no audio produced — the helmet will buzz instead");
    res.end();
  }

  async function handleQuestion(res, d, transcript, helmetBattery, fmtJson) {
    const it = appIntent(transcript);
    let reply, action = "";
    if (it) {
      const appOnline = Date.now() - d.appAt < APP_ONLINE_MS;
      reply = intentReply(it, appOnline);
      if (appOnline) { action = it.action; pushEvent(d, { kind: "action", ...it, transcript }); }
    } else {
      reply = await answer(transcript.slice(0, 800), d.history, process.env.TZ_DEFAULT || "Asia/Karachi", contextForAnswer(d, helmetBattery));
      d.history.push({ role: "user", content: transcript }, { role: "assistant", content: reply });
      d.history = d.history.slice(-10);
    }
    pushEvent(d, { kind: "conversation", source: "helmet", transcript, reply, action });
    if (fmtJson) return send(res, 200, { transcript, reply, action });
    return speakTo(res, reply, { transcript, action });
  }

  return async function handle(req, res, url) {
    const p = url.pathname;
    if (!p.startsWith("/api/helmet/") && p !== "/api/context") return false;
    if (!authorized(req)) { send(res, 401, { error: "Wrong or missing access code." }); return true; }

    // app keeps the server up to date (every ~30 s while open)
    if (req.method === "POST" && p === "/api/context") {
      const body = JSON.parse((await readBody(req, 20 * 1024)).toString("utf8") || "{}");
      rememberContext(body.deviceId, body.context);
      send(res, 200, { ok: true }); return true;
    }

    // app waits for helmet conversations / commands (long-poll, 25 s)
    if (req.method === "GET" && p === "/api/helmet/events") {
      const d = dev(url.searchParams.get("deviceId")); d.appAt = Date.now();
      const after = Number(url.searchParams.get("after") || 0);
      const pending = () => d.events.filter((e) => e.id > after);
      if (!pending().length && after >= 0) {
        await new Promise((ok) => { const t = setTimeout(ok, 25000); d.waiters.push(() => { clearTimeout(t); ok(); }); });
      }
      d.appAt = Date.now();
      send(res, 200, { events: pending(), last: d.nextId - 1 }); return true;
    }

    if (req.method === "GET" && p === "/api/helmet/state") {
      const d = dev(url.searchParams.get("deviceId")), now = Date.now();
      send(res, 200, { deviceId: d.id, appOnline: now - d.appAt < APP_ONLINE_MS, contextAgeS: d.ctxAt ? Math.round((now - d.ctxAt) / 1000) : null,
        helmetSeenS: d.helmetAt ? Math.round((now - d.helmetAt) / 1000) : null, helmetBattery: d.helmetBattery, tts: { provider: TTS_PROVIDER, model: TTS_MODEL, voice: TTS_VOICE } });
      return true;
    }

    // typed question (testing from a browser / curl)
    if (req.method === "POST" && p === "/api/helmet/ask") {
      if (!KEY) { send(res, 500, { error: "No LLM_API_KEY set." }); return true; }
      const body = JSON.parse((await readBody(req, 20 * 1024)).toString("utf8") || "{}");
      const d = dev(body.deviceId);
      const msg = String(body.message || "").trim().slice(0, 800);
      if (!msg) { send(res, 400, { error: "Empty message." }); return true; }
      await handleQuestion(res, d, msg, null, url.searchParams.get("format") === "json");
      return true;
    }

    // the helmet's question (raw PCM)
    if (req.method === "POST" && p === "/api/helmet/voice") {
      const t0 = Date.now();
      const d = dev(req.headers["x-device-id"]); d.helmetAt = Date.now();
      const hb = Number(req.headers["x-helmet-battery"]);
      const helmetBattery = isFinite(hb) && hb >= 0 && hb <= 100 ? Math.round(hb) : null;
      if (helmetBattery !== null) d.helmetBattery = helmetBattery;
      if (!KEY || !STT_KEY) { await speakTo(res, "", { transcript: "" }); console.log("[helmet] no LLM/STT key"); return true; }
      const pcm = await readBody(req, MAX_PCM);
      if (pcm.length < SR * 2 * 0.4) {                                   // < 0.4 s → nothing said
        await speakTo(res, "Sorry, I didn't catch that.", { transcript: "" }); return true;
      }
      const transcript = await transcribe({ data: pcmToWav(pcm.subarray(0, pcm.length & ~1)), type: "audio/wav", filename: "helmet.wav" }, "");
      if (!transcript || GHOSTS.test(transcript)) {
        console.log(`[helmet] nothing heard (${Date.now() - t0} ms)`);
        await speakTo(res, "Sorry, I didn't catch that.", { transcript: "" }); return true;
      }
      await handleQuestion(res, d, transcript, helmetBattery, false);
      console.log(`[helmet] ${d.id} ${Date.now() - t0} ms  "${transcript}"`);
      return true;
    }
    return false;
  };
};
module.exports.rememberContext = rememberContext;
module.exports.wavTo16k = wavTo16k;
module.exports.splitText = splitText;
module.exports.appIntent = appIntent;
module.exports.pcmToWav = pcmToWav;
