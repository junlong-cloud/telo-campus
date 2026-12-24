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

bundle.app.listen(PORT, HOST, () => {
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
function gracefulShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  bundle.close();
  process.exit(0);
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
