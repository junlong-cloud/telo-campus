# 02｜分镜规格单 Schema、双形态节奏模板与截图标注修改协议

---

## 一、双形态时长与阶段配比模板

### 1. 完整单节微课（`mode: "full_microcourse"`，总时长 300–600 秒 / 5–10 分钟）
- 必须严格按以下 **4 个教学段** 依次排布，且每段占比落入容许区间：
  1. `任务导入`：**10%–18%**（约 35–90 秒；2–4 镜）——前 15 秒必抛真实生产/穿着/工位痛点或反直觉对比，严禁开场念章节目录；
  2. `知识讲解`：**30%–45%**（约 110–240 秒；5–9 镜）——剥洋葱式渐进展开，每拍只讲一个变量或因果；必须包含至少 **1 段 `V2` 3D 透视拆解或 `V3` 参数因果高光**；
  3. `技能实操`：**30%–45%**（约 110–240 秒；5–9 镜）——遵循「整体全貌 → 老师标准图纸局部放大与参数标注 → 规范步骤 + 红绿正误对比」；
  4. `小总结`：**8%–16%**（约 30–75 秒；2–3 镜）——收拢为 3 条可执行自查口诀、自然带出一句工艺精度/安全红线标准，并留 1 道课后思考或衔接下节任务。

### 2. 错题 / 单知识点快讲（`mode: "quick_explainer"`，总时长 60–300 秒 / 1–5 分钟）
- 不套完整四段，严格按 **3 个轻量阶段** 依次排布：
  1. `抛题抓错因`：**12%–25%**（1–2 镜）——直接亮题/亮典型错例，红笔圈出高频踩坑点；
  2. `逐步破题`：**55%–75%**（3–8 镜）——优先使用 `V4` 沉浸式板书或 `V1` 图纸标注，一步一显讲透关键拐点；
  3. `口诀与变式`：**12%–25%**（1–2 镜）——浓缩成一句话防错口诀 + 1 道变式巩固提醒。

### 3. 口播语速与单镜时长校准法则
- 真实中文教师配音（`edge-tts` 自然偏轻快语速）约为 **4.0–4.5 字/秒**；底座已采用「先音后画」主时钟，会自动裁剪静音并将镜头锁死为 `真实语长 + 0.42s 呼吸留白`，规划 `durationSec` 时按 **4.0–4.5 字/秒** 预估最贴合成片；
- 考虑镜头切换停顿、3D 演示留白和重点强调停顿，允许单镜有效语速落于 **2.2–4.8 字/秒**；
- 推荐单镜时长：**8–26 秒**；若某镜演示复杂原理达到 18–26 秒，内部必须拆出 **3–5 个 `visualBeats`**，保证任意相邻视觉变化间隔 **≤ 6 秒**。

---

## 二、`storyboard.json` 完整 Schema 规范

下游渲染引擎（`Remotion` / `lemo-opuscar` / `Three.js` / 交互动态课件）直接消费该 JSON，所有顶级字段与单镜字段均为契约字段：

```json
{
  "schemaVersion": "1.0",
  "courseMeta": {
    "courseName": "课程名称（原文）",
    "majorName": "所属专业与代码",
    "unitName": "所属项目/任务/知识点",
    "topic": "本节微课聚焦的单一重难点主题",
    "mode": "full_microcourse | quick_explainer",
    "sourceLessonRef": "老课来源说明（如教师教案/旧PPT文件名，新建填自建）",
    "targetDurationSec": 360,
    "visualTheme": "cinema-fullbleed-dark",
    "semanticColors": {
      "primary": "#FF926C",
      "alert": "#FF5252",
      "safe": "#34D399",
      "amber": "#F59E0B",
      "surface": "#0B0E13"
    },
    "teacherAssetsRequired": [
      {
        "assetId": "TA-01",
        "file": "assets/teacher/标准上衣后片纸样.png",
        "description": "教师标准纸样（含后背宽与袖窿弧线），保持精度不重绘",
        "fallbackIfMissing": "提示教师上传前暂用带明确“待替换标准纸样”水印的几何占位图"
      }
    ],
    "oldCourseUpgradeNotes": [
      "老课痛点1 → 新做升级动作1"
    ]
  },
  "interactiveCompanion": {
    "enabled": true,
    "title": "配套课堂交互动态课件标题（由 V3 镜头同源派生）",
    "engine": "gsap+threejs",
    "controls": [
      { "name": "参数名称", "min": 0, "max": 6, "unit": "cm", "default": 2 }
    ],
    "liveOutputs": ["实时联动展示的视觉或数值反馈"]
  },
  "shots": [
    {
      "shotId": "S01",
      "stage": "任务导入 | 知识讲解 | 技能实操 | 小总结 | 抛题抓错因 | 逐步破题 | 口诀与变式",
      "durationSec": 16,
      "visualParadigm": "V1 | V2 | V3 | V4 | V5",
      "boardStyle": "仅 V4 必填：chalkboard | whiteboard | sketchnote | blueprint",
      "narration": "口播逐字稿（自然教学口语，不用书面八股文）",
      "screenText": "屏幕精简视觉主文案（<=35 汉字，禁止抄口播全文）",
      "teacherAsset": {
        "assetId": "TA-01",
        "file": "assets/teacher/标准上衣后片纸样.png",
        "focusRegion": "后袖窿与后背宽区间",
        "usage": "full_annotated | split_left_reference | magnifier_inset"
      },
      "motionRecipe": {
        "recipeId": "RC-009",
        "component": "具体积木组件名（对应 07 索引）",
        "enter": "动效词典枚举值",
        "transitionOut": "转场词典枚举值",
        "cameraOrLayout": "电影无界镜头语言（如 1920×1080 全屏暗夜画布零卡片；满屏实景缓推至破口，1.5px 细引线伸入右上暗空；或多工位一镜到底横向长廊+180°拖影；或三座无边框数字碑亮度轮换+全宽光谱游标尺。严禁写圆角白卡片/纵向多卡列表）"
      },
      "visualBeats": [
        {
          "atSec": 0.5,
          "triggerWord": "对应口播触发关键词",
          "action": "镜内动作词典枚举值",
          "detail": "具体视觉变化描述（坐标方向、颜色变化、数值读数）"
        }
      ],
      "audio": {
        "bgmMood": "BGM 情绪枚举值",
        "sfx": [
          { "atSec": 4.2, "atWord": "触发词", "type": "音效词典枚举值" }
        ]
      },
      "avatarMode": "full_center | pip_bottom_right | split_left_32 | hidden",
      "renderCacheGroup": "seg_01_intro"
    }
  ]
}
```

> 注：`teacherAsset` 仅在用到教师标准素材的镜头填写（其他镜头可为 `null`）；但在整个分镜单中，只要 `teacherAssetsRequired` 非空，每一份声明的 `assetId` 都必须在至少 1 个镜头中被真实引用，防止漏用。

---

## 三、老课新做诊断切粒规则

接到老师一份 45–90 分钟旧教案或超长旧 PPT 时，按以下 4 步诊断并定微课边界：
1. **抓“最耗课堂时间、学生最抽象”的那 1 个卡点**：例如教案“教学反思”里明确写出的讲解偏长、参数难理解、学生易错环节，不要贪大把整章塞进 6 分钟。
2. **筛掉“念定义”段**：把教材定义、发展史、大段概念说明压缩进课前预习文字或 15 秒一图带过，把 80% 篇幅留给**机理拆解（为什么）与规范操作（怎么做）**。
3. **强制识别教师原图锚点**：扫描原教案/旧 PPT 里的标准图纸、表格公式、实拍工位照，明确列入 `teacherAssetsRequired`，告诉老师只需补传哪 2–3 张高清原图即可“上传即用”。
4. **判断同源动态课件机会**：只要本节含“参数变化引起状态/结果改变”的知识点，就在 `interactiveCompanion` 顺手定义 1 页可调滑块的交互课件，让老师一份素材同时拿到“微课视频 + 课堂互动教具”。

---

## 四、截图标注 / 对话局部修改协议

当视频渲染出预览后，教师在播放器暂停并提交修改请求：
- **标准输入上下文**：`{ shotId, timestampSec, annotatedImagePath, teacherComment, currentShotJson }`。
- **最小改动铁律**：
  1. 严禁因局部修改重写整份 `storyboard.json` 或改动无关镜头；
  2. 默认**锁定 `durationSec` 与 `narration` 不变**（除非老师明确要求改台词或加减讲解时间），保证前后镜头时间轴和已锁定的教师声纹配音零错位；
  3. 仅修改目标镜头的 `visualBeats`、`screenText`、`motionRecipe` 或 `teacherAsset.focusRegion`；
  4. 修改后重跑单镜校验与单镜重渲，并自动抓取 `timestampSec` 处新帧进行视觉核查（确认原标注红框处的遮挡、偏移、字号、箭头方向已按要求改对），通过后再无缝拼接回主 MP4。
