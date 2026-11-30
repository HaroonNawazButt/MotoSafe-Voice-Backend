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
// auto   = English → Groq Orpheus, Urdu → Google (ur-IN)   [default]
// groq   = everything through Orpheus (English only — Urdu is then answered in Roman Urdu)
// google = everything through Google (English en-IN + Urdu ur-IN)
// off    = no speech (text only)
const TTS_PROVIDER = (process.env.TTS_PROVIDER || "auto").toLowerCase();
const TTS_BASE = (process.env.TTS_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, "");
const TTS_MODEL = process.env.TTS_MODEL || "canopylabs/orpheus-v1-english";
const TTS_VOICE = process.env.TTS_VOICE || "hannah";
const GOOGLE_TTS_KEY = process.env.GOOGLE_TTS_KEY || "";
const CONTEXT_FRESH_MS = 5 * 60 * 1000;      // older phone data is not presented as current
const APP_ONLINE_MS = 90 * 1000;             // app polled within this time → it can act on commands
const MAX_PCM = 1024 * 1024;                 // ~32 s of audio
// Nudges Whisper to write Urdu in Urdu script (not Hindi) and to know the usual words
const WHISPER_PROMPT = "MotoSafe helmet assistant. English اور اردو۔ Navigate to FAST NUCES. مجھے لبرٹی لے چلو۔ میرے فون کی بیٹری کتنی ہے؟ Meri battery kitni hai? Mall Road ka rasta batao.";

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

// ── languages: English, Urdu script, Hindi (Devanagari) script, Roman Urdu ──
const URDU_SCRIPT = /[\u0600-\u06FF]/;
const DEVANAGARI = /[\u0900-\u097F]/;
const ROMAN_URDU_WORDS = /\b(mera|meri|mere|mujhe|mujhay|hai|hain|hay|kya|kia|kitna|kitni|kitne|kahan|kidhar|karo|kar do|kardo|krdo|batao|bataen|bataiye|chalo|chalein|le chalo|jana|jaana|rasta|raasta|band|abhi|aaj|kal|mausam|barish|madad|bhejo|bhai|ammi|abbu|ghar|kaise|kaisa|kyun|nahi|nahin|haan|theek|wala|wali|ko|se|ka|ki|ke|tak|aur|ya)\b/gi;
const ROMAN_STRONG = /\b(hai|hain|karo|kardo|krdo|kar do|batao|bataen|chalo|chalein|jana|jaana|kitni|kitna|kitne|kahan|kidhar|mujhe|mujhay|meri|mera|mere|bhejo|milao|aap)\b/i;
function langOf(text) {
  const t = String(text || "");
  if (URDU_SCRIPT.test(t)) return "ur";
  if (DEVANAGARI.test(t)) return "hi";
  const hits = (t.match(ROMAN_URDU_WORDS) || []).length, words = t.split(/\s+/).filter(Boolean).length;
  if (ROMAN_STRONG.test(t)) return "roman";               // one clear Urdu verb/pronoun is enough
  return hits >= 2 || (hits >= 1 && words <= 3) ? "roman" : "en";
}
const GOOGLE_ON = () => !!GOOGLE_TTS_KEY && TTS_PROVIDER !== "groq" && TTS_PROVIDER !== "off";
// How Urdu answers are written: Urdu script needs Google speech; without it, Roman Urdu (Orpheus can read it)
const URDU_REPLY = () => {
  const v = (process.env.URDU_REPLY || "auto").toLowerCase();
  return v === "script" || v === "roman" ? v : (GOOGLE_ON() ? "script" : "roman");
};

// ── intents the app performs (before the AI) ──
const STRIP = /^[\s.?!،۔।]+|[\s.?!،۔।]+$/gu;
const NAV_PATTERNS = [
  /^(?:please\s+)?(?:navigate|take me|directions|direction|route|go|drive|ride|guide me|show me the way)\s+(?:me\s+)?(?:to|till|towards)\s+(.+)$/i,
  /^(?:navigate|navigation)\s+(?:to\s+)?(.+)$/i,
  // Roman Urdu: "FAST NUCES le chalo", "mujhe Liberty jana hai", "Mall Road ka rasta batao", "ghar ki taraf chalo"
  /^(?:mujhe|mujhay|hamein|humein)?\s*(.+?)\s+(?:tak\s+)?(?:le\s+chalo|ly\s+chalo|lay\s+chalo|le\s+chalein|chalo|jana\s+hai|jaana\s+hai|jana\s+he|jaana\s+he|ka\s+ra+sta(?:\s+(?:batao|bataen|dikhao|bata\s+do))?|ki\s+taraf\s+(?:chalo|le\s+chalo)|navigate\s+karo|navigation\s+(?:shuru\s+)?karo)$/i,
  // Urdu script: "فاسٹ نیوز لے چلو", "مجھے لبرٹی جانا ہے", "مال روڈ کا راستہ بتاؤ"
  /^(?:مجھے|ہمیں)?\s*(.+?)\s+(?:تک\s+)?(?:لے\s*چلو|لے\s*چلیں|چلو|جانا\s+ہے|کا\s+راستہ(?:\s+(?:بتاؤ|بتائیں|دکھاؤ))?|کی\s+طرف\s+(?:چلو|لے\s*چلو)|نیویگیٹ\s+کرو)$/u,
  /^(?:نیویگیٹ\s+کرو|راستہ\s+دکھاؤ)\s+(.+)$/u,
  // Hindi script (Whisper sometimes writes Urdu this way): "फास्ट न्यूज़ ले चलो", "... जाना है", "... का रास्ता"
  /^(?:मुझे|हमें)?\s*(.+?)\s+(?:तक\s+)?(?:ले\s*चलो|चलो|जाना\s+है|का\s+रास्ता(?:\s+(?:बताओ|दिखाओ))?)$/u,
];
const NEAREST_PATTERNS = [
  /^(?:show me|find|take me to|where is)\s+(?:the\s+)?(?:nearest|closest)\s+(.+?)(?:\s+near me)?$/i,
  /^(?:sab\s+se\s+)?(?:qareeb(?:i|tareen)?|nazdeek(?:i|tareen)?)\s+(.+?)\s+(?:kahan\s+hai|le\s+chalo|batao|dikhao)$/i,
  /^(?:سب\s+سے\s+)?(?:قریبی|قریب\s+ترین|نزدیکی)\s+(.+?)\s+(?:کہاں\s+ہے|لے\s*چلو|بتاؤ|دکھاؤ)$/u,
];
function appIntent(text) {
  const t = String(text || "").replace(STRIP, "").trim();
  let m;
  // stop navigation
  if (/^(stop|end|cancel|close)\s+(the\s+)?(navigation|route|directions)$/i.test(t) ||
      /^(navigation|rasta|raasta|route)\s+(band|khatam|cancel|stop)\s*(karo|kar\s+do|kardo)?$/i.test(t) ||
      /^(نیویگیشن|راستہ)\s+(بند|ختم)\s*(کرو|کر\s+دو)?$/u.test(t) || /^(नेविगेशन|रास्ता)\s+बंद\s*(करो)?$/u.test(t)) return { action: "stop_navigation" };
  // call emergency contact
  if (/^(please\s+)?(call|phone|ring)\s+(my\s+)?(emergency contact|emergency|guardian|parents?|mom|mother|dad|father)\b/i.test(t) ||
      /\b(emergency\s+contact|ammi|ami|abbu|abu|walid|walida|ghar\s+wal[eo]n?)\s+(ko\s+)?(call|phone|fon)\s*(karo|kar\s+do|kardo|krdo|milao|lagao)\b/i.test(t) ||
      /(ایمرجنسی\s+کانٹیکٹ|امی|ابو|والدہ|والد|گھر\s+والوں)\s+(کو\s+)?(کال|فون)\s*(کرو|کر\s+دو|ملاؤ|لگاؤ)/u.test(t) ||
      /(इमरजेंसी\s+कॉन्टैक्ट|अम्मी|अब्बू)\s+(को\s+)?(कॉल|फ़ोन|फोन)\s*(करो|कर\s+दो|मिलाओ)/u.test(t)) return { action: "call_emergency" };
  // SOS / share location
  if (/^(send|share)\s+(my\s+)?(location|sos)\b|^(sos|help me|emergency)$/i.test(t) ||
      /^(madad|bachao)(\s+karo)?$|\b(location|lokeshan)\s+(bhejo|bhej\s+do|share\s+karo)\b/i.test(t) ||
      /^(مدد|بچاؤ)(\s+کرو)?$|(لوکیشن|مقام)\s+(بھیجو|بھیج\s+دو)/u.test(t) || /^(मदद|बचाओ)(\s+करो)?$|लोकेशन\s+भेजो/u.test(t)) return { action: "sos" };
  for (const re of NEAREST_PATTERNS) if ((m = t.match(re))) return { action: "navigate", query: "nearest " + m[1].trim(), place: m[1].trim(), nearest: true };
  for (const re of NAV_PATTERNS) if ((m = t.match(re))) {
    const q = m[1].trim().replace(/^(?:mujhe|mujhay|مجھے|मुझे)\s+/u, "");
    if (q && q.length <= 80) return { action: "navigate", query: q };
  }
  return null;
}

// spoken confirmation in the rider's language
function intentReply(it, appOnline, lang) {
  const ur = lang !== "en", script = ur && URDU_REPLY() === "script";
  const q = it.queryLatin || it.query || "";
  // Urdu-script reply: keep an Urdu-script name as the rider said it, otherwise the English/Latin name
  const pl = it.placeLatin || it.place || "";
  const qUr = it.nearest ? "قریبی " + (URDU_SCRIPT.test(it.place || "") ? it.place : pl)
                         : (URDU_SCRIPT.test(it.query || "") ? it.query : q);
  const qRoman = it.nearest ? "qareebi " + pl : q;
  const qEn = it.nearest ? "the nearest " + pl : q;
  const T = {
    offline:  ["Your phone app is not connected, so I can't do that right now. Open the MotoSafe app and try again.",
               "Aap ki phone app connect nahi hai, is liye main abhi yeh nahi kar sakti. MotoSafe app kholein aur dobara koshish karein.",
               "آپ کی فون ایپ کنیکٹ نہیں ہے، اس لیے میں ابھی یہ نہیں کر سکتی۔ موٹو سیف ایپ کھولیں اور دوبارہ کوشش کریں۔"],
    navigate: [`Okay, starting directions to ${qEn} on your phone.`, `Theek hai, ${qRoman} ka rasta aap ke phone par shuru kar rahi hoon.`,
               `ٹھیک ہے، ${qUr} کا راستہ آپ کے فون پر شروع کر رہی ہوں۔`],
    stop:     ["Okay, stopping navigation.", "Theek hai, navigation band kar rahi hoon.", "ٹھیک ہے، نیویگیشن بند کر رہی ہوں۔"],
    call:     ["Okay, calling your emergency contact from your phone.", "Theek hai, aap ke emergency contact ko phone se call kar rahi hoon.",
               "ٹھیک ہے، آپ کے ایمرجنسی کانٹیکٹ کو فون سے کال کر رہی ہوں۔"],
    sos:      ["Okay, sending your location to your emergency contacts.", "Theek hai, aap ki location emergency contacts ko bhej rahi hoon.",
               "ٹھیک ہے، آپ کی لوکیشن ایمرجنسی کانٹیکٹس کو بھیج رہی ہوں۔"],
  };
  const pick = (k) => T[k][script ? 2 : ur ? 1 : 0];
  if (!appOnline) return pick("offline");
  return pick({ navigate: "navigate", stop_navigation: "stop", call_emergency: "call", sos: "sos" }[it.action] || "stop");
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

// text → 16 kHz PCM (one piece). Urdu / Hindi script → Google; English & Roman Urdu → Orpheus (auto mode).
async function googleTts(text, lang) {
  const voice = lang === "ur" ? (process.env.GOOGLE_TTS_VOICE_UR ? { languageCode: "ur-IN", name: process.env.GOOGLE_TTS_VOICE_UR } : { languageCode: "ur-IN" })
              : lang === "hi" ? { languageCode: "hi-IN" }
              : (process.env.GOOGLE_TTS_VOICE_EN ? { languageCode: process.env.GOOGLE_TTS_LANG || "en-IN", name: process.env.GOOGLE_TTS_VOICE_EN } : { languageCode: process.env.GOOGLE_TTS_LANG || "en-IN" });
  const r = await fetch(`${process.env.GOOGLE_TTS_BASE || "https://texttospeech.googleapis.com"}/v1/text:synthesize?key=${encodeURIComponent(GOOGLE_TTS_KEY)}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: { text }, voice, audioConfig: { audioEncoding: "LINEAR16", sampleRateHertz: SR, speakingRate: 1.05 } }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || `Google TTS ${r.status}`);
  return wavTo16k(Buffer.from(j.audioContent || "", "base64"));
}
async function groqTts(text, key) {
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
function ttsRoute(text) {          // which engine speaks this piece
  const lang = URDU_SCRIPT.test(text) ? "ur" : DEVANAGARI.test(text) ? "hi" : "en";
  if (TTS_PROVIDER === "google") return { engine: "google", lang };
  if (lang !== "en") return GOOGLE_ON() ? { engine: "google", lang } : { engine: "none", lang };
  return { engine: "groq", lang };
}
async function ttsPiece(text, key) {
  const r = ttsRoute(text);
  if (r.engine === "google") return googleTts(text, r.lang);
  if (r.engine === "none") throw new Error("Urdu script needs Google speech: set GOOGLE_TTS_KEY (or URDU_REPLY=roman)");
  return groqTts(text, key);
}

// ── install into server.js ──
module.exports = function install({ answer, transcribe, send, readBody, authorized, KEY, STT_KEY, GHOSTS, callLLM }) {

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

  // "فاسٹ نیوز" → "FAST NUCES" so Google Maps on the phone finds it
  async function latinPlace(q) {
    if (!q || /^[\x00-\x7F]*$/.test(q) || !callLLM) return q;
    try {
      const out = await callLLM([
        { role: "system", content: "Convert this place name (Pakistan) to how it is written in English on Google Maps. Reply with the name only, nothing else." },
        { role: "user", content: q },
      ]);
      const name = String(out).replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/["'\n]/g, " ").trim().slice(0, 80);
      return name && /^[\x00-\x7F]+$/.test(name) ? name : q;
    } catch (_) { return q; }
  }

  async function handleQuestion(res, d, transcript, helmetBattery, fmtJson) {
    const it = appIntent(transcript);
    const lang = langOf(transcript);
    let reply, action = "";
    if (it) {
      const appOnline = Date.now() - d.appAt < APP_ONLINE_MS;
      if (it.action === "navigate") {
        if (it.nearest) { it.placeLatin = await latinPlace(it.place); it.queryLatin = "nearest " + it.placeLatin; }
        else it.queryLatin = await latinPlace(it.query);
      }
      reply = intentReply(it, appOnline, lang);
      if (appOnline) { action = it.action; pushEvent(d, { kind: "action", ...it, query: it.queryLatin || it.query, queryOriginal: it.query, transcript, lang }); }
    } else {
      reply = await answer(transcript.slice(0, 800), d.history, process.env.TZ_DEFAULT || "Asia/Karachi", contextForAnswer(d, helmetBattery));
      d.history.push({ role: "user", content: transcript }, { role: "assistant", content: reply });
      d.history = d.history.slice(-10);
    }
    pushEvent(d, { kind: "conversation", source: "helmet", transcript, reply, action, lang });
    if (fmtJson) return send(res, 200, { transcript, reply, action, lang });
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
        helmetSeenS: d.helmetAt ? Math.round((now - d.helmetAt) / 1000) : null, helmetBattery: d.helmetBattery,
        tts: { provider: TTS_PROVIDER, english: TTS_PROVIDER === "google" ? "google" : "groq " + TTS_MODEL, urdu: GOOGLE_ON() ? "google ur-IN" : "none (answers in Roman Urdu)", urduReply: URDU_REPLY() } });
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
      const transcript = await transcribe({ data: pcmToWav(pcm.subarray(0, pcm.length & ~1)), type: "audio/wav", filename: "helmet.wav" }, "", WHISPER_PROMPT);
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
module.exports.langOf = langOf;
module.exports.intentReply = intentReply;
module.exports.ttsRoute = ttsRoute;
module.exports.URDU_REPLY = URDU_REPLY;
