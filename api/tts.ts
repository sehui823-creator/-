import { GoogleGenAI } from '@google/genai';

interface VercelReq {
  method?: string;
  body?: unknown;
}

interface VercelRes {
  status: (code: number) => VercelRes;
  json: (body: unknown) => void;
}

function wrapPcm16ToWav(pcmBuffer: Buffer, sampleRate = 24000, channels = 1): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
}

export default async function handler(req: VercelReq, res: VercelRes) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method Not Allowed' });
    return;
  }

  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      res.status(500).json({
        error:
          '수정한 대사의 새 영어 음성 합성을 위해 Vercel 환경 변수(GEMINI_API_KEY)가 필요합니다. 기본 대사는 API 키 없이도 바로 생성·재생됩니다.',
      });
      return;
    }

    const body =
      typeof req.body === 'string'
        ? (JSON.parse(req.body) as { text?: string; speaker?: string; brisk?: boolean })
        : ((req.body || {}) as { text?: string; speaker?: string; brisk?: boolean });

    const cleanText = String(body.text || '').trim();
    if (!cleanText) {
      res.status(400).json({ error: '음성으로 변환할 영어 대사가 비어 있습니다.' });
      return;
    }

    const voiceName = body.speaker === 'B' ? 'Puck' : 'Kore';
    const promptText = body.brisk
      ? `Speak clearly at a brisk, slightly faster natural conversational pace: ${cleanText}`
      : cleanText;

    const aiBeta = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
    });

    const ttsModels = ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'] as const;
    let lastErr: unknown;

    for (const model of ttsModels) {
      try {
        const response = await aiBeta.models.generateContent({
          model,
          contents: promptText,
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
          },
        });

        const inlinePart = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
        const base64Audio = inlinePart?.data;
        if (!base64Audio) {
          throw new Error(`음성 생성 결과가 비어 있습니다: "${cleanText}"`);
        }

        const rawBuf = Buffer.from(base64Audio, 'base64');
        const mime = (inlinePart?.mimeType || 'audio/wav').toLowerCase();
        const isRiffWav =
          rawBuf.length >= 4 && rawBuf.subarray(0, 4).toString('ascii') === 'RIFF';

        let wavBuf: Buffer = rawBuf;
        if (!isRiffWav || mime.includes('l16') || mime.includes('pcm')) {
          const rateMatch = mime.match(/rate=(\d+)/);
          const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
          wavBuf = wrapPcm16ToWav(rawBuf, sampleRate, 1);
        }

        res.status(200).json({
          audioBase64: wavBuf.toString('base64'),
          mimeType: 'audio/wav',
        });
        return;
      } catch (err) {
        lastErr = err;
        const msg = String((err as { message?: string })?.message || err || '').toLowerCase();
        if (msg.includes('429') || msg.includes('resource_exhausted') || msg.includes('quota')) {
          continue;
        }
        throw err;
      }
    }

    const finalMsg =
      lastErr instanceof Error ? lastErr.message : String(lastErr || 'TTS 생성 실패');
    res.status(429).json({
      error:
        finalMsg.toLowerCase().includes('quota') ||
        finalMsg.toLowerCase().includes('429') ||
        finalMsg.toLowerCase().includes('resource_exhausted')
          ? '무료 API 등급의 일일 TTS 음성 생성 한도를 초과했습니다. 잠시 후 다시 시도해 주세요.'
          : finalMsg,
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : '영어 음성 생성 중 오류가 발생했습니다.',
    });
  }
}
