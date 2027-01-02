const nodemailer = require("nodemailer");

const FIREBASE_DB = "https://family-safety-3d-default-rtdb.firebaseio.com";
const GMAIL_USER = process.env.GMAIL_USER;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;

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

function formatTimeIST(rawTime) {
  if (!rawTime) return "समय उपलब्ध नहीं";
  const t = Number(rawTime);
  if (Number.isNaN(t)) return String(rawTime);
  const ms = t < 1e12 ? t * 1000 : t;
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

// मैसेज की दिशा पहचानें: आपने भेजा (Outgoing) या उधर से आया (Incoming)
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

function filterByTimeRange(obj, startMs, endMs) {
  if (!obj) return [];
  const items = Array.isArray(obj) ? obj : Object.values(obj);
  return items
    .filter((item) => {
      if (!item || typeof item !== "object") return false;
      const rawTime = item.time || item.timestamp || item.date || item.lastSeen;
      if (!rawTime) return false;
      const t = Number(rawTime);
      if (Number.isNaN(t)) return false;
      const ms = t < 1e12 ? t * 1000 : t;
      return ms >= startMs && ms <= endMs;
    })
    .sort((a, b) => {
      const ta = Number(a.time || a.timestamp || a.date || 0);
      const tb = Number(b.time || b.timestamp || b.date || 0);
      return ta - tb;
    });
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
    .sort((a, b) => (a.time || a.timestamp || 0) - (b.time || b.timestamp || 0));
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
  if (Array.isArray(dev.reportEmails)) {
    list = dev.reportEmails;
  } else if (dev.reportEmails && typeof dev.reportEmails === "object") {
    list = Object.values(dev.reportEmails);
  } else if (typeof dev.reportEmails === "string") {
    list = [dev.reportEmails];
  } else if (dev.reportEmail) {
    list = [dev.reportEmail];
  }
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
    topApp: topApp
      ? `${topApp[0]} (${formatDuration(topApp[1])})`
      : "कोई रिकॉर्ड नहीं"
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
  socialMessages,
  alerts
}) {
  const sortedApps = Object.entries(appUsageMap)
    .filter(([, sec]) => Number(sec) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]));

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
          <td>${escapeHtml(c.name || c.contact || "अज्ञात")}</td>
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
          <td>${escapeHtml(c.sender || c.name || c.title || "अज्ञात")}</td>
          <td>${escapeHtml(c.type || c.status || c.text || "-")}</td>
          <td>${escapeHtml(formatTimeIST(c.time || c.timestamp))}</td>
        </tr>`
        )
        .join("")
    : `<tr><td colspan="5" class="empty">इस अवधि में कोई सोशल मीडिया कॉल नहीं मिली</td></tr>`;

  const msgRows = socialMessages.length
    ? socialMessages
        .map((m, idx) => {
          const dir = getMessageDirection(m);
          return `
        <tr>
          <td>${idx + 1}</td>
          <td>${escapeHtml(m.app || "-")}</td>
          <td><span class="dir-badge ${dir.cls}">${dir.label}</span></td>
          <td>${escapeHtml(m.sender || m.title || m.from || "अज्ञात")}</td>
          <td class="msg-text">${escapeHtml(m.text || m.message || m.body || m.content || "-")}</td>
          <td>${escapeHtml(formatTimeIST(m.time || m.timestamp))}</td>
        </tr>`;
        })
        .join("")
    : `<tr><td colspan="6" class="empty">इस अवधि में कोई मैसेज नहीं मिला</td></tr>`;

  const alertRows = alerts.length
    ? alerts
        .map(
          (a, idx) => `
        <tr>
          <td>${idx + 1}</td>
          <td>${escapeHtml(a.type || a.title || "अलर्ट")}</td>
          <td class="msg-text">${escapeHtml(a.message || a.text || a.body || JSON.stringify(a))}</td>
          <td>${escapeHtml(formatTimeIST(a.time || a.timestamp))}</td>
        </tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="empty">इस अवधि में कोई सुरक्षा अलर्ट नहीं मिला</td></tr>`;

  return `<!DOCTYPE html>
<html lang="hi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Family Safety 3D पूरी रिपोर्ट - ${escapeHtml(devName)}</title>
  <style>
    body { font-family: Arial, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 16px; }
    .container { max-width: 1050px; margin: 0 auto; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 16px; margin-bottom: 16px; }
    h1 { color: #38bdf8; margin: 0 0 8px 0; font-size: 24px; }
    h2 { color: #fbbf24; margin: 0 0 12px 0; font-size: 18px; border-bottom: 1px solid #334155; padding-bottom: 6px; }
    .stats-grid { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 12px; }
    .stat-box { flex: 1 1 200px; background: #0f172a; border: 1px solid #38bdf8; border-radius: 10px; padding: 12px; }
    .stat-label { font-size: 12px; color: #94a3b8; }
    .stat-value { font-size: 20px; font-weight: bold; color: #4ade80; margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { border: 1px solid #334155; padding: 8px; text-align: left; vertical-align: top; }
    th { background: #0f172a; color: #38bdf8; }
    tr:nth-child(even) { background: #172033; }
    .top-row { background: #3b2f13 !important; border: 1px solid #fbbf24; }
    .badge { background: #fbbf24; color: #000; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-weight: bold; margin-left: 6px; }
    .dir-badge { display: inline-block; padding: 3px 7px; border-radius: 5px; font-size: 11px; font-weight: bold; white-space: nowrap; }
    .dir-sent { background: #064e3b; color: #6ee7b7; border: 1px solid #10b981; }
    .dir-recv { background: #1e3a8a; color: #93c5fd; border: 1px solid #3b82f6; }
    .msg-text { white-space: pre-wrap; word-break: break-word; }
    .empty { text-align: center; color: #94a3b8; font-style: italic; padding: 16px; }
    @media print {
      body { background: #fff; color: #000; padding: 0; }
      .card { background: #fff; border: 1px solid #ccc; page-break-inside: auto; }
      .stat-box { background: #f8fafc; border: 1px solid #000; }
      th { background: #e2e8f0; color: #000; }
      tr:nth-child(even) { background: #f8fafc; }
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="card">
      <h1>🛡️ Family Safety 3D — 100% पूरी रिपोर्ट</h1>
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
      <p><strong>सबसे ज़्यादा SIM कॉल:</strong> ${escapeHtml(topHighlights.topSimCaller)}</p>
      <p><strong>सबसे ज़्यादा सोशल कॉल:</strong> ${escapeHtml(topHighlights.topSocialCaller)}</p>
      <p><strong>सबसे ज़्यादा मैसेज:</strong> ${escapeHtml(topHighlights.topMessenger)}</p>
      <p><strong>सबसे ज़्यादा चला ऐप:</strong> ${escapeHtml(topHighlights.topApp)}</p>
    </div>

    <div class="card">
      <h2>⏱️ ऐप यूसेज विवरण (कुल ${sortedApps.length} ऐप)</h2>
      <table>
        <thead><tr><th>#</th><th>ऐप का नाम</th><th>उपयोग समय</th></tr></thead>
        <tbody>${appRows}</tbody>
      </table>
    </div>

    <div class="card">
      <h2>📞 सभी SIM कॉल विवरण (कुल ${simCalls.length} कॉल)</h2>
      <table>
        <thead><tr><th>#</th><th>नाम</th><th>नंबर</th><th>प्रकार</th><th>अवधि</th><th>समय (IST)</th></tr></thead>
        <tbody>${simRows}</tbody>
      </table>
    </div>

    <div class="card">
      <h2>📲 सभी सोशल मीडिया कॉल विवरण (कुल ${socialCalls.length} कॉल)</h2>
      <table>
        <thead><tr><th>#</th><th>ऐप</th><th>नाम/भेजने वाला</th><th>प्रकार/स्थिति</th><th>समय (IST)</th></tr></thead>
        <tbody>${socialCallRows}</tbody>
      </table>
    </div>

    <div class="card">
      <h2>💬 सभी मैसेज और नोटिफिकेशन (कुल ${socialMessages.length} मैसेज)</h2>
      <table>
        <thead><tr><th>#</th><th>ऐप</th><th>दिशा (किसने भेजा)</th><th>नाम/संपर्क</th><th>पूरा मैसेज</th><th>समय (IST)</th></tr></thead>
        <tbody>${msgRows}</tbody>
      </table>
    </div>

    <div class="card">
      <h2>🚨 सभी सुरक्षा अलर्ट (कुल ${alerts.length} अलर्ट)</h2>
      <table>
        <thead><tr><th>#</th><th>प्रकार</th><th>पूरा संदेश</th><th>समय (IST)</th></tr></thead>
        <tbody>${alertRows}</tbody>
      </table>
    </div>
  </div>
</body>
</html>`;
}

async function callGeminiWithRetry(prompt, apiKeys, model, startIndex = 0, maxRounds = 4) {
  const total = apiKeys.length;
  for (let round = 1; round <= maxRounds; round++) {
    for (let attempt = 0; attempt < total; attempt++) {
      const keyIndex = (startIndex + attempt) % total;
      const key = apiKeys[keyIndex];
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
        });
        const json = await res.json();
        const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) {
          return text.replace(/```html/g, "").replace(/```/g, "").trim();
        }
        console.log(`[Round ${round}/${maxRounds}] API Key ${keyIndex + 1} error:`, json?.error?.message || "Empty response");
      } catch (e) {
        console.log(`[Round ${round}/${maxRounds}] API Key ${keyIndex + 1} failed:`, e.message);
      }
      await sleep(2000);
    }
    if (round < maxRounds) {
      console.log(`सभी API Keys इस राउंड में फेल रहीं। ${round}/${maxRounds} के बाद 10 सेकंड रुककर फिर कोशिश कर रहे हैं...`);
      await sleep(10000);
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
      if (attempt < maxRetries) {
        await sleep(5000);
      }
    }
  }
  console.log(`[MAIL FAILED] ${devName} को ${maxRetries} कोशिशों के बाद भी ईमेल नहीं भेजा जा सका।`);
  return false;
}

async function main() {
  const [devRes, aiRes] = await Promise.all([
    fetch(`${FIREBASE_DB}/devices.json`),
    fetch(`${FIREBASE_DB}/adminSettings/aiConfig.json`)
  ]);

  const devices = await devRes.json();
  const aiConfig = (await aiRes.json()) || {};
  const apiKeys = Array.isArray(aiConfig.apiKeys)
    ? aiConfig.apiKeys
    : aiConfig.apiKeys && typeof aiConfig.apiKeys === "object"
    ? Object.values(aiConfig.apiKeys)
    : [];
  const model = aiConfig.model || "gemini-2.5-flash";

  if (!devices) return console.log("No devices found.");
  if (apiKeys.length === 0) return console.log("No API keys found in admin panel.");

  const { startMs, endMs, dateKey, dateLabel, timeRangeLabel } = getYesterdayRangeIST();
  console.log(`फ़िल्टर रेंज (केवल बीता हुआ कल): ${timeRangeLabel}`);

  const deviceIds = Object.keys(devices);
  console.log(`कुल ${deviceIds.length} डिवाइस मिले: ${deviceIds.join(", ")}`);

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD }
  });

  for (let i = 0; i < deviceIds.length; i++) {
    const id = deviceIds[i];
    const dev = devices[id];
    const emails = extractEmails(dev);

    if (emails.length === 0) {
      console.log(`[SKIP] ${id} - कोई ईमेल नहीं जुड़ा।`);
      continue;
    }

    const recipients = emails.join(",");
    const devName = dev.deviceName || id;

    const simCalls = filterByTimeRange(dev.simCalls, startMs, endMs);
    const socialCalls = filterByTimeRange(dev.socialCalls, startMs, endMs);
    const socialMessages = filterByTimeRange(dev.socialMessages, startMs, endMs);
    const alerts = filterByTimeRange(dev.alerts, startMs, endMs);
    const locations = filterByTimeRange(dev.locationHistory, startMs, endMs);

    const rawAppUsage = getAppUsageForDate(dev, dateKey);
    const appUsageMap = normalizeAppUsage(rawAppUsage);
    const totalScreenSec = Object.values(appUsageMap).reduce((sum, s) => sum + Number(s || 0), 0);
    const idleSec = Math.max(0, 86400 - totalScreenSec);

    const topHighlights = computeTopHighlights(simCalls, socialCalls, socialMessages, appUsageMap);
    const totalKm = calcDistanceKm(locations);
    const locationStatus = totalKm < 0.2 ? "🏠 घर / एक ही जगह स्थिर" : `🚗 सफ़र किया (~${totalKm} km)`;

    console.log(
      `[START] (${i + 1}/${deviceIds.length}) ${devName} -> स्क्रीन टाइम: ${formatDuration(totalScreenSec)}, कॉल: ${simCalls.length}, मैसेज: ${socialMessages.length}, अलर्ट: ${alerts.length}`
    );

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
      socialMessages,
      alerts
    });

    const summaryPayload = {
      deviceName: devName,
      manufacturer: dev.manufacturer || "",
      batteryLevel: dev.batteryLevel,
      posture: dev.posture || "",
      reportRange: timeRangeLabel,
      totalScreenTime: formatDuration(totalScreenSec),
      totalIdleTime: formatDuration(idleSec),
      locationStatus,
      totalKm,
      topHighlights,
      counts: {
        simCalls: simCalls.length,
        socialCalls: socialCalls.length,
        socialMessages: socialMessages.length,
        alerts: alerts.length
      },
      topApps: Object.entries(appUsageMap)
        .filter(([, s]) => s > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([app, sec]) => ({ app, time: formatDuration(sec) })),
      sampleSimCalls: simCalls.slice(0, 20),
      sampleAlerts: alerts.slice(0, 15)
    };

    const prompt = `
तुम "Family Safety 3D" ऐप के AI रिपोर्ट जनरेटर हो।
नीचे केवल **बीते हुए कल (${timeRangeLabel})** का सारांश JSON डेटा है:
${JSON.stringify(summaryPayload)}

सख़्त निर्देश (Mandatory Rules):
1. पूरी रिपोर्ट शुद्ध हिंदी (Devanagari script) में लिखो। कोई उर्दू/अरबी या टूटे अक्षर बिल्कुल मत लिखो।
2. सबसे ऊपर साफ़ लिखो: **"रिपोर्ट अवधि: ${timeRangeLabel}"**।
3. **स्क्रीन टाइम और फ़ोन रखा रहा (Idle Time) सबसे ऊपर बड़े और चमकते कार्ड में दिखाओ:**
   - **कुल फ़ोन चलाया (Screen Time):** ${formatDuration(totalScreenSec)}
   - **कुल फ़ोन रखा रहा (Idle / Off):** ${formatDuration(idleSec)}
4. हीरो हेडर के ठीक नीचे सुनहरे बॉर्डर वाला **"🏆 कल के टॉप हाईलाइट्स"** कार्ड बनाओ जिसमें चारों चीज़ें (सबसे ज़्यादा SIM कॉल, सोशल कॉल, मैसेज, और टॉप ऐप) बड़े व बोल्ड दिखें।
5. साफ़ नोट लिखो कि **"सभी ${simCalls.length} SIM कॉल, ${socialCalls.length} सोशल कॉल, ${socialMessages.length} मैसेज (समय और 'आपने भेजा' / 'उधर से आया' बैज के साथ) और ${alerts.length} अलर्ट नीचे लगी Attachment फ़ाइल (Full-Report-${devName.replace(/\s+/g, "_")}-${dateKey}.html) में जुड़े हैं — उसे खोलकर या Print/Save as PDF करके पूरा देख सकते हैं।"**
6. प्रीमियम 3D डार्क-मोड HTML ईमेल (inline CSS और table layout, Gmail मोबाइल फ्रेंडली) बनाओ।

केवल शुद्ध HTML कोड (<!DOCTYPE html> से </html> तक) दो। कोई अतिरिक्त टेक्स्ट या \`\`\`html मत लिखो।
    `;

    const emailHtml = await callGeminiWithRetry(prompt, apiKeys, model, i, 4);
    const finalEmailBody = emailHtml || fullAttachmentHtml;

    const subject = `🛡️ कल की पूरी रिपोर्ट (${dateLabel}): ${devName} [${id.slice(-4)}]`;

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

    if (i < deviceIds.length - 1) {
      await sleep(5000);
    }
  }

  console.log("सभी डिवाइस प्रोसेस हो गए।");
}

main().catch(console.error);
