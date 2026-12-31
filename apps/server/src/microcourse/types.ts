export type MicrocourseMode = 'full_microcourse' | 'quick_explainer';
export type VisualParadigm = 'V1' | 'V2' | 'V3' | 'V4' | 'V5';
export type BoardStyle = 'chalkboard' | 'whiteboard' | 'sketchnote' | 'blueprint';
export type AvatarMode = 'full_center' | 'pip_bottom_right' | 'split_left_32' | 'hidden';

export type BaseBlockId =
  | 'MB-01' | 'MB-02' | 'MB-03' | 'MB-04' | 'MB-05'
  | 'MB-06' | 'MB-07' | 'MB-08' | 'MB-09' | 'MB-10'
  | 'MB-11' | 'MB-12' | 'MB-13' | 'MB-14' | 'MB-15'
  | 'MB-16' | 'MB-17' | 'MB-18' | 'MB-19' | 'MB-20';

export interface BaseBlockDef {
  id: BaseBlockId;
  component: string;
  label: string;
  category: string;
  supportsImageSlot: boolean;
}

export const BASE_MOTION_BLOCKS: Record<BaseBlockId, BaseBlockDef> = {
  'MB-01': { id: 'MB-01', component: 'KineticBeatHero', label: '大字卡点与关键词切换', category: 'C1', supportsImageSlot: false },
  'MB-02': { id: 'MB-02', component: 'SplitCompareStage', label: '左右分屏与红绿正误对比', category: 'C2', supportsImageSlot: true },
  'MB-03': { id: 'MB-03', component: 'TripleColumnCompare', label: '三栏方案/层次矩阵对比', category: 'C2', supportsImageSlot: true },
  'MB-04': { id: 'MB-04', component: 'CollisionReplaceStage', label: '物理碰撞推走旧错法', category: 'C2', supportsImageSlot: false },
  'MB-05': { id: 'MB-05', component: 'BalanceBeamWeight', label: '动态天平与双目标权衡', category: 'C2', supportsImageSlot: false },
  'MB-06': { id: 'MB-06', component: 'PhotoAnnotateStage', label: '真图图纸无损标注与引线', category: 'C3', supportsImageSlot: true },
  'MB-07': { id: 'MB-07', component: 'ZoomLoupeCamera', label: '虚拟推镜与2倍局部放大镜', category: 'C3', supportsImageSlot: true },
  'MB-08': { id: 'MB-08', component: 'DepthSpotlightStage', label: '周边虚化聚光局部特写', category: 'C3', supportsImageSlot: true },
  'MB-09': { id: 'MB-09', component: 'CursorUIDemoStage', label: '真实软件界面光标操作演练', category: 'C6', supportsImageSlot: true },
  'MB-10': { id: 'MB-10', component: 'ParamCurveSimulator', label: '参数滑块与同源数学双曲线', category: 'C4', supportsImageSlot: true },
  'MB-11': { id: 'MB-11', component: 'AnatomyXrayStage', label: '工业级3D解剖透视与热区', category: 'C4', supportsImageSlot: true },
  'MB-12': { id: 'MB-12', component: 'ConstellationHubMap', label: '中心枢纽与多节点关联回路', category: 'C4', supportsImageSlot: false },
  'MB-13': { id: 'MB-13', component: 'NarrativeDataCharts', label: '滚动大数字、红线仪表与图表', category: 'C5', supportsImageSlot: false },
  'MB-14': { id: 'MB-14', component: 'SpatialPanCanvas', label: '多站点画布横移巡游', category: 'C6', supportsImageSlot: true },
  'MB-15': { id: 'MB-15', component: 'StepTimelineRail', label: '步骤轴与安全锁步进度', category: 'C6', supportsImageSlot: false },
  'MB-16': { id: 'MB-16', component: 'CodeFocusWindow', label: '代码/指令3-5行聚光追踪', category: 'C6', supportsImageSlot: false },
  'MB-17': { id: 'MB-17', component: 'BoardSketchCanvas', label: '四风格手绘板书推导画布', category: 'C7', supportsImageSlot: true },
  'MB-18': { id: 'MB-18', component: 'MarkerHighlightOverlay', label: '荧光笔扫亮与红圈批注', category: 'C7', supportsImageSlot: true },
  'MB-19': { id: 'MB-19', component: 'ChecklistSummaryCard', label: '打勾自查口诀、金句与思考题', category: 'C8', supportsImageSlot: false },
  'MB-20': { id: 'MB-20', component: 'GlobalChromeAndAvatar', label: '全局进度条、字幕安全带与真伴讲层', category: 'C8', supportsImageSlot: true }
};

const COMPONENT_TO_BLOCK = new Map<string, BaseBlockId>(
  Object.values(BASE_MOTION_BLOCKS).map((b) => [b.component.toLowerCase(), b.id])
);

/** 108 张配方卡（RC-001..RC-108）到 20 块铁打基础积木的确定性映射 */
export function resolveRecipeBlockId(recipeId?: string | null): BaseBlockId | null {
  const m = String(recipeId || '').trim().toUpperCase().match(/^RC-(\d{3})$/);
  if (!m) return null;
  const n = Number(m[1]);
  if (n < 1 || n > 108) return null;
  const exact: Record<number, BaseBlockId> = {
    1: 'MB-02', 2: 'MB-06', 3: 'MB-01', 4: 'MB-18', 5: 'MB-07', 6: 'MB-02', 7: 'MB-01',
    8: 'MB-13', 9: 'MB-11', 10: 'MB-15', 11: 'MB-04', 12: 'MB-07', 13: 'MB-02', 14: 'MB-15',
    15: 'MB-02', 16: 'MB-02', 17: 'MB-04', 18: 'MB-03', 19: 'MB-02', 20: 'MB-05', 21: 'MB-02',
    22: 'MB-02', 23: 'MB-18', 24: 'MB-07', 25: 'MB-02', 26: 'MB-16', 27: 'MB-06', 28: 'MB-03',
    29: 'MB-06', 30: 'MB-07', 31: 'MB-07', 32: 'MB-08', 33: 'MB-06', 34: 'MB-10', 35: 'MB-06',
    36: 'MB-06', 37: 'MB-06', 38: 'MB-18', 39: 'MB-07', 40: 'MB-06', 41: 'MB-08', 42: 'MB-06',
    43: 'MB-18', 44: 'MB-06',
    45: 'MB-11', 46: 'MB-11', 47: 'MB-11', 48: 'MB-11', 49: 'MB-10', 50: 'MB-10', 51: 'MB-11',
    52: 'MB-12', 53: 'MB-11', 54: 'MB-10', 55: 'MB-12', 56: 'MB-11', 57: 'MB-10', 58: 'MB-10',
    59: 'MB-11', 60: 'MB-10',
    61: 'MB-13', 62: 'MB-13', 63: 'MB-13', 64: 'MB-13', 65: 'MB-13', 66: 'MB-13', 67: 'MB-13',
    68: 'MB-13', 69: 'MB-13', 70: 'MB-13', 71: 'MB-13', 72: 'MB-13',
    73: 'MB-15', 74: 'MB-14', 75: 'MB-14', 76: 'MB-15', 77: 'MB-09', 78: 'MB-09', 79: 'MB-16',
    80: 'MB-14', 81: 'MB-15', 82: 'MB-15', 83: 'MB-15', 84: 'MB-16', 85: 'MB-03', 86: 'MB-02',
    87: 'MB-17', 88: 'MB-17', 89: 'MB-17', 90: 'MB-17', 91: 'MB-18', 92: 'MB-17', 93: 'MB-17',
    94: 'MB-17', 95: 'MB-17', 96: 'MB-17', 97: 'MB-18', 98: 'MB-19',
    99: 'MB-19', 100: 'MB-12', 101: 'MB-19', 102: 'MB-19', 103: 'MB-19', 104: 'MB-18',
    105: 'MB-19', 106: 'MB-19', 107: 'MB-19', 108: 'MB-01'
  };
  return exact[n] || 'MB-06';
}

export function resolveShotBlockId(shot: MicrocourseShot): BaseBlockId {
  const mr = shot.motionRecipe || ({} as MicrocourseMotionRecipe);
  const explicitBlock = String(mr.blockId || '').trim().toUpperCase() as BaseBlockId;
  if (explicitBlock && explicitBlock in BASE_MOTION_BLOCKS) return explicitBlock;

  const compLower = String(mr.component || '').trim().toLowerCase();
  if (COMPONENT_TO_BLOCK.has(compLower)) return COMPONENT_TO_BLOCK.get(compLower)!;

  const byRecipe = resolveRecipeBlockId(mr.recipeId);
  if (byRecipe) return byRecipe;

  if (shot.visualParadigm === 'V4') return 'MB-17';
  if (shot.visualParadigm === 'V2') return 'MB-11';
  if (shot.visualParadigm === 'V3') return 'MB-10';
  if (/checklist|summary|口诀|总结/i.test(`${compLower} ${shot.stage}`)) return 'MB-19';
  if (/split|compare|versus|对比/i.test(`${compLower} ${mr.enter || ''}`)) return 'MB-02';
  if (/zoom|loupe|放大/i.test(`${compLower} ${mr.enter || ''}`)) return 'MB-07';
  if (/timeline|step|rail|流程|步骤/i.test(`${compLower} ${shot.screenText}`)) return 'MB-15';
  if (/chart|counter|metric|kpi|数据|仪表/i.test(`${compLower} ${mr.enter || ''}`)) return 'MB-13';
  if (/code|terminal|代码/i.test(`${compLower} ${shot.screenText}`)) return 'MB-16';
  return 'MB-06';
}

export interface TeacherAssetSpec {
  assetId: string;
  file: string;
  description?: string;
  fallbackIfMissing?: string;
}

export interface AssetPromptSpec {
  kind: 'image_base' | 'image_edit_pair' | 'image_to_video';
  aspectRatio?: string;
  prompt: string;
  negativeConstraints?: string;
  refAssetId?: string;
  durationSec?: number;
}

export interface MicrocourseMotionRecipe {
  recipeId?: string;
  blockId?: string;
  category?: string;
  component: string;
  enter: string;
  transitionOut: string;
  cameraOrLayout?: string;
}

export interface MicrocourseVisualBeat {
  atSec: number;
  triggerWord?: string;
  action: string;
  detail: string;
}

export interface MicrocourseSfxEvent {
  atSec: number;
  atWord?: string;
  type: string;
}

export interface MicrocourseShot {
  shotId: string;
  stage: string;
  durationSec: number;
  visualParadigm: VisualParadigm;
  boardStyle?: BoardStyle;
  narration: string;
  screenText: string;
  visualTransformation?: string;
  visualSubject?: string;
  laymanMetaphor?: string;
  directorNote?: string;
  sceneFile?: string;
  teacherAsset?: {
    assetId?: string;
    file: string;
    focusRegion: string;
    usage?: string;
  } | null;
  assetPromptSpec?: AssetPromptSpec | AssetPromptSpec[] | null;
  motionRecipe: MicrocourseMotionRecipe;
  visualBeats: MicrocourseVisualBeat[];
  audio: {
    bgmMood: string;
    sfx: MicrocourseSfxEvent[];
  };
  avatarMode?: AvatarMode;
  renderCacheGroup?: string;
}

export interface InteractiveCompanionControl {
  name: string;
  min: number;
  max: number;
  unit?: string;
  default: number;
  step?: number;
}

export interface InteractiveCompanionSpec {
  enabled: boolean;
  title?: string;
  engine?: string;
  controls?: InteractiveCompanionControl[];
  liveOutputs?: string[];
}

export interface MicrocourseStoryboard {
  schemaVersion?: string;
  courseMeta: {
    courseName: string;
    majorName?: string;
    unitName?: string;
    topic: string;
    mode: MicrocourseMode;
    sourceLessonRef?: string;
    targetDurationSec?: number;
    visualTheme?: string;
    semanticColors?: {
      primary?: string;
      alert?: string;
      safe?: string;
      amber?: string;
      surface?: string;
    };
    teacherAssetsRequired?: TeacherAssetSpec[];
    oldCourseUpgradeNotes?: string[];
  };
  interactiveCompanion?: InteractiveCompanionSpec;
  shots: MicrocourseShot[];
}

export interface ExtractedLessonAsset {
  index: number;
  fileName: string;
  relativePath: string;
  sourceDoc: string;
  sectionTitle: string;
  contextSnippet: string;
  mimeType: string;
  sizeBytes: number;
}

export interface LessonMediaExtractionResult {
  ok: boolean;
  sourceFile: string;
  sectionQuery?: string;
  totalEmbeddedImages: number;
  matchedCount: number;
  extracted: ExtractedLessonAsset[];
  manifestFileName?: string;
  missingNotice?: string;
  warnings: string[];
}

export interface ResolvedShotMedia {
  shotId: string;
  layer: 'L1_teacher_original' | 'L2_seedream_generated' | 'L3_seedance_video' | 'pure_code_schematic';
  localPath?: string;
  webPath?: string;
  fallbackReason?: string;
  provider?: string;
  model?: string;
}

export interface DomOverlapIssue {
  shotId: string;
  atSec: number;
  kind: 'OUT_OF_BOUNDS' | 'OVERLAP';
  detail: string;
}

export interface Mp4PixelQaReport {
  sampledFrames: number;
  blackFrameCount: number;
  sceneCuts: Array<{ atSec: number; diff: number }>;
  longFreezes: Array<{ startSec: number; endSec: number; durationSec: number }>;
  passed: boolean;
}

export interface MicrocourseRenderOptions {
  repoRoot: string;
  projectDir: string;
  storyboardFileName: string;
  outputMp4Name?: string;
  shotIds?: string[];
  fps?: number;
  width?: number;
  height?: number;
  voice?: string;
  realisticBoost?: boolean;
  generateInteractiveCompanion?: boolean;
  requireCustomScenes?: boolean;
  maxParallelSegments?: number;
  skipAudioTts?: boolean;
  mediaFetchImpl?: typeof fetch;
}

export interface MicrocourseRenderReport {
  ok: boolean;
  error?: string;
  mode?: MicrocourseMode;
  courseName?: string;
  topic?: string;
  storyboardGate?: {
    passed: boolean;
    passedGates: number;
    totalGates: number;
    reworkShotIds: Array<{ shotId: string; reasons: string[] }>;
    rawOutput?: string;
  };
  realisticBoostEnabled: boolean;
  mediaResolution: ResolvedShotMedia[];
  renderedShots: Array<{
    shotId: string;
    blockId: BaseBlockId;
    recipeId?: string;
    sceneSource: 'custom_scene' | 'fallback_block';
    sceneFile?: string;
    plannedDurationSec?: number;
    voiceDurationSec?: number;
    durationSec: number;
    segmentFile: string;
    cacheHit: boolean;
  }>;
  outputs: {
    mp4FileName?: string;
    mp4SizeBytes?: number;
    dryAudioFileName?: string;
    interactiveCompanionFileName?: string;
    qaSheetFileNames: string[];
    renderReportFileName?: string;
  };
  qa: {
    domOverlapIssues: DomOverlapIssue[];
    consoleErrors: string[];
    mp4PixelQa?: Mp4PixelQaReport;
    bt709Verified?: boolean;
    durationSec?: number;
  };
  warnings: string[];
}
