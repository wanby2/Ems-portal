// Sender HELE sektionen til Discord, hvis noget i den er ændret siden forrige commit.
// Uændrede sektioner får ingen besked. Webhook for en sektion hentes fra GitHub-secret
// WEBHOOK_<SEKTIONS-ID> (fx WEBHOOK_REGLER, WEBHOOK_MEDICAL). Mangler den, springes sektionen over.
// WEBHOOK_DEFAULT bruges som fald-tilbage (valgfri). WEBHOOK_NYESTE bruges til "Nyeste opdatering".
// Sektionsbeskeder ERSTATTER den forrige besked for samme sektion (den gamle slettes).
// "Nyeste opdatering" slettes aldrig – den er en løbende historik.
//
// Lokal test:  DRY_RUN=1 OLD_FILE=gammel.html HTML_FILE=ny.html node scripts/notify-discord.mjs

import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const FILE = process.env.HTML_FILE || "index.html";
const DRY = process.env.DRY_RUN === "1";
const SITE_URL = process.env.SITE_URL || "";
const secrets = JSON.parse(process.env.SECRETS_JSON || "{}");

function loadOld() {
  if (process.env.OLD_FILE) return readFileSync(process.env.OLD_FILE, "utf8");
  try {
    return execSync(`git show HEAD~1:${FILE}`, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 200 * 1024 * 1024,
    });
  } catch {
    return null; // første commit: intet at sammenligne med
  }
}

const decode = (s) =>
  s
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

// Gør HTML om til læsbare linjer med Discord-markdown (fed, overskrifter, punkttegn, §-numre)
function toLines(inner) {
  const h = inner
    .replace(/<div class="admin-section-controls">[\s\S]*?<\/div>/g, "")
    .replace(/<div class="admin-card-controls">[\s\S]*?<\/div>/g, "")
    .replace(/<button\b[\s\S]*?<\/button>/g, "")
    .replace(/<img\b[^>]*\bsrc="([^"]*)"[^>]*>/g, (_, src) =>
      `\n[billede ${createHash("sha1").update(src).digest("hex").slice(0, 8)}]\n`)
    .replace(/<a\b[^>]*\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g, (_, href, txt) => {
      const label = txt.replace(/<[^>]+>/g, "").replace(/[🔗↗]/gu, "").trim() || href;
      return `[${label}](${decode(href).replace(/\)/g, "%29")})`; // klikbart link i Discord
    })
    .replace(/<br\s*\/?>/g, "\n")
    .replace(/<h3\b[^>]*>/g, "\n**__")
    .replace(/<\/h3>/g, "__**\n")
    .replace(/<strong>/g, "**")
    .replace(/<\/strong>/g, "** ")
    .replace(/<li\b[^>]*data-rule-num="([^"]*)"[^>]*>/g, "\n$1 ")
    .replace(/<li\b[^>]*>/g, "\n• ")
    .replace(/<\/(p|li|h[1-6]|div|ul|ol)>/g, "\n")
    .replace(/<[^>]+>/g, "");
  return decode(h)
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function parseSections(html) {
  const out = new Map();
  const re = /<section\b([^>]*)>([\s\S]*?)<\/section>/g;
  let m;
  while ((m = re.exec(html))) {
    if (!/\bdata-section\b/.test(m[1])) continue;
    const id = (m[1].match(/\bid="([^"]+)"/) || [])[1];
    if (!id) continue;
    const t = m[2].match(/<h2 class="section-title">([\s\S]*?)<\/h2>/);
    const title = t ? toLines(t[1]).join(" ").replace(/^\S+\s/, "") || id : id; // fjern emoji-ikon
    const lines = toLines(m[2]);
    out.set(id, { title, lines, body: lines.slice(2) }); // linje 1 = overskrift, 2 = mærkat
  }
  return out;
}

function diffLines(oldL, newL) {
  const count = (arr) => arr.reduce((m, l) => m.set(l, (m.get(l) || 0) + 1), new Map());
  const o = count(oldL), n = count(newL);
  const added = [], removed = [];
  for (const l of newL) if ((o.get(l) || 0) > 0) o.set(l, o.get(l) - 1); else added.push(l);
  for (const l of oldL) if ((n.get(l) || 0) > 0) n.set(l, n.get(l) - 1); else removed.push(l);
  return { added, removed };
}

const clip = (s, n = 180) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

// Del linjerne op i stykker under Discords grænse (4096 tegn i en embed-beskrivelse)
function chunkLines(lines, max = 3800) {
  const chunks = [];
  let cur = "";
  for (const raw of lines) {
    const l = clip(raw, 1000);
    const sep = !cur ? "" : l.startsWith("**__") ? "\n\n" : "\n"; // luft før hvert nyt kort
    if (cur && cur.length + sep.length + l.length > max) {
      chunks.push(cur);
      cur = "";
      cur += l;
    } else cur += sep + l;
  }
  if (cur) chunks.push(cur);
  return chunks;
}

const secretName = (id) => "WEBHOOK_" + id.toUpperCase().replace(/[^A-Z0-9]/g, "_");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Sender en besked og returnerer Discords svar (med besked-id, så den kan slettes senere)
async function post(url, body, retry = true) {
  const res = await fetch(url + (url.includes("?") ? "&" : "?") + "wait=true", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 429 && retry) {
    const j = await res.json().catch(() => ({}));
    await sleep(Math.ceil((j.retry_after || 1) * 1000) + 200);
    return post(url, body, false);
  }
  if (!res.ok) throw new Error(`Discord svarede ${res.status}: ${await res.text()}`);
  return res.json().catch(() => ({}));
}

// Sletter tidligere beskeder fra samme webhook. Fejl ignoreres (fx hvis en besked allerede er slettet).
async function deleteMessages(label, url, ids) {
  const base = url.split("?")[0];
  for (const mid of ids) {
    if (DRY) { console.log(`[${label}] DRY RUN: ville slette besked ${mid}`); continue; }
    try {
      let res = await fetch(`${base}/messages/${mid}`, { method: "DELETE" });
      if (res.status === 429) {
        const j = await res.json().catch(() => ({}));
        await sleep(Math.ceil((j.retry_after || 1) * 1000) + 200);
        res = await fetch(`${base}/messages/${mid}`, { method: "DELETE" });
      }
      if (!res.ok && res.status !== 404) console.log(`[${label}] kunne ikke slette ${mid} (${res.status}).`);
    } catch (e) {
      console.log(`[${label}] kunne ikke slette ${mid}: ${e.message}`);
    }
    await sleep(300);
  }
}

// Returnerer id'erne på de sendte beskeder
async function sendEmbeds(label, url, embeds) {
  const ids = [];
  for (let i = 0; i < embeds.length; i++) {
    const body = { username: "Håndbogen", embeds: [embeds[i]] };
    if (DRY) console.log(`[${label}] DRY RUN (${i + 1}/${embeds.length}) →`, JSON.stringify(body, null, 2));
    else {
      const msg = await post(url, body);
      if (msg.id) ids.push(msg.id);
      if (i < embeds.length - 1) await sleep(1100); // undgå Discords rate limit
    }
  }
  console.log(`[${label}] ${embeds.length} besked(er) sendt.`);
  return ids;
}

// Husker hvilke beskeder der sidst blev sendt pr. sektion (gemmes i repoet af workflowet)
const STATE_FILE = process.env.STATE_FILE || ".discord-state.json";
let state = {};
try { state = JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { state = {}; }
const saveState = () => { if (!DRY) writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n"); };

const oldHtml = loadOld();
if (oldHtml === null) {
  console.log("Ingen tidligere version – sender ingenting.");
  process.exit(0);
}
const newHtml = readFileSync(FILE, "utf8");
const oldS = parseSections(oldHtml);
const newS = parseSections(newHtml);

let sent = 0;
for (const id of new Set([...oldS.keys(), ...newS.keys()])) {
  const o = oldS.get(id), n = newS.get(id);
  let title, note, lines;
  if (!o) {
    title = `🆕 Ny sektion: ${n.title}`;
    note = "Ny sektion";
    lines = n.body;
  } else if (!n) {
    title = `🗑️ Sektionen "${o.title}" er fjernet`;
    note = "Sektion fjernet";
    lines = [];
  } else {
    const { added, removed } = diffLines(o.lines, n.lines);
    if (!added.length && !removed.length) continue; // uændret → ingen besked
    title = `📝 ${n.title} er opdateret`;
    note = `Ændret: ➕ ${added.length} · ➖ ${removed.length}`;
    lines = n.body;
  }

  const url = secrets[secretName(id)] || secrets.WEBHOOK_DEFAULT;
  if (!url) {
    console.log(`[${id}] ændret, men ingen webhook (${secretName(id)}) – springes over.`);
    continue;
  }

  const chunks = lines.length ? chunkLines(lines) : [""];
  const embeds = chunks.map((desc, i) => ({
    title: chunks.length > 1 && i > 0 ? `${n ? n.title : o.title} (fortsat ${i + 1}/${chunks.length})` : title,
    description: desc || undefined,
    color: 0x3b82f6,
    url: i === 0 && SITE_URL ? `${SITE_URL}#${id}` : undefined,
    footer: i === chunks.length - 1 ? { text: note } : undefined,
    timestamp: i === chunks.length - 1 ? new Date().toISOString() : undefined,
  }));
  const newIds = await sendEmbeds(id, url, embeds);
  // Først når de nye er sendt, slettes de gamle (så kanalen aldrig står tom ved fejl)
  const oldIds = state[id] || [];
  if (oldIds.length) await deleteMessages(id, url, oldIds);
  state[id] = newIds;
  saveState();
  sent++;
}

// ---- "Nyeste opdatering"-boksen: send nye logposter til WEBHOOK_NYESTE ----
function parseChangelog(html) {
  const ul = html.match(/<ul class="latest-update-list" id="nyesteOpdateringLog">([\s\S]*?)<\/ul>/);
  if (!ul) return [];
  const items = [];
  const re = /<li\b([^>]*)>([\s\S]*?)<\/li>/g;
  let m;
  while ((m = re.exec(ul[1]))) {
    const date = (m[1].match(/data-date="([^"]*)"/) || [])[1];
    const text = toLines(m[2]).join(" ");
    if (text) items.push(date ? `${date} – ${text}` : text);
  }
  return items;
}

{
  const { added } = diffLines(parseChangelog(oldHtml), parseChangelog(newHtml));
  const url = secrets.WEBHOOK_NYESTE || secrets.WEBHOOK_DEFAULT;
  if (added.length) {
    if (!url) {
      console.log("[nyeste] nye logposter, men ingen webhook (WEBHOOK_NYESTE) – springes over.");
    } else {
      await sendEmbeds("nyeste", url, [{
        title: "🆕 Nyeste opdatering",
        description: clip(added.map((l) => `• ${clip(l, 400)}`).join("\n"), 4000),
        color: 0x10b981,
        url: SITE_URL || undefined,
        timestamp: new Date().toISOString(),
      }]);
      sent++;
    }
  }
}

console.log(sent ? `Færdig: ${sent} sektion(er)/boks sendt.` : "Ingen ændrede sektioner med webhook.");
