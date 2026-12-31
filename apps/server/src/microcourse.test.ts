import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { ensureTenantDefaultBots, getBotByIdOrSlug } from './bots.js';
import { DEFAULT_TENANT_ID, initDatabase } from './db.js';
import {
  BASE_MOTION_BLOCKS,
  buildInteractiveCompanionHtml,
  classifyReworkCategory,
  extractMediaMetaAndWaveform,
  extractSectionBoundLessonMedia,
  findChromiumExecutable,
  getMicrocourseThreeLibrarySummary,
  recordMicrocourseVideoFeedback,
  renderMicrocourse,
  resolveMicrocourseShotMedia,
  resolveRecipeBlockId,
  resolveReworkEntriesAfterRender,
  resolveShotBlockId,
  splitChineseSubtitles,
  type MicrocourseShot,
  type MicrocourseStoryboard
} from './microcourse/index.js';
import { listRegisteredWorkspaceToolModules } from './tools/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');

// 最小有效 1×1 PNG（用于构建离线测试 .docx 与 mock 生图）
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

// 创建标准无压缩（Store）ZIP Buffer，供测试 .docx 按小节拆图
function buildStoredZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = zlib.crc32(data) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localChunks.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }

  const centralBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralBuf, eocd]);
}

function buildValidQuickStoryboard(): MicrocourseStoryboard {
  const shots: MicrocourseShot[] = [
    {
      shotId: 'S01',
      stage: '抛题抓错因',
      durationSec: 18,
      visualParadigm: 'V1',
      narration: '在合体西装打版实训中，很多同学只盯静态立姿平顺，但客户抬臂到九十度立刻感到后背崩紧勒痛，根因是忽略了肩胛骨外展带来的动态皮长增量与三点八千帕接触压力峰值。',
      screenText: '静态合体为何一抬臂就崩紧？',
      visualTransformation: '左侧静态标准立姿滑入，右侧红线标出抬臂90°后背宽拉力峰值3.8kPa',
      teacherAsset: null,
      motionRecipe: {
        recipeId: 'RC-001',
        blockId: 'MB-02',
        category: 'C1',
        component: 'SplitCompareStage',
        enter: 'split_screen_wipe',
        transitionOut: 'smooth_wipe_left_300ms'
      },
      visualBeats: [
        { atSec: 0.8, triggerWord: '静态立姿', action: 'svg_callout_line_draw', detail: '标注静态立姿后背基线与常规净寸参考线' },
        { atSec: 5.5, triggerWord: '抬臂90°', action: 'red_green_split_compare', detail: '对比抬臂瞬间肩胛骨外展拉长3.4cm引发的崩紧' },
        { atSec: 10.5, triggerWord: '3.8kPa峰值', action: 'heatmap_color_shift', detail: 'FlexiForce传感器接触压由1.2kPa飙升至3.8kPa红线' },
        { atSec: 14.5, triggerWord: '动态增量缺失', action: 'highlight_number_badge', detail: '锁定核心错因：静态余量无法覆盖肩袖动态皮长需求' }
      ],
      audio: {
        bgmMood: 'upbeat_opening_light',
        sfx: [
          { atSec: 5.5, type: 'tension_alert_subtle' },
          { atSec: 10.5, type: 'callout_pop' }
        ]
      },
      avatarMode: 'hidden'
    },
    {
      shotId: 'S02',
      stage: '逐步破题',
      durationSec: 20,
      visualParadigm: 'V3',
      narration: '拖动后背宽定向加放滑块观察同源双曲线的变化：当加放量从零点二厘米推到一点五厘米黄金区间时，抬臂动态舒适度跃升到九成二，同时立姿外观合体度依然稳守九成以上。',
      screenText: '后背宽定向加放 1.2–1.8 cm 平衡带',
      visualTransformation: '滑块从0.2cm推至1.5cm，同源双曲线与圆点0误差锁入绿色平衡带',
      teacherAsset: null,
      motionRecipe: {
        recipeId: 'RC-049',
        blockId: 'MB-10',
        category: 'C4',
        component: 'ParamCurveSimulator',
        enter: 'spring_slide_up_damped',
        transitionOut: 'zoom_continuity_match'
      },
      visualBeats: [
        { atSec: 1.0, triggerWord: '0.2cm警戒', action: 'slider_parameter_sweep', detail: '滑块起步于0.2cm，接触压高达3.8kPa舒适度不足60%' },
        { atSec: 6.0, triggerWord: '1.5cm平衡带', action: 'curve_morph_transition', detail: '双曲线交汇落入1.2-1.8cm绿带，舒适92%合体90%' },
        { atSec: 11.5, triggerWord: '2.5cm过量', action: 'highlight_number_badge', detail: '越过2.5cm后背部余量堆积产生垂坠斜绺' },
        { atSec: 16.0, triggerWord: '同源校验', action: 'checklist_item_tick', detail: '锁定1.5cm定向加放最优平衡点准备回到纸样' }
      ],
      audio: {
        bgmMood: 'calm_analytical_low',
        sfx: [
          { atSec: 6.0, type: 'mechanical_damped_slide' },
          { atSec: 16.0, type: 'check_confirm_chime' }
        ]
      },
      avatarMode: 'hidden'
    },
    {
      shotId: 'S03',
      stage: '逐步破题',
      durationSec: 20,
      visualParadigm: 'V1',
      narration: '回到后片CAD结构纸样，利用两倍放大镜并配合左上角整体定位缩略图，把一点五厘米定向加放量精准分配在肩胛骨最突出点与后袖窿底线上方，并用肩省平滑吸收多余浮量。',
      screenText: '后片纸样 2× 放大与肩胛精准配量',
      visualTransformation: '整体缩略图锁红框，主画布推进2倍标出肩胛外展加放箭头',
      teacherAsset: null,
      motionRecipe: {
        recipeId: 'RC-030',
        blockId: 'MB-07',
        category: 'C3',
        component: 'ZoomLoupeCamera',
        enter: 'zoom_focus_anchor',
        transitionOut: 'board_pan_camera'
      },
      visualBeats: [
        { atSec: 1.0, triggerWord: '整体缩略图', action: 'spotlight_dim_surround', detail: '左上角全衣缩略图红框锚定当前放大位置为后肩胛区' },
        { atSec: 6.0, triggerWord: '2倍推镜', action: 'magnifier_loupe_zoom', detail: '主视口平滑推镜2倍展开后背宽基线与后袖窿弧' },
        { atSec: 11.5, triggerWord: '1.5cm配量', action: 'svg_callout_line_draw', detail: '沿肩胛外展方向精准标出1.5cm增量与顺滑袖窿线' },
        { atSec: 16.0, triggerWord: '肩省收浮', action: 'sketch_arrow_annotate', detail: '微调肩省吸收静态余量，杜绝立姿后背鼓包' }
      ],
      audio: {
        bgmMood: 'steady_practical_groove',
        sfx: [
          { atSec: 6.0, type: 'soft_tick' },
          { atSec: 11.5, type: 'callout_pop' }
        ]
      },
      avatarMode: 'hidden'
    },
    {
      shotId: 'S04',
      stage: '逐步破题',
      durationSec: 20,
      visualParadigm: 'V4',
      boardStyle: 'blueprint',
      narration: '我们在工程蓝图板书上固化三步制版铁律：第一步实测抬臂九十度皮长增量，第二步严控一点二到一点八厘米定向分配，第三步穿版样衣实测确认立姿平顺且抬臂无牵扯。',
      screenText: '工程蓝图：三步定向加放制版规范',
      visualTransformation: '蓝图网格逐行手写推导出三步公式与公差红线',
      teacherAsset: null,
      motionRecipe: {
        recipeId: 'RC-087',
        blockId: 'MB-17',
        category: 'C7',
        component: 'BoardSketchCanvas',
        enter: 'blueprint_grid_trace',
        transitionOut: 'stage_title_divider'
      },
      visualBeats: [
        { atSec: 1.0, triggerWord: '实测皮长差', action: 'sketch_arrow_annotate', detail: '测量静态与抬臂90°后背皮长增量基准3.2-3.6cm' },
        { atSec: 6.0, triggerWord: '定向不均放', action: 'highlight_number_badge', detail: '定向加放1.2-1.8cm，严禁全围度盲目平均放宽' },
        { atSec: 11.5, triggerWord: '放码公差', action: 'svg_callout_line_draw', detail: '依据GB/T号型标准核对后袖窿弧长配伍公差' },
        { atSec: 16.0, triggerWord: '穿版复验', action: 'checklist_item_tick', detail: '样衣实穿抬臂无牵扯且立姿无斜绺方可投产' }
      ],
      audio: {
        bgmMood: 'steady_practical_groove',
        sfx: [
          { atSec: 1.0, type: 'marker_glide' },
          { atSec: 16.0, type: 'check_confirm_chime' }
        ]
      },
      avatarMode: 'hidden'
    },
    {
      shotId: 'S05',
      stage: '口诀与变式',
      durationSec: 18,
      visualParadigm: 'V4',
      boardStyle: 'whiteboard',
      narration: '带走三条版师自查口诀：先测动态皮长、再锁一点二到一点八厘米黄金带、最后穿版双态复验。课后试着把这套平衡思维迁移到裤装下蹲屈膝一百三十五度的后裆松量设计。',
      screenText: '三条打版自查口诀与下装变式思考',
      visualTransformation: '三枚绿色对勾依次落印，底部弹出下装下蹲工效迁移任务',
      teacherAsset: null,
      motionRecipe: {
        recipeId: 'RC-099',
        blockId: 'MB-19',
        category: 'C8',
        component: 'ChecklistSummaryCard',
        enter: 'card_stagger_cascade',
        transitionOut: 'hard_cut_on_beat'
      },
      visualBeats: [
        { atSec: 1.0, triggerWord: '一测动态皮长', action: 'checklist_item_tick', detail: '以实测3.4cm增量替代经验估算，守住精密制版底线' },
        { atSec: 5.5, triggerWord: '二锁黄金区间', action: 'checklist_item_tick', detail: '定向加放1.2-1.8cm，兼顾抬臂自由与静态挺括' },
        { atSec: 10.5, triggerWord: '三查双态样衣', action: 'checklist_item_tick', detail: '静态无斜绺与动态无勒压双达标体现匠心品质' },
        { atSec: 14.2, triggerWord: '下装变式迁移', action: 'highlight_number_badge', detail: '思考题：下蹲屈膝135°时后裆宽与后腰翘势如何配比？' }
      ],
      audio: {
        bgmMood: 'warm_wrapup_lift',
        sfx: [
          { atSec: 1.0, type: 'check_confirm_chime' },
          { atSec: 10.5, type: 'check_confirm_chime' }
        ]
      },
      avatarMode: 'hidden'
    }
  ];

  return {
    schemaVersion: '1.0',
    courseMeta: {
      courseName: '服装人体工效学',
      majorName: '现代服装工程技术',
      unitName: '项目四 任务一',
      topic: '后背宽动态松量平衡机制',
      mode: 'quick_explainer',
      targetDurationSec: 96,
      visualTheme: 'editorial_precision'
    },
    interactiveCompanion: {
      enabled: true,
      title: '后背宽定向加放动态松量仿真课件',
      controls: [
        { name: '后背宽定向加放松量', min: 0, max: 3.5, unit: 'cm', default: 1.5, step: 0.1 },
        { name: '抬臂动作角度', min: 0, max: 135, unit: '°', default: 90, step: 5 }
      ],
      liveOutputs: ['动态舒适度与静态合体度同源双曲线', '1.2–1.8 cm 黄金平衡带自动判定']
    },
    shots
  };
}

test('20 base motion blocks and 108 recipe cards map deterministically', () => {
  assert.equal(Object.keys(BASE_MOTION_BLOCKS).length, 20);
  const coveredBlocks = new Set<string>();
  for (let i = 1; i <= 108; i += 1) {
    const id = `RC-${String(i).padStart(3, '0')}`;
    const mapped = resolveRecipeBlockId(id);
    assert.ok(mapped && mapped in BASE_MOTION_BLOCKS, `${id} should map to a valid MB block`);
    coveredBlocks.add(mapped);
  }
  assert.ok(coveredBlocks.size >= 18, `expected broad coverage across 20 base blocks, got ${coveredBlocks.size}`);
  assert.equal(resolveRecipeBlockId('RC-999'), null);

  const fallbackShot = buildValidQuickStoryboard().shots[0];
  assert.equal(resolveShotBlockId(fallbackShot), 'MB-02');
});

test('extractSectionBoundLessonMedia extracts target section images and strictly refuses cross-section borrowing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-mc-docx-'));
  try {
    const bigPng = Buffer.concat([TINY_PNG, Buffer.alloc(600, 0)]);
    const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>项目一 服装人体测量基础</w:t></w:r></w:p>
    <w:p><w:r><w:t>任务一 基准线定位图示</w:t></w:r></w:p>
    <w:p><w:r><w:drawing><a:blip r:embed="rIdImg1"/></w:drawing></w:r></w:p>
    <w:p><w:r><w:t>项目四 上装动态结构工效设计</w:t></w:r></w:p>
    <w:p><w:r><w:t>任务一 后背宽定向加放与松量分析</w:t></w:r></w:p>
    <w:p><w:r><w:t>本节仅含文字推导，暂无内嵌实拍图。</w:t></w:r></w:p>
  </w:body>
</w:document>`;
    const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>
</Relationships>`;

    const docxPath = path.join(tmpDir, '测试教案.docx');
    fs.writeFileSync(
      docxPath,
      buildStoredZip([
        { name: 'word/document.xml', data: Buffer.from(docXml, 'utf8') },
        { name: 'word/_rels/document.xml.rels', data: Buffer.from(relsXml, 'utf8') },
        { name: 'word/media/image1.png', data: bigPng }
      ])
    );

    // 1. 匹配有图小节 -> 正常提取
    const hitRes = extractSectionBoundLessonMedia({
      sourceFilePath: docxPath,
      outputDir: tmpDir,
      sectionQuery: '项目一 人体测量'
    });
    assert.equal(hitRes.ok, true);
    assert.equal(hitRes.matchedCount, 1);
    assert.equal(hitRes.extracted.length, 1);
    assert.ok(fs.existsSync(path.join(tmpDir, hitRes.extracted[0].relativePath)));
    assert.ok(fs.existsSync(path.join(tmpDir, 'lesson_media_manifest.json')));

    // 2. 查询无图小节 -> 严禁跨小节挪用项目一的图片！
    const missRes = extractSectionBoundLessonMedia({
      sourceFilePath: docxPath,
      outputDir: tmpDir,
      sectionQuery: '项目四 后背宽动态松量'
    });
    assert.equal(missRes.ok, true);
    assert.equal(missRes.totalEmbeddedImages, 1);
    assert.equal(missRes.matchedCount, 0);
    assert.equal(missRes.extracted.length, 0);
    assert.match(missRes.missingNotice || '', /禁止跨小节借图/);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    } catch {
      // ignore transient Windows Defender/ffmpeg file lock on temp dir cleanup
    }
  }
});

test('resolveMicrocourseShotMedia honors L1 priority, default-on boost toggle, Seedream/Seedance mock, and graceful fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-mc-media-'));
  const prevKey = process.env.TELO_VOLC_ARK_API_KEY;
  try {
    const teacherDir = path.join(tmpDir, 'assets', 'teacher');
    fs.mkdirSync(teacherDir, { recursive: true });
    fs.writeFileSync(path.join(teacherDir, 'real_pattern.png'), Buffer.concat([TINY_PNG, Buffer.alloc(600, 1)]));

    const shots: MicrocourseShot[] = [
      {
        ...buildValidQuickStoryboard().shots[0],
        shotId: 'S01',
        teacherAsset: { file: 'assets/teacher/real_pattern.png', focusRegion: '后片纸样' },
        assetPromptSpec: { kind: 'image_base', prompt: '不应覆写教师原图' }
      },
      {
        ...buildValidQuickStoryboard().shots[1],
        shotId: 'S02',
        teacherAsset: null,
        assetPromptSpec: { kind: 'image_base', aspectRatio: '4:3', prompt: '工业级3D肩袖剖视透视图，无文字' }
      },
      {
        ...buildValidQuickStoryboard().shots[2],
        shotId: 'S03',
        teacherAsset: null,
        assetPromptSpec: { kind: 'image_to_video', refAssetId: 'S02', durationSec: 4, prompt: '固定机位抬臂90度面料张力演进' }
      }
    ];

    // 场景 A：关闭增配开关 -> S01 保持 L1 原图，S02/S03 优雅降级纯代码线图
    delete process.env.TELO_VOLC_ARK_API_KEY;
    const offRes = await resolveMicrocourseShotMedia({ projectDir: tmpDir, shots, realisticBoost: false });
    assert.equal(offRes.resolved[0].layer, 'L1_teacher_original');
    assert.equal(offRes.resolved[1].layer, 'pure_code_schematic');
    assert.equal(offRes.resolved[2].layer, 'pure_code_schematic');

    // 场景 B：开启增配开关 + 配置 Ark 密钥 + mock fetch -> S02 走 Seedream，S03 走 Seedance
    process.env.TELO_VOLC_ARK_API_KEY = 'mock-ark-key';
    const bigPngB64 = Buffer.concat([TINY_PNG, Buffer.alloc(2400, 2)]).toString('base64');
    const mockMp4 = Buffer.alloc(5000, 3);
    let imageCalls = 0;
    let videoCalls = 0;

    const mockFetch: typeof fetch = (async (input: any) => {
      const url = String(input);
      if (url.endsWith('/images/generations')) {
        imageCalls += 1;
        return new Response(JSON.stringify({ data: [{ b64_json: bigPngB64 }] }), { status: 200 });
      }
      if (url.endsWith('/contents/generations/tasks')) {
        videoCalls += 1;
        return new Response(JSON.stringify({ id: 'task_1', content: { video_url: 'https://mock.local/out.mp4' } }), {
          status: 200
        });
      }
      if (url === 'https://mock.local/out.mp4') {
        return new Response(mockMp4, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const onRes = await resolveMicrocourseShotMedia({
      projectDir: tmpDir,
      shots,
      realisticBoost: true,
      fetchImpl: mockFetch
    });
    assert.equal(onRes.resolved[0].layer, 'L1_teacher_original');
    assert.equal(onRes.resolved[1].layer, 'L2_seedream_generated');
    assert.equal(onRes.resolved[2].layer, 'L3_seedance_video');
    assert.equal(imageCalls, 1);
    assert.equal(videoCalls, 1);
  } finally {
    if (prevKey === undefined) delete process.env.TELO_VOLC_ARK_API_KEY;
    else process.env.TELO_VOLC_ARK_API_KEY = prevKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('interactive companion HTML and Chinese subtitle splitter stay zero-CDN and semantically clean', () => {
  const sb = buildValidQuickStoryboard();
  const html = buildInteractiveCompanionHtml(sb);
  assert.ok(html);
  assert.ok(!/https?:\/\/cdn\./i.test(html!), 'interactive companion must have zero external CDN dependencies');
  assert.match(html!, /computeScores/);
  assert.match(html!, /后背宽定向加放松量/);

  const cues = splitChineseSubtitles('当后背宽定向加放达到1.5cm时，抬臂90°的接触压力可从3.8kPa降至1.4kPa以下。', 12);
  assert.ok(cues.length >= 2);
  for (const cue of cues) {
    assert.ok(cue.start >= 0 && cue.end <= 12 && cue.end > cue.start);
  }
  const syncedCues = splitChineseSubtitles(
    '这四步是锁死的：戴好手套，拔掉开关，等满五分钟，验电低于三十六伏。',
    9.56,
    { startSec: 0.14, endSec: 9.14 }
  );
  assert.ok(syncedCues.length >= 2);
  assert.equal(syncedCues[0].start, 0.14);
  assert.ok(syncedCues[syncedCues.length - 2].end <= 9.14 + 0.01);
  assert.ok(syncedCues[syncedCues.length - 1].end >= 9.14);
});

test('renderMicrocourse blocks lazy storyboards before launching Chromium', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-mc-lazy-'));
  try {
    const lazySb = {
      courseMeta: { courseName: '测试课', topic: '偷懒样例', mode: 'quick_explainer' },
      shots: [
        {
          shotId: 'S01',
          stage: '抛题',
          durationSec: 10,
          visualParadigm: 'V1',
          narration: '今天讲一个知识点。',
          screenText: '第一页',
          motionRecipe: { component: 'FadeBox', enter: 'fadeIn', transitionOut: 'fade' },
          visualBeats: [{ atSec: 0, action: 'fadeIn', detail: '淡入文字' }],
          audio: { bgmMood: 'calm', sfx: [] }
        }
      ]
    };
    fs.writeFileSync(path.join(tmpDir, 'storyboard.json'), JSON.stringify(lazySb, null, 2), 'utf8');
    const report = await renderMicrocourse({
      repoRoot: REPO_ROOT,
      projectDir: tmpDir,
      storyboardFileName: 'storyboard.json',
      skipAudioTts: true
    });
    assert.equal(report.ok, false);
    assert.equal(report.storyboardGate?.passed, false);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    } catch {
      // ignore transient Windows Defender/ffmpeg file lock on temp dir cleanup
    }
  }
});

test('renderMicrocourse executes real headless Chromium + FFmpeg BT.709 segmented render, QA, dry stem, and cache hit', async (t) => {
  if (!findChromiumExecutable()) {
    t.skip('No local Chrome/Edge/Chromium found');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-mc-render-'));
  try {
    const sb = buildValidQuickStoryboard();
    fs.writeFileSync(path.join(tmpDir, 'storyboard.json'), JSON.stringify(sb, null, 2), 'utf8');

    // 1. 首次渲染（2 镜快速精剪，5fps 1080p + 跳过在线 TTS，验证完整真实编码链路、BT.709 与质检）
    const report1 = await renderMicrocourse({
      repoRoot: REPO_ROOT,
      projectDir: tmpDir,
      storyboardFileName: 'storyboard.json',
      outputMp4Name: 'test_microcourse.mp4',
      shotIds: ['S01', 'S02'],
      fps: 5,
      realisticBoost: false,
      skipAudioTts: true
    });

    assert.equal(report1.ok, true, `render failed: ${report1.error} ${JSON.stringify(report1.qa)}`);
    assert.equal(report1.storyboardGate?.passed, true);
    assert.equal(report1.qa.domOverlapIssues.length, 0);
    assert.equal(report1.qa.consoleErrors.length, 0);
    assert.equal(report1.qa.bt709Verified, true);
    assert.equal(report1.qa.mp4PixelQa?.passed, true);
    assert.equal(report1.qa.mp4PixelQa?.blackFrameCount, 0);
    assert.ok(report1.outputs.mp4FileName && fs.existsSync(path.join(tmpDir, report1.outputs.mp4FileName)));
    assert.ok(report1.outputs.dryAudioFileName && fs.existsSync(path.join(tmpDir, report1.outputs.dryAudioFileName)));
    assert.ok(
      report1.outputs.interactiveCompanionFileName &&
        fs.existsSync(path.join(tmpDir, report1.outputs.interactiveCompanionFileName))
    );
    assert.ok(report1.outputs.qaSheetFileNames.length >= 1);
    assert.equal(report1.renderedShots.every((s) => !s.cacheHit), true);

    // 2. 二次渲染同分镜 -> 应 100% 命中分段缓存（支撑截图标注单镜返工零重算）
    const report2 = await renderMicrocourse({
      repoRoot: REPO_ROOT,
      projectDir: tmpDir,
      storyboardFileName: 'storyboard.json',
      outputMp4Name: 'test_microcourse.mp4',
      shotIds: ['S01', 'S02'],
      fps: 5,
      realisticBoost: false,
      skipAudioTts: true
    });
    assert.equal(report2.ok, true);
    assert.equal(report2.renderedShots.every((s) => s.cacheHit), true);

    // 3. 开启 requireCustomScenes=true 且缺少 scenes/S01.js -> 严禁降级为死模板，直接拦截
    const blockedCustom = await renderMicrocourse({
      repoRoot: REPO_ROOT,
      projectDir: tmpDir,
      storyboardFileName: 'storyboard.json',
      outputMp4Name: 'test_custom_blocked.mp4',
      shotIds: ['S01'],
      fps: 5,
      requireCustomScenes: true,
      skipAudioTts: true
    });
    assert.equal(blockedCustom.ok, false);
    assert.match(blockedCustom.error || '', /scenes\/S01\.js/);

    // 4. 补齐 scenes/S01.js 按知识点定制全屏无界电影场景（覆盖 fullBleed + easeD + deriv + odometer）-> 放行渲染并标记 sceneSource=custom_scene
    const scenesDir = path.join(tmpDir, 'scenes');
    fs.mkdirSync(scenesDir, { recursive: true });
    fs.writeFileSync(
      path.join(scenesDir, 'S01.js'),
      `window.__SHOT_SCENES__['S01'] = function(ctx) {
        const valFn = (sec) => ctx.math.lerp(280, 42, ctx.math.easeD(ctx.math.seg(sec, 0, Math.max(1, ctx.dur * 0.8))));
        const val = valFn(ctx.t);
        const vel = Math.abs(ctx.math.deriv(valFn, ctx.t, 0.02));
        const odo = ctx.math.odometer(val, { decimals: 0, fontSize: 108, unit: 'kΩ', color: '#FF926C', velocity: vel });
        return {
          fullBleed: true,
          theme: 'dark',
          subtitleTheme: 'dark',
          html: '<div style="position:relative;width:1920px;height:1080px;background:#0B0E13;"><div data-audit="box" style="position:absolute;left:120px;top:240px;width:720px;"><div class="c-serif" style="font-size:48px;color:#F4F2ED;margin-bottom:24px;">全屏电影无界机理演示</div>' + odo + '</div></div>'
        };
      };`,
      'utf8'
    );
    const customOk = await renderMicrocourse({
      repoRoot: REPO_ROOT,
      projectDir: tmpDir,
      storyboardFileName: 'storyboard.json',
      outputMp4Name: 'test_custom_ok.mp4',
      shotIds: ['S01'],
      fps: 4,
      requireCustomScenes: true,
      skipAudioTts: true
    });
    assert.equal(customOk.ok, true, `custom scene render failed: ${customOk.error}`);
    assert.equal(customOk.renderedShots[0]?.sceneSource, 'custom_scene');
    assert.equal(customOk.renderedShots[0]?.sceneFile, 'scenes/S01.js');
    assert.equal(customOk.qa.domOverlapIssues.length, 0);
    assert.equal(customOk.qa.consoleErrors.length, 0);

    // 5. Phase 3: 验证波形提取、自然宽高比、分镜映射与三库隐形沉淀（正反审美图库 / 返工账 / 专业风格包）
    const mp4Abs = path.join(tmpDir, 'test_custom_ok.mp4');
    const mediaMeta = await extractMediaMetaAndWaveform({
      absPath: mp4Abs,
      projectDir: tmpDir,
      fileId: 'pfile_video_test',
      fileName: 'test_custom_ok.mp4',
      kind: 'video'
    });
    assert.equal(mediaMeta.kind, 'video');
    assert.equal(mediaMeta.width, 1920);
    assert.equal(mediaMeta.height, 1080);
    assert.ok(Math.abs(mediaMeta.aspectRatio - 16 / 9) < 0.01, `expected 16:9 aspectRatio, got ${mediaMeta.aspectRatio}`);
    assert.ok(mediaMeta.durationSec > 1, `expected durationSec > 1, got ${mediaMeta.durationSec}`);
    assert.ok(mediaMeta.peaks.length >= 60, `expected waveform peaks >= 60, got ${mediaMeta.peaks.length}`);
    assert.ok(mediaMeta.shotSegments.some((s) => s.shotId === 'S01'), 'expected S01 in shotSegments');

    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-mc-3lib-'));
    const libDb = initDatabase({ dataDir: dbDir, repoRoot: REPO_ROOT });
    try {
      const tinyFrameDataUrl = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
      assert.equal(classifyReworkCategory('这一帧文字遮挡压线了'), 'layout_overlap');
      assert.equal(classifyReworkCategory('这段有 4 秒静音空白'), 'pacing_audio');

      // 项目 A 提交 1 条反面审片评论 -> 不应立即触发跨项目高频提醒
      const fb1 = recordMicrocourseVideoFeedback({
        appDb: libDb,
        tenantId: DEFAULT_TENANT_ID,
        userId: 'usr_teacher_1',
        projectId: 'proj_a',
        projectDir: tmpDir,
        fileName: 'test_custom_ok.mp4',
        body: {
          kind: 'revision_comment',
          startSec: 1.6,
          endSec: 5.2,
          shotId: 'S01',
          comment: '文字与右侧图形略有遮挡压线',
          frameDataUrl: tinyFrameDataUrl
        }
      });
      assert.equal(fb1.ok, true);
      assert.equal(fb1.category, 'layout_overlap');
      assert.ok(fb1.frameRelPath && fs.existsSync(path.join(tmpDir, fb1.frameRelPath)));
      assert.equal((fb1.recurringWarnings || []).length, 0);

      // 项目 B 再次提交同类返工 -> 跨 2 个项目自动升格为 1 条高频提醒
      const fb2 = recordMicrocourseVideoFeedback({
        appDb: libDb,
        tenantId: DEFAULT_TENANT_ID,
        userId: 'usr_teacher_1',
        projectId: 'proj_b',
        projectDir: tmpDir,
        fileName: 'other.mp4',
        body: {
          kind: 'revision_comment',
          startSec: 3.0,
          shotId: 'S08',
          comment: '曲线标签重叠遮挡了坐标轴'
        }
      });
      assert.ok((fb2.recurringWarnings || []).some((w) => w.includes('版面重叠')));

      // 教师点击「满意定稿」-> 自动写入正面审美样本与专业风格包
      const fbPos = recordMicrocourseVideoFeedback({
        appDb: libDb,
        tenantId: DEFAULT_TENANT_ID,
        userId: 'usr_teacher_1',
        projectId: 'proj_a',
        projectDir: tmpDir,
        fileName: 'test_custom_ok.mp4',
        body: {
          kind: 'approve_style',
          startSec: 4.0,
          shotId: 'S01',
          frameDataUrl: tinyFrameDataUrl
        }
      });
      assert.equal(fbPos.ok, true);
      assert.ok(fbPos.stylePackId);

      // 重渲 S01 后自动销账返工账
      const resolvedCount = resolveReworkEntriesAfterRender(libDb, DEFAULT_TENANT_ID, 'proj_a', ['S01']);
      assert.equal(resolvedCount, 1);

      const summary = getMicrocourseThreeLibrarySummary(libDb, DEFAULT_TENANT_ID, '现代服装工程技术');
      assert.ok(summary.stylePack && summary.stylePack.fullBleed === true);
      assert.ok(summary.aestheticSamples.some((s) => s.polarity === 'positive'));
      assert.ok(summary.aestheticSamples.some((s) => s.polarity === 'negative'));
      assert.ok(summary.recentReworks.some((r) => r.projectId === 'proj_a' && r.resolved));
      assert.ok(summary.recurringWarnings.length >= 1);
    } finally {
      libDb.db.close();
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    } catch {
      // ignore transient Windows Defender/ffmpeg file lock on temp dir cleanup
    }
  }
});

test('Telo-Campus wiring invariants: microcourse tools registered, telo-bot <= 18, SKILL.md <= 1850 chars', () => {
  const modules = listRegisteredWorkspaceToolModules();
  assert.ok(modules.includes('microcourse-tools'), 'microcourse-tools module must be registered');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-mc-bots-'));
  const appDb = initDatabase({ dataDir: tmpDir, repoRoot: REPO_ROOT });
  try {
    ensureTenantDefaultBots(appDb, DEFAULT_TENANT_ID);
    const teloBot = getBotByIdOrSlug(appDb, DEFAULT_TENANT_ID, 'telo-bot');
    const slideBot = getBotByIdOrSlug(appDb, DEFAULT_TENANT_ID, 'slide-designer');
    const teachBot = getBotByIdOrSlug(appDb, DEFAULT_TENANT_ID, 'teaching-expert');
    const webBot = getBotByIdOrSlug(appDb, DEFAULT_TENANT_ID, 'web-builder');

    assert.ok(teloBot && teloBot.toolIds.length <= 18, `telo-bot tool count must stay <= 18, got ${teloBot?.toolIds.length}`);
    assert.ok(slideBot?.toolIds.includes('extract_lesson_media') && slideBot.toolIds.includes('render_microcourse'));
    assert.ok(teachBot?.toolIds.includes('extract_lesson_media') && teachBot.toolIds.includes('render_microcourse'));
    assert.ok(webBot?.toolIds.includes('extract_lesson_media') && webBot.toolIds.includes('render_microcourse'));
  } finally {
    appDb.db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const skillMd = fs.readFileSync(
    path.join(REPO_ROOT, 'assets', 'skills', 'microcourse-director', 'SKILL.md'),
    'utf8'
  );
  assert.ok(skillMd.length <= 1850, `microcourse-director SKILL.md must be <= 1850 chars, got ${skillMd.length}`);
  assert.ok(!/python\s+scripts\//i.test(skillMd), 'SKILL.md must not reference raw python scripts/... CLI');
});
