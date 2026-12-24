import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import ExcelJS from 'exceljs';
import { createServer } from './app.js';
import { runRoleValidatorScript } from './catalog.js';
import { guardBinaryValidatorInput } from './pi-runtime.js';
import { detectPythonRuntime } from './project-sandbox.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

interface VbCourseRow {
  code: string;
  name: string;
  category: string;
  nature: string;
  electiveType: string;
  includeStats: string;
  credits: number;
  total: number;
  theory: number;
  practice: number;
  terms: string;
  assessment: string;
}

function makeBaselineVbCourses(): VbCourseRow[] {
  // 有效统计集合 S_eff（排除最后 1 门不计统备用任选课）：
  // 9 门课程：100 学分 / 2000 学时；理论 580h，实践 1420h (71.00% > 60%)；
  // 计统选修 220h (11.00% > 10%)；公共基础 520h (26.00% > 25%)；
  // 专业拓展含 1 必修 + 1 计统选修 + 1 不计统备用任选。
  return [
    {
      code: 'BK9999011001',
      name: '思想政治理论课',
      category: '公共基础必修课程',
      nature: '必修',
      electiveType: '',
      includeStats: '',
      credits: 12,
      total: 200,
      theory: 200,
      practice: 0,
      terms: '1;2',
      assessment: '考试'
    },
    {
      code: 'BK9999062001',
      name: '体育与健康综合',
      category: '公共基础必修课程',
      nature: '必修',
      electiveType: '',
      includeStats: '',
      credits: 10,
      total: 200,
      theory: 50,
      practice: 150,
      terms: '1;2;3;4',
      assessment: '考查'
    },
    {
      code: 'BK9999082001',
      name: '大学美育通识',
      category: '公共基础选修课程',
      nature: '选修',
      electiveType: '限选',
      includeStats: '',
      credits: 6,
      total: 120,
      theory: 40,
      practice: 80,
      terms: '2;3',
      assessment: '考查'
    },
    {
      code: 'BK040101012001',
      name: '专业工程制图基础',
      category: '专业基础课程',
      nature: '必修',
      electiveType: '',
      includeStats: '',
      credits: 12,
      total: 200,
      theory: 100,
      practice: 100,
      terms: '1;2',
      assessment: '考试'
    },
    {
      code: 'BK040101022001',
      name: '智能制造核心工艺',
      category: '专业核心课程',
      nature: '必修',
      electiveType: '',
      includeStats: '',
      credits: 20,
      total: 360,
      theory: 120,
      practice: 240,
      terms: '3;4;5',
      assessment: '考试'
    },
    {
      code: 'BK040101032001',
      name: '行业数据应用拓展',
      category: '专业拓展课程',
      nature: '必修',
      electiveType: '',
      includeStats: '',
      credits: 6,
      total: 120,
      theory: 40,
      practice: 80,
      terms: '5',
      assessment: '考查'
    },
    {
      code: 'BK040101032002',
      name: '数智定制方向技术',
      category: '专业拓展课程',
      nature: '选修',
      electiveType: '任选',
      includeStats: '是',
      credits: 5,
      total: 100,
      theory: 30,
      practice: 70,
      terms: '6',
      assessment: '考查'
    },
    {
      code: 'BK040101032003',
      name: '备用方向选修课',
      category: '专业拓展课程',
      nature: '选修',
      electiveType: '任选',
      includeStats: '否',
      credits: 5,
      total: 100,
      theory: 30,
      practice: 70,
      terms: '6',
      assessment: '考查'
    },
    {
      code: 'BK040101053001',
      name: '综合工艺专项实训',
      category: '集中实践',
      nature: '必修',
      electiveType: '',
      includeStats: '',
      credits: 13,
      total: 300,
      theory: 0,
      practice: 300,
      terms: '5;6',
      assessment: '考查'
    },
    {
      code: 'BK040101053002',
      name: '岗位综合实习',
      category: '集中实践',
      nature: '必修',
      electiveType: '',
      includeStats: '',
      credits: 16,
      total: 400,
      theory: 0,
      practice: 400,
      terms: '7;8',
      assessment: '考查'
    }
  ];
}

function renderVbCsv(rows: VbCourseRow[]): string {
  const header = '课程编码,课程名称,课程类别,课程性质,选修课类型,是否计入统计,学分,总学时,理论学时,实践学时,开课学期,考核方式';
  const lines = rows.map((r) =>
    [
      r.code,
      r.name,
      r.category,
      r.nature,
      r.electiveType,
      r.includeStats,
      r.credits,
      r.total,
      r.theory,
      r.practice,
      r.terms,
      r.assessment
    ].join(',')
  );
  return [header, ...lines].join('\n') + '\n';
}

interface ProvincialTableSpec {
  tplId: string;
  fileName: string;
  r1Note: string;
  r2Headers: string[];
  assessColIndex: number; // 1-based
  termStartIndex: number; // 1-based
  rows: Array<Array<string | number>>;
}

async function writeProvincialXlsx(
  destPath: string,
  spec: ProvincialTableSpec,
  overrideSheetName = '课程'
): Promise<void> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(overrideSheetName);
  const totalCols = spec.termStartIndex + 7;

  // R1 说明行
  ws.getCell(1, 1).value = spec.r1Note;
  ws.mergeCells(1, 1, 1, totalCols);

  // R2 表头行
  spec.r2Headers.forEach((h, idx) => {
    ws.getCell(2, idx + 1).value = h;
  });

  // R3 考核方式提示 + 四学年
  ws.getCell(3, spec.assessColIndex).value = '考试/考查';
  const yearLabels = ['第一学年', '第二学年', '第三学年', '第四学年'];
  yearLabels.forEach((yl, idx) => {
    ws.getCell(3, spec.termStartIndex + idx * 2).value = yl;
  });

  // R4 1..8 学期号
  for (let k = 0; k < 8; k++) {
    ws.getCell(4, spec.termStartIndex + k).value = k + 1;
  }

  // R5 起数据行
  spec.rows.forEach((rowVals, rOffset) => {
    const excelRow = 5 + rOffset;
    rowVals.forEach((v, cOffset) => {
      if (v !== '' && v !== undefined && v !== null) {
        ws.getCell(excelRow, cOffset + 1).value = v;
      }
    });
  });

  await wb.xlsx.writeFile(destPath);
}

function makeSynthetic7TableSpecs(): ProvincialTableSpec[] {
  // 合成整套 7 张省厅标准导入表（与上述职业本科达标口径一致：
  // S_eff = 10 门、100 学分、2000 学时，理论 580h，实践 1420h = 71.00% > 60%，
  // 计统选修 220h = 11.00% > 10%，公共基础 520h = 26.00% > 25%，
  // TPL-05 含 1 必修 + 1 计统选修 + 1 不计统备用任选）
  return [
    {
      tplId: 'TPL-01',
      fileName: 'TPL-01_公共基础必修课程.xlsx',
      r1Note: '说明：1.本模板用于批量导入「1．公共基础必修课程」',
      r2Headers: [
        '公共基础课程名称', '课程编码', '总学时', '理论学时', '实践学时', '学分数',
        '课程目标', '主要内容和教学要求', '考核方式', '学期（周学时数）'
      ],
      assessColIndex: 9,
      termStartIndex: 10,
      rows: [
        ['思想政治理论课', 'BK9999011001', 200, 200, 0, 12, '1.素质目标：立德树人', '主要内容：理论体系与教学要求', '考试', 4, 4, '', '', '', '', '', ''],
        ['体育与健康综合', 'BK9999062001', 200, 50, 150, 10, '1.素质目标：强健体魄', '主要内容：体能训练与专项实践', '考查', 2, 2, 2, 2, '', '', '', '']
      ]
    },
    {
      tplId: 'TPL-02',
      fileName: 'TPL-02_公共基础选修课程.xlsx',
      r1Note: '说明：1.本模板用于批量导入「2．公共基础选修课程」',
      r2Headers: [
        '公共基础课程名称', '课程编码', '总学时', '理论学时', '实践学时', '学分数',
        '课程目标', '主要内容和教学要求', '选修课类型', '是否计入统计', '考核方式', '学期（周学时数）'
      ],
      assessColIndex: 11,
      termStartIndex: 12,
      rows: [
        ['大学美育通识', 'BK9999082001', 120, 40, 80, 6, '1.素质目标：提升审美素养', '主要内容：艺术鉴赏与创意实践', '限选', '', '考查', '', 2, 2, '', '', '', '', '']
      ]
    },
    {
      tplId: 'TPL-03',
      fileName: 'TPL-03_专业基础课程.xlsx',
      r1Note: '说明：1.本模板用于批量导入「1．专业基础课程」',
      r2Headers: [
        '专业基础课程名称', '课程编码', '总学时', '理论学时', '实践学时', '学分数',
        '课程目标', '主要内容和教学要求', '课程性质（必修/选修）', '选修课类型', '是否计入统计',
        '考核方式', '学期（周学时数）'
      ],
      assessColIndex: 12,
      termStartIndex: 13,
      rows: [
        ['高等数学工程应用', 'BK9999042001', 80, 60, 20, 4, '1.知识目标：微积分建模', '主要内容：工程数学与上机计算', '必修', '', '', '考试', 4, '', '', '', '', '', '', ''],
        ['专业工程制图基础', 'BK040101012001', 120, 40, 80, 8, '1.能力目标：读图与制图', '主要内容：CAD制图规范与实操', '必修', '', '', '考试', '', 4, '', '', '', '', '', '']
      ]
    },
    {
      tplId: 'TPL-04',
      fileName: 'TPL-04_专业核心课程.xlsx',
      r1Note: '说明：1.本模板用于批量导入「2．专业核心课程」',
      r2Headers: [
        '专业核心课程名称', '课程编码', '总学时', '理论学时', '实践学时', '学分数',
        '课程目标', '主要内容和教学要求', '典型工作任务描述', '课程性质（必修/选修）',
        '选修课类型', '是否计入统计', '考核方式', '学期（周学时数）'
      ],
      assessColIndex: 13,
      termStartIndex: 14,
      rows: [
        [
          '智能制造核心工艺', 'BK040101022001', 360, 120, 240, 20,
          '1.能力目标：掌握复杂工艺流程', '主要内容：数字化工艺规划与仿真',
          '1.完成企业级典型产品的工艺路线编制与首件验证', '必修', '', '', '考试',
          '', '', 4, 4, 4, '', '', ''
        ]
      ]
    },
    {
      tplId: 'TPL-05',
      fileName: 'TPL-05_专业拓展课程.xlsx',
      r1Note: '说明：1.本模板用于批量导入「3．专业拓展课程」',
      r2Headers: [
        '专业拓展课程名称', '课程编码', '总学时', '理论学时', '实践学时', '学分数',
        '课程目标', '主要内容和教学要求', '课程性质（必修/选修）', '选修课类型', '是否计入统计',
        '考核方式', '学期（周学时数）'
      ],
      assessColIndex: 12,
      termStartIndex: 13,
      rows: [
        ['行业数据应用拓展', 'BK040101032001', 120, 40, 80, 6, '1.能力目标：数据分析应用', '主要内容：行业数据清洗与建模', '必修', '', '', '考查', '', '', '', '', 4, '', '', ''],
        ['数智定制方向技术', 'BK040101032002', 100, 30, 70, 5, '1.能力目标：个性化定制开发', '主要内容：智能定制平台应用', '选修', '任选', '是', '考查', '', '', '', '', '', 4, '', ''],
        ['备用方向选修课', 'BK040101032003', 100, 30, 70, 5, '1.能力目标：备用拓展方向', '主要内容：备用选修模块教学内容', '选修', '任选', '否', '考查', '', '', '', '', '', 4, '', '']
      ]
    },
    {
      tplId: 'TPL-06',
      fileName: 'TPL-06_实训课程项目.xlsx',
      r1Note: '说明：1.本模板用于批量导入「4．实训课程/项目（学分单列）」',
      r2Headers: [
        '实训课程/项目名称', '课程编码', '总学时', '理论学时', '实践学时', '学分数',
        '实训目标', '实训内容', '实训条件（实训室、实训设备）', '考核方式', '学期（周学时数）'
      ],
      assessColIndex: 10,
      termStartIndex: 11,
      rows: [
        [
          '综合工艺专项实训', 'BK040101053001', 300, 0, 300, 13,
          '1.能力目标：综合工程实操', '主要内容：整线装调与质检',
          '1.实训室：智能制造综合实训室（40工位）\n2.实训设备：数字化产线工作站',
          '考查', '', '', '', '', 4, 6, '', ''
        ]
      ]
    },
    {
      tplId: 'TPL-07',
      fileName: 'TPL-07_实习.xlsx',
      r1Note: '说明：1.本模板用于批量导入「5．实习（学分单列）」',
      r2Headers: [
        '实习名称（认识实习/岗位实习）', '课程编码', '总学时', '理论学时', '实践学时', '学分数',
        '实习目标', '实习单位要求', '考核方式', '学期（周学时数）'
      ],
      assessColIndex: 9,
      termStartIndex: 10,
      rows: [
        [
          '社会实践', 'BK9999133001', 80, 0, 80, 2,
          '1.素质目标：服务社会基层', '依据高校实践育人规定组织实施', '考查',
          '', 1, 1, 1, 1, 1, '', ''
        ],
        [
          '岗位综合实习', 'BK040101053002', 320, 0, 320, 14,
          '1.能力目标：顶岗胜任力', '实习单位须符合《职业学校学生实习管理规定》资质要求', '考查',
          '', '', '', '', '', '', 4, 12
        ]
      ]
    }
  ];
}

function makeOpenAiSse(opts: {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}): string {
  const chunks: string[] = [];
  const base = { id: 'chatcmpl-vb', object: 'chat.completion.chunk', created: 1700000000, model: 'test-vb-v1' };
  if (opts.text) {
    chunks.push(
      `data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: { role: 'assistant', content: opts.text }, finish_reason: null }]
      })}\n\n`
    );
  }
  if (opts.toolCalls && opts.toolCalls.length > 0) {
    opts.toolCalls.forEach((tc, idx) => {
      chunks.push(
        `data: ${JSON.stringify({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: idx === 0 ? 'assistant' : undefined,
                tool_calls: [
                  {
                    index: idx,
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) }
                  }
                ]
              },
              finish_reason: null
            }
          ]
        })}\n\n`
      );
    });
    chunks.push(
      `data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }]
      })}\n\n`
    );
  } else {
    chunks.push(
      `data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
      })}\n\n`
    );
  }
  chunks.push('data: [DONE]\n\n');
  return chunks.join('');
}

// ============================================================================
// Suite 1: Cross-platform Python runtime, allowlist security & binary guard
// ============================================================================

test('Suite 1: runRoleValidatorScript uses detectPythonRuntime, reports clear CN error if missing, and filters args safely', async () => {
  const py = detectPythonRuntime();
  assert.ok(py && py.bin, 'Local test environment should detect Python runtime');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-vb-s1-'));
  try {
    const csvPath = path.join(tmpDir, 'plan.csv');
    fs.writeFileSync(csvPath, renderVbCsv(makeBaselineVbCourses()), 'utf-8');

    // Missing Python runtime returns actionable Chinese error
    const missingPyRes = await runRoleValidatorScript(REPO_ROOT, 'check_plan', csvPath, [], { pythonRuntime: null });
    assert.equal(missingPyRes.ok, false);
    assert.equal(missingPyRes.exitCode, 2);
    assert.match(missingPyRes.output, /未检测到可用的 Python 3 运行环境/);

    // Whitelisted flags work while dangerous/unknown flags and traversal values are dropped
    const filteredRes = await runRoleValidatorScript(REPO_ROOT, 'check_plan', csvPath, [
      '--profile', 'vocational-bachelor',
      '--major-prefix', '0401',
      '--hours-per-credit', '16',
      '--public-base-min', '400',
      '--graduation', 'GR1,GR2',
      '--course-code-style', 'A1',
      '--out', path.join(tmpDir, 'should-not-write.md'),
      '--evil-flag', 'rm -rf /',
      '--major-prefix', '../etc/passwd',
      '--json'
    ]);
    // Because --graduation GR1,GR2 was passed without graduation column, check_plan exits 1 with JSON output;
    // more importantly --out must NOT be created!
    assert.equal(fs.existsSync(path.join(tmpDir, 'should-not-write.md')), false, '--out flag must be filtered out');
    const parsed = JSON.parse(filteredRes.output);
    assert.equal(parsed.summary.profile, 'vocational-bachelor');

    // Binary guard keeps check_plan .xlsx blocked (v16 compat) and allows check_provincial_7tables .xlsx/.csv/.json/dir
    const checkPlanXlsx = guardBinaryValidatorInput('check_plan', '/tmp/plan.xlsx');
    assert.equal(checkPlanXlsx.ok, false);
    assert.match(checkPlanXlsx.message, /run_project_script|纯文本/);

    assert.equal(guardBinaryValidatorInput('check_provincial_7tables', '/tmp/tpl01.xlsx').ok, true);
    assert.equal(guardBinaryValidatorInput('check_provincial_7tables', '/tmp/tpl01.csv').ok, true);
    assert.equal(guardBinaryValidatorInput('check_provincial_7tables', '/tmp/tpl01.json').ok, true);
    assert.equal(guardBinaryValidatorInput('check_provincial_7tables', '/tmp/provincial_dir').ok, true);
    assert.equal(guardBinaryValidatorInput('check_provincial_7tables', '/tmp/report.docx').ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Suite 2: check_plan.py backward compatibility + vocational-bachelor hard redlines
// ============================================================================

test('Suite 2: check_plan.py preserves vocational-college default & enforces all vocational-bachelor redlines and BK codes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-vb-s2-'));
  try {
    // 2.1 Default vocational-college backward compatibility
    const vcCsv = path.join(tmpDir, 'vc.csv');
    fs.writeFileSync(
      vcCsv,
      [
        '课程名称,课程类别,课程性质,学分,总学时,理论学时,实践学时,开课学期',
        '思想道德与法治,公共基础,必修,3,48,32,16,1',
        '机械制图实训,专业核心,必修,4,64,16,48,1',
        '数控加工综合实训,集中实践,必修,6,96,0,96,2'
      ].join('\n'),
      'utf-8'
    );
    const vcOk = await runRoleValidatorScript(REPO_ROOT, 'check_plan', vcCsv, ['--json']);
    assert.equal(vcOk.exitCode, 0, vcOk.output);
    const vcJson = JSON.parse(vcOk.output);
    assert.equal(vcJson.summary.profile, 'vocational-college');
    assert.equal(vcJson.summary.courses, 3);

    // 2.2 Vocational-bachelor passing baseline + S_eff exclusion verification
    const vbPassCsv = path.join(tmpDir, 'vb-pass.csv');
    fs.writeFileSync(vbPassCsv, renderVbCsv(makeBaselineVbCourses()), 'utf-8');
    const passRes = await runRoleValidatorScript(REPO_ROOT, 'check_plan', vbPassCsv, [
      '--profile', 'vocational-bachelor',
      '--major-prefix', '0401',
      '--credits', '100',
      '--hours', '2000',
      '--json'
    ]);
    assert.equal(passRes.exitCode, 0, `Expected passing VB sample, got:\n${passRes.output}`);
    const passJson = JSON.parse(passRes.output);
    assert.equal(passJson.summary.courses, 10);
    assert.equal(passJson.summary.effective_courses, 9);
    assert.equal(passJson.summary.excluded_courses, 1);
    assert.equal(passJson.summary.credit, 100);
    assert.equal(passJson.summary.hours, 2000);
    assert.equal(passJson.summary.practice_ratio, 71);
    assert.equal(passJson.summary.elective_hours_ratio, 11);
    assert.equal(passJson.summary.public_hours_ratio, 26);

    const runMutation = async (name: string, mutator: (rows: VbCourseRow[]) => void, extra: string[] = []) => {
      const rows = makeBaselineVbCourses();
      mutator(rows);
      const p = path.join(tmpDir, `${name}.csv`);
      fs.writeFileSync(p, renderVbCsv(rows), 'utf-8');
      const res = await runRoleValidatorScript(REPO_ROOT, 'check_plan', p, [
        '--profile', 'vocational-bachelor',
        '--major-prefix', '0401',
        '--json',
        ...extra
      ]);
      assert.equal(res.exitCode, 1, `Case ${name} must fail with exitCode 1, got ${res.exitCode}:\n${res.output}`);
      return JSON.parse(res.output) as {
        checks: Array<{ level: string; title: string; detail: string }>;
        issues: Array<{ rule_id: string; message: string }>;
      };
    };

    // 2.3 Practice ratio == 60.0% (strict > 60% boundary must fail)
    // Reduce practice by 220h -> 1200 / 2000 = 60.0% exactly
    const pracFail = await runMutation('practice-exact-60', (rows) => {
      const core = rows.find((r) => r.code === 'BK040101022001')!;
      core.theory += 220;
      core.practice -= 220;
    });
    assert.ok(pracFail.issues.some((i) => i.rule_id === 'R-RED-01'), 'Must trigger R-RED-01 at exact 60.0%');

    // 2.4 Elective hours ratio == 10.0% (strict > 10% boundary must fail)
    // Reduce elective course by 20h and shift 20h to required -> 200 / 2000 = 10.0%
    const elecFail = await runMutation('elective-exact-10', (rows) => {
      const elec = rows.find((r) => r.code === 'BK040101032002')!;
      elec.total = 80;
      elec.theory = 20;
      elec.practice = 60;
      const req = rows.find((r) => r.code === 'BK040101032001')!;
      req.total = 140;
      req.theory = 50;
      req.practice = 90;
    });
    assert.ok(elecFail.issues.some((i) => i.rule_id === 'R-RED-02'), 'Must trigger R-RED-02 at exact 10.0%');

    // 2.5 Public base hours ratio == 25.0% (strict > 25% boundary must fail)
    // Public 520h -> 500h, shift 20h to major foundation -> 500 / 2000 = 25.0%
    const pubFail = await runMutation('public-exact-25', (rows) => {
      const pub = rows.find((r) => r.code === 'BK9999011001')!;
      pub.total = 180;
      pub.theory = 180;
      const mf = rows.find((r) => r.code === 'BK040101012001')!;
      mf.total = 220;
      mf.theory = 100;
      mf.practice = 120;
    });
    assert.ok(pubFail.issues.some((i) => i.rule_id === 'R-RED-03'), 'Must trigger R-RED-03 at exact 25.0%');

    // 2.6 Extension missing required course -> R-RED-05
    const extNoReq = await runMutation('ext-no-req', (rows) => {
      const extReq = rows.find((r) => r.code === 'BK040101032001')!;
      extReq.nature = '选修';
      extReq.electiveType = '限选';
    });
    assert.ok(extNoReq.issues.some((i) => i.rule_id === 'R-RED-05'), 'Must trigger R-RED-05 when extension lacks required');

    // 2.7 Silent default trap: elective missing electiveType
    const trapType = await runMutation('trap-elective-type', (rows) => {
      rows.find((r) => r.code === 'BK9999082001')!.electiveType = '';
    });
    assert.ok(trapType.issues.some((i) => i.rule_id === 'R-TPL-02'), 'Must block empty electiveType');

    // 2.8 Silent default trap: free elective missing includeStats
    const trapInclude = await runMutation('trap-include-stats', (rows) => {
      rows.find((r) => r.code === 'BK040101032002')!.includeStats = '';
    });
    assert.ok(trapInclude.issues.some((i) => i.rule_id === 'R-TPL-02'), 'Must block empty includeStats for 任选');

    // 2.9 Duplicate course code -> R-CODE-04
    const dupCode = await runMutation('dup-code', (rows) => {
      rows.find((r) => r.code === 'BK040101053002')!.code = 'BK040101053001';
    });
    assert.ok(dupCode.issues.some((i) => i.rule_id === 'R-CODE-04'), 'Must block duplicate BK code');

    // 2.10 Wrong teaching mode digit Y -> R-CODE-03
    const badMode = await runMutation('bad-mode-y', (rows) => {
      // Theory 100 + Practice 100 requires Y=2, set Y=1
      rows.find((r) => r.code === 'BK040101012001')!.code = 'BK040101011001';
    });
    assert.ok(badMode.issues.some((i) => i.rule_id === 'R-CODE-03'), 'Must block mismatched teaching mode digit Y');

    // 2.11 Fullwidth brackets in course code -> R-CODE-01
    const fullwidthCode = await runMutation('fullwidth-code', (rows) => {
      rows.find((r) => r.code === 'BK9999011001')!.code = 'BK999901100（5-8）';
    });
    assert.ok(fullwidthCode.issues.some((i) => i.rule_id === 'R-CODE-01'), 'Must block fullwidth brackets');

    // 2.12 Cross-term subcode mixed into master table -> R-CODE-04
    const crossTermSub = await runMutation('cross-term-sub', (rows) => {
      rows.find((r) => r.code === 'BK9999062001')!.code = 'BK9999062001-1';
    });
    assert.ok(crossTermSub.issues.some((i) => i.rule_id === 'R-CODE-04'), 'Must block cross-term subcode in master table');

    // 2.13 Wrong module code CC vs category -> R-CODE-02
    const badCC = await runMutation('bad-module-cc', (rows) => {
      // Core course (专业核心) given CC=01 (专业基础)
      rows.find((r) => r.code === 'BK040101022001')!.code = 'BK040101012099';
    });
    assert.ok(badCC.issues.some((i) => i.rule_id === 'R-CODE-02'), 'Must block mismatched module code CC');

    // 2.14 Wrong major prefix DD+MM -> R-CODE-02
    const badPrefix = await runMutation('bad-major-prefix', (rows) => {
      rows.find((r) => r.code === 'BK040101022001')!.code = 'BK030201022001';
    });
    assert.ok(badPrefix.issues.some((i) => i.rule_id === 'R-CODE-02'), 'Must block mismatched major prefix');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Suite 3: check_provincial_7tables.py zero-dependency (.xlsx via stdlib) & full rules
// ============================================================================

test('Suite 3: check_provincial_7tables.py validates synthetic 7 .xlsx files with zero-dep stdlib parser & catches all defects', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-vb-s3-'));
  try {
    const cleanDir = path.join(tmpDir, 'clean-7tables');
    fs.mkdirSync(cleanDir, { recursive: true });
    const specs = makeSynthetic7TableSpecs();
    for (const s of specs) {
      await writeProvincialXlsx(path.join(cleanDir, s.fileName), s);
    }

    // Run with --stdlib-xlsx to guarantee zero openpyxl dependency (Linux Docker node:22-slim parity)
    const cleanRes = await runRoleValidatorScript(REPO_ROOT, 'check_provincial_7tables', cleanDir, [
      '--major-prefix', '0401',
      '--credits', '100',
      '--hours', '2000',
      '--stdlib-xlsx',
      '--json'
    ]);
    assert.equal(cleanRes.exitCode, 0, `Expected clean 7 tables to pass:\n${cleanRes.output}`);
    const cleanJson = JSON.parse(cleanRes.output);
    assert.equal(cleanJson.passed, true);
    assert.equal(cleanJson.is_full_suite, true);
    assert.equal(cleanJson.tables.length, 7);
    assert.ok(cleanJson.tables.every((t: { engine: string }) => t.engine === 'stdlib-zipxml'));
    assert.equal(cleanJson.metrics.total_courses, 12);
    assert.equal(cleanJson.metrics.effective_courses, 11);
    assert.equal(cleanJson.metrics.excluded_courses, 1);
    assert.equal(cleanJson.metrics.total_credits, 100);
    assert.equal(cleanJson.metrics.total_hours, 2000);
    assert.equal(cleanJson.metrics.practice_ratio_pct, 71);
    assert.equal(cleanJson.metrics.elective_ratio_pct, 11);
    assert.equal(cleanJson.metrics.general_ratio_pct, 26);

    // Dirty single-file & full-suite defect checks under --stdlib-xlsx
    // 3.1 Wrong sheet name -> R-TPL-01
    const wrongSheetPath = path.join(tmpDir, 'wrong-sheet.xlsx');
    await writeProvincialXlsx(wrongSheetPath, specs[0]!, 'Sheet1');
    const wrongSheetRes = await runRoleValidatorScript(REPO_ROOT, 'check_provincial_7tables', wrongSheetPath, ['--stdlib-xlsx', '--json']);
    assert.equal(wrongSheetRes.exitCode, 1);
    assert.ok(JSON.parse(wrongSheetRes.output).issues.some((i: { rule_id: string }) => i.rule_id === 'R-TPL-01'));

    // 3.2 Residual official example row (课程一 / 100000) -> R-TPL-01
    const exampleSpec = structuredClone(specs[0]!);
    exampleSpec.rows.unshift(['课程一', '100000', 64, 32, 32, 4, '示例：课程目标', '示例：主要内容', '考试', 2, '', '', '', '', '', '', '']);
    const examplePath = path.join(tmpDir, 'example-row.xlsx');
    await writeProvincialXlsx(examplePath, exampleSpec);
    const exampleRes = await runRoleValidatorScript(REPO_ROOT, 'check_provincial_7tables', examplePath, ['--stdlib-xlsx', '--json']);
    assert.equal(exampleRes.exitCode, 1);
    assert.ok(JSON.parse(exampleRes.output).issues.some((i: { rule_id: string }) => i.rule_id === 'R-TPL-01'));

    // 3.3 TPL-04 missing 典型工作任务描述 -> R-TPL-03
    const tpl04Bad = structuredClone(specs[3]!);
    tpl04Bad.rows[0]![8] = '';
    const tpl04Path = path.join(tmpDir, 'tpl04-no-task.xlsx');
    await writeProvincialXlsx(tpl04Path, tpl04Bad);
    const tpl04Res = await runRoleValidatorScript(REPO_ROOT, 'check_provincial_7tables', tpl04Path, ['--stdlib-xlsx', '--json']);
    assert.equal(tpl04Res.exitCode, 1);
    assert.ok(JSON.parse(tpl04Res.output).issues.some((i: { rule_id: string }) => i.rule_id === 'R-TPL-03'));

    // 3.4 TPL-06 missing 实训条件 + duplicate code + 4W term suffix + * assessment
    const tpl06Bad = structuredClone(specs[5]!);
    tpl06Bad.rows[0]![8] = ''; // missing 实训条件 -> R-TPL-03
    tpl06Bad.rows[0]![9] = '*'; // bad assessment -> R-TPL-04
    tpl06Bad.rows[0]![14] = '4W'; // W suffix -> R-MATH-05
    tpl06Bad.rows.push([
      '第二门重号实训', 'BK040101053001', 100, 0, 100, 4,
      '1.能力目标：实训', '主要内容：实训内容', '1.实训室：基础实训室', '考查',
      '', '', '', '', '', 4, '', ''
    ]);
    const tpl06Path = path.join(tmpDir, 'tpl06-multi-errors.xlsx');
    await writeProvincialXlsx(tpl06Path, tpl06Bad);
    const tpl06Res = await runRoleValidatorScript(REPO_ROOT, 'check_provincial_7tables', tpl06Path, ['--stdlib-xlsx', '--json']);
    assert.equal(tpl06Res.exitCode, 1);
    const tpl06Ids = new Set(JSON.parse(tpl06Res.output).issues.map((i: { rule_id: string }) => i.rule_id));
    assert.ok(tpl06Ids.has('R-TPL-03'), 'Missing 实训条件 must trigger R-TPL-03');
    assert.ok(tpl06Ids.has('R-TPL-04'), 'Assessment * must trigger R-TPL-04');
    assert.ok(tpl06Ids.has('R-MATH-05'), 'Term cell 4W must trigger R-MATH-05');
    assert.ok(tpl06Ids.has('R-CODE-04'), 'Duplicate code must trigger R-CODE-04');

    // 3.5 Full 7-table suite with practice <= 60% and empty includeStats trap
    const dirtySuiteDir = path.join(tmpDir, 'dirty-7tables');
    fs.mkdirSync(dirtySuiteDir, { recursive: true });
    const dirtySpecs = makeSynthetic7TableSpecs();
    // Drop practice by 220h -> 1200/2000 = 60.0%
    dirtySpecs[3]!.rows[0]![3] = 340; // theory
    dirtySpecs[3]!.rows[0]![4] = 20;  // practice
    // Blank includeStats on free elective in TPL-05
    dirtySpecs[4]!.rows[1]![10] = '';
    for (const s of dirtySpecs) {
      await writeProvincialXlsx(path.join(dirtySuiteDir, s.fileName), s);
    }
    const dirtySuiteRes = await runRoleValidatorScript(REPO_ROOT, 'check_provincial_7tables', dirtySuiteDir, [
      '--major-prefix', '0401',
      '--stdlib-xlsx',
      '--json'
    ]);
    assert.equal(dirtySuiteRes.exitCode, 1);
    const dirtySuiteIds = new Set(JSON.parse(dirtySuiteRes.output).issues.map((i: { rule_id: string }) => i.rule_id));
    assert.ok(dirtySuiteIds.has('R-RED-01'), 'Full 7-table suite at 60.0% practice must trigger R-RED-01');
    assert.ok(dirtySuiteIds.has('R-TPL-02'), 'Empty includeStats on free elective must trigger R-TPL-02');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Suite 4: End-to-End Telo-Campus Server Runtime via run_role_validator tool
// ============================================================================

test('Suite 4: Real Telo-Campus server executes check_plan (--profile vocational-bachelor) and check_provincial_7tables end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telo-vb-s4-'));
  const observedToolOutputs: Array<{ round: number; content: string }> = [];
  let llmCallCount = 0;

  const mockLlm = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf-8');
    });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}') as { messages?: Array<{ role?: string; content?: unknown }> };
      const msgs = parsed.messages || [];
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
      const userText = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content || '');
      const toolMsgs = msgs.filter((m) => m.role === 'tool');
      const lastMsg = msgs[msgs.length - 1];

      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });

      // Ignore background memory extraction prompts
      if (userText.includes('JSON 数组') || userText.includes('长期记忆')) {
        res.end(makeOpenAiSse({ text: '[]' }));
        return;
      }

      if (lastMsg?.role === 'tool') {
        const text = typeof lastMsg.content === 'string' ? lastMsg.content : JSON.stringify(lastMsg.content || '');
        observedToolOutputs.push({ round: llmCallCount, content: text });
        res.end(makeOpenAiSse({ text: `校验回执已确认：\n${text.slice(0, 600)}` }));
        return;
      }

      llmCallCount += 1;
      if (userText.includes('ROUND1_CHECK_PLAN')) {
        res.end(
          makeOpenAiSse({
            toolCalls: [
              {
                id: 'tc_vb_plan_1',
                name: 'run_role_validator',
                arguments: {
                  validator: 'check_plan',
                  fileName: '职业本科课程表.csv',
                  extraArgs: ['--profile', 'vocational-bachelor', '--major-prefix', '0401', '--credits', '100', '--hours', '2000']
                }
              }
            ]
          })
        );
      } else if (userText.includes('ROUND2_CHECK_7TABLES_DIR')) {
        res.end(
          makeOpenAiSse({
            toolCalls: [
              {
                id: 'tc_vb_7tpl_2',
                name: 'run_role_validator',
                arguments: {
                  validator: 'check_provincial_7tables',
                  fileName: '.',
                  extraArgs: ['--major-prefix', '0401', '--stdlib-xlsx']
                }
              }
            ]
          })
        );
      } else if (userText.includes('ROUND3_CHECK_DIRTY_XLSX')) {
        res.end(
          makeOpenAiSse({
            toolCalls: [
              {
                id: 'tc_vb_7tpl_3',
                name: 'run_role_validator',
                arguments: {
                  validator: 'check_provincial_7tables',
                  fileName: '脏实训表.xlsx',
                  extraArgs: ['--major-prefix', '0401', '--stdlib-xlsx']
                }
              }
            ]
          })
        );
      } else {
        res.end(makeOpenAiSse({ text: 'OK' }));
      }
    });
  });

  await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', () => resolve()));
  const llmAddr = mockLlm.address() as AddressInfo;
  const mockBaseUrl = `http://127.0.0.1:${llmAddr.port}/v1`;

  const bundle = createServer({ dataDir: tmpDir, repoRoot: REPO_ROOT });
  const teloServer = http.createServer(bundle.app);
  await new Promise<void>((resolve) => teloServer.listen(0, '127.0.0.1', () => resolve()));
  const srvAddr = teloServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${srvAddr.port}`;

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: process.env.TEACHCUB_ADMIN_PASSWORD || 'admin123' })
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0]!;
    const jsonHeaders = { 'Content-Type': 'application/json', Cookie: cookie };

    const provRes = await fetch(`${baseUrl}/api/providers`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        name: 'vb-e2e-mock',
        baseUrl: mockBaseUrl,
        apiKey: 'sk-test',
        models: ['test-vb-v1'],
        isDefault: true
      })
    });
    assert.equal(provRes.status, 201);

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ name: '职本校验测试项目' })
    });
    assert.equal(projRes.status, 201);
    const projData = (await projRes.json()) as { project: { id: string } };
    const projectId = projData.project.id;

    // Upload synthetic VB CSV
    const csvUpload = await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        name: '职业本科课程表.csv',
        content: renderVbCsv(makeBaselineVbCourses())
      })
    });
    assert.equal(csvUpload.status, 201);

    // Upload synthetic 7 provincial .xlsx files via multipart FormData
    const xlsxStageDir = path.join(tmpDir, 'stage-xlsx');
    fs.mkdirSync(xlsxStageDir, { recursive: true });
    const specs = makeSynthetic7TableSpecs();
    for (const s of specs) {
      const fpath = path.join(xlsxStageDir, s.fileName);
      await writeProvincialXlsx(fpath, s);
      const buf = fs.readFileSync(fpath);
      const fd = new FormData();
      fd.append('file', new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), s.fileName);
      const upRes = await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
        method: 'POST',
        headers: { Cookie: cookie },
        body: fd
      });
      assert.equal(upRes.status, 201, `Upload failed for ${s.fileName}`);
    }

    // Create session bound to talent-plan expert
    const sessRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ projectId, mode: 'agent', permission: 'auto', model: 'test-vb-v1' })
    });
    assert.equal(sessRes.status, 201);
    const sessData = (await sessRes.json()) as { session: { id: string } };
    const sessionId = sessData.session.id;

    await fetch(`${baseUrl}/api/sessions/${sessionId}`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ selectedExpertId: 'talent-plan' })
    });

    // Round 1: check_plan with --profile vocational-bachelor
    const r1 = await fetch(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ content: 'ROUND1_CHECK_PLAN' })
    });
    assert.equal(r1.status, 200);
    await r1.text();
    assert.ok(observedToolOutputs.length >= 1, 'Round 1 should invoke run_role_validator');
    assert.match(observedToolOutputs[0]!.content, /校验脚本 check_plan\.py（退出码 0）/);
    assert.match(observedToolOutputs[0]!.content, /vocational-bachelor/);
    assert.match(observedToolOutputs[0]!.content, /实践占比 71(\.0)?%/);

    // Round 2: check_provincial_7tables scanning project workspace dir "."
    const r2 = await fetch(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ content: 'ROUND2_CHECK_7TABLES_DIR' })
    });
    assert.equal(r2.status, 200);
    await r2.text();
    assert.ok(observedToolOutputs.length >= 2, 'Round 2 should invoke check_provincial_7tables on dir');
    assert.match(observedToolOutputs[1]!.content, /校验脚本 check_provincial_7tables\.py（退出码 0）/);
    assert.match(observedToolOutputs[1]!.content, /TPL-01, TPL-02, TPL-03, TPL-04, TPL-05, TPL-06, TPL-07/);
    assert.match(observedToolOutputs[1]!.content, /总体结论：\*\*通过\*\*/);

    // Round 3: upload dirty .xlsx and verify run_role_validator returns exitCode 1 with R-MATH-05 / R-TPL-03
    const dirtySpec = structuredClone(specs[5]!);
    dirtySpec.rows[0]![8] = ''; // missing 实训条件
    dirtySpec.rows[0]![14] = '4W'; // invalid W suffix
    const dirtyPath = path.join(xlsxStageDir, '脏实训表.xlsx');
    await writeProvincialXlsx(dirtyPath, dirtySpec);
    const dirtyFd = new FormData();
    dirtyFd.append(
      'file',
      new Blob([fs.readFileSync(dirtyPath)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      '脏实训表.xlsx'
    );
    const dirtyUp = await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
      method: 'POST',
      headers: { Cookie: cookie },
      body: dirtyFd
    });
    assert.equal(dirtyUp.status, 201);

    const r3 = await fetch(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ content: 'ROUND3_CHECK_DIRTY_XLSX' })
    });
    assert.equal(r3.status, 200);
    await r3.text();
    assert.ok(observedToolOutputs.length >= 3, 'Round 3 should invoke check_provincial_7tables on dirty xlsx');
    assert.match(observedToolOutputs[2]!.content, /校验脚本 check_provincial_7tables\.py（退出码 1）/);
    assert.match(observedToolOutputs[2]!.content, /R-TPL-03/);
    assert.match(observedToolOutputs[2]!.content, /R-MATH-05/);
  } finally {
    bundle.appDb.close();
    await new Promise<void>((resolve) => teloServer.close(() => resolve()));
    await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
