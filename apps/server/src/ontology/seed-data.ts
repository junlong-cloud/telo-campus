import type { KbWikiPageType, OntologyVerificationStatus } from '@teachcub/shared';

// ============================================================================
// Built-in Higher-Ed Read-Only Ontology Seed Data (Shandong Polytechnic Univ.)
// 1) Campus-Wide Public Base (National Vocational-Bachelor Policies / Catalog / OSTA)
// 2) Major-Scoped Ontology KB: 280402 服装工程技术 (strictly major-permission scoped)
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

export const BUILTIN_ONTOLOGY_KB_SEEDS: BuiltinOntologyKbSeed[] = [
  {
    idPrefix: 'kb_official_campus_base_',
    name: '全校公共底座｜国家职本与产教政策本体库',
    description:
      '全校师生只读共享：汇总教育部职业本科专业目录（339专业）、2025教学标准体系、OSTA 职业分类大典（1,687细类）及职业本科人培五大硬红线。',
    visibility: 'campus_shared',
    folders: [
      { path: '/国家政策', name: '国家政策', parentPath: '/' },
      { path: '/专业目录与国标', name: '专业目录与国标', parentPath: '/' },
      { path: '/校级人培红线', name: '校级人培红线', parentPath: '/' }
    ],
    docs: [
      {
        key: 'doc_moe_2026_1',
        name: '教职成〔2026〕1号-深化职业教育教学关键要素改革意见.md',
        folderPath: '/国家政策',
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
        folderPath: '/校级人培红线',
        tags: ['校级规范', '人培红线', '省厅7表'],
        content: `# 职业本科人才培养方案量化红线与省厅导入表规范

## 一、五大硬红线（一票否决）
1. **实践教学学时占比 > 60%**（按有效统计集合 S_eff 计算）；
2. **选修课学时占比 > 10%**；
3. **公共基础课学时占比 > 25%**；
4. **专业拓展课程须同时包含必修与选修**（省厅平台无「专业选修课」独立入口）；
5. **总学时 = 理论学时 + 实践学时**、各学期周学时与总学分三维守恒。

## 二、省厅 7 张导入表（TPL-01 ~ TPL-07）
覆盖专业基本情况、课程设置总表、教学进程安排表、实践教学体系表、职业资格证书对应表、师资与实训条件表，编码遵循 BK 规范并支持零依赖自动核验。`
      },
      {
        key: 'doc_osta_catalog',
        name: '国家职业分类大典(2022)与职本专业目录索引摘要.md',
        folderPath: '/专业目录与国标',
        tags: ['OSTA', '专业目录', '官方底座'],
        content: `# 国家职业教育专业目录与 OSTA 职业大典索引摘要

- 教育部职业教育专业目录覆盖 **339 个职业本科专业**（含工学、管理学、艺术学等学士学位对应关系）；
- 教育部 2022 版职业本科专业简介共 **90 份**，2025 版职业本科专业教学标准共 **64 项**；
- 人社部 OSTA《中华人民共和国职业分类大典（2022年版）》收录 **1,687 个细类职业**、**759 项国家职业技能标准**；
- 凡涉及职业编码与技能等级证书，必须以 OSTA 官方编码核验，严禁编造。`
      }
    ],
    wikis: [
      {
        slug: 'overview-campus-base',
        title: '全校职本公共底座总览',
        pageType: 'summary',
        folder: '概览',
        sourceDocKeys: ['doc_moe_2026_1', 'doc_redlines', 'doc_osta_catalog'],
        linkedSlugs: ['concept-five-redlines', 'concept-seven-elements', 'entity-osta-standard'],
        content: `# 全校职本公共底座总览

本知识库面向全校师生开放（只读），沉淀职业本科专业调研、人才培养方案编制、课程能力图谱与课程标准共用的国家权威政策、专业目录、OSTA 职业编码与校级量化红线。

- 政策依据：[[concept-seven-elements|教育部教职成〔2026〕1号五大关键要素改革]]
- 质量底线：[[concept-five-redlines|职业本科人培五大硬红线与省厅 7 表]]
- 编码准绳：[[entity-osta-standard|OSTA 职业分类大典与 339 职本专业目录]]`
      },
      {
        slug: 'concept-five-redlines',
        title: '职业本科人培五大硬红线',
        pageType: 'concept',
        folder: '规范与红线',
        sourceDocKeys: ['doc_redlines'],
        linkedSlugs: ['overview-campus-base', 'concept-seven-elements'],
        content: `# 职业本科人培五大硬红线

在编制与修订四年制职业本科人才培养方案时，系统校验器强制核查以下五条硬规则：
1. 实践学时占比 **> 60%**；
2. 选修课学时占比 **> 10%**；
3. 公共基础课学时占比 **> 25%**；
4. 专业拓展课程同时含必修与选修；
5. 总学时、理论/实践学时与学分三维平衡。

相关上位改革要求见 [[concept-seven-elements|五大关键要素与七要素能力图谱]]。`
      },
      {
        slug: 'concept-seven-elements',
        title: '五大关键要素与七要素课程能力图谱',
        pageType: 'synthesis',
        folder: '国家政策',
        sourceDocKeys: ['doc_moe_2026_1'],
        linkedSlugs: ['overview-campus-base', 'concept-five-redlines', 'entity-osta-standard'],
        content: `# 五大关键要素与七要素课程能力图谱

依据《教职成〔2026〕1号》，职业本科核心课需按七要素打穿岗课对接链路：
\`核心工作项目 → 典型工作任务 → 标准工作流程 → 核心职业能力 → 技能点 → 知识点 → 素养点\`。

在人培结构约束上需同步满足 [[concept-five-redlines|职业本科五大硬红线]]，职业与证书编码对齐 [[entity-osta-standard|OSTA 职业分类大典]]。`
      },
      {
        slug: 'entity-osta-standard',
        title: 'OSTA 职业分类大典与职本专业目录',
        pageType: 'entity',
        folder: '标准索引',
        sourceDocKeys: ['doc_osta_catalog'],
        linkedSlugs: ['overview-campus-base', 'concept-seven-elements'],
        content: `# OSTA 职业分类大典与职本专业目录

- 339 个职业本科专业目录及学士学位对应表；
- 90 份 2022 版专业简介 + 64 项 2025 版国家教学标准；
- 1,687 个细类职业编码 + 759 项国家职业技能标准。`
      }
    ],
    entities: [
      {
        entityKey: 'policy:moe-2026-1',
        entityType: '政策依据',
        name: '教职成〔2026〕1号（教学关键要素改革）',
        aliases: ['2026年1号文', '五大关键要素意见'],
        summary: '教育部关于深化职业教育教学关键要素改革的指导文件，确立核心课七要素图谱要求。',
        properties: { docNumber: '教职成〔2026〕1号', issuer: '教育部', effectiveYear: 2026 },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_moe_2026_1'],
        confidence: 1.0
      },
      {
        entityKey: 'standard:vb-catalog-339',
        entityType: '国家标准',
        name: '职业教育专业目录（339 职本专业）',
        aliases: ['职本专业目录', '专业目录339'],
        summary: '教育部现行职业本科专业代码、大类归属及学士学位授予门类权威目录。',
        properties: { majorCount: 339, brief2022Count: 90, standard2025Count: 64 },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_osta_catalog'],
        confidence: 1.0
      },
      {
        entityKey: 'standard:osta-2022',
        entityType: '国家标准',
        name: 'OSTA 职业分类大典（2022版）',
        aliases: ['职业分类大典', '1687细类职业'],
        summary: '人社部权威职业编码库（1,687 细类职业）与 759 项国家职业技能标准索引。',
        properties: { occupationCount: 1687, skillStandardCount: 759, source: 'osta.org.cn' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_osta_catalog'],
        confidence: 1.0
      },
      {
        entityKey: 'rule:vb-practice-60',
        entityType: '硬红线规则',
        name: '职业本科实践学时占比 > 60%',
        aliases: ['实践红线60%', '职本学时红线'],
        summary: '四年制职业本科人培方案实践教学学时占总学时必须严格大于 60%，选修 > 10%，公基 > 25%。',
        properties: { practiceMinPct: 60, electiveMinPct: 10, generalMinPct: 25, extensionDualMode: true },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_redlines'],
        confidence: 1.0
      },
      {
        entityKey: 'rule:provincial-7tables',
        entityType: '硬红线规则',
        name: '省厅 7 张职业本科人培导入表（TPL-01~07）',
        aliases: ['省厅7表', '人培导入模板'],
        summary: '山东省职业本科人培平台标准 7 张导入表结构与自动校验规约。',
        properties: { tableCount: 7, validator: 'check_provincial_7tables.py' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_redlines'],
        confidence: 1.0
      }
    ],
    relations: [
      {
        fromEntityKey: 'policy:moe-2026-1',
        relType: 'governs',
        toEntityKey: 'rule:vb-practice-60',
        label: '指导确立',
        verificationStatus: 'confirmed',
        evidenceDocKey: 'doc_moe_2026_1'
      },
      {
        fromEntityKey: 'rule:vb-practice-60',
        relType: 'validated_by',
        toEntityKey: 'rule:provincial-7tables',
        label: '落表核验',
        verificationStatus: 'confirmed',
        evidenceDocKey: 'doc_redlines'
      },
      {
        fromEntityKey: 'standard:vb-catalog-339',
        relType: 'aligns_with',
        toEntityKey: 'standard:osta-2022',
        label: '对接职业编码',
        verificationStatus: 'confirmed',
        evidenceDocKey: 'doc_osta_catalog'
      },
      {
        fromEntityKey: 'policy:moe-2026-1',
        relType: 'references',
        toEntityKey: 'standard:vb-catalog-339',
        label: '依据专业目录',
        verificationStatus: 'confirmed',
        evidenceDocKey: 'doc_osta_catalog'
      }
    ],
    proposals: []
  },
  {
    idPrefix: 'kb_official_major_280402_',
    name: '服装工程技术（280402）专业本体库',
    description:
      '服装工程技术职业本科专属本体知识库（只读）：沉淀 280402 行业调研证据链、岗位群、典型工作任务、职业能力、核心支撑课程与 OSTA 职业技能标准映射。',
    visibility: 'major_shared',
    deptCode: 'D01',
    deptName: '服装与纺织学院',
    majorCode: '280402',
    majorName: '服装工程技术',
    folders: [
      { path: '/行业调研与政策', name: '行业调研与政策', parentPath: '/' },
      { path: '/岗课能力映射', name: '岗课能力映射', parentPath: '/' },
      { path: '/课程与证书标准', name: '课程与证书标准', parentPath: '/' }
    ],
    docs: [
      {
        key: 'doc_280402_survey',
        name: '服装工程技术(280402)人才需求调研核心证据摘要.md',
        folderPath: '/行业调研与政策',
        tags: ['280402', '行业调研', '山东产业'],
        content: `# 服装工程技术（280402）人才需求调研核心证据摘要

- **产业底座**：山东拥有规上纺织服装企业 **2,909 家**、国家级产业集群 **22 个**；潍坊规上服装企业 **547 家**，营收 **495.9 亿元**（占全省 15.1%）。
- **省内供给缺口**：山东省 3 所公办本科 2025 年公开服装工程类招生计划合计 **196 人**，全省仅 1 所职业本科开设 280402，高端智能制版与数智产线工程人才存在结构性缺口。
- **专项政策**：依据《纺织工业数字化转型实施方案》《工信部联消费〔2026〕98号》推动 3D 虚拟试衣、智能吊挂与 MES 产线深度融合。`
      },
      {
        key: 'doc_280402_jobs',
        name: '表3-2-1与表4-3-1-服装工程技术岗位任务能力课程对应表.md',
        folderPath: '/岗课能力映射',
        tags: ['岗课对接', '能力图谱', '表3-2-1'],
        content: `# 服装工程技术（280402）岗位—能力—核心课程对应矩阵

| 核心岗位群 | OSTA 职业编码 | 核心职业能力 | 核心支撑课程（学时 / 实践学时） |
| :--- | :--- | :--- | :--- |
| 智能制版与3D打版工程师 | 6-14-01-01（服装制版师） | 3D虚拟试衣与工业版型修正、CAD智能推板 | 《女装版型设计》（64/44）、《3D服装虚拟仿真与智能制版》（72/52） |
| 数字化服装工艺工程师 | 6-14-01-02（服装裁剪工） | 智能工艺单编制、特种面料工艺参数优化 | 《智能服装工艺设计》（64/42） |
| 智能缝制产线运营工程师 | 4-01-06-02（数字化管理师） | 吊挂产线节拍平衡、RFID与MES追溯调度 | 《服装智能制造与MES系统应用》（64/44） |`
      },
      {
        key: 'doc_280402_cert',
        name: '2022版专业简介与服装制版师四级标准要点.md',
        folderPath: '/课程与证书标准',
        tags: ['2022专业简介', '职业资格', '服装制版师'],
        content: `# 服装工程技术（280402）2022专业简介与证书对接

- 专业代码：**280402**，修业年限：四年，授予工学学士学位；
- 说明：280402 暂无 2025 版职本国家教学标准，主依据教育部 2022 版专业简介并融合地方产业转型需求；
- 核心证书：**服装制版师（四级/中级工，OSTA 6-14-01-01）**，职业本科应届生在校可直报四级并冲刺三级（高级工）。`
      }
    ],
    wikis: [
      {
        slug: 'major-280402-overview',
        title: '服装工程技术（280402）专业知识总览',
        pageType: 'summary',
        folder: '专业概览',
        sourceDocKeys: ['doc_280402_survey', 'doc_280402_cert'],
        linkedSlugs: ['major-280402-jobs-courses', 'major-280402-industry-gap', 'major-280402-certs'],
        content: `# 服装工程技术（280402）专业知识总览

本专业面向山东及潍坊高端纺织服装数智转型，聚焦「智能制版、数字化工艺、智能产线运营」三大技术方向。

- 产业供需证据：[[major-280402-industry-gap|山东与潍坊服装产业及省内本科供给缺口]]
- 岗课能力主线：[[major-280402-jobs-courses|岗位—典型任务—职业能力—核心课程映射]]
- 标准与证书：[[major-280402-certs|2022专业简介与服装制版师四级标准]]`
      },
      {
        slug: 'major-280402-industry-gap',
        title: '山东与潍坊服装产业供需缺口综述',
        pageType: 'comparison',
        folder: '行业调研',
        sourceDocKeys: ['doc_280402_survey'],
        linkedSlugs: ['major-280402-overview', 'major-280402-jobs-courses'],
        content: `# 山东与潍坊服装产业供需缺口综述

山东规上服装企业 2,909 家，潍坊 547 家贡献 495.9 亿元营收；同期省内公办本科同类年招生仅 196 人，支撑本专业职本层次错位培养「懂工艺、会 3D 打版、能调智能产线」的复合工程人才。`
      },
      {
        slug: 'major-280402-jobs-courses',
        title: '280402 岗位—能力—课程映射谱系',
        pageType: 'synthesis',
        folder: '岗课体系',
        sourceDocKeys: ['doc_280402_jobs'],
        linkedSlugs: ['major-280402-overview', 'major-280402-certs', 'major-280402-industry-gap'],
        content: `# 280402 岗位—能力—课程映射谱系

核心课程严格对齐企业岗位群与实践红线（>60%）：
- 智能制版工程师 → 《女装版型设计》《3D服装虚拟仿真与智能制版》
- 数字化工艺工程师 → 《智能服装工艺设计》
- 智能产线运营工程师 → 《服装智能制造与MES系统应用》`
      },
      {
        slug: 'major-280402-certs',
        title: '服装制版师（四级/三级）课证融通要点',
        pageType: 'entity',
        folder: '标准与证书',
        sourceDocKeys: ['doc_280402_cert'],
        linkedSlugs: ['major-280402-overview', 'major-280402-jobs-courses'],
        content: `# 服装制版师（四级/三级）课证融通要点

依据 OSTA 编码 \`6-14-01-01\`，在校生通过《女装版型设计》《3D服装虚拟仿真与智能制版》实训模块可无缝衔接四级/三级取证考核。`
      }
    ],
    entities: [
      {
        entityKey: 'major:280402',
        entityType: '专业',
        name: '服装工程技术（280402）',
        aliases: ['280402', '服装职本'],
        summary: '四年制职业本科专业，工学学士，聚焦智能制版、数字化工艺与智能缝制产线。',
        properties: { code: '280402', degree: '工学学士', years: 4, practiceRatioTarget: '>60%' },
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
        properties: { ostaCode: '6-14-01-01', salaryBand: '8k-15k/月' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_280402_jobs'],
        confidence: 0.98
      },
      {
        entityKey: 'job:280402-smart-line',
        entityType: '岗位',
        name: '智能缝制产线运营工程师',
        aliases: ['产线IE工程师', '服装MES运维'],
        summary: '负责智能吊挂产线节拍平衡、RFID 智能仓储与 MES 质量追溯。',
        properties: { ostaCode: '4-01-06-02', demandTrend: '高增长' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_280402_jobs'],
        confidence: 0.96
      },
      {
        entityKey: 'ability:280402-3d-fitting',
        entityType: '职业能力',
        name: '3D虚拟试衣与工业版型修正能力',
        aliases: ['三维打版能力'],
        summary: '能运用 CLO3D/Style3D 完成虚拟样衣压力分析、版型参数修正并输出生产样板。',
        properties: { level: '职业本科高阶技术技能' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_280402_jobs'],
        confidence: 0.97
      },
      {
        entityKey: 'ability:280402-mes-balance',
        entityType: '职业能力',
        name: '吊挂产线节拍平衡与MES追溯能力',
        aliases: ['产线均衡能力'],
        summary: '能识别瓶颈工位、重排缝制工序并配置 RFID/MES 生产追踪看板。',
        properties: { level: '职业本科复杂工程能力' },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_280402_jobs'],
        confidence: 0.96
      },
      {
        entityKey: 'course:280402-womenswear-pattern',
        entityType: '课程',
        name: '女装版型设计',
        aliases: ['女装结构设计'],
        summary: '专业核心课（64学时，实践44学时，占比68.8%），已建成七要素课程能力图谱。',
        properties: { totalHours: 64, practiceHours: 44, credits: 4, hasSevenElements: true },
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
        properties: { totalHours: 72, practiceHours: 52, credits: 4.5 },
        verificationStatus: 'confirmed',
        sourceDocKeys: ['doc_280402_jobs'],
        confidence: 1.0
      },
      {
        entityKey: 'course:280402-smart-mes',
        entityType: '课程',
        name: '服装智能制造与MES系统应用',
        aliases: ['服装MES应用'],
        summary: '专业核心课（64学时，实践44学时，占比68.8%），覆盖智能吊挂与产线节拍优化。',
        properties: { totalHours: 64, practiceHours: 44, credits: 4 },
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
        properties: { ostaCode: '6-14-01-01', level: '四级/中级工 -> 三级/高级工' },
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
        properties: { totalHours: 48, practiceHours: 24 },
        verificationStatus: 'historical',
        sourceDocKeys: ['doc_280402_survey'],
        confidence: 0.9
      }
    ],
    relations: [
      {
        fromEntityKey: 'major:280402',
        relType: 'targets_job',
        toEntityKey: 'job:280402-smart-pattern',
        label: '面向岗位',
        verificationStatus: 'confirmed',
        evidenceDocKey: 'doc_280402_jobs'
      },
      {
        fromEntityKey: 'major:280402',
        relType: 'targets_job',
        toEntityKey: 'job:280402-smart-line',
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
        fromEntityKey: 'job:280402-smart-line',
        relType: 'requires_ability',
        toEntityKey: 'ability:280402-mes-balance',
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
        fromEntityKey: 'course:280402-smart-mes',
        relType: 'supports_ability',
        toEntityKey: 'ability:280402-mes-balance',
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
          properties: { totalHours: 72, practiceHours: 52, credits: 4.5 }
        },
        afterData: {
          name: '3D服装虚拟仿真与智能制版',
          summary: '专业核心课（80学时，实践60学时，占比75.0%），新增 AI 版型生成与虚拟压力仿真模块，对接服装制版师取证。',
          properties: { totalHours: 80, practiceHours: 60, credits: 5, includesAiDesign: true }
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
          properties: { docNumber: '工信部联消费〔2026〕98号', issuer: '工业和信息化部等部门' },
          verificationStatus: 'confirmed',
          confidence: 0.94
        },
        evidenceDocKey: 'doc_280402_survey'
      }
    ]
  }
];
