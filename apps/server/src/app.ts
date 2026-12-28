import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import type { HealthResponse } from '@teachcub/shared';
import { initDatabase, type AppDatabase } from './db.js';
import { createAuthMiddleware, createAuthRouter, parseFrameAncestorsEnv } from './auth.js';
import { createSettingsRouter } from './settings.js';
import { createProjectsRouter } from './files.js';
import { createCatalogRouter } from './catalog.js';
import { createKnowledgeBaseRouter } from './kb.js';
import { createOntologyRouter } from './ontology/index.js';
import { createMemoriesRouter } from './memories.js';
import { createAdminRouter } from './admin.js';
import { createScheduledTasksRouter, startSchedulerLoop } from './scheduled.js';
import { createImRouter, createImWebhookRouter } from './im.js';
import { WeChatILinkManager } from './wechat-ilink.js';
import { getEditionPolicy, isBrowserExtBridgeEnabled, isPersonalWechatEnabled } from './edition-policy.js';
import { createPluginsRouter } from './plugins.js';
import { createConnectorsRouter } from './connectors.js';
import { createBotsRouter } from './bots.js';
import { createChannelsRouter } from './channels.js';
import { createLibraryRouter } from './library.js';
import { cleanupInterruptedRuns, cleanupOldToolSpills, getRuntimeCapabilities } from './harness.js';
import { PiRuntimeManager } from './pi-runtime.js';
import { BackgroundRunManager } from './run-manager.js';
import { createSessionsRouter } from './sessions.js';
import { BrowserEngineManager, createBrowserRouter } from './browser-engine.js';
import {
  BrowserExtensionBridge,
  createBrowserExtAdminRouter,
  createBrowserExtPublicRouter
} from './browser-ext-bridge.js';
import { createCampusTasksRouter, type CampusTaskServiceOptions } from './campus-tasks.js';
import { createCampusAdminRouter } from './campus-admin.js';
import { createCampusAdminV21Router } from './campus-admin-v21.js';
import { sanitizeErrorMessage } from './ssrf.js';

export interface CreateServerOptions {
  dataDir?: string;
  repoRoot?: string;
  campusTaskOptions?: CampusTaskServiceOptions;
}

export interface ServerBundle {
  app: express.Express;
  appDb: AppDatabase;
  runtime: PiRuntimeManager;
  runManager: BackgroundRunManager;
  browserEngine: BrowserEngineManager;
  browserExtBridge: BrowserExtensionBridge;
  close(): void;
  closeAsync(timeoutMs?: number): Promise<void>;
}

export { parseFrameAncestorsEnv };

export function resolveTrustProxyConfig(raw: string | undefined): boolean | number | string | undefined {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed === '0' || trimmed.toLowerCase() === 'false') return undefined;
  if (trimmed.toLowerCase() === 'true') return true;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

export function parseAllowedOriginsEnv(raw: string): { allowed: Set<string>; invalid: string[] } {
  const allowed = new Set<string>();
  const invalid: string[] = [];
  for (const part of String(raw || '').split(/[\s,]+/)) {
    const cleaned = part.trim().replace(/\/+$/, '');
    if (!cleaned) continue;
    try {
      const parsed = new URL(cleaned);
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        parsed.pathname === '/' &&
        !parsed.search &&
        !parsed.hash
      ) {
        allowed.add(parsed.origin.toLowerCase());
        continue;
      }
    } catch {
      // fall through to invalid
    }
    invalid.push(part.trim());
  }
  return { allowed, invalid };
}

export function createServer(options?: CreateServerOptions): ServerBundle {
  const defaultRoot = process.env.TEACHCUB_REPO_ROOT
    ? path.resolve(process.env.TEACHCUB_REPO_ROOT)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const repoRoot = options?.repoRoot ?? defaultRoot;
  const appDb = initDatabase({ dataDir: options?.dataDir, repoRoot });
  cleanupInterruptedRuns(appDb);
  cleanupOldToolSpills(appDb.dataDir);
  const browserExtBridge = new BrowserExtensionBridge({
    dataDir: appDb.dataDir,
    repoRoot
  });
  const browserEngine = new BrowserEngineManager({
    profilesDir: path.join(appDb.dataDir, 'browser-profiles'),
    extBridge: browserExtBridge
  });
  const runtime = new PiRuntimeManager(appDb, browserEngine);
  const runManager = new BackgroundRunManager();
  const scheduler = startSchedulerLoop(appDb, runtime);
  const wechatManager = new WeChatILinkManager(appDb, runtime);
  if (isPersonalWechatEnabled()) {
    wechatManager.resumeAllConnectedBots();
  }
  const { requireAuth } = createAuthMiddleware(appDb);

  const app = express();
  app.disable('x-powered-by');
  const trustProxy = resolveTrustProxyConfig(process.env.TELO_TRUST_PROXY);
  if (trustProxy !== undefined) {
    app.set('trust proxy', trustProxy);
  }
  const warnedInvalidEnv = new Set<string>();
  const warnInvalidOnce = (envName: string, invalidEntries: string[]) => {
    for (const entry of invalidEntries) {
      const key = `${envName}:${entry}`;
      if (warnedInvalidEnv.has(key)) continue;
      warnedInvalidEnv.add(key);
      console.warn(
        `[Telo-Campus Server] ${envName} 包含无效配置项「${entry}」已忽略（请使用 http(s)://domain[:port] 格式，frame-ancestors 支持 https://*.domain 通配子域）`
      );
    }
  };
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // Guard SPA framing against clickjacking while permitting configured RuoYi parent origins
    const { allowed: extraAncestors, invalid: invalidAncestors } = parseFrameAncestorsEnv(
      process.env.TELO_FRAME_ANCESTORS || ''
    );
    if (invalidAncestors.length > 0) {
      warnInvalidOnce('TELO_FRAME_ANCESTORS', invalidAncestors);
    }
    if (!req.path.startsWith('/api/')) {
      res.setHeader(
        'Content-Security-Policy',
        `frame-ancestors 'self'${extraAncestors.length > 0 ? ` ${extraAncestors.join(' ')}` : ''}`
      );
    }
    next();
  });
  app.use((req, res, next) => {
    const { allowed: allowedEnv, invalid: invalidOrigins } = parseAllowedOriginsEnv(
      process.env.TELO_ALLOWED_ORIGINS || ''
    );
    if (invalidOrigins.length > 0) {
      warnInvalidOnce('TELO_ALLOWED_ORIGINS', invalidOrigins);
    }
    const reqHost = String(req.headers.host || '').trim().toLowerCase();
    const isReqLoopback = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(reqHost);
    const corsMiddleware = cors({
      origin: (origin, callback) => {
        if (!origin) {
          callback(null, true);
          return;
        }
        try {
          const parsed = new URL(origin);
          const norm = parsed.origin.toLowerCase();
          if (allowedEnv.has(norm) || parsed.host.toLowerCase() === reqHost) {
            callback(null, true);
            return;
          }
          if (
            isReqLoopback &&
            (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1')
          ) {
            callback(null, true);
            return;
          }
        } catch {
          // invalid origin
        }
        callback(null, false);
      },
      credentials: true
    });
    corsMiddleware(req, res, next);
  });
  app.use(cookieParser());
  app.use(express.json({ limit: '10mb' }));

  app.get('/api/health', (_req, res) => {
    const capabilities = getRuntimeCapabilities();
    const body: HealthResponse & { editionPolicy?: ReturnType<typeof getEditionPolicy> } = {
      ok: true,
      brand: 'Telo',
      edition: 'campus',
      dbDriver: appDb.dbDriver,
      dbMode: appDb.dbMode,
      mysqlReady: Boolean(appDb.mysqlPool?.ready),
      version: '0.19.0',
      piEngine: '@earendil-works/pi-agent-core@1.8.0',
      runtimeTarget: capabilities.target,
      capabilities,
      editionPolicy: getEditionPolicy(),
      timestamp: new Date().toISOString()
    };
    res.json(body);
  });

  app.use('/api/auth', createAuthRouter(appDb));
  // Public token-authenticated IM webhook callbacks (DingTalk / Feishu / WeCom / WeChat)
  app.use('/api', createImWebhookRouter(appDb, runtime));
  // Loopback-only Chrome / Edge extension bridge (gated by Campus Web edition policy in production)
  if (isBrowserExtBridgeEnabled()) {
    app.use('/api/browser-ext', createBrowserExtPublicRouter(browserExtBridge));
  }

  // Protected API routes
  const apiRouter = express.Router();
  apiRouter.use(requireAuth);
  apiRouter.use(createSettingsRouter(appDb));
  apiRouter.use(createProjectsRouter(appDb));
  apiRouter.use(createCatalogRouter(appDb));
  apiRouter.use(createLibraryRouter(appDb));
  apiRouter.use(createKnowledgeBaseRouter(appDb));
  apiRouter.use(createOntologyRouter(appDb));
  apiRouter.use(createMemoriesRouter(appDb));
  apiRouter.use(createAdminRouter(appDb));
  apiRouter.use(createScheduledTasksRouter(appDb, runtime));
  apiRouter.use(createImRouter(appDb, runtime, wechatManager));
  apiRouter.use(createPluginsRouter(appDb));
  apiRouter.use(createConnectorsRouter(appDb));
  apiRouter.use(createBotsRouter(appDb));
  apiRouter.use(createChannelsRouter(appDb, runtime, runManager));
  apiRouter.use(createSessionsRouter(appDb, runtime, runManager));
  const campusTasks = createCampusTasksRouter(appDb, runtime, options?.campusTaskOptions);
  apiRouter.use(campusTasks.router);
  apiRouter.use(createCampusAdminRouter(appDb, campusTasks.taskService));
  apiRouter.use(createCampusAdminV21Router(appDb));
  apiRouter.use(createBrowserRouter(browserEngine, appDb));
  apiRouter.use(createBrowserExtAdminRouter(browserExtBridge));
  app.use('/api', apiRouter);

  // Serve built web assets when available (with brotli/gzip compression + immutable cache for Vite hashed assets)
  const webDist = path.join(repoRoot, 'apps', 'web', 'dist');
  if (fs.existsSync(webDist)) {
    const compressibleExts = new Set(['.js', '.css', '.html', '.svg', '.json', '.txt', '.xml', '.wasm']);
    const compressedCache = new Map<string, { mtimeMs: number; buf: Buffer }>();
    const webDistResolved = path.resolve(webDist);

    app.use((req, res, next) => {
      if ((req.method !== 'GET' && req.method !== 'HEAD') || req.path.startsWith('/api/')) {
        next();
        return;
      }
      const acceptEnc = String(req.headers['accept-encoding'] || '');
      const enc: 'br' | 'gzip' | null = acceptEnc.includes('br')
        ? 'br'
        : acceptEnc.includes('gzip')
          ? 'gzip'
          : null;
      if (!enc) {
        next();
        return;
      }
      const rel = req.path === '/' ? 'index.html' : req.path.replace(/^\/+/, '');
      const absPath = path.resolve(webDistResolved, rel);
      if (!absPath.startsWith(webDistResolved + path.sep) && absPath !== webDistResolved) {
        next();
        return;
      }
      const ext = path.extname(absPath).toLowerCase();
      if (!compressibleExts.has(ext)) {
        next();
        return;
      }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(absPath);
        if (!stat.isFile() || stat.size < 1024) {
          next();
          return;
        }
      } catch {
        next();
        return;
      }
      const cacheKey = `${enc}:${absPath}`;
      let entry = compressedCache.get(cacheKey);
      if (!entry || entry.mtimeMs !== stat.mtimeMs) {
        const raw = fs.readFileSync(absPath);
        const buf =
          enc === 'br'
            ? zlib.brotliCompressSync(raw, {
                params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 }
              })
            : zlib.gzipSync(raw, { level: 6 });
        if (compressedCache.size >= 128) {
          const oldest = compressedCache.keys().next().value;
          if (oldest) compressedCache.delete(oldest);
        }
        entry = { mtimeMs: stat.mtimeMs, buf };
        compressedCache.set(cacheKey, entry);
      }
      const isHashedAsset = req.path.startsWith('/assets/');
      res.setHeader(
        'Cache-Control',
        isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache'
      );
      res.setHeader('Content-Encoding', enc);
      res.setHeader('Vary', 'Accept-Encoding');
      res.type(absPath);
      res.setHeader('Content-Length', String(entry.buf.byteLength));
      if (req.method === 'HEAD') {
        res.status(200).end();
      } else {
        res.status(200).send(entry.buf);
      }
    });

    app.use(
      express.static(webDist, {
        setHeaders: (res, filePath) => {
          const normalized = filePath.replace(/\\/g, '/');
          if (normalized.includes('/assets/')) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (normalized.endsWith('/index.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        }
      })
    );
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(webDist, 'index.html'));
    });
  }

  // Global error handler — never expose raw stack traces or internal secrets to API callers
  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const status =
      typeof (err as { status?: unknown })?.status === 'number'
        ? Number((err as { status: number }).status)
        : typeof (err as { statusCode?: unknown })?.statusCode === 'number'
          ? Number((err as { statusCode: number }).statusCode)
          : (err as { code?: string })?.code === 'LIMIT_FILE_SIZE'
            ? 413
            : 500;
    const message =
      status === 413
        ? '上传文件体积超出限制'
        : status === 400
          ? '请求体格式不正确'
          : sanitizeErrorMessage(err, 220);
    res.status(status >= 400 && status < 600 ? status : 500).json({ error: message });
  });

  let servicesStopped = false;
  let browserCloseStarted = false;
  let closeAsyncPromise: Promise<void> | null = null;
  const closeBrowserOnce = (): Promise<void> => {
    if (browserCloseStarted) return Promise.resolve();
    browserCloseStarted = true;
    return Promise.resolve()
      .then(() => browserEngine.closeAll())
      .catch(() => {});
  };
  const stopSynchronousServices = () => {
    if (servicesStopped) return;
    servicesStopped = true;
    try {
      scheduler.stop();
    } catch {
      // ignore
    }
    try {
      wechatManager.stopAll();
    } catch {
      // ignore
    }
    try {
      campusTasks.taskService.close();
    } catch {
      // ignore
    }
    try {
      browserExtBridge.close();
    } catch {
      // ignore
    }
    try {
      runManager.closeAll();
    } catch {
      // ignore
    }
  };

  return {
    app,
    appDb,
    runtime,
    runManager,
    browserEngine,
    browserExtBridge,
    close() {
      stopSynchronousServices();
      void closeBrowserOnce();
      appDb.close();
    },
    closeAsync(timeoutMs = 5_000): Promise<void> {
      if (closeAsyncPromise) return closeAsyncPromise;
      closeAsyncPromise = (async () => {
        stopSynchronousServices();
        const safeTimeout = Math.max(100, Number.isFinite(timeoutMs) ? timeoutMs : 5_000);
        const closeBrowserBounded = new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, safeTimeout);
          timer.unref?.();
          void closeBrowserOnce().finally(() => {
            clearTimeout(timer);
            resolve();
          });
        });
        await Promise.allSettled([
          closeBrowserBounded,
          Promise.resolve()
            .then(() => appDb.closeAsync(safeTimeout))
            .catch(() => {})
        ]);
      })();
      return closeAsyncPromise;
    }
  };
}
