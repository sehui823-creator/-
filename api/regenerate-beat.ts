import { GoogleGenAI, Type } from '@google/genai';

interface VercelReq {
  method?: string;
  body?: unknown;
}

interface VercelRes {
  status: (code: number) => VercelRes;
  json: (body: unknown) => void;
}

interface DialogueLine {
  id: string;
  speaker: 'A' | 'B';
  text: string;
  ko: string;
}

interface StoryboardBeat {
  id: string;
  label: string;
  labelKo: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  sceneDescription: string;
  sceneDescriptionKo: string;
  dialogue: DialogueLine[];
  expressions: string[];
  sourceFilms: string[];
  imageUrl: string;
  customImageBase64?: string;
}

interface ProjectPayload {
  title: string;
  setting: string;
  characters: string;
  situation: string;
  expressions: Array<{ expression: string; meaning: string; movie: string }>;
  beats: StoryboardBeat[];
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
        error: 'Vercel 환경 변수(GEMINI_API_KEY)가 설정되어 있지 않습니다.',
      });
      return;
    }

    const body =
      typeof req.body === 'string'
        ? (JSON.parse(req.body) as {
            project?: ProjectPayload;
            beatIndex?: number;
            instruction?: string;
          })
        : ((req.body || {}) as {
            project?: ProjectPayload;
            beatIndex?: number;
            instruction?: string;
          });

    const { project, beatIndex, instruction } = body;
    if (
      !project ||
      typeof beatIndex !== 'number' ||
      !Array.isArray(project.beats) ||
      !project.beats[beatIndex]
    ) {
      res.status(400).json({ error: '유효하지 않은 장면 번호입니다.' });
      return;
    }

    const targetBeat = project.beats[beatIndex];
    const otherWords = project.beats.reduce(
      (sum, b, idx) =>
        idx === beatIndex
          ? sum
          : sum +
            b.dialogue.reduce(
              (s, d) => s + (d.text.trim() ? d.text.trim().split(/\s+/).length : 0),
              0
            ),
      0
    );

    const minBeatWords = Math.max(8, 60 - otherWords);
    const maxBeatWords = Math.max(minBeatWords + 4, 70 - otherWords);

    const ai = new GoogleGenAI({ apiKey });
    const exprList = project.expressions
      .map((e) => `- "${e.expression}" (${e.meaning} / ${e.movie})`)
      .join('\n');

    const otherBeatsSummary = project.beats
      .map(
        (b, idx) =>
          `Beat ${idx + 1} (${b.startSec}-${b.endSec}s ${b.label})${idx === beatIndex ? ' [REGENERATE THIS ONE ONLY]' : ''}: ${b.sceneDescription} | Dialogue: ${b.dialogue.map((d) => `${d.speaker}: "${d.text}"`).join(' ')}`
      )
      .join('\n');

    const prompt = `You are writing one beat of a 30-second campus English learning animated short.
Project Title: ${project.title}
Setting: ${project.setting}
Characters: ${project.characters}
Situation: ${project.situation}

Full Expression List:
${exprList}

Current 4-beat Storyboard:
${otherBeatsSummary}

Task: Rewrite ONLY Beat ${beatIndex + 1} (${targetBeat.startSec}-${targetBeat.endSec}s, ${targetBeat.label}, duration ${targetBeat.durationSec} seconds).
Target expressions for this beat (must include these exact English phrases verbatim inside the dialogue): ${targetBeat.expressions.join(' | ') || 'pick relevant expressions from the list above'}
Word count target for THIS beat's spoken dialogue: between ${minBeatWords} and ${maxBeatWords} whitespace-separated words (counting contractions as 1 word) so the 4-beat total stays within 60-70 words.
${instruction ? `User creative direction: ${instruction}` : ''}
Rules:
- Keep characters A and B consistent.
- Never put speaker labels inside the spoken "text" field itself (speaker goes in the "speaker" field: "A" or "B").
- Provide natural Korean translations in "sceneDescriptionKo" and each line's "ko".`;

    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            sceneDescription: { type: Type.STRING },
            sceneDescriptionKo: { type: Type.STRING },
            dialogue: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  speaker: { type: Type.STRING },
                  text: { type: Type.STRING },
                  ko: { type: Type.STRING },
                },
                required: ['speaker', 'text', 'ko'],
              },
            },
            expressions: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            sourceFilms: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
          },
          required: [
            'sceneDescription',
            'sceneDescriptionKo',
            'dialogue',
            'expressions',
            'sourceFilms',
          ],
        },
      },
    });

    const parsed = JSON.parse((response.text ?? '{}').trim());
    const updatedDialogue: DialogueLine[] = (parsed.dialogue || []).map(
      (d: { speaker?: string; text?: string; ko?: string }, i: number) => ({
        id: `${targetBeat.id}-regen-${Date.now()}-${i}`,
        speaker: d.speaker === 'B' ? 'B' : 'A',
        text: String(d.text || '').trim(),
        ko: String(d.ko || '').trim(),
      })
    );

    const updatedBeat: StoryboardBeat = {
      ...targetBeat,
      sceneDescription: parsed.sceneDescription || targetBeat.sceneDescription,
      sceneDescriptionKo: parsed.sceneDescriptionKo || targetBeat.sceneDescriptionKo,
      dialogue: updatedDialogue.length > 0 ? updatedDialogue : targetBeat.dialogue,
      expressions:
        Array.isArray(parsed.expressions) && parsed.expressions.length > 0
          ? parsed.expressions
          : targetBeat.expressions,
      sourceFilms:
        Array.isArray(parsed.sourceFilms) && parsed.sourceFilms.length > 0
          ? parsed.sourceFilms
          : targetBeat.sourceFilms,
    };

    res.status(200).json({ beat: updatedBeat });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : '장면 재생성 중 오류가 발생했습니다.',
    });
  }
}
