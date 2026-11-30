require('dotenv').config();
const express = require('express');
const line = require('@line/bot-sdk');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { EdgeTTS } = require('edge-tts-universal');
const fs = require('fs');
const path = require('path');

const app = express();

// 靜態音訊資料夾（提供 HTTPS 音檔給 LINE 播放）
const audioDir = path.join(__dirname, 'public', 'audio');
if (!fs.existsSync(audioDir)) fs.mkdirSync(audioDir, { recursive: true });
app.use('/audio', express.static(audioDir));

// 健康檢查路由（給防休眠服務用）
app.get('/', (req, res) => res.send('《藥有保庇》銀髮用藥與防詐語音守護神 運作中！'));

const lineConfig = {
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.LINE_CHANNEL_SECRET,
};
const client = new line.messagingApi.MessagingApiClient(lineConfig);
const blobClient = new line.messagingApi.MessagingApiBlobClient(lineConfig);

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const model = genAI.getGenerativeModel({
  model: 'gemini-2.5-flash',
  generationConfig: { responseMimeType: 'application/json' },
});

const SYSTEM_PROMPT = `
你是一位充滿耐心、溫暖的「台灣銀髮資訊守護員」，專門幫阿公阿嬤看懂藥袋、醫院通知單或可疑簡訊。
請分析使用者傳來的圖片或文字，嚴格輸出純 JSON 格式（不要加 \`\`\`json 標記）：
{
  "category": "類別（例如：用藥安全、防詐警報、就醫提醒）",
  "risk_level": "danger 或 safe",
  "title": "大標題（10字內，例如：高血壓藥袋說明、小心！這是詐騙簡訊）",
  "what_is_this": "用最白話、溫暖的口吻說明這是什麼（35字內）",
  "action_guide": "具體怎麼做（35字內，例如：每天早上飯後吃1顆；或：千萬別點連結，直接刪除）",
  "speech_script": "唸給長輩聽的口語語音稿（約65字）。開頭先安撫情緒（如：阿公阿嬤別擔心），語氣像親切的孫子，完全不要有英文或艱澀醫學名詞。"
}
`;

app.post('/webhook', line.middleware(lineConfig), async (req, res) => {
  res.status(200).end();

  for (const event of req.body.events) {
    if (event.type !== 'message') continue;

    try {
      let aiResult;

      // 1. 圖片辨識（拍藥袋、截圖簡訊）
      if (event.message.type === 'image') {
        const stream = await blobClient.getMessageContent(event.message.id);
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        const base64Image = Buffer.concat(chunks).toString('base64');

        const result = await model.generateContent([
          SYSTEM_PROMPT,
          { inlineData: { data: base64Image, mimeType: 'image/jpeg' } },
        ]);
        aiResult = JSON.parse(result.response.text());
      }
      // 2. 文字與內建一鍵測試範例
      else if (event.message.type === 'text') {
        let userText = event.message.text.trim();

        if (userText.includes('測試範例1') || userText === '藥袋範例') {
          userText = '藥名：脈優錠 Norvasc 5mg。適應症：高血壓、心絞痛。用法用量：每日一次，每次一錠，早上飯後服用。副作用：可能出現輕微水腫、頭暈，起身請放慢動作。';
        } else if (userText.includes('測試範例2') || userText === '防詐範例') {
          userText = '【中華郵政通知】您的包裹因地址不詳無法投遞，請於24小時內點擊以下連結確認地址並補繳運費30元，否則將退回：http://tw-post-verify.xyz';
        }

        const result = await model.generateContent([SYSTEM_PROMPT, `請幫長輩解讀這段內容：\n${userText}`]);
        aiResult = JSON.parse(result.response.text());
      } else {
        continue;
      }

      // 3. 生成台灣親切女聲語音（語速放慢 15%）
      const fileName = `voice_${Date.now()}.mp3`;
      const filePath = path.join(audioDir, fileName);
      const tts = new EdgeTTS(aiResult.speech_script, 'zh-TW-HsiaoChenNeural', { rate: '-15%' });
      const audioBuffer = await tts.synthesize();
      fs.writeFileSync(filePath, Buffer.from(await audioBuffer.audio.arrayBuffer()));

      const baseUrl = (process.env.BASE_URL || `https://${req.headers.host}`).replace(/\/$/, '');
      const audioUrl = `${baseUrl}/audio/${fileName}`;
      const isDanger = aiResult.risk_level === 'danger';

      // 準備「一鍵轉傳給家人確認」的分享文字
      const shareText = encodeURIComponent(
        `【藥有保庇・暖心報平安】\n📌 ${aiResult.title}\n💡 說明：${aiResult.what_is_this}\n👉 建議：${aiResult.action_guide}`
      );

      // 4. 回傳高對比大字圖卡（含分享按鈕） + 語音訊息
      await client.replyMessage({
        replyToken: event.replyToken,
        messages: [
          {
            type: 'flex',
            altText: `【${aiResult.category}】${aiResult.title}`,
            contents: {
              type: 'bubble',
              header: {
                type: 'box',
                layout: 'vertical',
                backgroundColor: isDanger ? '#C62828' : '#1B5E20',
                paddingAll: '18px',
                contents: [
                  { type: 'text', text: `📢 ${aiResult.category}`, color: '#FFD54F', weight: 'bold', size: 'md' },
                  { type: 'text', text: aiResult.title, color: '#FFFFFF', weight: 'bold', size: 'xl', wrap: true, margin: 'sm' },
                ],
              },
              body: {
                type: 'box',
                layout: 'vertical',
                spacing: 'md',
                paddingAll: '18px',
                contents: [
                  { type: 'text', text: '💡 這是什麼？', weight: 'bold', size: 'lg', color: '#333333' },
                  { type: 'text', text: aiResult.what_is_this, size: 'lg', wrap: true, color: '#111111' },
                  { type: 'separator', margin: 'md' },
                  { type: 'text', text: isDanger ? '⚠️ 千萬要注意：' : '✅ 該怎麼做：', weight: 'bold', size: 'lg', color: isDanger ? '#C62828' : '#1B5E20' },
                  { type: 'text', text: aiResult.action_guide, size: 'lg', weight: 'bold', wrap: true, color: '#111111' },
                ],
              },
              footer: {
                type: 'box',
                layout: 'vertical',
                contents: [
                  {
                    type: 'button',
                    style: 'primary',
                    color: isDanger ? '#D32F2F' : '#2E7D32',
                    height: 'md',
                    action: {
                      type: 'uri',
                      label: '📤 轉傳給家人確認',
                      uri: `https://line.me/R/share?text=${shareText}`,
                    },
                  },
                ],
              },
            },
          },
          {
            type: 'audio',
            originalContentUrl: audioUrl,
            duration: 15000,
          },
        ],
      });
    } catch (err) {
      console.error('處理錯誤:', err);
    }
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
