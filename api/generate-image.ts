import { GoogleGenAI } from '@google/genai';

interface VercelReq {
  method?: string;
  body?: unknown;
}

interface VercelRes {
  status: (code: number) => VercelRes;
  json: (body: unknown) => void;
}

const STYLE_PROMPTS: Record<string, string> = {
  '2d-animation':
    'Soft pastel 2D hand-drawn slice-of-life animation, clean warm linework, cozy colors',
  clay: 'Charming pastel claymation stop-motion animation, tactile handmade clay textures, soft studio lighting',
  watercolor:
    'Warm pastel watercolor storybook illustration, gentle brush textures on textured paper',
  'live-action':
    'Warm cinematic live-action Korean campus indie film still, natural daylight, soft pastel color grading',
};

export default async function handler(req: VercelReq, res: VercelRes) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method Not Allowed' });
    return;
  }

  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      res.status(500).json({
        error: 'Vercel 환경 변수(GEMINI_API_KEY)가 설정되어 있지 않습니다.',
      });
      return;
    }

    const body =
      typeof req.body === 'string'
        ? (JSON.parse(req.body) as {
            project?: {
              setting: string;
              characters: string;
              style: string;
              beats: Array<{ label: string; sceneDescription: string }>;
            };
            beatIndex?: number;
          })
        : ((req.body || {}) as {
            project?: {
              setting: string;
              characters: string;
              style: string;
              beats: Array<{ label: string; sceneDescription: string }>;
            };
            beatIndex?: number;
          });

    const { project, beatIndex } = body;
    if (!project || typeof beatIndex !== 'number' || !project.beats?.[beatIndex]) {
      res.status(400).json({ error: '유효하지 않은 장면 정보입니다.' });
      return;
    }

    const beat = project.beats[beatIndex];
    const promptStyle = STYLE_PROMPTS[project.style] || STYLE_PROMPTS['2d-animation'];
    const ai = new GoogleGenAI({ apiKey });

    const prompt = `${promptStyle}.
Setting: ${project.setting}
Characters: ${project.characters}
Strict character continuity across all beats:
- Character A must keep the exact same face, dark-brown chin-length bob haircut with wispy bangs, cream off-white long-sleeve sweater, bright tangerine-orange bib apron, and blue jeans.
- Character B must keep the exact same face, neat jet-black medium-short parted hair, muted sage-green pullover hoodie with drawstrings, and dark charcoal pants.
Scene action (${beat.label}): ${beat.sceneDescription}
IMPORTANT: Do NOT render any text, letters, captions, logos, or speech bubbles in the image.`;

    const response = await ai.models.generateContent({
      model: 'gemini-3.1-flash-lite-image',
      contents: { parts: [{ text: prompt }] },
      config: {
        imageConfig: {
          aspectRatio: '16:9',
        },
      },
    });

    let imageBase64: string | undefined;
    let mimeType = 'image/png';
    for (const part of response.candidates?.[0]?.content?.parts ?? []) {
      if (part.inlineData?.data) {
        imageBase64 = part.inlineData.data;
        mimeType = part.inlineData.mimeType || 'image/png';
        break;
      }
    }

    if (!imageBase64) {
      res.status(500).json({ error: '이미지 생성 응답에 이미지 데이터가 없습니다.' });
      return;
    }

    // Return data URL directly so it persists seamlessly in stateless serverless environments
    res.status(200).json({ imageUrl: `data:${mimeType};base64,${imageBase64}` });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const lower = rawMsg.toLowerCase();
    const requiresPaid =
      lower.includes('403') ||
      lower.includes('429') ||
      lower.includes('quota') ||
      lower.includes('billing') ||
      lower.includes('permission_denied');
    res.status(requiresPaid ? 403 : 500).json({
      requiresPaidKey: requiresPaid,
      error: requiresPaid
        ? '새 이미지 생성 모델(gemini-3.1-flash-lite-image)은 유료 API 키가 필요합니다. 기존 일러스트를 사용하거나 직접 이미지를 업로드해 주세요.'
        : `이미지 생성 실패: ${rawMsg}`,
    });
  }
}
