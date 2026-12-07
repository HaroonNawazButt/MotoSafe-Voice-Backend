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
  if (!devices.has(id)) devices.set(id, { id, ctx: null, ctxAt: 0, helmetAt: 0, helmetBattery: null, appAt: 0, events: [], nextId: 1, waiters: [], history: [],
    speech: [], speechWaiters: [], speechId: 1, helmetPollAt: 0 });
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
const HELMET_POLL_ONLINE_MS = 12000;          // the helmet asked for speech within this time → it is listening
const SPEECH_MAX_AGE_MS = 20000;              // a prompt older than this is out of date → dropped
function helmetListening(d) { return Date.now() - d.helmetPollAt < HELMET_POLL_ONLINE_MS; }
function navInfo(id) { try { return require("./nav").sessionInfo(id); } catch (_) { return null; } }
function navEnd(id, reason, opts) { try { return require("./nav").endSession(id, reason, opts); } catch (_) { return false; } }

function rememberContext(deviceId, ctx) {
  if (!deviceId || !ctx || typeof ctx !== "object") return;
  const d = dev(deviceId);
  // the Voice screen's context has no ride; keep the one the helmet link sent (it posts every 10-30 s)
  const keepRide = !ctx.ride && d.ctx && d.ctx.ride && Date.now() - d.ctxAt < CONTEXT_FRESH_MS ? { ride: d.ctx.ride } : {};
  d.ctx = { ...keepRide, ...ctx }; d.ctxAt = Date.now(); d.appAt = Date.now();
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
// ── ride commands ("start ride" / "stop ride") ──
const RIDE_START = [
  /^(?:please\s+)?(?:start|begin)\s+(?:the\s+|my\s+|a\s+|new\s+|a\s+new\s+)?(?:ride|trip|riding|journey)(?:\s+now)?$/i,
  /^(?:ride|safar|trip)\s+(?:shuru|start|chalu)\s*(?:karo|kar\s+do|kardo|krdo|karein)?$/i,
  /^(?:رائیڈ|سفر)\s+(?:شروع|سٹارٹ)\s*(?:کرو|کر\s+دو|کریں)?$/u,
  /^(?:राइड|सफ़र|सफर)\s+(?:शुरू|स्टार्ट)\s*(?:करो|कर\s+दो)?$/u,
];
const RIDE_START_TO = /^(?:please\s+)?(?:start|begin)\s+(?:the\s+|my\s+|a\s+)?(?:ride|trip|journey)\s+(?:to|towards)\s+(.+)$/i;
const RIDE_STOP = [
  /^(?:please\s+)?(?:stop|end|finish|close)\s+(?:the\s+|my\s+|this\s+)?(?:ride|trip|riding|journey)(?:\s+now)?$/i,
  /^(?:ride|safar|trip)\s+(?:band|khatam|stop|end|khtm)\s*(?:karo|kar\s+do|kardo|krdo|karein)?$/i,
  /^(?:رائیڈ|سفر)\s+(?:بند|ختم)\s*(?:کرو|کر\s+دو|کریں)?$/u,
  /^(?:राइड|सफ़र|सफर)\s+(?:बंद|ख़त्म|खत्म)\s*(?:करो|कर\s+दो)?$/u,
];
// answers to "Where do you want to go?" that mean: no destination, just record the ride
const JUST_START = [
  /^(?:just|only|simply)?\s*(?:start|start\s+it|start\s+the\s+ride|start\s+ride|go|ride|just\s+ride)(?:\s+(?:it|now|please))?$/i,
  /^(?:no(?:where)?|no\s+where|nowhere|no\s+destination|none|nothing|skip|anywhere|no\s+navigation|without\s+navigation)$/i,
  /^(?:bas|sirf|seedha)\s+(?:start|shuru|ride|chalo)(?:\s+(?:karo|kar\s+do|kardo|krdo))?$|^(?:kahin\s+nahi|koi\s+jagah\s+nahi|nahi|nahin|bas)$/i,
  /^(?:بس|صرف|سیدھا)\s+(?:شروع|سٹارٹ|چلو)(?:\s+(?:کرو|کر\s+دو))?$|^(?:کہیں\s+نہیں|نہیں|بس)$/u,
  /^(?:बस|सिर्फ़|सिर्फ)\s+(?:शुरू|स्टार्ट)(?:\s+(?:करो|कर\s+दो))?$|^(?:कहीं\s+नहीं|नहीं|बस)$/u,
];
const RIDE_ASK_MS = Number(process.env.RIDE_ASK_MS) || 25000;         // how long we wait for the answer to "Where do you want to go?"

function appIntent(text) {
  const t = String(text || "").replace(STRIP, "").trim();
  let m;
  // start / stop ride
  if ((m = t.match(RIDE_START_TO))) return { action: "navigate", query: m[1].trim() };
  if (RIDE_START.some((re) => re.test(t))) return { action: "start_ride" };
  if (RIDE_STOP.some((re) => re.test(t))) return { action: "stop_ride" };
  // stop navigation
  if (/^(stop|end|cancel|close)\s+(the\s+)?(navigation|route|directions)$/i.test(t) ||
      /^(navigation|rasta|raasta|route)\s+(band|khatam|cancel|stop)\s*(karo|kar\s+do|kardo)?$/i.test(t) ||
      /^(نیویگیشن|راستہ)\s+(بند|ختم)\s*(کرو|کر\s+دو)?$/u.test(t) || /^(नेविगेशन|रास्ता)\s+बंद\s*(करो)?$/u.test(t)) return { action: "stop_navigation" };
  // repeat the next direction
  if (/^(repeat|say (that|it) again|what('?s| is) (my )?next (turn|direction)|where do i turn( next)?|next (turn|direction))$/i.test(t) ||
      /^(agla|agli)\s+(mor|turn|direction)(\s+(kya|kahan)\s+hai)?$|^(dobara|phir\s+se)\s+(batao|bolo)$/i.test(t) ||
      /^(اگلا\s+موڑ|دوبارہ\s+بتاؤ|پھر\s+سے\s+بتاؤ)/u.test(t)) return { action: "repeat_direction" };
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

// which language the app should use for turn-by-turn prompts
function voiceLangFor(lang) { return lang === "en" ? "en" : (URDU_REPLY() === "script" ? "ur" : "roman"); }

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
    navigate: [`Okay, finding the route to ${qEn}.`, `Theek hai, ${qRoman} ka rasta dhoond rahi hoon.`,
               `ٹھیک ہے، ${qUr} کا راستہ ڈھونڈ رہی ہوں۔`],
    repeat:   ["Okay.", "Theek hai.", "ٹھیک ہے۔"],
    stop:     ["Okay, stopping navigation.", "Theek hai, navigation band kar rahi hoon.", "ٹھیک ہے، نیویگیشن بند کر رہی ہوں۔"],
    call:     ["Okay, calling your emergency contact from your phone.", "Theek hai, aap ke emergency contact ko phone se call kar rahi hoon.",
               "ٹھیک ہے، آپ کے ایمرجنسی کانٹیکٹ کو فون سے کال کر رہی ہوں۔"],
    sos:      ["Okay, sending your location to your emergency contacts.", "Theek hai, aap ki location emergency contacts ko bhej rahi hoon.",
               "ٹھیک ہے، آپ کی لوکیشن ایمرجنسی کانٹیکٹس کو بھیج رہی ہوں۔"],
    ride_ask: ["Okay. Where do you want to go? Say a place, or say just start.",
               "Theek hai. Aap kahan jana chahte hain? Jagah ka naam batayein, ya kahein bas start karo.",
               "ٹھیک ہے۔ آپ کہاں جانا چاہتے ہیں؟ جگہ کا نام بتائیں، یا کہیں بس شروع کرو۔"],
    ride_go:  ["Okay, ride started. I'm recording your trip.", "Theek hai, ride shuru ho gayi. Main aap ka safar record kar rahi hoon.",
               "ٹھیک ہے، رائیڈ شروع ہو گئی۔ میں آپ کا سفر ریکارڈ کر رہی ہوں۔"],
    ride_stop:["Okay, stopping your ride. It is saved in your history.", "Theek hai, ride band kar rahi hoon. Yeh aap ki history mein save ho gayi hai.",
               "ٹھیک ہے، رائیڈ بند کر رہی ہوں۔ یہ آپ کی ہسٹری میں محفوظ ہو گئی ہے۔"],
    ride_auto:["No destination heard, so I started your ride without navigation.", "Koi jagah nahi suni, is liye maine navigation ke baghair ride shuru kar di.",
               "کوئی جگہ نہیں سنی، اس لیے میں نے نیویگیشن کے بغیر رائیڈ شروع کر دی۔"],
  };
  if (it.action === "ride_running") {
    const dst = it.destination || "";
    return [`Your ride is already running${dst ? `, navigating to ${dst}` : ""}.`,
      `Aap ki ride pehle se chal rahi hai${dst ? `, ${dst} ki taraf navigation ke saath` : ""}.`,
      `آپ کی رائیڈ پہلے سے چل رہی ہے${dst ? `، ${dst} کی طرف نیویگیشن کے ساتھ` : ""}۔`][script ? 2 : ur ? 1 : 0];
  }
  const pick = (k) => T[k][script ? 2 : ur ? 1 : 0];
  if (!appOnline) return pick("offline");
  return pick({ navigate: "navigate", stop_navigation: "stop", call_emergency: "call", sos: "sos", repeat_direction: "repeat",
    ride_ask: "ride_ask", start_ride: "ride_go", stop_ride: "ride_stop", ride_auto: "ride_auto" }[it.action] || "stop");
}

// ── context lines for the AI (what the phone + helmet know right now) ──
function contextForAnswer(d, helmetBattery) {
  const fresh = d.ctx && Date.now() - d.ctxAt < CONTEXT_FRESH_MS;
  const c = fresh ? { ...d.ctx } : {};
  // the question came from the helmet, so it is on; the battery comes from its header, or else Firebase (server.js)
  c.helmet = { connected: true, live: true, battery: helmetBattery !== null && helmetBattery !== undefined ? helmetBattery : d.helmetBattery };
  if (c.helmet.battery === null || c.helmet.battery === undefined) delete c.helmet.battery;
  const nv = navInfo(d.id);
  if (nv) c.nav = nv; else delete c.nav;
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
let groqBlockedUntil = 0;           // Groq's daily voice limit was hit → use Google until then
async function ttsPiece(text, key) {
  const r = ttsRoute(text);
  if (r.engine === "google") return googleTts(text, r.lang);
  if (r.engine === "none") throw new Error("Urdu script needs Google speech: set GOOGLE_TTS_KEY (or URDU_REPLY=roman)");
  if (GOOGLE_TTS_KEY && Date.now() < groqBlockedUntil) return googleTts(text, "en");
  try {
    return await groqTts(text, key);
  } catch (e) {
    // Groq Orpheus free plan: only a few thousand characters a day. Out of quota → speak with Google instead.
    if (GOOGLE_TTS_KEY && /\b429\b|rate limit/i.test(e.message)) {
      const m = /try again in (?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i.exec(e.message);
      const waitMs = m ? ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000 : 10 * 60 * 1000;
      groqBlockedUntil = Date.now() + Math.max(60000, waitMs);
      console.log(`[tts] Groq voice limit reached, using Google for ${Math.round(Math.max(60000, waitMs) / 60000)} min`);
      return googleTts(text, "en");
    }
    throw e;
  }
}

// ── install into server.js ──
const handlerRef = {};
module.exports = function install({ answer, transcribe, send, readBody, authorized, KEY, STT_KEY, GHOSTS, callLLM }) {

  async function speakTo(res, text, meta) {
    res.writeHead(200, {
      "content-type": "application/octet-stream",          // raw PCM s16le 16 kHz mono
      "x-sample-rate": String(SR),
      "x-transcript": encodeURIComponent(meta.transcript || "").slice(0, 1500),
      "x-reply": encodeURIComponent(text || "").slice(0, 1500),
      "x-action": meta.action || "",
      "x-listen": meta.listen ? "1" : "0",                  // 1 = this reply is a question: listen for the answer
      "access-control-allow-origin": "*",
      "access-control-expose-headers": "x-transcript, x-reply, x-action, x-sample-rate, x-listen",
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

  // "start ride" → ask where to; the next sentence (helmet or app) is the answer.
  // Returns the intent to act on, or null (→ normal AI answer).
  function rideIntent(d, transcript) {
    const t = String(transcript || "").replace(STRIP, "").trim();
    let it = appIntent(t);
    const waiting = d.pending && d.pending.type === "ride_destination" && Date.now() < d.pending.until;
    if (waiting) {
      clearTimeout(d.pending.timer); d.pending = null;
      if (JUST_START.some((re) => re.test(t))) return { action: "start_ride", confirmed: true };
      if (it) return it.action === "start_ride" ? { action: "start_ride", confirmed: true } : it;   // another command wins
      const place = t.replace(/^(?:to|go\s+to|take\s+me\s+to)\s+/i, "").trim();
      if (place && place.length <= 80 && place.split(/\s+/).length <= 8) return { action: "navigate", query: place, fromRide: true };
      return null;
    }
    if (it && it.action === "start_ride") {
      const nav = navInfo(d.id);
      if (nav && nav.destination) return { action: "ride_running", destination: nav.destination };
      return { action: "ride_ask" };
    }
    return it;
  }

  // ask "Where do you want to go?"; no answer in time → start the ride without navigation
  function askRideDestination(d, lang) {
    if (d.pending) clearTimeout(d.pending.timer);
    const timer = setTimeout(() => {
      if (!d.pending || d.pending.timer !== timer) return;
      d.pending = null;
      pushEvent(d, { kind: "action", action: "start_ride", source: "timeout", lang });
      queueSpeech(d.id, intentReply({ action: "ride_auto" }, true, lang)).catch(() => {});
    }, RIDE_ASK_MS);
    if (timer.unref) timer.unref();
    d.pending = { type: "ride_destination", until: Date.now() + RIDE_ASK_MS, timer, lang };
  }

  async function handleQuestion(res, d, transcript, helmetBattery, fmtJson) {
    const it = rideIntent(d, transcript);
    const lang = langOf(transcript);
    let reply, action = "";
    if (it) {
      const appOnline = Date.now() - d.appAt < APP_ONLINE_MS;
      if (it.action === "navigate") {
        if (it.nearest) { it.placeLatin = await latinPlace(it.place); it.queryLatin = "nearest " + it.placeLatin; }
        else it.queryLatin = await latinPlace(it.query);
      }
      reply = intentReply(it, appOnline, lang);
      // "start ride" with no navigation → ask where to (the answer is the rider's next sentence)
      if ((it.action === "ride_ask" || it.action === "ride_running") && appOnline) {
        if (it.action === "ride_ask") askRideDestination(d, lang);
        pushEvent(d, { kind: "conversation", source: "helmet", transcript, reply, action: "", lang });
        if (fmtJson) return send(res, 200, { transcript, reply, action: "", lang, listen: it.action === "ride_ask" });
        return speakTo(res, reply, { transcript, action: "", listen: it.action === "ride_ask" });
      }
      // "what's my next turn?" — answer straight from the navigation running on this server
      const nav = navInfo(d.id);
      if (it.action === "stop_navigation" || it.action === "stop_ride") navEnd(d.id, "stopped", { silent: true });   // the reply says it
      if (it.action === "repeat_direction" && nav && nav.next) {
        pushEvent(d, { kind: "conversation", source: "helmet", transcript, reply: nav.next, action: "", lang });
        if (fmtJson) return send(res, 200, { transcript, reply: nav.next, action: "", lang });
        return speakTo(res, nav.next, { transcript, action: "" });
      }
      if (it.action === "repeat_direction" && !(nav && nav.destination)) {
        reply = lang === "en" ? "You are not navigating right now. Say navigate to, and a place." :
          (URDU_REPLY() === "script" ? "ابھی کوئی نیویگیشن نہیں چل رہی۔ کہیں، فلاں جگہ لے چلو۔" : "Abhi koi navigation nahi chal rahi. Kahein, falan jagah le chalo.");
        pushEvent(d, { kind: "conversation", source: "helmet", transcript, reply, action: "", lang });
        if (fmtJson) return send(res, 200, { transcript, reply, action: "", lang });
        return speakTo(res, reply, { transcript, action: "" });
      }
      if (appOnline) { action = it.action; pushEvent(d, { kind: "action", ...it, query: it.queryLatin || it.query, queryOriginal: it.query, transcript, lang, voiceLang: voiceLangFor(lang) }); }
    } else {
      reply = await answer(transcript.slice(0, 800), d.history, process.env.TZ_DEFAULT || "Asia/Karachi", contextForAnswer(d, helmetBattery));
      d.history.push({ role: "user", content: transcript }, { role: "assistant", content: reply });
      d.history = d.history.slice(-10);
    }
    pushEvent(d, { kind: "conversation", source: "helmet", transcript, reply, action, lang });
    if (fmtJson) return send(res, 200, { transcript, reply, action, lang });
    return speakTo(res, reply, { transcript, action });
  }

  // A navigation / phone command typed or spoken IN THE APP: same handling as from the helmet.
  // Returns { reply, action } or null (→ normal AI answer).
  async function appCommand(deviceId, text) {
    if (!deviceId) return null;
    const d = dev(deviceId);
    const it = rideIntent(d, text);
    if (!it) return null;
    d.appAt = Date.now();
    const lang = langOf(text);
    if (it.action === "ride_ask" || it.action === "ride_running") {
      if (it.action === "ride_ask") askRideDestination(d, lang);
      return { reply: intentReply(it, true, lang), action: "", listen: it.action === "ride_ask" };
    }
    if (it.action === "navigate") {
      if (it.nearest) { it.placeLatin = await latinPlace(it.place); it.queryLatin = "nearest " + it.placeLatin; }
      else it.queryLatin = await latinPlace(it.query);
    }
    if (it.action === "repeat_direction") {
      const nav = navInfo(d.id);
      return { reply: nav && nav.next ? nav.next : (lang === "en" ? "You are not navigating right now." :
        URDU_REPLY() === "script" ? "ابھی کوئی نیویگیشن نہیں چل رہی۔" : "Abhi koi navigation nahi chal rahi."), action: "" };
    }
    if (it.action === "stop_navigation" || it.action === "stop_ride") navEnd(d.id, "stopped", { silent: true });
    const reply = intentReply(it, true, lang);
    pushEvent(d, { kind: "action", ...it, query: it.queryLatin || it.query, queryOriginal: it.query, transcript: text, lang, voiceLang: voiceLangFor(lang), source: "app" });
    return { reply, action: it.action };
  }
  handlerRef.appCommand = appCommand;

  // Put a sentence in the helmet's speech queue (turn-by-turn prompts). The helmet collects it with
  // GET /api/helmet/next. If the helmet is not listening, the app speaks it on the phone instead.
  async function queueSpeech(deviceId, text, { urgent = false } = {}) {
    const d = dev(deviceId);
    text = String(text || "").trim().slice(0, 600);
    if (!text) return { queued: false };
    if (!helmetListening(d)) {
      pushEvent(d, { kind: "say", text, urgent });                     // phone fallback
      return { queued: false, helmetListening: false };
    }
    const pcm = TTS_PROVIDER === "off" ? null : await ttsJson(text);
    if (!pcm) { pushEvent(d, { kind: "say", text, urgent }); return { queued: false, error: "tts" }; }
    if (urgent) d.speech = [];                                         // newer and more important → drop what's waiting
    d.speech.push({ id: d.speechId++, text, pcm, urgent, at: Date.now() });
    const w = d.speechWaiters; d.speechWaiters = []; w.forEach((fn) => fn());
    pushEvent(d, { kind: "helmet_said", text });
    return { queued: true, helmetListening: true };
  }
  handlerRef.queueSpeech = queueSpeech;

  // text → speech for the helmet speaker, used by the app for turn-by-turn prompts
  async function ttsJson(text) {
    const pieces = splitText(text);
    const pcms = await Promise.all(pieces.map((p) => ttsPiece(p, KEY).catch((e) => { console.log("[tts] failed:", e.message); return null; })));
    const ok = pcms.filter(Boolean);
    return ok.length ? Buffer.concat(ok) : null;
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
      send(res, 200, { deviceId: d.id, appOnline: now - d.appAt < APP_ONLINE_MS, helmetListening: helmetListening(d), speechQueued: d.speech.length,
        contextAgeS: d.ctxAt ? Math.round((now - d.ctxAt) / 1000) : null,
        helmetSeenS: d.helmetAt ? Math.round((now - d.helmetAt) / 1000) : null, helmetBattery: d.helmetBattery,
        tts: { provider: TTS_PROVIDER, english: TTS_PROVIDER === "google" ? "google" : "groq " + TTS_MODEL, urdu: GOOGLE_ON() ? "google ur-IN" : "none (answers in Roman Urdu)", urduReply: URDU_REPLY() } });
      return true;
    }

    // speech for a turn-by-turn prompt: { text } → { rate, pcm: base64 }   (the app sends it to the helmet over WiFi)
    if (req.method === "POST" && p === "/api/helmet/tts") {
      const body = JSON.parse((await readBody(req, 8 * 1024)).toString("utf8") || "{}");
      const text = String(body.text || "").trim().slice(0, 600);
      if (!text) { send(res, 400, { error: "text is required" }); return true; }
      const pcm = TTS_PROVIDER === "off" ? null : await ttsJson(text);
      if (!pcm) { send(res, 502, { error: "Speech could not be made (see server log)" }); return true; }
      send(res, 200, { rate: SR, pcm: pcm.toString("base64") }); return true;
    }

    // the HELMET asks "anything to say?" (long-poll). 200 = raw 16 kHz PCM of one sentence, 204 = nothing.
    if (req.method === "GET" && p === "/api/helmet/next") {
      const d = dev(req.headers["x-device-id"] || url.searchParams.get("deviceId"));
      d.helmetPollAt = d.helmetAt = Date.now();
      const wait = Math.max(0, Math.min(10, Number(url.searchParams.get("wait") || 3))) * 1000;
      const take = () => {
        while (d.speech.length && Date.now() - d.speech[0].at > SPEECH_MAX_AGE_MS) d.speech.shift();   // out of date
        return d.speech.shift();
      };
      let item = take();
      if (!item && wait > 0) {
        await new Promise((ok) => { const t = setTimeout(ok, wait); d.speechWaiters.push(() => { clearTimeout(t); ok(); }); });
        item = take();
      }
      d.helmetPollAt = Date.now();
      if (!item) { res.writeHead(204, { "access-control-allow-origin": "*", "cache-control": "no-store" }); res.end(); return true; }
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(item.pcm.length), "x-sample-rate": String(SR),
        "x-text": encodeURIComponent(item.text).slice(0, 1500), "x-urgent": item.urgent ? "1" : "0",
        "access-control-allow-origin": "*", "access-control-expose-headers": "x-text, x-urgent, x-sample-rate", "cache-control": "no-store" });
      res.end(item.pcm);
      return true;
    }

    // say something in the helmet: { deviceId, text, urgent }
    if (req.method === "POST" && p === "/api/helmet/say") {
      const body = JSON.parse((await readBody(req, 8 * 1024)).toString("utf8") || "{}");
      send(res, 200, await queueSpeech(body.deviceId, body.text, { urgent: !!body.urgent })); return true;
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
module.exports.appCommand = (deviceId, text) => (handlerRef.appCommand ? handlerRef.appCommand(deviceId, text) : null);
module.exports.voiceLangFor = voiceLangFor;
module.exports.queueSpeech = (deviceId, text, opts) => (handlerRef.queueSpeech ? handlerRef.queueSpeech(deviceId, text, opts) : Promise.resolve({ queued: false }));
module.exports.pushEventTo = (deviceId, ev) => pushEvent(dev(deviceId), ev);
module.exports.deviceContext = (deviceId) => { const d = dev(deviceId); return d.ctx && Date.now() - d.ctxAt < CONTEXT_FRESH_MS ? d.ctx : null; };
module.exports.helmetListening = (deviceId) => helmetListening(dev(deviceId));
module.exports.navInfoFor = navInfo;
