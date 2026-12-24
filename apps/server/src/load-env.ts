import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Lightweight zero-dependency `.env` loader.
 * Populates ONLY keys that are currently `undefined` in `targetEnv` so explicit
 * Docker / CLI / CI environment variables always take precedence.
 */
export function loadEnvFileIfExists(
  envPath: string,
  targetEnv: NodeJS.ProcessEnv = process.env
): number {
  if (!fs.existsSync(envPath)) return 0;
  let content: string;
  try {
    content = fs.readFileSync(envPath, 'utf8');
  } catch {
    return 0;
  }

  let loaded = 0;
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) {
      line = line.slice(7).trim();
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!ENV_KEY_RE.test(key)) continue;
    if (targetEnv[key] !== undefined) continue;

    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      }
    } else {
      const commentIdx = value.search(/\s+#/);
      if (commentIdx >= 0) {
        value = value.slice(0, commentIdx).trim();
      }
    }

    targetEnv[key] = value;
    loaded += 1;
  }
  return loaded;
}

export function loadRepoRootEnv(targetEnv: NodeJS.ProcessEnv = process.env): number {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = targetEnv.TEACHCUB_REPO_ROOT
    ? path.resolve(targetEnv.TEACHCUB_REPO_ROOT)
    : path.resolve(__dirname, '..', '..', '..');
  return loadEnvFileIfExists(path.join(repoRoot, '.env'), targetEnv);
}

// Auto-load repository root `.env` on module import before business initialization
loadRepoRootEnv();
