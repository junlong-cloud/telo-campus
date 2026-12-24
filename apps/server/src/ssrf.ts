import dns from 'node:dns/promises';
import net from 'node:net';

export interface SsrfGuardOptions {
  /** Allow RFC1918 campus intranet (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16). Cloud metadata & loopback stay blocked. */
  allowPrivateCampusLan?: boolean;
  /** Allow loopback (127.0.0.0/8, ::1, localhost) — e.g. explicit local MCP or admin local compute box. Cloud metadata stays blocked. */
  allowLoopback?: boolean;
  /** DNS lookup timeout in ms (default 2500). Fail closed on timeout or lookup failure. */
  dnsTimeoutMs?: number;
}

export interface SsrfFetchOptions extends SsrfGuardOptions {
  /** Max HTTP redirects to follow after validating each hop (default 0 for webhooks, up to 3 for web fetches). */
  maxRedirects?: number;
  /** Per-request timeout in ms (default 8000). */
  timeoutMs?: number;
}

const CLOUD_METADATA_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
  'instance-data',
  'instance-data.ec2.internal'
]);

export function normalizeHost(rawHost: string): string {
  return String(rawHost || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

/**
 * Expand/parse IPv4-mapped IPv6 addresses in both dotted-quad (`::ffff:127.0.0.1`)
 * and 16-bit hex (`::ffff:7f00:1`, `0:0:0:0:0:ffff:a9fe:a9fe`) forms.
 */
export function extractIpv4FromMappedIpv6(rawIp: string): string | null {
  const h = normalizeHost(rawIp).split('%')[0] || '';
  if (!h.includes(':')) return null;

  // Dotted-quad tail: ::ffff:1.2.3.4 or 0:0:0:0:0:ffff:1.2.3.4
  const dottedMatch = /^(?:(?:0{1,4}:){0,5}|::)ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(h);
  if (dottedMatch && dottedMatch[1] && net.isIPv4(dottedMatch[1])) {
    return dottedMatch[1];
  }

  // Pure hex tail: ::ffff:7f00:0001 or 0:0:0:0:0:ffff:a9fe:a9fe
  const hexMatch = /^(?:(?:0{1,4}:){0,5}|::)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(h);
  if (hexMatch && hexMatch[1] && hexMatch[2]) {
    const hi = parseInt(hexMatch[1], 16);
    const lo = parseInt(hexMatch[2], 16);
    if (Number.isFinite(hi) && Number.isFinite(lo)) {
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }

  // Deprecated IPv4-compatible IPv6 ::a.b.c.d
  const compatMatch = /^::(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(h);
  if (compatMatch && compatMatch[1] && net.isIPv4(compatMatch[1])) {
    return compatMatch[1];
  }

  return null;
}

function isObfuscatedIpv4Hostname(host: string): boolean {
  const h = normalizeHost(host);
  if (!h) return true;
  // Pure decimal integer (e.g. 2130706433) or hex (0x7f000001)
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return true;
  // Dotted octal/hex octets (e.g. 0177.0.0.1, 0x7f.0.0.1)
  const parts = h.split('.');
  if (parts.length >= 2 && parts.length <= 4 && parts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p))) {
    if (parts.length < 4) return true;
    if (parts.some((p) => /^0x/i.test(p) || (p.length > 1 && p.startsWith('0')))) return true;
  }
  return false;
}

export function isCloudMetadataHostOrIp(rawHost: string): boolean {
  const h = normalizeHost(rawHost).split('%')[0] || '';
  if (!h) return false;
  if (CLOUD_METADATA_HOSTNAMES.has(h)) return true;

  const mappedV4 = extractIpv4FromMappedIpv6(h);
  const candidate = mappedV4 || h;

  if (net.isIPv4(candidate)) {
    const parts = candidate.split('.').map(Number);
    const [a, b, c, d] = parts;
    // Link-local / AWS, GCP, Azure, OpenStack IMDS: 169.254.0.0/16
    if (a === 169 && b === 254) return true;
    // Alibaba Cloud metadata endpoint: 100.100.100.200
    if (a === 100 && b === 100 && c === 100 && d === 200) return true;
    return false;
  }

  // IPv6 link-local fe80::/10 (fe80..febf)
  if (h.includes(':') && /^fe[89ab][0-9a-f]:/i.test(h)) {
    return true;
  }
  // AWS IPv6 IMDS fd00:ec2::254
  if (h === 'fd00:ec2::254') return true;
  return false;
}

export function isLoopbackHostOrIp(rawHost: string): boolean {
  const h = normalizeHost(rawHost).split('%')[0] || '';
  if (!h) return true;
  if (
    h === 'localhost' ||
    h === 'localhost.localdomain' ||
    h.endsWith('.localhost') ||
    h === '::' ||
    h === '::0' ||
    h === '::1' ||
    /^0{1,4}(?::0{1,4}){6}:0{0,3}[01]$/.test(h)
  ) {
    return true;
  }
  const mappedV4 = extractIpv4FromMappedIpv6(h);
  const candidate = mappedV4 || h;
  if (net.isIPv4(candidate)) {
    const first = Number(candidate.split('.')[0]);
    return first === 127 || first === 0;
  }
  return false;
}

export function isRfc1918CampusPrivateIp(rawIp: string): boolean {
  const h = normalizeHost(rawIp).split('%')[0] || '';
  const mappedV4 = extractIpv4FromMappedIpv6(h);
  const candidate = mappedV4 || h;
  if (!net.isIPv4(candidate)) return false;
  const parts = candidate.split('.').map(Number);
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const h = normalizeHost(rawIp).split('%')[0] || '';
  if (!h) return true;
  if (isCloudMetadataHostOrIp(h) || isLoopbackHostOrIp(h)) return true;

  const mappedV4 = extractIpv4FromMappedIpv6(h);
  const candidate = mappedV4 || h;

  if (net.isIPv4(candidate)) {
    const parts = candidate.split('.').map(Number);
    const [a, b] = parts;
    if (a === undefined || b === undefined) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark
    if (a >= 224) return true; // Multicast & reserved/broadcast
    return false;
  }

  if (h.includes(':')) {
    // Unique local fc00::/7, link-local fe80::/10, multicast ff00::/8, unspecified/loopback
    if (/^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]|ff[0-9a-f]{2}):/i.test(h)) return true;
    if (h === '::' || h === '::1') return true;
    return false;
  }

  return false;
}

function isIpAllowedByPolicy(ip: string, opts: SsrfGuardOptions): boolean {
  if (isCloudMetadataHostOrIp(ip)) return false;
  if (isLoopbackHostOrIp(ip)) return Boolean(opts.allowLoopback);
  if (isRfc1918CampusPrivateIp(ip)) return Boolean(opts.allowPrivateCampusLan || opts.allowLoopback);
  return !isPrivateOrReservedIp(ip);
}

export function validateUrlSync(
  rawUrl: string,
  opts: SsrfGuardOptions = {}
): { ok: true; url: URL } | { ok: false; error: string } {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { ok: false, error: 'URL 地址不能为空' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'URL 格式无效，请使用 http:// 或 https:// 开头' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '安全策略仅允许 http:// 或 https:// 协议' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URL 中不允许内嵌账号或密码' };
  }

  const host = normalizeHost(parsed.hostname);
  if (!host) {
    return { ok: false, error: 'URL 缺少有效主机名' };
  }
  if (isObfuscatedIpv4Hostname(host)) {
    return { ok: false, error: `安全策略已拦截混淆 IP 地址（${parsed.hostname}）` };
  }
  if (isCloudMetadataHostOrIp(host)) {
    return { ok: false, error: `安全策略已拦截云元数据或链路本地地址（${parsed.hostname}）` };
  }
  if (isLoopbackHostOrIp(host)) {
    if (!opts.allowLoopback) {
      return { ok: false, error: `安全策略已拦截本机回环地址（${parsed.hostname}）` };
    }
    return { ok: true, url: parsed };
  }

  if (net.isIP(host) !== 0) {
    if (!isIpAllowedByPolicy(host, opts)) {
      return { ok: false, error: `安全策略已拦截内网或保留地址（${parsed.hostname}）` };
    }
    return { ok: true, url: parsed };
  }

  // Non-IP hostname checks
  if (!opts.allowPrivateCampusLan && !opts.allowLoopback) {
    if (host.endsWith('.local') || host.endsWith('.internal') || host === 'host.docker.internal') {
      return { ok: false, error: `安全策略已拦截内网保留域名（${parsed.hostname}）` };
    }
  } else if (host === 'host.docker.internal' && !opts.allowLoopback) {
    return { ok: false, error: `安全策略已拦截宿主机桥接地址（${parsed.hostname}）` };
  }

  return { ok: true, url: parsed };
}

async function lookupWithTimeout(host: string, timeoutMs: number): Promise<Array<{ address: string; family: number }>> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const lookupPromise = dns.lookup(host, { all: true });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('DNS_LOOKUP_TIMEOUT')), timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([lookupPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function assertUrlSafeAsync(rawUrl: string, opts: SsrfGuardOptions = {}): Promise<URL> {
  const checked = validateUrlSync(rawUrl, opts);
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  const host = normalizeHost(checked.url.hostname);
  if (net.isIP(host) === 0) {
    let records: Array<{ address: string; family: number }>;
    try {
      records = await lookupWithTimeout(host, opts.dnsTimeoutMs ?? 2500);
    } catch {
      throw new Error(`安全策略已拦截：域名 ${host} 无法完成安全 DNS 解析`);
    }
    if (!records || records.length === 0) {
      throw new Error(`安全策略已拦截：域名 ${host} 未返回有效解析记录`);
    }
    for (const rec of records) {
      if (!isIpAllowedByPolicy(rec.address, opts)) {
        throw new Error(`安全策略已拦截：域名 ${host} 解析到受限地址（${rec.address}）`);
      }
    }
  }
  return checked.url;
}

export async function fetchWithSsrfGuard(
  rawUrl: string,
  init: RequestInit = {},
  opts: SsrfFetchOptions = {}
): Promise<Response> {
  const maxRedirects = Math.max(0, Math.min(5, opts.maxRedirects ?? 0));
  const timeoutMs = Math.max(1000, Math.min(30_000, opts.timeoutMs ?? 8000));
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const safeUrl = await assertUrlSafeAsync(currentUrl, opts);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    const parentSignal = init.signal;
    const onParentAbort = () => controller.abort();
    if (parentSignal) {
      if (parentSignal.aborted) {
        clearTimeout(timer);
        controller.abort();
      } else {
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
    }

    let resp: Response;
    try {
      resp = await fetch(safeUrl.toString(), {
        ...init,
        redirect: 'manual',
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    }

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      void resp.body?.cancel?.();
      if (!location || hop >= maxRedirects) {
        throw new Error('安全策略已拦截未经允许的 HTTP 重定向跳转');
      }
      currentUrl = new URL(location, safeUrl).toString();
      continue;
    }

    return resp;
  }

  throw new Error('安全策略已拦截过多重定向跳转');
}

/**
 * Redact API keys, Bearer tokens, credentials in URLs, and raw stack/filesystem paths
 * before persisting or returning error strings to API callers.
 */
export function sanitizeErrorMessage(raw: unknown, maxLen = 400): string {
  let msg = raw instanceof Error ? raw.message : String(raw ?? '请求处理失败');
  // Strip multi-line JS stack traces
  msg = msg.split(/\r?\n\s+at\s+/)[0] || msg;
  // Redact common secret tokens & credentials
  msg = msg
    .replace(/\b(sk|pk|rk|key|token|pat|ghp|gho|xoxb|xoxp)-[A-Za-z0-9_\-.]{8,}\b/gi, '$1-***')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***')
    .replace(/\b(x-api-key|x-campus-service-key|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1: ***')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+):[^@\s/]+@/gi, '$1:***@')
    .replace(/(?:[A-Za-z]:\\[^\s"'<>]+|\/(?:app|home|root|Users|var|etc|tmp)\/[^\s"'<>]+)/g, '[internal-path]');
  return msg.replace(/\s+/g, ' ').trim().slice(0, maxLen) || '服务内部处理异常，请稍后重试';
}
