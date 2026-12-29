import type { KbWikiPageType, OntologyVerificationStatus } from '@teachcub/shared';

// ============================================================================
// Built-in Unified Read-Only Campus Ontology KB Seed (Shandong Polytechnic Univ.)
// Single unified KB card (`山科职本专业本体知识库`), scoped internally by major
// across National Standards + Campus Governance + 5 First-Batch Majors.
// ============================================================================

export interface SeedKbFolder {
  path: string;
  name: string;
  parentPath: string;
}

export interface SeedKbDoc {
  key: string;
  name: string;
  folderPath: string;
  tags: string[];
  content: string;
}

export interface SeedKbWiki {
  slug: string;
  title: string;
  pageType: KbWikiPageType;
  folder: string;
  sourceDocKeys: string[];
  linkedSlugs: string[];
  content: string;
}

export interface SeedOntologyEntity {
  entityKey: string;
  entityType: string;
  name: string;
  aliases: string[];
  summary: string;
  properties: Record<string, unknown>;
  verificationStatus: OntologyVerificationStatus;
  sourceDocKeys: string[];
  confidence: number;
}

export interface SeedOntologyRelation {
  fromEntityKey: string;
  relType: string;
  toEntityKey: string;
  label: string;
  verificationStatus: OntologyVerificationStatus;
  evidenceDocKey: string;
  properties?: Record<string, unknown>;
}

export interface SeedOntologyProposal {
  idSuffix: string;
  sourceTrack: 'structured' | 'document';
  actionType: 'update_entity' | 'create_entity';
  targetEntityKey: string;
  targetName: string;
  reason: string;
  diffSummary: string;
  beforeData: Record<string, unknown> | null;
  afterData: Record<string, unknown>;
  evidenceDocKey: string;
}

export interface BuiltinOntologyKbSeed {
  idPrefix: string;
  name: string;
  description: string;
  visibility: 'campus_shared' | 'major_shared';
  deptCode?: string;
  deptName?: string;
  majorCode?: string;
  majorName?: string;
  folders: SeedKbFolder[];
  docs: SeedKbDoc[];
  wikis: SeedKbWiki[];
  entities: SeedOntologyEntity[];
  relations: SeedOntologyRelation[];
  proposals: SeedOntologyProposal[];
}

export const SHANKE_FIVE_MAJORS_ORG_SEED: Array<{
  deptCode: string;
  deptName: string;
  sortOrder: number;
  majors: Array<{ code: string; name: string }>;
}> = [
  {
    deptCode: 'D01',
    deptName: '服装与纺织学院',
    sortOrder: 1,
    majors: [{ code: '280402', name: '服装工程技术' }]
  },
  {
    deptCode: 'D03',
    deptName: '机电与机器人学院',
    sortOrder: 3,
    majors: [
      { code: '260304', name: '机器人技术' },
      { code: '260101', name: '机械设计制造及自动化' }
    ]
  },
  {
    deptCode: 'D04',
    deptName: '汽车工程学院',
    sortOrder: 4,
    majors: [{ code: '260702', name: '新能源汽车工程技术' }]
  },
  {
    deptCode: 'D05',
    deptName: '信息工程学院',
    sortOrder: 5,
    majors: [{ code: '310203', name: '软件工程技术' }]
  }
];

export const BUILTIN_ONTOLOGY_KB_SEEDS: BuiltinOntologyKbSeed[] = [
  {
    idPrefix: 'kb_official_campus_ontology_',
    name: '山科职本专业本体知识库',
    description:
      '校级内置只读专业本体中枢：融合国家标准域、校级治理域与专业本体域（首批覆盖服装工程技术、机器人技术、新能源汽车工程技术、软件工程技术、机械设计制造及自动化 5 大职本专业），按所属专业/院系权限自动隔离。',
    visibility: 'campus_shared',
    deptCode: 'D01',
    deptName: '服装与纺织学院',
    majorCode: '280402',
    majorName: '服装工程技术',
    folders: [
      { path: '/国家政策与教学标准', name: '国家政策与教学标准', parentPath: '/' },
      { path: '/校级治理与人培红线', name: '校级治理与人培红线', parentPath: '/' },
      { path: '/行业调研与标杆院校', name: '行业调研与标杆院校', parentPath: '/' },
      { path: '/岗课能力与证书标准', name: '岗课能力与证书标准', parentPath: '/' }
    ],
    docs: [
      {
        key: 'doc_moe_2026_1',
        name: '教职成〔2026〕1号-深化职业教育教学关键要素改革意见.md',
        folderPath: '/国家政策与教学标准',
        tags: ['国家官方', '五大关键要素', '职业本科'],
        content: `# 教育部关于深化职业教育教学关键要素改革的意见（教职成〔2026〕1号）

核心主线：聚焦专业、课程、教材、教师、实习实训五大教学关键要素，推进专业设置与产业需求精准匹配、课程体系与岗位典型工作任务直接对接。

关键要求：
1. 职业本科专业须以高层次技术技能人才培养为目标，强化复杂工程问题解决能力与数字技术应用能力；
2. 核心专业课程需构建「核心工作项目 → 典型工作任务 → 标准工作流程 → 核心职业能力 → 技能点 → 知识点 → 素养点」七要素课程能力图谱；
3. 人才培养方案须基于真实企业调研与行业标准动态修订。`
      },
      {
        key: 'doc_redlines',
        name: '职业本科人才培养方案五大红线与省厅7表规范.md',
        folderPath: '/校级治理与人培红线',
        tags: ['校级规范', '人培红线', '省厅7表'],
        content: `# 职业本科人才培养方案量化红线与省厅导入表规范

## 一、五大硬红线（一票否决）
1. **实践教学学时占比 > 60%**（按有效统计集合 S_eff 计算）；
2. **选修课学时占比 > 10%**；
3. **公共基础课学时占比 > 25%**（全校 17 门公共基础必修课底板锁定）；
4. **专业拓展课程须同时包含必修课与选修课**（省厅无独立专业选修入口）；
5. **总学分、总学时与理论/实践学时保持三维严格守恒**。`
      },
      {
        key: 'doc_osta_catalog',
        name: '教育部2025教学标准与OSTA职业分类大典对照索引.md',
        folderPath: '/国家政策与教学标准',
        tags: ['OSTA大典', '专业目录', '教学标准'],
        content: `# 教育部职业教育专业目录（339职本专业）与 OSTA 职业分类大典索引

- **280402 服装工程技术**：四年制工学学士，主依据 2022 版专业简介（暂无 2025 职本国标），对接服装制版师（6-14-01-01）、服装裁剪工（6-14-01-02）。
- **260304 机器人技术**：依据 2025 版职业本科教学标准，对接工业机器人系统操作员（6-31-01-12）。
- **260702 新能源汽车工程技术**：依据 2025 版职业本科教学标准，对接汽车维修工（4-12-01-01）。
- **310203 软件工程技术**：依据 2025 版职业本科教学标准，对接计算机软件测试员（4-04-05-03）。
- **260101 机械设计制造及自动化**：依据 2025 版职业本科教学标准，对接多工序数控机床操作调整工（6-18-01-10）。`
      },
      {
        key: 'doc_280402_survey',
        name: '服装工程技术(280402)人才需求调研与8校标杆对标摘要.md',
        folderPath: '/行业调研与标杆院校',
        tags: ['280402', '行业调研', '标杆院校'],
        content: `# 服装工程技术（280402）人才需求调研与 8 校标杆对标核心摘要

- **产业底座**：山东拥有规上纺织服装企业 **2,909 家**、国家级产业集群 **22 个**；潍坊规上服装企业 **547 家**，营收 **495.9 亿元**（占全省 15.1%）。
- **省内供给缺口**：山东省 3 所公办本科 2025 年公开服装工程类招生计划合计 **196 人**，全省仅 1 所职业本科开设 280402。
- **8 校标杆对标**：已采集浙江纺织服装、成都轻工、武汉纺织等 8 所标杆高校培养方案原件，形成学分/实践占比/核心课隔离对标矩阵。`
      },
      {
        key: 'doc_280402_jobs',
        name: '表3-2-1与表4-3-1-服装工程技术岗位任务能力课程对应表.md',
        folderPath: '/岗课能力与证书标准',
        tags: ['岗课对接', '能力图谱', '280402'],
        content: `# 服装工程技术（280402）岗位—能力—核心课程对应矩阵

| 核心岗位群 | OSTA 职业编码 | 核心职业能力 | 核心支撑课程（学时 / 实践学时） |
| :--- | :--- | :--- | :--- |
| 智能制版与3D打版工程师 | 6-14-01-01（服装制版师） | 3D虚拟试衣与工业版型修正、CAD智能推板 | 《女装版型设计》（80/52）、《3D服装虚拟仿真与智能制版》（72/52） |
| 数字化服装工艺工程师 | 6-14-01-02（服装裁剪工） | 智能工艺单编制、特种面料工艺参数优化 | 《智能服装工艺设计》（64/42） |
| 智能缝制产线运营工程师 | 4-01-06-02（数字化管理师） | 吊挂产线节拍平衡、RFID与MES追溯调度 | 《服装智能制造与MES系统应用》（64/44） |`
      },
      {
        key: 'doc_280402_cert',
        name: '2022版专业简介与服装制版师四级标准要点.md',
        folderPath: '/岗课能力与证书标准',
        tags: ['2022专业简介', '职业资格', '服装制版师'],
        content: `# 服装工程技术（280402）2022专业简介与证书对接

- 专业代码：**280402**，修业年限：四年，授予工学学士学位；
- 核心证书：**服装制版师（四级/中级工，OSTA 6-14-01-01）**，职业本科应届生在校可直报四级并冲刺三级（高级工）。`
      }
    ],
    wikis: [
      {
        slug: 'major-overview',
        title: '山科职业本科专业本体与五专业建设总览',
        pageType: 'summary',
        folder: '专业概览',
        sourceDocKeys: ['doc_moe_2026_1', 'doc_osta_catalog'],
        linkedSlugs: ['redline-rules', 'major-280402-jobs-courses', 'major-280402-certs'],
        content: `# 山科职业本科专业本体总览

本本体库统一承载 **国家标准域 + 校级治理域 + 专业本体域（21 概念骨架）**，首批上线 5 个职业本科专业。

- 硬红线规约：[[redline-rules|职业本科五大硬红线与省厅 7 表口径]]
- 岗课能力映射：[[major-280402-jobs-courses|服装工程技术岗位—能力—课程谱系]]
- 课证融通标准：[[major-280402-certs|服装制版师四级/三级直报标准]]`
      },
      {
        slug: 'redline-rules',
        title: '职业本科人培五大硬红线与三态锁保护规范',
        pageType: 'concept',
        folder: '校级治理',
        sourceDocKeys: ['doc_redlines'],
        linkedSlugs: ['major-overview'],
        content: `# 职业本科人培五大硬红线

1. 实践学时占比 > 60%（服装 280402 实测 62.6%）；
2. 选修课学时占比 > 10%（实测 13.22%）；
3. 公共基础课学时占比 > 25%（实测 35.82%，17 门公基必修课锁定）；
4. 专业拓展课须同时包含必修与选修；
5. 三态锁（已锁定 / 变动提醒 / 自动联动）保护成熟核心课程不被上游误覆盖。`
      },
      {
        slug: 'major-280402-jobs-courses',
        title: '280402 岗位—能力—课程映射与 7 要素示范',
        pageType: 'synthesis',
        folder: '岗课体系',
        sourceDocKeys: ['doc_280402_jobs', 'doc_280402_survey'],
        linkedSlugs: ['major-overview', 'major-280402-certs'],
        content: `# 280402 岗位—能力—课程映射与 7 要素示范

示范核心课《女装版型设计》（5 学分 / 80 学时，理论 28 + 实践 52）已完成 **5 核心项目 / 19 典型任务 / 171 要素** 拆解，并与 8 所标杆高校形成定量对标。`
      },
      {
        slug: 'major-280402-certs',
        title: '服装制版师（四级/三级）课证融通要点',
        pageType: 'entity',
        folder: '标准与证书',
        sourceDocKeys: ['doc_280402_cert'],
        linkedSlugs: ['major-overview', 'major-280402-jobs-courses'],
        content: `# 服装制版师（四级/三级）课证融通要点

依据 OSTA 编码 \`6-14-01-01\`，在校生通过《女装版型设计》《3D服装虚拟仿真与智能制版》实训模块可无缝衔接四级/三级取证考核。`
      }
    ],
    entities: [
      // National & Campus-Wide Standards (majorCode: '' -> visible to all authenticated campus users)
      {
        entityKey: 'policy:moe-2026-1',
        entityType: '政策依据',
        name: '教育部2026年1号文（五大教学关键要素改革）',
        aliases: ['教职成〔2026〕1号', '五大关键要素'],
        summary: '深化职业教育专业、课程、教材、教师、实习实训五大关键要素改革的顶层纲领文件。',
        properties: { majorCode: '', docNumber: '教职成〔2026〕1号', domain: '国家标准域' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_moe_2026_1'],
        confidence: 1.0
      },
      {
        entityKey: 'rule:bk-five-redlines',
        entityType: '硬红线规则',
        name: '职业本科人培五大硬红线',
        aliases: ['实践>60%', '职本红线'],
        summary: '实践>60%、选修>10%、公共基础>25%、拓展课双性质、总学分学时三维守恒。',
        properties: { majorCode: '', practiceMin: '>60%', electiveMin: '>10%', publicBaseMin: '>25%', domain: '校级治理域' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_redlines'],
        confidence: 1.0
      },
      {
        entityKey: 'std:moe-bk-catalog-2026',
        entityType: '国家标准',
        name: '教育部职业教育专业目录（339职本专业）',
        aliases: ['职本专业目录', '2025教学标准体系'],
        summary: '涵盖 339 个职业本科专业及 64 项 2025 版国家教学标准与 90 份 2022 版专业简介。',
        properties: { majorCode: '', totalMajors: 339, domain: '国家标准域' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_osta_catalog'],
        confidence: 1.0
      },
      // 280402 Clothing Engineering Technology Entities (majorCode: '280402' -> strictly isolated per major!)
      {
        entityKey: 'major:280402',
        entityType: '专业',
        name: '服装工程技术（280402）',
        aliases: ['280402', '服装职本'],
        summary: '四年制职业本科专业，工学学士，实践学时占比 62.6%，覆盖 63 门课程与 8 校标杆对标。',
        properties: { majorCode: '280402', code: '280402', degree: '工学学士', years: 4, practiceRatio: '62.6%' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_280402_cert', 'doc_280402_survey'],
        confidence: 1.0
      },
      {
        entityKey: 'job:280402-smart-pattern',
        entityType: '岗位',
        name: '智能制版与3D打版工程师',
        aliases: ['服装制版师', '3D打版师'],
        summary: '负责 3D 虚拟试衣、工业版型数字化修正与 CAD 智能推板的核心岗位。',
        properties: { majorCode: '280402', ostaCode: '6-14-01-01' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_280402_jobs'],
        confidence: 0.98
      },
      {
        entityKey: 'ability:280402-3d-fitting',
        entityType: '职业能力',
        name: '3D虚拟试衣与工业版型修正能力',
        aliases: ['三维打版能力'],
        summary: '能运用 CLO3D/Style3D 完成虚拟样衣压力分析、版型参数修正并输出生产样板。',
        properties: { majorCode: '280402', level: '职业本科高阶技术技能' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_280402_jobs'],
        confidence: 0.97
      },
      {
        entityKey: 'course:280402-womenswear-pattern',
        entityType: '课程',
        name: '女装版型设计',
        aliases: ['女装结构设计'],
        summary: '专业核心课（5学分/80学时，理论28+实践52），已完成 5 项目 / 19 任务 / 171 要素拆解。',
        properties: { majorCode: '280402', totalHours: 80, practiceHours: 52, credits: 5, hasSevenElements: true },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_280402_jobs'],
        confidence: 1.0
      },
      {
        entityKey: 'course:280402-3d-pattern',
        entityType: '课程',
        name: '3D服装虚拟仿真与智能制版',
        aliases: ['3D智能打版'],
        summary: '专业核心课（72学时，实践52学时，占比72.2%），直接对接服装制版师取证与企业打版岗位。',
        properties: { majorCode: '280402', totalHours: 72, practiceHours: 52, credits: 4.5 },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_280402_jobs'],
        confidence: 1.0
      },
      {
        entityKey: 'cert:osta-6-14-01-01',
        entityType: '证书标准',
        name: '服装制版师（四级/三级）',
        aliases: ['6-14-01-01', '制版师证书'],
        summary: 'OSTA 国家职业技能标准，职业本科应届生可直报四级并冲刺三级高级工。',
        properties: { majorCode: '280402', ostaCode: '6-14-01-01', level: '四级/中级工 -> 三级/高级工' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_280402_cert'],
        confidence: 1.0
      },
      {
        entityKey: 'course:280402-legacy-sketch',
        entityType: '课程',
        name: '传统手工服装画技法（旧版）',
        aliases: ['传统手绘表现'],
        summary: '2024 旧版方案保留课程（48学时），2026 企业调研建议缩减并迭代为 AI 辅助设计。',
        properties: { majorCode: '280402', totalHours: 48, practiceHours: 24 },
        verificationStatus: 'historical',
        sourceDocKeys: ['doc_280402_survey'],
        confidence: 0.9
      },
      // Sample confirmed entities for the other 4 first-batch majors (majorCode scoped)
      {
        entityKey: 'major:260304',
        entityType: '专业',
        name: '机器人技术（260304）',
        aliases: ['260304', '机器人职本'],
        summary: '依据教育部 2025 版职业本科教学标准建设，示范核心课《机器人应用系统集成技术》。',
        properties: { majorCode: '260304', code: '260304', degree: '工学学士', basis: '2025版职本国标' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_osta_catalog'],
        confidence: 1.0
      },
      {
        entityKey: 'major:260702',
        entityType: '专业',
        name: '新能源汽车工程技术（260702）',
        aliases: ['260702', '新能源职本'],
        summary: '依据教育部 2025 版职业本科教学标准建设，示范核心课《新能源汽车动力系统原理与设计》。',
        properties: { majorCode: '260702', code: '260702', degree: '工学学士', basis: '2025版职本国标' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_osta_catalog'],
        confidence: 1.0
      },
      {
        entityKey: 'major:310203',
        entityType: '专业',
        name: '软件工程技术（310203）',
        aliases: ['310203', '软件职本'],
        summary: '依据教育部 2025 版职业本科教学标准建设，示范核心课《软件体系结构与架构技术》。',
        properties: { majorCode: '310203', code: '310203', degree: '工学学士', basis: '2025版职本国标' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_osta_catalog'],
        confidence: 1.0
      },
      {
        entityKey: 'major:260101',
        entityType: '专业',
        name: '机械设计制造及自动化（260101）',
        aliases: ['260101', '机械职本'],
        summary: '依据教育部 2025 版职业本科教学标准建设，示范核心课《数字化制造技术》。',
        properties: { majorCode: '260101', code: '260101', degree: '工学学士', basis: '2025版职本国标' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_osta_catalog'],
        confidence: 1.0
      }
    ],
    relations: [
      {
        fromEntityKey: 'major:280402',
        relType: 'follows_rule',
        toEntityKey: 'rule:bk-five-redlines',
        label: '遵循红线',
        verificationStatus: 'confirmed',
        evidenceDocKey: 'doc_redlines'
      },
      {
        fromEntityKey: 'major:280402',
        relType: 'targets_job',
        toEntityKey: 'job:280402-smart-pattern',
        label: '面向岗位',
        verificationStatus: 'confirmed',
        evidenceDocKey: 'doc_280402_jobs'
      },
      {
        fromEntityKey: 'job:280402-smart-pattern',
        relType: 'requires_ability',
        toEntityKey: 'ability:280402-3d-fitting',
        label: '要求能力',
        verificationStatus: 'confirmed',
        evidenceDocKey: 'doc_280402_jobs'
      },
      {
        fromEntityKey: 'course:280402-womenswear-pattern',
        relType: 'supports_ability',
        toEntityKey: 'ability:280402-3d-fitting',
        label: '支撑能力',
        verificationStatus: 'confirmed',
        evidenceDocKey: 'doc_280402_jobs'
      },
      {
        fromEntityKey: 'course:280402-3d-pattern',
        relType: 'supports_ability',
        toEntityKey: 'ability:280402-3d-fitting',
        label: '支撑能力',
        verificationStatus: 'confirmed',
        evidenceDocKey: 'doc_280402_jobs'
      },
      {
        fromEntityKey: 'course:280402-3d-pattern',
        relType: 'maps_cert',
        toEntityKey: 'cert:osta-6-14-01-01',
        label: '课证融通',
        verificationStatus: 'confirmed',
        evidenceDocKey: 'doc_280402_cert'
      }
    ],
    proposals: [
      {
        idSuffix: 'prop_280402_ai_design',
        sourceTrack: 'document',
        actionType: 'update_entity',
        targetEntityKey: 'course:280402-3d-pattern',
        targetName: '3D服装虚拟仿真与智能制版',
        reason: '2026 企业调研报告增量抽取检测到课程学时扩充与 AI 辅助试衣模块合入，涉及修改已确认核心课学时，自动进入待审核队列。',
        diffSummary: '总学时 72 → 80（实践学时 52 → 60，实践占比提升至 75%），新增生成式 AI 版型灵感模块。',
        beforeData: {
          name: '3D服装虚拟仿真与智能制版',
          summary: '专业核心课（72学时，实践52学时，占比72.2%），直接对接服装制版师取证与企业打版岗位。',
          properties: { majorCode: '280402', totalHours: 72, practiceHours: 52, credits: 4.5 }
        },
        afterData: {
          name: '3D服装虚拟仿真与智能制版',
          summary: '专业核心课（80学时，实践60学时，占比75.0%），新增 AI 版型生成与虚拟压力仿真模块，对接服装制版师取证。',
          properties: { majorCode: '280402', totalHours: 80, practiceHours: 60, credits: 5, includesAiDesign: true }
        },
        evidenceDocKey: 'doc_280402_survey'
      },
      {
        idSuffix: 'prop_280402_policy_98',
        sourceTrack: 'document',
        actionType: 'create_entity',
        targetEntityKey: 'policy:miit-2026-98',
        targetName: '工信部联消费〔2026〕98号（纺织服装数智化专项）',
        reason: '新上传行业调研证据摘要中抽取到专项政策文号，因涉及专业上位政策依据，提交专业负责人/管理员确认入图。',
        diffSummary: '新增政策实体「工信部联消费〔2026〕98号」，并建立与专业 280402 的政策支撑关系。',
        beforeData: null,
        afterData: {
          entityType: '政策依据',
          name: '工信部联消费〔2026〕98号（纺织服装数智化专项）',
          aliases: ['2026年98号文'],
          summary: '推动 3D 虚拟试衣、智能吊挂与 MES 产线深度融合的行业专项政策文件。',
          properties: { majorCode: '280402', docNumber: '工信部联消费〔2026〕98号', issuer: '工业和信息化部等部门' },
          verificationStatus: 'confirmed',
          confidence: 0.94
        },
        evidenceDocKey: 'doc_280402_survey'
      }
    ]
  }
];
