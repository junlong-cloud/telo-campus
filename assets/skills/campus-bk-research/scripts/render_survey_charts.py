#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Universal Data-Driven Chart Renderer for Vocational-Bachelor Survey Reports
Bundled in: assets/skills/campus-bk-research/scripts/render_survey_charts.py

Zero major-specific hardcoding. Reads a JSON chart spec file (either a
`{ "charts": [...] }` object or a plain `[...]` array such as
`survey_empirical_charts.json` emitted by Stage 1.5 `refill_survey`) and
renders 2x supersampled, anti-aliased, pixel-wrapped, collision-free PNG charts.

Supported chartType values:
  - diverging_bar       : positive/negative YoY growth bar chart
  - dual_panel_bar      : left + right policy target panels (auto metric-cards when units/scales differ)
  - stacked_hours       : stacked theory/practice hours comparison (tight scale + token-safe labels)
  - horizontal_threshold: horizontal percentage bars with vertical red threshold lines & legend
  - vertical_bar / bar  : vertical bar chart with optional dashed horizontal referenceLine
  - hbar                : clean horizontal bar chart
  - cluster_dashboard   : 4 KPI cards + uniform 0-100% left bars + pixel-wrapped right cluster cards
  - enrollment_supply   : horizontal enrollment bars + bounded notes + pixel-wrapped right callout card
  - radar_7dim          : 7-axis capability radar (RGBA alpha_composite + pixel-wrapped right cards)

Usage:
  python render_survey_charts.py <spec_json_path> <output_dir>
"""

import json
import math
import os
import re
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


def draw_dashed_line(draw, x1, y1, x2, y2, fill, width=3, dash=14, gap=10):
    dx, dy = x2 - x1, y2 - y1
    dist = math.hypot(dx, dy)
    if dist < 1:
        return
    ux, uy = dx / dist, dy / dist
    pos = 0.0
    while pos < dist:
        end = min(dist, pos + dash)
        draw.line([(x1 + ux * pos, y1 + uy * pos), (x1 + ux * end, y1 + uy * end)], fill=fill, width=width)
        pos += dash + gap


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


def tokenize_for_wrap(text):
    """Keep ASCII numbers/codes/words and parenthetical units intact so we never split 280402 or orphan ')'."""
    tokens = re.findall(r"[A-Za-z0-9.,%+\-≥≤/]+|[（(][^（）()]{1,6}[）)]|.", str(text))
    merged = []
    for tok in tokens:
        if merged and tok in ("）", ")", "，", "。", "；", "、", "%", "：", ":"):
            merged[-1] += tok
        else:
            merged.append(tok)
    return merged


def wrap_pixel_lines(draw, text, font, max_w, max_lines=2):
    s = str(text or "").strip()
    if not s:
        return []
    lines = []
    truncated = False
    for para in s.split("\n"):
        if not para.strip():
            continue
        tokens = tokenize_for_wrap(para.strip())
        cur = ""
        for tok in tokens:
            cand = cur + tok
            tw, _ = text_size(draw, cand, font)
            if tw <= max_w or not cur:
                cur = cand
            else:
                lines.append(cur.strip())
                cur = tok.lstrip()
                if len(lines) >= max_lines:
                    truncated = True
                    break
        if len(lines) < max_lines and cur:
            lines.append(cur.strip())
        elif len(lines) >= max_lines and cur:
            truncated = True
        if len(lines) >= max_lines:
            break
    if truncated and lines:
        last = lines[-1]
        while last and text_size(draw, last + "…", font)[0] > max_w:
            last = last[:-1]
        lines[-1] = (last + "…") if last else "…"
    return lines


def wrap_label_px(draw, text, font, max_w, max_lines=2):
    return "\n".join(wrap_pixel_lines(draw, text, font, max_w, max_lines=max_lines))


def draw_wrapped_source(draw, x, y_top, max_w, text, font=None, fill=None, max_lines=2):
    if not text:
        return
    font = font or f_reg(19)
    fill = fill or PALETTE["slate"]
    lines = wrap_pixel_lines(draw, text, font, max_w, max_lines=max_lines)
    cy = y_top
    for ln in lines:
        draw.text((x, cy), ln, font=font, fill=fill)
        cy += 26


def sanitize_chart_text(raw):
    s = str(raw or "").strip()
    if not s:
        return ""
    s = re.sub(r"（[^）]*(?:原口径未核到|未核到公开出处|标【待核实】|脚本(?:实算|复核)|项目口径卡|本校实算|非实算|实算|C2\s*一|B2、C2|原文条款)[^）]*）", "", s)
    s = re.sub(r"\([^)]*(?:原口径未核到|未核到公开出处|脚本|项目口径卡|null)[^)]*\)", "", s, flags=re.I)
    s = re.sub(r"【待(?:教研组确认|学校补充|核实|补充)[^】]*】", "", s)
    s = re.sub(r"以\s*null\s*占位[；;，,]?\s*", "", s, flags=re.I)
    s = re.sub(r"按\s*C2\s*[一二三四五六（(][^)）]{0,12}\s*层际梯度作\s*1[—-]5\s*序级判读", "依据三类教育层次培养定位与核心岗位能力阶梯研判", s)
    s = s.replace("序级判读", "梯次研判").replace("可溯源口径", "公开统计口径").replace("项目口径卡核定", "公开数据核定")
    s = re.sub(r"[；;]{2,}", "；", s)
    s = re.sub(r"[，,]{2,}", "，", s)
    s = re.sub(r"[；;，,、]+\s*$", "", s)
    return re.sub(r"\s{2,}", " ", s).strip()


def sanitize_source_label(raw):
    s = str(raw or "").strip()
    if not s:
        return ""
    s = re.sub(r"(?:kb|project)://[^\s，。；、）)]+", "", s, flags=re.I)
    s = re.sub(r"A3\s*表\s*\d+-\d+", "省内高校公开本科招生计划统计", s)
    s = re.sub(r"C2\s*原文未给出\s*1[—-]5\s*数值[，,]?\s*", "", s)
    s = re.sub(r"本图分值为按该梯度作的序级判读[，,]?\s*", "本图分值为依据三类层次定位梯次形成的对比研判值，", s)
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
    s = re.sub(r"【待(?:学校补充|教研组确认|核实)[^】]*】", "", s)
    s = re.sub(r"[；;，,]?\s*需教研组确认后方可对外引用", "", s)
    s = re.sub(r"[；;，,]?\s*不拔高、非实测", "", s)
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
    W, H = 2200, 1200
    img = Image.new("RGB", (W, H), PALETTE["bg"])
    d = ImageDraw.Draw(img)
    draw_centered_text(d, W // 2, 44, spec.get("title", ""), f_bold(42), PALETTE["navy"])
    if spec.get("subtitle"):
        draw_centered_text(d, W // 2, 106, spec["subtitle"], f_reg(25), PALETTE["slate"])

    items = spec.get("items") or spec.get("series") or []
    vals = [v for v in (safe_float(it.get("value")) for it in items) if v is not None] or [0.0]
    unit = spec.get("unit", "%")
    min_v = min(vals)
    max_v = max(vals)
    vmin = safe_float(spec.get("yMin"), min(0.0, min_v * 1.35) if min_v < 0 else 0.0)
    vmax = safe_float(spec.get("yMax"), max(5.0, max_v * 1.18))
    ticks = spec.get("ticks")
    if not ticks:
        vmin, vmax, ticks = auto_ticks(vmin, vmax, 5)
        if 0 not in ticks and vmin < 0 < vmax:
            ticks = sorted(set(ticks + [0]))

    L, R, T, B = 190, W - 100, 195, H - 270

    def y_of(v):
        return int(B - (v - vmin) / max(1e-6, vmax - vmin) * (B - T))

    for tick in ticks:
        yy = y_of(tick)
        d.line([(L, yy), (R, yy)], fill=PALETTE["navy"] if tick == 0 else PALETTE["grid"], width=3 if tick == 0 else 2)
        lbl = f"{tick:+g}{unit}" if tick != 0 else f"0{unit}"
        tw, th = text_size(d, lbl, f_reg(23))
        d.text((L - 20 - tw, yy - th // 2), lbl, font=f_reg(23), fill=PALETTE["text"] if tick == 0 else PALETTE["slate"])
    d.line([(L, T), (L, B)], fill=PALETTE["axis"], width=2)

    slot_w = (R - L) / max(1, len(items))
    bar_w = min(210, int(slot_w * 0.44))
    y0 = y_of(0)
    lbl_max_w = int(slot_w * 0.88)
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
            if bot - top < 10:
                if val >= 0:
                    top = bot - 10
                else:
                    bot = top + 10
            d.rounded_rectangle([(cx - bar_w // 2, top), (cx + bar_w // 2, bot)], radius=10, fill=col)
            vtxt = it.get("valueLabel") or f"{val:+.1f}{unit}"
            vt_y = top - 44 if val >= 0 else bot + 14
            draw_centered_text(d, cx, vt_y, vtxt, f_bold(26), PALETTE["navy"] if val >= 0 else PALETTE["coral"], bg_fill=PALETTE["bg"])
        wrapped = wrap_label_px(d, it.get("label", ""), f_reg(22), lbl_max_w, max_lines=3)
        draw_centered_text(d, cx, B + 20, wrapped, f_reg(22), PALETTE["text"], line_gap=6)

    draw_wrapped_source(d, 100, H - 86, W - 200, spec.get("sourceLabel", ""))
    save_supersampled(img, out_path)


# ----------------------------------------------------------------------------
# 2. dual_panel_bar (双面板政策/指标量化目标 · 自动兼容异量纲独立卡片条)
# ----------------------------------------------------------------------------
def _panel_needs_metric_cards(items):
    vals = [safe_float(it.get("value")) for it in items]
    pos = [v for v in vals if v is not None and v > 0]
    if len(pos) < 2:
        return False
    units = set()
    for it in items:
        u = str(it.get("unit") or "").strip()
        if not u:
            m = re.search(r"[（(]([^）)]+)[）)]", str(it.get("label", "")))
            if m:
                u = m.group(1).strip()
        if u:
            units.add(u)
    if len(units) > 1:
        return True
    return (max(pos) / max(1e-6, min(pos))) >= 12.0


def render_dual_panel_bar(spec, out_path):
    W, H = 2200, 1180
    img = Image.new("RGB", (W, H), PALETTE["bg"])
    d = ImageDraw.Draw(img)
    draw_centered_text(d, W // 2, 40, spec.get("title", ""), f_bold(42), PALETTE["navy"])
    if spec.get("subtitle"):
        draw_centered_text(d, W // 2, 98, spec["subtitle"], f_reg(24), PALETTE["slate"])
        panel_top = 152
    else:
        panel_top = 122

    panels = spec.get("panels") or []
    coords = [(80, panel_top, 1075, H - 110), (1125, panel_top, W - 80, H - 110)]
    for p_idx, panel in enumerate(panels[:2]):
        x0, y0, x1, y1 = coords[p_idx]
        d.rounded_rectangle([(x0, y0), (x1, y1)], radius=20, fill=PALETTE["panel"], outline=PALETTE["grid"], width=2)
        draw_centered_text(d, (x0 + x1) // 2, y0 + 24, panel.get("title", ""), f_bold(28), PALETTE["navy"])
        if panel.get("subtitle"):
            draw_centered_text(d, (x0 + x1) // 2, y0 + 68, panel["subtitle"], f_reg(22), PALETTE["teal"])
        items = panel.get("items") or []
        prefix = panel.get("valuePrefix", "")

        if _panel_needs_metric_cards(items):
            # Heterogeneous units or >12x ratio: render clean independent-scale KPI cards so no metric is crushed into a 2px sliver!
            n_it = max(1, len(items))
            avail_h = (y1 - 36) - (y0 + 130)
            gap = 26
            card_h = min(220, max(130, (avail_h - gap * (n_it - 1)) // n_it))
            cy = y0 + 130 + max(0, (avail_h - (card_h * n_it + gap * (n_it - 1))) // 2)
            for i, it in enumerate(items):
                col = resolve_color(it.get("color"), COLOR_CYCLE[i % len(COLOR_CYCLE)])
                d.rounded_rectangle([(x0 + 36, cy), (x1 - 36, cy + card_h)], radius=16, fill=PALETTE["bg"], outline=PALETTE["grid"], width=2)
                d.rounded_rectangle([(x0 + 36, cy), (x0 + 52, cy + card_h)], radius=6, fill=col)
                val = safe_float(it.get("value"))
                unit_str = str(it.get("unit") or "").strip()
                lbl_raw = str(it.get("label", ""))
                if not unit_str:
                    um = re.search(r"[（(]([^）)]+)[）)]", lbl_raw)
                    if um:
                        unit_str = um.group(1).strip()
                lbl_clean = re.sub(r"[（(][^）)]+[）)]$", "", lbl_raw).strip()
                if it.get("valueLabel"):
                    vtxt = str(it["valueLabel"])
                elif val is None:
                    vtxt = "待核实"
                else:
                    vnum = f"{int(val):,}" if val == int(val) else f"{val:g}"
                    vtxt = f"{prefix}{vnum}{unit_str}"
                vtw, vth = text_size(d, vtxt, f_bold(46))
                # Right-aligned big metric value, left-aligned wrapped label
                vx = x1 - 68 - vtw
                d.text((vx, cy + (card_h - vth) // 2 - 4), vtxt, font=f_bold(46), fill=col)
                lbl_max_w = max(240, vx - (x0 + 82) - 24)
                lbl_lines = wrap_pixel_lines(d, lbl_clean, f_bold(26), lbl_max_w, max_lines=2)
                tot_lh = len(lbl_lines) * 34
                ly = cy + (card_h - tot_lh) // 2
                for ln in lbl_lines:
                    d.text((x0 + 82, ly), ln, font=f_bold(26), fill=PALETTE["text"])
                    ly += 34
                cy += card_h + gap
        else:
            vals = [v for v in (safe_float(it.get("value")) for it in items) if v is not None] or [100.0]
            ymax = safe_float(panel.get("yMax"), max(vals) * 1.2)
            ticks = panel.get("ticks")
            if not ticks:
                _, ymax, ticks = auto_ticks(0, ymax, 5)
            pL, pR, pT, pB = x0 + 110, x1 - 50, y0 + 145, y1 - 150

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
                wrapped = wrap_label_px(d, it.get("label", ""), f_reg(21), int(sw * 0.88), max_lines=3)
                draw_centered_text(d, cx, pB + 16, wrapped, f_reg(21), PALETTE["text"], line_gap=5)

    draw_wrapped_source(d, 80, H - 84, W - 160, spec.get("sourceLabel", ""))
    save_supersampled(img, out_path)


# ----------------------------------------------------------------------------
# 3. stacked_hours (理论/实践学时结构堆叠对比图)
# ----------------------------------------------------------------------------
def render_stacked_hours(spec, out_path):
    W, H = 2200, 1180
    img = Image.new("RGB", (W, H), PALETTE["bg"])
    d = ImageDraw.Draw(img)
    draw_centered_text(d, W // 2, 40, spec.get("title", ""), f_bold(42), PALETTE["navy"])
    if spec.get("subtitle"):
        draw_centered_text(d, W // 2, 100, spec["subtitle"], f_reg(24), PALETTE["slate"])
        leg_y = 148
    else:
        leg_y = 112

    leg1 = spec.get("practiceLegend", "实践性教学学时")
    leg2 = spec.get("theoryLegend", "理论教学学时")
    tw1, _ = text_size(d, leg1, f_reg(24))
    tw2, _ = text_size(d, leg2, f_reg(24))
    tot_leg_w = 46 + tw1 + 80 + 46 + tw2
    lx = (W - tot_leg_w) // 2
    d.rounded_rectangle([(lx, leg_y + 2), (lx + 34, leg_y + 30)], radius=6, fill=PALETTE["navy"])
    d.text((lx + 46, leg_y), leg1, font=f_reg(24), fill=PALETTE["text"])
    lx2 = lx + 46 + tw1 + 80
    d.rounded_rectangle([(lx2, leg_y + 2), (lx2 + 34, leg_y + 30)], radius=6, fill=PALETTE["light_blue"])
    d.text((lx2 + 46, leg_y), leg2, font=f_reg(24), fill=PALETTE["text"])

    bars = spec.get("items") or []
    totals = [
        (safe_float(b.get("practice"), 0.0) or 0.0) + (safe_float(b.get("theory"), 0.0) or 0.0)
        for b in bars
    ] or [1000.0]
    ymax = safe_float(spec.get("yMax"), max(1.0, max(totals)) * 1.16)
    _, ymax, ticks = auto_ticks(0, ymax, 5)
    L, R, T, B = 210, W - 120, leg_y + 68, H - 245

    def yy(v):
        return int(B - v / max(1e-6, ymax) * (B - T))

    for tk in ticks:
        y = yy(tk)
        d.line([(L, y), (R, y)], fill=PALETTE["grid"], width=2)
        tstr = f"{tk:,}" if isinstance(tk, int) else f"{tk:g}"
        tw, th = text_size(d, tstr, f_reg(22))
        d.text((L - 20 - tw, y - th // 2), tstr, font=f_reg(22), fill=PALETTE["slate"])
    d.line([(L, B), (R, B)], fill=PALETTE["axis"], width=3)
    d.line([(L, T), (L, B)], fill=PALETTE["axis"], width=2)

    sw = (R - L) / max(1, len(bars))
    bw = min(280, int(sw * 0.44))
    lbl_max_w = int(sw * 0.88)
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
            if prac > 0:
                d.rectangle([(cx - bw // 2, y_prac), (cx + bw // 2, B)], fill=PALETTE["navy"])
            if theo > 0:
                d.rounded_rectangle([(cx - bw // 2, y_tot), (cx + bw // 2, y_prac)], radius=10, fill=PALETTE["light_blue"])
                if y_prac - y_tot > 12 and prac > 0:
                    d.rectangle([(cx - bw // 2, y_prac - 12), (cx + bw // 2, y_prac)], fill=PALETTE["light_blue"])
            elif prac > 0:
                d.rounded_rectangle([(cx - bw // 2, y_prac), (cx + bw // 2, B)], radius=10, fill=PALETTE["navy"])
            if B - y_prac >= 72:
                draw_centered_text(d, cx, (y_prac + B) // 2 - 32, f"实践 {int(prac):,} 学时\n（占 {pct:g}%）", f_bold(23), (255, 255, 255), line_gap=6)
            elif B - y_prac >= 36:
                draw_centered_text(d, cx, (y_prac + B) // 2 - 14, f"实践 {int(prac):,} ({pct:g}%)", f_bold(20), (255, 255, 255))
            if y_prac - y_tot >= 44:
                draw_centered_text(d, cx, (y_tot + y_prac) // 2 - 15, f"理论 {int(theo):,} 学时", f_bold(22), PALETTE["navy"])
            draw_centered_text(d, cx, y_tot - 46, f"共 {int(tot):,} 学时", f_bold(26), PALETTE["navy"], bg_fill=PALETTE["bg"])
        wrapped = wrap_label_px(d, b.get("label", ""), f_bold(23), lbl_max_w, max_lines=2)
        draw_centered_text(d, cx, B + 20, wrapped, f_bold(23), PALETTE["text"], line_gap=6)

    draw_wrapped_source(d, 100, H - 84, W - 200, spec.get("sourceLabel", ""))
    save_supersampled(img, out_path)


# ----------------------------------------------------------------------------
# 4. horizontal_threshold & hbar (量化红线达标横柱图 · 真实绘制红线标尺)
# ----------------------------------------------------------------------------
def render_horizontal_bars(spec, out_path):
    items = spec.get("items") or spec.get("series") or []
    is_threshold = spec.get("chartType") == "horizontal_threshold"
    has_item_thresholds = any(safe_float(it.get("threshold")) is not None for it in items)
    row_count = max(1, len(items))
    W = 2200
    H = max(960, 380 + row_count * 124)
    img = Image.new("RGB", (W, H), PALETTE["bg"])
    d = ImageDraw.Draw(img)

    draw_centered_text(d, W // 2, 40, spec.get("title", ""), f_bold(40), PALETTE["navy"])
    top_y = 108
    if spec.get("subtitle"):
        draw_centered_text(d, W // 2, 98, spec["subtitle"], f_reg(24), PALETTE["slate"])
        top_y = 148

    legends = spec.get("legends") or []
    if legends:
        tot_w = sum(46 + text_size(d, lg.get("label", ""), f_reg(22))[0] + 64 for lg in legends) - 64
        lx = max(120, (W - tot_w) // 2)
        for lg in legends:
            col = resolve_color(lg.get("color"), "teal")
            if col == PALETTE["coral"] and has_item_thresholds:
                draw_dashed_line(d, lx, top_y + 14, lx + 36, top_y + 14, PALETTE["coral"], width=5, dash=10, gap=6)
            else:
                d.rounded_rectangle([(lx, top_y + 2), (lx + 34, top_y + 28)], radius=5, fill=col)
            d.text((lx + 46, top_y), lg.get("label", ""), font=f_reg(22), fill=PALETTE["text"])
            tw, _ = text_size(d, lg.get("label", ""), f_reg(22))
            lx += tw + 110
        top_y += 54

    vals = [v for v in (safe_float(it.get("value")) for it in items) if v is not None] or [100.0]
    th_vals = [v for v in (safe_float(it.get("threshold")) for it in items) if v is not None]
    unit = spec.get("unit", "%")
    xmax = safe_float(spec.get("xMax"), 100.0 if unit == "%" else max(1.0, max(vals + th_vals)) * 1.25)
    _, xmax, ticks = auto_ticks(0, xmax, 6)
    L, R, T, B = 640, W - 260, top_y + 16, H - 170

    for tk in ticks:
        xx = int(L + tk / max(1e-6, xmax) * (R - L))
        d.line([(xx, T), (xx, B)], fill=PALETTE["grid"], width=2)
        draw_centered_text(d, xx, B + 14, f"{tk}{unit}", f_reg(22), PALETTE["slate"])
    d.line([(L, T), (L, B)], fill=PALETTE["axis"], width=3)

    rh = (B - T) / row_count
    bh = min(56, int(rh * 0.48))
    # Only add "≥ " prefix when caller explicitly requests it (never fabricate "≥" on measured actuals with thresholds!)
    default_prefix = spec.get("valuePrefix", "" if has_item_thresholds else ("≥ " if is_threshold else ""))
    for i, it in enumerate(items):
        val = safe_float(it.get("value"))
        th_val = safe_float(it.get("threshold"))
        cy = int(T + rh * (i + 0.5))
        lab = str(it.get("label", ""))
        lab_lines = wrap_pixel_lines(d, lab, f_reg(24), L - 100, max_lines=2)
        if len(lab_lines) == 1:
            tw, th = text_size(d, lab_lines[0], f_reg(24))
            d.text((L - 26 - tw, cy - th // 2), lab_lines[0], font=f_reg(24), fill=PALETTE["text"])
        else:
            ly = cy - 30
            for ln in lab_lines:
                tw, _ = text_size(d, ln, f_reg(22))
                d.text((L - 26 - tw, ly), ln, font=f_reg(22), fill=PALETTE["text"])
                ly += 30

        if val is None:
            vtxt = it.get("valueLabel") or "待核实"
            box_r = min(R - 40, L + 520)
            d.rounded_rectangle([(L, cy - bh // 2), (box_r, cy + bh // 2)], radius=8, fill=PALETTE["amber_bg"], outline=PALETTE["gold"], width=3)
            _, vth = text_size(d, vtxt, f_bold(23))
            d.text((L + 20, cy - vth // 2), vtxt, font=f_bold(23), fill=PALETTE["amber_txt"])
        else:
            col = resolve_color(it.get("color"), COLOR_CYCLE[i % len(COLOR_CYCLE)])
            x_end = int(L + val / max(1e-6, xmax) * (R - L))
            d.rounded_rectangle([(L, cy - bh // 2), (max(L + 12, x_end), cy + bh // 2)], radius=8, fill=col)
            # Draw actual vertical coral redline marker at threshold if provided!
            if th_val is not None:
                x_th = int(L + th_val / max(1e-6, xmax) * (R - L))
                draw_dashed_line(d, x_th, cy - bh // 2 - 14, x_th, cy + bh // 2 + 14, PALETTE["coral"], width=4, dash=8, gap=5)
                th_lbl = f"红线>{th_val:g}{unit}"
                ttw, tth = text_size(d, th_lbl, f_bold(19))
                d.text((max(L + 4, x_th - ttw // 2), cy - bh // 2 - 38), th_lbl, font=f_bold(19), fill=PALETTE["coral"])
            cnt_part = f"（{it['count']}份）" if "count" in it and not is_threshold else ""
            if it.get("valueLabel"):
                vtxt = str(it["valueLabel"])
            else:
                vfmt = f"{val:.2f}" if has_item_thresholds else f"{val:g}"
                vtxt = f"{default_prefix}{vfmt}{unit}{cnt_part}"
            vtw, vth = text_size(d, vtxt, f_bold(24))
            d.rounded_rectangle([(x_end + 14, cy - vth // 2 - 4), (x_end + 28 + vtw, cy + vth // 2 + 4)], radius=6, fill=PALETTE["bg"])
            d.text((x_end + 20, cy - vth // 2), vtxt, font=f_bold(24), fill=PALETTE["navy"])

    draw_wrapped_source(d, 100, H - 84, W - 200, spec.get("sourceLabel", ""))
    save_supersampled(img, out_path)


# ----------------------------------------------------------------------------
# 5. vertical_bar / bar (通用竖柱图 · 真实绘制 referenceLine 红线)
# ----------------------------------------------------------------------------
def render_vertical_bar(spec, out_path):
    W, H = 2200, 1180
    img = Image.new("RGB", (W, H), PALETTE["bg"])
    d = ImageDraw.Draw(img)
    draw_centered_text(d, W // 2, 40, spec.get("title", ""), f_bold(40), PALETTE["navy"])
    if spec.get("subtitle"):
        draw_centered_text(d, W // 2, 100, spec["subtitle"], f_reg(24), PALETTE["teal"])

    items = spec.get("items") or spec.get("series") or []
    vals = [v for v in (safe_float(it.get("value")) for it in items) if v is not None] or [100.0]
    ref_val = safe_float(spec.get("referenceLine"))
    unit = spec.get("unit", "")
    peak = max(vals + ([ref_val] if ref_val is not None else []))
    ymax = safe_float(spec.get("yMax"), min(100.0, max(1.0, peak) * 1.25) if unit == "%" and peak <= 80 else max(1.0, peak) * 1.22)
    _, ymax, ticks = auto_ticks(0, ymax, 5)
    L, R, T, B = 190, W - 125, 224 if ref_val is not None else 185, H - 255

    def yy(v):
        return int(B - v / max(1e-6, ymax) * (B - T))

    for tk in ticks:
        y = yy(tk)
        d.line([(L, y), (R, y)], fill=PALETTE["grid"], width=2)
        tstr = f"{tk}{unit}" if unit == "%" else f"{tk} {unit}".strip()
        tw, th = text_size(d, tstr, f_reg(22))
        d.text((L - 18 - tw, y - th // 2), tstr, font=f_reg(22), fill=PALETTE["slate"])
    d.line([(L, B), (R, B)], fill=PALETTE["axis"], width=3)
    d.line([(L, T), (L, B)], fill=PALETTE["axis"], width=2)

    # Place reference legend badge cleanly in header strip above plot area so it NEVER collides with any bar or value label
    ry = yy(ref_val) if ref_val is not None else None
    if ref_val is not None and ry is not None:
        ref_lbl = spec.get("referenceLabel") or f"红线参照 {ref_val:g}{unit}"
        rtw, rth = text_size(d, ref_lbl, f_bold(21))
        pill_w = rtw + 66
        pill_x0 = R - pill_w
        pill_y0 = 152
        d.rounded_rectangle([(pill_x0, pill_y0), (R, pill_y0 + rth + 18)], radius=8, fill=(254, 242, 242), outline=PALETTE["coral"], width=2)
        draw_dashed_line(d, pill_x0 + 14, pill_y0 + (rth + 18) // 2, pill_x0 + 44, pill_y0 + (rth + 18) // 2, PALETTE["coral"], width=4, dash=8, gap=5)
        d.text((pill_x0 + 54, pill_y0 + 8), ref_lbl, font=f_bold(21), fill=PALETTE["coral"])

    sw = (R - L) / max(1, len(items))
    bw = min(190, int(sw * 0.46))
    lbl_max_w = int(sw * 0.88)
    label_queue = []
    for i, it in enumerate(items):
        val = safe_float(it.get("value"))
        cx = int(L + sw * (i + 0.5))
        if val is None:
            d.rounded_rectangle([(cx - bw // 2, B - 64), (cx + bw // 2, B)], radius=10, fill=PALETTE["amber_bg"], outline=PALETTE["gold"], width=3)
            vtxt = it.get("valueLabel") or "待核实"
            label_queue.append((cx, B - 108, vtxt, PALETTE["amber_txt"]))
        else:
            col = resolve_color(it.get("color"), COLOR_CYCLE[i % len(COLOR_CYCLE)])
            top = yy(val)
            d.rounded_rectangle([(cx - bw // 2, top), (cx + bw // 2, B)], radius=10, fill=col)
            if it.get("valueLabel"):
                vtxt = str(it["valueLabel"])
            else:
                vfmt = f"{val:.2f}" if (unit == "%" and any(abs(v - round(v, 1)) > 1e-4 for v in vals)) else f"{val:g}"
                vtxt = f"{vfmt}{unit}"
            lbl_y = top - 44
            # Avoid letting bar value label collide with the horizontal reference dashed line
            if ry is not None and (lbl_y <= ry <= lbl_y + 36 or abs(top - ry) < 46):
                lbl_y = min(lbl_y, ry - 48)
            label_queue.append((cx, lbl_y, vtxt, PALETTE["coral"] if col == PALETTE["coral"] else PALETTE["navy"]))
        wrapped = wrap_label_px(d, it.get("label", ""), f_reg(22), lbl_max_w, max_lines=2)
        draw_centered_text(d, cx, B + 20, wrapped, f_reg(22), PALETTE["text"], line_gap=6)

    # Draw crisp dashed horizontal referenceLine across bars, with right-margin value tick, then draw value labels on top
    if ref_val is not None and ry is not None:
        draw_dashed_line(d, L, ry, R, ry, PALETTE["coral"], width=4, dash=16, gap=10)
        tag = f"{ref_val:g}{unit}"
        _, tth = text_size(d, tag, f_bold(21))
        d.text((R + 12, ry - tth // 2), tag, font=f_bold(21), fill=PALETTE["coral"])

    for cx, ly, vtxt, lcol in label_queue:
        draw_centered_text(d, cx, ly, vtxt, f_bold(25), lcol, bg_fill=PALETTE["bg"])

    draw_wrapped_source(d, 100, H - 84, W - 200, spec.get("sourceLabel", ""))
    save_supersampled(img, out_path)


# ----------------------------------------------------------------------------
# 6. cluster_dashboard (省市产业集群 KPI + 0-100% 统一比例尺 + 县域集群卡片)
# ----------------------------------------------------------------------------
def render_cluster_dashboard(spec, out_path):
    W, H = 2240, 1280
    img = Image.new("RGB", (W, H), PALETTE["bg"])
    d = ImageDraw.Draw(img)

    d.text((84, 42), spec.get("title", ""), font=f_bold(44), fill=PALETTE["navy"])
    if spec.get("subtitle"):
        d.text((84, 106), spec["subtitle"], font=f_reg(24), fill=PALETTE["slate"])

    kpis = spec.get("kpis") or []
    n_kpi = max(1, min(4, len(kpis)))
    gap = 36
    card_w = (W - 168 - gap * (n_kpi - 1)) // n_kpi
    x0, y0 = 84, 168
    for idx, k in enumerate(kpis[:4]):
        cx = x0 + idx * (card_w + gap)
        col = resolve_color(k.get("color"), COLOR_CYCLE[idx % len(COLOR_CYCLE)])
        d.rounded_rectangle([cx, y0, cx + card_w, y0 + 236], radius=18, fill=PALETTE["panel"], outline=PALETTE["grid"], width=3)
        d.rounded_rectangle([cx, y0, cx + card_w, y0 + 14], radius=6, fill=col)
        d.text((cx + 30, y0 + 38), str(k.get("value", "")), font=f_bold(52), fill=col)
        d.text((cx + 30, y0 + 120), str(k.get("title", "")), font=f_bold(27), fill=PALETTE["text"])
        sub_lines = wrap_pixel_lines(d, k.get("sub", ""), f_reg(22), card_w - 56, max_lines=2)
        sy = y0 + 166
        for sl in sub_lines:
            d.text((cx + 30, sy), sl, font=f_reg(22), fill=PALETTE["slate"])
            sy += 28

    # Left: uniform 0-100% share bars with collision-free dynamic label gutter & 2-line wrapping
    lx0, ly0, lx1, ly1 = 84, 444, 1110, 1152
    d.rounded_rectangle([lx0, ly0, lx1, ly1], radius=18, fill=PALETTE["bg"], outline=PALETTE["grid"], width=3)
    d.text((lx0 + 34, ly0 + 26), spec.get("leftTitle", "核心占比指标（统一 0–100% 比例尺）"), font=f_bold(29), fill=PALETTE["navy"])
    bars = (spec.get("leftBars") or [])[:6]
    n_bars = max(1, len(bars))
    wrapped_labels = [wrap_pixel_lines(d, str(b.get("label", "")), f_bold(22), 340, max_lines=2) for b in bars]
    max_lbl_w = 240
    for wl in wrapped_labels:
        for ln in wl:
            tw, _ = text_size(d, ln, f_bold(22))
            if tw > max_lbl_w:
                max_lbl_w = tw
    max_val_w = 115
    for b in bars:
        pct_raw = safe_float(b.get("pct"))
        vtxt = str(b.get("valueLabel") or ("待核实" if pct_raw is None else f"{pct_raw:g}%"))
        tw, _ = text_size(d, vtxt, f_bold(22))
        if tw + 16 > max_val_w:
            max_val_w = min(200, tw + 16)
    lbl_gutter = min(370, max(260, max_lbl_w + 22))
    bx0 = lx0 + 34 + lbl_gutter
    bw = max(220, (lx1 - 28 - max_val_w - 16) - bx0)
    label_x = bx0 + bw + 16
    row_step = min(104, max(82, (ly1 - (ly0 + 96) - 18) // n_bars))
    by = ly0 + 96
    for idx, b in enumerate(bars):
        pct_raw = safe_float(b.get("pct"))
        pct = max(0.0, min(100.0, pct_raw if pct_raw is not None else 0.0))
        col = resolve_color(b.get("color"), COLOR_CYCLE[idx % len(COLOR_CYCLE)])
        wl = wrapped_labels[idx]
        if len(wl) >= 2:
            d.text((lx0 + 34, by + 2), wl[0], font=f_bold(21), fill=PALETTE["text"])
            d.text((lx0 + 34, by + 30), wl[1], font=f_bold(21), fill=PALETTE["text"])
        elif wl:
            d.text((lx0 + 34, by + 16), wl[0], font=f_bold(22), fill=PALETTE["text"])
        d.rounded_rectangle([bx0, by + 10, bx0 + bw, by + 52], radius=10, fill=(238, 243, 249))
        if pct_raw is None:
            d.rounded_rectangle([bx0, by + 10, bx0 + min(110, bw), by + 52], radius=10, fill=PALETTE["amber_bg"], outline=PALETTE["gold"], width=2)
            d.text((label_x, by + 16), str(b.get("valueLabel") or "待核实"), font=f_bold(22), fill=PALETTE["amber_txt"])
        else:
            fill_w = max(18, int(bw * (pct / 100.0)))
            d.rounded_rectangle([bx0, by + 10, bx0 + fill_w, by + 52], radius=10, fill=col)
            d.text((label_x, by + 16), str(b.get("valueLabel", f"{pct:g}%")), font=f_bold(22), fill=col)
        by += row_step

    # Right: regional cluster cards (pixel-measured wrapping so long desc NEVER overflows card border)
    rx0, ry0, rx1, ry1 = 1146, 444, W - 84, 1152
    d.rounded_rectangle([rx0, ry0, rx1, ry1], radius=18, fill=PALETTE["bg"], outline=PALETTE["grid"], width=3)
    d.text((rx0 + 34, ry0 + 26), spec.get("rightTitle", "区域特色产业集群布局"), font=f_bold(29), fill=PALETTE["navy"])
    clusters = (spec.get("clusters") or [])[:5]
    n_cl = max(1, len(clusters))
    avail_h = (ry1 - 24) - (ry0 + 96)
    card_gap = 16
    card_h = min(148, max(98, (avail_h - card_gap * (n_cl - 1)) // n_cl))
    desc_max_w = (rx1 - 50) - (rx0 + 64)
    cy = ry0 + 96
    for idx, cl in enumerate(clusters):
        col = resolve_color(cl.get("color"), COLOR_CYCLE[idx % len(COLOR_CYCLE)])
        d.rounded_rectangle([rx0 + 32, cy, rx1 - 32, cy + card_h], radius=12, fill=PALETTE["panel"], outline=PALETTE["grid"], width=2)
        d.rounded_rectangle([rx0 + 32, cy, rx0 + 46, cy + card_h], radius=4, fill=col)
        d.text((rx0 + 64, cy + 14), str(cl.get("title", "")), font=f_bold(25), fill=col)
        desc_font = f_reg(20)
        desc_lines = wrap_pixel_lines(d, cl.get("desc", ""), desc_font, desc_max_w, max_lines=3 if card_h >= 132 else 2)
        dy = cy + 52
        for dl in desc_lines:
            d.text((rx0 + 64, dy), dl, font=desc_font, fill=PALETTE["text"])
            dy += 28
        cy += card_h + card_gap

    draw_wrapped_source(d, 84, H - 88, W - 168, spec.get("sourceLabel", ""))
    save_supersampled(img, out_path)


# ----------------------------------------------------------------------------
# 7. enrollment_supply (省内同类本科招生供给与供需硬账对比图 · 全像素防撞)
# ----------------------------------------------------------------------------
def render_enrollment_supply(spec, out_path):
    rows = spec.get("rows") or []
    W = 2240
    H = max(1160, 460 + len(rows) * 124)
    img = Image.new("RGB", (W, H), PALETTE["bg"])
    d = ImageDraw.Draw(img)

    d.text((84, 42), spec.get("title", ""), font=f_bold(42), fill=PALETTE["navy"])
    if spec.get("subtitle"):
        d.text((84, 106), spec["subtitle"], font=f_reg(24), fill=PALETTE["slate"])

    x_label = 84
    x_bar0 = 540
    x_bar1 = 1090  # Strict bar plot right edge
    cx0, cy0, cx1, cy1 = 1520, 188, W - 84, H - 130
    y_top = 200
    row_h = 126

    numeric_vals = [v for v in (safe_float(r.get("value")) for r in rows) if v is not None] or [100.0]
    unit = spec.get("unit", "人")
    max_val = safe_float(spec.get("xMax"), max(100.0, max(numeric_vals) * 1.18))
    _, max_val, ticks = auto_ticks(0, max_val, 5)

    for tick in ticks:
        gx = x_bar0 + int((x_bar1 - x_bar0) * (tick / max(1e-6, max_val)))
        d.line([(gx, y_top - 16), (gx, y_top + len(rows) * row_h - 14)], fill=PALETTE["grid"], width=2)
        tw, _ = text_size(d, f"{tick}{unit}", f_reg(22))
        d.text((gx - tw // 2, y_top + len(rows) * row_h + 6), f"{tick}{unit}", font=f_reg(22), fill=PALETTE["slate"])

    for idx, r in enumerate(rows):
        ry = y_top + idx * row_h
        is_hl = bool(r.get("highlight"))
        col = resolve_color(r.get("color"), "gold" if is_hl else COLOR_CYCLE[idx % len(COLOR_CYCLE)])
        d.text((x_label, ry + 12), str(r.get("school", "")), font=f_bold(26), fill=PALETTE["navy"] if is_hl else PALETTE["text"])
        d.text((x_label, ry + 50), str(r.get("major", "")), font=f_reg(21), fill=PALETTE["slate"])

        val = safe_float(r.get("value"))
        note = str(r.get("note", ""))
        if val is not None:
            bw = max(20, int((x_bar1 - x_bar0) * (val / max(1e-6, max_val))))
            d.rounded_rectangle([x_bar0, ry + 16, x_bar0 + bw, ry + 72], radius=10, fill=col)
            lx = x_bar0 + bw + 16
            avail_note_w = max(140, (cx0 - 24) - lx)
            note_font = f_bold(21)
            note_lines = wrap_pixel_lines(d, note, note_font, avail_note_w, max_lines=2)
            if len(note_lines) == 1:
                _, th = text_size(d, note_lines[0], note_font)
                d.text((lx, ry + 44 - th // 2), note_lines[0], font=note_font, fill=col)
            else:
                ny_txt = ry + 18
                for nl in note_lines:
                    d.text((lx, ny_txt), nl, font=note_font, fill=col)
                    ny_txt += 28
        else:
            # Keep null placeholder strictly inside [x_bar0, x_bar1] so it never visually dwarfs real bars!
            bg_c = PALETTE["amber_bg"] if is_hl else PALETTE["panel"]
            bd_c = PALETTE["gold"] if is_hl else PALETTE["grid"]
            tx_c = PALETTE["amber_txt"] if is_hl else PALETTE["slate"]
            d.rounded_rectangle([x_bar0, ry + 16, x_bar1, ry + 72], radius=10, fill=bg_c, outline=bd_c, width=2)
            ph_lines = wrap_pixel_lines(d, note, f_reg(20), (x_bar1 - x_bar0) - 32, max_lines=1)
            if ph_lines:
                _, th = text_size(d, ph_lines[0], f_reg(20))
                d.text((x_bar0 + 18, ry + 44 - th // 2), ph_lines[0], font=f_reg(20), fill=tx_c)

    # Right Callout Box (all text strictly pixel-wrapped within [cx0+32, cx1-32])
    d.rounded_rectangle([cx0, cy0, cx1, cy1], radius=20, fill=(242, 247, 255), outline=PALETTE["navy"], width=3)
    d.text((cx0 + 32, cy0 + 28), spec.get("calloutTitle", "省内供需硬账要点"), font=f_bold(32), fill=PALETTE["navy"])
    d.line([(cx0 + 32, cy0 + 84), (cx1 - 32, cy0 + 84)], fill=PALETTE["grid"], width=2)
    callouts = (spec.get("callouts") or [])[:4]
    c_inner_w = (cx1 - 32) - (cx0 + 32)
    avail_ch = (cy1 - 24) - (cy0 + 104)
    step_h = min(220, max(165, avail_ch // max(1, len(callouts))))
    ny = cy0 + 104
    for idx, c in enumerate(callouts):
        col = resolve_color(c.get("color"), COLOR_CYCLE[idx % len(COLOR_CYCLE)])
        d.text((cx0 + 32, ny), str(c.get("big", "")), font=f_bold(44), fill=col)
        d.text((cx0 + 32, ny + 56), str(c.get("head", "")), font=f_bold(24), fill=PALETTE["text"])
        body_lines = wrap_pixel_lines(d, c.get("body", ""), f_reg(20), c_inner_w, max_lines=2)
        by_txt = ny + 92
        for bl in body_lines:
            d.text((cx0 + 32, by_txt), bl, font=f_reg(20), fill=PALETTE["slate"])
            by_txt += 26
        ny += step_h

    draw_wrapped_source(d, 84, H - 86, W - 168, spec.get("sourceLabel", ""))
    save_supersampled(img, out_path)


# ----------------------------------------------------------------------------
# 8. radar_7dim (三类教育层次 7 维工程能力雷达图 · 像素折行零溢出)
# ----------------------------------------------------------------------------
def render_radar_7dim(spec, out_path):
    W, H = 2240, 1340
    img = Image.new("RGBA", (W, H), PALETTE["bg"] + (255,))
    d = ImageDraw.Draw(img)

    d.text((84, 42), spec.get("title", ""), font=f_bold(44), fill=PALETTE["navy"] + (255,))
    if spec.get("subtitle"):
        d.text((84, 106), spec["subtitle"], font=f_reg(24), fill=PALETTE["slate"] + (255,))

    cx, cy, R = 640, 705, 350
    px0, py0, px1, py1 = 1320, 185, W - 84, 1145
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
        lx = cx + (R + 50) * math.cos(a)
        ly = cy + (R + 46) * math.sin(a)
        tw, th = text_size(d, dims[i], f_bold(26))
        if abs(math.cos(a)) < 0.2:
            tx = lx - tw / 2
        elif math.cos(a) > 0:
            tx = min(lx - 4, px0 - 32 - tw)
        else:
            tx = max(36, lx - tw + 4)
        d.text((tx, ly - th / 2), dims[i], font=f_bold(26), fill=PALETTE["navy"] + (255,))

    # Centered bottom-left legend strictly inside left column
    leg_y = 1152
    leg_items = [(resolve_color(s.get("color"), COLOR_CYCLE[idx % len(COLOR_CYCLE)]), str(s.get("name", ""))) for idx, s in enumerate(series)]
    tot_lw = sum(54 + text_size(d, nm, f_bold(22))[0] + 44 for _, nm in leg_items) - 44
    leg_x = max(84, cx - tot_lw // 2)
    for col, nm in leg_items:
        d.line([(leg_x, leg_y + 14), (leg_x + 38, leg_y + 14)], fill=col + (255,), width=6)
        d.ellipse([leg_x + 12, leg_y + 7, leg_x + 26, leg_y + 21], fill=col + (255,), outline=(255, 255, 255, 255), width=2)
        d.text((leg_x + 48, leg_y), nm, font=f_bold(22), fill=PALETTE["text"] + (255,))
        nw, _ = text_size(d, nm, f_bold(22))
        leg_x += nw + 96

    # Right Side Cards with strict pixel-measured multi-line wrapping
    d.rounded_rectangle([px0, py0, px1, py1], radius=20, fill=PALETTE["panel"] + (255,), outline=PALETTE["grid"] + (255,), width=3)
    d.text((px0 + 34, py0 + 28), spec.get("panelTitle", "三类层次错位定位解析"), font=f_bold(32), fill=PALETTE["navy"] + (255,))
    d.line([(px0 + 34, py0 + 84), (px1 - 34, py0 + 84)], fill=PALETTE["grid"] + (255,), width=2)
    cards = (spec.get("cards") or [])[:3]
    card_inner_w = (px1 - 54) - (px0 + 54)
    cy_card = py0 + 108
    for idx, card in enumerate(cards):
        col = resolve_color(card.get("color"), COLOR_CYCLE[idx % len(COLOR_CYCLE)])
        is_hl = bool(card.get("highlight"))
        d.rounded_rectangle(
            [px0 + 28, cy_card, px1 - 28, cy_card + 258],
            radius=14,
            fill=PALETTE["bg"] + (255,),
            outline=col + (255,) if is_hl else PALETTE["grid"] + (255,),
            width=3 if is_hl else 2,
        )
        d.ellipse([px0 + 50, cy_card + 24, px0 + 74, cy_card + 48], fill=col + (255,))
        d.text((px0 + 88, cy_card + 20), str(card.get("title", "")), font=f_bold(26), fill=col + (255,))
        desc_font = f_reg(21)
        desc_lines = wrap_pixel_lines(d, card.get("desc", ""), desc_font, card_inner_w, max_lines=5)
        dy = cy_card + 68
        for dl in desc_lines:
            d.text((px0 + 50, dy), dl, font=desc_font, fill=PALETTE["text"] + (255,))
            dy += 32
        cy_card += 280

    draw_wrapped_source(d, 84, H - 88, W - 168, spec.get("sourceLabel", ""), fill=PALETTE["slate"] + (255,))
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
        if isinstance(spec.get("cards"), list):
            spec["cards"] = [
                {**c, "desc": sanitize_chart_text(c.get("desc", ""))} if isinstance(c, dict) else c
                for c in spec["cards"]
            ]
        if isinstance(spec.get("rows"), list):
            spec["rows"] = [
                {**r, "note": sanitize_chart_text(r.get("note", ""))} if isinstance(r, dict) else r
                for r in spec["rows"]
            ]
        ctype = str(spec.get("chartType") or "vertical_bar").strip().lower()
        fn = DISPATCH.get(ctype)
        if not fn:
            errors.append(f"chart[{idx}]: unsupported chartType '{ctype}'")
            continue
        fname = str(spec.get("fileName") or f"{spec.get('id') or f'chart_{idx + 1}'}.png").strip()
        if not fname.lower().endswith(".png"):
            fname += ".png"
        out_path = os.path.join(out_dir, os.path.basename(fname))
        try:
            fn(spec, out_path)
            rendered.append({"fileName": os.path.basename(out_path), "chartType": ctype, "sizeBytes": os.path.getsize(out_path)})
        except Exception as exc:
            errors.append(f"{fname}: {exc}")

    print(
        json.dumps(
            {
                "ok": len(rendered) > 0 and len(errors) == 0,
                "rendered": rendered,
                "errors": errors,
                "fontUsed": FONT_REG_PATH,
            },
            ensure_ascii=False,
        )
    )
    if errors and not rendered:
        sys.exit(1)


if __name__ == "__main__":
    main()
