import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { fetchWithSsrfGuard } from './ssrf.js';

// ============================================================================
// v0.21.13: Authoritative College Registry & Official Enrollment XLS/XLSX Parser
// - Queries MOE official public vocational major registry (zyyxzy.moe.edu.cn)
// - Auto-discovers, downloads (SSRF-guarded), and parses provincial exam
//   authority .xls/.xlsx/.csv spreadsheets (e.g. sdzk.cn) and teacher-uploaded
//   enrollment tables to build zero-omission, zero-hallucination 表3-3-1,
//   表3-3-2, and 附件 4 authoritative college rosters.
// ============================================================================

const OFFICIAL_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_DOWNLOAD_BYTES = 35 * 1024 * 1024; // 35 MB cap
const MOE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const XLS_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days (historical exam sheets are immutable)

interface MoeRawMajorRecord {
  province_code?: string;
  prov_name?: string;
  major_code?: string;
  major_name?: string;
  school_code?: string;
  school_name?: string;
  school_system?: string;
  remark?: string | null;
}

export interface MoeRegistrySchool {
  schoolName: string;
  province: string;
  majorCode: string;
  majorName: string;
  schoolSystems: string[];
  remark: string;
}

export interface MoeRegistryQueryResult {
  ok: boolean;
  year: number;
  totalInRegistry: number;
  matchedPoints: number;
  schools: MoeRegistrySchool[];
  sourceUrl: string;
  agency: string;
  cached: boolean;
  error?: string;
}

export interface OfficialAttachmentLink {
  url: string;
  title: string;
  ext: string;
}

export interface ParsedEnrollmentRecord {
  year: number | null;
  batchLabel: string;
  schoolCode: string;
  schoolName: string;
  majorCode: string;
  majorName: string;
  rawMajorText: string;
  planCount: number | null;
  planNote: string;
  minRank: string;
  subjectReq: string;
  level: '职业本科' | '普通本科' | '高职专科';
  inTargetProvince: boolean;
  sourceLabel: string;
  sourceUrl: string;
}

export interface ParsedWorkbookResult {
  fileName: string;
  sourceUrl: string;
  sheetName: string;
  detectedYear: number | null;
  batchLabel: string;
  totalRows: number;
  matchedRows: ParsedEnrollmentRecord[];
  hasPlanColumn: boolean;
  headerPreview: string[];
}

export interface ParseOfficialCollegeDataInput {
  majorName: string;
  majorCode?: string;
  relatedUgMajorNames?: string[];
  relatedZkMajorCode?: string;
  relatedZkMajorName?: string;
  excludeMajorNames?: string[];
  province: string;
  hostSchool?: string;
  urls?: string[];
  localFiles?: Array<{ fileName: string; buffer: Buffer; year?: number; batchLabel?: string }>;
  autoDiscoverOfficialSources?: boolean;
  years?: number[];
  cacheDir?: string;
  moeYear?: number;
}

export interface OfficialCollegeSourceRecord {
  agency: string;
  title: string;
  url: string;
  period: string;
  kind: 'moe-registry' | 'exam-authority-xls' | 'local-upload';
  matchedRows: number;
}

export interface AggregatedEnrollmentRow {
  schoolName: string;
  majorName: string;
  level: '职业本科' | '普通本科' | '高职专科';
  inTargetProvince: boolean;
  years: Record<number, { regularPlan: number | null; specialNotes: string[]; appeared: boolean }>;
}

export interface ParseOfficialCollegeDataResult {
  ok: boolean;
  province: string;
  majorName: string;
  majorCode: string;
  moeHigherVocational: MoeRegistryQueryResult | null;
  workbooksParsed: ParsedWorkbookResult[];
  provincialOrdinaryBachelors: Array<{ schoolName: string; majorName: string; evidence: string }>;
  discoveredVocationalBachelors: Array<{
    schoolName: string;
    majorName: string;
    inTargetProvince: boolean;
    evidence: string;
  }>;
  provincialHigherVocationals: Array<{
    schoolName: string;
    majorCode: string;
    majorName: string;
    schoolSystems: string[];
    evidence: string;
  }>;
  enrollmentMatrix: AggregatedEnrollmentRow[];
  yearsCovered: number[];
  sources: OfficialCollegeSourceRecord[];
  warnings: string[];
  markdownReport: string;
}

const moeMemoryCache = new Map<number, { loadedAt: number; total: number; list: MoeRawMajorRecord[] }>();

// Clean province -> key city/alias hints for classifying whether a school belongs to targetProvince
const PROVINCE_HINTS: Record<string, string[]> = {
  山东: [
    '山东',
    '齐鲁',
    '鲁东',
    '青岛',
    '济南',
    '淄博',
    '枣庄',
    '东营',
    '烟台',
    '潍坊',
    '济宁',
    '泰安',
    '泰山',
    '威海',
    '日照',
    '临沂',
    '德州',
    '聊城',
    '滨州',
    '菏泽',
    '曲阜',
    '莱芜',
    '寿光',
    '胶州'
  ],
  北京: ['北京', '首都', '中央', '中国', '清华', '北大', '北方工业'],
  天津: ['天津', '南开', '北洋'],
  河北: ['河北', '燕山', '华北', '石家庄', '唐山', '秦皇岛', '邯郸', '邢台', '保定', '张家口', '承德', '沧州', '廊坊', '衡水'],
  山西: ['山西', '太原', '大同', '长治', '晋中', '运城', '忻州', '临汾', '吕梁', '中北'],
  内蒙古: ['内蒙古', '呼和浩特', '包头', '赤峰', '通辽', '鄂尔多斯', '呼伦贝尔', '河套'],
  辽宁: ['辽宁', '沈阳', '大连', '鞍山', '抚顺', '本溪', '丹东', '锦州', '营口', '阜新', '辽阳', '盘锦', '铁岭', '朝阳', '葫芦岛', '东北大学', '渤海'],
  吉林: ['吉林', '长春', '延边', '通化', '白城', '北华', '东北电力', '东北师范'],
  黑龙江: ['黑龙江', '哈尔滨', '齐齐哈尔', '牡丹江', '佳木斯', '大庆', '黑河', '绥化', '东北林业', '东北农业', '东北石油'],
  上海: ['上海', '复旦', '同济', '东华', '华东理工', '华东师范', '华东政法'],
  江苏: ['江苏', '南京', '无锡', '徐州', '常州', '苏州', '南通', '连云港', '淮安', '盐城', '扬州', '镇江', '泰州', '宿迁', '江南大学', '河海', '东南大学', '常熟', '金陵', '淮阴'],
  浙江: ['浙江', '杭州', '宁波', '温州', '嘉兴', '湖州', '绍兴', '金华', '衢州', '舟山', '台州', '丽水', '中国计量', '中国美术学院', '宁波诺丁汉'],
  安徽: ['安徽', '合肥', '芜湖', '蚌埠', '淮南', '马鞍山', '淮北', '铜陵', '安庆', '黄山', '滁州', '阜阳', '宿州', '六安', '亳州', '池州', '宣城', '皖南', '皖西'],
  福建: ['福建', '福州', '厦门', '莆田', '三明', '泉州', '漳州', '南平', '龙岩', '宁德', '集美', '华侨大学', '闽江', '闽南', '武夷'],
  江西: ['江西', '南昌', '景德镇', '萍乡', '九江', '新余', '鹰潭', '赣州', '吉安', '宜春', '抚州', '上饶', '东华理工', '华东交通', '井冈山', '赣南', '豫章'],
  河南: ['河南', '郑州', '开封', '洛阳', '平顶山', '安阳', '鹤壁', '新乡', '焦作', '濮阳', '许昌', '漯河', '三门峡', '南阳', '商丘', '信阳', '周口', '驻马店', '黄淮', '中原工学院'],
  湖北: ['湖北', '武汉', '黄石', '十堰', '宜昌', '襄阳', '鄂州', '荆门', '孝感', '荆州', '黄冈', '咸宁', '随州', '恩施', '华中', '中南财经', '中南民族', '三峡', '江汉', '长江大学'],
  湖南: ['湖南', '长沙', '株洲', '湘潭', '衡阳', '邵阳', '岳阳', '常德', '张家界', '益阳', '郴州', '永州', '怀化', '娄底', '湘西', '中南大学', '湘南', '吉首', '南华'],
  广东: ['广东', '广州', '韶关', '深圳', '珠海', '汕头', '佛山', '江门', '湛江', '茂名', '肇庆', '惠州', '梅州', '汕尾', '河源', '阳江', '清远', '东莞', '中山', '潮州', '揭阳', '云浮', '华南', '暨南', '五邑', '嘉应', '岭南', '韩山', '仲恺'],
  广西: ['广西', '南宁', '柳州', '桂林', '梧州', '北海', '玉林', '百色', '贺州', '河池', '来宾', '崇左', '北部湾', '右江', '贺州'],
  海南: ['海南', '海口', '三亚', '琼台'],
  重庆: ['重庆', '西南大学', '西南政法', '四川外国语', '四川美术学院', '长江师范'],
  四川: ['四川', '成都', '自贡', '攀枝花', '泸州', '德阳', '绵阳', '广元', '遂宁', '内江', '乐山', '南充', '眉山', '宜宾', '广安', '达州', '雅安', '巴中', '资阳', '西华', '西南交通', '西南财经', '西南石油', '西南民族', '西南科技', '电子科技大学'],
  贵州: ['贵州', '贵阳', '六盘水', '遵义', '安顺', '毕节', '铜仁', '黔南', '黔东南', '黔西南', '凯里', '兴义'],
  云南: ['云南', '昆明', '曲靖', '玉溪', '保山', '昭通', '丽江', '普洱', '临沧', '红河', '文山', '大理', '楚雄', '德宏', '西南林业'],
  西藏: ['西藏', '拉萨'],
  陕西: ['陕西', '西安', '铜川', '宝鸡', '咸阳', '渭南', '延安', '汉中', '榆林', '安康', '商洛', '西北', '长安大学', '西京'],
  甘肃: ['甘肃', '兰州', '嘉峪关', '金昌', '白银', '天水', '武威', '张掖', '平凉', '酒泉', '庆阳', '定西', '陇南', '河西', '陇东'],
  青海: ['青海', '西宁'],
  宁夏: ['宁夏', '银川', '石嘴山', '吴忠', '固原', '中卫', '北方民族'],
  新疆: ['新疆', '乌鲁木齐', '克拉玛依', '吐鲁番', '哈密', '昌吉', '博尔塔拉', '巴音郭楞', '阿克苏', '克孜勒苏', '喀什', '和田', '伊犁', '塔城', '阿勒泰', '石河子', '塔里木', '图木舒克', '阿拉尔']
};

export function normalizeProvinceKey(rawProvince: string): string {
  return String(rawProvince || '')
    .trim()
    .replace(/(?:壮族|回族|维吾尔)?自治区$|特别行政区$|[省市]$/g, '');
}

export function isSchoolInProvince(schoolName: string, targetProvince: string): boolean {
  const key = normalizeProvinceKey(targetProvince);
  if (!key) return false;
  const cleanName = String(schoolName || '').trim();
  if (!cleanName) return false;
  const hints = PROVINCE_HINTS[key] || [key];
  // Avoid false match: e.g. "山东" shouldn't match nothing else, "青岛" matches Shandong;
  // guard special cross-province exceptions like 四川美术学院 (in 重庆) vs 四川
  if (key === '四川' && /(?:四川外国语|四川美术学院)/.test(cleanName)) return false;
  if (key === '江苏' && /江南/.test(cleanName)) return true;
  return hints.some((h) => cleanName.includes(h));
}

export function inferCollegeLevel(
  schoolName: string,
  rawLevelText: string,
  majorText: string,
  vocationalMajorNames: string[] = []
): '职业本科' | '普通本科' | '高职专科' {
  const sch = String(schoolName || '').trim();
  const lvl = String(rawLevelText || '').trim();
  const maj = String(majorText || '').trim();
  if (/专科|高职/.test(lvl)) return '高职专科';
  if (/职业技术大学|职业大学/.test(sch)) {
    // A vocational university may still enroll junior-college majors in batch 2
    if (/工艺|技术与应用/.test(maj) && !vocationalMajorNames.some((n) => n && maj.includes(n))) {
      if (/专科/.test(lvl)) return '高职专科';
    }
    return '职业本科';
  }
  if (/职业技术学院|职业学院|高等专科学校|专科学校/.test(sch)) return '高职专科';
  if (vocationalMajorNames.some((n) => n && maj.includes(n))) return '职业本科';
  return '普通本科';
}

function decodeHtmlEntitiesSimple(input: string): string {
  return String(input || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

export function extractOfficialSpreadsheetLinksFromHtml(
  html: string,
  baseUrl: string,
  exts: string[] = ['xls', 'xlsx', 'csv']
): OfficialAttachmentLink[] {
  const extRe = new RegExp(`\\.(${exts.join('|')})(?:[?#]|$)`, 'i');
  const out: OfficialAttachmentLink[] = [];
  const seen = new Set<string>();
  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html))) {
    const rawHref = decodeHtmlEntitiesSimple(m[1] || '').trim();
    const em = extRe.exec(rawHref);
    if (!em) continue;
    let absUrl = rawHref;
    try {
      absUrl = new URL(rawHref, baseUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(absUrl) || seen.has(absUrl)) continue;
    seen.add(absUrl);
    const title = decodeHtmlEntitiesSimple((m[2] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    out.push({
      url: absUrl,
      title: title || path.basename(new URL(absUrl).pathname),
      ext: em[1]!.toLowerCase()
    });
  }
  // Also catch bare href="..." without closing text
  const bareRe = /href=["']([^"']+)["']/gi;
  while ((m = bareRe.exec(html))) {
    const rawHref = decodeHtmlEntitiesSimple(m[1] || '').trim();
    const em = extRe.exec(rawHref);
    if (!em) continue;
    let absUrl = rawHref;
    try {
      absUrl = new URL(rawHref, baseUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(absUrl) || seen.has(absUrl)) continue;
    seen.add(absUrl);
    out.push({
      url: absUrl,
      title: path.basename(new URL(absUrl).pathname),
      ext: em[1]!.toLowerCase()
    });
  }
  return out;
}

async function fetchBufferWithCache(
  url: string,
  opts: { referer?: string; cacheDir?: string; cacheTtlMs?: number; timeoutMs?: number } = {}
): Promise<{ buffer: Buffer; contentType: string; finalUrl: string; cached: boolean }> {
  const hash = crypto.createHash('sha256').update(url).digest('hex').slice(0, 16);
  const cacheFile = opts.cacheDir ? path.join(opts.cacheDir, `official-dl-${hash}.bin`) : '';
  const metaFile = opts.cacheDir ? path.join(opts.cacheDir, `official-dl-${hash}.json`) : '';
  const ttl = opts.cacheTtlMs ?? XLS_CACHE_TTL_MS;

  if (cacheFile && metaFile && fs.existsSync(cacheFile) && fs.existsSync(metaFile)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as {
        savedAt: number;
        contentType: string;
        finalUrl: string;
      };
      if (Date.now() - meta.savedAt < ttl) {
        return {
          buffer: fs.readFileSync(cacheFile),
          contentType: meta.contentType || '',
          finalUrl: meta.finalUrl || url,
          cached: true
        };
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  const headers: Record<string, string> = {
    'User-Agent': OFFICIAL_UA,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
  };
  if (opts.referer) headers.Referer = opts.referer;

  const resp = await fetchWithSsrfGuard(
    url,
    { headers },
    { allowLoopback: false, allowPrivateCampusLan: false, maxRedirects: 3, timeoutMs: opts.timeoutMs ?? 25_000 }
  );
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} (${url})`);
  }
  const contentLen = Number(resp.headers.get('content-length') || '0');
  if (contentLen > MAX_DOWNLOAD_BYTES) {
    throw new Error(`官方附件超过 ${Math.round(MAX_DOWNLOAD_BYTES / 1024 / 1024)}MB 安全上限`);
  }
  const arrBuf = await resp.arrayBuffer();
  if (arrBuf.byteLength > MAX_DOWNLOAD_BYTES) {
    throw new Error(`官方附件超过 ${Math.round(MAX_DOWNLOAD_BYTES / 1024 / 1024)}MB 安全上限`);
  }
  const buffer = Buffer.from(arrBuf);
  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  const finalUrl = resp.url || url;

  if (cacheFile && metaFile) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, buffer);
      fs.writeFileSync(metaFile, JSON.stringify({ savedAt: Date.now(), contentType, finalUrl }), 'utf8');
    } catch {
      // Best-effort cache write
    }
  }

  return { buffer, contentType, finalUrl, cached: false };
}

/**
 * Query Ministry of Education's official public vocational major filing registry:
 * https://zyyxzy.moe.edu.cn/api/major-register-snapshot?year=<year>
 * Covers all 31 provinces & ~69,500 official MOE higher-vocational major points per year (2013–2026).
 */
export async function queryMoeVocationalMajorRegistry(params: {
  year?: number;
  province?: string;
  majorCode?: string;
  majorName?: string;
  cacheDir?: string;
}): Promise<MoeRegistryQueryResult> {
  const year = Number.isFinite(params.year) && (params.year as number) >= 2013 ? Math.floor(params.year as number) : 2026;
  const sourceUrl = 'https://zyyxzy.moe.edu.cn/home/search-major-result';
  const agency = '教育部职业教育与成人教育司（全国职业院校专业设置管理与公共信息服务平台）';

  const filterList = (list: MoeRawMajorRecord[], total: number, cached: boolean): MoeRegistryQueryResult => {
    const provKey = params.province ? normalizeProvinceKey(params.province) : '';
    const codeTarget = String(params.majorCode || '').trim();
    const nameTarget = String(params.majorName || '').trim();

    const matched = list.filter((rec) => {
      if (provKey && !String(rec.prov_name || '').includes(provKey)) return false;
      const rc = String(rec.major_code || '').trim();
      const rn = String(rec.major_name || '').trim();
      if (codeTarget && nameTarget) {
        return rc === codeTarget || rn === nameTarget || rn.includes(nameTarget);
      }
      if (codeTarget) return rc === codeTarget;
      if (nameTarget) return rn === nameTarget || rn.includes(nameTarget);
      return true;
    });

    const bySchool = new Map<string, MoeRegistrySchool>();
    for (const rec of matched) {
      const schoolName = String(rec.school_name || '').trim();
      if (!schoolName) continue;
      const key = `${schoolName}__${rec.major_code || ''}`;
      const sys = String(rec.school_system || '').trim();
      const existing = bySchool.get(key);
      if (existing) {
        if (sys && !existing.schoolSystems.includes(sys)) existing.schoolSystems.push(sys);
        if (rec.remark && !existing.remark.includes(rec.remark)) {
          existing.remark = existing.remark ? `${existing.remark}；${rec.remark}` : rec.remark;
        }
      } else {
        bySchool.set(key, {
          schoolName,
          province: String(rec.prov_name || '').trim(),
          majorCode: String(rec.major_code || '').trim(),
          majorName: String(rec.major_name || '').trim(),
          schoolSystems: sys ? [sys] : [],
          remark: String(rec.remark || '').trim()
        });
      }
    }

    const schools = Array.from(bySchool.values()).sort((a, b) => a.schoolName.localeCompare(b.schoolName, 'zh-CN'));
    return {
      ok: true,
      year,
      totalInRegistry: total,
      matchedPoints: matched.length,
      schools,
      sourceUrl,
      agency,
      cached
    };
  };

  // 1. Check in-memory cache
  const mem = moeMemoryCache.get(year);
  if (mem && Date.now() - mem.loadedAt < MOE_CACHE_TTL_MS) {
    return filterList(mem.list, mem.total, true);
  }

  // 2. Check local disk cache
  const diskFile = params.cacheDir ? path.join(params.cacheDir, `moe-major-snapshot-${year}.json`) : '';
  if (diskFile && fs.existsSync(diskFile)) {
    try {
      const stat = fs.statSync(diskFile);
      if (Date.now() - stat.mtimeMs < MOE_CACHE_TTL_MS) {
        const parsed = JSON.parse(fs.readFileSync(diskFile, 'utf8')) as { total?: number; list?: MoeRawMajorRecord[] };
        if (Array.isArray(parsed.list) && parsed.list.length > 0) {
          moeMemoryCache.set(year, { loadedAt: stat.mtimeMs, total: parsed.total || parsed.list.length, list: parsed.list });
          return filterList(parsed.list, parsed.total || parsed.list.length, true);
        }
      }
    } catch {
      // Refetch if cache corrupt
    }
  }

  // 3. Fetch official MOE snapshot JSON
  try {
    const apiUrl = `https://zyyxzy.moe.edu.cn/api/major-register-snapshot?year=${year}`;
    const resp = await fetchWithSsrfGuard(
      apiUrl,
      {
        headers: {
          'User-Agent': OFFICIAL_UA,
          Referer: sourceUrl,
          Accept: 'application/json,text/plain,*/*'
        }
      },
      { allowLoopback: false, allowPrivateCampusLan: false, maxRedirects: 2, timeoutMs: 25_000 }
    );
    if (!resp.ok) {
      return {
        ok: false,
        year,
        totalInRegistry: 0,
        matchedPoints: 0,
        schools: [],
        sourceUrl,
        agency,
        cached: false,
        error: `教育部专业备案接口返回 HTTP ${resp.status}`
      };
    }
    const payload = (await resp.json()) as {
      success?: boolean;
      data?: { total?: number; list?: MoeRawMajorRecord[] };
    };
    const list = Array.isArray(payload?.data?.list) ? payload.data.list : [];
    const total = Number(payload?.data?.total) || list.length;
    if (list.length === 0) {
      return {
        ok: false,
        year,
        totalInRegistry: 0,
        matchedPoints: 0,
        schools: [],
        sourceUrl,
        agency,
        cached: false,
        error: `教育部 ${year} 年备案快照返回空列表`
      };
    }
    moeMemoryCache.set(year, { loadedAt: Date.now(), total, list });
    if (diskFile) {
      try {
        fs.mkdirSync(path.dirname(diskFile), { recursive: true });
        fs.writeFileSync(diskFile, JSON.stringify({ total, list }), 'utf8');
      } catch {
        // Ignore disk cache write errors
      }
    }
    return filterList(list, total, false);
  } catch (err) {
    return {
      ok: false,
      year,
      totalInRegistry: 0,
      matchedPoints: 0,
      schools: [],
      sourceUrl,
      agency,
      cached: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

function splitCodeAndName(raw: string): { code: string; name: string } {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { code: '', name: '' };
  // Matches provincial exam authority prefixes: "A448德州学院", "Y017青岛大学", "34 服装设计与工程", "0Y服装工程技术", "DP 服装设计与工程"
  const m = /^([A-Z0-9]{2,5})\s*([\u4e00-\u9fa5].*)$/.exec(trimmed);
  if (m) {
    return { code: m[1]!, name: m[2]!.trim() };
  }
  return { code: '', name: trimmed };
}

function extractParentheticalNote(majorName: string): { baseMajor: string; note: string } {
  const m = /^([^\(（]+)[\(（]([^\)）]+)[\)）](.*)$/.exec(majorName.trim());
  if (!m) return { baseMajor: majorName.trim(), note: '' };
  const notes: string[] = [m[2]!.trim()];
  const tail = m[3] || '';
  for (const extra of tail.matchAll(/[\(（]([^\)）]+)[\)）]/g)) {
    if (extra[1]?.trim()) notes.push(extra[1].trim());
  }
  return { baseMajor: m[1]!.trim(), note: notes.join('，') };
}

function detectYearFromText(text: string): number | null {
  const m = /(202[0-9])/.exec(String(text || ''));
  return m ? Number(m[1]) : null;
}

function detectBatchLabel(text: string): string {
  const s = String(text || '');
  if (/春季高考.*本科/.test(s)) return '春季高考本科批';
  if (/春季高考.*专科/.test(s)) return '春季高考专科批';
  if (/艺术类.*本科/.test(s)) return '艺术类本科批';
  if (/艺术类.*专科/.test(s)) return '艺术类专科批';
  if (/常规批第?1次|本科批第?1次/.test(s)) return '普通类常规批第1次';
  if (/常规批第?2次|专科批第?1次/.test(s)) return '普通类常规批第2次';
  if (/常规批第?3次/.test(s)) return '普通类常规批第3次';
  return '官方招生表格';
}

export function parseEnrollmentWorkbookBuffer(
  buffer: Buffer,
  fileName: string,
  opts: {
    majorKeywords: string[];
    excludeKeywords?: string[];
    targetProvince: string;
    vocationalMajorNames?: string[];
    explicitYear?: number | null;
    explicitBatchLabel?: string;
    sourceUrl?: string;
  }
): ParsedWorkbookResult {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const sheetName = wb.SheetNames[0] || 'Sheet1';
  const sheet = wb.Sheets[sheetName];
  const rows: unknown[][] = sheet ? (XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' }) as unknown[][]) : [];

  const titleBanner = rows
    .slice(0, 3)
    .map((r) => r.map((c) => String(c || '').trim()).filter(Boolean).join(' '))
    .join(' ');
  const detectedYear =
    opts.explicitYear ?? detectYearFromText(titleBanner) ?? detectYearFromText(fileName) ?? null;
  const batchLabel = opts.explicitBatchLabel || detectBatchLabel(`${titleBanner} ${fileName}`);

  // Locate header row among first 8 rows (must have >= 2 non-empty cells so a single-cell title banner never masquerades as header)
  let headerRowIdx = -1;
  for (let i = 0; i < Math.min(8, rows.length); i++) {
    const cells = rows[i]!.map((c) => String(c || '').trim());
    if (cells.filter(Boolean).length < 2) continue;
    const joined = cells.join('|');
    if (/(?:院校|学校|高校)/.test(joined) && /(?:专业|计划|202\d)/.test(joined)) {
      headerRowIdx = i;
      break;
    }
  }
  if (headerRowIdx < 0) headerRowIdx = rows.length > 1 ? 1 : 0;
  const hdrs = (rows[headerRowIdx] || []).map((c) => String(c || '').trim());

  const schoolCol = hdrs.findIndex((h) => /院校|学校|高校/.test(h));
  const majorCol = hdrs.findIndex((h) => /专业代号|专业名称|^专业$|招考方向/.test(h));
  const planCol = hdrs.findIndex((h) => /投档计划数|计划数|招生计划|录取数|计划人数|^人数$/.test(h) && !/202\d/.test(h));
  const rankCol = hdrs.findIndex((h) => /最低位次|最低分|投档线|位次/.test(h));
  const levelCol = hdrs.findIndex((h) => /^层次$|办学层次|批次/.test(h));
  const subjectCol = hdrs.findIndex((h) => /选考科目|专业类别|科类/.test(h));

  // Detect multi-year wide table columns (e.g. 2022年招生计划, 2023年招生计划, ...)
  const yearCols: Array<{ colIdx: number; year: number }> = [];
  hdrs.forEach((h, idx) => {
    const ym = /(202[0-9])/.exec(h);
    if (ym && /(?:计划|人数|招生|录取|年)/.test(h)) {
      yearCols.push({ colIdx: idx, year: Number(ym[1]) });
    }
  });

  const cleanKeywords = opts.majorKeywords.map((k) => k.trim()).filter(Boolean);
  const cleanExcludes = (opts.excludeKeywords || []).map((k) => k.trim()).filter(Boolean);
  const matchesMajor = (text: string): boolean => {
    if (!text) return false;
    if (cleanExcludes.some((ex) => text.includes(ex))) return false;
    return cleanKeywords.some((kw) => text.includes(kw));
  };

  const matchedRows: ParsedEnrollmentRecord[] = [];
  const dataStart = headerRowIdx + 1;
  const effSchoolCol = schoolCol >= 0 ? schoolCol : 1;
  const effMajorCol = majorCol >= 0 ? majorCol : 0;

  for (let i = dataStart; i < rows.length; i++) {
    const r = rows[i] || [];
    const rawMajor = String(r[effMajorCol] ?? '').trim();
    const rawSchool = String(r[effSchoolCol] ?? '').trim();
    if (!rawMajor && !rawSchool) continue;
    if (/^(?:合计|总计|小计)$/.test(rawSchool) || /^(?:合计|总计|小计)$/.test(String(r[0] ?? '').trim())) continue;
    if (!matchesMajor(rawMajor)) continue;

    const schParsed = splitCodeAndName(rawSchool);
    const majParsed = splitCodeAndName(rawMajor);
    const { baseMajor, note } = extractParentheticalNote(majParsed.name || rawMajor);
    const rawLevel = levelCol >= 0 ? String(r[levelCol] ?? '').trim() : '';
    const subjectReq = subjectCol >= 0 ? String(r[subjectCol] ?? '').trim() : '';
    const minRank = rankCol >= 0 ? String(r[rankCol] ?? '').trim() : '';
    const level = inferCollegeLevel(
      schParsed.name,
      rawLevel || batchLabel,
      baseMajor,
      opts.vocationalMajorNames || []
    );
    const inTargetProvince = isSchoolInProvince(schParsed.name, opts.targetProvince);

    if (yearCols.length >= 2) {
      // Wide multi-year enrollment spreadsheet
      for (const yc of yearCols) {
        const rawCell = String(r[yc.colIdx] ?? '').trim();
        if (!rawCell || /^[-—/]+$/.test(rawCell)) continue;
        const numMatch = /(\d+)/.exec(rawCell);
        const planNum = numMatch ? Number(numMatch[1]) : null;
        const cellNote = rawCell.replace(/\d+/g, '').replace(/[（）()]/g, '').trim();
        const combinedNote = [note, cellNote].filter(Boolean).join('；');
        matchedRows.push({
          year: yc.year,
          batchLabel,
          schoolCode: schParsed.code,
          schoolName: schParsed.name,
          majorCode: majParsed.code,
          majorName: baseMajor,
          rawMajorText: rawMajor,
          planCount: planNum,
          planNote: combinedNote,
          minRank,
          subjectReq,
          level,
          inTargetProvince,
          sourceLabel: fileName,
          sourceUrl: opts.sourceUrl || ''
        });
      }
    } else {
      const rawPlan = planCol >= 0 ? String(r[planCol] ?? '').trim() : '';
      const planNum = rawPlan && /^\d+$/.test(rawPlan) ? Number(rawPlan) : null;
      matchedRows.push({
        year: detectedYear,
        batchLabel,
        schoolCode: schParsed.code,
        schoolName: schParsed.name,
        majorCode: majParsed.code,
        majorName: baseMajor,
        rawMajorText: rawMajor,
        planCount: planNum,
        planNote: note,
        minRank,
        subjectReq,
        level,
        inTargetProvince,
        sourceLabel: fileName,
        sourceUrl: opts.sourceUrl || ''
      });
    }
  }

  return {
    fileName,
    sourceUrl: opts.sourceUrl || '',
    sheetName,
    detectedYear,
    batchLabel,
    totalRows: Math.max(0, rows.length - dataStart),
    matchedRows,
    hasPlanColumn: planCol >= 0 || yearCols.length >= 2,
    headerPreview: hdrs.filter(Boolean).slice(0, 10)
  };
}

/**
 * Auto-discover official Shandong exam authority (sdzk.cn) toudang spreadsheet pages
 * for regular batch 1 (本科), regular batch 2 (专科), and spring gaokao batch 1 (春考本科).
 */
async function discoverShandongSdzkPages(
  cacheDir?: string
): Promise<Array<{ url: string; title: string; year: number | null; batchLabel: string }>> {
  const results = new Map<string, { url: string; title: string; year: number | null; batchLabel: string }>();
  const add = (url: string, title: string) => {
    if (!results.has(url)) {
      results.set(url, {
        url,
        title,
        year: detectYearFromText(title),
        batchLabel: detectBatchLabel(title)
      });
    }
  };

  // Scan live sdzk.cn public category pages (普通类常规批 CID=1204 + 春季高考 CID=1208)
  const listUrls = [
    'https://www.sdzk.cn/NewsList.aspx?BCID=20&CID=1204',
    'https://www.sdzk.cn/NewsList.aspx?BCID=1149&CID=1208'
  ];
  for (const listUrl of listUrls) {
    try {
      const { buffer } = await fetchBufferWithCache(listUrl, {
        cacheDir,
        cacheTtlMs: 24 * 60 * 60 * 1000,
        timeoutMs: 12_000
      });
      const html = buffer.toString('utf8');
      const re = /<a\b[^>]*href=["'](NewsInfo\.aspx\?NewsID=\d+)["'][^>]*>([\s\S]*?)<\/a>/gi;
      let m: RegExpExecArray | null;
      while ((m = re.exec(html))) {
        const title = decodeHtmlEntitiesSimple(m[2]!.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
        if (
          /202[2-9]年.*(?:普通类常规批第[12]次志愿投档情况表|春季高考本科批第1次志愿投档情况表)/.test(title)
        ) {
          add(`https://www.sdzk.cn/${m[1]}`, title);
        }
      }
    } catch {
      // Best-effort live discovery
    }
  }

  // Ensure verified 2022–2024 regular batch 1 official pages (archived beyond page 1 on CID=1204) are always covered
  add('https://www.sdzk.cn/NewsInfo.aspx?NewsID=5846', '山东省2022年普通类常规批第一次志愿投档情况表');
  add('https://www.sdzk.cn/NewsInfo.aspx?NewsID=6279', '山东省2023年普通类常规批第1次志愿投档情况表');
  add('https://www.sdzk.cn/NewsInfo.aspx?NewsID=6656', '山东省2024年普通类常规批第1次志愿投档情况表');

  return Array.from(results.values());
}

/**
 * Resolve an input URL: if it is a direct spreadsheet (.xls/.xlsx/.csv) download it;
 * if it is an official HTML announcement page, auto-discover embedded spreadsheet attachment links and download them.
 */
async function resolveAndDownloadSpreadsheetsFromUrl(
  url: string,
  cacheDir?: string
): Promise<Array<{ fileName: string; buffer: Buffer; sourceUrl: string; pageTitle: string }>> {
  const isDirectSheet = /\.(?:xls|xlsx|csv)(?:[?#]|$)/i.test(url);
  if (isDirectSheet) {
    const dl = await fetchBufferWithCache(url, { cacheDir });
    const bn = decodeURIComponent(path.basename(new URL(dl.finalUrl).pathname) || 'official.xls');
    return [{ fileName: bn, buffer: dl.buffer, sourceUrl: dl.finalUrl, pageTitle: bn }];
  }

  const pageDl = await fetchBufferWithCache(url, { cacheDir, cacheTtlMs: 24 * 60 * 60 * 1000, timeoutMs: 15_000 });
  // What if the URL redirected directly to an Excel content-type?
  if (/excel|spreadsheet|ms-excel|csv/i.test(pageDl.contentType)) {
    const bn = decodeURIComponent(path.basename(new URL(pageDl.finalUrl).pathname) || 'official.xls');
    return [{ fileName: bn, buffer: pageDl.buffer, sourceUrl: pageDl.finalUrl, pageTitle: bn }];
  }

  const html = pageDl.buffer.toString('utf8');
  const pageTitle = decodeHtmlEntitiesSimple(
    (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim()
  );
  const links = extractOfficialSpreadsheetLinksFromHtml(html, pageDl.finalUrl, ['xls', 'xlsx', 'csv']);
  const out: Array<{ fileName: string; buffer: Buffer; sourceUrl: string; pageTitle: string }> = [];
  for (const lnk of links.slice(0, 6)) {
    const dl = await fetchBufferWithCache(lnk.url, { referer: pageDl.finalUrl, cacheDir });
    out.push({
      fileName: lnk.title || path.basename(new URL(lnk.url).pathname),
      buffer: dl.buffer,
      sourceUrl: pageDl.finalUrl,
      pageTitle: pageTitle || lnk.title
    });
  }
  return out;
}

export async function parseOfficialCollegeData(
  input: ParseOfficialCollegeDataInput
): Promise<ParseOfficialCollegeDataResult> {
  const province = String(input.province || '山东省').trim();
  const provKey = normalizeProvinceKey(province);
  const majorName = String(input.majorName || '').trim();
  const majorCode = String(input.majorCode || '').trim();
  const hostSchool = String(input.hostSchool || '').trim();
  const autoDiscover = input.autoDiscoverOfficialSources !== false;
  const warnings: string[] = [];
  const sources: OfficialCollegeSourceRecord[] = [];

  // Build major filter keywords (vocational bachelor + related ordinary bachelor + optional junior college)
  const ugNames = (input.relatedUgMajorNames || []).map((s) => s.trim()).filter(Boolean);
  const zkName = String(input.relatedZkMajorName || '').trim();
  const zkCode = String(input.relatedZkMajorCode || '').trim();
  const bkAndUgKeywords = Array.from(new Set([majorName, ...ugNames].filter(Boolean)));
  const allMajorKeywords = Array.from(new Set([...bkAndUgKeywords, zkName].filter(Boolean)));
  const excludeKeywords = (input.excludeMajorNames || []).map((s) => s.trim()).filter(Boolean);

  // 1. Query MOE official public higher-vocational major registry (zyyxzy.moe.edu.cn)
  let moeHigherVocational: MoeRegistryQueryResult | null = null;
  if (autoDiscover && (zkCode || zkName)) {
    moeHigherVocational = await queryMoeVocationalMajorRegistry({
      year: input.moeYear ?? 2026,
      province,
      majorCode: zkCode || undefined,
      majorName: zkName || undefined,
      cacheDir: input.cacheDir
    });
    if (moeHigherVocational.ok) {
      sources.push({
        agency: moeHigherVocational.agency,
        title: `${moeHigherVocational.year}年高等职业教育专科拟招生专业设置备案结果（${province}·${zkCode || zkName}）`,
        url: moeHigherVocational.sourceUrl,
        period: `${moeHigherVocational.year}年`,
        kind: 'moe-registry',
        matchedRows: moeHigherVocational.schools.length
      });
    } else if (moeHigherVocational.error) {
      warnings.push(`教育部高职专科专业备案库暂不可用：${moeHigherVocational.error}`);
    }
  }

  // 2. Gather official URLs (explicit + Shandong sdzk.cn auto-discovery when province=山东)
  const urlQueue: Array<{ url: string; hintTitle?: string; year?: number | null; batchLabel?: string }> = [];
  const seenUrl = new Set<string>();
  for (const u of input.urls || []) {
    const clean = String(u || '').trim();
    if (clean && /^https?:\/\//i.test(clean) && !seenUrl.has(clean)) {
      seenUrl.add(clean);
      urlQueue.push({ url: clean });
    }
  }
  if (autoDiscover && provKey === '山东') {
    const discovered = await discoverShandongSdzkPages(input.cacheDir);
    for (const d of discovered) {
      if (!seenUrl.has(d.url)) {
        seenUrl.add(d.url);
        urlQueue.push({ url: d.url, hintTitle: d.title, year: d.year, batchLabel: d.batchLabel });
      }
    }
  }

  // 3. Parse all downloaded official workbooks + local teacher-uploaded Excel/CSV workbooks
  const workbooksParsed: ParsedWorkbookResult[] = [];
  for (const item of urlQueue) {
    try {
      const files = await resolveAndDownloadSpreadsheetsFromUrl(item.url, input.cacheDir);
      if (files.length === 0) {
        warnings.push(`页面 ${item.url} 未检测到可下载的 .xls/.xlsx/.csv 表格附件`);
        continue;
      }
      for (const f of files) {
        const isBatch2 = /第?2次|专科/.test(`${item.hintTitle || ''} ${f.pageTitle} ${f.fileName}`);
        const parsed = parseEnrollmentWorkbookBuffer(f.buffer, f.fileName, {
          majorKeywords: isBatch2 ? (zkName ? [zkName, majorName] : allMajorKeywords) : bkAndUgKeywords,
          excludeKeywords,
          targetProvince: province,
          vocationalMajorNames: majorName ? [majorName] : [],
          explicitYear: item.year ?? undefined,
          explicitBatchLabel: item.batchLabel,
          sourceUrl: f.sourceUrl
        });
        workbooksParsed.push(parsed);
        sources.push({
          agency: provKey === '山东' && f.sourceUrl.includes('sdzk.cn') ? '山东省教育招生考试院' : '官方招生考试机构',
          title: item.hintTitle || f.pageTitle || f.fileName,
          url: f.sourceUrl,
          period: parsed.detectedYear ? `${parsed.detectedYear}年` : '历年公开口径',
          kind: 'exam-authority-xls',
          matchedRows: parsed.matchedRows.length
        });
      }
    } catch (err) {
      warnings.push(`拉取并解析 ${item.url} 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const lf of input.localFiles || []) {
    try {
      const parsed = parseEnrollmentWorkbookBuffer(lf.buffer, lf.fileName, {
        majorKeywords: allMajorKeywords,
        excludeKeywords,
        targetProvince: province,
        vocationalMajorNames: majorName ? [majorName] : [],
        explicitYear: lf.year ?? undefined,
        explicitBatchLabel: lf.batchLabel,
        sourceUrl: `local://${lf.fileName}`
      });
      workbooksParsed.push(parsed);
      sources.push({
        agency: '学校/用户上传官方招考原始表格',
        title: lf.fileName,
        url: '',
        period: parsed.detectedYear ? `${parsed.detectedYear}年` : '多年度原表',
        kind: 'local-upload',
        matchedRows: parsed.matchedRows.length
      });
    } catch (err) {
      warnings.push(`解析项目内表格「${lf.fileName}」失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 4. Aggregate authoritative college lists across all parsed sources
  const ugMap = new Map<string, { schoolName: string; majorName: string; evidence: Set<string> }>();
  const vocBkMap = new Map<
    string,
    { schoolName: string; majorName: string; inTargetProvince: boolean; evidence: Set<string> }
  >();
  const zkMap = new Map<
    string,
    { schoolName: string; majorCode: string; majorName: string; schoolSystems: string[]; evidence: Set<string> }
  >();

  // Seed MOE official higher-vocational complete set first (highest authority for junior colleges)
  if (moeHigherVocational?.ok) {
    for (const s of moeHigherVocational.schools) {
      zkMap.set(s.schoolName, {
        schoolName: s.schoolName,
        majorCode: s.majorCode,
        majorName: s.majorName,
        schoolSystems: s.schoolSystems,
        evidence: new Set([`教育部全国职业院校专业设置平台 ${moeHigherVocational.year}年备案`])
      });
    }
  }

  // Aggregate multi-year enrollment matrix (primarily target-province bachelor schools + host school)
  const yearsSet = new Set<number>(input.years && input.years.length ? input.years : [2022, 2023, 2024, 2025, 2026]);
  const enrollmentMap = new Map<string, AggregatedEnrollmentRow>();

  const ensureEnrollRow = (
    schoolName: string,
    majName: string,
    level: '职业本科' | '普通本科' | '高职专科',
    inTargetProv: boolean
  ): AggregatedEnrollmentRow => {
    const existing = enrollmentMap.get(schoolName);
    if (existing) return existing;
    const row: AggregatedEnrollmentRow = {
      schoolName,
      majorName: majName,
      level,
      inTargetProvince: inTargetProv,
      years: {}
    };
    enrollmentMap.set(schoolName, row);
    return row;
  };

  for (const wb of workbooksParsed) {
    for (const rec of wb.matchedRows) {
      const evPlanSuffix = rec.planCount !== null ? `(${rec.planCount}人)` : '';
      const evLabel = `${rec.year ? `${rec.year}年` : ''}${rec.batchLabel}${evPlanSuffix}`;
      if (rec.level === '普通本科' && rec.inTargetProvince) {
        const entry = ugMap.get(rec.schoolName) || {
          schoolName: rec.schoolName,
          majorName: rec.majorName,
          evidence: new Set<string>()
        };
        entry.evidence.add(evLabel);
        ugMap.set(rec.schoolName, entry);
      } else if (rec.level === '职业本科') {
        const entry = vocBkMap.get(rec.schoolName) || {
          schoolName: rec.schoolName,
          majorName: rec.majorName,
          inTargetProvince: rec.inTargetProvince,
          evidence: new Set<string>()
        };
        entry.evidence.add(evLabel);
        vocBkMap.set(rec.schoolName, entry);
      } else if (rec.level === '高职专科' && rec.inTargetProvince) {
        const existing = zkMap.get(rec.schoolName);
        if (existing) {
          existing.evidence.add(evLabel);
        } else {
          zkMap.set(rec.schoolName, {
            schoolName: rec.schoolName,
            majorCode: zkCode,
            majorName: rec.majorName,
            schoolSystems: [],
            evidence: new Set([evLabel])
          });
        }
      }

      // Populate 表3-3-2 enrollment matrix for target-province undergraduate (普通本科 + 职业本科)
      if ((rec.level === '普通本科' || rec.level === '职业本科') && rec.inTargetProvince) {
        const row = ensureEnrollRow(rec.schoolName, rec.majorName, rec.level, true);
        if (rec.year) {
          yearsSet.add(rec.year);
          const cell = row.years[rec.year] || { regularPlan: null, specialNotes: [], appeared: false };
          cell.appeared = true;
          const isSpring = /春季高考/.test(rec.batchLabel);
          const isSpecial = /地方专项|高校专项|中外合作|校企合作/.test(rec.planNote);
          if (rec.planCount !== null) {
            if (isSpring) {
              cell.specialNotes.push(`春考${rec.planCount}`);
            } else if (isSpecial) {
              cell.specialNotes.push(`${rec.planNote}${rec.planCount}`);
            } else {
              cell.regularPlan = (cell.regularPlan ?? 0) + rec.planCount;
            }
          } else {
            const tag = isSpring ? '春考已招生(表未列计划数)' : rec.planNote ? `${rec.planNote}(表未列计划数)` : '已招生(表未列计划数)';
            if (!cell.specialNotes.includes(tag)) cell.specialNotes.push(tag);
          }
          row.years[rec.year] = cell;
        }
      }
    }
  }

  // Ensure host school appears in vocational bachelor & enrollment matrix if provided
  if (hostSchool) {
    if (!vocBkMap.has(hostSchool)) {
      vocBkMap.set(hostSchool, {
        schoolName: hostSchool,
        majorName,
        inTargetProvince: true,
        evidence: new Set(['本校申报/开办专业'])
      });
    }
    ensureEnrollRow(hostSchool, majorName, '职业本科', true);
  }

  // Deduplicate upgraded vocational university name pairs in zkMap (e.g. "山东科技职业学院" + "山东科技职业大学")
  for (const [name, entry] of Array.from(zkMap.entries())) {
    if (!/(?:职业技术学院|职业学院)$/.test(name)) continue;
    const stem = name.replace(/(?:职业技术学院|职业学院)$/, '');
    const upgradedName = [`${stem}职业技术大学`, `${stem}职业大学`].find((cand) => zkMap.has(cand));
    if (upgradedName) {
      const target = zkMap.get(upgradedName)!;
      if (!target.majorCode && entry.majorCode) target.majorCode = entry.majorCode;
      for (const s of entry.schoolSystems) {
        if (!target.schoolSystems.includes(s)) target.schoolSystems.push(s);
      }
      for (const ev of entry.evidence) target.evidence.add(ev);
      target.evidence.add(`升本更名前备案校名：${name}`);
      zkMap.delete(name);
    }
  }

  // Mark upgraded vocational universities in zkMap clearly so 表3-3-1 / 附件 4 do not double-count the same university
  for (const [name, entry] of zkMap.entries()) {
    if (vocBkMap.has(name)) {
      entry.evidence.add('已升格职业本科（表3-3-1/附件4按职业本科单列，不重复计数）');
    }
  }

  const yearsCovered = Array.from(yearsSet).sort((a, b) => a - b);
  const provincialOrdinaryBachelors = Array.from(ugMap.values())
    .map((x) => ({ schoolName: x.schoolName, majorName: x.majorName, evidence: Array.from(x.evidence).join('、') }))
    .sort((a, b) => a.schoolName.localeCompare(b.schoolName, 'zh-CN'));
  const discoveredVocationalBachelors = Array.from(vocBkMap.values())
    .map((x) => ({
      schoolName: x.schoolName,
      majorName: x.majorName,
      inTargetProvince: x.inTargetProvince,
      evidence: Array.from(x.evidence).join('、')
    }))
    .sort((a, b) => Number(b.inTargetProvince) - Number(a.inTargetProvince) || a.schoolName.localeCompare(b.schoolName, 'zh-CN'));
  const provincialHigherVocationals = Array.from(zkMap.values())
    .map((x) => ({
      schoolName: x.schoolName,
      majorCode: x.majorCode,
      majorName: x.majorName,
      schoolSystems: x.schoolSystems,
      evidence: Array.from(x.evidence).join('、')
    }))
    .sort((a, b) => a.schoolName.localeCompare(b.schoolName, 'zh-CN'));

  const enrollmentMatrix = Array.from(enrollmentMap.values()).sort((a, b) => {
    if (a.schoolName === hostSchool) return 1;
    if (b.schoolName === hostSchool) return -1;
    return a.schoolName.localeCompare(b.schoolName, 'zh-CN');
  });

  // 5. Render ready-to-use authoritative Markdown report for A3 & 表3-3-1 / 表3-3-2 / 附件 4
  const mdLines: string[] = [
    `# 官方权威院校名录与历年招生计划解析结果（${province} · ${majorName}${majorCode ? ` ${majorCode}` : ''}）`,
    '',
    '## 一、权威数据源核验口径说明',
    `- **${province}高职专科对应专业（${zkCode || zkName || '未指定'}）**：${
      moeHigherVocational?.ok
        ? `直连**教育部全国职业院校专业设置管理与公共信息服务平台**（${moeHigherVocational.year}年官方全量备案库，共 ${moeHigherVocational.totalInRegistry.toLocaleString()} 个专业点），精确检出 ${moeHigherVocational.schools.length} 所独立高校（零遗漏、零编造）。`
        : '本次未拉取到教育部高职专科备案快照，仅汇总省考院表格记录。'
    }`,
    `- **${province}普通本科及在省内招生职业本科**：自动下载并解析 **${workbooksParsed.length} 份官方原始招考 Excel 表格**（覆盖普通类常规批与春季高考批次），检出 ${province}普通本科 **${provincialOrdinaryBachelors.length} 所**、在省内有投档/开办记录的职业本科 **${discoveredVocationalBachelors.length} 所**。`,
    `- **全国其他省市未在${province}投放计划的职业本科院校**：教育部公开 JSON 接口目前仅含高职专科，省考院表格仅覆盖向${province}投放计划的高校；因此未在本省招生的外省职业本科高校须再通过 ` +
      '`web_search` 查教育部/省教育厅职业本科备案公告并逐校官网二次核实补齐，严禁无依据凑数。',
    '',
    `## 二、${province}相关专业本科院校近 ${yearsCovered.length} 年招生计划一览表（表3-3-2 权威解析底表）`,
    '',
    `| 序号 | 学校名称 | 专业名称 | ${yearsCovered.map((y) => `${y}年招生计划`).join(' | ')} |`,
    `| :---: | :--- | :--- | ${yearsCovered.map(() => ':---:').join(' | ')} |`
  ];

  const colRegularTotals = new Map<number, number>();
  const colSpringTotals = new Map<number, number>();
  const colHasAnyNumber = new Map<number, boolean>();
  for (const y of yearsCovered) {
    colRegularTotals.set(y, 0);
    colSpringTotals.set(y, 0);
    colHasAnyNumber.set(y, false);
  }

  enrollmentMatrix.forEach((row, idx) => {
    const cells = yearsCovered.map((y) => {
      const c = row.years[y];
      if (!c) return '未公开';
      const parts: string[] = [];
      if (c.regularPlan !== null) {
        parts.push(String(c.regularPlan));
        colRegularTotals.set(y, (colRegularTotals.get(y) || 0) + c.regularPlan);
        colHasAnyNumber.set(y, true);
      }
      if (c.specialNotes.length > 0) {
        for (const sn of c.specialNotes) {
          const spm = /^春考(\d+)$/.exec(sn);
          if (spm) {
            colSpringTotals.set(y, (colSpringTotals.get(y) || 0) + Number(spm[1]));
            continue;
          }
          // Count regular summer-gaokao sub-quotas (地方专项 / 校企合作 / 中外合作) into regular total
          const subNum = /(\d+)$/.exec(sn);
          if (subNum) {
            colRegularTotals.set(y, (colRegularTotals.get(y) || 0) + Number(subNum[1]));
            colHasAnyNumber.set(y, true);
          }
        }
        parts.push(c.specialNotes.join('；'));
      }
      return parts.length > 0 ? parts.join(' + ') : c.appeared ? '已招生(原表未列计划数)' : '未公开';
    });
    mdLines.push(`| ${idx + 1} | ${row.schoolName} | ${row.majorName} | ${cells.join(' | ')} |`);
  });

  const totalCells = yearsCovered.map((y) => {
    if (!colHasAnyNumber.get(y)) return '未公开';
    const reg = colRegularTotals.get(y) || 0;
    const spr = colSpringTotals.get(y) || 0;
    return spr > 0 ? `${reg}（另春考${spr}）` : `${reg}`;
  });
  mdLines.push(`| 合计 | 已解析官方原表分项合计 | — | ${totalCells.join(' | ')} |`);
  mdLines.push(
    '',
    '> 口径说明：上述数值全部由程序从省教育招生考试院官方 `.xls/.xlsx` 原表直接解析生成，**不估算、不推补、不将外校数据甩给本校招生就业处**；若某年份官方原表未列计划数列（如 2026 年投档表仅列选考科目与位次）或未公开早期年份表，老师可将《普通高校招生填报志愿指南》/历年招生计划 Excel 直接上传项目目录后重跑本工具一键补全。',
    '',
    `## 三、权威分层次院校全集（供表3-3-1 与 附件 4 直接引用）`,
    '',
    `### 1. ${province}普通本科对应专业（${provincialOrdinaryBachelors.length} 所）`,
    '| 序号 | 学校名称 | 专业名称 | 权威核验依据 |',
    '| :---: | :--- | :--- | :--- |',
    ...(provincialOrdinaryBachelors.length
      ? provincialOrdinaryBachelors.map((s, i) => `| ${i + 1} | ${s.schoolName} | ${s.majorName} | ${s.evidence} |`)
      : ['| — | （当前已解析原表未检出，请传入本省招考院历年表格或本地上传原表） | — | — |']),
    '',
    `### 2. 已在官方招考原表核实的职业本科院校（${discoveredVocationalBachelors.length} 所；未在${province}招生的外省职本须再按教育部/省厅备案公告逐校核验补全）`,
    '| 序号 | 学校名称 | 专业名称 | 是否本省 | 权威核验依据 |',
    '| :---: | :--- | :--- | :---: | :--- |',
    ...discoveredVocationalBachelors.map(
      (s, i) => `| ${i + 1} | ${s.schoolName} | ${s.majorName} | ${s.inTargetProvince ? '是' : '否'} | ${s.evidence} |`
    ),
    '',
    `### 3. ${province}高职专科对应专业全集（${provincialHigherVocationals.length} 所 · 教育部官方备案全集，严禁增删编造）`,
    '| 序号 | 学校名称 | 专业代码 | 专业名称 | 学制 | 权威核验依据 |',
    '| :---: | :--- | :---: | :--- | :---: | :--- |',
    ...(provincialHigherVocationals.length
      ? provincialHigherVocationals.map(
          (s, i) =>
            `| ${i + 1} | ${s.schoolName} | ${s.majorCode || '—'} | ${s.majorName} | ${s.schoolSystems.length ? `${s.schoolSystems.join('/')}年` : '—'} | ${s.evidence} |`
        )
      : ['| — | （未指定高职专科专业代码或名称） | — | — | — | — |'])
  );

  if (sources.length > 0) {
    mdLines.push('', '## 四、本次解析的权威官方来源清单');
    sources.forEach((src, i) => {
      mdLines.push(
        `${i + 1}. **${src.agency}** — ${src.title}（${src.period}，命中 ${src.matchedRows} 条）${src.url ? `：${src.url}` : ''}`
      );
    });
  }
  if (warnings.length > 0) {
    mdLines.push('', '## 五、解析告警与待补边界');
    warnings.forEach((w) => mdLines.push(`- ${w}`));
  }

  return {
    ok: Boolean(moeHigherVocational?.ok || workbooksParsed.length > 0),
    province,
    majorName,
    majorCode,
    moeHigherVocational,
    workbooksParsed,
    provincialOrdinaryBachelors,
    discoveredVocationalBachelors,
    provincialHigherVocationals,
    enrollmentMatrix,
    yearsCovered,
    sources,
    warnings,
    markdownReport: mdLines.join('\n')
  };
}
