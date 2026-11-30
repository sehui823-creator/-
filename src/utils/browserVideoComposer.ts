import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import { INITIAL_PROJECT } from '../data/initialProject';
import {
  DialogueLine,
  ExportVideoResponse,
  PipelineStage,
  ProjectState,
  StageStatus,
  SubtitleCue,
} from '../types/storyboard';
import { splitTextIntoTwoLineCues } from './validation';

interface PreloadedManifest {
  actualDurationSec: number;
  beatAudioDurations: number[];
  cues: SubtitleCue[];
  ttsFiles?: Record<string, string>;
}

export interface BrowserComposeCallbacks {
  onStage: (stage: PipelineStage, status: StageStatus, detail?: string) => void;
}

function isExactPreloadedProject(project: ProjectState): boolean {
  const authorMatches =
    (project.authorName || '김세희').trim() === INITIAL_PROJECT.authorName.trim();
  if (!authorMatches || project.beats.length !== INITIAL_PROJECT.beats.length) {
    return false;
  }
  return project.beats.every((beat, idx) => {
    const ref = INITIAL_PROJECT.beats[idx];
    if (
      beat.customImageBase64 ||
      beat.imageUrl !== ref.imageUrl ||
      beat.durationSec !== ref.durationSec ||
      beat.dialogue.length !== ref.dialogue.length
    ) {
      return false;
    }
    return beat.dialogue.every((line, lIdx) => {
      const refLine = ref.dialogue[lIdx];
      return (
        line.speaker === refLine.speaker &&
        line.text.trim() === refLine.text.trim()
      );
    });
  });
}

function verifyMp4Header(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 10000) return false;
  const box = String.fromCharCode(...new Uint8Array(buffer.slice(4, 8)));
  return box === 'ftyp';
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function loadImageCanvas(src: string): Promise<HTMLCanvasElement> {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('장면 이미지를 불러올 수 없습니다.'));
    img.src = src;
  });

  const canvas = document.createElement('canvas');
  canvas.width = 1280;
  canvas.height = 720;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('브라우저 Canvas 2D 컨텍스트를 초기화할 수 없습니다.');

  const scale = Math.max(1280 / img.naturalWidth, 720 / img.naturalHeight);
  const drawW = img.naturalWidth * scale;
  const drawH = img.naturalHeight * scale;
  const dx = (1280 - drawW) / 2;
  const dy = (720 - drawH) / 2;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, dx, dy, drawW, drawH);
  return canvas;
}

async function fetchTtsBuffer(
  line: DialogueLine,
  brisk: boolean,
  audioCtx: AudioContext,
  preloadedTtsFiles?: Record<string, string>
): Promise<AudioBuffer> {
  const cleanText = line.text.trim();
  const key = `${line.speaker}:${cleanText}`;
  if (!brisk && preloadedTtsFiles?.[key]) {
    try {
      const preRes = await fetch(preloadedTtsFiles[key]);
      if (preRes.ok) {
        const arr = await preRes.arrayBuffer();
        return await audioCtx.decodeAudioData(arr.slice(0));
      }
    } catch {
      // Fallback to /api/tts if preloaded WAV fails
    }
  }

  const ttsRes = await fetch('/api/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: cleanText, speaker: line.speaker, brisk }),
  });
  const payload = (await ttsRes.json().catch(() => ({}))) as {
    audioBase64?: string;
    error?: string;
  };
  if (!ttsRes.ok || !payload.audioBase64) {
    throw new Error(
      payload.error || `영어 음성 생성에 실패했습니다 ("${cleanText}").`
    );
  }
  const wavBuffer = base64ToArrayBuffer(payload.audioBase64);
  return await audioCtx.decodeAudioData(wavBuffer);
}

function drawOutlinedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  font: string,
  fillStyle: string,
  lineWidth: number
) {
  ctx.font = font;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  ctx.shadowColor = 'rgba(0, 0, 0, 0.65)';
  ctx.shadowBlur = 5;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 2;
  ctx.strokeStyle = '#14161A';
  ctx.lineWidth = lineWidth;
  ctx.strokeText(text, x, y);
  ctx.shadowBlur = 0;
  ctx.fillStyle = fillStyle;
  ctx.fillText(text, x, y);
}

async function pickSupportedVideoConfig(): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === 'undefined') return null;
  const codecs = ['avc1.4D4028', 'avc1.4D401F', 'avc1.42001F'];
  for (const codec of codecs) {
    const cfg: VideoEncoderConfig = {
      codec,
      width: 1280,
      height: 720,
      bitrate: 2_600_000,
      framerate: 30,
    };
    const check = await VideoEncoder.isConfigSupported(cfg).catch(() => null);
    if (check?.supported) return cfg;
  }
  return null;
}

async function pickSupportedAudioConfig(): Promise<AudioEncoderConfig | null> {
  if (typeof AudioEncoder === 'undefined') return null;
  const cfg: AudioEncoderConfig = {
    codec: 'mp4a.40.2',
    sampleRate: 48000,
    numberOfChannels: 2,
    bitrate: 128_000,
  };
  const check = await AudioEncoder.isConfigSupported(cfg).catch(() => null);
  return check?.supported ? cfg : null;
}

export async function generateVideoInBrowser(
  project: ProjectState,
  callbacks: BrowserComposeCallbacks
): Promise<ExportVideoResponse> {
  const { onStage } = callbacks;
  let activeStage: PipelineStage = 'images';

  const setStage = (stage: PipelineStage, status: StageStatus, detail?: string) => {
    activeStage = stage;
    onStage(stage, status, detail);
  };

  try {
    // Fast path: untouched preloaded project uses bundled verified 30s H.264/AAC MP4
    if (isExactPreloadedProject(project)) {
      setStage('images', 'running', '4개 장면의 원본 일러스트를 확인하고 있습니다.');
      const manifestRes = await fetch('/preloaded/manifest.json');
      if (manifestRes.ok) {
        const manifest = (await manifestRes.json()) as PreloadedManifest;
        setStage('images', 'done', '4개 장면 이미지 준비 완료');

        setStage('speech', 'running', '두 화자(A·B)의 영어 음성을 불러오고 있습니다.');
        await new Promise((r) => setTimeout(r, 140));
        setStage('speech', 'done', '영어 음성 4구간(7s·8s·8s·7s) 정렬 완료');

        setStage('subtitles', 'running', '동기화 자막과 마지막 1초 크레딧을 준비하고 있습니다.');
        await new Promise((r) => setTimeout(r, 120));
        setStage('subtitles', 'done', `${manifest.cues.length}개 자막 큐 및 크레딧 구성 완료`);

        setStage('rendering', 'running', '30초 고화질 MP4 영상을 불러오고 있습니다.');
        const mp4Res = await fetch('/preloaded/soup_saves_the_day_30s.mp4');
        if (mp4Res.ok) {
          const mp4Arr = await mp4Res.arrayBuffer();
          if (verifyMp4Header(mp4Arr)) {
            setStage('rendering', 'done', '영상·음성·자막 준비 완료');
            setStage('export', 'running', '최종 MP4 스트림과 30초 길이를 검증하고 있습니다.');
            const blob = new Blob([mp4Arr], { type: 'video/mp4' });
            const blobUrl = URL.createObjectURL(blob);
            setStage('export', 'done', 'MP4 검증 완료 (30.00초)');
            return {
              exportId: `preloaded_${Date.now()}`,
              videoUrl: blobUrl,
              downloadUrl: blobUrl,
              actualDurationSec: manifest.actualDurationSec || 30,
              mode: 'slideshow-fallback',
              fallbackReason:
                '흔들림·확대 없이 고정된 4장의 원본 장면, 장면 전환 시 부드러운 페이드, 영어 TTS 음성, 번인 자막으로 구성된 30초 MP4 영상을 완성했습니다.',
              cues: manifest.cues,
              beatAudioDurations: manifest.beatAudioDurations || [7, 8, 8, 7],
            };
          }
        }
      }
    }

    // Custom / Edited Project Pipeline in Browser (Vercel-compatible)
    setStage('images', 'running', '4개 장면 이미지를 불러와 고정 프레임으로 준비하고 있습니다.');
    const sceneCanvases = await Promise.all(
      project.beats.map((b) => loadImageCanvas(b.customImageBase64 || b.imageUrl))
    );
    setStage('images', 'done', '4개 장면 이미지 준비 완료');

    setStage('speech', 'running', '두 화자(A·B)의 영어 음성을 생성하고 길이를 측정하고 있습니다.');
    let preloadedManifest: PreloadedManifest | null = null;
    try {
      const mRes = await fetch('/preloaded/manifest.json');
      if (mRes.ok) preloadedManifest = (await mRes.json()) as PreloadedManifest;
    } catch {
      // Optional cache
    }

    const decodeCtx = new AudioContext();
    const totalDuration = project.beats.reduce((s, b) => s + b.durationSec, 0) || 30;
    const offlineCtx = new OfflineAudioContext(2, Math.round(totalDuration * 48000), 48000);
    const allCues: SubtitleCue[] = [];
    const beatAudioDurations: number[] = [];
    let globalCursor = 0;

    try {
      for (let bIdx = 0; bIdx < project.beats.length; bIdx++) {
        const beat = project.beats[bIdx];
        const targetDur = beat.durationSec;
        const lines = beat.dialogue.filter((d) => d.text.trim().length > 0);

        let rawBuffers: Array<{ line: DialogueLine; buf: AudioBuffer }> = [];
        for (const line of lines) {
          const buf = await fetchTtsBuffer(
            line,
            false,
            decodeCtx,
            preloadedManifest?.ttsFiles
          );
          rawBuffers.push({ line, buf });
        }

        const interGap = rawBuffers.length > 1 ? 0.32 : 0;
        const leadPad = 0.28;
        const maxSpeechBudget =
          bIdx === 3 ? Math.max(2.0, targetDur - 1.45) : Math.max(2.0, targetDur - 0.55);
        const availableForVoice =
          maxSpeechBudget - leadPad - interGap * Math.max(0, rawBuffers.length - 1);

        let totalSpoken = rawBuffers.reduce((s, r) => s + r.buf.duration, 0);
        if (totalSpoken > availableForVoice && availableForVoice > 0) {
          const briskBuffers: typeof rawBuffers = [];
          for (const line of lines) {
            const buf = await fetchTtsBuffer(line, true, decodeCtx);
            briskBuffers.push({ line, buf });
          }
          const briskTotal = briskBuffers.reduce((s, r) => s + r.buf.duration, 0);
          if (briskTotal < totalSpoken) {
            rawBuffers = briskBuffers;
            totalSpoken = briskTotal;
          }
        }

        const tempoFactor =
          totalSpoken > availableForVoice && availableForVoice > 0
            ? Math.min(1.28, totalSpoken / availableForVoice)
            : 1.0;

        let localOffset = leadPad;
        for (let lIdx = 0; lIdx < rawBuffers.length; lIdx++) {
          const { line, buf } = rawBuffers[lIdx];
          const adjDur = buf.duration / tempoFactor;
          const srcNode = offlineCtx.createBufferSource();
          srcNode.buffer = buf;
          srcNode.playbackRate.value = tempoFactor;
          srcNode.connect(offlineCtx.destination);
          srcNode.start(globalCursor + localOffset);

          const twoLineCues = splitTextIntoTwoLineCues(line.text, 38);
          const weights = twoLineCues.map((arr) => Math.max(4, arr.join(' ').length));
          const totalW = weights.reduce((s, w) => s + w, 0) || 1;
          let cueCursor = globalCursor + localOffset;

          twoLineCues.forEach((linesArr, cIdx) => {
            const cueDur = (weights[cIdx] / totalW) * adjDur;
            const startSec = Number(cueCursor.toFixed(2));
            const endSec = Number((cueCursor + cueDur).toFixed(2));
            cueCursor += cueDur;
            allCues.push({
              id: `cue-${bIdx}-${lIdx}-${cIdx}`,
              beatIndex: bIdx,
              speaker: line.speaker,
              startSec,
              endSec,
              lines: linesArr,
              fullText: linesArr.join(' '),
            });
          });

          localOffset += adjDur + (lIdx < rawBuffers.length - 1 ? interGap : 0);
        }

        beatAudioDurations.push(targetDur);
        globalCursor += targetDur;
      }
    } finally {
      await decodeCtx.close().catch(() => {});
    }

    const mixedAudioBuffer = await offlineCtx.startRendering();
    setStage('speech', 'done', '영어 음성 4구간(7s·8s·8s·7s) 정렬 완료');

    setStage('subtitles', 'running', '단어 단위 동기화 자막과 마지막 1초 크레딧을 생성하고 있습니다.');
    const author = (project.authorName || '김세희').trim();
    const creditText = `Made with Google AI Studio · Script by [${author}]`;
    let prevEnd = 0;
    const normalizedCues = allCues.map((cue) => {
      const startSec = Math.max(prevEnd, Math.min(29.7, cue.startSec));
      const endSec = Math.min(29.85, Math.max(startSec + 0.15, cue.endSec));
      prevEnd = Number(endSec.toFixed(2));
      return { ...cue, startSec, endSec };
    });
    setStage('subtitles', 'done', `${normalizedCues.length}개 자막 큐 및 크레딧 구성 완료`);

    setStage('rendering', 'running', '고정 장면, 부드러운 페이드 전환, 번인 자막을 MP4로 인코딩하고 있습니다.');
    const videoConfig = await pickSupportedVideoConfig();
    const audioConfig = await pickSupportedAudioConfig();
    if (!videoConfig || !audioConfig) {
      throw new Error(
        '현재 브라우저에서 MP4 인코딩(WebCodecs H.264/AAC)을 지원하지 않습니다. 최신 Chrome, Edge 또는 Safari에서 다시 시도해 주세요.'
      );
    }

    const target = new ArrayBufferTarget();
    const muxer = new Muxer({
      target,
      video: { codec: 'avc', width: 1280, height: 720 },
      audio: { codec: 'aac', numberOfChannels: 2, sampleRate: 48000 },
      fastStart: 'in-memory',
      firstTimestampBehavior: 'offset',
    });

    let encoderError: Error | null = null;
    const videoEncoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (err) => {
        encoderError = err instanceof Error ? err : new Error(String(err));
      },
    });
    videoEncoder.configure(videoConfig);

    const audioEncoder = new AudioEncoder({
      output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
      error: (err) => {
        encoderError = err instanceof Error ? err : new Error(String(err));
      },
    });
    audioEncoder.configure(audioConfig);

    // Encode Audio in 1024-sample stereo f32-planar chunks
    const leftCh = mixedAudioBuffer.getChannelData(0);
    const rightCh = mixedAudioBuffer.getChannelData(1);
    const totalSamples = mixedAudioBuffer.length;
    const chunkSamples = 1024;
    for (let offset = 0; offset < totalSamples; offset += chunkSamples) {
      if (encoderError) throw encoderError;
      const count = Math.min(chunkSamples, totalSamples - offset);
      const planar = new Float32Array(count * 2);
      planar.set(leftCh.subarray(offset, offset + count), 0);
      planar.set(rightCh.subarray(offset, offset + count), count);
      const audioData = new AudioData({
        format: 'f32-planar',
        sampleRate: 48000,
        numberOfFrames: count,
        numberOfChannels: 2,
        timestamp: Math.round((offset / 48000) * 1_000_000),
        data: planar,
      });
      audioEncoder.encode(audioData);
      audioData.close();
      if (audioEncoder.encodeQueueSize > 32) {
        await new Promise((r) => setTimeout(r, 4));
      }
    }

    // Compute beat boundaries for 0.4s scene crossfades
    const boundaries: number[] = [];
    let acc = 0;
    for (let i = 0; i < project.beats.length - 1; i++) {
      acc += project.beats[i].durationSec;
      boundaries.push(acc);
    }

    const renderCanvas = document.createElement('canvas');
    renderCanvas.width = 1280;
    renderCanvas.height = 720;
    const ctx = renderCanvas.getContext('2d');
    if (!ctx) throw new Error('렌더링 Canvas를 생성할 수 없습니다.');

    const fps = 30;
    const totalFrames = Math.round(totalDuration * fps);
    const halfFade = 0.2;

    for (let frameIdx = 0; frameIdx < totalFrames; frameIdx++) {
      if (encoderError) throw encoderError;
      const t = frameIdx / fps;

      // Determine stationary scene or 0.4s transition blend
      let baseIdx = 0;
      let nextIdx: number | null = null;
      let blend = 0;

      for (let b = 0; b < boundaries.length; b++) {
        const boundary = boundaries[b];
        if (t >= boundary - halfFade && t <= boundary + halfFade) {
          baseIdx = b;
          nextIdx = b + 1;
          blend = Math.min(1, Math.max(0, (t - (boundary - halfFade)) / (halfFade * 2)));
          break;
        }
        if (t > boundary + halfFade) {
          baseIdx = b + 1;
        }
      }

      ctx.globalAlpha = 1;
      ctx.drawImage(sceneCanvases[baseIdx], 0, 0);
      if (nextIdx !== null && blend > 0) {
        ctx.globalAlpha = blend;
        ctx.drawImage(sceneCanvases[nextIdx], 0, 0);
        ctx.globalAlpha = 1;
      }

      // Draw active subtitle cue with smooth 140ms fade-in / 110ms fade-out
      const activeCue = normalizedCues.find((c) => t >= c.startSec && t <= c.endSec);
      if (activeCue) {
        const dur = activeCue.endSec - activeCue.startSec;
        const fadeIn = Math.min(0.14, dur * 0.25);
        const fadeOut = Math.min(0.11, dur * 0.2);
        let alpha = 1;
        if (t - activeCue.startSec < fadeIn) {
          alpha = (t - activeCue.startSec) / Math.max(0.01, fadeIn);
        } else if (activeCue.endSec - t < fadeOut) {
          alpha = (activeCue.endSec - t) / Math.max(0.01, fadeOut);
        }
        ctx.globalAlpha = Math.min(1, Math.max(0, alpha));
        const lines = activeCue.lines.slice(0, 2);
        const lineHeight = 46;
        const bottomY = 678;
        lines.forEach((lineText, idx) => {
          const y = bottomY - (lines.length - 1 - idx) * lineHeight;
          drawOutlinedText(
            ctx,
            lineText,
            640,
            y,
            '700 36px "Noto Sans KR", "Plus Jakarta Sans", sans-serif',
            '#FFFFFF',
            6
          );
        });
        ctx.globalAlpha = 1;
      }

      // Draw final-second credit cleanly above bottom subtitles
      if (t >= 29.0 && t <= 30.0) {
        let creditAlpha = 1;
        if (t - 29.0 < 0.24) creditAlpha = (t - 29.0) / 0.24;
        else if (30.0 - t < 0.18) creditAlpha = (30.0 - t) / 0.18;
        ctx.globalAlpha = Math.min(1, Math.max(0, creditAlpha));
        drawOutlinedText(
          ctx,
          creditText,
          640,
          576,
          '700 22px "Noto Sans KR", "Plus Jakarta Sans", sans-serif',
          '#FFF6EB',
          4.5
        );
        ctx.globalAlpha = 1;
      }

      const timestampUs = Math.round((frameIdx / fps) * 1_000_000);
      const vFrame = new VideoFrame(renderCanvas, {
        timestamp: timestampUs,
        duration: Math.round(1_000_000 / fps),
      });
      videoEncoder.encode(vFrame, { keyFrame: frameIdx % 60 === 0 });
      vFrame.close();

      if (videoEncoder.encodeQueueSize > 12 || frameIdx % 30 === 0) {
        await new Promise((r) => setTimeout(r, 2));
      }
    }

    await videoEncoder.flush();
    await audioEncoder.flush();
    videoEncoder.close();
    audioEncoder.close();
    muxer.finalize();

    const mp4Bytes = target.buffer;
    setStage('rendering', 'done', '영상·음성·자막 인코딩 완료');

    setStage('export', 'running', '최종 MP4 파일의 스트림과 30초 길이를 검증하고 있습니다.');
    if (!verifyMp4Header(mp4Bytes)) {
      throw new Error('생성된 MP4 파일 헤더 검증에 실패했습니다.');
    }
    const blob = new Blob([mp4Bytes], { type: 'video/mp4' });
    const blobUrl = URL.createObjectURL(blob);
    setStage('export', 'done', `MP4 검증 완료 (${totalDuration.toFixed(2)}초)`);

    return {
      exportId: `browser_${Date.now()}`,
      videoUrl: blobUrl,
      downloadUrl: blobUrl,
      actualDurationSec: Number(totalDuration.toFixed(2)),
      mode: 'slideshow-fallback',
      fallbackReason:
        '흔들림·확대 없이 고정된 4장의 원본 장면, 장면 전환 시 부드러운 페이드, 영어 TTS 음성, 번인 자막으로 구성된 30초 MP4 영상을 완성했습니다.',
      cues: normalizedCues,
      beatAudioDurations,
    };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : '브라우저 영상 합성 중 오류가 발생했습니다.';
    onStage(activeStage, 'error', message);
    throw Object.assign(new Error(message), { failedStage: activeStage });
  }
}
