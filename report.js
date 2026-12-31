const nodemailer = require("nodemailer");

const FIREBASE_DB = "https://family-safety-3d-default-rtdb.firebaseio.com";
const GMAIL_USER = process.env.GMAIL_USER;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;

// दूरी निकालने का फॉर्मूला (KM में)
function calcDistanceKm(historyObj) {
  if (!historyObj) return 0;
  const pts = Object.values(historyObj)
    .filter(p => p && p.lat && p.lng)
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

async function callGeminiWithFallback(prompt, apiKeys, model) {
  for (const key of apiKeys) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
      });
      const json = await res.json();
      const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text) return text.replace(/```html/g, "").replace(/```/g, "").trim();
    } catch (e) {
      console.log("Key failed, trying next key...");
    }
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
  const apiKeys = Array.isArray(aiConfig.apiKeys) ? aiConfig.apiKeys : [];
  const model = aiConfig.model || "gemini-2.5-flash";

  if (!devices) return console.log("No devices found.");
  if (apiKeys.length === 0) return console.log("No API keys found in admin panel.");

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD }
  });

  for (const id of Object.keys(devices)) {
    const dev = devices[id];
    const emails = Array.isArray(dev.reportEmails)
      ? dev.reportEmails
      : dev.reportEmail
      ? [dev.reportEmail]
      : [];
    const recipients = emails.filter(e => e && e.includes("@")).join(",");
    if (!recipients) continue;

    const totalKm = calcDistanceKm(dev.locationHistory);
    const locationStatus = totalKm < 0.2 ? "🏠 घर / एक ही जगह स्थिर" : `🚗 बाहर सफ़र (~${totalKm} km)`;

    const prompt = `
तुम "Family Safety 3D" ऐप के AI रिपोर्ट जनरेटर हो।
इस मोबाइल का पूरा JSON डेटा नीचे है:
${JSON.stringify(dev)}

अतिरिक्त गणना:
- स्थान स्थिति: ${locationStatus}
- कुल दूरी: ${totalKm} km

सख़्त निर्देश (Mandatory Rules):
1. पूरी रिपोर्ट शुद्ध हिंदी (Devanagari script) में लिखो। कोई भी उर्दू/अरबी अक्षर (जैसे "حال ہی میں" या टूटे हुए अक्षर) बिल्कुल मत लिखो।
2. शॉर्ट समरी या "आदि / etc." बिल्कुल मत लिखो। डेटा में जितना भी विवरण है, हर एक आइटम का **पूरा विवरण** साफ़ टेबल या कार्ड में दिखाओ।
3. **प्रीमियम 3D डार्क-मोड HTML ईमेल** (inline CSS और table layout, Gmail मोबाइल फ्रेंडली) बनाओ जिसमें ये सभी सेक्शन ऊपर से नीचे तक पूरे विवरण के साथ हों:
   - **हीरो हेडर और डिवाइस स्थिति:** डिवाइस का नाम (deviceName), निर्माता (manufacturer), बैटरी स्तर (%), आख़िरी सक्रिय समय (साफ़ तारीख़ और समय IST में), और स्थिति (posture)।
   - **स्मार्ट लोकेशन और यात्रा विवरण:** स्थान स्थिति (${locationStatus}), कुल दूरी (${totalKm} km), मौजूदा लोकेशन (lat, lng) और Google Maps लाइव लिंक बटन।
   - **डिजिटल वेलबीइंग और ऐप यूसेज (appUsageSeconds / appUsage):** समय को घंटा, मिनट और सेकंड (hr, min, sec) में बदलकर हर ऐप का पूरा नाम और समय दिखाओ (सबसे ज़्यादा चलने वाले ऐप ऊपर)।
   - **SIM कॉल का पूरा विवरण (simCalls):** हर एक कॉल की अलग लाइन/रो—नाम/नंबर, प्रकार (Incoming/Outgoing/Missed), समय और कॉल अवधि। कोई नाम या कॉल मत छोड़ो।
   - **सोशल मीडिया कॉल और मैसेज का पूरा विवरण (socialCalls, socialMessages):**
     - हर कॉल किस ऐप (WhatsApp/Instagram आदि) से आई, किसके द्वारा और कब—पूरा लिखो।
     - हर मैसेज/नोटिफिकेशन में **किस ऐप से आया, किसने भेजा (Sender/Title), समय, और मैसेज में असल में क्या लिखा था (पूरा टेक्स्ट/कंटेंट)**—सब कुछ ज्यों का त्यों दिखाओ। 'मुख्य संदेश' लिखकर छोटा मत करो।
   - **सुरक्षा अलर्ट और चेतावनियाँ (alerts):** हर अलर्ट का प्रकार, समय और उसमें लिखा हुआ **पूरा संदेश** अलग-अलग दिखाओ।

केवल शुद्ध HTML कोड (<!DOCTYPE html> से </html> तक) दो। कोई अतिरिक्त टेक्स्ट या \`\`\`html मत लिखो।
    `;

    const html = await callGeminiWithFallback(prompt, apiKeys, model);
    if (!html) {
      console.log(`Failed to generate report for ${id}`);
      continue;
    }

    await transporter.sendMail({
      from: GMAIL_USER,
      to: recipients,
      subject: `🛡️ Family Safety 3D पूरी रिपोर्ट: ${dev.deviceName || id}`,
      html
    });
    console.log(`Sent report for ${dev.deviceName || id} to ${recipients}`);
  }
}

main().catch(console.error);
