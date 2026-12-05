// Sender HELE sektionen til Discord, hvis noget i den er ændret siden forrige commit.
// Uændrede sektioner får ingen besked. Webhook for en sektion hentes fra GitHub-secret
// WEBHOOK_<SEKTIONS-ID> (fx WEBHOOK_REGLER, WEBHOOK_MEDICAL). Mangler den, springes sektionen over.
// WEBHOOK_DEFAULT bruges som fald-tilbage (valgfri). WEBHOOK_NYESTE bruges til "Nyeste opdatering".
// Sektionsbeskeder ERSTATTER den forrige besked for samme sektion (den gamle slettes).
// "Nyeste opdatering" slettes aldrig – den er en løbende historik.
//
// Forum-understøttelse:
// - Hvis en webhook peger på en forum-kanal, opretter scriptet automatisk en forumpost (thread_name)
//   og gemmer thread_id i .discord-state.json, så fremtidige opdateringer sendes i samme tråd
//   (og gamle beskeder i tråden slettes pænt uden at slette selve tråden).
// - Du kan også angive et fast tråd-id via secret THREAD_<SEKTIONS-ID> (fx THREAD_REGLER, THREAD_NYESTE)
//   eller WEBHOOK_... med ?thread_id=... i URL'en.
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
    .replace(/<span class="role-pill[^"]*">([\s\S]*?)<\/span>/g, "\n§§PILL§§$1\n")
    .replace(/<div class="card-sub"[^>]*>([\s\S]*?)<\/div>/g, "\n§§SUB§§$1\n")
    .replace(/<div class="skills-label">([\s\S]*?)<\/div>/g, "\n§§LBL§§$1\n")
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/g, (_, t) =>
      "\n§§PRE§§" + t.replace(/<br\s*\/?>/g, "\n").replace(/<[^>]+>/g, "").replace(/\r?\n/g, "\u2424") + "\n")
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
    const raw = t ? toLines(t[1]).join(" ") : id;
    const icon = (raw.match(/^(\S+)\s/) || [])[1] || "📌";
    const title = raw.replace(/^\S+\s/, "") || id; // ikon og navn adskilles
    const lines = toLines(m[2]);
    out.set(id, { title, icon, lines, body: lines.slice(2) }); // linje 1 = overskrift, 2 = mærkat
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

// ---------- Pænt Discord-layout ----------
const PILL = "§§PILL§§", SUB = "§§SUB§§", LBL = "§§LBL§§", PRE = "§§PRE§§";
const SECTION_COLORS = {
  regler: 0xf59e0b, medical: 0x3b82f6, ems: 0x10b981, videregaaende: 0xa855f7,
  direktoer: 0xeab308, forord: 0x6883a3, forventninger: 0x6883a3, oversigt: 0x6883a3,
  radiokoder: 0x06b6d4, dokumenter: 0x64748b, medarbejdere: 0x64748b,
};
const colorFor = (id) => SECTION_COLORS[id] ?? 0x3b82f6;

function chunkByLines(text, max) {
  const parts = [];
  let cur = "";
  for (const l of text.split("\n")) {
    const line = l.length > max ? l.slice(0, max - 1) + "…" : l;
    if (cur && cur.length + 1 + line.length > max) { parts.push(cur); cur = line; }
    else cur += (cur ? "\n" : "") + line;
  }
  if (cur) parts.push(cur);
  return parts;
}

// Én linje → { text, rule }
function fmtLine(raw) {
  if (raw.startsWith(PRE)) { // skabelon → kodeboks (bevarer layout, og Discord giver en kopiér-knap)
    return { pre: true, body: raw.slice(PRE.length).replace(/\u2424/g, "\n").replace(/[ \t]+\n/g, "\n").trim() };
  }
  if (raw.startsWith(SUB)) return { text: "*" + raw.slice(SUB.length) + "*" };
  if (raw.startsWith(LBL)) return { text: "▫️ *" + raw.slice(LBL.length) + "*" };
  const m = raw.match(/^(§ \d+\.\d+) (.*)$/);
  if (m) {
    const st = m[2].match(/^\*\*(.+?)\*\*\s*(.*)$/);
    const text = st
      ? `\`${m[1]}\` **${st[1]}**` + (st[2] ? "\n" + st[2] : "")
      : `\`${m[1]}\` ${m[2]}`;
    return { text, rule: true };
  }
  if (raw.startsWith("**Prøve:**")) return { text: "✅ " + raw };
  return { text: raw };
}

// Del en sektions linjer op i en intro + kort (et kort = en overskrift med tilhørende linjer)
function splitGroups(lines, isMarked) {
  const intro = [], groups = [];
  let cur = null, hasMarks = false;
  for (const raw of lines) {
    const mk = isMarked(raw);
    if (raw.startsWith("**__")) {
      cur = { title: raw.replace(/^\*\*__|__\*\*$/g, ""), pill: "", entries: [] };
      groups.push(cur);
      continue;
    }
    if (cur && raw.startsWith(PILL)) { cur.pill = raw.slice(PILL.length); continue; }
    if (raw.startsWith(PILL)) continue;
    const e = fmtLine(raw);
    if (e.pre) { // lange skabeloner deles ved linjeskift, så intet bliver klippet af
      chunkByLines(e.body, 950).forEach((part, k) => {
        const ent = { text: "```\n" + part + "\n```", pre: true };
        if (k === 0 && mk) { ent.text = "🔸 *Ny eller ændret skabelon*\n" + ent.text; hasMarks = true; }
        (cur ? cur.entries : intro).push(ent);
      });
      continue;
    }
    if (mk) { e.text = "🔸 " + e.text; hasMarks = true; }
    (cur ? cur.entries : intro).push(e);
  }
  return { intro, groups, hasMarks };
}

// Et kort → ét eller flere felter (Discord tillader max 1024 tegn pr. felt)
function toFields(g) {
  const name0 = clip(g.title + (g.pill ? "  ·  " + g.pill : ""), 250);
  const fields = [];
  let cur = "", prev = null;
  const flush = () => { if (cur) fields.push({ name: fields.length ? "↳ fortsat" : name0, value: cur }); cur = ""; prev = null; };
  for (const e of g.entries) {
    const t = clip(e.text, 1000);
    const sep = !cur ? "" : e.rule && prev && prev.rule ? "\n\n" : "\n";
    if (cur && cur.length + sep.length + t.length > 1020) { flush(); cur = t; } else cur += sep + t;
    prev = e;
  }
  flush();
  if (!fields.length) fields.push({ name: name0, value: "​" });
  return fields;
}

function buildEmbeds({ id, icon, sectionTitle, title, lines, added, note, url }) {
  const addedCount = new Map();
  for (const l of added) addedCount.set(l, (addedCount.get(l) || 0) + 1);
  const isMarked = (raw) => {
    const c = addedCount.get(raw) || 0;
    if (c > 0) { addedCount.set(raw, c - 1); return true; }
    return false;
  };
  const { intro, groups, hasMarks } = splitGroups(lines, isMarked);
  const description = clip(intro.map((e) => e.text).join("\n"), 3500);
  const fields = groups.flatMap(toFields);

  // Pak felter i beskeder (max 24 felter og ca. 5400 tegn pr. besked)
  const packs = [{ fields: [], size: title.length + description.length }];
  for (const f of fields) {
    const sz = f.name.length + f.value.length;
    let cur = packs[packs.length - 1];
    if (cur.fields.length >= 24 || cur.size + sz > 5400) { cur = { fields: [], size: 0 }; packs.push(cur); }
    cur.fields.push(f);
    cur.size += sz;
  }
  const footerText = note + (hasMarks ? "  ·  🔸 = nyt eller ændret" : "");
  return packs.map((pk, i) => ({
    author: i === 0 ? { name: "Hospitalet · Håndbog" } : undefined,
    title: i === 0 ? title : `${icon} ${sectionTitle} (fortsat ${i + 1}/${packs.length})`,
    description: i === 0 && description ? description : undefined,
    url: i === 0 ? url : undefined,
    color: colorFor(id),
    fields: pk.fields.length ? pk.fields : undefined,
    footer: i === packs.length - 1 ? { text: footerText } : undefined,
    timestamp: i === packs.length - 1 ? new Date().toISOString() : undefined,
  }));
}

const normKey = (id) => id.toUpperCase().replace(/[^A-Z0-9]/g, "_");
const secretName = (id) => "WEBHOOK_" + normKey(id);
const threadSecretName = (id) => "THREAD_" + normKey(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Udtræk evt. eksisterende thread_id fra webhook-URL'en
function parseWebhookUrl(rawUrl) {
  const u = new URL(rawUrl);
  const urlThreadId = u.searchParams.get("thread_id") || "";
  u.searchParams.delete("thread_id");
  u.searchParams.delete("wait");
  return { baseUrl: u.toString(), urlThreadId };
}

// Normaliserer state-indgang (bagudkompatibel med gamle string[]-arrays i .discord-state.json)
function getStateEntry(raw) {
  if (Array.isArray(raw)) return { ids: raw, threadId: "" };
  if (raw && typeof raw === "object") return { ids: raw.ids || [], threadId: raw.threadId || "" };
  return { ids: [], threadId: "" };
}

// Sender en besked til Discord. Hvis kanalen er et forum (kode 220001) og der mangler thread_id,
// prøver funktionen automatisk igen med thread_name for at oprette en forumpost.
async function post(baseUrl, body, { threadId = "", threadName = "", retry = true } = {}) {
  const u = new URL(baseUrl);
  u.searchParams.set("wait", "true");
  if (threadId) u.searchParams.set("thread_id", threadId);

  const payload = { ...body };
  if (!threadId && threadName) {
    payload.thread_name = clip(threadName, 100);
  }

  const res = await fetch(u.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (res.status === 429 && retry) {
    const j = await res.json().catch(() => ({}));
    await sleep(Math.ceil((j.retry_after || 1) * 1000) + 200);
    return post(baseUrl, body, { threadId, threadName, retry: false });
  }

  if (!res.ok) {
    const txt = await res.text();
    // Hvis webhooken peger på en forumkanal, kræver Discord thread_name eller thread_id (kode 220001)
    if (res.status === 400 && txt.includes("220001") && !threadId && !threadName && retry) {
      const fallbackName = body.embeds?.[0]?.title || "Opdatering";
      return post(baseUrl, body, { threadName: fallbackName, retry: false });
    }
    throw new Error(`Discord svarede ${res.status}: ${txt}`);
  }

  return res.json().catch(() => ({}));
}

// Sletter tidligere beskeder fra samme webhook (understøtter også beskeder inde i forumtråde).
async function deleteMessages(label, rawUrl, ids, threadId = "") {
  const { baseUrl, urlThreadId } = parseWebhookUrl(rawUrl);
  const activeThread = threadId || urlThreadId;

  for (const mid of ids) {
    // I en forumtråd er startbeskedens id lig med selve tråd-id'et.
    // Sletter vi startbeskeden, slettes hele tråden – så den springer vi over og genbruger tråden.
    if (activeThread && mid === activeThread) continue;

    if (DRY) {
      console.log(`[${label}] DRY RUN: ville slette besked ${mid}${activeThread ? ` i tråd ${activeThread}` : ""}`);
      continue;
    }
    try {
      const u = new URL(`${baseUrl}/messages/${mid}`);
      if (activeThread) u.searchParams.set("thread_id", activeThread);

      let res = await fetch(u.toString(), { method: "DELETE" });
      if (res.status === 429) {
        const j = await res.json().catch(() => ({}));
        await sleep(Math.ceil((j.retry_after || 1) * 1000) + 200);
        res = await fetch(u.toString(), { method: "DELETE" });
      }
      if (!res.ok && res.status !== 404) console.log(`[${label}] kunne ikke slette ${mid} (${res.status}).`);
    } catch (e) {
      console.log(`[${label}] kunne ikke slette ${mid}: ${e.message}`);
    }
    await sleep(300);
  }
}

// Returnerer { ids, threadId } for de sendte beskeder
async function sendEmbeds(label, rawUrl, embeds, { threadId = "", threadName = "" } = {}) {
  const { baseUrl, urlThreadId } = parseWebhookUrl(rawUrl);
  let activeThread = threadId || urlThreadId;
  const ids = [];

  for (let i = 0; i < embeds.length; i++) {
    const body = { username: "Håndbogen", embeds: [embeds[i]] };
    if (DRY) {
      const preview = {
        ...body,
        ...(activeThread ? { thread_id: activeThread } : threadName ? { thread_name: clip(threadName, 100) } : {}),
      };
      console.log(`[${label}] DRY RUN (${i + 1}/${embeds.length}) →`, JSON.stringify(preview, null, 2));
    } else {
      let msg;
      try {
        msg = await post(baseUrl, body, { threadId: activeThread, threadName });
      } catch (err) {
        // Hvis en gemt forumtråd er blevet slettet/arkiveret i Discord, oprettes en ny tråd automatisk
        if (activeThread && (err.message.includes("10003") || err.message.includes("50083") || err.message.includes("404"))) {
          console.log(`[${label}] gemt tråd ${activeThread} findes ikke længere – opretter ny tråd.`);
          activeThread = "";
          msg = await post(baseUrl, body, { threadName: threadName || embeds[0]?.title || label });
        } else {
          throw err;
        }
      }
      if (msg.id) ids.push(msg.id);
      // Ved oprettelse af en ny forumtråd returnerer Discord tråd-id'et i msg.channel_id
      if (!activeThread && msg.channel_id && msg.id === msg.channel_id) {
        activeThread = msg.channel_id;
      }
      if (i < embeds.length - 1) await sleep(1100); // undgå Discords rate limit
    }
  }
  console.log(`[${label}] ${embeds.length} besked(er) sendt${activeThread ? ` (tråd ${activeThread})` : ""}.`);
  return { ids, threadId: activeThread };
}

// Husker hvilke beskeder og tråde der sidst blev brugt pr. sektion (gemmes i repoet af workflowet)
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
  let title, note, lines, added = [];
  if (!o) {
    title = `🆕 Ny sektion: ${n.icon} ${n.title}`;
    note = "Ny sektion";
    lines = n.body;
  } else if (!n) {
    title = `🗑️ Sektionen "${o.title}" er fjernet`;
    note = "Sektion fjernet";
    lines = [];
  } else {
    const d = diffLines(o.lines, n.lines);
    added = d.added;
    const removed = d.removed;
    if (!added.length && !removed.length) continue; // uændret → ingen besked
    title = `${n.icon} ${n.title} er opdateret`;
    note = `Ændret: ➕ ${added.length} · ➖ ${removed.length}`;
    lines = n.body;
  }

  const url = secrets[secretName(id)] || secrets.WEBHOOK_DEFAULT;
  if (!url) {
    console.log(`[${id}] ændret, men ingen webhook (${secretName(id)}) – springes over.`);
    continue;
  }

  const prev = getStateEntry(state[id]);
  const configuredThread = secrets[threadSecretName(id)] || secrets.THREAD_DEFAULT || prev.threadId;
  const sectionLabel = `${(n || o).icon} ${(n || o).title}`;

  const embeds = buildEmbeds({
    id,
    icon: (n || o).icon,
    sectionTitle: (n || o).title,
    title,
    lines,
    added,
    note,
    url: SITE_URL ? `${SITE_URL}#${id}` : undefined,
  });

  const { ids: newIds, threadId: activeThread } = await sendEmbeds(id, url, embeds, {
    threadId: configuredThread,
    threadName: sectionLabel,
  });

  // Først når de nye er sendt, slettes de gamle (så kanalen/tråden aldrig står tom ved fejl)
  if (prev.ids.length) await deleteMessages(id, url, prev.ids, activeThread);
  state[id] = activeThread ? { ids: newIds, threadId: activeThread } : newIds;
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
      const prev = getStateEntry(state.nyeste);
      const configuredThread = secrets.THREAD_NYESTE || secrets.THREAD_DEFAULT || prev.threadId;
      const { threadId: activeThread } = await sendEmbeds("nyeste", url, [{
        title: "🆕 Nyeste opdatering",
        description: clip(added.map((l) => "▸ " + clip(l, 400).replace(/^(\d{2}\.\d{2}\.\d{4}) – /, "**$1** – ")).join("\n\n"), 4000),
        color: 0x10b981,
        url: SITE_URL || undefined,
        timestamp: new Date().toISOString(),
      }], {
        threadId: configuredThread,
        threadName: "🆕 Nyeste opdatering",
      });
      if (activeThread) {
        state.nyeste = { ids: [], threadId: activeThread };
        saveState();
      }
      sent++;
    }
  }
}

console.log(sent ? `Færdig: ${sent} sektion(er)/boks sendt.` : "Ingen ændrede sektioner med webhook.");
