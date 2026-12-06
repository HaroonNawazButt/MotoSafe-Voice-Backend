// firebase.js — the server reads the helmet's live data straight from Firebase (zero npm dependencies).
//
// The helmet writes to the Realtime Database:
//   /helmet/status               { connected, battery, fw, ... }                 every 30 s
//   /helmet/sensors              { accel_g, pitch, tilted, drowsy_lvl, nod_count } every 3 s
//   /helmet/alerts/accident      { detected, impact_g, tilted, simulated, message, ts }
//   /helmet/alerts/drowsiness    { detected, level, nod_count, simulated, message, ts }
//
// Settings (Render → Environment):
//   FIREBASE_DB_URL   https://motosafe-70-default-rtdb.firebaseio.com   (no trailing slash needed)
//   FIREBASE_AUTH     optional: a database secret / token, only if your database rules need one
//
// The helmet never writes "connected:false", so "online" is decided here: the sensor values change every
// 3 s while the helmet is on, so if they changed in the last 20 s the helmet is on.

const URL_ = () => (process.env.FIREBASE_DB_URL || "").replace(/\/+$/, "");
const AUTH = () => process.env.FIREBASE_AUTH || "";
const POLL_MS = 8000, FRESH_MS = 20000;

let last = null;          // last /helmet snapshot
let lastFetchAt = 0;      // when we last read it
let sensorsKey = "";      // to notice when the sensor values change
let sensorsChangedAt = 0;
let inflight = null;

function enabled() { return !!URL_(); }

async function fetchHelmet() {
  if (!enabled()) return null;
  if (inflight) return inflight;
  inflight = (async () => {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 6000);
    try {
      const auth = AUTH() ? `?auth=${encodeURIComponent(AUTH())}` : "";
      const r = await fetch(`${URL_()}/helmet.json${auth}`, { signal: ctl.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      last = j && typeof j === "object" ? j : {};
      lastFetchAt = Date.now();
      const key = JSON.stringify(last.sensors || null);
      if (key !== sensorsKey) { if (sensorsKey) sensorsChangedAt = Date.now(); sensorsKey = key; }
      return last;
    } catch (e) {
      console.log("[firebase] read failed:", e.message);
      return last;
    } finally { clearTimeout(t); inflight = null; }
  })();
  return inflight;
}

// keep it fresh in the background, so "is the helmet on?" can be answered
if (enabled()) {
  fetchHelmet();
  setInterval(fetchHelmet, POLL_MS).unref();
}

const n = (v, lo, hi) => (typeof v === "number" && isFinite(v) && v >= lo && v <= hi ? v : null);

// { battery, online, fw, sensors:{...}, accident:{...}|null, drowsiness:{...}|null } or null
async function helmetSnapshot() {
  if (!enabled()) return null;
  if (Date.now() - lastFetchAt > 5000) await fetchHelmet();
  if (!last) return null;
  const st = last.status || {}, se = last.sensors || {}, al = last.alerts || {};
  const acc = al.accident || {}, dr = al.drowsiness || {};
  return {
    battery: n(st.battery, 0, 100),
    fw: typeof st.fw === "string" ? st.fw.slice(0, 12) : "",
    online: !!sensorsChangedAt && Date.now() - sensorsChangedAt < FRESH_MS,
    sensors: {
      g: n(se.accel_g, 0, 50), pitch: n(se.pitch, -180, 180), tilted: se.tilted === true,
      drowsyLevel: n(se.drowsy_lvl, 0, 3), nods: n(se.nod_count, 0, 100),
    },
    accident: acc.detected === true ? { impactG: n(acc.impact_g, 0, 50), simulated: acc.simulated === true } : null,
    drowsiness: dr.detected === true ? { level: n(dr.level, 0, 3), nods: n(dr.nod_count, 0, 100), simulated: dr.simulated === true } : null,
  };
}

// lines for the AI's LIVE DATA
function safetyLines(h) {
  if (!h) return [];
  const s = h.sensors, out = [];
  const parts = [];
  if (h.accident) parts.push(`ACCIDENT ALERT ACTIVE (impact ${h.accident.impactG ?? "?"} g${h.accident.simulated ? ", a test alert" : ""})`);
  else parts.push("no accident detected");
  if (h.drowsiness) parts.push(`DROWSINESS ALERT ACTIVE (${h.drowsiness.nods ?? 3} head nods${h.drowsiness.simulated ? ", a test alert" : ""})`);
  else parts.push(`drowsiness level ${s.drowsyLevel ?? 0} of 3 (${s.nods ?? 0} head nods in the last 15 seconds)`);
  if (s.tilted) parts.push("tilt sensor says the helmet is tilted");
  out.push(`Safety monitoring (from the helmet sensors${h.online ? "" : ", last known values, the helmet looks offline"}): ${parts.join("; ")}.`);
  if (s.g !== null || s.pitch !== null)
    out.push(`Helmet motion: ${s.g !== null ? s.g.toFixed(2) + " g total acceleration" : ""}${s.g !== null && s.pitch !== null ? ", " : ""}${s.pitch !== null ? "head pitch " + Math.round(s.pitch) + " degrees" : ""}.`);
  return out;
}

module.exports = { enabled, helmetSnapshot, safetyLines, fetchHelmet };
