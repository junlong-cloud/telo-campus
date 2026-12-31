import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MicrocourseShot, Mp4PixelQaReport } from './types.js';

const execFileAsync = promisify(execFile);

export interface SubtitleCue {
  start: number;
  end: number;
  text: string;
}

const SAMPLE_RATE = 48000;

/**
 * 智能中文语义断句，确保不把专业词或英文数字硬劈成两半，也不会留 1-2 字孤儿字幕。
 */
export function splitChineseSubtitles(
  narration: string,
  durationSec: number,
  voiceWindow?: { startSec: number; endSec: number }
): SubtitleCue[] {
  const clean = String(narration || '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return [];

  // 1. 按自然标点切句
  const rawPieces = clean
    .split(/(?<=[。！？；，、：!?;,])/)
    .map((s) => s.trim())
    .filter(Boolean);

  // 2. 合并过短片段，拆分过长片段（目标每条 12-22 字）
  const chunks: string[] = [];
  let buf = '';
  const flush = () => {
    const t = buf.trim().replace(/[，、；：,;:]+$/, '');
    if (t) chunks.push(t);
    buf = '';
  };

  for (const piece of rawPieces) {
    if (!buf) {
      buf = piece;
    } else if ((buf + piece).length <= 22) {
      buf += piece;
    } else if (buf.length < 8 && (buf + piece).length <= 28) {
      buf += piece;
    } else {
      flush();
      buf = piece;
    }
    if (buf.length >= 20) {
      flush();
    }
  }
  flush();

  // 二次拆分超长无标点长句（不在数字/英文单词中间截断）
  const finalChunks: string[] = [];
  for (const ch of chunks) {
    if (ch.length <= 26) {
      finalChunks.push(ch);
      continue;
    }
    let rest = ch;
    while (rest.length > 26) {
      let cut = 18;
      // 尽量避开连续英数 token
      while (cut < rest.length - 4 && /[A-Za-z0-9.+-]/.test(rest[cut - 1]) && /[A-Za-z0-9.+-]/.test(rest[cut])) {
        cut += 1;
      }
      finalChunks.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) {
      if (rest.length <= 4 && finalChunks.length > 0 && finalChunks[finalChunks.length - 1].length <= 22) {
        finalChunks[finalChunks.length - 1] += rest;
      } else {
        finalChunks.push(rest);
      }
    }
  }

  if (finalChunks.length === 0) return [];

  const padStart = voiceWindow ? Math.max(0, voiceWindow.startSec) : Math.min(0.12, durationSec * 0.04);
  const voiceEnd = voiceWindow
    ? Math.min(durationSec - 0.04, Math.max(padStart + 0.4, voiceWindow.endSec))
    : Math.max(padStart + 0.4, durationSec - Math.min(0.16, durationSec * 0.05));
  const usable = Math.max(0.4, voiceEnd - padStart);
  const totalWeight = finalChunks.reduce((acc, s) => acc + Math.max(4, s.length), 0);

  let cursor = padStart;
  return finalChunks.map((text, idx) => {
    const w = Math.max(4, text.length) / totalWeight;
    const isLast = idx === finalChunks.length - 1;
    const segDur = isLast ? Math.max(0.25, voiceEnd - cursor) : usable * w;
    const cue: SubtitleCue = {
      start: Number(cursor.toFixed(3)),
      // 末条字幕在 0.4s 句尾呼吸留白内保持稳定不闪烁，其余条严格按口播进度切换
      end: Number((isLast ? Math.max(cursor + segDur, durationSec - 0.06) : Math.min(voiceEnd, cursor + segDur)).toFixed(3)),
      text
    };
    cursor += segDur;
    return cue;
  });
}

function normalizeTtsText(raw: string): string {
  return String(raw || '')
    .replace(/[*#`>_~]/g, '')
    .replace(/[：；、—–]/g, '，')
    .replace(/\s+/g, ' ')
    .trim();
}

function readPcm16MonoWavToFloat32(wavPath: string): Float32Array {
  const buf = fs.readFileSync(wavPath);
  if (buf.length < 44) return new Float32Array(0);
  // 扫描 data chunk（ffmpeg 可能写入 LIST/INFO chunk）
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') {
      const start = offset + 8;
      const end = Math.min(buf.length, start + size);
      const count = Math.floor((end - start) / 2);
      const out = new Float32Array(count);
      for (let i = 0; i < count; i += 1) {
        out[i] = buf.readInt16LE(start + i * 2) / 32768;
      }
      return out;
    }
    offset += 8 + size + (size % 2);
  }
  return new Float32Array(0);
}

function writeStereoPcm16Wav(outPath: string, left: Float32Array, right: Float32Array, sampleRate = SAMPLE_RATE): void {
  const numFrames = Math.min(left.length, right.length);
  const dataSize = numFrames * 2 * 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(2, 22); // Stereo
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataSize, 40);

  const pcm = Buffer.allocUnsafe(dataSize);
  for (let i = 0; i < numFrames; i += 1) {
    // 柔和防削波限幅
    const l = Math.max(-0.96, Math.min(0.96, Math.tanh(left[i] * 1.05)));
    const r = Math.max(-0.96, Math.min(0.96, Math.tanh(right[i] * 1.05)));
    pcm.writeInt16LE(Math.round(l * 32767), i * 4);
    pcm.writeInt16LE(Math.round(r * 32767), i * 4 + 2);
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, Buffer.concat([header, pcm]));
}

function generateFoleySfx(type: string, sampleRate = SAMPLE_RATE): Float32Array {
  const kind = String(type || 'soft_tick').toLowerCase();
  const dur =
    kind.includes('arc') || kind.includes('spark')
      ? 0.24
      : kind.includes('chime') || kind.includes('confirm')
        ? 0.30
        : kind.includes('whoosh') || kind.includes('slide')
          ? 0.24
          : kind.includes('alert') || kind.includes('buzzer')
            ? 0.22
            : kind.includes('pop')
              ? 0.10
              : 0.065;
  const n = Math.floor(dur * sampleRate);
  const out = new Float32Array(n);

  if (kind.includes('arc') || kind.includes('spark')) {
    let seed = 90210;
    let prev = 0;
    for (let i = 0; i < n; i += 1) {
      const t = i / sampleRate;
      const burst = Math.sin(Math.PI * (i / n)) * (0.65 + 0.35 * Math.sin(2 * Math.PI * 52 * t));
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const white = (seed / 0xffffffff) * 2 - 1;
      const hp = white - prev * 0.82;
      prev = white;
      const crackle = Math.abs(white) > 0.78 ? hp * 1.4 : hp * 0.45;
      const hum = Math.sin(2 * Math.PI * 100 * t) * 0.22;
      out[i] = (crackle * 0.75 + hum) * burst * Math.exp(-t * 6.5) * 0.24;
    }
    return out;
  }

  if (kind.includes('chime') || kind.includes('confirm')) {
    for (let i = 0; i < n; i += 1) {
      const t = i / sampleRate;
      const env = Math.min(1, t / 0.008) * Math.exp(-t * 10.5);
      // 柔和电影级大九度机械确认音（无廉价手机铃声感）
      const s1 = Math.sin(2 * Math.PI * 440.0 * t);
      const s2 = t > 0.05 ? Math.sin(2 * Math.PI * 659.25 * (t - 0.05)) : 0;
      const click = Math.exp(-t * 140) * Math.sin(2 * Math.PI * 1800 * t) * 0.25;
      out[i] = (s1 * 0.48 + s2 * 0.46 + click) * env * 0.19;
    }
    return out;
  }

  if (kind.includes('alert') || kind.includes('buzzer')) {
    for (let i = 0; i < n; i += 1) {
      const t = i / sampleRate;
      const env = Math.min(1, t / 0.006) * Math.exp(-t * 11);
      // 低沉克制警示脉冲 + 继电器微咔哒（拒绝尖锐刺耳蜂鸣）
      const sub = Math.sin(2 * Math.PI * 146.83 * t) * 0.65;
      const overtone = Math.sin(2 * Math.PI * 220.0 * t) * 0.35;
      const relay = Math.exp(-t * 120) * Math.sin(2 * Math.PI * 1350 * t) * 0.4;
      out[i] = (sub + overtone + relay) * env * 0.20;
    }
    return out;
  }

  if (kind.includes('whoosh') || kind.includes('slide')) {
    let lp = 0;
    let seed = 1337;
    for (let i = 0; i < n; i += 1) {
      const t = i / sampleRate;
      const p = i / n;
      const env = Math.sin(Math.PI * p) * Math.exp(-t * 3.8);
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const noise = (seed / 0xffffffff) * 2 - 1;
      lp = lp * 0.91 + noise * 0.09;
      const body = Math.sin(2 * Math.PI * (95 + 115 * p) * t) * 0.42;
      out[i] = (lp * 0.58 + body) * env * 0.22;
    }
    return out;
  }

  if (kind.includes('pop')) {
    for (let i = 0; i < n; i += 1) {
      const t = i / sampleRate;
      const p = i / n;
      const env = Math.min(1, t / 0.005) * Math.exp(-t * 32);
      const freq = 320 + 280 * p;
      out[i] = Math.sin(2 * Math.PI * freq * t) * env * 0.19;
    }
    return out;
  }

  // soft_tick / marker_glide default：清脆克制精密刻度滴答
  for (let i = 0; i < n; i += 1) {
    const t = i / sampleRate;
    const env = Math.min(1, t / 0.0025) * Math.exp(-t * 58);
    out[i] = (Math.sin(2 * Math.PI * 1120 * t) * 0.6 + Math.sin(2 * Math.PI * 2240 * t) * 0.4) * env * 0.15;
  }
  return out;
}

function trimSilencePcm(
  pcm: Float32Array,
  threshold = 0.006,
  padSamples = Math.round(0.04 * SAMPLE_RATE)
): Float32Array {
  let first = 0;
  while (first < pcm.length && Math.abs(pcm[first]) < threshold) first += 1;
  let last = pcm.length - 1;
  while (last > first && Math.abs(pcm[last]) < threshold) last -= 1;
  if (first >= last) return pcm;
  const s = Math.max(0, first - padSamples);
  const e = Math.min(pcm.length, last + padSamples);
  return pcm.subarray(s, e);
}

export interface ShotEffectiveDuration {
  plannedSec: number;
  voiceSec: number;
  leadInSec: number;
  effectiveSec: number;
  audioDriven: boolean;
}

async function synthesizeShotVoicePcm(opts: {
  shot: MicrocourseShot;
  voice: string;
  cacheDir: string;
  skipAudioTts?: boolean;
}): Promise<{ pcm: Float32Array; timing: ShotEffectiveDuration; usedTts: boolean; warning?: string }> {
  const { shot, voice, cacheDir, skipAudioTts } = opts;
  const plannedSec = Math.max(1, Number(shot.durationSec) || 6);
  const fallbackSamples = Math.max(1, Math.round(plannedSec * SAMPLE_RATE));
  const fallbackTiming: ShotEffectiveDuration = {
    plannedSec,
    voiceSec: 0,
    leadInSec: 0.12,
    effectiveSec: plannedSec,
    audioDriven: false
  };

  if (skipAudioTts) {
    return { pcm: new Float32Array(fallbackSamples), timing: fallbackTiming, usedTts: false };
  }

  const cleanText = normalizeTtsText(shot.narration);
  if (!cleanText) {
    return { pcm: new Float32Array(fallbackSamples), timing: fallbackTiming, usedTts: false };
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  const mp3Path = path.join(cacheDir, `${shot.shotId}_vo.mp3`);
  const wavPath = path.join(cacheDir, `${shot.shotId}_vo_48k.wav`);

  if (!fs.existsSync(wavPath) || fs.statSync(wavPath).size < 1024) {
    let ttsOk = false;
    let lastErr = '';
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await execFileAsync(
          'edge-tts',
          ['--voice', voice, '--rate=+4%', '--text', cleanText, '--write-media', mp3Path],
          { timeout: 25000, windowsHide: true }
        );
        if (fs.existsSync(mp3Path) && fs.statSync(mp3Path).size > 256) {
          ttsOk = true;
          break;
        }
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }
    if (!ttsOk) {
      return {
        pcm: new Float32Array(fallbackSamples),
        timing: fallbackTiming,
        usedTts: false,
        warning: `镜头 ${shot.shotId} 语音合成不可用（已用静音垫轨确保离线可渲染）：${lastErr.slice(0, 100)}`
      };
    }

    try {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-v', 'error', '-i', mp3Path, '-ac', '1', '-ar', String(SAMPLE_RATE), '-c:a', 'pcm_s16le', wavPath],
        { timeout: 20000, windowsHide: true }
      );
    } catch (err) {
      return {
        pcm: new Float32Array(fallbackSamples),
        timing: fallbackTiming,
        usedTts: false,
        warning: `镜头 ${shot.shotId} 语音转码失败：${err instanceof Error ? err.message.slice(0, 90) : String(err)}`
      };
    }
  }

  // 先音后画：裁剪 MP3 首尾无效死静，精确测量真实口播时长作为镜头唯一主时钟
  const rawPcm = trimSilencePcm(readPcm16MonoWavToFloat32(wavPath));
  const voiceSec = Number((rawPcm.length / SAMPLE_RATE).toFixed(3));
  const leadInSec = 0.14;
  const tailBreathSec = 0.42;
  const effectiveSec = Number(Math.max(2.0, leadInSec + voiceSec + tailBreathSec).toFixed(2));
  const targetSamples = Math.max(1, Math.round(effectiveSec * SAMPLE_RATE));

  const out = new Float32Array(targetSamples);
  const startOffset = Math.min(Math.round(leadInSec * SAMPLE_RATE), Math.max(0, targetSamples - rawPcm.length));
  const copyLen = Math.min(rawPcm.length, targetSamples - startOffset);
  for (let i = 0; i < copyLen; i += 1) {
    out[startOffset + i] = rawPcm[i] * 0.92;
  }
  return {
    pcm: out,
    timing: {
      plannedSec,
      voiceSec,
      leadInSec,
      effectiveSec,
      audioDriven: true
    },
    usedTts: true
  };
}

export interface AudioMixResult {
  totalDurationSec: number;
  masterWavPath: string;
  dryWavPath: string;
  subtitlesByShot: Record<string, SubtitleCue[]>;
  shotEffectiveDurations: Record<string, ShotEffectiveDuration>;
  ttsSynthesizedCount: number;
  warnings: string[];
}

/**
 * 先音后画合成整片音轨并强制双轨落盘：
 * 1) 每镜自动以真实口播时长 + 0.42s 呼吸留白锁死成片时长（根治口播已停、画面硬撑 5 秒静音问题）
 * 2) master_mix.wav（配音 + 等比贴合节拍的 Foley 音效 + 自动闪避暖调环境 BGM）
 * 3) dry_vo_sfx_no_bgm.wav（纯净无配乐干轨，满足学校后期替换背景乐或真人配音需求）
 */
export async function buildMicrocourseAudioMix(opts: {
  shots: MicrocourseShot[];
  cacheDir: string;
  masterWavPath: string;
  dryWavPath: string;
  voice?: string;
  skipAudioTts?: boolean;
}): Promise<AudioMixResult> {
  const { shots, cacheDir, masterWavPath, dryWavPath, skipAudioTts } = opts;
  const voice = opts.voice || 'zh-CN-YunxiNeural';
  const warnings: string[] = [];
  const subtitlesByShot: Record<string, SubtitleCue[]> = {};
  const shotEffectiveDurations: Record<string, ShotEffectiveDuration> = {};

  // 先逐镜合成配音，确定每镜真实有效时长后再分配总 PCM 缓冲
  const synthesized: Array<{ shot: MicrocourseShot; pcm: Float32Array; timing: ShotEffectiveDuration }> = [];
  let ttsSynthesizedCount = 0;
  let totalDurationSec = 0;

  for (const shot of shots) {
    const voRes = await synthesizeShotVoicePcm({ shot, voice, cacheDir, skipAudioTts });
    if (voRes.usedTts) ttsSynthesizedCount += 1;
    if (voRes.warning) warnings.push(voRes.warning);
    synthesized.push({ shot, pcm: voRes.pcm, timing: voRes.timing });
    shotEffectiveDurations[shot.shotId] = voRes.timing;
    subtitlesByShot[shot.shotId] = splitChineseSubtitles(
      shot.narration,
      voRes.timing.effectiveSec,
      voRes.timing.audioDriven
        ? { startSec: voRes.timing.leadInSec, endSec: voRes.timing.leadInSec + voRes.timing.voiceSec }
        : undefined
    );
    totalDurationSec += voRes.timing.effectiveSec;
  }

  totalDurationSec = Number(totalDurationSec.toFixed(2));
  const totalSamples = Math.max(SAMPLE_RATE, Math.round(totalDurationSec * SAMPLE_RATE));
  const dryL = new Float32Array(totalSamples);
  const dryR = new Float32Array(totalSamples);
  const voiceEnvelope = new Float32Array(totalSamples);

  let cursorSec = 0;
  for (const { shot, pcm, timing } of synthesized) {
    const dur = timing.effectiveSec;
    const scaleRatio = dur / Math.max(0.5, timing.plannedSec);
    const startIdx = Math.round(cursorSec * SAMPLE_RATE);

    const len = Math.min(pcm.length, totalSamples - startIdx);
    for (let i = 0; i < len; i += 1) {
      const s = pcm[i];
      dryL[startIdx + i] += s;
      dryR[startIdx + i] += s;
      voiceEnvelope[startIdx + i] = Math.abs(s);
    }

    // 混合镜头内 Foley 音效（按真实时长比例同步缩放，紧贴画面节拍）
    const sfxList = shot.audio?.sfx || [];
    for (const ev of sfxList) {
      const scaledAt = (Number(ev.atSec) || 0) * scaleRatio;
      const at = Math.max(0, Math.min(dur - 0.12, scaledAt));
      const evStart = Math.round((cursorSec + at) * SAMPLE_RATE);
      const sfxPcm = generateFoleySfx(ev.type);
      const sfxLen = Math.min(sfxPcm.length, totalSamples - evStart);
      for (let i = 0; i < sfxLen; i += 1) {
        dryL[evStart + i] += sfxPcm[i] * 0.96;
        dryR[evStart + i] += sfxPcm[i] * 1.04;
      }
    }

    cursorSec += dur;
  }

  // 落盘无配乐干轨
  writeStereoPcm16Wav(dryWavPath, dryL, dryR);

  // 生成电影纪录片级深沉极简脉冲声床（A 小调/大九度温润氛围 + 缓慢呼吸，人声起时柔顺闪避 -11 dB，绝不抢戏）
  const masterL = new Float32Array(dryL);
  const masterR = new Float32Array(dryR);
  const chords = [
    [55.0, 110.0, 164.81, 246.94],  // Am9（克制深邃）
    [65.41, 130.81, 196.0, 293.66], // Cmaj9（开阔剖析）
    [87.31, 130.81, 174.61, 261.63],// Fmaj7（推进过渡）
    [73.42, 146.83, 220.0, 293.66]  // Dm9/5（沉稳收束）
  ];
  let smoothVoice = 0;
  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / SAMPLE_RATE;
    smoothVoice = smoothVoice * 0.9993 + voiceEnvelope[i] * 0.0007;
    const duck = smoothVoice > 0.014 ? 0.26 : 0.78;
    const fadeIn = Math.min(1, t / 1.4);
    const fadeOut = Math.min(1, Math.max(0, (totalDurationSec - t) / 1.6));

    // 和弦之间做 0.8s 丝滑交叉淡化，避免每 4 秒生硬换声
    const barPosRaw = t / 5.0;
    const cIdx = Math.floor(barPosRaw) % chords.length;
    const nextIdx = (cIdx + 1) % chords.length;
    const barFrac = barPosRaw - Math.floor(barPosRaw);
    const xfade = barFrac > 0.84 ? (barFrac - 0.84) / 0.16 : 0;
    const cA = chords[cIdx];
    const cB = chords[nextIdx];

    // 柔和心跳低频呼吸脉冲（0.5Hz，极克制不扰听觉）
    const pulse = 0.76 + 0.24 * Math.sin(Math.PI * (t * 0.5));
    let padL = 0;
    let padR = 0;
    const weights = [0.36, 0.26, 0.16, 0.10];
    for (let k = 0; k < 4; k += 1) {
      const w = weights[k];
      const fA = cA[k];
      const fB = cB[k];
      const sAL = Math.sin(2 * Math.PI * fA * t + k * 0.4);
      const sAR = Math.sin(2 * Math.PI * (fA * 1.0014) * t + k * 0.9);
      const sBL = Math.sin(2 * Math.PI * fB * t + k * 0.4);
      const sBR = Math.sin(2 * Math.PI * (fB * 1.0014) * t + k * 0.9);
      padL += (sAL * (1 - xfade) + sBL * xfade) * w;
      padR += (sAR * (1 - xfade) + sBR * xfade) * w;
    }
    const bgmGain = 0.044 * duck * fadeIn * fadeOut * pulse;
    masterL[i] += padL * bgmGain;
    masterR[i] += padR * bgmGain;
  }

  writeStereoPcm16Wav(masterWavPath, masterL, masterR);

  return {
    totalDurationSec,
    masterWavPath,
    dryWavPath,
    subtitlesByShot,
    shotEffectiveDurations,
    ttsSynthesizedCount,
    warnings
  };
}

/**
 * 成片 12fps 逐帧像素质检（纯 Node 接收 ffmpeg 灰度流，不依赖 Python/OpenCV）：
 * 自动检测黑屏帧、转场切点和超过 3.8 秒的画面假死冻结段。
 */
export async function auditRenderedMp4Pixels(mp4Path: string): Promise<Mp4PixelQaReport> {
  const w = 160;
  const h = 90;
  const frameSize = w * h;
  const sampleFps = 12;

  const { stdout } = await execFileAsync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      mp4Path,
      '-vf',
      `fps=${sampleFps},scale=${w}:${h},format=gray`,
      '-f',
      'rawvideo',
      'pipe:1'
    ],
    { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, timeout: 60000, windowsHide: true }
  );

  const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  const frameCount = Math.floor(buf.length / frameSize);
  let blackFrameCount = 0;
  const sceneCuts: Array<{ atSec: number; diff: number }> = [];
  const longFreezes: Array<{ startSec: number; endSec: number; durationSec: number }> = [];

  let freezeStartFrame: number | null = null;

  for (let f = 0; f < frameCount; f += 1) {
    const base = f * frameSize;
    let sum = 0;
    let brightPixels = 0;
    for (let i = 0; i < frameSize; i += 1) {
      const px = buf[base + i];
      sum += px;
      if (px > 36) brightPixels += 1;
    }
    const mean = sum / frameSize;
    // 仅当整帧接近死黑且几乎无可见发光主体时才判定为黑屏故障（兼容深黑电影极简风）
    if (mean < 4.5 || (mean < 8.0 && brightPixels < 12)) blackFrameCount += 1;

    if (f > 0) {
      const prevBase = (f - 1) * frameSize;
      let diffSum = 0;
      for (let i = 0; i < frameSize; i += 1) {
        diffSum += Math.abs(buf[base + i] - buf[prevBase + i]);
      }
      const mae = diffSum / frameSize;
      if (mae > 14.0) {
        sceneCuts.push({ atSec: Number((f / sampleFps).toFixed(2)), diff: Number(mae.toFixed(2)) });
      }
      if (mae < 0.08) {
        if (freezeStartFrame === null) freezeStartFrame = f - 1;
      } else if (freezeStartFrame !== null) {
        const freezeDur = (f - freezeStartFrame) / sampleFps;
        if (freezeDur >= 4.2) {
          longFreezes.push({
            startSec: Number((freezeStartFrame / sampleFps).toFixed(2)),
            endSec: Number((f / sampleFps).toFixed(2)),
            durationSec: Number(freezeDur.toFixed(2))
          });
        }
        freezeStartFrame = null;
      }
    }
  }
  if (freezeStartFrame !== null) {
    const freezeDur = (frameCount - freezeStartFrame) / sampleFps;
    if (freezeDur >= 4.2) {
      longFreezes.push({
        startSec: Number((freezeStartFrame / sampleFps).toFixed(2)),
        endSec: Number((frameCount / sampleFps).toFixed(2)),
        durationSec: Number(freezeDur.toFixed(2))
      });
    }
  }

  return {
    sampledFrames: frameCount,
    blackFrameCount,
    sceneCuts,
    longFreezes,
    passed: frameCount > 0 && blackFrameCount === 0
  };
}

export interface Mp4ProbeSummary {
  ok: boolean;
  durationSec: number;
  width: number;
  height: number;
  videoCodec?: string;
  audioCodec?: string;
  pixFmt?: string;
  colorSpace?: string;
  colorPrimaries?: string;
  colorTransfer?: string;
  bt709Verified: boolean;
}

export async function probeRenderedMp4(mp4Path: string): Promise<Mp4ProbeSummary> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', mp4Path],
    { timeout: 15000, windowsHide: true }
  );
  const parsed = JSON.parse(String(stdout || '{}')) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      pix_fmt?: string;
      color_space?: string;
      color_primaries?: string;
      color_transfer?: string;
    }>;
  };
  const v = (parsed.streams || []).find((s) => s.codec_type === 'video');
  const a = (parsed.streams || []).find((s) => s.codec_type === 'audio');
  const bt709Verified =
    v?.pix_fmt === 'yuv420p' &&
    v?.color_space === 'bt709' &&
    v?.color_primaries === 'bt709' &&
    v?.color_transfer === 'bt709';

  return {
    ok: Boolean(v && a),
    durationSec: Number(parsed.format?.duration || 0),
    width: Number(v?.width || 0),
    height: Number(v?.height || 0),
    videoCodec: v?.codec_name,
    audioCodec: a?.codec_name,
    pixFmt: v?.pix_fmt,
    colorSpace: v?.color_space,
    colorPrimaries: v?.color_primaries,
    colorTransfer: v?.color_transfer,
    bt709Verified
  };
}
