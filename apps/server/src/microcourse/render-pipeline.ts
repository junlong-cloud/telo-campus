import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runRoleValidatorScript } from '../catalog.js';
import { auditRenderedMp4Pixels, buildMicrocourseAudioMix, probeRenderedMp4 } from './audio-and-qa.js';
import { buildInteractiveCompanionHtml } from './interactive-companion.js';
import { resolveMicrocourseShotMedia } from './media-adapter.js';
import {
  buildMicrocourseStageHtml,
  STAGE_RENDER_VERSION,
  type CustomSceneScriptEntry
} from './stage-builder.js';
import {
  resolveShotBlockId,
  type DomOverlapIssue,
  type MicrocourseRenderOptions,
  type MicrocourseRenderReport,
  type MicrocourseShot,
  type MicrocourseStoryboard,
  type ResolvedShotMedia
} from './types.js';

const execFileAsync = promisify(execFile);

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.wav': 'audio/wav',
  '.glb': 'model/gltf-binary'
};

export function findChromiumExecutable(): string | null {
  const candidates: string[] = [];
  if (process.env.TELO_CHROME_PATH) candidates.push(process.env.TELO_CHROME_PATH);
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);

  // Playwright cached Chromium (Windows / macOS / Linux)
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const pwRoots = [
    path.join(localAppData, 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
  ];
  for (const root of pwRoots) {
    if (!fs.existsSync(root)) continue;
    try {
      const dirs = fs
        .readdirSync(root)
        .filter((d) => /^chromium-\d+$/i.test(d))
        .sort()
        .reverse();
      for (const d of dirs) {
        candidates.push(
          path.join(root, d, 'chrome-win64', 'chrome.exe'),
          path.join(root, d, 'chrome-win', 'chrome.exe'),
          path.join(root, d, 'chrome-linux', 'chrome'),
          path.join(root, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
        );
      }
    } catch {
      // ignore
    }
  }

  // System Chrome / Edge / Chromium
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    );
  } else {
    candidates.push('/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome');
  }

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

class CdpSession {
  private proc: ChildProcess;
  private ws: any;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private userDataDir: string;
  public readonly consoleErrors: string[] = [];

  private constructor(proc: ChildProcess, ws: any, userDataDir: string) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
  }

  static async launch(opts: { executablePath: string; width: number; height: number }): Promise<CdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-mc-cdp-'));
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--hide-scrollbars',
      '--mute-audio',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      `--window-size=${opts.width},${opts.height}`,
      'about:blank'
    ];

    const proc = spawn(opts.executablePath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

    let port = 0;
    let stderrBuf = '';
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`启动无头浏览器超时（stderr: ${stderrBuf.slice(-260)}）`));
      }, 20000);

      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`无头浏览器提前退出（code=${code}, stderr=${stderrBuf.slice(-260)}）`));
      });

      proc.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        const m = stderrBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (m) {
          port = Number(m[1]);
          clearTimeout(timer);
          resolve();
        }
      });
    });

    // 获取页面目标 WebSocket URL
    let pageWsUrl = '';
    for (let attempt = 0; attempt < 25; attempt += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (res.ok) {
          const targets = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (page?.webSocketDebuggerUrl) {
            pageWsUrl = page.webSocketDebuggerUrl;
            break;
          }
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!pageWsUrl) {
      proc.kill();
      throw new Error('未能获取到无头浏览器页面调试通道（/json/list）');
    }

    const GlobalWebSocket = (globalThis as unknown as { WebSocket?: new (u: string) => any }).WebSocket;
    if (!GlobalWebSocket) {
      proc.kill();
      throw new Error('当前 Node 运行时缺少内置 WebSocket，请使用 Node 22+');
    }

    const ws = new GlobalWebSocket(pageWsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接浏览器 CDP WebSocket 超时')), 10000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', (err: unknown) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket 连接失败：${String(err)}`));
      });
    });

    const session = new CdpSession(proc, ws, userDataDir);
    ws.addEventListener('message', (ev: { data: string | Buffer }) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
          method?: string;
          params?: any;
        };
        if (typeof msg.id === 'number') {
          const p = session.pending.get(msg.id);
          if (p) {
            session.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
            else p.resolve(msg.result);
          }
        } else if (msg.method === 'Runtime.exceptionThrown') {
          const desc = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'Uncaught exception';
          session.consoleErrors.push(String(desc));
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          const text = (msg.params.args || []).map((a: any) => a.value ?? a.description ?? '').join(' ');
          if (text) session.consoleErrors.push(text);
        }
      } catch {
        // ignore parse noise
      }
    });

    await session.send('Page.enable');
    await session.send('Runtime.enable');
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: opts.width,
      height: opts.height,
      deviceScaleFactor: 1,
      mobile: false
    });
    return session;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 命令超时：${method}`));
      }, 30000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS eval error');
    }
    return res?.result?.value as T;
  }

  async capturePng(): Promise<Buffer> {
    const res = await this.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true
    });
    return Buffer.from(res.data, 'base64');
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    try {
      this.proc.kill();
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 150));
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true });
    } catch {
      // ignore Windows transient lock
    }
  }
}

async function startProjectStaticServer(projectDir: string): Promise<{ server: http.Server; baseUrl: string }> {
  const realRoot = fs.realpathSync(projectDir);
  const server = http.createServer((req, res) => {
    try {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const rel = urlPath.replace(/^\/+/, '');
      const abs = path.resolve(realRoot, rel);
      if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
        res.statusCode = 404;
        res.end('Not found');
        return;
      }
      const realAbs = fs.realpathSync(abs);
      if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) {
        res.statusCode = 403;
        res.end('Forbidden');
        return;
      }
      const ext = path.extname(realAbs).toLowerCase();
      res.setHeader('Content-Type', STATIC_MIME[ext] || 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-store');
      fs.createReadStream(realAbs).pipe(res);
    } catch {
      res.statusCode = 500;
      res.end('Server error');
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

function parseStoryboardGateOutput(rawOutput: string): {
  passedGates: number;
  totalGates: number;
  reworkShotIds: Array<{ shotId: string; reasons: string[] }>;
} {
  let passedGates = 0;
  let totalGates = 8;
  const reworkShotIds: Array<{ shotId: string; reasons: string[] }> = [];

  const summaryMatch = rawOutput.match(/(\d+)\s*\/\s*(\d+)/);
  if (summaryMatch) {
    passedGates = Number(summaryMatch[1]);
    totalGates = Number(summaryMatch[2]);
  }
  // 尝试提取脚本末段 JSON（若存在）或按行解析 S01/S02 打回原因
  const shotMap = new Map<string, string[]>();
  const lines = rawOutput.split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/\b(S\d{2,3})\b/);
    if (m && /FAIL|未通过|违规|缺失|过短|过长|偷懒|不合规|偏低/i.test(line)) {
      const arr = shotMap.get(m[1]) || [];
      arr.push(line.trim());
      shotMap.set(m[1], arr);
    }
  }
  for (const [shotId, reasons] of shotMap.entries()) {
    reworkShotIds.push({ shotId, reasons });
  }
  return { passedGates, totalGates, reworkShotIds };
}

async function renderShotSegmentWithFfmpeg(opts: {
  cdp: CdpSession;
  shot: MicrocourseShot;
  shotStartSec: number;
  effectiveDurationSec: number;
  fps: number;
  segPath: string;
  keyframePath: string;
}): Promise<void> {
  const { cdp, shot, shotStartSec, effectiveDurationSec, fps, segPath, keyframePath } = opts;
  const totalFrames = Math.max(1, Math.round(effectiveDurationSec * fps));
  const peakFrameIdx = Math.min(totalFrames - 1, Math.max(0, Math.floor(totalFrames * 0.62)));

  fs.mkdirSync(path.dirname(segPath), { recursive: true });
  fs.mkdirSync(path.dirname(keyframePath), { recursive: true });

  const ff = spawn(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-f',
      'image2pipe',
      '-vcodec',
      'png',
      '-r',
      String(fps),
      '-i',
      '-',
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '18',
      '-vf',
      'scale=in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p',
      '-x264-params',
      'colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-color_range',
      'tv',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      segPath
    ],
    { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true }
  );

  let ffErr = '';
  ff.stderr?.on('data', (c: Buffer) => {
    ffErr += c.toString('utf8');
  });

  const exitPromise = new Promise<number>((resolve, reject) => {
    ff.once('error', reject);
    ff.once('close', (code) => resolve(code ?? 1));
  });

  for (let f = 0; f < totalFrames; f += 1) {
    const globalSec = shotStartSec + f / fps;
    await cdp.evaluate(`window.__renderAt(${globalSec.toFixed(4)})`);
    const png = await cdp.capturePng();
    if (f === peakFrameIdx) {
      fs.writeFileSync(keyframePath, png);
    }
    if (!ff.stdin.write(png)) {
      await once(ff.stdin, 'drain');
    }
  }
  ff.stdin.end();

  const code = await exitPromise;
  if (code !== 0) {
    throw new Error(`FFmpeg 片段编码失败（${shot.shotId}, code=${code}）：${ffErr.slice(0, 240)}`);
  }
}

async function buildKeyframeContactSheets(opts: {
  keyframePaths: string[];
  projectDir: string;
  stem: string;
}): Promise<string[]> {
  const { keyframePaths, projectDir, stem } = opts;
  const valid = keyframePaths.filter((p) => fs.existsSync(p));
  if (valid.length === 0) return [];

  const outNames: string[] = [];
  for (let start = 0; start < valid.length; start += 4) {
    const batch = valid.slice(start, start + 4);
    const pageIdx = String(Math.floor(start / 4) + 1).padStart(2, '0');
    const outName = `${stem}_关键帧抽检_${pageIdx}.png`;
    const outPath = path.join(projectDir, outName);

    if (batch.length === 1) {
      fs.copyFileSync(batch[0], outPath);
      outNames.push(outName);
      continue;
    }

    const args: string[] = ['-y', '-v', 'error'];
    for (const p of batch) {
      args.push('-i', p);
    }
    const cols = 2;
    const rows = batch.length <= 2 ? 1 : 2;
    const filterInputs = batch.map((_, idx) => `[${idx}:v]scale=960:540`).join(';');
    const stackRefs = batch.map((_, idx) => `[v${idx}]`).join('');
    const namedInputs = batch.map((_, idx) => `[${idx}:v]scale=960:540[v${idx}]`).join(';');
    const filter = `${namedInputs};${stackRefs}concat=n=${batch.length}:v=1:a=0,tile=${cols}x${rows}:padding=16:margin=16:color=0x111827[out]`;
    void filterInputs;

    args.push('-filter_complex', filter, '-map', '[out]', '-frames:v', '1', outPath);
    await execFileAsync('ffmpeg', args, { timeout: 30000, windowsHide: true });
    if (fs.existsSync(outPath)) {
      outNames.push(outName);
    }
  }
  return outNames;
}

/**
 * 端到端 AI 动画微课确定性渲染与质检主流程：
 * ① 8 项防偷懒硬质检放行 -> ② 三层素材解析（L1/L2/L3/线图降级） ->
 * ③ 中文语义字幕 + 双轨混音（成片混音 + 无配乐干轨） -> ④ 20 积木舞台 DOM 防碰撞自检 ->
 * ⑤ 分镜哈希缓存分段编码（BT.709） + 关键帧抽检拼图 -> ⑥ 12fps 像素质检 + 同源交互动态课件生成。
 */
export async function renderMicrocourse(opts: MicrocourseRenderOptions): Promise<MicrocourseRenderReport> {
  const warnings: string[] = [];
  const storyboardPath = path.resolve(opts.projectDir, opts.storyboardFileName);
  const boostFlag = opts.realisticBoost !== undefined
    ? Boolean(opts.realisticBoost)
    : String(process.env.TELO_MICROCOURSE_REALISTIC_BOOST ?? '1').trim() !== '0';

  if (!fs.existsSync(storyboardPath)) {
    return {
      ok: false,
      error: `未找到分镜单文件「${opts.storyboardFileName}」`,
      realisticBoostEnabled: boostFlag,
      mediaResolution: [],
      renderedShots: [],
      outputs: { qaSheetFileNames: [] },
      qa: { domOverlapIssues: [], consoleErrors: [] },
      warnings
    };
  }

  // ① 强制过 8 项防偷懒硬质检（不通过直接阻断渲染）
  const gateRes = await runRoleValidatorScript(opts.repoRoot, 'storyboard_check', storyboardPath, []);
  const parsedGate = parseStoryboardGateOutput(gateRes.output || '');
  if (!gateRes.ok) {
    return {
      ok: false,
      error: `分镜单未通过 8 项防偷懒质检（退出码 ${gateRes.exitCode}），已阻断渲染。请仅修改打回镜头并重检后再渲染。`,
      storyboardGate: {
        passed: false,
        passedGates: parsedGate.passedGates,
        totalGates: parsedGate.totalGates,
        reworkShotIds: parsedGate.reworkShotIds,
        rawOutput: gateRes.output
      },
      realisticBoostEnabled: boostFlag,
      mediaResolution: [],
      renderedShots: [],
      outputs: { qaSheetFileNames: [] },
      qa: { domOverlapIssues: [], consoleErrors: [] },
      warnings
    };
  }

  const storyboard = JSON.parse(fs.readFileSync(storyboardPath, 'utf8')) as MicrocourseStoryboard;
  const requestedIds = opts.shotIds && opts.shotIds.length > 0 ? new Set(opts.shotIds.map((s) => s.trim())) : null;
  const activeShots = requestedIds
    ? storyboard.shots.filter((s) => requestedIds.has(s.shotId))
    : storyboard.shots;

  if (activeShots.length === 0) {
    return {
      ok: false,
      error: '没有匹配到可渲染的镜头（请检查 shotIds 参数或 storyboard.json 的 shots 数组）。',
      mode: storyboard.courseMeta.mode,
      courseName: storyboard.courseMeta.courseName,
      topic: storyboard.courseMeta.topic,
      storyboardGate: {
        passed: true,
        passedGates: parsedGate.passedGates || 8,
        totalGates: parsedGate.totalGates || 8,
        reworkShotIds: []
      },
      realisticBoostEnabled: boostFlag,
      mediaResolution: [],
      renderedShots: [],
      outputs: { qaSheetFileNames: [] },
      qa: { domOverlapIssues: [], consoleErrors: [] },
      warnings
    };
  }

  const chromiumPath = findChromiumExecutable();
  if (!chromiumPath) {
    return {
      ok: false,
      error: '未在本机找到可用的 Chrome / Edge / Chromium 可执行文件，请设置环境变量 TELO_CHROME_PATH 后重试。',
      mode: storyboard.courseMeta.mode,
      courseName: storyboard.courseMeta.courseName,
      topic: storyboard.courseMeta.topic,
      storyboardGate: {
        passed: true,
        passedGates: parsedGate.passedGates || 8,
        totalGates: parsedGate.totalGates || 8,
        reworkShotIds: []
      },
      realisticBoostEnabled: boostFlag,
      mediaResolution: [],
      renderedShots: [],
      outputs: { qaSheetFileNames: [] },
      qa: { domOverlapIssues: [], consoleErrors: [] },
      warnings
    };
  }

  const width = opts.width || 1920;
  const height = opts.height || 1080;
  const fps = Math.max(4, Math.min(60, opts.fps || 30));
  const safeStem = `${storyboard.courseMeta.courseName}_${storyboard.courseMeta.topic}`
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .slice(0, 36);
  const outputMp4Name = opts.outputMp4Name
    ? (opts.outputMp4Name.toLowerCase().endsWith('.mp4') ? opts.outputMp4Name : `${opts.outputMp4Name}.mp4`)
    : `${safeStem}_动画微课.mp4`;
  const stem = path.basename(outputMp4Name, '.mp4');

  const cacheRoot = path.join(opts.projectDir, '.microcourse-cache');
  const audioCacheDir = path.join(cacheRoot, 'audio');
  const segmentsDir = path.join(cacheRoot, 'segments');
  const keyframesDir = path.join(cacheRoot, 'keyframes');
  fs.mkdirSync(segmentsDir, { recursive: true });
  fs.mkdirSync(keyframesDir, { recursive: true });

  // ②-A 自动发现按知识点定制的专属镜头场景文件（scenes/<shotId>.js），支持强制门禁防退化为死模板
  const customSceneScripts: Record<string, CustomSceneScriptEntry> = {};
  const missingCustomShots: string[] = [];
  const realProjectRoot = fs.realpathSync(opts.projectDir);
  for (const shot of activeShots) {
    const candidates = [
      shot.sceneFile ? path.resolve(opts.projectDir, shot.sceneFile) : '',
      path.join(opts.projectDir, 'scenes', `${shot.shotId}.js`),
      path.join(opts.projectDir, 'microcourse_scenes', `${shot.shotId}.js`)
    ].filter(Boolean);
    let foundPath: string | null = null;
    for (const c of candidates) {
      if (!fs.existsSync(c)) continue;
      try {
        const real = fs.realpathSync(c);
        if (real === realProjectRoot || real.startsWith(realProjectRoot + path.sep)) {
          foundPath = real;
          break;
        }
      } catch {
        // ignore invalid symlink
      }
    }
    if (foundPath) {
      customSceneScripts[shot.shotId] = {
        file: path.relative(realProjectRoot, foundPath).replace(/\\/g, '/'),
        code: fs.readFileSync(foundPath, 'utf8')
      };
    } else {
      missingCustomShots.push(shot.shotId);
    }
  }

  if (opts.requireCustomScenes && missingCustomShots.length > 0) {
    return {
      ok: false,
      error: `已开启「按知识点定制主视觉」门禁：以下镜头缺少专属场景代码文件，禁止降级为通用卡片模板渲染：${missingCustomShots
        .map((id) => `scenes/${id}.js`)
        .join('、')}。请先按《08-高质量知识动画场景编写规范与外行秒懂铁律.md》为每镜编写专属动态场景后再渲染。`,
      mode: storyboard.courseMeta.mode,
      courseName: storyboard.courseMeta.courseName,
      topic: storyboard.courseMeta.topic,
      storyboardGate: {
        passed: true,
        passedGates: parsedGate.passedGates || 8,
        totalGates: parsedGate.totalGates || 8,
        reworkShotIds: []
      },
      realisticBoostEnabled: boostFlag,
      mediaResolution: [],
      renderedShots: [],
      outputs: { qaSheetFileNames: [] },
      qa: { domOverlapIssues: [], consoleErrors: [] },
      warnings
    };
  }
  if (missingCustomShots.length > 0) {
    warnings.push(
      `镜头 ${missingCustomShots.join('、')} 未提供 scenes/<shotId>.js 定制场景，本次仅使用草稿兜底布局；正式成品建议按知识点定制专属动态画面。`
    );
  }

  // ②-B 解析三层素材（L1 原图优先 -> L2 Seedream -> L3 Seedance -> 纯代码线图优雅降级）
  const mediaRes = await resolveMicrocourseShotMedia({
    projectDir: opts.projectDir,
    shots: activeShots,
    realisticBoost: opts.realisticBoost,
    fetchImpl: opts.mediaFetchImpl
  });
  const mediaMap: Record<string, ResolvedShotMedia> = {};
  for (const item of mediaRes.resolved) {
    mediaMap[item.shotId] = item;
  }

  // ③ 构建中文语义字幕 + 双轨音轨（主混音 + 无配乐干轨）
  const masterWavPath = path.join(audioCacheDir, `${stem}_master_mix.wav`);
  const dryAudioFileName = `${stem}_干轨无配乐.wav`;
  const dryWavPath = path.join(opts.projectDir, dryAudioFileName);
  const audioRes = await buildMicrocourseAudioMix({
    shots: activeShots,
    cacheDir: audioCacheDir,
    masterWavPath,
    dryWavPath,
    voice: opts.voice,
    skipAudioTts: opts.skipAudioTts
  });
  warnings.push(...audioRes.warnings);

  // ④ 构建确定性舞台 HTML（先音后画对齐时长 + 自动注入 scenes/<shotId>.js 按知识点定制场景）并起本地静态服务
  const stageHtml = buildMicrocourseStageHtml({
    storyboard,
    shots: activeShots,
    mediaMap,
    subtitlesByShot: audioRes.subtitlesByShot,
    effectiveDurations: audioRes.shotEffectiveDurations,
    customSceneScripts,
    width,
    height
  });
  const stagePath = path.join(cacheRoot, 'stage_render.html');
  fs.writeFileSync(stagePath, stageHtml, 'utf8');

  const { server, baseUrl } = await startProjectStaticServer(opts.projectDir);
  let cdp: CdpSession | null = null;
  const domOverlapIssues: DomOverlapIssue[] = [];
  const renderedShots: MicrocourseRenderReport['renderedShots'] = [];
  const keyframePaths: string[] = [];

  try {
    cdp = await CdpSession.launch({ executablePath: chromiumPath, width, height });
    await cdp.send('Page.navigate', { url: `${baseUrl}/.microcourse-cache/stage_render.html` });

    // 等待舞台就绪
    let ready = false;
    for (let i = 0; i < 60; i += 1) {
      ready = Boolean(await cdp.evaluate('Boolean(window.__MICROCOURSE_READY__)'));
      if (ready) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!ready) {
      throw new Error('微课渲染舞台加载超时（window.__MICROCOURSE_READY__ 未就绪）');
    }
    await cdp.evaluate('document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true');

    // ⑤ 渲染前逐镜 DOM 框体防碰撞与出界自检（抽检 25% / 60% / 88% 三拍）
    let shotCursor = 0;
    const shotTimings = activeShots.map((s) => {
      const start = shotCursor;
      const eff = audioRes.shotEffectiveDurations[s.shotId];
      const dur = eff ? eff.effectiveSec : Math.max(1, Number(s.durationSec) || 6);
      shotCursor += dur;
      return {
        shot: s,
        startSec: start,
        effectiveDurationSec: dur,
        plannedDurationSec: eff ? eff.plannedSec : dur,
        voiceDurationSec: eff ? eff.voiceSec : 0
      };
    });

    for (const { shot, startSec, effectiveDurationSec } of shotTimings) {
      for (const ratio of [0.25, 0.60, 0.88]) {
        const atLocal = Number((effectiveDurationSec * ratio).toFixed(2));
        await cdp.evaluate(`window.__renderAt(${(startSec + atLocal).toFixed(4)})`);
        const issues = await cdp.evaluate<Array<{ kind: 'OUT_OF_BOUNDS' | 'OVERLAP'; detail: string }>>(
          'window.__auditBoxes()'
        );
        for (const iss of issues || []) {
          domOverlapIssues.push({
            shotId: shot.shotId,
            atSec: atLocal,
            kind: iss.kind,
            detail: iss.detail
          });
        }
      }
    }

    // ⑥ 逐镜分段缓存渲染（支持单镜返工零重复渲染）
    const segmentFiles: string[] = [];
    for (const { shot, startSec, effectiveDurationSec, plannedDurationSec, voiceDurationSec } of shotTimings) {
      const blockId = resolveShotBlockId(shot);
      const customEntry = customSceneScripts[shot.shotId];
      const hashPayload = JSON.stringify({
        v: STAGE_RENDER_VERSION,
        width,
        height,
        fps,
        effectiveDurationSec,
        voiceDurationSec,
        shot,
        customSceneCode: customEntry?.code || null,
        media: mediaMap[shot.shotId],
        subtitles: audioRes.subtitlesByShot[shot.shotId]
      });
      const hash = crypto.createHash('sha1').update(hashPayload).digest('hex').slice(0, 12);
      const segFileName = `seg_${shot.shotId}_${hash}.mp4`;
      const segPath = path.join(segmentsDir, segFileName);
      const kfPath = path.join(keyframesDir, `${shot.shotId}_${hash}.png`);

      let cacheHit = false;
      if (fs.existsSync(segPath) && fs.statSync(segPath).size > 2048 && fs.existsSync(kfPath)) {
        cacheHit = true;
      } else {
        await renderShotSegmentWithFfmpeg({
          cdp,
          shot,
          shotStartSec: startSec,
          effectiveDurationSec,
          fps,
          segPath,
          keyframePath: kfPath
        });
      }

      segmentFiles.push(segPath);
      keyframePaths.push(kfPath);
      renderedShots.push({
        shotId: shot.shotId,
        blockId,
        recipeId: shot.motionRecipe?.recipeId,
        sceneSource: customEntry ? 'custom_scene' : 'fallback_block',
        sceneFile: customEntry?.file,
        plannedDurationSec,
        voiceDurationSec,
        durationSec: effectiveDurationSec,
        segmentFile: `.microcourse-cache/segments/${segFileName}`,
        cacheHit
      });
    }

    // ⑦ 无损拼接所有分段 + 混入主音轨产出成片 MP4
    const concatListPath = path.join(cacheRoot, `${stem}_concat.txt`);
    fs.writeFileSync(
      concatListPath,
      segmentFiles.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'),
      'utf8'
    );
    const outMp4Path = path.join(opts.projectDir, outputMp4Name);
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatListPath,
        '-i',
        masterWavPath,
        '-c:v',
        'copy',
        '-bsf:v',
        'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        '48000',
        '-shortest',
        '-movflags',
        '+faststart',
        outMp4Path
      ],
      { timeout: 90000, windowsHide: true }
    );

    // ⑧ 生成 2×2 关键帧抽检拼图 + 12fps 像素质检 + ffprobe BT.709 校验
    const qaSheetFileNames = await buildKeyframeContactSheets({
      keyframePaths,
      projectDir: opts.projectDir,
      stem
    });
    const mp4PixelQa = await auditRenderedMp4Pixels(outMp4Path);
    const probe = await probeRenderedMp4(outMp4Path);

    // ⑨ 同源派生交互动态课件（.html）
    let interactiveCompanionFileName: string | undefined;
    if (opts.generateInteractiveCompanion !== false && storyboard.interactiveCompanion?.enabled) {
      const html = buildInteractiveCompanionHtml(storyboard);
      if (html) {
        interactiveCompanionFileName = `${stem}_交互动态课件.html`;
        fs.writeFileSync(path.join(opts.projectDir, interactiveCompanionFileName), html, 'utf8');
      }
    }

    const consoleErrors = cdp.consoleErrors.slice();
    const renderReportFileName = 'microcourse_render_report.json';
    const report: MicrocourseRenderReport = {
      ok: probe.ok && mp4PixelQa.passed && domOverlapIssues.length === 0,
      mode: storyboard.courseMeta.mode,
      courseName: storyboard.courseMeta.courseName,
      topic: storyboard.courseMeta.topic,
      storyboardGate: {
        passed: true,
        passedGates: parsedGate.passedGates || 8,
        totalGates: parsedGate.totalGates || 8,
        reworkShotIds: []
      },
      realisticBoostEnabled: mediaRes.config.realisticBoostEnabled,
      mediaResolution: mediaRes.resolved,
      renderedShots,
      outputs: {
        mp4FileName: outputMp4Name,
        mp4SizeBytes: fs.existsSync(outMp4Path) ? fs.statSync(outMp4Path).size : 0,
        dryAudioFileName,
        interactiveCompanionFileName,
        qaSheetFileNames,
        renderReportFileName
      },
      qa: {
        domOverlapIssues,
        consoleErrors,
        mp4PixelQa,
        bt709Verified: probe.bt709Verified,
        durationSec: probe.durationSec
      },
      warnings
    };

    fs.writeFileSync(path.join(opts.projectDir, renderReportFileName), JSON.stringify(report, null, 2), 'utf8');
    return report;
  } finally {
    if (cdp) await cdp.close();
    server.close();
  }
}
