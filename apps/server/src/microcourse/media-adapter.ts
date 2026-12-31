import fs from 'node:fs';
import path from 'node:path';
import type { AssetPromptSpec, MicrocourseShot, ResolvedShotMedia } from './types.js';

export interface MediaAdapterConfig {
  realisticBoostEnabled: boolean;
  provider: 'volcengine-ark' | 'none';
  apiKey: string;
  baseUrl: string;
  seedreamModel: string;
  seedanceModel: string;
}

export function resolveMediaAdapterConfig(overrideBoost?: boolean): MediaAdapterConfig {
  const envBoostRaw = String(process.env.TELO_MICROCOURSE_REALISTIC_BOOST ?? '1').trim().toLowerCase();
  const envBoost = envBoostRaw !== '0' && envBoostRaw !== 'false' && envBoostRaw !== 'off';
  const realisticBoostEnabled = overrideBoost !== undefined ? Boolean(overrideBoost) : envBoost;
  const apiKey = String(process.env.TELO_VOLC_ARK_API_KEY || process.env.VOLC_ARK_API_KEY || '').trim();
  const baseUrl = String(process.env.TELO_VOLC_ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/+$/, '');
  const seedreamModel = String(process.env.TELO_SEEDREAM_MODEL || 'doubao-seedream-4-0-250828').trim();
  const seedanceModel = String(process.env.TELO_SEEDANCE_MODEL || 'doubao-seedance-1-0-pro-250528').trim();

  return {
    realisticBoostEnabled,
    provider: apiKey ? 'volcengine-ark' : 'none',
    apiKey,
    baseUrl,
    seedreamModel,
    seedanceModel
  };
}

const ZERO_TEXT_GUARD =
  '纯摄影/工业级写实渲染画面，严禁出现任何文字、字母、数字、箭头、标尺、UI 边框、热力标注字样或水印，四周留约 18% 干净背景供代码层叠加标注。';

function mapAspectToSize(aspect?: string): string {
  const a = String(aspect || '4:3').trim();
  if (a === '3:4') return '1024x1365';
  if (a === '16:9') return '1440x810';
  if (a === '1:1') return '1024x1024';
  return '1280x960';
}

function findExistingTeacherAsset(projectDir: string, rawFile: string): string | null {
  const clean = String(rawFile || '').trim().replace(/^\/+/, '');
  if (!clean) return null;
  const candidates = [
    path.resolve(projectDir, clean),
    path.resolve(projectDir, path.basename(clean)),
    path.resolve(projectDir, 'assets', 'teacher', path.basename(clean)),
    path.resolve(projectDir, 'assets', path.basename(clean))
  ];
  const realRoot = fs.existsSync(projectDir) ? fs.realpathSync(projectDir) : path.resolve(projectDir);
  for (const cand of candidates) {
    if (!fs.existsSync(cand)) continue;
    try {
      const real = fs.realpathSync(cand);
      if (real === realRoot || real.startsWith(realRoot + path.sep)) {
        return real;
      }
    } catch {
      // ignore broken symlink
    }
  }
  return null;
}

async function generateSeedreamImage(opts: {
  cfg: MediaAdapterConfig;
  spec: AssetPromptSpec;
  outPath: string;
  refImagePath?: string | null;
  fetchImpl: typeof fetch;
}): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
  const { cfg, spec, outPath, refImagePath, fetchImpl } = opts;
  const fullPrompt = [
    spec.prompt.trim(),
    spec.negativeConstraints ? `禁忌约束：${spec.negativeConstraints.trim()}` : '',
    ZERO_TEXT_GUARD
  ]
    .filter(Boolean)
    .join('\n');

  const body: Record<string, unknown> = {
    model: cfg.seedreamModel,
    prompt: fullPrompt,
    size: mapAspectToSize(spec.aspectRatio),
    response_format: 'b64_json',
    watermark: false
  };

  if (refImagePath && fs.existsSync(refImagePath)) {
    const ext = path.extname(refImagePath).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : 'image/jpeg';
    body.image = `data:${mime};base64,${fs.readFileSync(refImagePath).toString('base64')}`;
  }

  try {
    const res = await fetchImpl(`${cfg.baseUrl}/images/generations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return { ok: false, reason: `Seedream HTTP ${res.status}: ${txt.slice(0, 180)}` };
    }
    const json = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
    const first = json?.data?.[0];
    if (first?.b64_json) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, Buffer.from(first.b64_json, 'base64'));
      return { ok: true, path: outPath };
    }
    if (first?.url) {
      const imgRes = await fetchImpl(first.url);
      if (!imgRes.ok) return { ok: false, reason: `Seedream 图片下载失败 HTTP ${imgRes.status}` };
      const buf = Buffer.from(await imgRes.arrayBuffer());
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, buf);
      return { ok: true, path: outPath };
    }
    return { ok: false, reason: 'Seedream 返回体中未包含 b64_json 或 url' };
  } catch (err) {
    return { ok: false, reason: `Seedream 网络调用失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

async function generateSeedanceVideo(opts: {
  cfg: MediaAdapterConfig;
  spec: AssetPromptSpec;
  outPath: string;
  firstFramePath?: string | null;
  fetchImpl: typeof fetch;
}): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
  const { cfg, spec, outPath, firstFramePath, fetchImpl } = opts;
  const content: Array<Record<string, unknown>> = [
    {
      type: 'text',
      text: `${spec.prompt.trim()} --duration ${Math.min(5, Math.max(3, spec.durationSec || 4))} --camerafixed true`
    }
  ];
  if (firstFramePath && fs.existsSync(firstFramePath)) {
    const ext = path.extname(firstFramePath).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : 'image/jpeg';
    content.push({
      type: 'image_url',
      image_url: { url: `data:${mime};base64,${fs.readFileSync(firstFramePath).toString('base64')}` }
    });
  }

  try {
    const createRes = await fetchImpl(`${cfg.baseUrl}/contents/generations/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`
      },
      body: JSON.stringify({ model: cfg.seedanceModel, content })
    });
    if (!createRes.ok) {
      const txt = await createRes.text().catch(() => '');
      return { ok: false, reason: `Seedance 创建任务失败 HTTP ${createRes.status}: ${txt.slice(0, 180)}` };
    }
    const created = (await createRes.json()) as { id?: string; content?: { video_url?: string } };
    if (created?.content?.video_url) {
      const dl = await fetchImpl(created.content.video_url);
      if (dl.ok) {
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, Buffer.from(await dl.arrayBuffer()));
        return { ok: true, path: outPath };
      }
    }
    const taskId = created?.id;
    if (!taskId) return { ok: false, reason: 'Seedance 未返回任务 ID' };

    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 3000));
      const poll = await fetchImpl(`${cfg.baseUrl}/contents/generations/tasks/${taskId}`, {
        headers: { Authorization: `Bearer ${cfg.apiKey}` }
      });
      if (!poll.ok) continue;
      const st = (await poll.json()) as {
        status?: string;
        content?: { video_url?: string };
        error?: { message?: string };
      };
      if (st.status === 'succeeded' && st.content?.video_url) {
        const dl = await fetchImpl(st.content.video_url);
        if (!dl.ok) return { ok: false, reason: `Seedance 成片下载失败 HTTP ${dl.status}` };
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, Buffer.from(await dl.arrayBuffer()));
        return { ok: true, path: outPath };
      }
      if (st.status === 'failed' || st.status === 'canceled') {
        return { ok: false, reason: `Seedance 任务失败：${st.error?.message || st.status}` };
      }
    }
    return { ok: false, reason: 'Seedance 任务轮询超时（120s）' };
  } catch (err) {
    return { ok: false, reason: `Seedance 网络调用失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * 统一解析每个镜头的三层素材（L1 教师原图优先 -> L2 Seedream 写实增配 -> L3 Seedance 3-5s 动作高光 -> 离线/关开关无缝降级纯代码线图）。
 */
export async function resolveMicrocourseShotMedia(opts: {
  projectDir: string;
  shots: MicrocourseShot[];
  realisticBoost?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<{ config: MediaAdapterConfig; resolved: ResolvedShotMedia[] }> {
  const { projectDir, shots } = opts;
  const fetchImpl = opts.fetchImpl || fetch;
  const cfg = resolveMediaAdapterConfig(opts.realisticBoost);
  const generatedDir = path.join(projectDir, '.microcourse-cache', 'generated-media');
  const resolved: ResolvedShotMedia[] = [];
  const generatedByShotId = new Map<string, string>();

  for (const shot of shots) {
    // 1. L1 优先：教师已上传的真实原图（严禁生图覆写）
    if (shot.teacherAsset?.file) {
      const existing = findExistingTeacherAsset(projectDir, shot.teacherAsset.file);
      if (existing) {
        const relWeb = '/' + path.relative(projectDir, existing).replace(/\\/g, '/');
        resolved.push({
          shotId: shot.shotId,
          layer: 'L1_teacher_original',
          localPath: existing,
          webPath: relWeb
        });
        generatedByShotId.set(shot.shotId, existing);
        continue;
      }
    }

    // 2. L2 / L3：仅当分镜声明了 assetPromptSpec 时按需启用写实增配开关（兼容单对象或数组写法）
    const spec = Array.isArray(shot.assetPromptSpec) ? shot.assetPromptSpec[0] : shot.assetPromptSpec;
    if (!spec || !spec.prompt?.trim()) {
      resolved.push({
        shotId: shot.shotId,
        layer: 'pure_code_schematic',
        fallbackReason: shot.teacherAsset?.file
          ? `未在项目内找到教师原图「${shot.teacherAsset.file}」，已自动以工程线图兜底并标待传`
          : undefined
      });
      continue;
    }

    if (!cfg.realisticBoostEnabled) {
      resolved.push({
        shotId: shot.shotId,
        layer: 'pure_code_schematic',
        fallbackReason: '已关闭写实生图增配开关，自动采用纯代码专业工程线图渲染'
      });
      continue;
    }

    if (!cfg.apiKey) {
      resolved.push({
        shotId: shot.shotId,
        layer: 'pure_code_schematic',
        fallbackReason: '未配置火山引擎 Ark 密钥（TELO_VOLC_ARK_API_KEY），已无缝降级为纯代码工程线图渲染'
      });
      continue;
    }

    if (spec.kind === 'image_to_video') {
      const outMp4 = path.join(generatedDir, `${shot.shotId}_seedance.mp4`);
      if (fs.existsSync(outMp4) && fs.statSync(outMp4).size > 4096) {
        resolved.push({
          shotId: shot.shotId,
          layer: 'L3_seedance_video',
          localPath: outMp4,
          webPath: '/' + path.relative(projectDir, outMp4).replace(/\\/g, '/'),
          provider: cfg.provider,
          model: cfg.seedanceModel
        });
        continue;
      }
      const refPath = spec.refAssetId ? generatedByShotId.get(spec.refAssetId) || null : null;
      const vidRes = await generateSeedanceVideo({ cfg, spec, outPath: outMp4, firstFramePath: refPath, fetchImpl });
      if (vidRes.ok) {
        resolved.push({
          shotId: shot.shotId,
          layer: 'L3_seedance_video',
          localPath: vidRes.path,
          webPath: '/' + path.relative(projectDir, vidRes.path).replace(/\\/g, '/'),
          provider: cfg.provider,
          model: cfg.seedanceModel
        });
      } else {
        resolved.push({
          shotId: shot.shotId,
          layer: 'pure_code_schematic',
          fallbackReason: `${vidRes.reason}（已自动降级为纯代码专业工程线图）`
        });
      }
      continue;
    }

    // L2 Seedream 文生图 / 参考图一致改图
    const outImg = path.join(generatedDir, `${shot.shotId}_seedream.png`);
    if (fs.existsSync(outImg) && fs.statSync(outImg).size > 2048) {
      resolved.push({
        shotId: shot.shotId,
        layer: 'L2_seedream_generated',
        localPath: outImg,
        webPath: '/' + path.relative(projectDir, outImg).replace(/\\/g, '/'),
        provider: cfg.provider,
        model: cfg.seedreamModel
      });
      generatedByShotId.set(shot.shotId, outImg);
      continue;
    }
    const refPath = spec.refAssetId
      ? generatedByShotId.get(spec.refAssetId) || findExistingTeacherAsset(projectDir, spec.refAssetId)
      : null;
    const imgRes = await generateSeedreamImage({ cfg, spec, outPath: outImg, refImagePath: refPath, fetchImpl });
    if (imgRes.ok) {
      resolved.push({
        shotId: shot.shotId,
        layer: 'L2_seedream_generated',
        localPath: imgRes.path,
        webPath: '/' + path.relative(projectDir, imgRes.path).replace(/\\/g, '/'),
        provider: cfg.provider,
        model: cfg.seedreamModel
      });
      generatedByShotId.set(shot.shotId, imgRes.path);
    } else {
      resolved.push({
        shotId: shot.shotId,
        layer: 'pure_code_schematic',
        fallbackReason: `${imgRes.reason}（已自动降级为纯代码专业工程线图）`
      });
    }
  }

  return { config: cfg, resolved };
}
