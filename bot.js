const express = require("express");
const qrcode = require("qrcode-terminal");
const { Client, LocalAuth } = require("whatsapp-web.js");

const app = express();
app.get("/", (_req, res) => res.status(200).send("ZERO DAY WhatsApp bot is starting."));
app.get("/health", (_req, res) => res.status(200).json({
  ok: true,
  service: "ZERO-DAY-WHATSAPP",
  whatsapp: clientState
}));
const PORT = Number(process.env.PORT || 10000);
app.listen(PORT, "0.0.0.0", () => console.log(`Health server listening on ${PORT}`));

let clientState = "starting";
const warnings = new Map();
const recentMessages = new Map();
const linkFilter = new Map();

const client = new Client({
  authStrategy: new LocalAuth({ clientId: "zero-day-main", dataPath: "/app/.wwebjs_auth" }),
  puppeteer: {
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || "/usr/bin/chromium",
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--no-zygote",
      "--single-process"
    ]
  }
});

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const isLink = text => /https?:\/\/|www\.|chat\.whatsapp\.com\//i.test(text || "");
const keyFor = (chatId, author) => `${chatId}:${author}`;

async function isGroupAdmin(chat, senderId) {
  const participant = chat.participants?.find(p => p.id?._serialized === senderId);
  return Boolean(participant?.isAdmin || participant?.isSuperAdmin);
}

async function sendHelp(chat) {
  await chat.sendMessage(
    "🤖 *ZERO DAY — أوامر الإدارة*\n" +
    "!help — عرض الأوامر\n" +
    "!links on/off — تشغيل أو إيقاف منع الروابط\n" +
    "!warn @عضو — تسجيل إنذار\n" +
    "!clearwarn @عضو — تصفير الإنذارات\n" +
    "!kick @عضو — إزالة عضو (للمشرفين فقط)\n\n" +
    "ملاحظة: البوت يحتاج صلاحية مشرف لتنفيذ الحذف والإزالة."
  );
}

client.on("qr", qr => {
  clientState = "waiting_for_qr";
  console.log("\n=== ZERO DAY WHATSAPP QR — SCAN USING LINKED DEVICES ===\n");
  qrcode.generate(qr, { small: true });
  console.log("\nافتح واتساب > الأجهزة المرتبطة > ربط جهاز. لا تشارك هذا الرمز مع أحد.\n");
});

client.on("authenticated", () => {
  clientState = "authenticated";
  console.log("WhatsApp authenticated.");
});
client.on("auth_failure", message => {
  clientState = "auth_failure";
  console.error("WhatsApp authentication failed:", message);
});
client.on("ready", () => {
  clientState = "ready";
  console.log("ZERO DAY WhatsApp bot is ready.");
});
client.on("disconnected", reason => {
  clientState = "disconnected";
  console.warn("WhatsApp disconnected:", reason);
});

client.on("group_join", async notification => {
  try {
    const chat = await notification.getChat();
    const contact = await notification.getContact();
    await chat.sendMessage(`أهلاً وسهلاً ${contact.pushname || "بك"} 👋\nنورت المجموعة — ZERO DAY`);
  } catch (error) {
    console.error("Welcome message failed:", error.message);
  }
});

client.on("message", async msg => {
  try {
    if (msg.fromMe || !msg.from.endsWith("@g.us")) return;
    const chat = await msg.getChat();
    const senderId = msg.author || msg.from;
    const body = (msg.body || "").trim();
    const admin = await isGroupAdmin(chat, senderId);

    // Basic anti-spam: more than 7 messages in 10 seconds.
    const now = Date.now();
    const rateKey = keyFor(msg.from, senderId);
    const timestamps = (recentMessages.get(rateKey) || []).filter(t => now - t < 10000);
    timestamps.push(now);
    recentMessages.set(rateKey, timestamps);
    if (!admin && timestamps.length > 7) {
      await msg.delete(true).catch(() => {});
      await chat.sendMessage("⚠️ يرجى عدم الإغراق بالرسائل.");
      return;
    }

    // Group link filter; admins are exempt. Default: enabled.
    const linksEnabled = linkFilter.get(msg.from) !== false;
    if (!admin && linksEnabled && isLink(body)) {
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
        return chat.sendMessage(`تم ${setting === "on" ? "تفعيل" : "إيقاف"} منع الروابط.`);
      }
      return chat.sendMessage("استخدم: !links on أو !links off");
    }

    const mentioned = msg.mentionedIds || [];
    if (["!warn", "!clearwarn", "!kick"].includes(command)) {
      if (!admin) return chat.sendMessage("هذا الأمر مخصص لمشرفي المجموعة.");
      if (!mentioned.length) return chat.sendMessage("منشن العضو أولاً ثم أعد الأمر.");

      for (const target of mentioned) {
        const targetIsAdmin = await isGroupAdmin(chat, target);
        if (targetIsAdmin) {
          await chat.sendMessage("لا يمكن تطبيق هذا الإجراء على مشرف المجموعة.");
          continue;
        }
        const warningKey = keyFor(msg.from, target);
        if (command === "!warn") {
          const count = (warnings.get(warningKey) || 0) + 1;
          warnings.set(warningKey, count);
          await chat.sendMessage(`⚠️ تم تسجيل إنذار للعضو. مجموع الإنذارات في ذاكرة التشغيل: ${count}`);
        } else if (command === "!clearwarn") {
          warnings.delete(warningKey);
          await chat.sendMessage("تم تصفير إنذارات العضو.");
        } else if (command === "!kick") {
          try {
            await chat.removeParticipants([target]);
            await chat.sendMessage("تمت إزالة العضو من المجموعة.");
          } catch {
            await chat.sendMessage("تعذرت الإزالة. تأكد أن البوت مشرف وأن صلاحياته تسمح بذلك.");
          }
        }
      }
    }
  } catch (error) {
    console.error("Message handler error:", error);
  }
});

process.on("unhandledRejection", error => console.error("Unhandled rejection:", error));
process.on("uncaughtException", error => {
  console.error("Uncaught exception:", error);
  process.exit(1);
});

client.initialize().catch(error => {
  clientState = "initialization_failed";
  console.error("WhatsApp initialization failed:", error);
});
