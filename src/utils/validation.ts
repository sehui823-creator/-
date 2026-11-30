import {
  DialogueLine,
  ExpressionItem,
  ProjectState,
  StoryboardBeat,
  SubtitleCue,
  ValidationSummary,
} from '../types/storyboard';

/**
 * Counts whitespace-separated words, keeping contractions like "I'm" or "You've" as 1 word.
 */
export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

export function getBeatSpokenWordCount(beat: StoryboardBeat): number {
  return beat.dialogue.reduce((sum, line) => sum + countWords(line.text), 0);
}

export function getTotalProjectWordCount(beats: StoryboardBeat[]): number {
  return beats.reduce((sum, beat) => sum + getBeatSpokenWordCount(beat), 0);
}

/**
 * Extracts clean movie title before ';' (e.g. "Notting Hill; course pattern..." -> "Notting Hill").
 */
export function extractMovieName(rawMovie: string): string {
  return rawMovie.split(';')[0].trim();
}

export function extractDistinctMovies(expressions: ExpressionItem[]): string[] {
  const seen = new Map<string, string>();
  for (const item of expressions) {
    const clean = extractMovieName(item.movie);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, clean);
    }
  }
  return Array.from(seen.values());
}

/**
 * Normalizes text for expression matching so trailing punctuation differences still match cleanly.
 */
function normalizeForMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[.,!?;:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function doesTextContainExpression(text: string, expression: string): boolean {
  const normExpr = normalizeForMatch(expression);
  if (!normExpr) return false;
  const normText = normalizeForMatch(text).replace(/[.,!?;:]/g, ' ').replace(/\s+/g, ' ');
  const cleanExpr = normExpr.replace(/[.,!?;:]/g, ' ').replace(/\s+/g, ' ').trim();
  return normText.includes(cleanExpr);
}

export function validateProject(project: ProjectState): ValidationSummary {
  const validExpressions = project.expressions.filter((e) => e.expression.trim().length > 0);
  const distinctMovies = extractDistinctMovies(validExpressions);
  const fullScript = project.beats
    .flatMap((b) => b.dialogue.map((d) => d.text))
    .join(' ');

  const coveredExpressionIds: string[] = [];
  const missingExpressions: ExpressionItem[] = [];

  for (const exp of validExpressions) {
    if (doesTextContainExpression(fullScript, exp.expression)) {
      coveredExpressionIds.push(exp.id);
    } else {
      missingExpressions.push(exp);
    }
  }

  const totalWords = getTotalProjectWordCount(project.beats);

  return {
    expressionCount: validExpressions.length,
    hasMinExpressions: validExpressions.length >= 5,
    distinctMovies,
    hasMinMovies: distinctMovies.length >= 2,
    totalWords,
    isWordCountInRange: totalWords >= 60 && totalWords <= 70,
    coveredExpressionIds,
    missingExpressions,
    allExpressionsCovered: missingExpressions.length === 0 && validExpressions.length > 0,
  };
}

export interface HighlightSegment {
  text: string;
  matchedExpression?: ExpressionItem;
}

/**
 * Splits a dialogue string into plain text and clickable highlighted ExpressionItem segments.
 */
export function highlightDialogueSegments(
  text: string,
  expressions: ExpressionItem[]
): HighlightSegment[] {
  const active = expressions
    .map((exp) => ({
      exp,
      clean: exp.expression.trim().replace(/[.,!?;:]+$/g, ''),
    }))
    .filter((item) => item.clean.length > 0)
    .sort((a, b) => b.clean.length - a.clean.length);

  if (active.length === 0 || !text) {
    return [{ text }];
  }

  const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `(${active.map((a) => escapeRegex(a.clean) + '[.,!?]?').join('|')})`,
    'gi'
  );

  const parts = text.split(pattern);
  const segments: HighlightSegment[] = [];

  for (const part of parts) {
    if (!part) continue;
    const matched = active.find(
      (a) =>
        normalizeForMatch(part) === normalizeForMatch(a.clean) ||
        normalizeForMatch(part).startsWith(normalizeForMatch(a.clean))
    );
    if (matched) {
      segments.push({ text: part, matchedExpression: matched.exp });
    } else {
      segments.push({ text: part });
    }
  }

  return segments;
}

/**
 * Balances words for a single cue into 1 or 2 visually even lines (<= maxCharsPerLine each).
 */
function balanceCueIntoTwoLines(words: string[], maxCharsPerLine: number): string[] {
  const joined = words.join(' ');
  if (joined.length <= maxCharsPerLine || words.length <= 1) {
    return [joined];
  }

  // Prefer breaking after an internal punctuation mark if both halves fit cleanly
  for (let i = 1; i < words.length; i++) {
    const w = words[i - 1];
    if (/[,;:.!?]$/.test(w)) {
      const left = words.slice(0, i).join(' ');
      const right = words.slice(i).join(' ');
      if (left.length <= maxCharsPerLine && right.length <= maxCharsPerLine) {
        return [left, right];
      }
    }
  }

  // Otherwise choose the split that minimizes width imbalance while respecting maxCharsPerLine
  let bestIdx = Math.ceil(words.length / 2);
  let bestScore = Number.POSITIVE_INFINITY;
  for (let i = 1; i < words.length; i++) {
    const left = words.slice(0, i).join(' ');
    const right = words.slice(i).join(' ');
    if (left.length <= maxCharsPerLine && right.length <= maxCharsPerLine) {
      const diff = Math.abs(left.length - right.length);
      if (diff < bestScore) {
        bestScore = diff;
        bestIdx = i;
      }
    }
  }

  const line1 = words.slice(0, bestIdx).join(' ');
  const line2 = words.slice(bestIdx).join(' ');
  if (line1.length <= maxCharsPerLine && line2.length <= maxCharsPerLine) {
    return [line1, line2];
  }
  return [joined];
}

/**
 * Splits dialogue into natural, visually balanced sequential cues (<= 2 lines per cue, no 1-word orphans).
 */
export function splitTextIntoTwoLineCues(
  text: string,
  maxCharsPerLine = 38
): string[][] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  // If the entire utterance fits cleanly in <= 2 balanced lines, keep it as one cohesive cue
  const allWords = trimmed.split(/\s+/).filter(Boolean);
  const fullLen = allWords.join(' ').length;
  if (fullLen <= maxCharsPerLine * 1.45) {
    const balanced = balanceCueIntoTwoLines(allWords, maxCharsPerLine);
    if (balanced.every((l) => l.length <= maxCharsPerLine)) {
      return [balanced];
    }
  }

  // Split at sentence-ending punctuation first so sentences transition cleanly
  const sentences = trimmed
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  for (const sentence of sentences) {
    const words = sentence.split(/\s+/).filter(Boolean);
    const sLen = words.join(' ').length;
    if (sLen <= maxCharsPerLine * 1.9 && balanceCueIntoTwoLines(words, maxCharsPerLine).every((l) => l.length <= maxCharsPerLine)) {
      chunks.push(words.join(' '));
      continue;
    }

    // Divide longer sentences evenly into sequential multi-word cues (avoiding orphan tails)
    const maxCueChars = maxCharsPerLine * 1.75;
    const cueCount = Math.max(2, Math.ceil(sLen / maxCueChars));
    const targetPerCue = Math.ceil(sLen / cueCount);
    let cursorWords: string[] = [];

    for (let idx = 0; idx < words.length; idx++) {
      cursorWords.push(words[idx]);
      const currentLen = cursorWords.join(' ').length;
      const remainingWords = words.length - 1 - idx;
      if (
        remainingWords >= 2 &&
        (currentLen >= targetPerCue || (/[,;:]$/.test(words[idx]) && currentLen >= targetPerCue * 0.72))
      ) {
        chunks.push(cursorWords.join(' '));
        cursorWords = [];
      }
    }
    if (cursorWords.length > 0) {
      if (cursorWords.length === 1 && chunks.length > 0) {
        chunks[chunks.length - 1] = `${chunks[chunks.length - 1]} ${cursorWords[0]}`;
      } else {
        chunks.push(cursorWords.join(' '));
      }
    }
  }

  const finalCues: string[][] = [];
  for (const chunk of chunks) {
    const words = chunk.split(/\s+/).filter(Boolean);
    const lines = balanceCueIntoTwoLines(words, maxCharsPerLine);
    if (lines.length <= 2 && lines.every((l) => l.length <= maxCharsPerLine)) {
      finalCues.push(lines);
    } else {
      // Safe fallback greedy wrap into <=2-line chunks
      let cur: string[] = [''];
      for (const w of words) {
        const li = cur.length - 1;
        const cand = cur[li] ? `${cur[li]} ${w}` : w;
        if (cand.length <= maxCharsPerLine) {
          cur[li] = cand;
        } else if (cur.length < 2) {
          cur.push(w);
        } else {
          finalCues.push(cur);
          cur = [w];
        }
      }
      if (cur.some((l) => l.length > 0)) finalCues.push(cur);
    }
  }

  return finalCues;
}

/**
 * Generates preview subtitle cues for a beat (distributed smoothly across beat duration).
 */
export function buildPreviewCuesForBeat(
  beat: StoryboardBeat,
  beatIndex: number
): SubtitleCue[] {
  const allLineCues: Array<{ line: DialogueLine; lines: string[]; weight: number }> = [];

  for (const d of beat.dialogue) {
    const split = splitTextIntoTwoLineCues(d.text, 38);
    for (const twoLines of split) {
      const joined = twoLines.join(' ');
      allLineCues.push({
        line: d,
        lines: twoLines,
        weight: Math.max(4, joined.length),
      });
    }
  }

  if (allLineCues.length === 0) return [];

  const leadPad = 0.35;
  const tailPad = 0.45;
  const usable = Math.max(1, beat.durationSec - leadPad - tailPad);
  const totalWeight = allLineCues.reduce((s, c) => s + c.weight, 0);

  let cursor = beat.startSec + leadPad;
  return allLineCues.map((c, idx) => {
    const dur = (c.weight / totalWeight) * usable;
    const startSec = Number(cursor.toFixed(2));
    const endSec = Number((cursor + dur).toFixed(2));
    cursor += dur;
    return {
      id: `${beat.id}-cue-${idx}`,
      beatIndex,
      speaker: c.line.speaker,
      startSec,
      endSec,
      lines: c.lines,
      fullText: c.lines.join(' '),
    };
  });
}
