import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, hashHex] = parts;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export class SecretBox {
  private readonly key: Buffer;

  constructor(dataDir: string) {
    const envHex = String(process.env.TELO_MASTER_KEY || '').trim();
    if (envHex) {
      const buf = Buffer.from(envHex, 'hex');
      if (buf.length !== 32) {
        throw new Error('环境变量 TELO_MASTER_KEY 必须为 64 位十六进制字符串（32 字节）');
      }
      this.key = buf;
      return;
    }
    fs.mkdirSync(dataDir, { recursive: true });
    const keyFile = path.join(dataDir, '.master-key');
    if (fs.existsSync(keyFile)) {
      const hex = fs.readFileSync(keyFile, 'utf8').trim();
      const buf = Buffer.from(hex, 'hex');
      if (buf.length !== 32) {
        throw new Error('密钥文件 .master-key 已损坏（长度不为 32 字节），拒绝启动');
      }
      this.key = buf;
    } else {
      this.key = crypto.randomBytes(32);
      fs.writeFileSync(keyFile, this.key.toString('hex'), { mode: 0o600 });
    }
  }

  encrypt(plain: string): string {
    if (!plain) return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
  }

  decrypt(payload: string): string {
    if (!payload) return '';
    const parts = payload.split(':');
    if (parts.length !== 3) return '';
    try {
      const [ivHex, tagHex, dataHex] = parts;
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(ivHex, 'hex'));
      decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
      const out = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
      return out.toString('utf8');
    } catch {
      return '';
    }
  }
}

export function maskApiKey(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}
