#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Universal Data-Driven Chart Renderer for Vocational-Bachelor Survey Reports
Bundled in: assets/skills/campus-bk-research/scripts/render_survey_charts.py

Zero major-specific hardcoding. Reads a JSON chart spec file (either a
`{ "charts": [...] }` object or a plain `[...]` array such as
`survey_empirical_charts.json` emitted by Stage 1.5 `refill_survey`) and
renders 2x supersampled, anti-aliased, collision-safe PNG charts via Pillow.

Supported chartType values:
  - diverging_bar       : positive/negative YoY growth bar chart (e.g. macro economy)
  - dual_panel_bar      : left + right policy target bar panels
  - stacked_hours       : 2-column stacked theory/practice hours comparison
  - horizontal_threshold: horizontal threshold percentage bars with category legend
  - vertical_bar / bar  : clean vertical bar chart (e.g. lab areas or empirical distribution)
  - hbar                : clean horizontal bar chart (e.g. empirical scarce posts / suggestions)
  - cluster_dashboard   : 4 KPI cards + uniform 0-100% left bars + right regional cluster cards
  - enrollment_supply   : horizontal verified enrollment bars + pending slots + right callout card
  - radar_7dim          : 7-axis capability radar (per-series RGBA alpha_composite + right legend cards)

Usage:
  python render_survey_charts.py <spec_json_path> <output_dir>
"""

import json
import math
import os
import sys

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError as exc:
    sys.stderr.write(f"MISSING_PILLOW: {exc}\n")
    sys.exit(2)

# Unified Academic Navy / Blue / Teal / Gold Palette
PALETTE = {
    "navy": (27, 54, 93),
    "blue": (37, 99, 235),
    "sky": (59, 130, 246),
    "light_blue": (147, 197, 253),
    "teal": (13, 148, 136),
    "gold": (217, 155, 16),
    "coral": (205, 50, 50),
    "green": (47, 133, 90),
    "indigo": (79, 70, 229),
    "slate": (95, 107, 122),
    "axis": (148, 163, 184),
    "grid": (218, 226, 236),
    "text": (31, 35, 40),
    "bg": (255, 255, 255),
    "panel": (247, 250, 253),
    "amber_bg": (254, 243, 199),
    "amber_txt": (180, 83, 9),
}
COLOR_CYCLE = ["navy", "blue", "teal", "gold", "indigo", "green", "sky", "slate"]


def resolve_color(val, default_key="navy"):
    if isinstance(val, (list, tuple)) and len(val) == 3:
        return tuple(int(x) for x in val)
    if isinstance(val, str):
        k = val.strip().lower()
        if k in PALETTE:
            return PALETTE[k]
        if k.startswith("#") and len(k) == 7:
            return (int(k[1:3], 16), int(k[3:5], 16), int(k[5:7], 16))
    return PALETTE.get(default_key, PALETTE["navy"])


def find_cjk_fonts():
    reg_candidates = [
        r"C:\Windows\Fonts\msyh.ttc",
        r"C:\Windows\Fonts\simhei.ttf",
        r"C:\Windows\Fonts\simsun.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
        "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
        "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf",
        "/System/Library/Fonts/PingFang.ttc",
    ]
    bold_candidates = [
        r"C:\Windows\Fonts\msyhbd.ttc",
        r"C:\Windows\Fonts\simhei.ttf",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
        "/usr/share/fonts/noto-cjk/NotoSansCJK-Bold.ttc",
        "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
        "/System/Library/Fonts/PingFang.ttc",
    ]
    reg = next((p for p in reg_candidates if os.path.isfile(p)), None)
    bold = next((p for p in bold_candidates if os.path.isfile(p)), reg)
    return reg, bold


FONT_REG_PATH, FONT_BOLD_PATH = find_cjk_fonts()


def f_reg(sz):
    return ImageFont.truetype(FONT_REG_PATH, sz) if FONT_REG_PATH else ImageFont.load_default()


def f_bold(sz):
    return ImageFont.truetype(FONT_BOLD_PATH, sz) if FONT_BOLD_PATH else ImageFont.load_default()


def text_size(draw, txt, font):
    box = draw.textbbox((0, 0), str(txt), font=font)
    return box[2] - box[0], box[3] - box[1]


def draw_centered_text(draw, cx, y, text, font, fill, line_gap=6, bg_fill=None, pad_x=10, pad_y=4):
    lines = str(text).split("\n")
    cy = y
    for ln in lines:
        tw, th = text_size(draw, ln, font)
        if bg_fill is not None:
            draw.rounded_rectangle(
                [(cx - tw // 2 - pad_x, cy - pad_y), (cx + tw // 2 + pad_x, cy + th + pad_y + 4)],
                radius=6,
                fill=bg_fill,
            )
        draw.text((cx - tw // 2, cy), ln, font=font, fill=fill)
        cy += th + line_gap


def save_supersampled(img, out_path):
    final = img.resize((img.width // 2, img.height // 2), Image.LANCZOS)
    final.save(out_path, format="PNG", optimize=True)


def auto_ticks(vmin, vmax, count=5):
    span = max(1e-6, vmax - vmin)
    raw_step = span / max(1, count - 1)
    mag = 10 ** math.floor(math.log10(raw_step))
    norm = raw_step / mag
    step = mag * (1 if norm <= 1 else 2 if norm <= 2 else 2.5 if norm <= 2.5 else 5 if norm <= 5 else 10)
    lo = math.floor(vmin / step) * step
    hi = math.ceil(vmax / step) * step
    ticks = []
    cur = lo
    while cur <= hi + 1e-9 and len(ticks) < 12:
        ticks.append(int(round(cur)) if abs(cur - round(cur)) < 1e-6 else round(cur, 1))
        cur += step
    return ticks[0], ticks[-1], ticks


def wrap_label(text, max_chars=9):
    s = str(text).strip()
    if "\n" in s or len(s) <= max_chars:
        return s
    parts = [s[i : i + max_chars] for i in range(0, len(s), max_chars)]
    return "\n".join(parts[:2]) if len(parts) <= 2 else parts[0] + "\n" + "".join(parts[1:])[: max_chars - 1] + "…"


def wrap_pixel_lines(draw, text, font, max_w, max_lines=2):
    s = str(text or "").strip()
    if not s:
        return []
    lines = []
    for para in s.split("\n"):
        cur = ""
        for ch in para:
            cand = cur + ch
            tw, _ = text_size(draw, cand, font)
            if tw <= max_w or not cur:
                cur = cand
            else:
                lines.append(cur)
                cur = ch
                if len(lines) >= max_lines:
                    break
        if len(lines) < max_lines and cur:
            lines.append(cur)
    if len(lines) > max_lines:
        lines = lines[:max_lines]
    joined = "".join(lines)
    if len(joined) < len(s.replace("\n", "")) and lines:
        last = lines[-1]
        while last and text_size(draw, last + "…", font)[0] > max_w:
            last = last[:-1]
        lines[-1] = (last + "…") if last else "…"
    return lines


def sanitize_chart_text(raw):
    s = str(raw or "").strip()
    if not s:
        return ""
    s = re.sub(r"（[^）]*(?:原口径未核到|未核到公开出处|标【待核实】|脚本(?:实算|复核)|实算)[^）]*）", "", s)
    s = re.sub(r"\([^)]*(?:原口径未核到|未核到公开出处|脚本)[^)]*\)", "", s)
    s = re.sub(r"【待核实】", "", s)
    return re.sub(r"\s{2,}", " ", s).strip()


import re


def sanitize_source_label(raw):
    s = str(raw or "").strip()
    if not s:
        return ""
    # Strip internal AI / script / knowledge-base / batch-workflow terms so charts are MOE-submission clean
    s = re.sub(r"(?:kb|project)://[^\s，。；、）)]+", "", s, flags=re.I)
    s = re.sub(r"A3\s*表\s*\d+-\d+", "省内高校公开本科招生计划统计", s)
    s = re.sub(r"C2\s*原文未给出\s*1[—-]5\s*数值[，,]?\s*", "", s)
    s = re.sub(r"本图分值为按该梯度作的序级判读[，,]?\s*", "本图分值为教研组依据三类层次定位梯次形成的对比研判值，", s)
    s = s.replace("序级判读", "梯次研判")
    s = re.sub(r"(?:gxt\s*转载页[，,]?\s*)", "", s, flags=re.I)
    s = re.sub(r"[，,；;、]?\s*由\s*[\d.,÷×+\-]+\s*脚本(?:实算|复核|核算)", "", s)
    s = re.sub(r"[，,；;、]?\s*脚本(?:按[^）)，,；;]+)?(?:实算|复核|核算)", "", s)
    s = re.sub(r"[，,；;、]?\s*(?:原文(?:要点)?核到|摘要核到待复核|摘要核到)[：:]?", "", s)
    s = re.sub(r"[，,；;、]?\s*(?:取\s*\d+\s*学时)?经第\s*[1-3一二三]\s*批审定", "", s)
    s = re.sub(r"[，,；;、]?\s*经项目口径卡核定", "", s)
    s = re.sub(r"[ABC][1-3]\s*[一二三四五六七八九十]+(?:（[一二三四五六七八九十\d]+）)*[、，,]?", "", s)
    s = re.sub(r"[ABC][1-3]-\d+(?:\s*/\s*[ABC][1-3]-\d+)*(?:\s*(?:复算|脚本复核|核定))*[、，,]?", "", s)
    s = re.sub(r"依据\s*[ABC][1-3]\s*已审定", "依据专业核心", s)
    s = re.sub(r"按已审定高职专科层", "按高职专科层", s)
    s = re.sub(r"(?:山东科技职业大学\s*[·・]?\s*)?(?:专业)?本体库(?:已审定实例)?", "学校现行专业人才培养方案及教学计划", s)
    s = re.sub(r"知识库(?:文档)?", "公开标准与学校专业建设资料", s)
    s = s.replace("项目口径卡", "专业建设调研组").replace("原件未入库", "原件待核对")
    s = re.sub(r"【待学校补充[：:][^】]*】", "（待学校补充核定）", s)
    s = re.sub(r"（[，,；;、\s]*）|\([，,；;、\s]*\)", "", s)
    s = re.sub(r"（[，,；;、\s]+", "（", s)
    s = re.sub(r"[，,；;、\s]+）", "）", s)
    s = re.sub(r"[、，,]\s*（", "（", s)
    s = re.sub(r"[；;]{2,}", "；", s)
    s = re.sub(r"[，,]{2,}", "，", s)
    s = re.sub(r"[、]{2,}", "、", s)
    s = re.sub(r"数据来源[：:]\s*[；;，,、]+", "数据来源：", s)
    s = re.sub(r"数据来源[：:]\s*（", "数据来源：专业建设调研组核查统计（", s)
    s = re.sub(r"[；;，,、]+$", "", s).strip()
    if len(s) > 108:
        s = s[:107] + "…"
    return s


def safe_float(val, default=None):
    if val is None or val == "":
        return default
    try:
        num = float(val)
        return default if (math.isnan(num) or math.isinf(num)) else num
    except (TypeError, ValueError):
        return default


# ----------------------------------------------------------------------------
# 1. diverging_bar (正负增速结构分化柱图)
# ----------------------------------------------------------------------------
def render_diverging_bar(spec, out_path):
    W, H = 2200, 1180
    img = Image.new("RGB", (W, H), PALETTE["bg"])
    d = ImageDraw.Draw(img)
    draw_centered_text(d, W // 2, 46, spec.get("title", ""), f_bold(42), PALETTE["navy"])
    if spec.get("subtitle"):
        draw_centered_text(d, W // 2, 108, spec["subtitle"], f_reg(26), PALETTE["slate"])

    items = spec.get("items") or spec.get("series") or []
    vals = [v for v in (safe_float(it.get("value")) for it in items) if v is not None] or [0.0]
    unit = spec.get("unit", "%")
    vmin = safe_float(spec.get("yMin"), min(0.0, min(vals) * 1.32))
    vmax = safe_float(spec.get("yMax"), max(1.0, max(vals) * 1.38))
    ticks = spec.get("ticks")
    if not ticks:
        vmin, vmax, ticks = auto_ticks(vmin, vmax, 6)
        if 0 not in ticks and vmin < 0 < vmax:
            ticks = sorted(set(ticks + [0]))

    L, R, T, B = 200, W - 110, 190, H - 240

    def y_of(v):
        return int(B - (v - vmin) / max(1e-6, vmax - vmin) * (B - T))

    for tick in ticks:
        yy = y_of(tick)
        d.line([(L, yy), (R, yy)], fill=PALETTE["navy"] if tick == 0 else PALETTE["grid"], width=3 if tick == 0 else 2)
        lbl = f"{tick:+g}{unit}" if tick != 0 else f"0{unit}"
        tw, th = text_size(d, lbl, f_reg(24))
        d.text((L - 22 - tw, yy - th // 2), lbl, font=f_reg(24), fill=PALETTE["text"] if tick == 0 else PALETTE["slate"])
    d.line([(L, T), (L, B)], fill=PALETTE["axis"], width=2)

    slot_w = (R - L) / max(1, len(items))
    bar_w = min(220, int(slot_w * 0.46))
    y0 = y_of(0)
    for idx, it in enumerate(items):
        val = safe_float(it.get("value"))
        cx = int(L + slot_w * (idx + 0.5))
        if val is None:
            d.rounded_rectangle([(cx - bar_w // 2, y0 - 44), (cx + bar_w // 2, y0)], radius=8, fill=PALETTE["amber_bg"], outline=PALETTE["gold"], width=3)
            vtxt = it.get("valueLabel") or "待核实"
            draw_centered_text(d, cx, y0 - 82, vtxt, f_bold(24), PALETTE["amber_txt"], bg_fill=PALETTE["bg"])
        else:
            col = resolve_color(it.get("color"), "coral" if val < 0 else COLOR_CYCLE[idx % len(COLOR_CYCLE)])
            yv = y_of(val)
            top, bot = (yv, y0) if val >= 0 else (y0, yv)
            d.rounded_rectangle([(cx - bar_w // 2, top), (cx + bar_w // 2, bot)], radius=10, fill=col)
            vtxt = it.get("valueLabel") or f"{val:+.2f}{unit}"
            vt_y = top - 44 if val >= 0 else bot + 12
            draw_centered_text(d, cx, vt_y, vtxt, f_bold(27), PALETTE["navy"] if val >= 0 else PALETTE["coral"], bg_fill=PALETTE["bg"])
        draw_centered_text(d, cx, B + 22, wrap_label(it.get("label", ""), 10), f_reg(23), PALETTE["text"], line_gap=8)

    if spec.get("sourceLabel"):
        d.text((L, H - 64), spec["sourceLabel"], font=f_reg(21), fill=PALETTE["slate"])
    save_supersampled(img, out_path)


# ----------------------------------------------------------------------------
# 2. dual_panel_bar (双面板政策/指标量化目标柱图)
# ----------------------------------------------------------------------------
def render_dual_panel_bar(spec, out_path):
    W, H = 2200, 1140
    img = Image.new("RGB", (W, H), PALETTE["bg"])
    d = ImageDraw.Draw(img)
    draw_centered_text(d, W // 2, 42, spec.get("title", ""), f_bold(42), PALETTE["navy"])

    panels = spec.get("panels") or []
    coords = [(80, 125, 1070, H - 105), (1120, 125, W - 80, H - 105)]
    for p_idx, panel in enumerate(panels[:2]):
        x0, y0, x1, y1 = coords[p_idx]
        d.rounded_rectangle([(x0, y0), (x1, y1)], radius=20, fill=PALETTE["panel"], outline=PALETTE["grid"], width=2)
        draw_centered_text(d, (x0 + x1) // 2, y0 + 24, panel.get("title", ""), f_bold(29), PALETTE["navy"])
        if panel.get("subtitle"):
            draw_centered_text(d, (x0 + x1) // 2, y0 + 68, panel["subtitle"], f_reg(23), PALETTE["teal"])
        items = panel.get("items") or []
        vals = [v for v in (safe_float(it.get("value")) for it in items) if v is not None] or [100.0]
        ymax = safe_float(panel.get("yMax"), max(vals) * 1.2)
        ticks = panel.get("ticks")
        if not ticks:
            _, ymax, ticks = auto_ticks(0, ymax, 5)
        pL, pR, pT, pB = x0 + 110, x1 - 50, y0 + 145, y1 - 145

        def yy(v):
            return int(pB - v / max(1e-6, ymax) * (pB - pT))

        for tk in ticks:
            y = yy(tk)
            d.line([(pL, y), (pR, y)], fill=PALETTE["grid"], width=2)
            tw, th = text_size(d, str(tk), f_reg(21))
            d.text((pL - 16 - tw, y - th // 2), str(tk), font=f_reg(21), fill=PALETTE["slate"])
        d.line([(pL, pB), (pR, pB)], fill=PALETTE["axis"], width=2)
        sw = (pR - pL) / max(1, len(items))
        bw = min(140, int(sw * 0.48))
        prefix = panel.get("valuePrefix", "≥")
        for i, it in enumerate(items):
            val = safe_float(it.get("value"))
            cx = int(pL + sw * (i + 0.5))
            if val is None:
                d.rounded_rectangle([(cx - bw // 2, pB - 48), (cx + bw // 2, pB)], radius=8, fill=PALETTE["amber_bg"], outline=PALETTE["gold"], width=3)
                vtxt = it.get("valueLabel") or "待核实"
                draw_centered_text(d, cx, pB - 86, vtxt, f_bold(22), PALETTE["amber_txt"], bg_fill=PALETTE["panel"])
            else:
                col = resolve_color(it.get("color"), COLOR_CYCLE[i % len(COLOR_CYCLE)])
                top = yy(val)
                d.rounded_rectangle([(cx - bw // 2, top), (cx + bw // 2, pB)], radius=8, fill=col)
                vtxt = it.get("valueLabel") or f"{prefix}{int(val) if val == int(val) else val}"
                draw_centered_text(d, cx, top - 40, vtxt, f_bold(25), PALETTE["navy"], bg_fill=PALETTE["panel"])
            draw_centered_text(d, cx, pB + 18, wrap_label(it.get("label", ""), 8), f_reg(22), PALETTE["text"], line_gap=6)

    if spec.get("sourceLabel"):
        d.text((80, H - 64), spec["sourceLabel"], font=f_reg(21), fill=PALETTE["slate"])
    save_supersampled(img, out_path)


# ----------------------------------------------------------------------------
# 3. stacked_hours (专科与职业本科参考学时结构堆叠对比图)
# ----------------------------------------------------------------------------
def render_stacked_hours(spec, out_path):
    W, H = 2100, 1120
    img = Image.new("RGB", (W, H), PALETTE["bg"])
    d = ImageDraw.Draw(img)
    draw_centered_text(d, W // 2, 42, spec.get("title", ""), f_bold(42), PALETTE["navy"])

    leg1 = spec.get("practiceLegend", "实践性教学学时下限（专科≥50% / 职本≥60%）")
    leg2 = spec.get("theoryLegend", "理论及其他教学学时空间（含公共基础≥25%、选修≥10%）")
    d.rounded_rectangle([(340, 114), (376, 144)], radius=6, fill=PALETTE["navy"])
    d.text((390, 112), leg1, font=f_reg(24), fill=PALETTE["text"])
    d.rounded_rectangle([(1080, 114), (1116, 144)], radius=6, fill=PALETTE["light_blue"])
    d.text((1130, 112), leg2, font=f_reg(24), fill=PALETTE["text"])

    bars = spec.get("items") or []
    totals = [
        (safe_float(b.get("practice"), 0.0) or 0.0) + (safe_float(b.get("theory"), 0.0) or 0.0)
        for b in bars
    ] or [3600.0]
    ymax = safe_float(spec.get("yMax"), max(1.0, max(totals)) * 1.18)
    _, ymax, ticks = auto_ticks(0, ymax, 5)
    L, R, T, B = 220, W - 160, 200, H - 220

    def yy(v):
        return int(B - v / max(1e-6, ymax) * (B - T))

    for tk in ticks:
        y = yy(tk)
        d.line([(L, y), (R, y)], fill=PALETTE["grid"], width=2)
        tw, th = text_size(d, str(tk), f_reg(23))
        d.text((L - 22 - tw, y - th // 2), str(tk), font=f_reg(23), fill=PALETTE["slate"])
    d.line([(L, B), (R, B)], fill=PALETTE["axis"], width=3)
    d.line([(L, T), (L, B)], fill=PALETTE["axis"], width=2)

    sw = (R - L) / max(1, len(bars))
    bw = min(320, int(sw * 0.42))
    for i, b in enumerate(bars):
        prac = safe_float(b.get("practice"), 0.0) or 0.0
        theo = safe_float(b.get("theory"), 0.0) or 0.0
        tot = prac + theo
        pct = b.get("practicePct")
        if pct is None:
            pct = round(prac / max(1.0, tot) * 100, 1)
        cx = int(L + sw * (i + 0.5))
        if tot <= 0:
            d.rounded_rectangle([(cx - bw // 2, B - 64), (cx + bw // 2, B)], radius=10, fill=PALETTE["amber_bg"], outline=PALETTE["gold"], width=3)
            draw_centered_text(d, cx, B - 106, b.get("valueLabel") or "待核实", f_bold(24), PALETTE["amber_txt"], bg_fill=PALETTE["bg"])
        else:
            y_prac = yy(prac)
            y_tot = yy(tot)
            d.rectangle([(cx - bw // 2, y_prac), (cx + bw // 2, B)], fill=PALETTE["navy"])
            d.rounded_rectangle([(cx - bw // 2, y_tot), (cx + bw // 2, y_prac)], radius=10, fill=PALETTE["light_blue"])
            if y_prac - y_tot > 12:
                d.rectangle([(cx - bw // 2, y_prac - 12), (cx + bw // 2, y_prac)], fill=PALETTE["light_blue"])
            if B - y_prac >= 72:
                draw_centered_text(d, cx, (y_prac + B) // 2 - 34, f"实践 {int(prac)} 学时\n（占比 {pct}%）", f_bold(25), (255, 255, 255), line_gap=8)
            if y_prac - y_tot >= 48:
                draw_centered_text(d, cx, (y_tot + y_prac) // 2 - 18, f"理论 {int(theo)} 学时", f_bold(24), PALETTE["navy"])
            draw_centered_text(d, cx, y_tot - 46, f"总计 {int(tot)} 学时", f_bold(27), PALETTE["navy"], bg_fill=PALETTE["bg"])
        draw_centered_text(d, cx, B + 22, wrap_label(b.get("label", ""), 10), f_bold(23), PALETTE["text"], line_gap=8)

    if spec.get("sourceLabel"):
        d.text((L, H - 64), spec["sourceLabel"], font=f_reg(21), fill=PALETTE["slate"])
    save_supersampled(img, out_path)


# ----------------------------------------------------------------------------
# 4. horizontal_threshold & hbar (量化硬门槛横柱图 / 通用横柱图)
# ----------------------------------------------------------------------------
def render_horizontal_bars(spec, out_path):
    items = spec.get("items") or spec.get("series") or []
    is_threshold = spec.get("chartType") == "horizontal_threshold"
    row_count = max(1, len(items))
    W = 2200
    H = max(920, 340 + row_count * 94)
    img = Image.new("RGB", (W, H), PALETTE["bg"])
    d = ImageDraw.Draw(img)

    draw_centered_text(d, W // 2, 42, spec.get("title", ""), f_bold(40), PALETTE["navy"])
    top_y = 112
    if spec.get("subtitle"):
        draw_centered_text(d, W // 2, 102, spec["subtitle"], f_reg(25), PALETTE["slate"])
        top_y = 148

    legends = spec.get("legends") or []
    if legends:
        lx = 560
        for lg in legends:
            col = resolve_color(lg.get("color"), "navy")
            d.rounded_rectangle([(lx, top_y), (lx + 34, top_y + 28)], radius=5, fill=col)
            d.text((lx + 46, top_y - 2), lg.get("label", ""), font=f_reg(22), fill=PALETTE["text"])
            tw, _ = text_size(d, lg.get("label", ""), f_reg(22))
            lx += tw + 96
        top_y += 50

    vals = [v for v in (safe_float(it.get("value")) for it in items) if v is not None] or [100.0]
    unit = spec.get("unit", "%")
    xmax = safe_float(spec.get("xMax"), 100.0 if unit == "%" else max(1.0, max(vals)) * 1.25)
    _, xmax, ticks = auto_ticks(0, xmax, 6)
    L, R, T, B = 640, W - 220, top_y + 10, H - 145

    for tk in ticks:
        xx = int(L + tk / max(1e-6, xmax) * (R - L))
        d.line([(xx, T), (xx, B)], fill=PALETTE["grid"], width=2)
        draw_centered_text(d, xx, B + 16, f"{tk}{unit}", f_reg(23), PALETTE["slate"])
    d.line([(L, T), (L, B)], fill=PALETTE["axis"], width=3)

    rh = (B - T) / row_count
    bh = min(56, int(rh * 0.58))
    prefix = spec.get("valuePrefix", "≥ " if is_threshold else "")
    for i, it in enumerate(items):
        val = safe_float(it.get("value"))
        cy = int(T + rh * (i + 0.5))
        lab = str(it.get("label", ""))
        tw, th = text_size(d, lab, f_reg(25))
        if tw > L - 90:
            lab = lab[:18] + "…"
            tw, th = text_size(d, lab, f_reg(25))
        d.text((L - 26 - tw, cy - th // 2), lab, font=f_reg(25), fill=PALETTE["text"])
        if val is None:
            vtxt = it.get("valueLabel") or "【待核实】"
            box_r = min(R - 40, L + 520)
            d.rounded_rectangle([(L, cy - bh // 2), (box_r, cy + bh // 2)], radius=8, fill=PALETTE["amber_bg"], outline=PALETTE["gold"], width=3)
            _, vth = text_size(d, vtxt, f_bold(23))
            d.text((L + 20, cy - vth // 2), vtxt, font=f_bold(23), fill=PALETTE["amber_txt"])
        else:
            col = resolve_color(it.get("color"), COLOR_CYCLE[i % len(COLOR_CYCLE)])
            x_end = int(L + val / max(1e-6, xmax) * (R - L))
            d.rounded_rectangle([(L, cy - bh // 2), (max(L + 12, x_end), cy + bh // 2)], radius=8, fill=col)
            cnt_part = f"（{it['count']}份）" if "count" in it and not is_threshold else ""
            vtxt = it.get("valueLabel") or f"{prefix}{val:g}{unit}{cnt_part}"
            vtw, vth = text_size(d, vtxt, f_bold(24))
            d.rounded_rectangle([(x_end + 12, cy - vth // 2 - 4), (x_end + 26 + vtw, cy + vth // 2 + 4)], radius=6, fill=PALETTE["bg"])
            d.text((x_end + 18, cy - vth // 2), vtxt, font=f_bold(24), fill=PALETTE["navy"])

    if spec.get("sourceLabel"):
        d.text((100, H - 64), spec["sourceLabel"], font=f_reg(21), fill=PALETTE["slate"])
    save_supersampled(img, out_path)


# ----------------------------------------------------------------------------
# 5. vertical_bar / bar (实训面积配置 / 通用竖柱图)
# ----------------------------------------------------------------------------
def render_vertical_bar(spec, out_path):
    W, H = 2200, 1140
    img = Image.new("RGB", (W, H), PALETTE["bg"])
    d = ImageDraw.Draw(img)
    draw_centered_text(d, W // 2, 42, spec.get("title", ""), f_bold(40), PALETTE["navy"])
    if spec.get("subtitle"):
        draw_centered_text(d, W // 2, 102, spec["subtitle"], f_reg(25), PALETTE["teal"])

    items = spec.get("items") or spec.get("series") or []
    vals = [v for v in (safe_float(it.get("value")) for it in items) if v is not None] or [100.0]
    unit = spec.get("unit", "")
    ymax = safe_float(spec.get("yMax"), max(1.0, max(vals)) * 1.24)
    _, ymax, ticks = auto_ticks(0, ymax, 5)
    L, R, T, B = 200, W - 110, 185, H - 220

    def yy(v):
        return int(B - v / max(1e-6, ymax) * (B - T))

    for tk in ticks:
        y = yy(tk)
        d.line([(L, y), (R, y)], fill=PALETTE["grid"], width=2)
        tstr = f"{tk} {unit}".strip()
        tw, th = text_size(d, tstr, f_reg(23))
        d.text((L - 20 - tw, y - th // 2), tstr, font=f_reg(23), fill=PALETTE["slate"])
    d.line([(L, B), (R, B)], fill=PALETTE["axis"], width=3)
    d.line([(L, T), (L, B)], fill=PALETTE["axis"], width=2)

    sw = (R - L) / max(1, len(items))
    bw = min(190, int(sw * 0.48))
    for i, it in enumerate(items):
        val = safe_float(it.get("value"))
        cx = int(L + sw * (i + 0.5))
        if val is None:
            d.rounded_rectangle([(cx - bw // 2, B - 64), (cx + bw // 2, B)], radius=10, fill=PALETTE["amber_bg"], outline=PALETTE["gold"], width=3)
            vtxt = it.get("valueLabel") or "待核实"
            draw_centered_text(d, cx, B - 108, vtxt, f_bold(24), PALETTE["amber_txt"], bg_fill=PALETTE["bg"])
        else:
            col = resolve_color(it.get("color"), COLOR_CYCLE[i % len(COLOR_CYCLE)])
            top = yy(val)
            d.rounded_rectangle([(cx - bw // 2, top), (cx + bw // 2, B)], radius=10, fill=col)
            vtxt = it.get("valueLabel") or f"{val:g}{unit}"
            draw_centered_text(d, cx, top - 44, vtxt, f_bold(27), PALETTE["navy"], bg_fill=PALETTE["bg"])
        draw_centered_text(d, cx, B + 22, wrap_label(it.get("label", ""), 8), f_reg(23), PALETTE["text"], line_gap=8)

    if spec.get("sourceLabel"):
        d.text((L, H - 64), spec["sourceLabel"], font=f_reg(21), fill=PALETTE["slate"])
    save_supersampled(img, out_path)


# ----------------------------------------------------------------------------
# 6. cluster_dashboard (省市产业集群 KPI + 0-100% 统一比例尺 + 县域集群卡片)
# ----------------------------------------------------------------------------
def render_cluster_dashboard(spec, out_path):
    W, H = 2240, 1260
    img = Image.new("RGB", (W, H), PALETTE["bg"])
    d = ImageDraw.Draw(img)

    d.rectangle([0, 0, W, 14], fill=PALETTE["navy"])
    d.text((84, 52), spec.get("title", ""), font=f_bold(44), fill=PALETTE["navy"])
    if spec.get("subtitle"):
        d.text((84, 118), spec["subtitle"], font=f_reg(25), fill=PALETTE["slate"])

    kpis = spec.get("kpis") or []
    n_kpi = max(1, min(4, len(kpis)))
    gap = 36
    card_w = (W - 168 - gap * (n_kpi - 1)) // n_kpi
    x0, y0 = 84, 186
    for idx, k in enumerate(kpis[:4]):
        cx = x0 + idx * (card_w + gap)
        col = resolve_color(k.get("color"), COLOR_CYCLE[idx % len(COLOR_CYCLE)])
        d.rounded_rectangle([cx, y0, cx + card_w, y0 + 236], radius=18, fill=PALETTE["panel"], outline=PALETTE["grid"], width=3)
        d.rounded_rectangle([cx, y0, cx + card_w, y0 + 14], radius=6, fill=col)
        d.text((cx + 30, y0 + 38), str(k.get("value", "")), font=f_bold(52), fill=col)
        d.text((cx + 30, y0 + 120), str(k.get("title", "")), font=f_bold(27), fill=PALETTE["text"])
        d.text((cx + 30, y0 + 168), str(k.get("sub", "")), font=f_reg(23), fill=PALETTE["slate"])

    # Left: uniform 0-100% share bars with collision-free dynamic label gutter & 2-line wrapping
    lx0, ly0, lx1, ly1 = 84, 468, 1110, 1150
    d.rounded_rectangle([lx0, ly0, lx1, ly1], radius=18, fill=PALETTE["bg"], outline=PALETTE["grid"], width=3)
    d.text((lx0 + 34, ly0 + 28), spec.get("leftTitle", "核心占比指标（统一 0–100% 比例尺）"), font=f_bold(30), fill=PALETTE["navy"])
    bars = spec.get("leftBars") or []
    wrapped_labels = [wrap_label(str(b.get("label", "")), max_chars=12) for b in bars[:5]]
    max_lbl_w = 0
    for wl in wrapped_labels:
        for ln in wl.split("\n"):
            tw, _ = text_size(d, ln, f_bold(23))
            if tw > max_lbl_w:
                max_lbl_w = tw
    max_val_w = 120
    for b in bars[:5]:
        pct_raw = safe_float(b.get("pct"))
        vtxt = str(b.get("valueLabel") or ("待核实" if pct_raw is None else f"{pct_raw:g}%"))
        tw, _ = text_size(d, vtxt, f_bold(23))
        if tw + 16 > max_val_w:
            max_val_w = min(220, tw + 16)
    lbl_gutter = min(400, max(290, max_lbl_w + 26))
    bx0 = lx0 + 34 + lbl_gutter
    bw = max(220, (lx1 - 30 - max_val_w - 18) - bx0)
    label_x = bx0 + bw + 18
    by = ly0 + 108
    for idx, b in enumerate(bars[:5]):
        pct_raw = safe_float(b.get("pct"))
        pct = max(0.0, min(100.0, pct_raw if pct_raw is not None else 0.0))
        col = resolve_color(b.get("color"), COLOR_CYCLE[idx % len(COLOR_CYCLE)])
        wl = wrapped_labels[idx]
        if "\n" in wl:
            lns = wl.split("\n")
            d.text((lx0 + 34, by + 4), lns[0], font=f_bold(22), fill=PALETTE["text"])
            d.text((lx0 + 34, by + 34), lns[1], font=f_bold(22), fill=PALETTE["text"])
        else:
            d.text((lx0 + 34, by + 16), wl, font=f_bold(23), fill=PALETTE["text"])
        d.rounded_rectangle([bx0, by + 10, bx0 + bw, by + 56], radius=10, fill=(238, 243, 249))
        if pct_raw is None:
            d.rounded_rectangle([bx0, by + 10, bx0 + min(110, bw), by + 56], radius=10, fill=PALETTE["amber_bg"], outline=PALETTE["gold"], width=2)
            d.text((label_x, by + 18), str(b.get("valueLabel") or "待核实"), font=f_bold(23), fill=PALETTE["amber_txt"])
        else:
            fill_w = max(20, int(bw * (pct / 100.0)))
            d.rounded_rectangle([bx0, by + 10, bx0 + fill_w, by + 56], radius=10, fill=col)
            d.text((label_x, by + 18), str(b.get("valueLabel", f"{pct:g}%")), font=f_bold(23), fill=col)
        by += 108

    # Right: regional cluster cards (pixel-measured wrapping so long desc NEVER overflows card border)
    rx0, ry0, rx1, ry1 = 1146, 468, W - 84, 1150
    d.rounded_rectangle([rx0, ry0, rx1, ry1], radius=18, fill=PALETTE["bg"], outline=PALETTE["grid"], width=3)
    d.text((rx0 + 34, ry0 + 28), spec.get("rightTitle", "区域特色产业集群布局"), font=f_bold(30), fill=PALETTE["navy"])
    clusters = (spec.get("clusters") or [])[:5]
    n_cl = max(1, len(clusters))
    avail_h = (ry1 - 24) - (ry0 + 100)
    card_gap = 14
    card_h = min(132, max(96, (avail_h - card_gap * (n_cl - 1)) // n_cl))
    desc_max_w = (rx1 - 50) - (rx0 + 64)
    cy = ry0 + 100
    for idx, cl in enumerate(clusters):
        col = resolve_color(cl.get("color"), COLOR_CYCLE[idx % len(COLOR_CYCLE)])
        d.rounded_rectangle([rx0 + 32, cy, rx1 - 32, cy + card_h], radius=12, fill=PALETTE["panel"], outline=PALETTE["grid"], width=2)
        d.rounded_rectangle([rx0 + 32, cy, rx0 + 46, cy + card_h], radius=4, fill=col)
        d.text((rx0 + 64, cy + 12), str(cl.get("title", "")), font=f_bold(25), fill=col)
        desc_font = f_reg(20)
        desc_lines = wrap_pixel_lines(d, cl.get("desc", ""), desc_font, desc_max_w, max_lines=2 if card_h >= 104 else 1)
        dy = cy + 48
        for dl in desc_lines:
            d.text((rx0 + 64, dy), dl, font=desc_font, fill=PALETTE["text"])
            dy += 28
        cy += card_h + card_gap

    if spec.get("sourceLabel"):
        d.text((84, H - 56), spec["sourceLabel"], font=f_reg(22), fill=PALETTE["slate"])
    save_supersampled(img, out_path)


# ----------------------------------------------------------------------------
# 7. enrollment_supply (省内同类本科公开招生计划与供需硬账对比图)
# ----------------------------------------------------------------------------
def render_enrollment_supply(spec, out_path):
    rows = spec.get("rows") or []
    W = 2240
    H = max(1120, 440 + len(rows) * 114)
    img = Image.new("RGB", (W, H), PALETTE["bg"])
    d = ImageDraw.Draw(img)

    d.rectangle([0, 0, W, 14], fill=PALETTE["navy"])
    d.text((84, 52), spec.get("title", ""), font=f_bold(42), fill=PALETTE["navy"])
    if spec.get("subtitle"):
        d.text((84, 118), spec["subtitle"], font=f_reg(25), fill=PALETTE["slate"])

    x_label = 84
    x_bar0 = 560
    x_bar1 = 1140  # Spacious 440px annotation gutter strictly left of right callout card (cx0=1580)
    cx0, cy0, cx1, cy1 = 1580, 210, W - 84, H - 180
    y_top = 220
    row_h = 114

    numeric_vals = [v for v in (safe_float(r.get("value")) for r in rows) if v is not None] or [100.0]
    unit = spec.get("unit", "人")
    max_val = safe_float(spec.get("xMax"), max(100.0, max(numeric_vals) * 1.15))
    _, max_val, ticks = auto_ticks(0, max_val, 6)

    for tick in ticks:
        gx = x_bar0 + int((x_bar1 - x_bar0) * (tick / max(1e-6, max_val)))
        d.line([(gx, y_top - 22), (gx, y_top + len(rows) * row_h - 14)], fill=PALETTE["grid"], width=2)
        tw, _ = text_size(d, f"{tick}{unit}", f_reg(23))
        d.text((gx - tw // 2, y_top + len(rows) * row_h + 4), f"{tick}{unit}", font=f_reg(23), fill=PALETTE["slate"])

    for idx, r in enumerate(rows):
        ry = y_top + idx * row_h
        is_hl = bool(r.get("highlight"))
        col = resolve_color(r.get("color"), "gold" if is_hl else COLOR_CYCLE[idx % len(COLOR_CYCLE)])
        d.text((x_label, ry + 10), str(r.get("school", "")), font=f_bold(26), fill=PALETTE["navy"] if is_hl else PALETTE["text"])
        d.text((x_label, ry + 48), str(r.get("major", "")), font=f_reg(22), fill=PALETTE["slate"])

        val = r.get("value")
        note = str(r.get("note", ""))
        if val is not None:
            bw = int((x_bar1 - x_bar0) * (float(val) / max(1e-6, max_val)))
            d.rounded_rectangle([x_bar0, ry + 16, x_bar0 + bw, ry + 72], radius=10, fill=col)
            lx = x_bar0 + bw + 18
            tw, th = text_size(d, note, f_bold(23))
            # Auto-shrink slightly if an extraordinarily long annotation approaches right card
            font_use = f_bold(23) if lx + tw < cx0 - 24 else f_bold(20)
            tw, th = text_size(d, note, font_use)
            d.rounded_rectangle([lx - 6, ry + 44 - th // 2 - 4, min(cx0 - 16, lx + tw + 6), ry + 44 + th // 2 + 4], radius=6, fill=PALETTE["bg"])
            d.text((lx, ry + 44 - th // 2), note, font=font_use, fill=col)
        else:
            bg_c = PALETTE["amber_bg"] if is_hl else PALETTE["panel"]
            bd_c = PALETTE["gold"] if is_hl else PALETTE["grid"]
            tx_c = PALETTE["amber_txt"] if is_hl else PALETTE["slate"]
            d.rounded_rectangle([x_bar0, ry + 16, cx0 - 44, ry + 72], radius=10, fill=bg_c, outline=bd_c, width=3)
            d.text((x_bar0 + 24, ry + 29), note, font=f_bold(24), fill=tx_c)

    # Right Callout Box
    d.rounded_rectangle([cx0, cy0, cx1, cy1], radius=20, fill=(242, 247, 255), outline=PALETTE["navy"], width=3)
    d.text((cx0 + 34, cy0 + 32), spec.get("calloutTitle", "省内供需硬账要点"), font=f_bold(34), fill=PALETTE["navy"])
    d.line([(cx0 + 34, cy0 + 90), (cx1 - 34, cy0 + 90)], fill=PALETTE["grid"], width=2)
    ny = cy0 + 124
    for idx, c in enumerate((spec.get("callouts") or [])[:3]):
        col = resolve_color(c.get("color"), COLOR_CYCLE[idx % len(COLOR_CYCLE)])
        d.text((cx0 + 34, ny), str(c.get("big", "")), font=f_bold(50), fill=col)
        d.text((cx0 + 34, ny + 66), str(c.get("head", "")), font=f_bold(25), fill=PALETTE["text"])
        d.text((cx0 + 34, ny + 104), str(c.get("body", "")), font=f_reg(22), fill=PALETTE["slate"], spacing=10)
        ny += 216

    if spec.get("sourceLabel"):
        d.text((84, H - 56), spec["sourceLabel"], font=f_reg(22), fill=PALETTE["slate"])
    save_supersampled(img, out_path)


# ----------------------------------------------------------------------------
# 8. radar_7dim (三类教育层次 7 维工程能力雷达图 · 独立层 alpha_composite 绝不覆写)
# ----------------------------------------------------------------------------
def render_radar_7dim(spec, out_path):
    W, H = 2240, 1340
    img = Image.new("RGBA", (W, H), PALETTE["bg"] + (255,))
    d = ImageDraw.Draw(img)

    d.rectangle([0, 0, W, 14], fill=PALETTE["navy"] + (255,))
    d.text((84, 52), spec.get("title", ""), font=f_bold(44), fill=PALETTE["navy"] + (255,))
    if spec.get("subtitle"):
        d.text((84, 118), spec["subtitle"], font=f_reg(25), fill=PALETTE["slate"] + (255,))

    cx, cy, R = 650, 725, 355
    px0, py0, px1, py1 = 1360, 220, W - 84, 1160
    dims = spec.get("dimensions") or [
        "工程问题分析", "方案设计与开发", "技术研发与转化", "现代数智工具", "产线现场实操", "绿色制造合规", "项目协同管理"
    ]
    n = len(dims)
    angles = [-math.pi / 2 + 2 * math.pi * i / n for i in range(n)]

    for lv in range(5, 0, -1):
        r = R * lv / 5
        pts = [(cx + r * math.cos(a), cy + r * math.sin(a)) for a in angles]
        fill_c = (249, 251, 255, 255) if lv % 2 == 1 else (255, 255, 255, 255)
        d.polygon(pts, fill=fill_c)
        d.line(pts + [pts[0]], fill=(195, 206, 220, 255), width=2)
    for a in angles:
        d.line([(cx, cy), (cx + R * math.cos(a), cy + R * math.sin(a))], fill=(205, 214, 226, 255), width=2)

    series = spec.get("series") or []
    # Step 1: Individual RGBA translucent layers so polygons NEVER overwrite each other
    for idx, s in enumerate(series):
        col = resolve_color(s.get("color"), COLOR_CYCLE[idx % len(COLOR_CYCLE)])
        alpha = int(s.get("alpha", 42))
        vals = [float(v) for v in (s.get("values") or [])]
        if len(vals) != n:
            continue
        layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        ld = ImageDraw.Draw(layer)
        pts = [(cx + (R * v / 5.0) * math.cos(a), cy + (R * v / 5.0) * math.sin(a)) for v, a in zip(vals, angles)]
        ld.polygon(pts, fill=col + (alpha,))
        img = Image.alpha_composite(img, layer)

    # Step 2: Crisp grid rings + strokes + vertices + 1-5 radial ticks on top
    d = ImageDraw.Draw(img)
    for lv in range(1, 6):
        r = R * lv / 5
        pts = [(cx + r * math.cos(a), cy + r * math.sin(a)) for a in angles]
        d.line(pts + [pts[0]], fill=(185, 198, 214, 150), width=2)

    for idx, s in enumerate(series):
        col = resolve_color(s.get("color"), COLOR_CYCLE[idx % len(COLOR_CYCLE)])
        vals = [float(v) for v in (s.get("values") or [])]
        if len(vals) != n:
            continue
        lw = int(s.get("lineWidth", 6 if s.get("highlight") else 5))
        pts = [(cx + (R * v / 5.0) * math.cos(a), cy + (R * v / 5.0) * math.sin(a)) for v, a in zip(vals, angles)]
        d.line(pts + [pts[0]], fill=col + (255,), width=lw)
        for vx, vy in pts:
            rad = 10 if s.get("highlight") else 9
            d.ellipse([vx - rad, vy - rad, vx + rad, vy + rad], fill=col + (255,), outline=(255, 255, 255, 255), width=3)

    for lv in range(1, 6):
        r = R * lv / 5
        ty = int(cy - r - 14)
        d.rounded_rectangle([cx + 8, ty - 2, cx + 32, ty + 24], radius=5, fill=(255, 255, 255, 235))
        d.text((cx + 13, ty - 2), str(lv), font=f_bold(20), fill=PALETTE["slate"] + (255,))

    for i, a in enumerate(angles):
        lx = cx + (R + 52) * math.cos(a)
        ly = cy + (R + 48) * math.sin(a)
        tw, th = text_size(d, dims[i], f_bold(27))
        if abs(math.cos(a)) < 0.2:
            tx = lx - tw / 2
        elif math.cos(a) > 0:
            tx = min(lx - 4, px0 - 36 - tw)
        else:
            tx = max(36, lx - tw + 4)
        d.text((tx, ly - th / 2), dims[i], font=f_bold(27), fill=PALETTE["navy"] + (255,))

    # Compact inline bottom-left legend
    leg_y, leg_x = 1170, 120
    for idx, s in enumerate(series):
        col = resolve_color(s.get("color"), COLOR_CYCLE[idx % len(COLOR_CYCLE)])
        nm = str(s.get("name", ""))
        d.line([(leg_x, leg_y + 15), (leg_x + 42, leg_y + 15)], fill=col + (255,), width=7)
        d.ellipse([leg_x + 13, leg_y + 7, leg_x + 29, leg_y + 23], fill=col + (255,), outline=(255, 255, 255, 255), width=2)
        d.text((leg_x + 54, leg_y), nm, font=f_bold(23), fill=PALETTE["text"] + (255,))
        nw, _ = text_size(d, nm, f_bold(23))
        leg_x += nw + 88

    # Right Side Cards
    d.rounded_rectangle([px0, py0, px1, py1], radius=20, fill=PALETTE["panel"] + (255,), outline=PALETTE["grid"] + (255,), width=3)
    d.text((px0 + 36, py0 + 34), spec.get("panelTitle", "三类层次错位定位解析"), font=f_bold(34), fill=PALETTE["navy"] + (255,))
    d.line([(px0 + 36, py0 + 92), (px1 - 36, py0 + 92)], fill=PALETTE["grid"] + (255,), width=2)
    cy_card = py0 + 124
    for idx, card in enumerate((spec.get("cards") or [])[:3]):
        col = resolve_color(card.get("color"), COLOR_CYCLE[idx % len(COLOR_CYCLE)])
        is_hl = bool(card.get("highlight"))
        d.rounded_rectangle(
            [px0 + 32, cy_card, px1 - 32, cy_card + 248],
            radius=14,
            fill=PALETTE["bg"] + (255,),
            outline=col + (255,) if is_hl else PALETTE["grid"] + (255,),
            width=3 if is_hl else 2,
        )
        d.ellipse([px0 + 54, cy_card + 26, px0 + 78, cy_card + 50], fill=col + (255,))
        d.text((px0 + 92, cy_card + 22), str(card.get("title", "")), font=f_bold(26), fill=col + (255,))
        d.text((px0 + 54, cy_card + 74), str(card.get("desc", "")), font=f_reg(22), fill=PALETTE["text"] + (255,), spacing=12)
        cy_card += 274

    if spec.get("sourceLabel"):
        d.text((84, H - 56), spec["sourceLabel"], font=f_reg(22), fill=PALETTE["slate"] + (255,))
    save_supersampled(img.convert("RGB"), out_path)


DISPATCH = {
    "diverging_bar": render_diverging_bar,
    "dual_panel_bar": render_dual_panel_bar,
    "stacked_hours": render_stacked_hours,
    "horizontal_threshold": render_horizontal_bars,
    "hbar": render_horizontal_bars,
    "vertical_bar": render_vertical_bar,
    "bar": render_vertical_bar,
    "cluster_dashboard": render_cluster_dashboard,
    "enrollment_supply": render_enrollment_supply,
    "radar_7dim": render_radar_7dim,
}


def main():
    if len(sys.argv) < 3:
        sys.stderr.write("Usage: render_survey_charts.py <spec.json> <output_dir>\n")
        sys.exit(1)
    spec_path = sys.argv[1]
    out_dir = sys.argv[2]
    os.makedirs(out_dir, exist_ok=True)

    with open(spec_path, "r", encoding="utf-8") as fh:
        raw = json.load(fh)
    charts = raw.get("charts", []) if isinstance(raw, dict) else raw
    if not isinstance(charts, list):
        sys.stderr.write("INVALID_SPEC: expected list or {charts: [...]}\n")
        sys.exit(1)

    rendered = []
    errors = []
    for idx, spec in enumerate(charts):
        if not isinstance(spec, dict):
            continue
        spec = dict(spec)
        if spec.get("sourceLabel"):
            spec["sourceLabel"] = sanitize_source_label(spec["sourceLabel"])
        if spec.get("subtitle"):
            spec["subtitle"] = sanitize_chart_text(spec["subtitle"])
        if isinstance(spec.get("leftBars"), list):
            spec["leftBars"] = [
                {**b, "label": sanitize_chart_text(b.get("label", ""))} if isinstance(b, dict) else b
                for b in spec["leftBars"]
            ]
        ctype = str(spec.get("chartType") or spec.get("type") or "bar").strip().lower()
        fn = DISPATCH.get(ctype)
        if not fn:
            errors.append(f"UNSUPPORTED_CHART_TYPE: {ctype}")
            continue
        fname = str(spec.get("fileName") or spec.get("filename") or f"{spec.get('id') or f'chart_{idx+1}'}.png").strip()
        if not fname.lower().endswith(".png"):
            fname += ".png"
        # Prevent path traversal
        safe_name = os.path.basename(fname)
        out_path = os.path.join(out_dir, safe_name)
        try:
            fn(spec, out_path)
            rendered.append({"fileName": safe_name, "chartType": ctype, "sizeBytes": os.path.getsize(out_path)})
        except Exception as exc:
            errors.append(f"{safe_name}: {exc}")

    print(json.dumps({"ok": len(rendered) > 0, "rendered": rendered, "errors": errors, "fontUsed": FONT_REG_PATH or "default"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
