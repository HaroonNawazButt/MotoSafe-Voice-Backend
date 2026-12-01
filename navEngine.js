// navEngine.js — turn-by-turn logic for the voice navigation (runs on the server; pure JavaScript,
// no phone APIs, so it can be tested on a laptop).
//
//   const eng = new NavEngine(route, { destination: "LUMS", lang: "en" | "ur" | "roman" });
//   const { events, state } = eng.update({ lat, lon, accuracy, speed });
//     events: { type: "say", text, urgent } | { type: "reroute" } | { type: "arrived" }
//     state:  { next, nextText, distToTurnM, remainingM, remainingS, offRouteM, speedKmh }
//
// route = the server's /api/nav/route answer: { distanceM, durationS, points:[[lat,lon]...], steps:[{kind, exit, name, at:[lat,lon]}] }

const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;
function distM(a, b) {
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// ── what to say, in English / Urdu script / Roman Urdu ──
const ORD = ["", "first", "second", "third", "fourth", "fifth", "sixth"];
const KIND = {
  en: { left: "turn left", right: "turn right", slight_left: "bear left", slight_right: "bear right", sharp_left: "turn sharp left",
        sharp_right: "turn sharp right", uturn: "make a U-turn", keep_left: "keep left", keep_right: "keep right", straight: "continue straight",
        roundabout: (n) => (n ? `at the roundabout, take the ${ORD[n] || n + "th"} exit` : "go through the roundabout") },
  roman: { left: "baen mur jayen", right: "daen mur jayen", slight_left: "halka sa baen ho jayen", slight_right: "halka sa daen ho jayen",
        sharp_left: "tez baen mur jayen", sharp_right: "tez daen mur jayen", uturn: "U-turn le lein", keep_left: "baen taraf rahen",
        keep_right: "daen taraf rahen", straight: "seedha chalte rahen",
        roundabout: (n) => (n ? `gol chakkar se ${n} number raasta lein` : "gol chakkar se guzar jayen") },
  ur: { left: "بائیں مڑ جائیں", right: "دائیں مڑ جائیں", slight_left: "ہلکا سا بائیں ہو جائیں", slight_right: "ہلکا سا دائیں ہو جائیں",
        sharp_left: "تیزی سے بائیں مڑیں", sharp_right: "تیزی سے دائیں مڑیں", uturn: "یو ٹرن لے لیں", keep_left: "بائیں جانب رہیں",
        keep_right: "دائیں جانب رہیں", straight: "سیدھا چلتے رہیں",
        roundabout: (n) => (n ? `گول چکر سے ${n} نمبر راستہ لیں` : "گول چکر سے گزر جائیں") },
};
function action(step, lang) {
  const k = KIND[lang] || KIND.en, v = k[step.kind] || k.straight;
  const txt = typeof v === "function" ? v(step.exit) : v;
  return lang === "en" && step.name && step.kind !== "roundabout" ? `${txt} onto ${step.name}` : txt;
}
function distanceWords(m, lang) {
  const km = m >= 1000 ? (Math.round(m / 100) / 10).toString() : null;
  const metres = m >= 100 ? Math.round(m / 50) * 50 : Math.max(10, Math.round(m / 10) * 10);
  if (lang === "ur") return km ? `${km} کلومیٹر` : `${metres} میٹر`;
  if (lang === "roman") return km ? `${km} kilometer` : `${metres} meter`;
  return km ? `${km} ${km === "1" ? "kilometre" : "kilometres"}` : `${metres} metres`;
}
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const PHRASES = {
  ahead: (step, m, lang) => lang === "ur" ? `${distanceWords(m, lang)} بعد ${action(step, lang)}۔`
    : lang === "roman" ? `${distanceWords(m, lang)} baad ${action(step, lang)}.` : `In ${distanceWords(m, lang)}, ${action(step, lang)}.`,
  now: (step, lang) => lang === "ur" ? `اب ${action(step, lang)}۔` : lang === "roman" ? `Ab ${action(step, lang)}.` : `${cap(action(step, lang))} now.`,
  start: (dest, m, s, lang) => {
    const min = Math.max(1, Math.round(s / 60));
    return lang === "ur" ? `${dest} کے لیے نیویگیشن شروع۔ فاصلہ ${distanceWords(m, lang)}، تقریباً ${min} منٹ۔`
      : lang === "roman" ? `${dest} ke liye navigation shuru. Fasla ${distanceWords(m, lang)}, taqreeban ${min} minute.`
      : `Starting navigation to ${dest}. ${cap(distanceWords(m, lang))}, about ${min} minutes.`;
  },
  destAhead: (m, lang) => lang === "ur" ? `آپ کی منزل ${distanceWords(m, lang)} پر ہے۔` : lang === "roman" ? `Aap ki manzil ${distanceWords(m, lang)} par hai.` : `Your destination is in ${distanceWords(m, lang)}.`,
  arrived: (dest, lang) => lang === "ur" ? "آپ اپنی منزل پر پہنچ گئے ہیں۔" : lang === "roman" ? "Aap apni manzil par pohanch gaye hain." : `You have arrived at ${dest}.`,
  recalculating: (lang) => lang === "ur" ? "راستہ دوبارہ بنا رہی ہوں۔" : lang === "roman" ? "Rasta dobara bana rahi hoon." : "Recalculating the route.",
  notFound: (q, lang) => lang === "ur" ? `معاف کیجیے، ${q} نہیں ملا۔ دوبارہ کوشش کریں۔` : lang === "roman" ? `Maaf kijiye, ${q} nahi mila. Dobara koshish karein.` : `Sorry, I couldn't find ${q}. Please try again.`,
  noGps: (lang) => lang === "ur" ? "آپ کی لوکیشن نہیں مل رہی۔ فون کا جی پی ایس چیک کریں۔" : lang === "roman" ? "Aap ki location nahi mil rahi. Phone ka GPS check karein." : "I can't get your location. Please check the phone's GPS.",
  noRoute: (lang) => lang === "ur" ? "راستہ نہیں بن سکا۔ دوبارہ کوشش کریں۔" : lang === "roman" ? "Rasta nahi ban saka. Dobara koshish karein." : "I couldn't find a route. Please try again.",
  stopped: (lang) => lang === "ur" ? "نیویگیشن بند کر دی۔" : lang === "roman" ? "Navigation band kar di." : "Navigation stopped.",
};
const SILENT = new Set(["depart", "straight", "arrive"]);     // not announced (nothing to do)

// Tunables
const NOW_MIN_M = 35;          // "turn left now" at max(35 m, 6 s of riding)
const ARRIVE_M = 30;
const OFF_ROUTE_M = 40;        // further than this from the route …
const OFF_ROUTE_FIXES = 3;     // … for this many fixes in a row → reroute
const BAD_ACCURACY_M = 50;

class NavEngine {
  constructor(route, { destination = "your destination", lang = "en" } = {}) {
    this.route = route; this.dest = destination; this.lang = lang;
    const pts = route.points || [];
    const lat0 = pts.length ? pts[0][0] : 0;
    this.kx = (R * Math.cos(rad(lat0)) * Math.PI) / 180; this.ky = (R * Math.PI) / 180;
    this.xy = pts.map((p) => [p[1] * this.kx, p[0] * this.ky]);
    this.s = [0];
    for (let i = 1; i < pts.length; i++) this.s.push(this.s[i - 1] + Math.hypot(this.xy[i][0] - this.xy[i - 1][0], this.xy[i][1] - this.xy[i - 1][1]));
    this.total = this.s.length ? this.s[this.s.length - 1] : 0;
    // where along the route each manoeuvre happens
    this.steps = (route.steps || []).filter((st) => st && st.at);
    let seg = 0;
    this.stepAt = this.steps.map((st) => {
      const m = this._match(st.at[1] * this.kx, st.at[0] * this.ky, seg, seg + 2000);
      seg = m.seg; return m.s;
    });
    for (let i = 1; i < this.stepAt.length; i++) if (this.stepAt[i] < this.stepAt[i - 1]) this.stepAt[i] = this.stepAt[i - 1];
    this.seg = 0; this.progress = 0; this.offCount = 0; this.hold = 0;
    this.said = new Set(); this.started = false; this.arrived = false; this.last = null;
  }

  _match(x, y, from = this.seg - 3, to = this.seg + 80) {
    const n = this.xy.length;
    let best = { d: Infinity, seg: Math.max(0, from), s: this.progress || 0 };
    for (let i = Math.max(0, from); i < Math.min(n - 1, to); i++) {
      const [ax, ay] = this.xy[i], [bx, by] = this.xy[i + 1];
      const vx = bx - ax, vy = by - ay, L2 = vx * vx + vy * vy;
      let t = L2 > 0 ? ((x - ax) * vx + (y - ay) * vy) / L2 : 0;
      t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(x - (ax + t * vx), y - (ay + t * vy));
      if (d < best.d) best = { d, seg: i, s: this.s[i] + t * Math.sqrt(L2) };
    }
    return best;
  }

  nextTurn() {                                  // first manoeuvre ahead that needs an action
    for (let i = 0; i < this.steps.length; i++) {
      if (this.stepAt[i] > this.progress + 5 && !SILENT.has(this.steps[i].kind)) return i;
    }
    return -1;
  }

  // the sentence for "what's my next turn?" (also shown on screen)
  nextText() {
    const i = this.nextTurn(), lang = this.lang;
    if (this.arrived) return PHRASES.arrived(this.dest, lang);
    if (i < 0) return PHRASES.destAhead(Math.max(0, this.total - this.progress), lang);
    return PHRASES.ahead(this.steps[i], Math.max(0, this.stepAt[i] - this.progress), lang);
  }

  update(fix) {
    const events = [], lang = this.lang;
    if (!this.xy.length) return { events, state: null };
    const x = fix.lon * this.kx, y = fix.lat * this.ky;
    let m = this._match(x, y);
    if (m.d > 60) { const g = this._match(x, y, 0, this.xy.length); if (g.d < m.d) m = g; }   // jumped (GPS glitch / start)
    const good = !(fix.accuracy > BAD_ACCURACY_M);
    if (m.s >= this.progress - 30 || m.d > 60) { this.seg = m.seg; this.progress = m.s; }   // jitter can't replay prompts
    const speed = fix.speed > 0 ? fix.speed : 0;
    const remaining = Math.max(0, this.total - this.progress);

    if (!this.started) {
      this.started = true;
      const i = this.nextTurn();
      let text = PHRASES.start(this.dest, this.route.distanceM || this.total, this.route.durationS || 0, lang);
      if (i >= 0) {
        const d0 = Math.max(0, this.stepAt[i] - this.progress);
        text += " " + PHRASES.ahead(this.steps[i], d0, lang);
        if (d0 <= 600) this.said.add(i + ":prep");               // far away → warn again when it gets close
      }
      events.push({ type: "say", text, urgent: false });
    }

    // off the route?
    if (good && m.d > Math.max(OFF_ROUTE_M, (fix.accuracy || 0) * 1.5)) this.offCount++; else if (good) this.offCount = 0;
    if (this.hold > 0) this.hold--;
    else if (this.offCount >= OFF_ROUTE_FIXES && !this.arrived) { this.offCount = 0; this.hold = 8; events.push({ type: "reroute" }); }

    if (!this.arrived) {
      const i = this.nextTurn();
      if (i >= 0) {
        const st = this.steps[i], dist = Math.max(0, this.stepAt[i] - this.progress);
        const nowM = Math.max(NOW_MIN_M, speed * 6);
        const prepM = speed > 12 ? 500 : 250;                             // faster → earlier warning
        const prevAt = i > 0 ? this.stepAt[i - 1] : 0;
        if (dist <= nowM && !this.said.has(i + ":now")) {
          this.said.add(i + ":now"); this.said.add(i + ":prep");
          events.push({ type: "say", text: PHRASES.now(st, lang), urgent: true, turn: st.kind });
        } else if (dist <= prepM && dist > nowM + 50 && this.stepAt[i] - prevAt > nowM + 80 && !this.said.has(i + ":prep")) {
          this.said.add(i + ":prep");
          events.push({ type: "say", text: PHRASES.ahead(st, dist, lang), urgent: false });
        }
      } else if (remaining <= 200 && remaining > ARRIVE_M + 30 && !this.said.has("dest")) {
        this.said.add("dest"); events.push({ type: "say", text: PHRASES.destAhead(remaining, lang), urgent: false });
      }
      const end = this.route.points[this.route.points.length - 1];
      if (remaining <= ARRIVE_M || (i < 0 && distM({ lat: fix.lat, lon: fix.lon }, { lat: end[0], lon: end[1] }) <= ARRIVE_M)) {
        this.arrived = true;
        events.push({ type: "say", text: PHRASES.arrived(this.dest, lang), urgent: true });
        events.push({ type: "arrived" });
      }
    }

    const i = this.nextTurn();
    this.last = {
      next: i >= 0 ? this.steps[i] : null, nextText: this.nextText(),
      distToTurnM: i >= 0 ? Math.max(0, this.stepAt[i] - this.progress) : remaining,
      remainingM: remaining, remainingS: this.total > 0 ? (this.route.durationS || 0) * (remaining / this.total) : 0,
      offRouteM: m.d, speedKmh: speed * 3.6,
    };
    return { events, state: this.last };
  }
}
module.exports = { NavEngine, PHRASES, distM, distanceWords };
