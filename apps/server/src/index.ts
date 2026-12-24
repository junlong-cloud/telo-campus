import './load-env.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from './app.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = process.env.TEACHCUB_REPO_ROOT
  ? path.resolve(process.env.TEACHCUB_REPO_ROOT)
  : path.resolve(__dirname, '..', '..', '..');

const PORT = Number(process.env.PORT || 3100);
const HOST = process.env.HOST || '127.0.0.1';

const bundle = createServer({
  repoRoot,
  dataDir: process.env.TEACHCUB_DATA_DIR || undefined
});

const server = bundle.app.listen(PORT, HOST, () => {
  console.log(`[Telo-Campus Server v0.19.0] listening on http://${HOST}:${PORT} (web · db=${bundle.appDb.dbDriver})`);
  const hasCustomAdminPwd = String(process.env.TELO_INITIAL_ADMIN_PASSWORD || '').trim().length >= 8;
  if (hasCustomAdminPwd) {
    console.log(
      '[Telo-Campus Server] 初始管理员账号：admin（口令已由 TELO_INITIAL_ADMIN_PASSWORD 配置，仅首次空库初始化生效）'
    );
  } else {
    console.log(
      '[Telo-Campus Server] 默认管理员初始账号：admin / admin123（仅首次空库初始化生效；生产请配置 TELO_INITIAL_ADMIN_PASSWORD 并在首次登录后改密）'
    );
  }
});

let shuttingDown = false;
async function gracefulShutdown(signal?: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceExitTimer = setTimeout(() => {
    console.warn(`[Telo-Campus Server] 优雅停机超过 8000ms 硬超时（${signal || 'SIGNAL'}），强制退出`);
    process.exit(0);
  }, 8_000);
  forceExitTimer.unref?.();

  try {
    const serverClosed = new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
        if (typeof server.closeIdleConnections === 'function') {
          server.closeIdleConnections();
        }
      } catch {
        resolve();
      }
    });
    // 1. Drain in-flight HTTP requests first while SQLite & MySQL pools remain open
    await Promise.race([
      serverClosed,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 3_000);
        t.unref?.();
      })
    ]);
    // 2. Then stop background services, flush MySQL mirror queue, and close SQLite
    await bundle.closeAsync(4_000);
  } catch (err) {
    console.error('[Telo-Campus Server] 优雅停机收尾异常:', err);
  } finally {
    clearTimeout(forceExitTimer);
    process.exit(0);
  }
}

process.on('SIGINT', () => {
  void gracefulShutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void gracefulShutdown('SIGTERM');
});
