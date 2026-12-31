const nodemailer = require("nodemailer");

const FIREBASE_DB = "https://family-safety-3d-default-rtdb.firebaseio.com";
const GMAIL_USER = process.env.GMAIL_USER;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// आज की तारीख़ (IST) की शुरुआत (12:00:00 AM) और अभी का समय निकालने का फंक्शन
function getTodayRangeIST() {
  const now = new Date();
  // भारत के समय (UTC + 5:30) में अभी की तारीख़ निकालें
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(now.getTime() + istOffsetMs);

  const year = istNow.getUTCFullYear();
  const month = istNow.getUTCMonth();
  const day = istNow.getUTCDate();

  // आज सुबह 12:00:00 AM (IST) का UTC Timestamp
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
    // सेकंड में हो तो मिलीसेकंड में बदलें
    const ms = t < 1e12 ? t * 1000 : t;
    return ms >= startMs && ms <= endMs;
  });
}

// दूरी निकालने का फॉर्मूला (केवल आज की लोकेशन हिस्ट्री से)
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

async function callGeminiWithFallback(prompt, apiKeys, model, startIndex = 0) {
  const total = apiKeys.length;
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
      console.log(`API Key ${keyIndex + 1} error:`, json?.error?.message || "Empty response");
    } catch (e) {
      console.log(`API Key ${keyIndex + 1} failed:`, e.message);
    }
    await sleep(2000);
  }
  return null;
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
  console.log(`फ़िल्टर रेंज (केवल आज): ${timeRangeLabel}`);

  const deviceIds = Object.keys(devices);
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

    // केवल आज की तारीख़ का फ़िल्टर किया हुआ डेटा
    const todaySimCalls = filterTodayEntries(dev.simCalls, startOfTodayMs, endOfTodayMs);
    const todaySocialCalls = filterTodayEntries(dev.socialCalls, startOfTodayMs, endOfTodayMs);
    const todaySocialMessages = filterTodayEntries(dev.socialMessages, startOfTodayMs, endOfTodayMs);
    const todayAlerts = filterTodayEntries(dev.alerts, startOfTodayMs, endOfTodayMs);
    const todayLocations = filterTodayEntries(dev.locationHistory, startOfTodayMs, endOfTodayMs);

    const todayData = {
      deviceName: devName,
      manufacturer: dev.manufacturer || "",
      batteryLevel: dev.batteryLevel,
      lastActive: dev.lastActive,
      posture: dev.posture || "",
      liveLocation: dev.liveLocation || null,
      appUsageSeconds: dev.appUsageSeconds || dev.appUsage || {},
      reportRange: timeRangeLabel,
      todaySimCalls,
      todaySocialCalls,
      todaySocialMessages,
      todayAlerts,
      todayLocationCount: todayLocations.length
    };

    const totalKm = calcDistanceKm(todayLocations);
    const locationStatus =
      totalKm < 0.2 ? "🏠 घर / एक ही जगह स्थिर" : `🚗 आज सफ़र किया (~${totalKm} km)`;

    console.log(`[START] (${i + 1}/${deviceIds.length}) ${devName} -> आज के कॉल: ${todaySimCalls.length}, मैसेज: ${todaySocialMessages.length}, अलर्ट: ${todayAlerts.length}`);

    const prompt = `
तुम "Family Safety 3D" ऐप के AI रिपोर्ट जनरेटर हो।
नीचे केवल **आज की तारीख़ (${timeRangeLabel})** का फ़िल्टर किया हुआ JSON डेटा है:
${JSON.stringify(todayData)}

अतिरिक्त गणना (केवल आज):
- स्थान स्थिति: ${locationStatus}
- आज तय दूरी: ${totalKm} km

सख़्त निर्देश (Mandatory Rules):
1. पूरी रिपोर्ट शुद्ध हिंदी (Devanagari script) में लिखो। कोई उर्दू/अरबी या टूटे अक्षर बिल्कुल मत लिखो।
2. सबसे ऊपर साफ़ लिखो: **"रिपोर्ट अवधि: ${timeRangeLabel}"**। कल या पुरानी तारीख़ का कोई भी ज़िक्र मत करो।
3. अगर आज किसी सेक्शन में कोई डेटा न हो (जैसे 0 कॉल या 0 मैसेज), तो साफ़ लिखो **"आज इस अवधि में कोई रिकॉर्ड नहीं मिला"**।
4. शॉर्ट समरी या "आदि / etc." बिल्कुल मत लिखो। डेटा में जितने भी आइटम हैं, हर एक का पूरा विवरण दिखाओ।
5. प्रीमियम 3D डार्क-मोड HTML ईमेल (inline CSS और table layout, Gmail मोबाइल फ्रेंडली) बनाओ जिसमें ये सभी सेक्शन हों:
   - हीरो हेडर: डिवाइस का नाम, बैटरी (%), आख़िरी सक्रिय समय (IST), और स्थिति (posture)।
   - आज की लोकेशन और दूरी: स्थान स्थिति (${locationStatus}), आज कुल दूरी (${totalKm} km), और Google Maps लिंक बटन।
   - आज का ऐप यूसेज (appUsageSeconds): समय को घंटा, मिनट, सेकंड (hr, min, sec) में बदलकर सबसे ज़्यादा चलने वाले ऐप ऊपर दिखाओ।
   - आज के SIM कॉल का पूरा विवरण (todaySimCalls): हर कॉल का नाम/नंबर, प्रकार, काउंट और अवधि।
   - आज के सोशल मीडिया कॉल और मैसेज (todaySocialCalls, todaySocialMessages): ऐप, भेजने वाला और पूरा टेक्स्ट।
   - आज के सुरक्षा अलर्ट (todayAlerts): समय, प्रकार और पूरा संदेश।

केवल शुद्ध HTML कोड (<!DOCTYPE html> से </html> तक) दो। कोई अतिरिक्त टेक्स्ट या \`\`\`html मत लिखो।
    `;

    const html = await callGeminiWithFallback(prompt, apiKeys, model, i);
    if (!html) {
      console.log(`[FAIL] ${devName} के लिए AI HTML नहीं बन सका।`);
      continue;
    }

    const subject = `🛡️ आज की रिपोर्ट (${dateLabel}): ${devName} [${id.slice(-4)}]`;

    try {
      await transporter.sendMail({
        from: GMAIL_USER,
        to: recipients,
        subject,
        html
      });
      console.log(`[SUCCESS] ${devName} की आज की रिपोर्ट भेज दी गई -> ${recipients}`);
    } catch (mailErr) {
      console.log(`[MAIL ERROR] ${devName}:`, mailErr.message);
    }

    if (i < deviceIds.length - 1) {
      await sleep(5000);
    }
  }

  console.log("सभी डिवाइस प्रोसेस हो गए।");
}

main().catch(console.error);
