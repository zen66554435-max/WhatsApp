const express = require("express");
const session = require("express-session");
const QRCode = require("qrcode");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { promisify } = require("util");
const { execFile } = require("child_process");
const execFileAsync = promisify(execFile);
const { Client, LocalAuth } = require("whatsapp-web.js");

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "20kb" }));
app.use(session({
  name: "zero_day_admin",
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, secure: "auto", sameSite: "strict", maxAge: 8 * 60 * 60 * 1000 }
}));

let clientState = "starting";
let latestQr = null;
let latestQrData = null;
let lastEvent = "تهيئة الخدمة";
let lastEventAt = new Date().toISOString();
let reconnecting = false;
const warnings = new Map();
const recentMessages = new Map();
const linkFilter = new Map();
const welcomeEnabled = new Map();
const antiSpamEnabled = new Map();
const botSettings = { morningEnabled: true, eveningEnabled: true, morningTime: "08:00", eveningTime: "20:00", morningMessage: "صباح الخير 🌤️\nنتمنى لكم يوماً مليئاً بالإنجازات — ZERO DAY", eveningMessage: "مساء الخير 🌙\nشكراً لوجودكم معنا — ZERO DAY", keywordReplies: [{ keyword: "السلام عليكم", reply: "وعليكم السلام ورحمة الله وبركاته 🌹" }, { keyword: "صباح الخير", reply: "صباح النور والسعادة ☀️" }] };
const sentScheduleKeys = new Set();
const loginAttempts = new Map();

function event(message) {
  lastEvent = message;
  lastEventAt = new Date().toISOString();
  console.log("[ZERO DAY]", message);
}
function authenticated(req) { return Boolean(req.session && req.session.admin === true); }
function requireAuth(req, res, next) {
  if (!authenticated(req)) return res.status(401).json({ error: "يلزم تسجيل الدخول" });
  next();
}
function safeEqual(a, b) {
  const crypto = require("crypto");
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

app.get("/health", (_req, res) => res.status(200).json({ ok: true, service: "ZERO-DAY-WHATSAPP", whatsapp: clientState }));
app.get("/login", (_req, res) => res.sendFile(__dirname + "/public/login.html"));
app.get("/", (req, res) => res.redirect(authenticated(req) ? "/panel" : "/login"));
app.get("/panel", (req, res) => {
  if (!authenticated(req)) return res.redirect("/login");
  res.sendFile(__dirname + "/public/panel.html");
});
app.post("/api/login", (req, res) => {
  const ip = req.ip || "unknown";
  const now = Date.now();
  const record = loginAttempts.get(ip) || { count: 0, until: 0 };
  if (record.until > now) return res.status(429).json({ error: "محاولات كثيرة. انتظر قليلاً." });
  if (!process.env.DASHBOARD_PASSWORD || !process.env.SESSION_SECRET) {
    return res.status(503).json({ error: "إعداد كلمة المرور غير مكتمل." });
  }
  if (!safeEqual(req.body?.password, process.env.DASHBOARD_PASSWORD)) {
    record.count += 1;
    if (record.count >= 6) { record.count = 0; record.until = now + 10 * 60 * 1000; }
    loginAttempts.set(ip, record);
    return res.status(401).json({ error: "كلمة المرور غير صحيحة." });
  }
  loginAttempts.delete(ip);
  req.session.regenerate(err => {
    if (err) return res.status(500).json({ error: "تعذر إنشاء الجلسة." });
    req.session.admin = true;
    req.session.save(() => res.json({ ok: true }));
  });
});
app.post("/api/logout", requireAuth, (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.get("/api/status", requireAuth, async (_req, res) => {
  let groups = [];
  if (clientState === "ready") {
    try {
      const chats = await client.getChats();
      groups = chats.filter(c => c.isGroup).map(c => ({
        id: c.id._serialized,
        name: c.name,
        participants: c.participants?.length || 0,
        linksBlocked: linkFilter.get(c.id._serialized) !== false,
        welcome: welcomeEnabled.get(c.id._serialized) !== false,
        antiSpam: antiSpamEnabled.get(c.id._serialized) !== false
      }));
    } catch (e) { event("تعذر جلب المجموعات: " + e.message); }
  }
  res.json({
    state: clientState,
    connected: clientState === "ready",
    qrAvailable: Boolean(latestQrData),
    lastEvent,
    lastEventAt,
    groups,
    uptime: Math.floor(process.uptime())
  });
});
app.get("/api/qr", requireAuth, (_req, res) => {
  if (clientState === "ready") return res.json({ connected: true, image: null });
  res.json({ connected: false, image: latestQrData });
});
app.post("/api/group-setting", requireAuth, async (req, res) => {
  if (clientState !== "ready") return res.status(409).json({ error: "واتساب غير متصل" });
  const { id, setting, value } = req.body || {};
  if (!id || !["linksBlocked", "welcome", "antiSpam"].includes(setting) || typeof value !== "boolean") {
    return res.status(400).json({ error: "إعداد غير صالح" });
  }
  const chat = await client.getChatById(id).catch(() => null);
  if (!chat?.isGroup) return res.status(404).json({ error: "المجموعة غير موجودة" });
  const store = setting === "linksBlocked" ? linkFilter : setting === "welcome" ? welcomeEnabled : antiSpamEnabled;
  store.set(id, value);
  event("تغيير إعداد مجموعة: " + chat.name);
  res.json({ ok: true });
});

app.get("/api/bot-settings", requireAuth, (_req, res) => res.json(botSettings));
app.post("/api/bot-settings", requireAuth, (req, res) => {
  const body = req.body || {};
  const timeOk = v => typeof v === "string" && /^([01]\\d|2[0-3]):[0-5]\\d$/.test(v);
  if (typeof body.morningEnabled !== "boolean" || typeof body.eveningEnabled !== "boolean" ||
      !timeOk(body.morningTime) || !timeOk(body.eveningTime) ||
      typeof body.morningMessage !== "string" || body.morningMessage.length > 1000 ||
      typeof body.eveningMessage !== "string" || body.eveningMessage.length > 1000 ||
      !Array.isArray(body.keywordReplies) || body.keywordReplies.length > 30 ||
      body.keywordReplies.some(x => !x || typeof x.keyword !== "string" || !x.keyword.trim() || x.keyword.length > 80 || typeof x.reply !== "string" || x.reply.length > 500)) {
    return res.status(400).json({ error: "تحقق من الأوقات والرسائل والكلمات؛ الحد الأقصى 30 قاعدة." });
  }
  Object.assign(botSettings, {
    morningEnabled: body.morningEnabled, eveningEnabled: body.eveningEnabled,
    morningTime: body.morningTime, eveningTime: body.eveningTime,
    morningMessage: body.morningMessage, eveningMessage: body.eveningMessage,
    keywordReplies: body.keywordReplies
  });
  event("تم حفظ إعدادات البوت");
  res.json({ ok: true, settings: botSettings, persistence: "memory" });
});
app.post("/api/reconnect", requireAuth, async (_req, res) => {
  if (reconnecting) return res.status(409).json({ error: "إعادة الاتصال جارية بالفعل" });
  reconnecting = true;
  res.json({ ok: true, message: "بدأت إعادة الاتصال" });
  try {
    await client.destroy().catch(() => {});
    latestQr = null; latestQrData = null;
    clientState = "reconnecting";
    await client.initialize();
  } catch (e) { clientState = "initialization_failed"; event("فشل الاتصال: " + e.message); }
  finally { reconnecting = false; }
});
app.post("/api/disconnect", requireAuth, async (_req, res) => {
  await client.destroy().catch(() => {});
  latestQr = null; latestQrData = null; clientState = "disconnected";
  event("تم فصل واتساب من لوحة التحكم");
  res.json({ ok: true });
});

const PORT = Number(process.env.PORT || 10000);
app.listen(PORT, "0.0.0.0", () => console.log("Dashboard server listening on " + PORT));

const client = new Client({
  authStrategy: new LocalAuth({ clientId: "zero-day-main", dataPath: "/app/.wwebjs_auth" }),
  authTimeoutMs: 120000,
  qrMaxRetries: 0,
  puppeteer: {
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || "/usr/bin/chromium",
    headless: true,
    timeout: 120000,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-features=site-per-process"
    ]
  }
});

const isLink = text => /https?:\/\/|www\.|chat\.whatsapp\.com\//i.test(text || "");
const keyFor = (chatId, author) => chatId + ":" + author;

async function inspectWithModeration(inputs) {
  if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY غير مضبوط");
  const response = await fetch("https://api.openai.com/v1/moderations", {
    method: "POST",
    headers: { "Authorization": "Bearer " + process.env.OPENAI_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "omni-moderation-latest", input: inputs }),
    signal: AbortSignal.timeout(25000)
  });
  if (!response.ok) throw new Error("Moderation API HTTP " + response.status);
  const data = await response.json();
  if (!data.results?.length) throw new Error("Moderation API returned no result");
  return data.results;
}
async function inspectMediaMessage(msg) {
  if (!process.env.OPENAI_API_KEY) return { status: "disabled", reason: "OPENAI_API_KEY غير مضبوط" };
  const media = await msg.downloadMedia();
  if (!media?.data || !media.mimetype) return { status: "skipped", reason: "تعذر تنزيل الوسائط" };
  const mime = media.mimetype.toLowerCase();
  const isVideo = mime.startsWith("video/");
  if (!isVideo && !mime.startsWith("image/")) return { status: "skipped", reason: "نوع الوسائط غير مدعوم" };
  const raw = Buffer.from(media.data, "base64");
  if (!raw.length || raw.length > 45 * 1024 * 1024) return { status: "skipped", reason: "حجم الوسائط خارج حد الفحص" };
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "zd-moderation-"));
  try {
    const source = path.join(dir, isVideo ? "source.mp4" : "source.bin");
    await fs.promises.writeFile(source, raw);
    const frames = [];
    if (isVideo) {
      for (let i = 0; i < 3; i++) {
        const output = path.join(dir, "frame-" + i + ".jpg");
        await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-ss", String(i * 3), "-i", source, "-frames:v", "1", "-vf", "scale=640:-1", "-q:v", "6", "-y", output], { timeout: 15000 }).catch(() => {});
        try { const b = await fs.promises.readFile(output); if (b.length && b.length <= 19 * 1024 * 1024) frames.push("data:image/jpeg;base64," + b.toString("base64")); } catch {}
      }
    } else {
      const output = path.join(dir, "image.jpg");
      await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", source, "-frames:v", "1", "-vf", "scale=1200:1200:force_original_aspect_ratio=decrease", "-q:v", "6", "-y", output], { timeout: 15000 });
      const b = await fs.promises.readFile(output);
      if (b.length && b.length <= 19 * 1024 * 1024) frames.push("data:image/jpeg;base64," + b.toString("base64"));
    }
    if (!frames.length) return { status: "skipped", reason: "تعذر استخراج صورة للفحص" };
    const results = await inspectWithModeration(frames.map(url => ({ type: "image_url", image_url: { url } })));
    const flagged = results.some(r => {
      const c = r.categories || {};
      return Boolean(c.sexual || c["violence/graphic"] || c.hate || c["hate/threatening"]);
    });
    return { status: flagged ? "flagged" : "clear", categories: results.map(r => r.categories || {}) };
  } finally { await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

async function isGroupAdmin(chat, senderId) {
  const participant = chat.participants?.find(p => p.id?._serialized === senderId);
  return Boolean(participant?.isAdmin || participant?.isSuperAdmin);
}
async function sendHelp(chat) {
  await chat.sendMessage(
    "🤖 *ZERO DAY — أوامر الإدارة*\n" +
    "!help — عرض الأوامر\n!links on/off — منع الروابط\n" +
    "!warn @عضو — إنذار\n!clearwarn @عضو — تصفير الإنذارات\n!kick @عضو — إزالة عضو\n"
  );
}

client.on("loading_screen", (percent, message) => event("تحميل واتساب: " + percent + "% " + (message || "")));
client.on("change_state", state => event("تغيرت حالة WhatsApp Web: " + state));
client.on("qr", async qr => {
  clientState = "waiting_for_qr";
  latestQr = qr;
  try { latestQrData = await QRCode.toDataURL(qr, { width: 320, margin: 2, errorCorrectionLevel: "M" }); }
  catch (e) { latestQrData = null; event("تعذر إنشاء QR: " + e.message); }
  event("رمز الربط جاهز — امسحه من الأجهزة المرتبطة");
});
client.on("authenticated", () => { clientState = "authenticated"; latestQr = null; latestQrData = null; event("تم التحقق من حساب واتساب"); });
client.on("auth_failure", message => { clientState = "auth_failure"; event("فشل المصادقة: " + message); });
client.on("ready", () => { clientState = "ready"; latestQr = null; latestQrData = null; event("واتساب متصل وجاهز"); });
client.on("disconnected", reason => { clientState = "disconnected"; event("انقطع واتساب: " + reason); });

async function sendScheduledMessages() {
  if (clientState !== "ready") return;
  const chats = await client.getChats().catch(() => []);
  const groups = chats.filter(c => c.isGroup);
  const now = new Date();
  const hhmm = now.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: process.env.BOT_TIMEZONE || "Europe/Istanbul" });
  const day = now.toLocaleDateString("en-CA", { timeZone: process.env.BOT_TIMEZONE || "Europe/Istanbul" });
  for (const [kind, enabled, time, message] of [
    ["morning", botSettings.morningEnabled, botSettings.morningTime, botSettings.morningMessage],
    ["evening", botSettings.eveningEnabled, botSettings.eveningTime, botSettings.eveningMessage]
  ]) {
    const key = day + ":" + kind;
    if (!enabled || hhmm !== time || sentScheduleKeys.has(key)) continue;
    for (const chat of groups) await chat.sendMessage(message).catch(err => event("تعذر إرسال رسالة " + kind + " إلى " + chat.name + ": " + err.message));
    sentScheduleKeys.add(key);
    event("تم إرسال رسالة " + (kind === "morning" ? "الصباح" : "المساء") + " للمجموعات");
  }
}
setInterval(() => sendScheduledMessages().catch(e => event("خطأ في جدولة الرسائل: " + e.message)), 30000);

client.on("group_join", async notification => {
  try {
    const chat = await notification.getChat();
    if (welcomeEnabled.get(chat.id._serialized) === false) return;
    const contact = await notification.getContact();
    await chat.sendMessage("أهلاً وسهلاً " + (contact.pushname || "بك") + " 👋\nنورت المجموعة — ZERO DAY");
  } catch (error) { event("تعذر إرسال الترحيب: " + error.message); }
});
client.on("message", async msg => {
  try {
    if (msg.fromMe || !msg.from.endsWith("@g.us")) return;
    const chat = await msg.getChat();
    const senderId = msg.author || msg.from;
    const body = (msg.body || "").trim();
    const admin = await isGroupAdmin(chat, senderId);
    const now = Date.now();
    const rateKey = keyFor(msg.from, senderId);
    const timestamps = (recentMessages.get(rateKey) || []).filter(t => now - t < 10000);
    timestamps.push(now); recentMessages.set(rateKey, timestamps);
    if (!admin && antiSpamEnabled.get(msg.from) !== false && timestamps.length > 7) {
      await msg.delete(true).catch(() => {});
      await chat.sendMessage("⚠️ يرجى عدم الإغراق بالرسائل.");
      return;
    }
    if (!admin && linkFilter.get(msg.from) !== false && isLink(body)) {
      await msg.delete(true).catch(() => {});
      await chat.sendMessage("🚫 نشر الروابط غير مسموح في هذه المجموعة.");
      return;
    }
    if (body && !admin) {
      const matched = botSettings.keywordReplies.find(rule => body.toLocaleLowerCase().includes(rule.keyword.toLocaleLowerCase()));
      if (matched) await chat.sendMessage(matched.reply).catch(() => {});
    }
    if (msg.hasMedia) {
      try {
        const result = await inspectMediaMessage(msg);
        if (result.status === "flagged") {
          await msg.delete(true).catch(() => {});
          event("حذف وسائط مخالفة في مجموعة " + chat.name + " — " + JSON.stringify(result.categories));
          await chat.sendMessage("🚫 تم حذف وسائط مخالفة وفق فحص المحتوى.");
        } else if (result.status === "disabled") {
          event("فحص الوسائط غير مفعّل: أضف OPENAI_API_KEY إلى إعدادات الخدمة.");
        } else if (result.status === "skipped") {
          event("تم تجاوز فحص الوسائط: " + result.reason);
        }
      } catch (scanError) {
        event("فشل فحص الوسائط ولم يتم حذفها: " + scanError.message);
      }
    }
  } catch (error) { event("خطأ في معالجة رسالة: " + error.message); }
});
process.on("unhandledRejection", error => console.error("Unhandled rejection:", error));
process.on("uncaughtException", error => { console.error("Uncaught exception:", error); process.exit(1); });
client.initialize().catch(error => {
  clientState = "initialization_failed";
  event("تعذر تشغيل واتساب: " + (error && error.stack ? error.stack : String(error)));
});
