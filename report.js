const nodemailer = require("nodemailer");

const FIREBASE_DB = "https://family-safety-3d-default-rtdb.firebaseio.com";
const GMAIL_USER = process.env.GMAIL_USER;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// स्मार्ट तारीख़ फ़िल्टर: अगर रात 12:00 AM से 2:00 AM के बीच चले, तो बीते हुए पूरे 24 घंटे का डेटा ले
function getTodayRangeIST() {
  const now = new Date();
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(now.getTime() + istOffsetMs);

  const year = istNow.getUTCFullYear();
  const month = istNow.getUTCMonth();
  const day = istNow.getUTCDate();
  const hour = istNow.getUTCHours();

  if (hour < 2) {
    const yesterdayStartMs = Date.UTC(year, month, day - 1, 0, 0, 0, 0) - istOffsetMs;
    const yesterdayEndMs = Date.UTC(year, month, day, 0, 0, 0, 0) - istOffsetMs - 1;
    const yDate = new Date(yesterdayStartMs + istOffsetMs);
    const dateLabel = yDate.toLocaleDateString("hi-IN", {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "UTC"
    });
    return {
      startOfTodayMs: yesterdayStartMs,
      endOfTodayMs: yesterdayEndMs,
      dateLabel,
      timeRangeLabel: `${dateLabel} (पूरे 24 घंटे: 12:00 AM से 11:59 PM तक)`
    };
  }

  const startOfTodayMs = Date.UTC(year, month, day, 0, 0, 0, 0) - istOffsetMs;
  const endOfTodayMs = now.getTime();
  const dateLabel = istNow.toLocaleDateString("hi-IN", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC"
  });
  const endTimeLabel = now.toLocaleTimeString("hi-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone: "Asia/Kolkata"
  });

  return {
    startOfTodayMs,
    endOfTodayMs,
    dateLabel,
    timeRangeLabel: `${dateLabel} (रात 12:00 AM से ${endTimeLabel} तक)`
  };
}

// किसी ऑब्जेक्ट/लिस्ट में से केवल आज के (startMs से endMs तक) आइटम ही निकालें
function filterTodayEntries(obj, startMs, endMs) {
  if (!obj) return [];
  const items = Array.isArray(obj) ? obj : Object.values(obj);
  return items.filter((item) => {
    if (!item || typeof item !== "object") return false;
    const rawTime = item.time || item.timestamp || item.date || item.lastSeen;
    if (!rawTime) return false;
    const t = Number(rawTime);
    if (Number.isNaN(t)) return false;
    const ms = t < 1e12 ? t * 1000 : t;
    return ms >= startMs && ms <= endMs;
  });
}

// दूरी निकालने का फॉर्मूला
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

// सबसे ज़्यादा कॉल, सबसे ज़्यादा मैसेज (Instagram/WhatsApp/आदि), और टॉप ऐप निकालने का फंक्शन
function computeTopHighlights(simCalls, socialCalls, socialMessages, appUsage) {
  // 1. टॉप SIM कॉलर
  const callerStats = {};
  for (const c of simCalls) {
    const name = (c.name || c.number || c.contact || "अज्ञात").trim();
    const dur = Number(c.duration || c.durationSec || 0);
    if (!callerStats[name]) callerStats[name] = { count: 0, duration: 0 };
    callerStats[name].count += 1;
    callerStats[name].duration += dur;
  }
  const topSimCaller = Object.entries(callerStats).sort(
    (a, b) => b[1].count - a[1].count || b[1].duration - a[1].duration
  )[0];

  // 2. टॉप सोशल मीडिया कॉलर
  const socialCallStats = {};
  for (const c of socialCalls) {
    const key = `${c.app || "App"}: ${(c.sender || c.name || c.title || "अज्ञात").trim()}`;
    socialCallStats[key] = (socialCallStats[key] || 0) + 1;
  }
  const topSocialCaller = Object.entries(socialCallStats).sort((a, b) => b[1] - a[1])[0];

  // 3. टॉप मैसेज भेजने वाला (Instagram, WhatsApp या कोई भी ऐप)
  const msgStats = {};
  for (const m of socialMessages) {
    const key = `${m.app || "App"}: ${(m.sender || m.title || m.from || "अज्ञात").trim()}`;
    msgStats[key] = (msgStats[key] || 0) + 1;
  }
  const topMessenger = Object.entries(msgStats).sort((a, b) => b[1] - a[1])[0];

  // 4. सबसे ज़्यादा चलने वाला ऐप
  const topApp = Object.entries(appUsage || {})
    .filter(([, sec]) => Number(sec) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]))[0];

  return {
    topSimCaller: topSimCaller
      ? `${topSimCaller[0]} (${topSimCaller[1].count} कॉल, कुल ${topSimCaller[1].duration} सेकंड)`
      : "कोई रिकॉर्ड नहीं",
    topSocialCaller: topSocialCaller
      ? `${topSocialCaller[0]} (${topSocialCaller[1]} बार)`
      : "कोई रिकॉर्ड नहीं",
    topMessenger: topMessenger
      ? `${topMessenger[0]} (${topMessenger[1]} मैसेज)`
      : "कोई रिकॉर्ड नहीं",
    topApp: topApp
      ? `${topApp[0]} (${Math.floor(topApp[1] / 60)} मिनट)`
      : "कोई रिकॉर्ड नहीं"
  };
}

// AI रिपोर्ट जनरेशन: सभी Keys पर बारी-बारी से और कुल 4 राउंड तक रीट्राई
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
      console.log(`सभी API Keys इस राउंड में फेल रहीं। ${round}/${maxRounds} के बाद 10 सेकंड रुककर फिर से कोशिश कर रहे हैं...`);
      await sleep(10000);
    }
  }
  return null;
}

// ईमेल भेजने का फंक्शन: फेल होने पर 4 बार रीट्राई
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

  const { startOfTodayMs, endOfTodayMs, dateLabel, timeRangeLabel } = getTodayRangeIST();
  console.log(`फ़िल्टर रेंज: ${timeRangeLabel}`);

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

    const todaySimCalls = filterTodayEntries(dev.simCalls, startOfTodayMs, endOfTodayMs);
    const todaySocialCalls = filterTodayEntries(dev.socialCalls, startOfTodayMs, endOfTodayMs);
    const todaySocialMessages = filterTodayEntries(dev.socialMessages, startOfTodayMs, endOfTodayMs);
    const todayAlerts = filterTodayEntries(dev.alerts, startOfTodayMs, endOfTodayMs);
    const todayLocations = filterTodayEntries(dev.locationHistory, startOfTodayMs, endOfTodayMs);
    const appUsage = dev.appUsageSeconds || dev.appUsage || {};

    const topHighlights = computeTopHighlights(
      todaySimCalls,
      todaySocialCalls,
      todaySocialMessages,
      appUsage
    );

    const todayData = {
      deviceName: devName,
      manufacturer: dev.manufacturer || "",
      batteryLevel: dev.batteryLevel,
      lastActive: dev.lastActive,
      posture: dev.posture || "",
      liveLocation: dev.liveLocation || null,
      appUsageSeconds: appUsage,
      reportRange: timeRangeLabel,
      topHighlights,
      todaySimCalls,
      todaySocialCalls,
      todaySocialMessages,
      todayAlerts,
      todayLocationCount: todayLocations.length
    };

    const totalKm = calcDistanceKm(todayLocations);
    const locationStatus =
      totalKm < 0.2 ? "🏠 घर / एक ही जगह स्थिर" : `🚗 सफ़र किया (~${totalKm} km)`;

    console.log(`[START] (${i + 1}/${deviceIds.length}) ${devName} -> कॉल: ${todaySimCalls.length}, मैसेज: ${todaySocialMessages.length}, अलर्ट: ${todayAlerts.length}`);

    const prompt = `
तुम "Family Safety 3D" ऐप के AI रिपोर्ट जनरेटर हो।
नीचे केवल **${timeRangeLabel}** का फ़िल्टर किया हुआ JSON डेटा है:
${JSON.stringify(todayData)}

अतिरिक्त गणना:
- स्थान स्थिति: ${locationStatus}
- कुल तय दूरी: ${totalKm} km

सबसे ज़्यादा एक्टिविटी (पहले से निकाला गया):
- सबसे ज़्यादा SIM कॉल: ${topHighlights.topSimCaller}
- सबसे ज़्यादा सोशल कॉल: ${topHighlights.topSocialCaller}
- सबसे ज़्यादा मैसेज (Instagram/WhatsApp आदि): ${topHighlights.topMessenger}
- सबसे ज़्यादा चला ऐप: ${topHighlights.topApp}

सख़्त निर्देश (Mandatory Rules):
1. पूरी रिपोर्ट शुद्ध हिंदी (Devanagari script) में लिखो। कोई उर्दू/अरबी या टूटे अक्षर बिल्कुल मत लिखो।
2. सबसे ऊपर साफ़ लिखो: **"रिपोर्ट अवधि: ${timeRangeLabel}"**।
3. **🏆 सबसे ज़्यादा एक्टिविटी (Top Highlights):** हीरो हेडर के ठीक नीचे एक अलग से आकर्षक सुनहरे/नीले बॉर्डर वाला **"🏆 आज के टॉप हाईलाइट्स"** कार्ड बनाओ जिसमें ऊपर दी गई चारों चीज़ें (सबसे ज़्यादा SIM कॉल, सोशल कॉल, Instagram/WhatsApp मैसेज, और टॉप ऐप) बड़े और बोल्ड अक्षरों में चमकती हुई दिखें।
4. नीचे की सभी टेबल/लिस्ट (ऐप यूसेज, SIM कॉल, सोशल कॉल और मैसेज) में जो भी आइटम **सबसे ज़्यादा** है (top count / top duration), उस रो को **हल्के सुनहरे/पीले बैकग्राउंड या बॉर्डर और \`🔥 TOP\` बैज** के साथ अच्छे से हाईलाइट करो ताकि एक नज़र में दिख जाए।
5. अगर किसी सेक्शन में कोई डेटा न हो (0 कॉल/मैसेज), तो साफ़ लिखो **"इस अवधि में कोई रिकॉर्ड नहीं मिला"**।
6. शॉर्ट समरी या "आदि / etc." बिल्कुल मत लिखो। डेटा में जितने भी आइटम हैं, हर एक का पूरा विवरण दिखाओ।
7. प्रीमियम 3D डार्क-मोड HTML ईमेल (inline CSS और table layout, Gmail मोबाइल फ्रेंडली) बनाओ जिसमें ये सभी सेक्शन हों:
   - हीरो हेडर: डिवाइस का नाम, बैटरी (%), आख़िरी सक्रिय समय (IST), और स्थिति (posture)।
   - 🏆 आज के टॉप हाईलाइट्स कार्ड (सबसे ज़्यादा कॉल, मैसेज और ऐप)।
   - लोकेशन और दूरी: स्थान स्थिति (${locationStatus}), कुल दूरी (${totalKm} km), और Google Maps लिंक बटन।
   - ऐप यूसेज (appUsageSeconds): समय को घंटा, मिनट, सेकंड (hr, min, sec) में बदलकर सबसे ज़्यादा चलने वाले ऐप ऊपर दिखाओ।
   - SIM कॉल का पूरा विवरण (todaySimCalls): हर कॉल का नाम/नंबर, प्रकार, काउंट और अवधि।
   - सोशल मीडिया कॉल और मैसेज (todaySocialCalls, todaySocialMessages): ऐप, भेजने वाला और पूरा टेक्स्ट।
   - सुरक्षा अलर्ट (todayAlerts): समय, प्रकार और पूरा संदेश।

केवल शुद्ध HTML कोड (<!DOCTYPE html> से </html> तक) दो। कोई अतिरिक्त टेक्स्ट या \`\`\`html मत लिखो।
    `;

    const html = await callGeminiWithRetry(prompt, apiKeys, model, i, 4);
    if (!html) {
      console.log(`[FAIL] ${devName} के लिए AI HTML नहीं बन सका।`);
      continue;
    }

    const subject = `🛡️ रिपोर्ट (${dateLabel}): ${devName} [${id.slice(-4)}]`;

    await sendMailWithRetry(
      transporter,
      { from: GMAIL_USER, to: recipients, subject, html },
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
