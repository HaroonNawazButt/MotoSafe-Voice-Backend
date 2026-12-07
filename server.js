// MotoSafe Voice Lab — server for the helmet-simulator assistant (v2).
// Zero npm dependencies. Needs Node 18+ (built-in fetch / FormData).
//
//   node server.js
//
//   GET  /                 browser helmet simulator (index.html)
//   POST /api/chat         { message, history, tz }           → { reply }
//   POST /api/voice        multipart: audio (+tz, history, lang) → { transcript, reply }
//   GET  /api/health       what is configured
//   GET  /api/models       model names your LLM key can use
//
// Keys stay here in .env — never in the app or the browser.
// Any OpenAI-compatible provider works for the LLM (Gemini, Groq, OpenRouter).
// Speech-to-text uses an OpenAI-compatible Whisper endpoint (Groq has a free one).

const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

// ── tiny .env loader ────────────────────────────────────────────────
try {
  const txt = fs.readFileSync(path.join(__dirname, ".env"), "utf8");
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch (_) { /* no .env yet — /api/health will say so */ }

const firebase = require("./firebase");     // helmet live data straight from Firebase
const { knowledgeFor } = require("./knowledge");   // facts about the MotoSafe project (project-knowledge.md)

const PORT = Number(process.env.PORT) || 3000;

// LLM (answers)
const BASE = (process.env.LLM_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, "");
const KEY = process.env.LLM_API_KEY || "";
const MODEL = process.env.LLM_MODEL || "llama-3.3-70b-versatile";
const REASONING = process.env.LLM_REASONING_EFFORT || "";   // Gemini 2.5 only: "none" = faster

// STT (speech → text). Defaults to Groq Whisper; reuses the LLM key if it is also Groq.
const STT_BASE = (process.env.STT_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, "");
const STT_KEY = process.env.STT_API_KEY || (BASE === STT_BASE ? KEY : "");
const STT_MODEL = process.env.STT_MODEL || "whisper-large-v3-turbo";

// Internet look-ups ("who won the match", "dollar rate"): the main model hands these to a
// model that can search the web. Groq's "groq/compound-mini" does that. Set SEARCH_MODEL=off to disable.
const SEARCH_MODEL = process.env.SEARCH_MODEL || "groq/compound-mini";
const SEARCH_ON = SEARCH_MODEL.toLowerCase() !== "off";

// Weather: Open-Meteo is free and needs no key.
const WEATHER_BASE = (process.env.WEATHER_BASE_URL || "https://api.open-meteo.com").replace(/\/+$/, "");
const GEO_BASE = (process.env.GEOCODE_BASE_URL || "https://geocoding-api.open-meteo.com").replace(/\/+$/, "");
const DEFAULT_CITY = process.env.DEFAULT_CITY || "Lahore";   // used when the phone sends no location

const ACCESS_CODE = process.env.ACCESS_CODE || "";           // protects a public tunnel
const MAX_JSON = 20 * 1024;
const MAX_AUDIO = 5 * 1024 * 1024;
const TIMEOUT_MS = 25000;

// ── languages: English, Urdu (Urdu script), Urdu in Hindi script, Roman Urdu ──
// Urdu answers are written in Urdu script when Google speech (GOOGLE_TTS_KEY) can say them,
// otherwise in Roman Urdu. Override with URDU_REPLY=script | roman.
function urduReplyStyle() {
  const v = (process.env.URDU_REPLY || "auto").toLowerCase();
  if (v === "script" || v === "roman") return v;
  const tts = (process.env.TTS_PROVIDER || "auto").toLowerCase();
  return process.env.GOOGLE_TTS_KEY && tts !== "groq" && tts !== "off" ? "script" : "roman";
}
function languageRules() {
  const urdu = urduReplyStyle() === "script"
    ? "reply in Urdu written in Urdu script (اردو). Never use Hindi/Devanagari script."
    : "reply in Roman Urdu (Urdu written in English letters, e.g. \"Aap ke phone ki battery 78 percent hai\"). Never use Urdu or Hindi script.";
  return [
    "- The rider may speak English, Urdu in Urdu script, Urdu written in Hindi (Devanagari) script, or Roman Urdu (Urdu in English letters, e.g. \"meri battery kitni hai\").",
    "- If the rider spoke English, reply in English. If the rider spoke Urdu in any of these forms, " + urdu,
    "- Keep place names, brand names and units easy to say out loud.",
  ];
}

// ── the assistant's personality ─────────────────────────────────────
function systemPrompt(tz, liveLines = [], projectInfo = []) {
  let now;
  try {
    now = new Intl.DateTimeFormat("en-US", { timeZone: tz, dateStyle: "full", timeStyle: "short" }).format(new Date());
  } catch (_) {
    tz = "UTC";
    now = new Date().toUTCString();
  }
  const lines = [
    "You are MotoSafe, the voice assistant built into a motorcycle rider's helmet.",
    "Your answers are spoken aloud through the helmet speaker while the rider is riding, so:",
    "- Answer in one or two short sentences (under 40 words) unless the rider explicitly asks for more.",
    "- Plain spoken text only: no markdown, bullet points, emojis, links or special symbols.",
    "- Say numbers and units the way a person would say them out loud.",
    ...languageRules(),
    "- Never encourage speeding or any unsafe riding.",
    "- Navigation, calls and SOS are started by the app when the rider says e.g. \"navigate to LUMS\", \"LUMS le chalo\", \"call my emergency contact\". If the rider asks how to do that, tell them those phrases. Never claim you started navigation yourself.",
    "- LIVE DATA below is measured right now. Use it for battery, weather, location and helmet safety questions and never contradict it. If something is not listed there, say you don't have it.",
    "- You are part of the MotoSafe final year project. When PROJECT INFO is given below, use it to answer questions about the project, its parts, technology and how its features work; for such explanations you may use up to four sentences (about 70 words). Never invent project details that are not in PROJECT INFO.",
  ];
  if (SEARCH_ON) {
    lines.push(
      "- If the question needs fresh facts from the internet that LIVE DATA does not contain (news, sports scores, prices, exchange rates, who currently holds a position, recent events), reply with exactly: [[SEARCH]] followed by a short English search query, and nothing else. Never use [[SEARCH]] for anything you can answer without the internet, and never for questions about MotoSafe itself."
    );
  } else {
    lines.push("- You cannot look things up on the internet. For fresh facts you don't know, say so briefly.");
  }
  lines.push(`The current local date and time is ${now} (timezone ${tz}).`);
  if (liveLines.length) lines.push("LIVE DATA:", ...liveLines.map((l) => "- " + l));
  if (projectInfo.length) lines.push("PROJECT INFO (about MotoSafe itself):", ...projectInfo.map((l) => "- " + l));
  return lines.join("\n");
}

function cleanForSpeech(s) {
  return String(s || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_`#>~|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// ── live data: what the phone knows + weather ───────────────────────
const num = (v, lo, hi) => (typeof v === "number" && isFinite(v) && v >= lo && v <= hi ? v : null);

// The app sends { phone:{battery,pluggedIn}, helmet:{battery,connected,fw}, loc:{lat,lon} }.
// Only numbers/booleans/short strings are accepted, so nothing from the app can inject text into the prompt.
function cleanContext(c) {
  const out = {};
  if (!c || typeof c !== "object") return out;
  if (c.phone && typeof c.phone === "object") {
    const b = num(c.phone.battery, 0, 100);
    if (b !== null) out.phone = { battery: Math.round(b), pluggedIn: c.phone.pluggedIn === true };
  }
  if (c.helmet && typeof c.helmet === "object") {
    out.helmet = {
      battery: num(c.helmet.battery, 0, 100) === null ? null : Math.round(c.helmet.battery),
      connected: c.helmet.connected === true,
      live: c.helmet.live === true,            // set by the server when the question came from the helmet itself
    };
  }
  if (c.nav && typeof c.nav === "object" && typeof c.nav.destination === "string") {
    const str = (v, n) => (typeof v === "string" ? v.replace(/[\r\n]+/g, " ").slice(0, n) : "");
    out.nav = { destination: str(c.nav.destination, 80), next: str(c.nav.next, 160),
      remainingKm: num(c.nav.remainingKm, 0, 5000), etaMin: num(c.nav.etaMin, 0, 10000), arrival: str(c.nav.arrival, 20) };
  }
  // the ride being recorded right now (the app's ride recorder: rides/rideTracker.js)
  if (c.ride && typeof c.ride === "object") {
    const str = (v, n) => (typeof v === "string" ? v.replace(/[\r\n]+/g, " ").slice(0, n) : "");
    const started = num(c.ride.startedAt, Date.now() - 24 * 3600 * 1000, Date.now() + 60000);
    out.ride = c.ride.active === true && started !== null ? {
      active: true, startedAt: started,
      distanceM: num(c.ride.distanceM, 0, 2000000) ?? 0,
      speedKmh: num(c.ride.speedKmh, 0, 400),
      nods: num(c.ride.nods, 0, 10000) ?? 0,
      drowsyAlerts: num(c.ride.drowsyAlerts, 0, 10000) ?? 0,
      harshTurns: num(c.ride.harshTurns, 0, 10000) ?? 0,
      accident: c.ride.accident === true,
      destination: str(c.ride.destination, 80),
      source: ["button", "nav", "voice"].includes(c.ride.source) ? c.ride.source : "",
    } : { active: false };
  }
  if (c.loc && typeof c.loc === "object") {
    const lat = num(c.loc.lat, -90, 90), lon = num(c.loc.lon, -180, 180);
    if (lat !== null && lon !== null) out.loc = { lat: Math.round(lat * 1000) / 1000, lon: Math.round(lon * 1000) / 1000 };
  }
  return out;
}

const WEATHER_WORDS = /\b(weather|temperature|forecast|raining|rain|humidity|humid|windy|wind speed|sunny|cloudy|storm|mausam|barish|how (hot|cold|warm)|will it rain|is it (hot|cold|raining))\b|موسم|بارش|گرمی|سردی/i;
const CODE_TEXT = {
  0: "clear sky", 1: "mostly clear", 2: "partly cloudy", 3: "overcast", 45: "foggy", 48: "foggy",
  51: "light drizzle", 53: "drizzle", 55: "heavy drizzle", 61: "light rain", 63: "rain", 65: "heavy rain",
  71: "light snow", 73: "snow", 75: "heavy snow", 80: "light showers", 81: "showers", 82: "heavy showers",
  95: "thunderstorm", 96: "thunderstorm with hail", 99: "thunderstorm with hail",
};

async function getJson(url) {
  return withTimeout(async (signal) => {
    const r = await fetch(url, { signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  });
}

// "weather in Karachi" → "Karachi"
function cityFromMessage(m) {
  const x = /\b(?:in|at|for|of)\s+([A-Za-z][A-Za-z .'-]{1,30}?)(?:\s+(?:today|tomorrow|now|right now|tonight|please)\b|[?.!,]|$)/i.exec(m);
  const city = x?.[1]?.trim();
  return city && !/^(the|my|this|that|here|it)$/i.test(city) ? city : null;
}

async function weatherLines(message, loc) {
  let lat, lon, place = "";
  const named = cityFromMessage(message);
  try {
    if (named) {
      const g = await getJson(`${GEO_BASE}/v1/search?name=${encodeURIComponent(named)}&count=1&language=en&format=json`);
      const hit = g?.results?.[0];
      if (hit) { lat = hit.latitude; lon = hit.longitude; place = hit.name; }
    }
    if (lat === undefined && loc) { lat = loc.lat; lon = loc.lon; place = "your location"; }
    if (lat === undefined) {
      const g = await getJson(`${GEO_BASE}/v1/search?name=${encodeURIComponent(DEFAULT_CITY)}&count=1&language=en&format=json`);
      const hit = g?.results?.[0];
      if (hit) { lat = hit.latitude; lon = hit.longitude; place = hit.name + " (default city, phone location unavailable)"; }
    }
    if (lat === undefined) return ["Weather: could not find that place."];
    const w = await getJson(
      `${WEATHER_BASE}/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m` +
      `&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code` +
      `&timezone=auto&forecast_days=2`
    );
    const c = w.current || {}, d = w.daily || {};
    const out = [
      `Weather for ${place}: now ${Math.round(c.temperature_2m)} degrees Celsius (feels like ${Math.round(c.apparent_temperature)}), ` +
      `${CODE_TEXT[c.weather_code] || "unknown conditions"}, humidity ${Math.round(c.relative_humidity_2m)} percent, wind ${Math.round(c.wind_speed_10m)} kilometres per hour.`,
      `Today: high ${Math.round(d.temperature_2m_max?.[0])}, low ${Math.round(d.temperature_2m_min?.[0])}, ` +
      `chance of rain ${Math.round(d.precipitation_probability_max?.[0] ?? 0)} percent, ${CODE_TEXT[d.weather_code?.[0]] || "mixed"}.`,
      `Tomorrow: high ${Math.round(d.temperature_2m_max?.[1])}, low ${Math.round(d.temperature_2m_min?.[1])}, ` +
      `chance of rain ${Math.round(d.precipitation_probability_max?.[1] ?? 0)} percent, ${CODE_TEXT[d.weather_code?.[1]] || "mixed"}.`,
    ];
    return out;
  } catch (e) {
    console.log("[weather] failed:", e.message);
    return ["Weather: the weather service could not be reached right now."];
  }
}

async function liveLines(ctx, message, fb = null) {
  const lines = [];
  if (ctx.phone) lines.push(`Phone battery: ${ctx.phone.battery} percent${ctx.phone.pluggedIn ? ", charging / plugged in" : ", not charging"}.`);
  else lines.push("Phone battery: unknown.");
  if (ctx.helmet) {
    if (!ctx.helmet.connected) lines.push("Helmet: not connected right now" + (ctx.helmet.battery !== null ? `, last known battery ${ctx.helmet.battery} percent.` : "; battery unknown."));
    else lines.push(ctx.helmet.battery !== null ? `Helmet battery: ${ctx.helmet.battery} percent (connected).` : "Helmet is connected but its battery level is unknown.");
  } else lines.push("Helmet: no data available.");
  if (fb) {
    lines.push(...firebase.safetyLines(fb));
    if (fb.fw) lines.push(`Helmet firmware version: ${fb.fw}.`);
  }
  if (ctx.nav) {
    const n = ctx.nav;
    lines.push(`Navigation: the rider is navigating to ${n.destination}` +
      (n.remainingKm !== null ? `, ${n.remainingKm} km left` : "") + (n.etaMin !== null ? `, about ${Math.round(n.etaMin)} minutes left` : "") +
      (n.arrival ? `, arriving around ${n.arrival}` : "") + "." + (n.next ? ` Next direction: ${n.next}` : ""));
  } else lines.push("Navigation: not navigating right now. The rider can say 'navigate to' and a place, or 'X le chalo'.");
  const rl = rideLine(ctx.ride);
  if (rl) lines.push(rl);
  if (WEATHER_WORDS.test(message)) lines.push(...(await weatherLines(message, ctx.loc)));
  if (WHERE_WORDS.test(message)) lines.push(await locationLine(ctx.loc));
  return lines;
}

// "how far have I ridden?" / "how long have I been riding?" → the ride the app is recording now
function rideLine(r) {
  if (!r) return "";
  if (!r.active) return "Current ride: no ride is being recorded right now. The rider can say 'start ride' (or press Start on the dashboard).";
  const mins = Math.max(0, Math.round((Date.now() - r.startedAt) / 60000));
  const dur = mins < 60 ? `${mins} minute${mins === 1 ? "" : "s"}` : `${Math.floor(mins / 60)} hour${mins >= 120 ? "s" : ""} ${mins % 60} minutes`;
  let at = "";
  try { at = new Intl.DateTimeFormat("en-US", { timeZone: process.env.TZ_DEFAULT || "Asia/Karachi", hour: "numeric", minute: "2-digit" }).format(new Date(r.startedAt)); } catch (_) {}
  const km = r.distanceM >= 1000 ? `${(r.distanceM / 1000).toFixed(1)} kilometres` : `${Math.round(r.distanceM)} metres`;
  const hours = (Date.now() - r.startedAt) / 3600000;
  const avg = hours > 0.01 ? Math.round(r.distanceM / 1000 / hours) : null;
  return `Current ride (recorded by the app right now): riding for ${dur}${at ? ` (started at ${at})` : ""}, ${km} covered` +
    (avg !== null ? `, average speed ${avg} km/h` : "") + (r.speedKmh !== null ? `, current speed ${Math.round(r.speedKmh)} km/h` : "") +
    `, ${r.nods} head nods, ${r.drowsyAlerts} drowsiness alerts, ${r.harshTurns} harsh turns, ${r.accident ? "an ACCIDENT was detected on this ride" : "no accident"}` +
    (r.destination ? `, navigating to ${r.destination}` : ", no navigation") + ". It is saved to the ride history when the ride stops.";
}

// "where am I" → place name from the phone's GPS (OpenStreetMap Nominatim, free, no key)
const WHERE_WORDS = /\b(where am i|where are we|my location|current location|which (area|road|street|city)|kahan (hoon|hun|hain)|kidhar)\b|میں کہاں/i;
async function locationLine(loc) {
  if (!loc) return "Location: the phone has not shared its location.";
  try {
    const j = await withTimeout(async (signal) => {
      const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=17&lat=${loc.lat}&lon=${loc.lon}`,
        { signal, headers: { "user-agent": "MotoSafe-Voice/1.0 (student project)", "accept-language": "en" } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    });
    const a = j.address || {};
    const parts = [a.road, a.neighbourhood || a.suburb || a.quarter, a.city || a.town || a.village, a.state].filter(Boolean);
    return `Location: near ${parts.slice(0, 3).join(", ") || j.display_name || "unknown place"} (from the phone's GPS).`;
  } catch (e) {
    console.log("[location] failed:", e.message);
    return `Location: latitude ${loc.lat}, longitude ${loc.lon} (place name lookup failed).`;
  }
}

// Whisper sometimes "hears" these on silence/noise. Treat them as nothing said.
const WHISPER_GHOSTS = /^(thank you\.?|thanks\.?|thanks for watching\.?|you\.?|bye\.?|\.+|shukriya\.?|شکریہ[۔.]?|بہت شکریہ[۔.]?|धन्यवाद[।.]?|)$/iu;

// ── helpers ─────────────────────────────────────────────────────────
function send(res, code, obj) {
  const isHtml = typeof obj === "string";
  res.writeHead(code, {
    "content-type": isHtml ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type, x-access-code, x-device-id, x-helmet-battery",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "cache-control": "no-store",
  });
  res.end(isHtml ? obj : JSON.stringify(obj));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { const e = new Error("Request too large."); e.status = 413; reject(e); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// Minimal multipart/form-data parser (what React Native FormData sends).
function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  if (!m) { const e = new Error("Expected multipart/form-data."); e.status = 400; throw e; }
  const boundary = Buffer.from("--" + (m[1] || m[2]).trim());
  const fields = {}, files = {};
  let pos = buf.indexOf(boundary);
  while (pos !== -1) {
    let start = pos + boundary.length;
    if (buf.subarray(start, start + 2).toString() === "--") break;      // closing boundary
    start += 2;                                                          // skip CRLF after boundary
    const next = buf.indexOf(boundary, start);
    if (next === -1) break;
    const part = buf.subarray(start, next - 2);                          // drop CRLF before next boundary
    const hdrEnd = part.indexOf("\r\n\r\n");
    if (hdrEnd !== -1) {
      const head = part.subarray(0, hdrEnd).toString("utf8");
      const body = part.subarray(hdrEnd + 4);
      const name = /name="([^"]*)"/i.exec(head)?.[1];
      const filename = /filename="([^"]*)"/i.exec(head)?.[1];
      const type = /content-type:\s*([^\r\n]+)/i.exec(head)?.[1];
      if (name) {
        if (filename !== undefined) files[name] = { filename, type, data: Buffer.from(body) };
        else fields[name] = body.toString("utf8");
      }
    }
    pos = next;
  }
  return { fields, files };
}

function authorized(req) {
  return !ACCESS_CODE || req.headers["x-access-code"] === ACCESS_CODE;
}

function upstreamError(status, detail, what) {
  const msg =
    status === 429 ? `The free ${what} quota is used up for now (rate limited). Wait a minute or switch provider in .env.`
    : status === 401 || status === 403 ? `The ${what} service rejected the API key. Check your key in .env.`
    : status === 404 ? `${what} model or URL not found — check the model/base URL in .env. (${detail})`
    : `${what} error ${status}: ${detail}`;
  const e = new Error(msg);
  e.status = 502;
  return e;
}

async function withTimeout(fn) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try { return await fn(ctl.signal); }
  catch (e) {
    if (e.name === "AbortError") { const t = new Error("The AI service took too long to answer."); t.status = 504; throw t; }
    throw e;
  } finally { clearTimeout(timer); }
}

async function callLLM(messages, model = MODEL) {
  const payload = { model, messages, temperature: 0.5, max_tokens: 1000 };
  if (REASONING && model === MODEL) payload.reasoning_effort = REASONING;
  return withTimeout(async (signal) => {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
      body: JSON.stringify(payload), signal,
    });
    const text = await r.text();
    let j; try { j = JSON.parse(text); } catch (_) { j = null; }
    if (!r.ok) throw upstreamError(r.status, (j && (j.error?.message || j[0]?.error?.message)) || text.slice(0, 200), "LLM");
    const out = j?.choices?.[0]?.message?.content;
    if (!out) { const e = new Error("The LLM returned an empty reply."); e.status = 502; throw e; }
    return out;
  });
}

async function transcribe(file, lang, prompt) {
  const fd = new FormData();
  fd.append("file", new Blob([file.data], { type: file.type || "audio/m4a" }), file.filename || "speech.m4a");
  fd.append("model", STT_MODEL);
  fd.append("response_format", "json");
  fd.append("temperature", "0");
  if (/^[a-z]{2}$/.test(lang || "")) fd.append("language", lang);
  if (prompt) fd.append("prompt", String(prompt).slice(0, 400));
  return withTimeout(async (signal) => {
    const r = await fetch(`${STT_BASE}/audio/transcriptions`, {
      method: "POST", headers: { authorization: `Bearer ${STT_KEY}` }, body: fd, signal,
    });
    const text = await r.text();
    let j; try { j = JSON.parse(text); } catch (_) { j = null; }
    if (!r.ok) throw upstreamError(r.status, (j && (j.error?.message || j.message)) || text.slice(0, 200), "speech-to-text");
    return String(j?.text || "").trim();
  });
}

async function answer(message, historyIn, tz, ctxIn) {
  const history = (Array.isArray(historyIn) ? historyIn : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-10)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 600) }));
  const ctx = cleanContext(ctxIn);
  // helmet battery + safety status straight from Firebase (the helmet writes them there)
  const fb = await firebase.helmetSnapshot().catch(() => null);
  if (fb) {
    const h = ctx.helmet || { battery: null, connected: false, live: false };
    ctx.helmet = { battery: h.battery ?? fb.battery, connected: h.live || fb.online, live: h.live };
  }
  const lines = await liveLines(ctx, message, fb);
  const project = knowledgeFor(message);
  const raw = await callLLM([
    { role: "system", content: systemPrompt(String(tz || "UTC"), lines, project) },
    ...history,
    { role: "user", content: message },
  ]);

  // The model asked for an internet look-up → hand it to the search-capable model.
  const stripped = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const ask = SEARCH_ON && /^\[\[SEARCH\]\]\s*([\s\S]+)/i.exec(stripped);
  if (ask) {
    const query = ask[1].trim().slice(0, 200);
    console.log(`[search] "${query}" via ${SEARCH_MODEL}`);
    try {
      const found = await callLLM(
        [
          { role: "system", content: "Answer the question using current information from the web. Reply in one or two short plain sentences (under 40 words), no markdown, no links. If you are not sure, say so briefly. " +
            (/[\u0600-\u06FF\u0900-\u097F]/.test(message) || /\b(hai|kya|kitna|kitni|kaun|mera|meri|batao)\b/i.test(message)
              ? (urduReplyStyle() === "script" ? "The rider speaks Urdu: reply in Urdu script." : "The rider speaks Urdu: reply in Roman Urdu (English letters).")
              : "Reply in English.") },
          { role: "user", content: `${query}\n(Rider's original words: ${message})` },
        ],
        SEARCH_MODEL
      );
      return cleanForSpeech(found) || "I couldn't find that right now.";
    } catch (e) {
      console.log("[search] failed:", e.message);
      return "Sorry, I couldn't look that up right now.";
    }
  }
  return cleanForSpeech(raw) || "Sorry, I don't have an answer for that.";
}

// context arrives as an object (typed chat) or as a JSON string (voice upload)
function parseCtx(v) {
  if (typeof v === "string") { try { return JSON.parse(v); } catch (_) { return null; } }
  return v;
}

// ── routes ──────────────────────────────────────────────────────────
// add the navigation running on this server to the app's own questions ("how far is it?")
function withNav(deviceId, ctx) {
  const nv = deviceId ? helmetMod.navInfoFor(String(deviceId)) : null;
  let out = nv ? { ...(ctx && typeof ctx === "object" ? ctx : {}), nav: nv } : ctx;
  // the current ride comes from the context the app's helmet link posts every 10-30 s
  const saved = deviceId ? helmetMod.deviceContext(String(deviceId)) : null;
  if (saved && saved.ride && !(out && out.ride)) out = { ...(out && typeof out === "object" ? out : {}), ride: saved.ride };
  return out;
}

// ── helmet + app bridge (helmet.js) ─────────────────────────────────
const helmetMod = require("./helmet");
const helmetRoutes = helmetMod({ answer, transcribe, send, readBody, authorized, KEY, STT_KEY, GHOSTS: WHISPER_GHOSTS, callLLM });
const navRoutes = require("./nav")({ send, readBody, authorized, callLLM, helmet: helmetMod });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname !== "/api/helmet/events") console.log(new Date().toLocaleTimeString(), req.method, url.pathname);
  try {
    if (req.method === "OPTIONS") return send(res, 204, "");

    if (req.method === "GET" && url.pathname === "/") {
      return send(res, 200, fs.readFileSync(path.join(__dirname, "index.html"), "utf8"));
    }
    if (url.pathname === "/favicon.ico") return send(res, 204, "");
    // web helmet simulator (testing without the real helmet)
    if (req.method === "GET" && (url.pathname === "/helmet-sim" || url.pathname === "/helmet-sim.html")) {
      return send(res, 200, fs.readFileSync(path.join(__dirname, "helmet-sim.html"), "utf8"));
    }

    if (req.method === "GET" && url.pathname === "/api/health") {
      return send(res, 200, {
        ok: true, model: MODEL, base: BASE, hasKey: !!KEY,
        stt: { model: STT_MODEL, hasKey: !!STT_KEY }, needsCode: !!ACCESS_CODE,
        helmet: { voice: "/api/helmet/voice", tts: process.env.TTS_PROVIDER || "groq", ttsModel: process.env.TTS_MODEL || "canopylabs/orpheus-v1-english" },
        firebase: firebase.enabled(), knowledgeSections: knowledgeFor("motosafe project overview").length > 0,
      });
    }

    // what the assistant knows about the helmet right now (Firebase), for checking the setup
    if (req.method === "GET" && url.pathname === "/api/helmet/firebase") {
      if (!authorized(req) && !(ACCESS_CODE && url.searchParams.get("code") === ACCESS_CODE)) return send(res, 401, { error: "Wrong or missing access code. Add ?code=YOUR_CODE" });
      if (!firebase.enabled()) return send(res, 200, { enabled: false, hint: "Set FIREBASE_DB_URL on the server." });
      const h = await firebase.helmetSnapshot();
      return send(res, 200, { enabled: true, helmet: h, lines: h ? firebase.safetyLines(h) : [] });
    }

    if (!authorized(req)) return send(res, 401, { error: "Wrong or missing access code." });
    if (await helmetRoutes(req, res, url)) return;
    if (await navRoutes(req, res, url)) return;

    if (req.method === "GET" && url.pathname === "/api/models") {
      const r = await fetch(`${BASE}/models`, { headers: { authorization: `Bearer ${KEY}` } });
      const j = await r.json().catch(() => ({}));
      return send(res, r.status, { models: (j.data || j.models || []).map((m) => m.id || m.name) });
    }

    if (req.method === "POST" && url.pathname === "/api/chat") {
      if (!KEY) return send(res, 500, { error: "No LLM_API_KEY yet. Copy .env.example to .env and paste your key." });
      let body;
      try { body = JSON.parse((await readBody(req, MAX_JSON)).toString("utf8")); } catch (e) { return send(res, e.status || 400, { error: e.message || "Bad request." }); }
      const message = String(body.message || "").trim().slice(0, 800);
      if (!message) return send(res, 400, { error: "Empty message." });
      const t0 = Date.now();
      if (body.deviceId) helmetMod.rememberContext(body.deviceId, parseCtx(body.context));
      const cmd = body.deviceId ? await helmetMod.appCommand(String(body.deviceId), message) : null;
      if (cmd) return send(res, 200, { reply: cmd.reply, action: cmd.action, ms: 0, model: MODEL });
      const reply = await answer(message, body.history, body.tz, withNav(body.deviceId, parseCtx(body.context)));
      console.log(`[chat ] ${Date.now() - t0} ms  "${message}" -> "${reply}"`);
      return send(res, 200, { reply, ms: Date.now() - t0, model: MODEL });
    }

    if (req.method === "POST" && url.pathname === "/api/voice") {
      if (!KEY) return send(res, 500, { error: "No LLM_API_KEY yet. Copy .env.example to .env and paste your key." });
      if (!STT_KEY) return send(res, 500, { error: "No speech-to-text key. Set STT_API_KEY (a free Groq key works) in .env." });
      const raw = await readBody(req, MAX_AUDIO);
      const { fields, files } = parseMultipart(raw, req.headers["content-type"]);
      const audio = files.audio;
      if (!audio || audio.data.length < 800) return send(res, 200, { transcript: "", reply: "", ms: 0 });

      if (fields.deviceId) helmetMod.rememberContext(fields.deviceId, parseCtx(fields.context));
      const t0 = Date.now();
      const transcript = await transcribe(audio, fields.lang);
      const sttMs = Date.now() - t0;
      if (WHISPER_GHOSTS.test(transcript)) {
        console.log(`[voice] ${sttMs} ms  (nothing heard: "${transcript}")`);
        return send(res, 200, { transcript: "", reply: "", ms: sttMs });
      }
      let history = [];
      try { history = JSON.parse(fields.history || "[]"); } catch (_) {}
      const cmd = fields.deviceId ? await helmetMod.appCommand(String(fields.deviceId), transcript.slice(0, 800)) : null;
      if (cmd) return send(res, 200, { transcript, reply: cmd.reply, action: cmd.action, ms: Date.now() - t0, stt_ms: sttMs, model: MODEL });
      const reply = await answer(transcript.slice(0, 800), history, fields.tz, withNav(fields.deviceId, parseCtx(fields.context)));
      const total = Date.now() - t0;
      console.log(`[voice] stt ${sttMs} ms + llm ${total - sttMs} ms  "${transcript}" -> "${reply}"`);
      return send(res, 200, { transcript, reply, ms: total, stt_ms: sttMs, model: MODEL });
    }

    send(res, 404, { error: "Not found." });
  } catch (e) {
    console.error("[error]", e.message);
    if (res.headersSent) { try { res.end(); } catch (_) {} return; }
    send(res, e.status || 500, { error: e.message || "Server error." });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("\nMotoSafe Voice Lab is running.\n");
  console.log(`  This computer :  http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === "IPv4" && !i.internal) console.log(`  For the app   :  http://${i.address}:${PORT}   <- put this in the Voice screen's server box`);
    }
  }
  console.log(`\n  LLM : ${MODEL} @ ${BASE}  ${KEY ? "(key found)" : "(NO KEY — create .env)"}`);
  console.log(`  STT : ${STT_MODEL} @ ${STT_BASE}  ${STT_KEY ? "(key found)" : "(NO KEY)"}`);
  console.log(`  Web : ${SEARCH_ON ? SEARCH_MODEL : "off"}   Weather: Open-Meteo (default city ${DEFAULT_CITY})\n`);
});