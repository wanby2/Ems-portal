// Sender en Discord-besked pr. sektion i index.html, men KUN for sektioner der er ændret
// siden forrige commit. Webhook for en sektion hentes fra GitHub-secret WEBHOOK_<SEKTIONS-ID>
// (fx WEBHOOK_REGLER, WEBHOOK_MEDICAL). Mangler en secret, springes sektionen over.
// WEBHOOK_DEFAULT bruges som fald-tilbage til sektioner uden egen webhook (valgfri).
//
// Lokal test:  DRY_RUN=1 OLD_FILE=gammel.html HTML_FILE=ny.html node scripts/notify-discord.mjs

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

function toLines(inner) {
  let h = inner
    .replace(/<div class="admin-section-controls">[\s\S]*?<\/div>/g, "")
    .replace(/<div class="admin-card-controls">[\s\S]*?<\/div>/g, "")
    .replace(/<button\b[\s\S]*?<\/button>/g, "")
    .replace(/<img\b[^>]*\bsrc="([^"]*)"[^>]*>/g, (_, src) =>
      `\n[billede ${createHash("sha1").update(src).digest("hex").slice(0, 8)}]\n`)
    .replace(/<br\s*\/?>/g, "\n")
    .replace(/<\/strong>/g, "</strong> ")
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
    out.set(id, { title, lines: toLines(m[2]) });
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
function fmt(prefix, arr, max = 8) {
  const shown = arr.slice(0, max).map((l) => `${prefix} ${clip(l)}`);
  if (arr.length > max) shown.push(`…og ${arr.length - max} flere`);
  return shown;
}

const secretName = (id) => "WEBHOOK_" + id.toUpperCase().replace(/[^A-Z0-9]/g, "_");

async function post(url, body, retry = true) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 429 && retry) {
    const j = await res.json().catch(() => ({}));
    await new Promise((r) => setTimeout(r, Math.ceil((j.retry_after || 1) * 1000) + 200));
    return post(url, body, false);
  }
  if (!res.ok) throw new Error(`Discord svarede ${res.status}: ${await res.text()}`);
}

const oldHtml = loadOld();
if (oldHtml === null) {
  console.log("Ingen tidligere version – sender ingenting.");
  process.exit(0);
}
const oldS = parseSections(oldHtml);
const newS = parseSections(readFileSync(FILE, "utf8"));

let sent = 0;
for (const id of new Set([...oldS.keys(), ...newS.keys()])) {
  const o = oldS.get(id), n = newS.get(id);
  let title, desc;
  if (!o) {
    title = `🆕 Ny sektion: ${n.title}`;
    desc = fmt("➕", n.lines.slice(1)).join("\n");
  } else if (!n) {
    title = `🗑️ Sektionen "${o.title}" er fjernet`;
    desc = "";
  } else {
    const { added, removed } = diffLines(o.lines, n.lines);
    if (!added.length && !removed.length) continue; // uændret → ingen besked
    title = `📝 ${n.title} er opdateret`;
    desc = [...fmt("➕", added), ...fmt("➖", removed)].join("\n");
  }

  const url = secrets[secretName(id)] || secrets.WEBHOOK_DEFAULT;
  if (!url) {
    console.log(`[${id}] ændret, men ingen webhook (${secretName(id)}) – springes over.`);
    continue;
  }
  const body = {
    username: "Håndbogen",
    embeds: [{
      title,
      description: clip(desc, 4000),
      color: 0x3b82f6,
      url: SITE_URL ? `${SITE_URL}#${id}` : undefined,
      timestamp: new Date().toISOString(),
    }],
  };
  if (DRY) console.log(`[${id}] DRY RUN →`, JSON.stringify(body, null, 2));
  else await post(url, body);
  console.log(`[${id}] besked sendt.`);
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
  const { added } = diffLines(parseChangelog(oldHtml), parseChangelog(readFileSync(FILE, "utf8")));
  const url = secrets.WEBHOOK_NYESTE || secrets.WEBHOOK_DEFAULT;
  if (added.length) {
    if (!url) {
      console.log("[nyeste] nye logposter, men ingen webhook (WEBHOOK_NYESTE) – springes over.");
    } else {
      const body = {
        username: "Håndbogen",
        embeds: [{
          title: "🆕 Nyeste opdatering",
          description: clip(added.map((l) => `• ${clip(l, 400)}`).join("\n"), 4000),
          color: 0x10b981,
          url: SITE_URL || undefined,
          timestamp: new Date().toISOString(),
        }],
      };
      if (DRY) console.log("[nyeste] DRY RUN →", JSON.stringify(body, null, 2));
      else await post(url, body);
      console.log("[nyeste] besked sendt.");
      sent++;
    }
  }
}

console.log(sent ? `Færdig: ${sent} besked(er).` : "Ingen ændrede sektioner med webhook.");
