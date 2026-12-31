const nodemailer = require("nodemailer");

const FIREBASE_DB = "https://family-safety-3d-default-rtdb.firebaseio.com";
const GMAIL_USER = process.env.GMAIL_USER;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;

// इंतज़ार करने का छोटा फंक्शन (API Rate Limit से बचने के लिए)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// दूरी निकालने का फॉर्मूला (KM में)
function calcDistanceKm(historyObj) {
  if (!historyObj) return 0;
  const pts = Object.values(historyObj)
    .filter((p) => p && p.lat && p.lng)
    .sort((a, b) => (a.time || 0) - (b.time || 0));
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

// reportEmails चाहे Array हो, Object हो या String—सब में से ईमेल निकालेगा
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

// सभी API Keys को बारी-बारी से और रीट्राई के साथ चलाएगा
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
      console.log(`API Key ${keyIndex + 1} response empty or error:`, json?.error?.message || "Unknown");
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

  const deviceIds = Object.keys(devices);
  console.log(`कुल ${deviceIds.length} डिवाइस मिले: ${deviceIds.join(", ")}`);

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD }
  });

  const istTime = new Date().toLocaleString("hi-IN", { timeZone: "Asia/Kolkata" });

  for (let i = 0; i < deviceIds.length; i++) {
    const id = deviceIds[i];
    const dev = devices[id];
    const emails = extractEmails(dev);

    if (emails.length === 0) {
      console.log(`[SKIP] ${id} (${dev.deviceName || "Unknown"}) - कोई ईमेल नहीं जुड़ा।`);
      continue;
    }

    const recipients = emails.join(",");
    const devName = dev.deviceName || id;
    console.log(`[START] (${i + 1}/${deviceIds.length}) ${devName} के लिए रिपोर्ट बन रही है -> ${recipients}`);

    const totalKm = calcDistanceKm(dev.locationHistory);
    const locationStatus = totalKm < 0.2 ? "🏠 घर / एक ही जगह स्थिर" : `🚗 बाहर सफ़र (~${totalKm} km)`;

    const prompt = `
तुम "Family Safety 3D" ऐप के AI रिपोर्ट जनरेटर हो।
इस मोबाइल का पूरा JSON डेटा नीचे है:
${JSON.stringify(dev)}

अतिरिक्त गणना:
- स्थान स्थिति: ${locationStatus}
- कुल दूरी: ${totalKm} km
- रिपोर्ट समय (IST): ${istTime}

सख़्त निर्देश (Mandatory Rules):
1. पूरी रिपोर्ट शुद्ध हिंदी (Devanagari script) में लिखो। कोई भी उर्दू/अरबी अक्षर या टूटे अक्षर बिल्कुल मत लिखो।
2. शॉर्ट समरी या "आदि / etc." बिल्कुल मत लिखो। डेटा में जितना भी विवरण है, हर एक आइटम का पूरा विवरण साफ़ टेबल या कार्ड में दिखाओ।
3. प्रीमियम 3D डार्क-मोड HTML ईमेल (inline CSS और table layout, Gmail मोबाइल फ्रेंडली) बनाओ जिसमें ये सभी सेक्शन ऊपर से नीचे तक पूरे विवरण के साथ हों:
   - हीरो हेडर और डिवाइस स्थिति: डिवाइस का नाम (deviceName), निर्माता (manufacturer), बैटरी स्तर (%), आख़िरी सक्रिय समय (IST में), और स्थिति (posture)।
   - स्मार्ट लोकेशन और यात्रा विवरण: स्थान स्थिति (${locationStatus}), कुल दूरी (${totalKm} km), मौजूदा लोकेशन (lat, lng) और Google Maps लाइव लिंक बटन।
   - डिजिटल वेलबीइंग और ऐप यूसेज (appUsageSeconds / appUsage): समय को घंटा, मिनट और सेकंड (hr, min, sec) में बदलकर हर ऐप का पूरा नाम और समय दिखाओ।
   - SIM कॉल का पूरा विवरण (simCalls): हर कॉल की अलग रो—नाम/नंबर, प्रकार, काउंट, और अवधि।
   - सोशल मीडिया कॉल और मैसेज लॉग (socialCalls, socialMessages): हर कॉल और हर मैसेज/नोटिफिकेशन का ऐप, भेजने वाला और पूरा टेक्स्ट दिखाओ।
   - सुरक्षा अलर्ट और चेतावनियाँ (alerts): हर अलर्ट का प्रकार, समय और पूरा संदेश अलग-अलग दिखाओ।

केवल शुद्ध HTML कोड (<!DOCTYPE html> से </html> तक) दो। कोई अतिरिक्त टेक्स्ट या \`\`\`html मत लिखो।
    `;

    // हर डिवाइस अलग API Key से शुरू करेगा ताकि लोड बंट जाए
    const html = await callGeminiWithFallback(prompt, apiKeys, model, i);
    if (!html) {
      console.log(`[FAIL] ${devName} के लिए AI HTML नहीं बन सका।`);
      continue;
    }

    // हर डिवाइस का अलग सब्जेक्ट ताकि Gmail उन्हें एक थ्रेड में न जोड़े
    const subject = `🛡️ Family Safety 3D: ${devName} [${id.slice(-4)}] • ${istTime}`;

    try {
      await transporter.sendMail({
        from: GMAIL_USER,
        to: recipients,
        subject,
        html
      });
      console.log(`[SUCCESS] ${devName} की रिपोर्ट भेज दी गई -> ${recipients}`);
    } catch (mailErr) {
      console.log(`[MAIL ERROR] ${devName}:`, mailErr.message);
    }

    // अगले डिवाइस से पहले 5 सेकंड रुकें (API Limit से बचने के लिए)
    if (i < deviceIds.length - 1) {
      await sleep(5000);
    }
  }

  console.log("सभी डिवाइस प्रोसेस हो गए।");
}

main().catch(console.error);
