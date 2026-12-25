#!/usr/bin/env node
// Rora: small jobs for an old Android phone (Termux + Node 18+). No extra packages.
//   node rora.mjs            run all jobs that are "on" in config.json, forever
//   node rora.mjs test <job> run one job once and print what it would send (psc, watch, price, morning, reminders, net, heat)
//   node rora.mjs send "hi"  send a test Telegram message
//   node rora.mjs telegram   connect your Telegram bot: paste the token, send "hi" to the bot, chat id is found and saved
// Messages go to Telegram when config.telegram has a bot token + chat id; otherwise they are only printed/logged.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const VERSION = "1.0.4";
const RORA_BASE = process.env.RORA_BASE || "https://hsk-555.github.io/rora";
const CFG_FILE = path.join(DIR, "config.json");
const EXAMPLE_CFG = path.join(DIR, "config.example.json");
const STATE_FILE = path.join(DIR, "state.json");
const LOG_FILE = path.join(DIR, "rora.log");
const MAX_LOG_BYTES = 1024 * 1024; // 1 MB

function writeAtomic(file, content, mode) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, content, mode ? { encoding: "utf8", mode } : "utf8");
  fs.renameSync(tmp, file);
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (e) {
    try { fs.copyFileSync(STATE_FILE, `${STATE_FILE}.corrupt`); } catch {}
    console.error(`Warning: state.json was corrupt (${e.message}); backed up to state.json.corrupt and starting fresh.`);
    return {};
  }
}

const cfg = JSON.parse(fs.readFileSync(fs.existsSync(CFG_FILE) ? CFG_FILE : EXAMPLE_CFG, "utf8"));
let state = loadState();
const save = () => { if (!TEST) writeAtomic(STATE_FILE, JSON.stringify(state, null, 1)); };
const UA = "Mozilla/5.0 (Linux; Android 11) Rora/1.0";
let TEST = false;
let paused = state.heatLevel === "stop";

function log(...a) {
  const line = `${new Date().toLocaleString("en-IN", { hour12: false })}  ${a.join(" ")}`;
  console.log(line);
  if (TEST) return;
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size >= MAX_LOG_BYTES) {
      fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
    }
    fs.appendFileSync(LOG_FILE, line + "\n");
  } catch {}
}

async function send(text) {
  const { token, chat } = cfg.telegram || {};
  if (TEST || !token || !chat) { log("MESSAGE (not sent" + (TEST ? ", test" : ", no Telegram set") + "):\n" + text); return; }
  // up to 4 tries (a short network blip must not lose an alert); a 4xx from Telegram (wrong token/chat) is not retried
  for (let i = 1; i <= 4; i++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(20000),
      });
      if (r.ok) { log("sent:", text.split("\n")[0]); return; }
      log("Telegram error", r.status, (await r.text()).slice(0, 200));
      if (r.status < 500 && r.status !== 429) return;
    } catch (e) { log(`Telegram failed (try ${i}/4):`, e.message); }
    if (i < 4) await new Promise((ok) => setTimeout(ok, i * 15000));
  }
  log("Telegram: gave up on this message");
}

async function get(url) {
  const r = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.text();
}

const NAMED_ENTITIES = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  rsquo: "'",
  lsquo: "'",
  ldquo: '"',
  rdquo: '"',
  ndash: "-",
  mdash: "-",
};

const clean = (s) => s
  .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
  .replace(/<[^>]+>/g, " ")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
    const code = parseInt(h, 16);
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  })
  .replace(/&#(\d+);/g, (_, d) => {
    const code = parseInt(d, 10);
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  })
  .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m)
  .replace(/\s+/g, " ")
  .trim();

function safeUrl(href, base) {
  if (!href || /^(#|javascript:|mailto:|tel:)/i.test(href.trim())) return base;
  try {
    return new URL(href.trim(), base).href;
  } catch {
    return base;
  }
}

// Items on a page: table rows if the page has a table, else link texts. Each item = { text, link }.
function items(html, base) {
  let rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => m[1]);
  if (rows.length < 3) rows = [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/gi)].map((m) => m[0]);
  return rows.map((r) => {
    const hm = r.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const href = hm ? (hm[1] ?? hm[2] ?? hm[3]) : "";
    return { text: clean(r), link: safeUrl(href, base) };
  }).filter((x) => x.text.length > 8 && !/^title\b/i.test(x.text));
}

function localDateKey(d = new Date(), tz = cfg.timezone) {
  if (tz) {
    try {
      return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
    } catch {}
  }
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, "0"), day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function localHourMin(d = new Date(), tz = cfg.timezone) {
  if (tz) {
    try {
      const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d);
      return [Number(parts.find((p) => p.type === "hour")?.value || 0), Number(parts.find((p) => p.type === "minute")?.value || 0)];
    } catch {}
  }
  return [d.getHours(), d.getMinutes()];
}

// --- jobs ---------------------------------------------------------------------------------------
async function watchPage(w, key, legacyKey) {
  const html = await get(w.url);
  const now = items(html, w.url);
  const seen = state[key] ?? (legacyKey ? state[legacyKey] : undefined);
  const fresh = seen ? now.filter((x) => !seen.includes(x.text)) : [];
  if (!TEST) {
    state[key] = now.map((x) => x.text).slice(0, 300);
    if (legacyKey && legacyKey in state) delete state[legacyKey];
    save();
  }
  if (!seen) {
    log(`${w.name}: first look, ${now.length} items${TEST ? " (test mode, not saved)" : " saved (no message the first time)"}`);
    if (TEST) log("newest:", now[0]?.text || "-");
    return;
  }
  if (!fresh.length) { log(`${w.name}: nothing new`); return; }
  await send(`🔔 ${w.name}: ${fresh.length} new\n\n` + fresh.slice(0, 5).map((x) => `• ${x.text.slice(0, 180)}\n${x.link}`).join("\n\n"));
}
const psc = () => watchPage({ name: "Kerala PSC", url: cfg.psc.url }, "psc");
const watch = async () => {
  for (const [i, w] of (cfg.watch.pages || []).entries()) {
    await watchPage(w, `watch:${w.url}`, `watch${i}`).catch((e) => log(w.name, "error:", e.message));
  }
};

async function price() {
  for (const [i, p] of (cfg.price.items || []).entries()) {
    try {
      const html = await get(p.url);
      if (/captcha|robot check|not a robot|unusual traffic/i.test(html)) { log(`${p.name}: the shop blocked the check (robot/captcha page). Try another shop or a price-tracker page.`); continue; }
      // "raw": true matches the pattern on the page's HTML (e.g. a price class); otherwise on its plain text.
      const m = (p.raw ? html : clean(html)).match(new RegExp(p.pattern || "₹\\s?([\\d,]+)"));
      if (!m) { log(`${p.name}: price not found on the page (the shop may block checks, or change "pattern")`); continue; }
      const val = Number((m[1] ?? m[0]).replace(/[^\d.]/g, "")), key = `price:${p.url}`, legacyKey = `price${i}`;
      if (!Number.isFinite(val)) { log(`${p.name}: price not found on the page (pattern matched non-number)`); continue; }
      const last = state[key] ?? state[legacyKey];
      if (!TEST) {
        state[key] = val;
        if (legacyKey in state) delete state[legacyKey];
        save();
      }
      log(`${p.name}: ₹${val.toLocaleString("en-IN")}`);
      if (val <= p.below && (last === undefined || last > p.below || val < last))
        await send(`🏷️ Price drop: ${p.name}\nNow ₹${val.toLocaleString("en-IN")} (your target ₹${p.below.toLocaleString("en-IN")})\n${p.url}`);
    } catch (e) { log(p.name, "error:", e.message); }
  }
}

async function morning() {
  const m = cfg.morning, out = [`☀️ Good morning! ${new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "short" })}`];
  try {
    const w = JSON.parse(await get(`https://api.open-meteo.com/v1/forecast?latitude=${m.lat}&longitude=${m.lon}&daily=precipitation_probability_max,temperature_2m_max&timezone=${encodeURIComponent(cfg.timezone || "Asia/Kolkata")}&forecast_days=1`));
    const rain = w.daily.precipitation_probability_max[0], hot = w.daily.temperature_2m_max[0];
    out.push(`🌦️ ${m.place}: rain chance ${rain}%${rain >= 60 ? " (take an umbrella!)" : ""}, max ${Math.round(hot)}°C`);
  } catch (e) { out.push("🌦️ weather: not available today"); log("weather error:", e.message); }
  if (m.gold) {
    try {
      // the first kit pattern matched the site's top ticker (not Kerala's rate): swap it for the Kerala table row
      const pat = !m.gold_pattern || m.gold_pattern === "22k Gold ₹ ?([\\d,]+)" ? "22K Gold /g ₹ ?([\\d,]+)" : m.gold_pattern;
      const g = clean(await get(m.gold_url)).match(new RegExp(pat));
      out.push(g ? `🪙 Gold 22K: ₹${g[1]} per gram` : "🪙 gold rate: not found on the page today");
    } catch (e) { out.push("🪙 gold rate: not available today"); log("gold error:", e.message); }
  }
  await send(out.join("\n"));
}

async function reminders() {
  const r = cfg.reminders, today = new Date(localDateKey() + "T00:00:00");
  const due = [];
  for (const it of r.items || []) {
    let d;
    if (it.date) d = new Date(it.date + "T00:00:00");
    else if (it.monthly_day) { d = new Date(today.getFullYear(), today.getMonth(), it.monthly_day); if (d < today) d.setMonth(d.getMonth() + 1); }
    if (!d) continue;
    const days = Math.round((d - today) / 864e5);
    if (days === 0) due.push(`❗ TODAY: ${it.text}`);
    else if (days > 0 && days <= (r.days_before ?? 2)) due.push(`⏰ In ${days} day${days > 1 ? "s" : ""}: ${it.text}`);
  }
  if (due.length) await send("📋 Reminders\n" + due.join("\n")); else log("reminders: nothing due");
}

function online() {
  const try1 = (host, port) => new Promise((ok) => {
    const s = net.connect({ host, port, timeout: 5000 }, () => { s.destroy(); ok(true); });
    s.on("error", () => ok(false)); s.on("timeout", () => { s.destroy(); ok(false); });
  });
  return Promise.all([try1("1.1.1.1", 443), try1("8.8.8.8", 53)]).then((r) => r.some(Boolean));
}
async function netJob() {
  const up = await online(), t = new Date();
  if (TEST) { log("internet:", up ? "UP" : "DOWN"); return; }
  if (!up && !state.netDownSince) { state.netDownSince = t.toISOString(); save(); log("internet DOWN"); }
  if (up && state.netDownSince) {
    const from = new Date(state.netDownSince), mins = Math.round((t - from) / 60000);
    delete state.netDownSince; save();
    const f = (d) => d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
    log(`internet back after ${mins} min`);
    if (mins >= (cfg.net.min_minutes ?? 2)) await send(`📶 Home internet was down ${f(from)} – ${f(t)} (${mins} min)`);
  }
}

function battery() {
  return new Promise((ok) => execFile("termux-battery-status", { timeout: 30000 }, (err, out) => {
    if (err) return ok(null);
    try { ok(JSON.parse(out)); } catch { ok(null); }
  }));
}
async function heat() {
  const h = cfg.heat, b = await battery();
  if (!b) { log("heat guard: can't read the battery (install the Termux:API app + 'pkg install termux-api', open the app once)"); return; }
  const t = b.temperature, bad = /OVERHEAT|DEAD|OVER_VOLTAGE|UNSPECIFIED_FAILURE/.test(b.health);
  log(`battery ${t}°C ${b.health} ${b.percentage}% ${b.status}`);
  if (TEST) return;
  state.battery = { temp: t, health: b.health, pct: b.percentage, at: new Date().toISOString() }; save();
  const level = bad || t >= h.stop ? "stop" : t >= h.pause ? "pause" : t >= h.warn ? "warn" : "ok";
  if (level === state.heatLevel) return;
  state.heatLevel = level; save();
  if (level === "ok") { if (paused) { paused = false; await send(`✅ Phone cooled down (${t}°C). Jobs running again.`); } return; }
  if (level === "warn") await send(`🌡️ Phone is getting warm: ${t}°C. Keep it somewhere airy, out of the sun, case off.`);
  if (level === "pause" || level === "stop") {
    for (const p of h.heavy || []) execFile("pkill", ["-x", p], () => {});
    if (level === "pause") await send(`🔥 Phone is hot: ${t}°C. Heavy jobs (${(h.heavy || []).join(", ") || "none"}) stopped.`);
    else { paused = true; await send(`🛑 Phone too hot (${t}°C, battery ${b.health}). All jobs paused. Unplug it and check the phone. If the battery looks swollen, stop using it.`); }
  }
}

const JOBS = { psc, watch, price, morning, reminders, net: netJob, heat, update: checkUpdate };
const JOBS_DIR = path.join(DIR, "jobs");
const EXTRA_JOBS = [];

if (fs.existsSync(JOBS_DIR)) {
  for (const file of fs.readdirSync(JOBS_DIR).sort()) {
    if (!file.endsWith(".mjs")) continue;
    const fallbackName = file.slice(0, -4);
    try {
      const mod = await import(new URL(`jobs/${encodeURIComponent(file)}`, import.meta.url).href);
      const name = mod.name || fallbackName;
      if (typeof mod.run !== "function") { log(`job ${file}: skipped (missing export async function run)`); continue; }
      const ctx = { cfg, get jobCfg() { return cfg[name] || {}; }, state, save, send, get, clean, log, TEST };
      JOBS[name] = () => mod.run(ctx);
      EXTRA_JOBS.push({ name, schedule: mod.schedule || { type: "every", min: 60 } });
    } catch (e) {
      log(`job ${file}: failed to load (${e.message})`);
    }
  }
}

// --- runner -------------------------------------------------------------------------------------
async function run(name) {
  if (paused && name !== "heat") return;
  try { await JOBS[name](); } catch (e) { log(name, "error:", e.message); }
}
const [cmd, arg] = process.argv.slice(2);
if (cmd === "test") {
  TEST = true;
  if (!JOBS[arg]) { console.log("jobs:", Object.keys(JOBS).join(", ")); process.exit(1); }
  await run(arg);
} else if (cmd === "telegram") {
  const api = async (token, method, q = "") => {
    for (let i = 1; i <= 3; i++) {
      try { return await (await fetch(`https://api.telegram.org/bot${token}/${method}${q}`, { signal: AbortSignal.timeout(40000) })).json(); }
      catch (e) { if (i === 3) throw e; await new Promise((ok) => setTimeout(ok, 5000)); }
    }
  };
  let token = (arg || "").trim();
  if (!token && !process.stdin.isTTY) token = fs.readFileSync(0, "utf8").trim(); // piped in
  if (!token) {
    const rl = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout });
    token = (await rl.question("Paste your bot token from @BotFather (long-press → Paste), then Enter:\n> ")).trim();
    rl.close();
  }
  if (!/^\d+:[\w-]{30,}$/.test(token)) { console.log("✗ That doesn't look like a bot token (it looks like 1234567890:AAH...). Copy it again from @BotFather."); process.exit(1); }
  let me;
  try { me = await api(token, "getMe"); } catch (e) { console.log("✗ Can't reach Telegram:", e.message, "\n  Check the internet and try again."); process.exit(1); }
  if (!me.ok) { console.log("✗ Telegram says this token is wrong or revoked. Copy it again from @BotFather (or /token there)."); process.exit(1); }
  console.log(`✓ Bot found: @${me.result.username}\n\nNow in Telegram open  https://t.me/${me.result.username}  → tap START → send  hi\nWaiting for your message (up to 3 minutes)…`);
  let chat = null; const until = Date.now() + 180000;
  while (!chat && Date.now() < until) {
    let u; try { u = await api(token, "getUpdates", "?timeout=25"); } catch { continue; }
    if (u && !u.ok && u.error_code === 409) { console.log("✗ This bot is already connected to a webhook/other program. Make a new bot in @BotFather for Rora."); process.exit(1); }
    const msgs = (u?.result || []).map((x) => x.message).filter((m) => m?.chat?.type === "private");
    if (msgs.length) chat = msgs[msgs.length - 1].chat;
  }
  if (!chat) { console.log("✗ No message came in 3 minutes. Send  hi  to your bot, then run  rora telegram  again."); process.exit(1); }
  cfg.telegram = { token, chat: String(chat.id) };
  writeAtomic(CFG_FILE, JSON.stringify(cfg, null, 2) + "\n", 0o600);
  console.log(`✓ Got your chat (${chat.first_name || "you"}). Saved in config.json.`);
  await send("✅ Rora is connected! Alerts will come here.");
  console.log("✓ Test message sent. Check Telegram.");
} else if (cmd === "send") {
  await send(arg || "Hello from Rora 👋");
} else {
  const j = cfg;
  const activeBuiltIn = ["psc", "watch", "price", "morning", "reminders", "net", "heat"].filter((k) => j[k]?.on);
  const activeExtra = EXTRA_JOBS.filter((x) => j[x.name]?.on !== false).map((x) => x.name);
  log("Rora started. Jobs:", [...activeBuiltIn, ...activeExtra].join(", ") || "none");
  if (paused) log("heat guard: still paused from previous overheat state until phone cools down.");
  const every = (name, min) => { run(name); setInterval(() => run(name), min * 60000); };
  const daily = (name, hhmm) => setInterval(() => {
    const n = new Date(), key = "daily_" + name, today = localDateKey(n);
    const [h, m] = hhmm.split(":").map(Number);
    const [nh, nm] = localHourMin(n);
    if (state[key] !== today && (nh > h || (nh === h && nm >= m))) { state[key] = today; save(); run(name); }
  }, 30000);
  if (j.psc?.on) every("psc", j.psc.every_min || 30);
  if (j.watch?.on) every("watch", j.watch.every_min || 60);
  if (j.price?.on) every("price", j.price.every_min || 60);
  if (j.morning?.on) daily("morning", j.morning.time || "07:00");
  if (j.reminders?.on) daily("reminders", j.reminders.time || "09:00");
  if (j.net?.on) every("net", (j.net.every_sec || 60) / 60);
  if (j.heat?.on) every("heat", j.heat.every_min || 5);
  for (const x of EXTRA_JOBS) {
    const jc = j[x.name];
    if (jc?.on === false) continue;
    const type = jc?.time ? "daily" : x.schedule.type;
    if (type === "daily") daily(x.name, jc?.time || x.schedule.time || "08:00");
    else every(x.name, jc?.every_min || x.schedule.min || 60);
  }
  if (j.update?.on !== false) every("update", j.update?.every_min || 15);
  if (j.telegram?.token && j.telegram?.chat) startTelegramPolling();
}

async function checkUpdate() {
  const res = await fetch(`${RORA_BASE}/version.json?t=${Date.now()}`, {
    headers: { "user-agent": UA },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return false;
  const remote = await res.json();
  if (!remote?.version || remote.version === VERSION) return false;

  await send(`Updating....(${remote.version})`);
  log(`Updating from ${VERSION} to ${remote.version}...`);

  for (const f of ["rora.mjs", "movies.mjs", "rora.sh", "config.example.json"]) {
    const r = await fetch(`${RORA_BASE}/${f}?t=${Date.now()}`, {
      headers: { "user-agent": UA },
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) throw new Error(`Failed to download ${f}: HTTP ${r.status}`);
    writeAtomic(path.join(DIR, f), await r.text(), f.endsWith(".sh") || f.endsWith(".mjs") ? 0o755 : undefined);
  }

  const { spawn } = await import("node:child_process");
  spawn("bash", [path.join(DIR, "rora.sh"), "restart"], { detached: true, stdio: "ignore" }).unref();
  return true;
}

function getLocalIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family === "IPv4" && !iface.internal) return iface.address;
    }
  }
  return null;
}

async function handleTelegramCommand(text) {
  const parts = text.trim().split(/\s+/);
  const cmd = parts[0].split("@")[0].toLowerCase();
  const arg = parts[1];

  if (cmd === "/start" || cmd === "/help") {
    const jobList = Object.keys(JOBS).join(", ");
    return send(
      `🤖 Rora v${VERSION} commands:\n` +
      "/status — server & battery status\n" +
      "/heat — live battery temp & health\n" +
      "/net — check internet\n" +
      "/ip — phone IP & movies URL\n" +
      "/logs [n] — recent log lines\n" +
      "/config — show enabled/disabled jobs\n" +
      "/enable <job> | /disable <job> — toggle a job\n" +
      "/restart — restart Rora\n" +
      "/update — check for GitHub updates now\n" +
      `/run <job> — run a job now (${jobList})\n` +
      "Shortcuts: /morning, /reminders, /psc, /watch, /price"
    );
  }
  if (cmd === "/restart") {
    await send("🔄 Restarting Rora…");
    const { spawn } = await import("node:child_process");
    spawn("bash", [path.join(DIR, "rora.sh"), "restart"], { detached: true, stdio: "ignore" }).unref();
    return;
  }
  if (cmd === "/config") {
    const lines = Object.keys(JOBS).filter((k) => k !== "update").map((k) => {
      const on = cfg[k]?.on !== false && (cfg[k]?.on === true || EXTRA_JOBS.some((x) => x.name === k));
      return `${on ? "🟢" : "⚪"} ${k}`;
    });
    return send(`⚙️ Jobs config:\n${lines.join("\n")}\n\nUse /enable <job> or /disable <job>`);
  }
  if (cmd === "/enable" || cmd === "/disable") {
    const target = arg?.toLowerCase();
    if (!target || !JOBS[target] || target === "update") return send(`❓ Specify a job: ${Object.keys(JOBS).filter((k) => k !== "update").join(", ")}`);
    const on = cmd === "/enable";
    cfg[target] = { ...(cfg[target] || {}), on };
    writeAtomic(CFG_FILE, JSON.stringify(cfg, null, 2) + "\n", 0o600);
    await send(`${on ? "🟢 Enabled" : "⚪ Disabled"} ${target}. Restarting Rora…`);
    const { spawn } = await import("node:child_process");
    spawn("bash", [path.join(DIR, "rora.sh"), "restart"], { detached: true, stdio: "ignore" }).unref();
    return;
  }
  if (cmd === "/update") {
    await send("🔍 Checking for updates…");
    if (!await checkUpdate()) return send(`✅ Already on latest version (${VERSION}).`);
    return;
  }
  if (cmd === "/status") {
    const b = await battery();
    const bat = b ? `${b.temperature}°C, ${b.health}, ${b.percentage}% (${b.status})` : "unavailable";
    const upMin = Math.round(process.uptime() / 60);
    return send(`📊 Rora status\n• Uptime: ${upMin} min\n• Paused: ${paused ? "YES (overheat)" : "no"}\n• Battery: ${bat}\n• Jobs: ${Object.keys(JOBS).join(", ")}`);
  }
  if (cmd === "/heat") {
    const b = await battery();
    return send(b ? `🌡️ Battery: ${b.temperature}°C, ${b.health}, ${b.percentage}% (${b.status})` : "🌡️ Can't read battery (Termux:API needed)");
  }
  if (cmd === "/net") {
    const up = await online();
    return send(`📶 Internet is ${up ? "UP" : "DOWN"}`);
  }
  if (cmd === "/ip") {
    const ip = getLocalIp();
    return send(ip ? `🎬 Movies page: http://${ip}:8090` : "🌐 No Wi-Fi IP found");
  }
  if (cmd === "/logs") {
    const n = Math.min(40, Math.max(1, Number(arg) || 15));
    if (!fs.existsSync(LOG_FILE)) return send("📄 No logs yet.");
    const lines = fs.readFileSync(LOG_FILE, "utf8").trim().split("\n").slice(-n).join("\n");
    return send(`📄 Last ${n} log lines:\n\n${lines.slice(-3500)}`);
  }
  if (cmd === "/run" || cmd === "/test") {
    const target = arg?.toLowerCase();
    if (!target || !JOBS[target]) return send(`❓ Unknown job. Available: ${Object.keys(JOBS).join(", ")}`);
    await send(`▶ Running ${target}…`);
    await run(target);
    return send(`✅ ${target} finished.`);
  }
  const short = cmd.slice(1);
  if (JOBS[short]) {
    await send(`▶ Running ${short}…`);
    await run(short);
    return send(`✅ ${short} finished.`);
  }
}

async function startTelegramPolling() {
  const { token, chat } = cfg.telegram;
  let offset = 0;
  log("Telegram command listener started.");
  while (true) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${token}/getUpdates?timeout=25&offset=${offset}`, {
        signal: AbortSignal.timeout(35000),
      });
      const u = await r.json();
      if (!u.ok) {
        if (u.error_code === 409) { log("Telegram polling stopped: 409 conflict (another instance running)."); return; }
        await new Promise((ok) => setTimeout(ok, 5000));
        continue;
      }
      for (const upd of u.result || []) {
        offset = upd.update_id + 1;
        const msg = upd.message;
        if (!msg?.text || String(msg.chat?.id) !== String(chat)) continue;
        if (msg.text.startsWith("/")) {
          await handleTelegramCommand(msg.text).catch((e) => log("tg cmd error:", e.message));
        }
      }
    } catch {
      await new Promise((ok) => setTimeout(ok, 5000));
    }
  }
}
