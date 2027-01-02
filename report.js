const nodemailer = require("nodemailer");

const FIREBASE_DB = "https://family-safety-3d-default-rtdb.firebaseio.com";
const GMAIL_USER = process.env.GMAIL_USER;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;

// GitHub Secrets से सभी AI Keys
const SARVAM_API_KEY = process.env.SARVAM_API_KEY || "";
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "";
const GROQ_API_KEY = process.env.GROQ_API_KEY || "";
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY || "";
const REQUESTY_API_KEY = process.env.REQUESTY_API_KEY || "";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// हमेशा केवल बीते हुए कल (Yesterday: 12:00:00 AM से 11:59:59 PM IST) का समय निकालें
function getYesterdayRangeIST() {
  const now = new Date();
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(now.getTime() + istOffsetMs);

  const year = istNow.getUTCFullYear();
  const month = istNow.getUTCMonth();
  const day = istNow.getUTCDate();

  const startMs = Date.UTC(year, month, day - 1, 0, 0, 0, 0) - istOffsetMs;
  const endMs = Date.UTC(year, month, day, 0, 0, 0, 0) - istOffsetMs - 1;

  const yDate = new Date(startMs + istOffsetMs);
  const yyyy = yDate.getUTCFullYear();
  const mm = String(yDate.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(yDate.getUTCDate()).padStart(2, "0");
  const dateKey = `${yyyy}-${mm}-${dd}`;

  const dateLabel = yDate.toLocaleDateString("hi-IN", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC"
  });

  return {
    startMs,
    endMs,
    dateKey,
    dateLabel,
    timeRangeLabel: `${dateLabel} (पूरे 24 घंटे: रात 12:00 AM से 11:59 PM तक)`
  };
}

function formatDuration(totalSeconds) {
  const sec = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const parts = [];
  if (h > 0) parts.push(`${h} घंटे`);
  if (m > 0 || h > 0) parts.push(`${m} मिनट`);
  parts.push(`${s} सेकंड`);
  return parts.join(" ");
}

function toMs(rawTime) {
  const t = Number(rawTime);
  if (Number.isNaN(t)) return 0;
  return t < 1e12 ? t * 1000 : t;
}

function formatTimeIST(rawTime) {
  if (!rawTime) return "समय उपलब्ध नहीं";
  const ms = toMs(rawTime);
  if (!ms) return String(rawTime);
  return new Date(ms).toLocaleString("hi-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true
  });
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getMessageDirection(m) {
  const dir = String(m.direction || m.type || m.status || "").toLowerCase();
  const sender = String(m.sender || m.title || m.from || "").toLowerCase();
  const text = String(m.text || m.message || m.body || m.content || "").toLowerCase();

  const isSent =
    m.isOutgoing === true ||
    m.isSent === true ||
    m.fromMe === true ||
    dir.includes("out") ||
    dir.includes("sent") ||
    sender === "you" ||
    sender === "me" ||
    sender.includes("आप") ||
    text.startsWith("you ") ||
    text.includes("you sent") ||
    text.includes("you shared") ||
    text.includes("you reacted") ||
    text.includes("आपने भेजा");

  if (isSent) {
    return { label: "📤 आपने भेजा (Sent)", cls: "dir-sent" };
  }
  return { label: "📥 उधर से आया (Received)", cls: "dir-recv" };
}

function getActivityTag(text) {
  const t = String(text || "").toLowerCase();
  if (t.includes("reel")) return { label: "🎬 Reel", cls: "tag-reel" };
  if (t.includes("story") || t.includes("stories")) return { label: "📖 Story", cls: "tag-story" };
  if (t.includes("call") || t.includes("video chat")) return { label: "📞 Call", cls: "tag-call" };
  return { label: "💬 Message", cls: "tag-msg" };
}

function filterByTimeRange(obj, startMs, endMs) {
  if (!obj) return [];
  const items = Array.isArray(obj) ? obj : Object.values(obj);
  return items
    .filter((item) => {
      if (!item || typeof item !== "object") return false;
      const rawTime = item.time || item.timestamp || item.date || item.lastSeen;
      if (!rawTime) return false;
      const ms = toMs(rawTime);
      return ms >= startMs && ms <= endMs;
    })
    .sort((a, b) => toMs(a.time || a.timestamp || a.date || 0) - toMs(b.time || b.timestamp || b.date || 0));
}

// बेकाम के मैसेज हटाना (Myntra, Flipkart, YouTube, Chat heads) और Uploading Reel को समरी में बदलना
function cleanSocialMessages(messages) {
  const ignoredApps = ["myntra", "flipkart", "youtube"];
  const ignoredTexts = ["chat heads active", "start a conversation", "1 conversation"];

  const cleaned = [];
  const uploadEvents = [];
  let lastKey = "";

  for (const m of messages) {
    const app = String(m.app || "").trim();
    const appLower = app.toLowerCase();
    const sender = String(m.sender || m.title || m.from || "").trim();
    const senderLower = sender.toLowerCase();
    const text = String(m.text || m.message || m.body || m.content || "").trim();
    const textLower = text.toLowerCase();

    if (ignoredApps.some((b) => appLower.includes(b))) continue;
    if (ignoredTexts.some((t) => senderLower.includes(t) || textLower.includes(t))) continue;

    if (
      textLower.includes("uploading") ||
      textLower.includes("upload reel") ||
      senderLower.includes("uploading") ||
      textLower.includes("finishing up")
    ) {
      uploadEvents.push({
        app: app || "Instagram",
        timeMs: toMs(m.time || m.timestamp || m.date || 0),
        text
      });
      continue;
    }

    const dedupeKey = `${appLower}|${senderLower}|${textLower}`;
    if (dedupeKey === lastKey) continue;
    lastKey = dedupeKey;

    cleaned.push(m);
  }

  const uploadSessions = [];
  let current = null;
  for (const ev of uploadEvents) {
    if (!current || ev.timeMs - current.endMs > 5 * 60 * 1000) {
      if (current) uploadSessions.push(current);
      current = { app: ev.app, startMs: ev.timeMs, endMs: ev.timeMs, count: 1 };
    } else {
      current.endMs = ev.timeMs;
      current.count += 1;
    }
  }
  if (current) uploadSessions.push(current);

  return { cleanedMessages: cleaned, uploadSessions, totalUploadNotifs: uploadEvents.length };
}

function getAppUsageForDate(dev, dateKey) {
  if (dev.appUsage && typeof dev.appUsage === "object" && dev.appUsage[dateKey]) {
    return dev.appUsage[dateKey];
  }
  if (dev.appUsageSeconds && typeof dev.appUsageSeconds === "object" && dev.appUsageSeconds[dateKey]) {
    return dev.appUsageSeconds[dateKey];
  }
  return dev.appUsageSeconds || dev.appUsage || {};
}

function normalizeAppUsage(rawUsage) {
  const result = {};
  if (!rawUsage || typeof rawUsage !== "object") return result;
  for (const [k, v] of Object.entries(rawUsage)) {
    if (typeof v === "number") {
      result[k] = v;
    } else if (v && typeof v === "object") {
      const val = Number(v.seconds || v.duration || v.time || v.totalTime || 0);
      const name = v.appName || v.name || k;
      if (val > 0) result[name] = (result[name] || 0) + val;
    }
  }
  return result;
}

function calcDistanceKm(historyArr) {
  if (!historyArr || historyArr.length < 2) return 0;
  const pts = historyArr
    .filter((p) => p && p.lat && p.lng)
    .sort((a, b) => toMs(a.time || a.timestamp || 0) - toMs(b.time || b.timestamp || 0));
  if (pts.length < 2) return 0;

  let total = 0;
  const toRad = (v) => (v * Math.PI) / 180;
  for (let i = 1; i < pts.length; i++) {
    const R = 6371;
    const dLat = toRad(pts[i].lat - pts[i - 1].lat);
    const dLon = toRad(pts[i].lng - pts[i - 1].lng);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(pts[i - 1].lat)) *
        Math.cos(toRad(pts[i].lat)) *
        Math.sin(dLon / 2) ** 2;
    total += R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }
  return Number(total.toFixed(2));
}

function extractEmails(dev) {
  let list = [];
  if (Array.isArray(dev.reportEmails)) list = dev.reportEmails;
  else if (dev.reportEmails && typeof dev.reportEmails === "object") list = Object.values(dev.reportEmails);
  else if (typeof dev.reportEmails === "string") list = [dev.reportEmails];
  else if (dev.reportEmail) list = [dev.reportEmail];
  return [...new Set(list.map((e) => String(e).trim()).filter((e) => e.includes("@")))];
}

function computeTopHighlights(simCalls, socialCalls, socialMessages, appUsageMap) {
  const callerStats = {};
  for (const c of simCalls) {
    const name = String(c.name || c.number || c.contact || "अज्ञात").trim();
    const dur = Number(c.duration || c.durationSec || 0);
    if (!callerStats[name]) callerStats[name] = { count: 0, duration: 0 };
    callerStats[name].count += 1;
    callerStats[name].duration += dur;
  }
  const topSimCaller = Object.entries(callerStats).sort(
    (a, b) => b[1].count - a[1].count || b[1].duration - a[1].duration
  )[0];

  const socialCallStats = {};
  for (const c of socialCalls) {
    const key = `${c.app || "App"}: ${String(c.sender || c.name || c.title || "अज्ञात").trim()}`;
    socialCallStats[key] = (socialCallStats[key] || 0) + 1;
  }
  const topSocialCaller = Object.entries(socialCallStats).sort((a, b) => b[1] - a[1])[0];

  const msgStats = {};
  for (const m of socialMessages) {
    const key = `${m.app || "App"}: ${String(m.sender || m.title || m.from || "अज्ञात").trim()}`;
    msgStats[key] = (msgStats[key] || 0) + 1;
  }
  const topMessenger = Object.entries(msgStats).sort((a, b) => b[1] - a[1])[0];

  const topApp = Object.entries(appUsageMap || {})
    .filter(([, sec]) => Number(sec) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]))[0];

  return {
    topSimCaller: topSimCaller
      ? `${topSimCaller[0]} (${topSimCaller[1].count} कॉल, कुल ${formatDuration(topSimCaller[1].duration)})`
      : "कोई रिकॉर्ड नहीं",
    topSocialCaller: topSocialCaller
      ? `${topSocialCaller[0]} (${topSocialCaller[1]} बार)`
      : "कोई रिकॉर्ड नहीं",
    topMessenger: topMessenger
      ? `${topMessenger[0]} (${topMessenger[1]} मैसेज)`
      : "कोई रिकॉर्ड नहीं",
    topApp: topApp ? `${topApp[0]} (${formatDuration(topApp[1])})` : "कोई रिकॉर्ड नहीं"
  };
}

function buildFullAttachmentHtml({
  devName,
  manufacturer,
  batteryLevel,
  posture,
  timeRangeLabel,
  totalScreenSec,
  idleSec,
  locationStatus,
  totalKm,
  appUsageMap,
  topHighlights,
  simCalls,
  socialCalls,
  cleanedMessages,
  uploadSessions,
  totalUploadNotifs,
  alerts
}) {
  const sortedApps = Object.entries(appUsageMap)
    .filter(([, sec]) => Number(sec) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]));

  const instaMessages = cleanedMessages.filter((m) => String(m.app || "").toLowerCase().includes("instagram"));
  const waMessages = cleanedMessages.filter((m) => String(m.app || "").toLowerCase().includes("whatsapp"));
  const otherMessages = cleanedMessages.filter((m) => {
    const a = String(m.app || "").toLowerCase();
    return !a.includes("instagram") && !a.includes("whatsapp");
  });

  const renderMsgCards = (list, emptyText) => {
    if (!list.length) return `<div class="empty">${emptyText}</div>`;
    return list
      .map((m, idx) => {
        const dir = getMessageDirection(m);
        const text = m.text || m.message || m.body || m.content || "-";
        const actTag = getActivityTag(text);
        return `
      <div class="msg-card">
        <div class="msg-header">
          <span class="app-tag">#${idx + 1} • ${escapeHtml(m.app || "App")}</span>
          <span class="dir-badge ${dir.cls}">${dir.label}</span>
          <span class="act-badge ${actTag.cls}">${actTag.label}</span>
          <span class="time-tag">🕒 ${escapeHtml(formatTimeIST(m.time || m.timestamp))}</span>
        </div>
        <div class="golden-id">⭐ ID / नाम: ${escapeHtml(m.sender || m.title || m.from || "अज्ञात")}</div>
        <div class="msg-body">${escapeHtml(text)}</div>
      </div>`;
      })
      .join("");
  };

  const appRows = sortedApps.length
    ? sortedApps
        .map(
          ([app, sec], idx) => `
      <tr class="${idx === 0 ? "top-row" : ""}">
        <td>${idx + 1}</td>
        <td>${escapeHtml(app)} ${idx === 0 ? '<span class="badge">🔥 TOP</span>' : ""}</td>
        <td>${escapeHtml(formatDuration(sec))}</td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="3" class="empty">इस अवधि में कोई ऐप यूसेज रिकॉर्ड नहीं मिला</td></tr>`;

  const simRows = simCalls.length
    ? simCalls
        .map(
          (c, idx) => `
      <tr>
        <td>${idx + 1}</td>
        <td style="color:#fbbf24; font-weight:bold;">${escapeHtml(c.name || c.contact || "अज्ञात")}</td>
        <td>${escapeHtml(c.number || c.phone || "-")}</td>
        <td>${escapeHtml(c.type || c.callType || "-")}</td>
        <td>${escapeHtml(formatDuration(c.duration || c.durationSec || 0))}</td>
        <td>${escapeHtml(formatTimeIST(c.time || c.timestamp))}</td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="6" class="empty">इस अवधि में कोई SIM कॉल नहीं मिली</td></tr>`;

  const socialCallRows = socialCalls.length
    ? socialCalls
        .map(
          (c, idx) => `
      <tr>
        <td>${idx + 1}</td>
        <td>${escapeHtml(c.app || "-")}</td>
        <td style="color:#fbbf24; font-weight:bold;">${escapeHtml(c.sender || c.name || c.title || "अज्ञात")}</td>
        <td>${escapeHtml(c.type || c.status || c.text || "-")}</td>
        <td>${escapeHtml(formatTimeIST(c.time || c.timestamp))}</td>
      </tr>`
        )
        .join("")
    : `<tr><td colspan="5" class="empty">इस अवधि में कोई सोशल मीडिया कॉल नहीं मिली</td></tr>`;

  const uploadSummaryHtml = uploadSessions.length
    ? `
    <div class="card">
      <h2>📤 Instagram रील / वीडियो अपलोड समय (कुल ${uploadSessions.length} बार)</h2>
      ${uploadSessions
        .map((u, idx) => {
          const durSec = Math.max(0, Math.round((u.endMs - u.startMs) / 1000));
          return `
        <div class="msg-card">
          <div class="msg-header">
            <span class="app-tag">${escapeHtml(u.app)} अपलोड #${idx + 1}</span>
            <span class="time-tag">🕒 ${escapeHtml(formatTimeIST(u.startMs))} से ${escapeHtml(formatTimeIST(u.endMs))} तक</span>
          </div>
          <div class="msg-body">कुल अपलोड समय: <strong>~${escapeHtml(formatDuration(durSec))}</strong> (${u.count} नोटिफिकेशन एक साथ जोड़े गए)</div>
        </div>`;
        })
        .join("")}
    </div>`
    : "";

  const alertCards = alerts.length
    ? alerts
        .map(
          (a, idx) => `
      <div class="msg-card" style="border-color:#ef4444;">
        <div class="msg-header">
          <span class="app-tag" style="color:#f87171;">🚨 #${idx + 1} • ${escapeHtml(a.type || a.title || "अलर्ट")}</span>
          <span class="time-tag">🕒 ${escapeHtml(formatTimeIST(a.time || a.timestamp))}</span>
        </div>
        <div class="msg-body">${escapeHtml(a.message || a.text || a.body || JSON.stringify(a))}</div>
      </div>`
        )
        .join("")
    : `<div class="empty">इस अवधि में कोई सुरक्षा अलर्ट नहीं मिला</div>`;

  return `<!DOCTYPE html>
<html lang="hi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Family Safety 3D पूरी रिपोर्ट - ${escapeHtml(devName)}</title>
  <style>
    body { font-family: Arial, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 12px; }
    .container { max-width: 900px; margin: 0 auto; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 14px; margin-bottom: 16px; }
    h1 { color: #38bdf8; margin: 0 0 8px 0; font-size: 22px; }
    h2 { color: #fbbf24; margin: 0 0 12px 0; font-size: 17px; border-bottom: 1px solid #334155; padding-bottom: 6px; }
    .stats-grid { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; }
    .stat-box { flex: 1 1 180px; background: #0f172a; border: 1px solid #38bdf8; border-radius: 10px; padding: 12px; }
    .stat-label { font-size: 12px; color: #94a3b8; }
    .stat-value { font-size: 19px; font-weight: bold; color: #4ade80; margin-top: 4px; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { border: 1px solid #334155; padding: 8px; text-align: left; }
    th { background: #0f172a; color: #38bdf8; }
    tr:nth-child(even) { background: #172033; }
    .top-row { background: #3b2f13 !important; border: 1px solid #fbbf24; }
    .badge { background: #fbbf24; color: #000; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-weight: bold; margin-left: 6px; }
    .msg-card { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 12px; margin-bottom: 10px; }
    .msg-header { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 6px; }
    .app-tag { font-weight: bold; color: #38bdf8; font-size: 13px; }
    .time-tag { color: #cbd5e1; font-size: 12px; margin-left: auto; }
    .golden-id { font-weight: bold; color: #fbbf24; font-size: 15px; margin-bottom: 5px; letter-spacing: 0.2px; }
    .msg-body { font-size: 15px; line-height: 1.5; color: #f8fafc; word-break: break-word; white-space: pre-wrap; }
    .dir-badge, .act-badge { display: inline-block; padding: 2px 7px; border-radius: 5px; font-size: 11px; font-weight: bold; }
    .dir-sent { background: #064e3b; color: #6ee7b7; border: 1px solid #10b981; }
    .dir-recv { background: #1e3a8a; color: #93c5fd; border: 1px solid #3b82f6; }
    .tag-reel { background: #701a75; color: #f0abfc; border: 1px solid #d946ef; }
    .tag-story { background: #7c2d12; color: #fdba74; border: 1px solid #f97316; }
    .tag-call { background: #14532d; color: #86efac; border: 1px solid #22c55e; }
    .tag-msg { background: #334155; color: #e2e8f0; border: 1px solid #64748b; }
    .empty { text-align: center; color: #94a3b8; font-style: italic; padding: 14px; }
    @media print {
      body { background: #fff; color: #000; padding: 0; }
      .card, .msg-card { background: #fff; border: 1px solid #ccc; page-break-inside: avoid; }
      .golden-id { color: #b45309; }
      .msg-body, .time-tag { color: #000; }
      th { background: #e2e8f0; color: #000; }
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="card">
      <h1>🛡️ Family Safety 3D — फ़ाइनल रिपोर्ट</h1>
      <p><strong>डिवाइस:</strong> ${escapeHtml(devName)} (${escapeHtml(manufacturer)}) | <strong>बैटरी:</strong> ${escapeHtml(batteryLevel)}% | <strong>स्थिति:</strong> ${escapeHtml(posture)}</p>
      <p><strong>रिपोर्ट अवधि:</strong> ${escapeHtml(timeRangeLabel)}</p>
      <div class="stats-grid">
        <div class="stat-box">
          <div class="stat-label">📱 कुल स्क्रीन टाइम (फ़ोन चलाया)</div>
          <div class="stat-value">${escapeHtml(formatDuration(totalScreenSec))}</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">🛌 फ़ोन रखा रहा (Idle / Off)</div>
          <div class="stat-value" style="color:#fbbf24;">${escapeHtml(formatDuration(idleSec))}</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">📍 लोकेशन और दूरी</div>
          <div class="stat-value" style="font-size:15px; color:#38bdf8;">${escapeHtml(locationStatus)} (${totalKm} km)</div>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>🏆 टॉप हाईलाइट्स</h2>
      <p><strong>सबसे ज़्यादा SIM कॉल:</strong> <span style="color:#fbbf24;">${escapeHtml(topHighlights.topSimCaller)}</span></p>
      <p><strong>सबसे ज़्यादा सोशल कॉल:</strong> <span style="color:#fbbf24;">${escapeHtml(topHighlights.topSocialCaller)}</span></p>
      <p><strong>सबसे ज़्यादा मैसेज:</strong> <span style="color:#fbbf24;">${escapeHtml(topHighlights.topMessenger)}</span></p>
      <p><strong>सबसे ज़्यादा चला ऐप:</strong> ${escapeHtml(topHighlights.topApp)}</p>
    </div>

    <div class="card">
      <h2>📸 Instagram गतिविधि (कुल ${instaMessages.length} — रील, स्टोरी और मैसेज)</h2>
      ${renderMsgCards(instaMessages, "कल Instagram पर कोई मैसेज/रील/स्टोरी रिकॉर्ड नहीं हुई")}
    </div>

    <div class="card">
      <h2>💚 WhatsApp गतिविधि (कुल ${waMessages.length} मैसेज)</h2>
      ${renderMsgCards(waMessages, "कल WhatsApp पर कोई मैसेज रिकॉर्ड नहीं हुआ")}
    </div>

    ${uploadSummaryHtml}

    <div class="card">
      <h2>📞 सभी SIM कॉल विवरण (कुल ${simCalls.length} कॉल)</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>#</th><th>नाम (Golden ID)</th><th>नंबर</th><th>प्रकार</th><th>अवधि</th><th>समय (IST)</th></tr></thead>
          <tbody>${simRows}</tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h2>📲 सभी सोशल मीडिया कॉल विवरण (कुल ${socialCalls.length} कॉल)</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>#</th><th>ऐप</th><th>ID / नाम</th><th>प्रकार/स्थिति</th><th>समय (IST)</th></tr></thead>
          <tbody>${socialCallRows}</tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h2>💬 अन्य ऐप के मैसेज (कुल ${otherMessages.length})</h2>
      ${renderMsgCards(otherMessages, "अन्य ऐप पर कोई ज़रूरी मैसेज नहीं मिला")}
    </div>

    <div class="card">
      <h2>⏱️ ऐप यूसेज विवरण (कुल ${sortedApps.length} ऐप)</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>#</th><th>ऐप का नाम</th><th>उपयोग समय</th></tr></thead>
          <tbody>${appRows}</tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h2>🚨 सभी सुरक्षा अलर्ट (कुल ${alerts.length} अलर्ट)</h2>
      ${alertCards}
    </div>
  </div>
</body>
</html>`;
}

// OpenAI-Compatible कॉल (Sarvam, OpenRouter, Groq, NVIDIA NIM, Requesty)
async function callOpenAICompatible(url, apiKey, model, prompt, extraHeaders = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      ...extraHeaders
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      temperature: 0.3
    })
  });
  const json = await res.json();
  const text = json?.choices?.[0]?.message?.content;
  if (!text) throw new Error(json?.error?.message || "Empty response");
  return text.replace(/```html/g, "").replace(/```/g, "").trim();
}

// 6-AI फ़ॉलबैक चेन: Gemini -> Sarvam -> OpenRouter -> Groq -> NVIDIA NIM -> Requesty
async function generateHtmlWith6AIs(prompt, geminiKeys, geminiModel, startIndex = 0) {
  // 1. Gemini (Firebase Keys से)
  for (let attempt = 0; attempt < geminiKeys.length; attempt++) {
    const keyIndex = (startIndex + attempt) % geminiKeys.length;
    const key = geminiKeys[keyIndex];
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent?key=${key}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
      });
      const json = await res.json();
      const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text) {
        console.log(`[AI SUCCESS] Gemini Key #${keyIndex + 1} से रिपोर्ट बन गई।`);
        return text.replace(/```html/g, "").replace(/```/g, "").trim();
      }
    } catch (e) {
      console.log(`[Gemini #${keyIndex + 1} FAIL]:`, e.message);
    }
    await sleep(1000);
  }

  // 2. Sarvam AI
  if (SARVAM_API_KEY) {
    try {
      console.log("[AI TRY] Sarvam AI...");
      const out = await callOpenAICompatible(
        "https://api.sarvam.ai/v1/chat/completions",
        SARVAM_API_KEY,
        "sarvam-m",
        prompt,
        { "api-subscription-key": SARVAM_API_KEY }
      );
      console.log("[AI SUCCESS] Sarvam AI से रिपोर्ट बन गई।");
      return out;
    } catch (e) {
      console.log("[Sarvam FAIL]:", e.message);
    }
  }

  // 3. OpenRouter
  if (OPENROUTER_API_KEY) {
    try {
      console.log("[AI TRY] OpenRouter...");
      const out = await callOpenAICompatible(
        "https://openrouter.ai/api/v1/chat/completions",
        OPENROUTER_API_KEY,
        "meta-llama/llama-3.3-70b-instruct:free",
        prompt
      );
      console.log("[AI SUCCESS] OpenRouter से रिपोर्ट बन गई।");
      return out;
    } catch (e) {
      console.log("[OpenRouter FAIL]:", e.message);
    }
  }

  // 4. Groq
  if (GROQ_API_KEY) {
    try {
      console.log("[AI TRY] Groq...");
      const out = await callOpenAICompatible(
        "https://api.groq.com/openai/v1/chat/completions",
        GROQ_API_KEY,
        "llama-3.3-70b-versatile",
        prompt
      );
      console.log("[AI SUCCESS] Groq से रिपोर्ट बन गई।");
      return out;
    } catch (e) {
      console.log("[Groq FAIL]:", e.message);
    }
  }

  // 5. NVIDIA NIM
  if (NVIDIA_API_KEY) {
    try {
      console.log("[AI TRY] NVIDIA NIM...");
      const out = await callOpenAICompatible(
        "https://integrate.api.nvidia.com/v1/chat/completions",
        NVIDIA_API_KEY,
        "meta/llama-3.1-70b-instruct",
        prompt
      );
      console.log("[AI SUCCESS] NVIDIA NIM से रिपोर्ट बन गई।");
      return out;
    } catch (e) {
      console.log("[NVIDIA FAIL]:", e.message);
    }
  }

  // 6. Requesty
  if (REQUESTY_API_KEY) {
    try {
      console.log("[AI TRY] Requesty...");
      const out = await callOpenAICompatible(
        "https://router.requesty.ai/v1/chat/completions",
        REQUESTY_API_KEY,
        "openai/gpt-4o-mini",
        prompt
      );
      console.log("[AI SUCCESS] Requesty से रिपोर्ट बन गई।");
      return out;
    } catch (e) {
      console.log("[Requesty FAIL]:", e.message);
    }
  }

  return null;
}

async function sendMailWithRetry(transporter, mailOptions, devName, maxRetries = 4) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await transporter.sendMail(mailOptions);
      console.log(`[SUCCESS] ${devName} की रिपोर्ट भेज दी गई (प्रयास ${attempt}/${maxRetries}) -> ${mailOptions.to}`);
      return true;
    } catch (err) {
      console.log(`[MAIL RETRY ${attempt}/${maxRetries}] ${devName} ईमेल फेल:`, err.message);
      if (attempt < maxRetries) await sleep(5000);
    }
  }
  return false;
}

async function main() {
  const [devRes, aiRes] = await Promise.all([
    fetch(`${FIREBASE_DB}/devices.json`),
    fetch(`${FIREBASE_DB}/adminSettings/aiConfig.json`)
  ]);

  const devices = await devRes.json();
  const aiConfig = (await aiRes.json()) || {};
  const geminiKeys = Array.isArray(aiConfig.apiKeys)
    ? aiConfig.apiKeys
    : aiConfig.apiKeys && typeof aiConfig.apiKeys === "object"
    ? Object.values(aiConfig.apiKeys)
    : [];
  const geminiModel = aiConfig.model || "gemini-2.5-flash";

  if (!devices) return console.log("No devices found.");

  const { startMs, endMs, dateKey, dateLabel, timeRangeLabel } = getYesterdayRangeIST();
  console.log(`फ़िल्टर रेंज (केवल बीता हुआ कल): ${timeRangeLabel}`);

  const deviceIds = Object.keys(devices);
  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD }
  });

  for (let i = 0; i < deviceIds.length; i++) {
    const id = deviceIds[i];
    const dev = devices[id];
    const emails = extractEmails(dev);
    if (emails.length === 0) continue;

    const recipients = emails.join(",");
    const devName = dev.deviceName || id;

    const simCalls = filterByTimeRange(dev.simCalls, startMs, endMs);
    const socialCalls = filterByTimeRange(dev.socialCalls, startMs, endMs);
    const rawSocialMessages = filterByTimeRange(dev.socialMessages, startMs, endMs);
    const { cleanedMessages, uploadSessions, totalUploadNotifs } = cleanSocialMessages(rawSocialMessages);
    const alerts = filterByTimeRange(dev.alerts, startMs, endMs);
    const locations = filterByTimeRange(dev.locationHistory, startMs, endMs);

    const rawAppUsage = getAppUsageForDate(dev, dateKey);
    const appUsageMap = normalizeAppUsage(rawAppUsage);
    const totalScreenSec = Object.values(appUsageMap).reduce((sum, s) => sum + Number(s || 0), 0);
    const idleSec = Math.max(0, 86400 - totalScreenSec);

    const topHighlights = computeTopHighlights(simCalls, socialCalls, cleanedMessages, appUsageMap);
    const totalKm = calcDistanceKm(locations);
    const locationStatus = totalKm < 0.2 ? "🏠 घर / एक ही जगह स्थिर" : `🚗 सफ़र किया (~${totalKm} km)`;

    const fullAttachmentHtml = buildFullAttachmentHtml({
      devName,
      manufacturer: dev.manufacturer || "",
      batteryLevel: dev.batteryLevel ?? "-",
      posture: dev.posture || "",
      timeRangeLabel,
      totalScreenSec,
      idleSec,
      locationStatus,
      totalKm,
      appUsageMap,
      topHighlights,
      simCalls,
      socialCalls,
      cleanedMessages,
      uploadSessions,
      totalUploadNotifs,
      alerts
    });

    const summaryPayload = {
      deviceName: devName,
      reportRange: timeRangeLabel,
      totalScreenTime: formatDuration(totalScreenSec),
      totalIdleTime: formatDuration(idleSec),
      locationStatus,
      totalKm,
      topHighlights,
      counts: {
        simCalls: simCalls.length,
        socialCalls: socialCalls.length,
        cleanedMessages: cleanedMessages.length,
        uploadSessions: uploadSessions.length,
        alerts: alerts.length
      }
    };

    const prompt = `
तुम "Family Safety 3D" ऐप के AI रिपोर्ट जनरेटर हो।
नीचे केवल **बीते हुए कल (${timeRangeLabel})** का सारांश डेटा है:
${JSON.stringify(summaryPayload)}

सख़्त निर्देश:
1. पूरी रिपोर्ट शुद्ध हिंदी (Devanagari) में लिखो।
2. सबसे ऊपर साफ़ दिखाओ:
   - **कुल फ़ोन चलाया (Screen Time):** ${formatDuration(totalScreenSec)}
   - **कुल फ़ोन रखा रहा (Idle / Off):** ${formatDuration(idleSec)}
3. सुनहरे बॉर्डर वाला **"🏆 कल के टॉप हाईलाइट्स"** कार्ड दिखाओ और सभी मुख्य ID/नाम को **सुनहरे रंग (#fbbf24)** में लिखो।
4. साफ़ लिखो कि **"Instagram (रील, स्टोरी व मैसेज), WhatsApp और सभी कॉलिंग का पूरा विवरण सुनहरे ID नाम के साथ नीचे लगी Attachment फ़ाइल (Full-Report-${devName.replace(/\s+/g, "_")}-${dateKey}.html) में बड़े कार्ड के रूप में जुड़ा है।"**
5. केवल शुद्ध 3D डार्क-मोड HTML (<!DOCTYPE html> से </html> तक) दो।
    `;

    const emailHtml = await generateHtmlWith6AIs(prompt, geminiKeys, geminiModel, i);
    const finalEmailBody = emailHtml || fullAttachmentHtml;

    const subject = `🛡️ कल की रिपोर्ट (${dateLabel}): ${devName} [${id.slice(-4)}]`;

    await sendMailWithRetry(
      transporter,
      {
        from: GMAIL_USER,
        to: recipients,
        subject,
        html: finalEmailBody,
        attachments: [
          {
            filename: `Full-Report-${devName.replace(/\s+/g, "_")}-${dateKey}.html`,
            content: fullAttachmentHtml,
            contentType: "text/html; charset=utf-8"
          }
        ]
      },
      devName,
      4
    );

    if (i < deviceIds.length - 1) await sleep(5000);
  }
}

main().catch(console.error);
