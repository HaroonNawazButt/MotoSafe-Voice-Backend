// nav.js — place search + motorbike routes for the voice navigation (zero npm dependencies).
// Plugged into server.js.
//
//   GET  /api/nav/search?q=lums&lat=31.47&lon=74.40   → { places:[{ name, address, lat, lon, distanceKm }] }
//   POST /api/nav/route { origin:{lat,lon}, dest:{lat,lon} } → { distanceM, durationS, points:[[lat,lon],...], steps:[...] , source }
//        step = { kind, exit, name, at:[lat,lon], distanceM, durationS, text }   (the manoeuvre happens at `at`)
//        kind = depart | left | right | slight_left | slight_right | sharp_left | sharp_right | uturn |
//               keep_left | keep_right | straight | roundabout | arrive
//
// Place search: Google Places (if GOOGLE_MAPS_SERVER_KEY works) → Photon → Nominatim (both free, OpenStreetMap).
// Short names like "Lums" are expanded by the AI ("Lahore University of Management Sciences") before searching.
// Routes: Google Routes TWO_WHEELER (if GOOGLE_MAPS_SERVER_KEY works) → OSRM (free, OpenStreetMap).
//
// NAVIGATION SESSIONS (the turn-by-turn runs HERE; the phone only sends its GPS):
//   POST /api/nav/start { deviceId, query, voiceLang, origin:{lat,lon} } → finds the place, plans the route, says "Starting navigation…"
//   POST /api/nav/fix   { deviceId, lat, lon, accuracy, speed, source }  → every GPS fix (~1 s); prompts go to the helmet speech queue
//   POST /api/nav/stop  { deviceId, silent }
//   GET  /api/nav/state?deviceId=…&route=1                               → what the card / simulator shows
// Prompts are queued for the helmet (helmet.js queueSpeech); if the helmet isn't listening the app speaks them.

const GOOGLE_KEY = () => process.env.GOOGLE_MAPS_SERVER_KEY || "";
const PHOTON = () => (process.env.PHOTON_BASE_URL || "https://photon.komoot.io").replace(/\/+$/, "");
const NOMINATIM = () => (process.env.NOMINATIM_BASE_URL || "https://nominatim.openstreetmap.org").replace(/\/+$/, "");
const OSRM = () => (process.env.OSRM_BASE_URL || "https://router.project-osrm.org").replace(/\/+$/, "");
const UA = { "user-agent": "MotoSafe-Voice/1.0 (student project)", "accept-language": "en" };
const DEFAULT_CENTER = { lat: 31.5204, lon: 74.3587 };   // Lahore, when the phone sent no location

const { NavEngine, PHRASES } = require("./navEngine");
const R = 6371000, rad = (d) => (d * Math.PI) / 180;
const sessions = new Map();            // deviceId → navigation session
let helmetApi = null;                  // set by install(): queueSpeech, pushEventTo, deviceContext
const REROUTE_GAP_MS = 15000, SESSION_IDLE_MS = 10 * 60 * 1000, SIM_LOCK_MS = 10000;
const TZ = () => process.env.TZ_DEFAULT || "Asia/Karachi";
function clock(ms) {
  try { return new Intl.DateTimeFormat("en-US", { timeZone: TZ(), hour: "numeric", minute: "2-digit" }).format(new Date(ms)); }
  catch (_) { return new Date(ms).toISOString().slice(11, 16); }
}
const say = (id, text, urgent = false) => helmetApi && helmetApi.queueSpeech(id, text, { urgent }).catch((e) => console.log("[nav] speech:", e.message));

// what the AI / "next turn?" / the app card need
function sessionInfo(id) {
  const s = sessions.get(id);
  if (!s) return null;
  const st = s.engine && s.engine.last;
  if (!st) return { destination: s.place ? s.place.name : s.query, next: s.engine ? s.engine.nextText() : "", remainingKm: null, etaMin: null, arrival: "" };
  return { destination: s.place.name, next: st.nextText, remainingKm: Math.round(st.remainingM / 100) / 10,
    etaMin: Math.round(st.remainingS / 60), arrival: clock(Date.now() + st.remainingS * 1000) };
}
function endSession(id, reason = "stopped", { silent = false } = {}) {
  const s = sessions.get(id);
  if (!s) return false;
  sessions.delete(id);
  if (helmetApi) helmetApi.pushEventTo(id, { kind: "nav_ended", reason, destination: s.place ? s.place.name : s.query });
  if (!silent) say(id, PHRASES.stopped(s.lang), true);
  console.log(`[nav] ${id}: navigation ended (${reason})`);
  return true;
}
setInterval(() => {                     // forget sessions whose phone stopped sending GPS
  for (const [id, s] of sessions) if (Date.now() - (s.lastFixAt || s.startedAt) > SESSION_IDLE_MS) endSession(id, "no-gps", { silent: true });
}, 60000).unref();
function distM(a, b) {
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

async function getJson(url, opts = {}, ms = 12000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal });
    const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch (_) {}
    if (!r.ok) throw Object.assign(new Error((j && j.error && (j.error.message || j.error)) || `HTTP ${r.status}`), { status: r.status });
    return j;
  } finally { clearTimeout(t); }
}

// ── place search ──────────────────────────────────────────────────
async function googlePlaces(q, c) {
  const j = await getJson("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Goog-Api-Key": GOOGLE_KEY(), "X-Goog-FieldMask": "places.displayName,places.formattedAddress,places.location" },
    body: JSON.stringify({ textQuery: q, regionCode: "PK", languageCode: "en", locationBias: { circle: { center: { latitude: c.lat, longitude: c.lon }, radius: 50000 } } }),
  });
  return (j.places || []).map((p) => ({ name: p.displayName?.text || q, address: p.formattedAddress || "", lat: p.location?.latitude, lon: p.location?.longitude }));
}
async function photon(q, c) {
  const j = await getJson(`${PHOTON()}/api/?q=${encodeURIComponent(q)}&lat=${c.lat}&lon=${c.lon}&limit=6&lang=en`, { headers: UA });
  return (j.features || []).map((f) => {
    const p = f.properties || {}, g = f.geometry?.coordinates || [];
    return { name: p.name || q, address: [p.street, p.district || p.locality, p.city, p.state].filter(Boolean).join(", "), lat: g[1], lon: g[0], country: p.countrycode };
  });
}
async function nominatim(q, c) {
  const box = [c.lon - 0.6, c.lat + 0.6, c.lon + 0.6, c.lat - 0.6].join(",");     // ~60 km around the rider (preferred, not strict)
  const j = await getJson(`${NOMINATIM()}/search?format=jsonv2&limit=6&countrycodes=pk&viewbox=${box}&q=${encodeURIComponent(q)}`, { headers: UA });
  return (j || []).map((p) => ({ name: (p.name || p.display_name || q).split(",")[0], address: p.display_name || "", lat: +p.lat, lon: +p.lon }));
}

function rank(list, c) {
  return list.filter((p) => isFinite(p.lat) && isFinite(p.lon) && (!p.country || p.country === "PK"))
    .map((p) => ({ ...p, distanceKm: Math.round(distM(c, p) / 100) / 10 }))
    .sort((a, b) => a.distanceKm - b.distanceKm);
}

// ── built-in Lahore places ────────────────────────────────────────
// Used first when the rider says one of these names, so the demo works even if the free map services
// refuse the server (Nominatim/Photon often rate-limit shared cloud servers like Render). Coordinates are the
// main gate / centre; the route snaps to the nearest road. Add more lines in the same shape.
const LANDMARKS = [
  { name: "Lahore University of Management Sciences (LUMS)", address: "DHA Phase 5, Lahore", lat: 31.4707, lon: 74.4097, alias: ["lums", "lums university", "lahore university of management sciences", "لمز", "لمس"] },
  { name: "FAST NUCES Lahore", address: "Faisal Town, Lahore", lat: 31.4815, lon: 74.3030, alias: ["fast", "nuces", "fast nuces", "fast university", "fast lahore", "fast nu", "فاسٹ"] },
  { name: "UET Lahore", address: "G.T. Road, Lahore", lat: 31.5785, lon: 74.3570, alias: ["uet", "uet lahore", "engineering university", "university of engineering and technology"] },
  { name: "University of the Punjab (New Campus)", address: "Canal Road, Lahore", lat: 31.4989, lon: 74.2990, alias: ["punjab university", "pu", "pu new campus", "university of the punjab"] },
  { name: "Mall Road (Charing Cross)", address: "Mall Road, Lahore", lat: 31.5580, lon: 74.3260, alias: ["mall road", "the mall", "charing cross", "مال روڈ"] },
  { name: "Liberty Market", address: "Gulberg III, Lahore", lat: 31.5101, lon: 74.3441, alias: ["liberty", "liberty market", "لبرٹی"] },
  { name: "Emporium Mall", address: "Johar Town, Lahore", lat: 31.4672, lon: 74.2660, alias: ["emporium", "emporium mall"] },
  { name: "Packages Mall", address: "Walton Road, Lahore", lat: 31.4716, lon: 74.3556, alias: ["packages mall", "packages"] },
  { name: "Gaddafi Stadium", address: "Gulberg, Lahore", lat: 31.5131, lon: 74.3330, alias: ["gaddafi stadium", "qaddafi stadium", "gaddafi"] },
  { name: "Badshahi Mosque", address: "Walled City, Lahore", lat: 31.5880, lon: 74.3100, alias: ["badshahi mosque", "badshahi masjid", "بادشاہی مسجد"] },
  { name: "Minar-e-Pakistan", address: "Greater Iqbal Park, Lahore", lat: 31.5925, lon: 74.3095, alias: ["minar e pakistan", "minar-e-pakistan", "iqbal park", "مینار پاکستان"] },
  { name: "Allama Iqbal International Airport", address: "Lahore", lat: 31.5216, lon: 74.4036, alias: ["airport", "lahore airport", "allama iqbal airport", "ایئرپورٹ"] },
  { name: "Shaukat Khanum Hospital", address: "Johar Town, Lahore", lat: 31.4520, lon: 74.2786, alias: ["shaukat khanum", "shaukat khanum hospital"] },
  { name: "Services Hospital", address: "Jail Road, Lahore", lat: 31.5410, lon: 74.3370, alias: ["services hospital"] },
  { name: "Jinnah Hospital", address: "Allama Shabbir Ahmad Usmani Road, Lahore", lat: 31.4840, lon: 74.2970, alias: ["jinnah hospital"] },
];
const normName = (q) => String(q || "").toLowerCase().replace(/[.,!?؟۔'"()]/g, " ")
  .replace(/^(please\s+)?(go|take me|navigate|drive|ride|directions?)\s+(to\s+)?/, "")
  .replace(/^(the)\s+/, "").replace(/\s+/g, " ").trim();
function landmark(q) {
  const n = normName(q);
  if (!n) return null;
  return LANDMARKS.find((l) => l.alias.some((a) => a === n || n === a + " lahore" || n === a + " university")) || null;
}

module.exports = function install({ send, readBody, authorized, callLLM, helmet }) {
  helmetApi = helmet;
  const expandCache = new Map();
  async function expandName(q) {                      // "lums" → "Lahore University of Management Sciences"
    if (!callLLM) return null;
    const k = q.toLowerCase();
    if (expandCache.has(k)) return expandCache.get(k);
    try {
      const out = await callLLM([
        { role: "system", content: "A rider in Pakistan (usually Lahore) wants directions. Write the full, official English name of the place they mean, the way it appears on maps, plus its city. If it is already a full name or a generic place (petrol pump, hospital), repeat it in English. Reply with the name only." },
        { role: "user", content: q + " /no_think" },
      ]);
      const name = String(out).replace(/<think>[\s\S]*?(<\/think>|$)/gi, "").replace(/["\n*]/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);
      const v = name && name.toLowerCase() !== k ? name : null;
      expandCache.set(k, v); return v;
    } catch (_) { return null; }
  }

  async function search(q, c) {
    const tries = [];
    const nearest = /^nearest\s+/i.test(q);
    const base = q.replace(/^nearest\s+/i, "").trim();
    const run = async (query) => {
      if (GOOGLE_KEY()) { try { const r = await googlePlaces(query, c); if (r.length) return { list: r, source: "google" }; } catch (e) { tries.push("google: " + e.message); } }
      try { const r = await photon(query, c); if (r.length) return { list: r, source: "photon" }; } catch (e) { tries.push("photon: " + e.message); }
      try { const r = await nominatim(query, c); if (r.length) return { list: r, source: "nominatim" }; } catch (e) { tries.push("nominatim: " + e.message); }
      return { list: [], source: "" };
    };
    const lm = !nearest && landmark(base);
    if (lm) return { places: [{ ...lm, alias: undefined, distanceKm: Math.round(distM(c, lm) / 100) / 10 }], source: "built-in" };
    let res = await run(base);
    let ranked = rank(res.list, c);
    // short names / abbreviations often find the wrong place far away → ask the AI for the full name
    if (!ranked.length || (!nearest && ranked[0].distanceKm > 60) || base.split(/\s+/).length <= 2) {
      const full = await expandName(base);
      if (full) {
        const res2 = await run(full); const r2 = rank(res2.list, c);
        if (r2.length && (!ranked.length || r2[0].distanceKm <= ranked[0].distanceKm + 1 || ranked[0].distanceKm > 60)) { ranked = r2; res = res2; }
      }
    }
    if (!ranked.length) console.log(`[nav] search "${q}" found nothing:`, tries.join(" | ") || "the map services returned no places");
    return { places: ranked.slice(0, 5), source: res.source, ...(ranked.length ? {} : { tries }) };
  }

  // ── routes ──────────────────────────────────────────────────────
  const OSRM_KIND = (type, mod) => {
    if (type === "depart") return "depart";
    if (type === "arrive") return "arrive";
    if (type === "roundabout" || type === "rotary" || type === "exit roundabout" || type === "exit rotary") return "roundabout";
    const m = (mod || "").replace(" ", "_");
    if (m === "uturn") return "uturn";
    if (type === "fork" || type === "off ramp" || type === "on ramp" || type === "merge") {
      if (/left/.test(m)) return "keep_left"; if (/right/.test(m)) return "keep_right"; return "straight";
    }
    if (type === "continue" || type === "new name" || type === "notification") {
      if (m === "left" || m === "right" || m === "sharp_left" || m === "sharp_right") return m;
      return "straight";
    }
    if (type === "end of road" || type === "turn") return m === "straight" ? "straight" : (m || "straight");
    return m || "straight";
  };
  async function osrmRoute(o, d) {
    const j = await getJson(`${OSRM()}/route/v1/driving/${o.lon},${o.lat};${d.lon},${d.lat}?overview=full&geometries=geojson&steps=true`, { headers: UA });
    const r = j.routes && j.routes[0];
    if (!r) throw Object.assign(new Error("No route found"), { status: 404 });
    const steps = [];
    for (const leg of r.legs || []) for (const s of leg.steps || []) {
      const m = s.maneuver || {};
      steps.push({ kind: OSRM_KIND(m.type, m.modifier), exit: m.exit || null, name: s.name || s.ref || "",
        at: [m.location[1], m.location[0]], distanceM: Math.round(s.distance || 0), durationS: Math.round(s.duration || 0) });
    }
    return { distanceM: Math.round(r.distance), durationS: Math.round(r.duration), points: (r.geometry.coordinates || []).map((p) => [p[1], p[0]]), steps, source: "osrm" };
  }
  const GOOGLE_KIND = (m = "") => ({
    DEPART: "depart", TURN_LEFT: "left", TURN_RIGHT: "right", TURN_SLIGHT_LEFT: "slight_left", TURN_SLIGHT_RIGHT: "slight_right",
    TURN_SHARP_LEFT: "sharp_left", TURN_SHARP_RIGHT: "sharp_right", UTURN_LEFT: "uturn", UTURN_RIGHT: "uturn",
    FORK_LEFT: "keep_left", FORK_RIGHT: "keep_right", RAMP_LEFT: "keep_left", RAMP_RIGHT: "keep_right", MERGE: "straight",
    ROUNDABOUT_LEFT: "roundabout", ROUNDABOUT_RIGHT: "roundabout", ROUNDABOUT_STRAIGHT: "roundabout", STRAIGHT: "straight", NAME_CHANGE: "straight",
  }[m] || "straight");
  function decodePolyline(str) {
    const pts = []; let i = 0, lat = 0, lng = 0;
    while (i < str.length) {
      for (const k of [0, 1]) {
        let shift = 0, result = 0, b;
        do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        const dd = result & 1 ? ~(result >> 1) : result >> 1;
        if (k === 0) lat += dd; else lng += dd;
      }
      pts.push([lat / 1e5, lng / 1e5]);
    }
    return pts;
  }
  async function googleRoute(o, d) {
    const j = await getJson("https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Goog-Api-Key": GOOGLE_KEY(),
        "X-Goog-FieldMask": "routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline,routes.legs.steps.distanceMeters,routes.legs.steps.staticDuration,routes.legs.steps.navigationInstruction,routes.legs.steps.startLocation" },
      body: JSON.stringify({ origin: { location: { latLng: { latitude: o.lat, longitude: o.lon } } }, destination: { location: { latLng: { latitude: d.lat, longitude: d.lon } } },
        travelMode: "TWO_WHEELER", languageCode: "en", units: "METRIC" }),
    });
    const r = j.routes && j.routes[0];
    if (!r) throw Object.assign(new Error("No route found"), { status: 404 });
    const steps = [];
    for (const leg of r.legs || []) for (const s of leg.steps || []) {
      const ni = s.navigationInstruction || {}, ll = s.startLocation?.latLng || {};
      steps.push({ kind: steps.length === 0 ? "depart" : GOOGLE_KIND(ni.maneuver), exit: null, name: "", text: ni.instructions || "",
        at: [ll.latitude, ll.longitude], distanceM: s.distanceMeters || 0, durationS: parseFloat(String(s.staticDuration || "0").replace("s", "")) || 0 });
    }
    steps.push({ kind: "arrive", exit: null, name: "", at: [d.lat, d.lon], distanceM: 0, durationS: 0 });
    return { distanceM: r.distanceMeters || 0, durationS: parseFloat(String(r.duration || "0").replace("s", "")) || 0,
      points: decodePolyline(r.polyline?.encodedPolyline || ""), steps, source: "google-two-wheeler" };
  }
  async function route(o, d) {
    if (GOOGLE_KEY()) { try { return await googleRoute(o, d); } catch (e) { console.log("[nav] Google route failed, using OSRM:", e.message); } }
    return osrmRoute(o, d);
  }

  // ── navigation sessions ─────────────────────────────────────────
  function runEvents(s, events, fix) {
    for (const ev of events) {
      if (ev.type === "say") say(s.id, ev.text, ev.urgent);
      if (ev.type === "reroute") reroute(s, fix);
      if (ev.type === "arrived") setTimeout(() => { if (sessions.get(s.id) === s) endSession(s.id, "arrived", { silent: true }); }, 1500);
    }
  }
  async function reroute(s, fix) {
    if (s.rerouting || Date.now() - s.lastReroute < REROUTE_GAP_MS) return;
    s.rerouting = true; s.lastReroute = Date.now();
    say(s.id, PHRASES.recalculating(s.lang), true);
    try {
      const r = await route({ lat: fix.lat, lon: fix.lon }, s.place);
      if (sessions.get(s.id) !== s || !r.points || r.points.length < 2) return;
      s.route = r; s.routeVer = (s.routeVer || 1) + 1;
      s.engine = new NavEngine(r, { destination: s.place.name, lang: s.lang });
      s.engine.started = true;                                   // no second "Starting navigation"
      const out = s.engine.update(fix);
      runEvents(s, out.events, fix);
      if (!out.events.some((e) => e.type === "say")) say(s.id, s.engine.nextText());
      console.log(`[nav] ${s.id}: rerouted (${Math.round(r.distanceM)} m)`);
    } catch (e) { console.log("[nav] reroute:", e.message); }
    finally { s.rerouting = false; }
  }
  async function start(id, query, voiceLang, origin) {
    const lang = ["en", "ur", "roman"].includes(voiceLang) ? voiceLang : "en";
    if (!origin) { const c = helmetApi && helmetApi.deviceContext(id); if (c && c.loc) origin = { lat: c.loc.lat, lon: c.loc.lon }; }
    if (!origin) { say(id, PHRASES.noGps(lang), true); return { ok: false, error: "no-gps" }; }
    endSession(id, "replaced", { silent: true });
    const found = await search(query, origin);
    const place = found.places[0];
    if (!place) { say(id, PHRASES.notFound(query, lang), true); return { ok: false, error: "not-found", why: found.tries || [] }; }
    if (distM(origin, place) < 60) { say(id, PHRASES.arrived(place.name, lang), true); return { ok: true, already: true, destination: place.name }; }
    let r;
    try { r = await route(origin, place); } catch (e) { console.log("[nav] route:", e.message); }
    if (!r || !r.points || r.points.length < 2) { say(id, PHRASES.noRoute(lang), true); return { ok: false, error: "no-route" }; }
    const s = { id, query, place, lang, route: r, engine: new NavEngine(r, { destination: place.name, lang }), startedAt: Date.now(),
      lastFixAt: 0, simUntil: 0, lastReroute: 0, rerouting: false, routeVer: 1, pos: { lat: origin.lat, lon: origin.lon } };
    sessions.set(id, s);
    const fix = { lat: origin.lat, lon: origin.lon, accuracy: 10, speed: 0 };
    runEvents(s, s.engine.update(fix).events, fix);                // "Starting navigation to … In 300 m, turn right…"
    if (helmetApi) helmetApi.pushEventTo(id, { kind: "nav_started", destination: place.name, distanceM: r.distanceM, durationS: r.durationS, lang });
    console.log(`[nav] ${id}: navigating to ${place.name} (${r.source}, ${Math.round(r.distanceM)} m)`);
    return { ok: true, destination: place.name, distanceM: r.distanceM, durationS: r.durationS, source: r.source };
  }
  function stateOf(id, withRoute) {
    const s = sessions.get(id);
    if (!s) return { active: false };
    const st = s.engine.last || {};
    return { active: true, destination: s.place.name, lang: s.lang, nextText: st.nextText || s.engine.nextText(),
      kind: st.next ? st.next.kind : "", distToTurnM: st.distToTurnM ?? null, remainingM: st.remainingM ?? s.route.distanceM,
      remainingS: st.remainingS ?? s.route.durationS, routeVer: s.routeVer || 1, pos: s.pos || null, arrival: st.remainingS != null ? clock(Date.now() + st.remainingS * 1000) : "",
      lastFixAgeS: s.lastFixAt ? Math.round((Date.now() - s.lastFixAt) / 1000) : null, simulating: s.simUntil > Date.now(),
      ...(withRoute ? { route: { points: s.route.points, distanceM: s.route.distanceM, durationS: s.route.durationS, source: s.route.source } } : {}) };
  }

  const num = (v, lo, hi) => (typeof v === "number" && isFinite(v) && v >= lo && v <= hi ? v : null);
  const pt = (o) => (o && num(o.lat, -90, 90) !== null && num(o.lon, -180, 180) !== null ? { lat: o.lat, lon: o.lon } : null);

  return async function handle(req, res, url) {
    const p = url.pathname;
    if (!p.startsWith("/api/nav/")) return false;
    if (!authorized(req)) { send(res, 401, { error: "Wrong or missing access code." }); return true; }
    try {
      if (req.method === "GET" && p === "/api/nav/search") {
        const q = String(url.searchParams.get("q") || "").trim().slice(0, 120);
        if (!q) { send(res, 400, { error: "q is required" }); return true; }
        const lat = parseFloat(url.searchParams.get("lat")), lon = parseFloat(url.searchParams.get("lon"));
        const c = isFinite(lat) && isFinite(lon) ? { lat, lon } : DEFAULT_CENTER;
        send(res, 200, await search(q, c)); return true;
      }
      if (req.method === "POST" && p === "/api/nav/start") {
        const body = JSON.parse((await readBody(req, 8 * 1024)).toString("utf8") || "{}");
        const q = String(body.query || "").trim().slice(0, 120);
        if (!q || !body.deviceId) { send(res, 400, { error: "deviceId and query are required" }); return true; }
        send(res, 200, await start(String(body.deviceId), q, body.voiceLang, pt(body.origin))); return true;
      }
      if (req.method === "POST" && p === "/api/nav/fix") {
        const b = JSON.parse((await readBody(req, 4 * 1024)).toString("utf8") || "{}");
        const id = String(b.deviceId || ""), s = sessions.get(id);
        if (!s) { send(res, 200, { active: false }); return true; }
        const lat = num(b.lat, -90, 90), lon = num(b.lon, -180, 180);
        if (lat === null || lon === null) { send(res, 400, { error: "lat/lon required" }); return true; }
        const sim = b.source === "sim";
        if (!sim && s.simUntil > Date.now()) { send(res, 200, stateOf(id)); return true; }    // simulator is driving
        if (sim) s.simUntil = Date.now() + SIM_LOCK_MS;
        s.lastFixAt = Date.now();
        const fix = { lat, lon, accuracy: num(b.accuracy, 0, 10000) ?? 15, speed: num(b.speed, 0, 100) ?? 0 };
        s.pos = { lat, lon, speed: fix.speed, at: Date.now() };
        runEvents(s, s.engine.update(fix).events, fix);
        send(res, 200, stateOf(id)); return true;
      }
      if (req.method === "POST" && p === "/api/nav/stop") {
        const b = JSON.parse((await readBody(req, 2 * 1024)).toString("utf8") || "{}");
        send(res, 200, { stopped: endSession(String(b.deviceId || ""), "stopped", { silent: !!b.silent }) }); return true;
      }
      if (req.method === "GET" && p === "/api/nav/state") {
        send(res, 200, stateOf(String(url.searchParams.get("deviceId") || ""), url.searchParams.get("route") === "1")); return true;
      }
      if (req.method === "POST" && p === "/api/nav/route") {
        const body = JSON.parse((await readBody(req, 8 * 1024)).toString("utf8") || "{}");
        const o = pt(body.origin), d = pt(body.dest);
        if (!o || !d) { send(res, 400, { error: "origin and dest {lat,lon} are required" }); return true; }
        send(res, 200, await route(o, d)); return true;
      }
    } catch (e) {
      console.log("[nav]", e.message);
      send(res, e.status === 404 ? 404 : 502, { error: e.message }); return true;
    }
    return false;
  };
};
module.exports.distM = distM;
module.exports.sessionInfo = sessionInfo;
module.exports.endSession = endSession;
