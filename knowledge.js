// knowledge.js — gives the assistant facts about the MotoSafe project itself.
// The facts live in project-knowledge.md (edit that file, not this one).
// Only the sections that match the question are added to the AI prompt, so normal questions stay fast
// and cheap (Groq's free plan limits tokens per minute).

const fs = require("fs");
const path = require("path");
const FILE = process.env.KNOWLEDGE_FILE || path.join(__dirname, "project-knowledge.md");
const MAX_SECTIONS = 3;

let cache = { mtime: 0, sections: [] };

function load() {
  let st;
  try { st = fs.statSync(FILE); } catch (_) { return []; }
  if (st.mtimeMs === cache.mtime) return cache.sections;
  const text = fs.readFileSync(FILE, "utf8").replace(/<!--[\s\S]*?-->/g, "");
  const sections = [];
  for (const part of text.split(/^## /m).slice(1)) {
    const lines = part.split(/\r?\n/);
    const title = lines.shift().trim();
    let keywords = [];
    const body = [];
    for (const l of lines) {
      const k = /^keywords:\s*(.*)$/i.exec(l.trim());
      if (k) keywords = k[1].split(",").map((w) => w.trim().toLowerCase()).filter(Boolean);
      else if (l.trim()) body.push(l.trim());
    }
    sections.push({ title, keywords, body: body.join(" ") });
  }
  cache = { mtime: st.mtimeMs, sections };
  console.log(`[knowledge] loaded ${sections.length} sections from ${path.basename(FILE)}`);
  return sections;
}

// Roman Urdu / Urdu words that mean the rider is asking about the project or how something works
const PROJECT_HINTS = /\b(project|motosafe|moto safe|fyp|components?|sensors?|tech|stack|built|how (do|does|did) (it|the|this|you|we)|explain|kaise|kese|kaam karta|banaya)\b|پروجیکٹ|کیسے/i;

function score(section, q) {
  let s = 0;
  for (const k of section.keywords) {
    if (!k) continue;
    const re = new RegExp(`(^|[^a-z0-9])${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9])`, "i");
    if (re.test(q)) s += k.includes(" ") ? 3 : 2;      // phrases count more than single words
  }
  return s;
}

// → array of text lines for the prompt (empty when the question isn't about the project)
function knowledgeFor(message) {
  const q = String(message || "").toLowerCase();
  const sections = load();
  if (!sections.length) return [];
  const scored = sections.map((s) => ({ s, n: score(s, q) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
  if (!scored.length && !PROJECT_HINTS.test(q)) return [];
  const pick = scored.slice(0, MAX_SECTIONS).map((x) => x.s);
  const overview = sections.find((s) => /overview/i.test(s.title));
  if (overview && !pick.includes(overview) && (pick.length < MAX_SECTIONS || !scored.length)) pick.unshift(overview);
  return pick.slice(0, MAX_SECTIONS + 1).map((s) => `${s.title}: ${s.body}`);
}

module.exports = { knowledgeFor };
