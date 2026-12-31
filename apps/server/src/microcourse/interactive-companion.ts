import type { InteractiveCompanionControl, MicrocourseStoryboard } from './types.js';

function escHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 根据 storyboard.json 的 interactiveCompanion 自动生成零外链、开箱可拖动的同源课堂交互动态课件（.html）。
 * 严守视觉红线：右侧双曲线与跟踪圆点由同一数学函数实时生成（误差 0px），零外部 CDN 依赖。
 */
export function buildInteractiveCompanionHtml(sb: MicrocourseStoryboard): string | null {
  const ic = sb.interactiveCompanion;
  if (!ic || !ic.enabled) return null;

  const controls: InteractiveCompanionControl[] =
    ic.controls && ic.controls.length > 0
      ? ic.controls.slice(0, 4)
      : [{ name: '核心调节参数', min: 0, max: 100, unit: '%', default: 50 }];

  const title = ic.title || `${sb.courseMeta.courseName} · 同源参数交互动态课件`;
  const outputs = (ic.liveOutputs && ic.liveOutputs.length > 0
    ? ic.liveOutputs
    : ['实时状态指标与合规红线判定', '双指标同源数学平衡曲线', '课堂一键对比缺陷态与最优态']
  ).slice(0, 4);

  const primary = sb.courseMeta.semanticColors?.primary || '#2553E8';
  const safeColor = sb.courseMeta.semanticColors?.safe || '#16A34A';
  const alertColor = sb.courseMeta.semanticColors?.alert || '#DC2626';

  const safePayload = JSON.stringify({
    courseName: sb.courseMeta.courseName,
    topic: sb.courseMeta.topic,
    title,
    controls,
    outputs,
    primary,
    safeColor,
    alertColor
  }).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escHtml(title)}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    min-height: 100vh;
    background: #F6F5F0;
    color: #141923;
    font-family: "Noto Sans SC", "Microsoft YaHei", "PingFang SC", sans-serif;
    padding: 24px 28px 36px;
  }
  .wrap { max-width: 1360px; margin: 0 auto; }
  .top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 16px; margin-bottom: 22px; }
  .tag { display: inline-block; padding: 5px 14px; border-radius: 999px; background: #E8EEFD; color: ${primary}; font-size: 13px; font-weight: 700; }
  h1 { font-size: 26px; font-weight: 800; margin-top: 8px; letter-spacing: -0.015em; }
  .sub { font-size: 14px; color: #526074; margin-top: 4px; }
  .presets { display: flex; flex-wrap: wrap; gap: 10px; }
  .btn { padding: 9px 16px; border-radius: 12px; border: 1.5px solid #D5DAE5; background: #FFFFFF; color: #1E293B; font-size: 14px; font-weight: 700; cursor: pointer; }
  .btn:hover { border-color: ${primary}; color: ${primary}; }
  .btn.active { background: ${primary}; border-color: ${primary}; color: #FFFFFF; }
  .grid { display: grid; grid-template-columns: 1fr 1.08fr; gap: 22px; }
  @media (max-width: 980px) { .grid { grid-template-columns: 1fr; } }
  .card { background: #FFFFFF; border: 1.5px solid #E2E0D8; border-radius: 22px; padding: 22px 24px; box-shadow: 0 12px 32px rgba(20, 25, 35, 0.05); }
  .card-dark { background: radial-gradient(circle at 46% 38%, #1A2336 0%, #0E131F 100%); border-color: #253147; color: #F8FAFC; }
  .kicker { font-size: 13px; font-weight: 700; color: ${primary}; margin-bottom: 6px; }
  .card-dark .kicker { color: #60A5FA; }
  .h2 { font-size: 19px; font-weight: 800; margin-bottom: 14px; }
  .sliders { display: grid; gap: 12px; }
  .sl-row { background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 14px; padding: 12px 16px; }
  .sl-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 8px; }
  .sl-name { font-size: 15px; font-weight: 700; color: #1E293B; }
  .sl-val { font-size: 20px; font-weight: 800; color: ${primary}; font-variant-numeric: tabular-nums; }
  input[type="range"] { width: 100%; accent-color: ${primary}; cursor: pointer; }
  .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-top: 16px; }
  .kpi { background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.12); border-radius: 14px; padding: 12px; text-align: center; }
  .kpi-l { font-size: 12px; color: #94A3B8; font-weight: 600; }
  .kpi-v { font-size: 24px; font-weight: 800; font-variant-numeric: tabular-nums; margin-top: 4px; }
  .verdict { margin-top: 14px; padding: 12px 16px; border-radius: 12px; font-size: 14px; font-weight: 700; line-height: 1.5; }
  .verdict.ok { background: #ECFDF3; border: 1.5px solid #86EFAC; color: #15803D; }
  .verdict.warn { background: #FFFBEB; border: 1.5px solid #FCD34D; color: #B45309; }
  .verdict.bad { background: #FEF2F2; border: 1.5px solid #FCA5A5; color: #B91C1C; }
  .out-list { display: grid; gap: 8px; margin-top: 14px; }
  .out-item { font-size: 13px; color: #CBD5E1; background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.10); padding: 9px 12px; border-radius: 10px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div>
      <span class="tag">${escHtml(sb.courseMeta.courseName)} · 同源课堂交互动态课件</span>
      <h1>${escHtml(title)}</h1>
      <div class="sub">拖动左侧参数滑块，实时观察系统指标变化与右侧同源双曲线工效平衡带（曲线与圆点严格 0 误差同步）。</div>
    </div>
    <div class="presets">
      <button class="btn" data-mode="low">警戒/不足态</button>
      <button class="btn active" data-mode="optimal">推荐工效平衡态</button>
      <button class="btn" data-mode="high">过量/失衡态</button>
    </div>
  </div>
  <div class="grid">
    <div class="card card-dark">
      <div class="kicker">实时仿真监测台</div>
      <div class="h2">${escHtml(sb.courseMeta.topic)}</div>
      <svg id="curveSvg" viewBox="0 0 600 300" width="100%" height="300" style="background:rgba(9,13,22,0.55);border-radius:14px;border:1px solid rgba(148,163,184,0.18);">
        <rect id="goldZone" x="234" y="28" width="114" height="222" rx="8" fill="rgba(34,197,94,0.14)" stroke="#4ADE80" stroke-dasharray="5 4" />
        <text x="291" y="240" text-anchor="middle" font-size="11" font-weight="800" fill="#86EFAC">推荐平衡带</text>
        <text x="64" y="20" font-size="12" font-weight="700" fill="#4ADE80">● 效能/达标指数</text>
        <text x="200" y="20" font-size="12" font-weight="700" fill="#60A5FA">● 约束/稳定性指数</text>
        <line x1="56" y1="250" x2="564" y2="250" stroke="#64748B" stroke-width="1.8" />
        <line x1="56" y1="28" x2="56" y2="250" stroke="#64748B" stroke-width="1.8" />
        <path id="curveA" d="" fill="none" stroke="#4ADE80" stroke-width="3.6" stroke-linecap="round" />
        <path id="curveB" d="" fill="none" stroke="#60A5FA" stroke-width="3.6" stroke-linecap="round" />
        <line id="curLine" x1="280" y1="28" x2="280" y2="250" stroke="#F8FAFC" stroke-width="1.6" stroke-dasharray="4 4" />
        <circle id="dotA" cx="280" cy="80" r="7" fill="#4ADE80" stroke="#0F172A" stroke-width="2.5" />
        <circle id="dotB" cx="280" cy="84" r="7" fill="#60A5FA" stroke="#0F172A" stroke-width="2.5" />
        <text id="xAxisLabel" x="310" y="282" text-anchor="middle" font-size="13" font-weight="700" fill="#CBD5E1"></text>
      </svg>
      <div class="kpis">
        <div class="kpi"><div class="kpi-l">主控参数当前值</div><div class="kpi-v" id="kpiMain">--</div></div>
        <div class="kpi"><div class="kpi-l">效能/安全达标率</div><div class="kpi-v" id="kpiA">--</div></div>
        <div class="kpi"><div class="kpi-l">综合稳态评分</div><div class="kpi-v" id="kpiB">--</div></div>
      </div>
      <div class="verdict ok" id="verdictBox"></div>
      <div class="out-list" id="outList"></div>
    </div>
    <div class="card">
      <div class="kicker">课堂参数调节台</div>
      <div class="h2">拖动任意变量实时观测因果变化</div>
      <div class="sliders" id="slidersBox"></div>
    </div>
  </div>
</div>
<script>
const CFG = ${safePayload};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const values = CFG.controls.map((c) => Number(c.default ?? ((c.min + c.max) / 2)));

const slidersBox = document.getElementById('slidersBox');
const outList = document.getElementById('outList');
outList.innerHTML = CFG.outputs.map((o, i) => '<div class="out-item">' + (i + 1) + '. ' + o + '</div>').join('');

CFG.controls.forEach((c, idx) => {
  const span = Math.max(0.001, c.max - c.min);
  const step = c.step || (span <= 10 ? 0.1 : span <= 100 ? 1 : 5);
  const row = document.createElement('div');
  row.className = 'sl-row';
  row.innerHTML =
    '<div class="sl-head"><span class="sl-name">' + (idx + 1) + '. ' + c.name + '</span>' +
    '<span class="sl-val" id="val_' + idx + '"></span></div>' +
    '<input type="range" id="rng_' + idx + '" min="' + c.min + '" max="' + c.max + '" step="' + step + '" value="' + values[idx] + '" />';
  slidersBox.appendChild(row);
  row.querySelector('input').addEventListener('input', (e) => {
    values[idx] = Number(e.target.value);
    render();
  });
});

function computeScores(normPrimary, auxShift) {
  // 单一真源数学模型：主参数提升效能曲线（渐近饱和），过度增大时约束曲线平滑下降
  const scoreA = clamp(28 + 69 * (1 - Math.exp(-normPrimary * 3.1)) + auxShift * 6, 15, 98);
  const scoreB = clamp(96 - 58 * Math.pow(normPrimary, 2.35) + auxShift * 4, 22, 98);
  return { scoreA, scoreB };
}

function render() {
  const c0 = CFG.controls[0];
  const span0 = Math.max(0.001, c0.max - c0.min);
  const norm0 = clamp((values[0] - c0.min) / span0, 0, 1);
  let auxShift = 0;
  for (let i = 1; i < CFG.controls.length; i++) {
    const ci = CFG.controls[i];
    const sp = Math.max(0.001, ci.max - ci.min);
    const defNorm = (Number(ci.default ?? ((ci.min + ci.max) / 2)) - ci.min) / sp;
    const curNorm = (values[i] - ci.min) / sp;
    auxShift += (curNorm - defNorm) * 0.5;
  }

  CFG.controls.forEach((c, idx) => {
    const dec = (c.max - c.min) <= 10 ? 1 : 0;
    const txt = values[idx].toFixed(dec) + (c.unit ? ' ' + c.unit : '');
    document.getElementById('val_' + idx).textContent = txt;
    document.getElementById('rng_' + idx).value = String(values[idx]);
  });

  // 用同一函数采样 50 点绘双曲线，保证圆点永远 0 像素误差落在曲线上
  const ptsA = [], ptsB = [];
  for (let i = 0; i <= 50; i++) {
    const t = i / 50;
    const { scoreA, scoreB } = computeScores(t, auxShift);
    const x = 56 + t * 508;
    const yA = 250 - (scoreA / 100) * 212;
    const yB = 250 - (scoreB / 100) * 212;
    ptsA.push((i === 0 ? 'M' : 'L') + x.toFixed(1) + ',' + yA.toFixed(1));
    ptsB.push((i === 0 ? 'M' : 'L') + x.toFixed(1) + ',' + yB.toFixed(1));
  }
  document.getElementById('curveA').setAttribute('d', ptsA.join(' '));
  document.getElementById('curveB').setAttribute('d', ptsB.join(' '));

  const { scoreA, scoreB } = computeScores(norm0, auxShift);
  const cx = 56 + norm0 * 508;
  const cyA = 250 - (scoreA / 100) * 212;
  const cyB = 250 - (scoreB / 100) * 212;
  document.getElementById('curLine').setAttribute('x1', cx.toFixed(1));
  document.getElementById('curLine').setAttribute('x2', cx.toFixed(1));
  document.getElementById('dotA').setAttribute('cx', cx.toFixed(1));
  document.getElementById('dotA').setAttribute('cy', cyA.toFixed(1));
  document.getElementById('dotB').setAttribute('cx', cx.toFixed(1));
  document.getElementById('dotB').setAttribute('cy', cyB.toFixed(1));
  document.getElementById('xAxisLabel').textContent = c0.name + '（' + c0.min + ' – ' + c0.max + (c0.unit ? ' ' + c0.unit : '') + '）';

  const dec0 = span0 <= 10 ? 1 : 0;
  document.getElementById('kpiMain').textContent = values[0].toFixed(dec0) + (c0.unit ? ' ' + c0.unit : '');
  const kA = document.getElementById('kpiA');
  kA.textContent = Math.round(scoreA) + '%';
  kA.style.color = scoreA >= 80 ? '#4ADE80' : scoreA >= 65 ? '#FBBF24' : '#F87171';
  const kB = document.getElementById('kpiB');
  kB.textContent = Math.round(scoreB) + '%';
  kB.style.color = scoreB >= 80 ? '#60A5FA' : scoreB >= 65 ? '#FBBF24' : '#F87171';

  const vb = document.getElementById('verdictBox');
  if (scoreA >= 80 && scoreB >= 80) {
    vb.className = 'verdict ok';
    vb.textContent = '✓ 参数落入推荐工效平衡带：效能安全达标与稳态约束同时满足要求。';
  } else if (scoreA < 75) {
    vb.className = 'verdict bad';
    vb.textContent = '✕ 警戒提示：当前主参数偏低，未达到安全/舒适阈值，建议向推荐平衡带调整。';
  } else {
    vb.className = 'verdict warn';
    vb.textContent = '⚠ 过量提醒：当前主参数过度放大，已影响结构稳态或外观约束，建议适度回回调优。';
  }
}

document.querySelectorAll('.btn[data-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.btn[data-mode]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const m = btn.dataset.mode;
    CFG.controls.forEach((c, idx) => {
      if (m === 'low') values[idx] = c.min + (c.max - c.min) * 0.12;
      else if (m === 'high') values[idx] = c.min + (c.max - c.min) * 0.88;
      else values[idx] = Number(c.default ?? ((c.min + c.max) / 2));
    });
    render();
  });
});

render();
</script>
</body>
</html>`;
}
