const express = require("express");
const session = require("express-session");
const QRCode = require("qrcode");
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
    if (!body.startsWith("!")) return;
    const [command, ...args] = body.split(/\s+/);
    if (command === "!help") return sendHelp(chat);
    if (command === "!links" && admin) {
      const setting = args[0]?.toLowerCase();
      if (setting === "on" || setting === "off") {
        linkFilter.set(msg.from, setting === "on");
        return chat.sendMessage("تم " + (setting === "on" ? "تفعيل" : "إيقاف") + " منع الروابط.");
      }
      return chat.sendMessage("استخدم: !links on أو !links off");
    }
    const mentioned = msg.mentionedIds || [];
    if (["!warn", "!clearwarn", "!kick"].includes(command)) {
      if (!admin) return chat.sendMessage("هذا الأمر مخصص لمشرفي المجموعة.");
      if (!mentioned.length) return chat.sendMessage("منشن العضو أولاً ثم أعد الأمر.");
      for (const target of mentioned) {
        if (await isGroupAdmin(chat, target)) { await chat.sendMessage("لا يمكن تطبيق الإجراء على مشرف."); continue; }
        const warningKey = keyFor(msg.from, target);
        if (command === "!warn") {
          const count = (warnings.get(warningKey) || 0) + 1; warnings.set(warningKey, count);
          await chat.sendMessage("⚠️ تم تسجيل إنذار. العدد: " + count);
        } else if (command === "!clearwarn") {
          warnings.delete(warningKey); await chat.sendMessage("تم تصفير الإنذارات.");
        } else {
          try { await chat.removeParticipants([target]); await chat.sendMessage("تمت إزالة العضو."); }
          catch { await chat.sendMessage("تعذرت الإزالة. امنح البوت صلاحية مشرف."); }
        }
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
