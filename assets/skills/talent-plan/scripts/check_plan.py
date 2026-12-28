#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
人才培养方案 学时/学分/结构 一致性校验

只读、离线、零强制第三方依赖（.xlsx 优先 openpyxl，缺失时自动回退纯标准库 zipfile+xml 只读解析）。
默认保持高职专科模式（--profile vocational-college）100% 向后兼容；
传入 --profile vocational-bachelor 启用职业本科五大硬红线、有效统计集合 S_eff 过滤、
省厅静默默认值陷阱拦截与 BK 四类课程编码校验。

用法：
    python check_plan.py 课程数据.csv
    python check_plan.py 课程数据.csv --profile vocational-bachelor --major-prefix 0401
    python check_plan.py 课程数据.xlsx --sheet 课程 --credits 174 --hours 3428 --profile vocational-bachelor
    python check_plan.py 课程数据.csv --json      # 机器可读输出

退出码：0 全部通过或仅预警；1 存在不通过项；2 输入错误。
"""
import argparse
import csv
from decimal import Decimal, InvalidOperation
import json
import os
import re
import sys
import zipfile
import xml.etree.ElementTree as ET


class InputError(Exception):
    """输入文件缺失、格式损坏、缺列或参数非法（统一返回退出码 2）。"""
    pass

# 高职专科默认换算口径（100% 保持向后兼容）
DEFAULT_HOURS_PER_CREDIT = 16.0
PRACTICE_RATIO_MIN = 0.50          # 高职实践性教学学时占总学时比例参考下限
PUBLIC_BASE_RATIO_MIN = 0.25       # 公共基础课学时占比参考下限
ELECTIVE_CREDIT_RATIO_MIN = 0.10   # 选修课学分占比参考下限
TERM_CREDIT_WARN = 30.0            # 单学期学分预警线

# 职业本科硬红线（严格大于 >）
VB_PRACTICE_RATIO_STRICT_MIN = 0.60
VB_ELECTIVE_HOURS_RATIO_STRICT_MIN = 0.10
VB_PUBLIC_HOURS_RATIO_STRICT_MIN = 0.25

# 职本四类课程编码正则（对齐《跨学期课程编码标准方案 V1.0》与《05 研发校验规约 V1.0》）
RE_VB_PUBLIC_MASTER = re.compile(r"^BK9999(0[1-9]|1[0-3])[1-3]\d{3}$")
RE_VB_MAJOR_MASTER = re.compile(r"^BK(\d{2})(\d{2})(\d{2})(01|02|03|05)([1-3])\d{3}$")
RE_VB_CROSS_TERM_SUB = re.compile(
    r"^(BK9999(?:0[1-9]|1[0-3])[1-3]\d{3}|BK\d{6}(?:01|02|03|05)[1-3]\d{3})(-[1-9]|T[1-9]|0[1-9])$"
)
RE_FULLWIDTH_OR_SPACE = re.compile(r"[\s\u3000（）()【】［］－—–，、；：]")

CATEGORY_ALIASES = {
    "公共基础课": "公共基础", "公共基础": "公共基础", "公共课": "公共基础",
    "专业基础课": "专业基础", "专业基础": "专业基础",
    "专业核心课": "专业核心", "专业核心": "专业核心", "核心课": "专业核心",
    "专业拓展课": "专业拓展", "专业拓展": "专业拓展", "拓展课": "专业拓展",
    "集中实践": "集中实践", "实践环节": "集中实践", "实训": "集中实践",
    "素质拓展": "素质拓展", "公共选修": "素质拓展",
}

VB_CATEGORY_ALIASES = {
    "公共基础必修课程": "公共基础", "公共基础必修课": "公共基础", "公共基础必修": "公共基础",
    "公共基础课": "公共基础", "公共基础课程": "公共基础", "公共基础": "公共基础", "公共课": "公共基础",
    "公共基础选修课程": "公共选修", "公共基础选修课": "公共选修", "公共基础选修": "公共选修",
    "公共选修课": "公共选修", "公共选修课程": "公共选修", "公共选修": "公共选修", "公选": "公共选修",
    "专业基础课程": "专业基础", "专业基础课": "专业基础", "专业基础": "专业基础",
    "专业核心课程": "专业核心", "专业核心课": "专业核心", "专业核心": "专业核心", "核心课": "专业核心",
    "专业拓展课程": "专业拓展", "专业拓展课": "专业拓展", "专业拓展": "专业拓展",
    "专业选修课程": "专业拓展", "专业选修课": "专业拓展", "专业选修": "专业拓展", "拓展课": "专业拓展",
    "集中实践": "集中实践", "实践环节": "集中实践", "实践教学": "集中实践", "实践性教学": "集中实践",
    "实训": "集中实践", "实训课程": "集中实践", "实训课程/项目": "集中实践", "实训项目": "集中实践",
    "实习": "集中实践", "实习实训": "集中实践", "综合实践": "集中实践",
    "素质拓展": "素质拓展",
}

VB_MODULE_TO_CATEGORY = {
    "01": "专业基础",
    "02": "专业核心",
    "03": "专业拓展",
    "05": "集中实践",
}

REQUIRED_COLS = ["课程名称", "课程类别", "课程性质", "学分", "总学时", "理论学时", "实践学时", "开课学期"]


def norm(s):
    """单元格可能是数字（xlsx 常见），统一转成去空白字符串。"""
    if s is None:
        return ""
    if not isinstance(s, str):
        if isinstance(s, float) and s.is_integer():
            return str(int(s))
        return str(s).strip()
    return s.strip().replace("\u3000", "")


def raw_text(s):
    """保留首尾外原始字符（用于检测编码中是否含非法空格或全角字符）。"""
    if s is None:
        return ""
    if not isinstance(s, str):
        if isinstance(s, float) and s.is_integer():
            return str(int(s))
        return str(s)
    return s.strip()


def to_float(v, default=None):
    try:
        s = str(v).strip()
        if not s:
            return default
        return float(s)
    except (TypeError, ValueError):
        return default


def _col_letters_to_index(letters):
    idx = 0
    for ch in letters:
        if "A" <= ch <= "Z":
            idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return idx - 1


def _strip_ns(tag):
    return tag.split("}", 1)[1] if "}" in tag else tag


def _normalize_xlsx_numeric_text(raw_val):
    """规范化 stdlib-zipxml 数值单元格：去除 .0 并展开合法科学计数法（异常值保留原文本）。"""
    s = raw_val.strip()
    if not s:
        return ""
    try:
        d = Decimal(s)
        if not d.is_finite():
            return raw_val
        if abs(d.adjusted()) > 30:
            return raw_val
        d = d.normalize()
        text = format(d, "f")
        if "." in text:
            text = text.rstrip("0").rstrip(".")
        if text == "-0":
            text = "0"
        return text
    except (InvalidOperation, ValueError):
        return raw_val


def _parse_cell_ref(cell_ref):
    m = re.fullmatch(r"([A-Za-z]+)(\d+)", cell_ref.strip())
    if not m:
        return None
    return int(m.group(2)), _col_letters_to_index(m.group(1).upper())


def read_xlsx_stdlib(path, sheet=None):
    """纯标准库 zipfile + xml.etree.ElementTree 只读解析 .xlsx（零第三方依赖，含合并单元格展开）。"""
    try:
        zf = zipfile.ZipFile(path, "r")
    except (zipfile.BadZipFile, OSError) as exc:
        raise InputError(f"无法打开 .xlsx 文件（压缩包已损坏或非标准 xlsx）：{os.path.basename(path)} ({exc})")
    with zf:
        names = set(zf.namelist())
        if "xl/workbook.xml" not in names:
            raise InputError(f"无效的 .xlsx 文件（缺少 xl/workbook.xml）：{os.path.basename(path)}")

        wb_root = ET.fromstring(zf.read("xl/workbook.xml"))
        rel_map = {}
        if "xl/_rels/workbook.xml.rels" in names:
            rel_root = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
            for rel in rel_root:
                if _strip_ns(rel.tag) == "Relationship":
                    rid = rel.attrib.get("Id", "")
                    target = rel.attrib.get("Target", "")
                    if rid and target:
                        rel_map[rid] = target

        sheets = []
        for elem in wb_root.iter():
            if _strip_ns(elem.tag) == "sheet":
                sname = elem.attrib.get("name", "")
                rid = ""
                for k, v in elem.attrib.items():
                    if k.endswith("}id") or k == "r:id" or k == "id":
                        rid = v
                        break
                target = rel_map.get(rid, "")
                if target:
                    if target.startswith("/"):
                        zpath = target.lstrip("/")
                    elif target.startswith("xl/"):
                        zpath = target
                    else:
                        zpath = "xl/" + target.lstrip("./")
                    sheets.append((sname, zpath))

        if not sheets:
            raise InputError(f"工作簿内没有工作表：{os.path.basename(path)}")

        target_path = None
        if sheet:
            for sname, zpath in sheets:
                if sname == sheet:
                    target_path = zpath
                    break
            if target_path is None:
                avail = "、".join(s for s, _ in sheets)
                raise InputError(f"未找到指定工作表『{sheet}』（可用工作表：{avail}）。")
        else:
            target_path = sheets[0][1]

        if target_path not in names:
            raise InputError(f"无法读取工作表数据：{target_path}")

        shared_strings = []
        if "xl/sharedStrings.xml" in names:
            sst_root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in sst_root:
                if _strip_ns(si.tag) == "si":
                    parts = []
                    for node in si.iter():
                        if _strip_ns(node.tag) == "t" and node.text is not None:
                            parts.append(node.text)
                    shared_strings.append("".join(parts))

        ws_root = ET.fromstring(zf.read(target_path))
        row_map = {}
        max_row = 0
        max_col = 0
        for row_el in ws_root.iter():
            if _strip_ns(row_el.tag) != "row":
                continue
            r_attr = row_el.attrib.get("r")
            r_num = int(r_attr) if (r_attr and r_attr.isdigit()) else (max_row + 1)
            max_row = max(max_row, r_num)
            cells = {}
            next_col = 0
            for c_el in row_el:
                if _strip_ns(c_el.tag) != "c":
                    continue
                ref = c_el.attrib.get("r", "")
                letters = "".join(ch for ch in ref if ch.isalpha()).upper()
                col_idx = _col_letters_to_index(letters) if letters else next_col
                next_col = col_idx + 1
                max_col = max(max_col, col_idx + 1)

                ctype = c_el.attrib.get("t", "")
                val = ""
                if ctype == "s":
                    v_el = next((ch for ch in c_el if _strip_ns(ch.tag) == "v"), None)
                    if v_el is not None and v_el.text is not None and v_el.text.strip().isdigit():
                        idx = int(v_el.text.strip())
                        val = shared_strings[idx] if 0 <= idx < len(shared_strings) else ""
                elif ctype == "inlineStr":
                    is_el = next((ch for ch in c_el if _strip_ns(ch.tag) == "is"), None)
                    if is_el is not None:
                        val = "".join(
                            node.text or "" for node in is_el.iter() if _strip_ns(node.tag) == "t"
                        )
                elif ctype == "b":
                    v_el = next((ch for ch in c_el if _strip_ns(ch.tag) == "v"), None)
                    val = "TRUE" if (v_el is not None and v_el.text == "1") else "FALSE"
                else:
                    v_el = next((ch for ch in c_el if _strip_ns(ch.tag) == "v"), None)
                    if v_el is not None and v_el.text is not None:
                        val = _normalize_xlsx_numeric_text(v_el.text) if ctype in ("", "n") else v_el.text
                cells[col_idx] = val
            row_map[r_num] = cells

        # 完整解析 <mergeCells> 并回填合并区域值（防止纵向合并的课程类别/课程性质从第 2 行起丢失）
        for el in ws_root.iter():
            if _strip_ns(el.tag) != "mergeCell":
                continue
            ref = el.attrib.get("ref", "")
            if ":" not in ref:
                continue
            start_ref, end_ref = ref.split(":", 1)
            start_pos = _parse_cell_ref(start_ref)
            end_pos = _parse_cell_ref(end_ref)
            if not start_pos or not end_pos:
                continue
            r1, c1 = start_pos
            r2, c2 = end_pos
            if r1 > r2 or c1 > c2 or (r2 - r1 + 1) * (c2 - c1 + 1) > 100000:
                continue
            top_val = row_map.get(r1, {}).get(c1, "")
            if top_val == "":
                continue
            max_row = max(max_row, r2)
            max_col = max(max_col, c2 + 1)
            for rr in range(r1, r2 + 1):
                rcells = row_map.setdefault(rr, {})
                for cc in range(c1, c2 + 1):
                    if cc not in rcells or rcells[cc] == "":
                        rcells[cc] = top_val

        raw = []
        for r_idx in range(1, max_row + 1):
            cells = row_map.get(r_idx, {})
            raw.append([cells.get(c_idx, "") for c_idx in range(max_col)])
        return raw


def read_rows(path, sheet=None, force_stdlib_xlsx=False):
    ext = os.path.splitext(path)[1].lower()
    if ext in (".xlsx", ".xlsm"):
        raw = None
        if not force_stdlib_xlsx:
            try:
                from openpyxl import load_workbook
                wb = load_workbook(path, data_only=True, read_only=False)
                if sheet and sheet not in wb.sheetnames:
                    avail = "、".join(wb.sheetnames)
                    wb.close()
                    raise InputError(f"未找到指定工作表『{sheet}』（可用工作表：{avail}）。")
                ws = wb[sheet] if sheet else wb[wb.sheetnames[0]]
                raw = [list(r) for r in ws.iter_rows(values_only=True)]
                for rng in ws.merged_cells.ranges:
                    r1, c1, r2, c2 = rng.min_row, rng.min_col, rng.max_row, rng.max_col
                    if (r2 - r1 + 1) * (c2 - c1 + 1) > 100000:
                        continue
                    if r1 - 1 >= len(raw) or c1 - 1 >= len(raw[r1 - 1]):
                        continue
                    top_val = raw[r1 - 1][c1 - 1]
                    if top_val is None or str(top_val).strip() == "":
                        continue
                    for rr in range(r1 - 1, min(r2, len(raw))):
                        row_list = raw[rr]
                        if len(row_list) < c2:
                            row_list.extend([None] * (c2 - len(row_list)))
                        for cc in range(c1 - 1, c2):
                            if row_list[cc] is None or str(row_list[cc]).strip() == "":
                                row_list[cc] = top_val
                wb.close()
            except ImportError:
                raw = None
            except InputError:
                raise
            except Exception as exc:
                raise InputError(f"无法读取 .xlsx 文件：{os.path.basename(path)} ({exc})")
        if raw is None:
            raw = read_xlsx_stdlib(path, sheet=sheet)
    else:
        with open(path, "r", encoding="utf-8-sig", newline="") as f:
            raw = [r for r in csv.reader(f)]

    # 找表头行：前 10 行里含"课程名称"的那一行
    hdr_idx = None
    for i, r in enumerate(raw[:10]):
        if any(norm(c) == "课程名称" for c in r):
            hdr_idx = i
            break
    if hdr_idx is None:
        raise InputError("未找到表头行（需含『课程名称』列）。请检查文件或加 --sheet 指定工作表。")

    header = [norm(c) for c in raw[hdr_idx]]
    missing = [c for c in REQUIRED_COLS if c not in header]
    if missing:
        raise InputError(f"缺少必需列：{'、'.join(missing)}")

    rows, skipped = [], 0
    for offset, r in enumerate(raw[hdr_idx + 1:], start=hdr_idx + 2):
        if not any(norm(c) for c in r):
            continue
        rec = {header[i]: (r[i] if i < len(r) else "") for i in range(len(header))}
        name = norm(rec.get("课程名称", ""))
        if not name or name in ("合计", "小计", "总计") or bool(re.match(r"^注[：:\s\d（(]", name)):
            skipped += 1
            continue
        rec["_row_num"] = offset
        rows.append(rec)
    return rows, skipped, header


def normalize_major_prefix(prefix):
    if not prefix:
        return None
    p = prefix.strip().upper()
    if p.startswith("BK"):
        p = p[2:]
    if not re.fullmatch(r"\d{4}", p):
        raise InputError(f"--major-prefix 参数格式错误（应为 4 位院系+专业码，如 0401 或 BK0401）：{prefix}")
    return p


def expected_teaching_mode(theory, practice):
    if theory > 0 and practice == 0:
        return "1"
    if theory > 0 and practice > 0:
        return "2"
    if theory == 0 and practice > 0:
        return "3"
    return None


def _parse_terms(term_raw):
    cleaned = (
        term_raw.replace("，", ",")
        .replace("、", ",")
        .replace("；", ",")
        .replace(";", ",")
        .replace("/", ",")
    )
    return [int(t.strip()) for t in cleaned.split(",") if t.strip().isdigit()]


def analyze_vocational_college(rows, args):
    """默认高职专科校验逻辑（100% 保持既有输出格式与判定口径向后兼容）。"""
    items, errors = [], []
    for idx, r in enumerate(rows, start=2):
        name = norm(r["课程名称"])
        cat_raw = norm(r["课程类别"])
        cat = CATEGORY_ALIASES.get(cat_raw, cat_raw or "未分类")
        nature = norm(r["课程性质"]) or "必修"
        credit = to_float(r["学分"])
        total = to_float(r["总学时"])
        theory = to_float(r["理论学时"], 0.0)
        practice = to_float(r["实践学时"], 0.0)
        term_raw = norm(r["开课学期"])
        support = norm(r.get("支撑毕业要求", ""))

        if credit is None:
            errors.append(f"第 {idx} 行《{name}》：学分不是数字（{r['学分']!r}）")
            continue
        if total is None:
            errors.append(f"第 {idx} 行《{name}》：总学时不是数字（{r['总学时']!r}）")
            continue

        terms = [int(t) for t in term_raw.replace("，", ",").replace("、", ",").replace("；", ",").replace(";", ",").split(",") if t.strip().isdigit()]
        items.append({
            "name": name, "category": cat, "category_raw": cat_raw, "nature": nature,
            "credit": credit, "total": total, "theory": theory, "practice": practice,
            "terms": terms, "support": [s for s in support.replace("，", ";").replace(",", ";").split(";") if s.strip()],
            "row": idx,
        })

    checks = []

    def add(level, title, detail):
        checks.append({"level": level, "title": title, "detail": detail})

    # ---- 1 基础一致性 ----
    bad_sum = [it for it in items if abs(it["theory"] + it["practice"] - it["total"]) > 0.5]
    if bad_sum:
        add("不通过", "理论+实践 ≠ 总学时",
            "；".join(f"{it['name']}（{it['theory']:g}+{it['practice']:g}≠{it['total']:g}）" for it in bad_sum))
    else:
        add("通过", "理论+实践 = 总学时", f"{len(items)} 门课程全部吻合")

    hpc = args.hours_per_credit or DEFAULT_HOURS_PER_CREDIT
    bad_credit = []
    for it in items:
        if it["category"] == "集中实践":
            continue
        if it["total"] <= 0:
            continue
        expect = it["total"] / hpc
        if abs(expect - it["credit"]) > max(0.6, it["credit"] * 0.15):
            bad_credit.append(f"{it['name']}（{it['total']:g} 学时/{it['credit']:g} 学分，按 {hpc:g} 学时/学分应为 {expect:.1f}）")
    if bad_credit:
        add("预警", f"学分与学时不成比例（{hpc:g} 学时/学分）", "；".join(bad_credit))
    else:
        add("通过", f"学分与学时比例符合（{hpc:g} 学时/学分）", "集中实践课不参与此换算")

    # ---- 2 总量 ----
    sum_credit = sum(it["credit"] for it in items)
    sum_hours = sum(it["total"] for it in items)
    detail = f"学分合计 {sum_credit:g}，学时合计 {sum_hours:g}"
    if args.credits is not None:
        ok = abs(sum_credit - args.credits) < 0.05
        detail += f"；方案声明 {args.credits:g} 学分，差 {sum_credit - args.credits:+g}"
        add("通过" if ok else "不通过", "学分总量与声明一致" if ok else "学分总量与声明不一致", detail)
    else:
        add("预警", "未提供声明学分，仅报合计", detail + "（加 --credits 可自动核对）")

    if args.hours is not None:
        ok = abs(sum_hours - args.hours) < 1
        d = f"学时合计 {sum_hours:g}；方案声明 {args.hours:g}，差 {sum_hours - args.hours:+g}"
        add("通过" if ok else "不通过", "学时总量与声明一致" if ok else "学时总量与声明不一致", d)
    else:
        add("预警", "未提供声明学时，仅报合计", f"学时合计 {sum_hours:g}（加 --hours 可自动核对）")

    # ---- 3 结构比例 ----
    by_cat = {}
    for it in items:
        c = by_cat.setdefault(it["category"], {"courses": 0, "credit": 0.0, "total": 0.0, "practice": 0.0})
        c["courses"] += 1
        c["credit"] += it["credit"]
        c["total"] += it["total"]
        c["practice"] += it["practice"]

    struct = "；".join(
        f"{k} {v['courses']} 门/{v['credit']:g} 学分/{v['total']:g} 学时"
        for k, v in sorted(by_cat.items(), key=lambda kv: -kv[1]["credit"]))
    add("通过" if abs(sum(v["total"] for v in by_cat.values()) - sum_hours) < 1 else "不通过",
        "分类学时合计与总学时一致", struct)

    practice_hours = sum(v["practice"] for v in by_cat.values())
    ratio = practice_hours / sum_hours if sum_hours else 0
    lvl = "通过" if ratio >= PRACTICE_RATIO_MIN else "预警"
    add(lvl, f"实践性教学学时占比（参考下限 {PRACTICE_RATIO_MIN:.0%}）",
        f"实践 {practice_hours:g} 学时 / 总 {sum_hours:g} 学时 = {ratio:.1%}（含集中实践全部学时）")

    pub = by_cat.get("公共基础", {"total": 0.0, "credit": 0.0})
    classroom_hours = sum(v["total"] for k, v in by_cat.items() if k != "集中实践")
    pub_ratio = pub["total"] / classroom_hours if classroom_hours else 0
    scope = f"分母取不含集中实践的教学学时 {classroom_hours:g}"
    if args.public_base_min:
        lvl = "通过" if pub["total"] >= args.public_base_min else "不通过"
        add(lvl, f"公共基础课学时不低于 {args.public_base_min:g}",
            f"实际 {pub['total']:g} 学时（占 {pub_ratio:.1%}；{scope}）")
    else:
        add("预警" if pub_ratio < PUBLIC_BASE_RATIO_MIN else "通过",
            f"公共基础课占比（参考下限 {PUBLIC_BASE_RATIO_MIN:.0%}）",
            f"{pub['total']:g} 学时，占 {pub_ratio:.1%}（{scope}；用 --public-base-min 可核对学校硬底线）")

    ele = sum(it["credit"] for it in items if it["nature"] == "选修")
    ele_ratio = ele / sum_credit if sum_credit else 0
    add("预警" if ele_ratio < ELECTIVE_CREDIT_RATIO_MIN else "通过",
        f"选修课学分占比（参考下限 {ELECTIVE_CREDIT_RATIO_MIN:.0%}）",
        f"选修 {ele:g} 学分 / 总 {sum_credit:g} = {ele_ratio:.1%}")

    # ---- 4 学期分布 ----
    term_credit = {}
    for it in items:
        if not it["terms"]:
            continue
        share = it["credit"] / len(it["terms"])
        for t in it["terms"]:
            term_credit[t] = term_credit.get(t, 0.0) + share
    if term_credit:
        over = {t: c for t, c in term_credit.items() if c > TERM_CREDIT_WARN}
        dist = "、".join(f"第{t}学期 {c:g}" for t, c in sorted(term_credit.items()))
        add("预警" if over else "通过",
            "学期学分分布（单学期预警线 %g）" % TERM_CREDIT_WARN,
            dist + ("；偏重：" + "、".join(f"第{t}学期{c:g}" for t, c in sorted(over.items())) if over else ""))

    no_term = [it["name"] for it in items if not it["terms"]]
    if no_term:
        add("预警", "课程未标开课学期", "、".join(no_term[:8]) + ("…" if len(no_term) > 8 else ""))

    # ---- 5 毕业要求支撑 ----
    supported = {}
    for it in items:
        for s in it["support"]:
            supported.setdefault(s, []).append(it["name"])
    if args.graduation:
        want = [g.strip() for g in args.graduation.replace("，", ",").split(",") if g.strip()]
        uncovered = [g for g in want if g not in supported]
        if uncovered:
            add("不通过", "毕业要求支撑矩阵存在空白", "未被任何课程支撑：" + "、".join(uncovered))
        else:
            add("通过", "毕业要求支撑矩阵全覆盖", f"{len(want)} 条毕业要求均有课程支撑")
        single = [g for g in want if len(supported.get(g, [])) == 1]
        if single:
            add("预警", "仅 1 门课支撑的毕业要求", "、".join(f"{g}（{supported[g][0]}）" for g in single))
    elif supported:
        add("预警", "未提供毕业要求清单，仅报已标注支撑", f"涉及 {len(supported)} 条：{'、'.join(sorted(supported))}")
    else:
        add("预警", "未标注毕业要求支撑", "建议补『支撑毕业要求』列后复核（加 --graduation 可自动查空白）")

    # ---- 6 重复与命名 ----
    seen, dup = set(), []
    for it in items:
        if it["name"] in seen:
            dup.append(it["name"])
        seen.add(it["name"])
    if dup:
        add("不通过", "课程名称重复", "、".join(sorted(set(dup))))
    else:
        add("通过", "课程名称无重复", f"{len(items)} 门课程")

    # ---- 7 类别缺失 ----
    unknown = [it["name"] for it in items if it["category"] == "未分类"]
    if unknown:
        add("预警", "课程类别未填写或无法识别", "、".join(unknown[:8]))

    return {
        "checks": checks,
        "summary": {
            "profile": "vocational-college",
            "courses": len(items),
            "credit": round(sum_credit, 2),
            "hours": round(sum_hours, 2),
            "practice_ratio": round(ratio * 100, 1),
            "skipped_rows": None,
            "errors": errors,
        },
        "structure": {k: {"courses": v["courses"], "credit": round(v["credit"], 2), "hours": round(v["total"], 2)}
                      for k, v in by_cat.items()},
        "terms": {str(k): round(v, 2) for k, v in sorted(term_credit.items())},
    }


def analyze_vocational_bachelor(rows, header, args):
    """职业本科硬红线校验模式（--profile vocational-bachelor）。"""
    major_prefix = normalize_major_prefix(args.major_prefix)
    code_col = "课程编码" if "课程编码" in header else ("课程代码" if "课程代码" in header else None)
    has_elective_type_col = "选修课类型" in header
    has_include_stats_col = "是否计入统计" in header
    has_assessment_col = "考核方式" in header

    items, errors, issues = [], [], []

    def add_issue(rule_id, severity, message, row=None, course_code=None, course_name=None):
        entry = {
            "rule_id": rule_id,
            "severity": severity,
            "message": message,
        }
        if row is not None:
            entry["row_index"] = row
        if course_code:
            entry["course_code"] = course_code
        if course_name:
            entry["course_name"] = course_name
        issues.append(entry)

    for idx, r in enumerate(rows, start=2):
        row_no = r.get("_row_num", idx)
        name = norm(r["课程名称"])
        cat_raw = norm(r["课程类别"])
        cat = VB_CATEGORY_ALIASES.get(cat_raw, cat_raw or "未分类")
        nature = norm(r["课程性质"])
        if not nature and cat == "公共选修":
            nature = "选修"
        credit = to_float(r["学分"])
        total = to_float(r["总学时"])
        theory = to_float(r["理论学时"], None)
        practice = to_float(r["实践学时"], None)
        term_raw = norm(r["开课学期"])
        support = norm(r.get("支撑毕业要求", ""))
        code_raw = raw_text(r.get(code_col, "")) if code_col else ""
        elective_type = norm(r.get("选修课类型", "")) if has_elective_type_col else ""
        include_stats = norm(r.get("是否计入统计", "")) if has_include_stats_col else ""
        assessment = norm(r.get("考核方式", "")) if has_assessment_col else ""

        if credit is None:
            errors.append(f"第 {row_no} 行《{name}》：学分不是数字（{r['学分']!r}）")
            continue
        if total is None:
            errors.append(f"第 {row_no} 行《{name}》：总学时不是数字（{r['总学时']!r}）")
            continue
        if theory is None or practice is None:
            errors.append(f"第 {row_no} 行《{name}》：理论学时或实践学时不是数字")
            continue

        terms = _parse_terms(term_raw)
        # 有效统计集合 S_eff 判定：仅「选修 + 任选 + 是否计入统计=否」排除
        in_eff = not (
            nature == "选修"
            and elective_type == "任选"
            and include_stats == "否"
        )
        items.append({
            "name": name,
            "category": cat,
            "category_raw": cat_raw,
            "nature": nature,
            "credit": credit,
            "total": total,
            "theory": theory,
            "practice": practice,
            "terms": terms,
            "term_raw": term_raw,
            "support": [s for s in support.replace("，", ";").replace(",", ";").split(";") if s.strip()],
            "code": code_raw,
            "elective_type": elective_type,
            "include_stats": include_stats,
            "assessment": assessment,
            "in_eff": in_eff,
            "row": row_no,
        })

    checks = []

    def add(level, title, detail):
        checks.append({"level": level, "title": title, "detail": detail})

    if errors:
        add("不通过", "数据行存在非数字异常", "；".join(errors))
        for e in errors:
            add_issue("R-MATH-01", "ERROR", e)

    # ---- 1 省厅静默默认值陷阱与字段合法性（R-TPL-02 / R-TPL-04） ----
    bad_nature = [it for it in items if it["nature"] not in ("必修", "选修")]
    if bad_nature:
        msg = "；".join(f"第{it['row']}行《{it['name']}》（{it['nature'] or '空'}）" for it in bad_nature)
        add("不通过", "课程性质非法（须为必修/选修）", msg)
        for it in bad_nature:
            add_issue("R-TPL-02", "ERROR", f"课程《{it['name']}》课程性质为『{it['nature'] or '空'}』，仅允许『必修』或『选修』。", it["row"], it["code"], it["name"])

    silent_traps = []
    elective_items_all = [it for it in items if it["nature"] == "选修"]
    if has_elective_type_col or has_include_stats_col:
        for it in items:
            if it["nature"] == "选修":
                if not has_elective_type_col or it["elective_type"] not in ("限选", "任选"):
                    reason = f"第{it['row']}行《{it['name']}》选修课『选修课类型』为『{it['elective_type'] or '空'}』（须填限选/任选，防省厅静默按限选存入）"
                    silent_traps.append(reason)
                    add_issue("R-TPL-02", "ERROR", reason, it["row"], it["code"], it["name"])
                elif it["elective_type"] == "任选":
                    if not has_include_stats_col or it["include_stats"] not in ("是", "否"):
                        reason = f"第{it['row']}行《{it['name']}》任选课『是否计入统计』为『{it['include_stats'] or '空'}』（须填是/否，防省厅静默按是存入导致总学分虚高）"
                        silent_traps.append(reason)
                        add_issue("R-TPL-02", "ERROR", reason, it["row"], it["code"], it["name"])
            elif it["nature"] == "必修":
                if it["elective_type"] or it["include_stats"]:
                    reason = f"第{it['row']}行《{it['name']}》为必修课，『选修课类型』『是否计入统计』须留空（当前：{it['elective_type']}/{it['include_stats']}）"
                    silent_traps.append(reason)
                    add_issue("R-TPL-02", "ERROR", reason, it["row"], it["code"], it["name"])
        if silent_traps:
            add("不通过", "省厅静默默认值陷阱拦截（选修课类型/是否计入统计）", "；".join(silent_traps))
        else:
            add("通过", "省厅选修计统标记合规（无静默默认值陷阱）",
                f"共 {len(elective_items_all)} 门选修课，显式标注完整")
    elif elective_items_all:
        add("预警", "缺少『选修课类型』『是否计入统计』列",
            f"检测到 {len(elective_items_all)} 门选修课但未提供省厅计统控制列，当前全部计入 S_eff；导出省厅前请补齐两列。")

    if has_assessment_col:
        bad_assess = [it for it in items if it["assessment"] not in ("考试", "考查")]
        if bad_assess:
            msg = "；".join(f"第{it['row']}行《{it['name']}》（{it['assessment'] or '空'}）" for it in bad_assess)
            add("不通过", "考核方式非法（须为考试/考查，禁止 */限*）", msg)
            for it in bad_assess:
                add_issue("R-TPL-04", "ERROR", f"课程《{it['name']}》考核方式为『{it['assessment'] or '空'}』，省厅仅接受『考试』或『考查』。", it["row"], it["code"], it["name"])
        else:
            add("通过", "考核方式枚举合规", f"{len(items)} 门课程均为考试/考查")

    # ---- 2 有效统计集合 S_eff 过滤 ----
    eff_items = [it for it in items if it["in_eff"]]
    excluded_items = [it for it in items if not it["in_eff"]]
    if excluded_items:
        add("通过", "有效统计集合 S_eff 过滤（排除不计统任选备用课）",
            f"全表 {len(items)} 门，计入统计 S_eff={len(eff_items)} 门；已排除 {len(excluded_items)} 门不计统任选课："
            + "、".join(f"《{it['name']}》({it['credit']:g}分/{it['total']:g}h)" for it in excluded_items))
    else:
        add("通过", "有效统计集合 S_eff 统计", f"全表 {len(items)} 门课程全部计入 S_eff（无不计统任选课）")

    # ---- 3 红线五：单课守恒与三维汇总守恒（R-MATH-01 / R-MATH-02） ----
    bad_sum = [
        it for it in items
        if it["total"] <= 0 or it["credit"] <= 0 or it["theory"] < 0 or it["practice"] < 0
        or abs(it["theory"] + it["practice"] - it["total"]) > 1e-6
    ]
    if bad_sum:
        msg = "；".join(f"第{it['row']}行《{it['name']}》（理{it['theory']:g}+实{it['practice']:g} vs 总{it['total']:g}，学分{it['credit']:g}）" for it in bad_sum)
        add("不通过", "理论+实践 ≠ 总学时（或学分/学时非正）", msg)
        for it in bad_sum:
            add_issue("R-MATH-01", "ERROR", f"课程《{it['name']}》理实学时之和不等于总学时或存在非正值。", it["row"], it["code"], it["name"])
    else:
        add("通过", "理论+实践 = 总学时（全表守恒）", f"{len(items)} 门课程全部精准吻合")

    hpc = args.hours_per_credit or DEFAULT_HOURS_PER_CREDIT
    bad_credit = []
    for it in eff_items:
        if it["category"] == "集中实践" or it["total"] <= 0:
            continue
        expect = it["total"] / hpc
        if abs(expect - it["credit"]) > max(0.6, it["credit"] * 0.15):
            bad_credit.append(f"{it['name']}（{it['total']:g}h/{it['credit']:g}分，按 {hpc:g}h/分应为 {expect:.1f}）")
    if bad_credit:
        add("预警", f"学分与学时比例偏差（参考 {hpc:g} 学时/学分）", "；".join(bad_credit))
    else:
        add("通过", f"学分与学时比例符合（{hpc:g} 学时/学分）", "集中实践课不参与此换算")

    sum_credit = sum(it["credit"] for it in eff_items)
    sum_hours = sum(it["total"] for it in eff_items)
    sum_theory = sum(it["theory"] for it in eff_items)
    sum_practice = sum(it["practice"] for it in eff_items)

    by_cat = {}
    for it in eff_items:
        c = by_cat.setdefault(it["category"], {"courses": 0, "credit": 0.0, "total": 0.0, "theory": 0.0, "practice": 0.0})
        c["courses"] += 1
        c["credit"] += it["credit"]
        c["total"] += it["total"]
        c["theory"] += it["theory"]
        c["practice"] += it["practice"]

    cat_hours_sum = sum(v["total"] for v in by_cat.values())
    req_hours_sum = sum(it["total"] for it in eff_items if it["nature"] == "必修")
    ele_hours_sum = sum(it["total"] for it in eff_items if it["nature"] == "选修")
    tp_hours_sum = sum_theory + sum_practice

    tri_ok = (
        abs(cat_hours_sum - sum_hours) <= 1e-6
        and abs((req_hours_sum + ele_hours_sum) - sum_hours) <= 1e-6
        and abs(tp_hours_sum - sum_hours) <= 1e-6
    )
    struct = "；".join(
        f"{k} {v['courses']} 门/{v['credit']:g} 学分/{v['total']:g} 学时"
        for k, v in sorted(by_cat.items(), key=lambda kv: -kv[1]["credit"])
    )
    if tri_ok:
        add("通过", "三维汇总守恒（分类=必选=理实）",
            f"总计 {sum_credit:g} 学分 / {sum_hours:g} 学时（必修 {req_hours_sum:g}h + 选修 {ele_hours_sum:g}h；理论 {sum_theory:g}h + 实践 {sum_practice:g}h）；{struct}")
    else:
        msg = f"分类汇总 {cat_hours_sum:g}h / 必选汇总 {req_hours_sum + ele_hours_sum:g}h / 理实汇总 {tp_hours_sum:g}h 与总学时 {sum_hours:g}h 不一致"
        add("不通过", "三维汇总不守恒", msg)
        add_issue("R-MATH-02", "ERROR", msg)

    if args.credits is not None:
        ok = abs(sum_credit - args.credits) < 1e-4
        d = f"S_eff 学分合计 {sum_credit:g}；声明 {args.credits:g}，差 {sum_credit - args.credits:+g}"
        add("通过" if ok else "不通过", "学分总量与声明一致" if ok else "学分总量与声明不一致", d)
        if not ok:
            add_issue("R-MATH-02", "ERROR", d)
    else:
        add("预警", "未提供声明学分，仅报 S_eff 合计", f"S_eff 学分合计 {sum_credit:g}（加 --credits 可自动核对）")

    if args.hours is not None:
        ok = abs(sum_hours - args.hours) < 1e-4
        d = f"S_eff 学时合计 {sum_hours:g}；声明 {args.hours:g}，差 {sum_hours - args.hours:+g}"
        add("通过" if ok else "不通过", "学时总量与声明一致" if ok else "学时总量与声明不一致", d)
        if not ok:
            add_issue("R-MATH-02", "ERROR", d)
    else:
        add("预警", "未提供声明学时，仅报 S_eff 合计", f"S_eff 学时合计 {sum_hours:g}（加 --hours 可自动核对）")

    # ---- 4 红线一：实践教学学时占比严格 > 60%（R-RED-01） ----
    practice_ratio = (sum_practice / sum_hours) if sum_hours > 0 else 0.0
    practice_ok = sum_hours > 0 and (sum_practice * 100.0 > sum_hours * 60.0 + 1e-9)
    if practice_ok:
        add("通过", "职本红线 1：实践教学学时占比（严格 > 60%）",
            f"实践 {sum_practice:g}h / 总 {sum_hours:g}h = {practice_ratio:.2%}（严格高于 60%）")
    else:
        gap = max(0.0, sum_hours * 0.60 - sum_practice)
        msg = f"实践 {sum_practice:g}h / 总 {sum_hours:g}h = {practice_ratio:.2%}，未达到职业本科严格 > 60% 红线（需再增实践学时 > {gap:g}h）"
        add("不通过", "职本红线 1：实践教学学时占比未超过 60%", msg)
        add_issue("R-RED-01", "ERROR", msg)

    # ---- 5 红线二：选修课学时占比严格 > 10%（R-RED-02） ----
    ele_credit_sum = sum(it["credit"] for it in eff_items if it["nature"] == "选修")
    ele_hours_ratio = (ele_hours_sum / sum_hours) if sum_hours > 0 else 0.0
    ele_credit_ratio = (ele_credit_sum / sum_credit) if sum_credit > 0 else 0.0
    elective_ok = sum_hours > 0 and (ele_hours_sum * 100.0 > sum_hours * 10.0 + 1e-9)
    if elective_ok:
        add("通过", "职本红线 2：选修课学时占比（严格 > 10%）",
            f"计统选修 {ele_hours_sum:g}h / 总 {sum_hours:g}h = {ele_hours_ratio:.2%}（严格高于 10%；选修学分占比参考：{ele_credit_sum:g}/{sum_credit:g} = {ele_credit_ratio:.2%}）")
    else:
        gap = max(0.0, sum_hours * 0.10 - ele_hours_sum)
        msg = f"计统选修 {ele_hours_sum:g}h / 总 {sum_hours:g}h = {ele_hours_ratio:.2%}，未达到职业本科严格 > 10% 红线（需再增选修学时 > {gap:g}h；选修学分占比参考：{ele_credit_ratio:.2%}）"
        add("不通过", "职本红线 2：选修课学时占比未超过 10%", msg)
        add_issue("R-RED-02", "ERROR", msg)

    # ---- 6 红线三：公共基础课学时占比严格 > 25%（R-RED-03） ----
    pub_hours_sum = sum(
        it["total"] for it in eff_items
        if it["category"] in ("公共基础", "公共选修")
    )
    classroom_hours = sum(it["total"] for it in eff_items if it["category"] != "集中实践")
    pub_hours_ratio = (pub_hours_sum / sum_hours) if sum_hours > 0 else 0.0
    pub_classroom_ratio = (pub_hours_sum / classroom_hours) if classroom_hours > 0 else 0.0
    pub_ok = sum_hours > 0 and (pub_hours_sum * 100.0 > sum_hours * 25.0 + 1e-9)
    pub_detail = (
        f"公共基础（公必+公选）{pub_hours_sum:g}h / 总 {sum_hours:g}h = {pub_hours_ratio:.2%}"
        f"（比对口径·不含集中实践：{pub_hours_sum:g}h / {classroom_hours:g}h = {pub_classroom_ratio:.2%}）"
    )
    if pub_ok:
        add("通过", "职本红线 3：公共基础课学时占比（严格 > 25%）", pub_detail)
    else:
        gap = max(0.0, sum_hours * 0.25 - pub_hours_sum)
        msg = f"{pub_detail}，未达到职业本科严格 > 25% 红线（需再增公共基础学时 > {gap:g}h）"
        add("不通过", "职本红线 3：公共基础课学时占比未超过 25%", msg)
        add_issue("R-RED-03", "ERROR", msg)

    if args.public_base_min is not None:
        ok = pub_hours_sum >= args.public_base_min
        d = f"公共基础学时 {pub_hours_sum:g}h vs 校定最低线 {args.public_base_min:g}h"
        add("通过" if ok else "不通过", f"公共基础课最低学时底线（≥ {args.public_base_min:g}h）", d)
        if not ok:
            add_issue("R-RED-04", "ERROR", d)

    # ---- 7 红线四：专业拓展课双性质硬约束（R-RED-05） ----
    ext_all = [it for it in items if it["category"] == "专业拓展"]
    ext_req = [it for it in ext_all if it["nature"] == "必修"]
    ext_ele_all = [it for it in ext_all if it["nature"] == "选修"]
    ext_ele_eff = [it for it in ext_ele_all if it["in_eff"]]
    if len(ext_req) >= 1 and len(ext_ele_eff) >= 1:
        add("通过", "职本红线 4：专业拓展课双性质硬约束（省厅规则）",
            f"必修 {len(ext_req)} 门 + 计统选修 {len(ext_ele_eff)} 门（另含 {len(ext_ele_all) - len(ext_ele_eff)} 门不计统备用选修）")
    else:
        missing_parts = []
        if len(ext_req) < 1:
            missing_parts.append("至少 1 门必修课")
        if len(ext_ele_eff) < 1:
            missing_parts.append("至少 1 门计入统计的选修课")
        msg = (
            f"省厅平台要求专业拓展课同时包含 ≥1 门必修与 ≥1 门计统选修，当前缺少：{'、'.join(missing_parts)}"
            f"（现状：必修 {len(ext_req)} 门、选修总 {len(ext_ele_all)} 门、其中计统选修 {len(ext_ele_eff)} 门）"
        )
        add("不通过", "职本红线 4：专业拓展课不满足双性质硬约束", msg)
        add_issue("R-RED-05", "ERROR", msg)

    # ---- 8 职本四类课程编码校验（含课程编码列时自动触发） ----
    if code_col:
        code_format_errs = []
        code_sub_errs = []
        code_module_errs = []
        code_mode_errs = []
        code_prefix_errs = []
        code_seen = {}
        code_dups = []

        style_hint = "A1（{母码}-{k}）" if args.course_code_style == "A1" else "A2（{母码}T{k}）"

        for it in items:
            code = it["code"]
            if not code:
                msg = f"第{it['row']}行《{it['name']}》缺少课程编码"
                code_format_errs.append(msg)
                add_issue("R-CODE-01", "ERROR", msg, it["row"], "", it["name"])
                continue

            # 全局重号检查
            if code in code_seen:
                first = code_seen[code]
                msg = f"编码 {code} 重复分配给第{first['row']}行《{first['name']}》与第{it['row']}行《{it['name']}》"
                code_dups.append(msg)
                add_issue("R-CODE-04", "ERROR", msg, it["row"], code, it["name"])
            else:
                code_seen[code] = it

            # 1) 全角括号/空格/非法标点检查
            if RE_FULLWIDTH_OR_SPACE.search(code):
                msg = f"第{it['row']}行《{it['name']}》编码『{code}』含全角括号/空格/非法字符（课程组须拆为组码+独立子课码）"
                code_format_errs.append(msg)
                add_issue("R-CODE-01", "ERROR", msg, it["row"], code, it["name"])
                continue

            # 2) 跨学期子码混入母码表检查
            if RE_VB_CROSS_TERM_SUB.match(code):
                msg = f"第{it['row']}行《{it['name']}》编码『{code}』为跨学期开课子码（样式 {style_hint} 仅用于正方排课层，禁止混入人培/省厅母码表）"
                code_sub_errs.append(msg)
                add_issue("R-CODE-04", "ERROR", msg, it["row"], code, it["name"])
                continue

            # 3) 12 位公课母码 / 14 位专业课母码正则匹配
            m_pub = RE_VB_PUBLIC_MASTER.match(code)
            m_maj = RE_VB_MAJOR_MASTER.match(code)
            if not m_pub and not m_maj:
                msg = f"第{it['row']}行《{it['name']}》编码『{code}』不符合职本 12 位公课码或 14 位专业课码规范"
                code_format_errs.append(msg)
                add_issue("R-CODE-01", "ERROR", msg, it["row"], code, it["name"])
                continue

            exp_y = expected_teaching_mode(it["theory"], it["practice"])
            if m_pub:
                xx = m_pub.group(1)
                y_digit = code[8]
                # 公课允许落位：公共基础/公共选修、专业基础(仅校级数理 04/09)、集中实践(仅社会实践 13)
                allowed_cats = {"公共基础", "公共选修"}
                if xx in ("04", "09"):
                    allowed_cats.add("专业基础")
                if xx == "13":
                    allowed_cats.add("集中实践")
                if it["category"] not in allowed_cats:
                    msg = f"第{it['row']}行《{it['name']}》公课编码 {code}（XX={xx}）不应放入『{it['category']}』"
                    code_module_errs.append(msg)
                    add_issue("R-CODE-02", "ERROR", msg, it["row"], code, it["name"])
                if exp_y and y_digit != exp_y:
                    msg = f"第{it['row']}行《{it['name']}》编码 {code} 第 9 位形态码为 {y_digit}，与理实学时（理{it['theory']:g}/实{it['practice']:g} → 应为 {exp_y}）不符"
                    code_mode_errs.append(msg)
                    add_issue("R-CODE-03", "ERROR", msg, it["row"], code, it["name"])
            else:
                dd, mm, _ff, cc, y_digit = m_maj.groups()
                expect_cat = VB_MODULE_TO_CATEGORY.get(cc)
                if expect_cat and it["category"] != expect_cat:
                    msg = f"第{it['row']}行《{it['name']}》编码 {code} 模块码 CC={cc}（对应{expect_cat}），与课程类别『{it['category']}』不匹配"
                    code_module_errs.append(msg)
                    add_issue("R-CODE-02", "ERROR", msg, it["row"], code, it["name"])
                if exp_y and y_digit != exp_y:
                    msg = f"第{it['row']}行《{it['name']}》编码 {code} 第 11 位形态码为 {y_digit}，与理实学时（理{it['theory']:g}/实{it['practice']:g} → 应为 {exp_y}）不符"
                    code_mode_errs.append(msg)
                    add_issue("R-CODE-03", "ERROR", msg, it["row"], code, it["name"])
                if major_prefix and (dd + mm) != major_prefix:
                    msg = f"第{it['row']}行《{it['name']}》编码 {code} 院系专业前缀 {dd + mm} 与 --major-prefix={major_prefix} 不一致"
                    code_prefix_errs.append(msg)
                    add_issue("R-CODE-02", "ERROR", msg, it["row"], code, it["name"])

        if code_format_errs:
            add("不通过", "职本课程编码格式/全角字符校验", "；".join(code_format_errs))
        else:
            add("通过", "职本课程编码格式校验", f"{len(items)} 门课程编码均符合 12/14 位半角规范")

        if code_sub_errs:
            add("不通过", "禁止跨学期子码混入母码表", "；".join(code_sub_errs))

        if code_dups:
            add("不通过", "课程编码全局重号拦截", "；".join(code_dups))
        else:
            add("通过", "课程编码全局唯一", f"{len(code_seen)} 个课程编码无重号")

        if code_module_errs:
            add("不通过", "课程编码模块码 CC 与课程类别不匹配", "；".join(code_module_errs))
        else:
            add("通过", "课程编码模块码 CC 归类一致", "公课/专基(01)/专核(02)/专拓(03)/实践(05) 全部匹配")

        if code_mode_errs:
            add("不通过", "课程编码教学形态码 Y 与理实学时不符", "；".join(code_mode_errs))
        else:
            add("通过", "课程编码教学形态码 Y 一致", "纯理论(1)/理实一体(2)/纯实践(3) 全部与学时吻合")

        if major_prefix:
            if code_prefix_errs:
                add("不通过", f"专业课编码前缀 DD+MM 校验（期望 {major_prefix}）", "；".join(code_prefix_errs))
            else:
                add("通过", f"专业课编码前缀 DD+MM 一致（{major_prefix}）", "全部 14 位专业课前缀命中")

    # ---- 9 学期分布与必填（R-MATH-05） ----
    no_term = [it for it in items if not it["terms"]]
    if no_term:
        msg = "、".join(f"第{it['row']}行《{it['name']}》" for it in no_term[:10]) + ("…" if len(no_term) > 10 else "")
        add("不通过", "课程未安排开课学期", msg)
        for it in no_term:
            add_issue("R-MATH-05", "ERROR", f"课程《{it['name']}》未填写有效开课学期。", it["row"], it["code"], it["name"])
    else:
        add("通过", "课程开课学期齐全", f"{len(items)} 门课程均已安排开课学期")

    term_credit = {}
    for it in eff_items:
        if not it["terms"]:
            continue
        share = it["credit"] / len(it["terms"])
        for t in it["terms"]:
            term_credit[t] = term_credit.get(t, 0.0) + share
    if term_credit:
        over = {t: c for t, c in term_credit.items() if c > TERM_CREDIT_WARN}
        dist = "、".join(f"第{t}学期 {c:g}" for t, c in sorted(term_credit.items()))
        add("预警" if over else "通过",
            "学期学分分布（基于 S_eff，单学期预警线 %g）" % TERM_CREDIT_WARN,
            dist + ("；偏重：" + "、".join(f"第{t}学期{c:g}" for t, c in sorted(over.items())) if over else ""))

    # ---- 10 毕业要求支撑 ----
    supported = {}
    for it in eff_items:
        for s in it["support"]:
            supported.setdefault(s, []).append(it["name"])
    if args.graduation:
        want = [g.strip() for g in args.graduation.replace("，", ",").replace("、", ",").split(",") if g.strip()]
        uncovered = [g for g in want if g not in supported]
        if uncovered:
            add("不通过", "毕业要求支撑矩阵存在空白", "未被任何课程支撑：" + "、".join(uncovered))
        else:
            add("通过", "毕业要求支撑矩阵全覆盖", f"{len(want)} 条毕业要求均有课程支撑")
        single = [g for g in want if len(supported.get(g, [])) == 1]
        if single:
            add("预警", "仅 1 门课支撑的毕业要求", "、".join(f"{g}（{supported[g][0]}）" for g in single))
    elif supported:
        add("预警", "未提供毕业要求清单，仅报已标注支撑", f"涉及 {len(supported)} 条：{'、'.join(sorted(supported))}")

    # ---- 11 课程名称去重 ----
    seen_name, dup_name = set(), []
    for it in items:
        if it["name"] in seen_name:
            dup_name.append(it["name"])
        seen_name.add(it["name"])
    if dup_name:
        msg = "、".join(sorted(set(dup_name)))
        add("不通过", "课程名称重复", msg)
        add_issue("R-CODE-04", "ERROR", f"课程名称重复：{msg}")
    else:
        add("通过", "课程名称无重复", f"{len(items)} 门课程")

    unknown = [it["name"] for it in items if it["category"] == "未分类"]
    if unknown:
        add("预警", "课程类别未填写或无法识别", "、".join(unknown[:8]))

    return {
        "checks": checks,
        "summary": {
            "profile": "vocational-bachelor",
            "courses": len(items),
            "effective_courses": len(eff_items),
            "excluded_courses": len(excluded_items),
            "credit": round(sum_credit, 2),
            "hours": round(sum_hours, 2),
            "theory_hours": round(sum_theory, 2),
            "practice_hours": round(sum_practice, 2),
            "practice_ratio": round(practice_ratio * 100, 2),
            "elective_hours_ratio": round(ele_hours_ratio * 100, 2),
            "elective_credit_ratio": round(ele_credit_ratio * 100, 2),
            "public_hours_ratio": round(pub_hours_ratio * 100, 2),
            "public_classroom_ratio": round(pub_classroom_ratio * 100, 2),
            "skipped_rows": None,
            "errors": errors,
        },
        "structure": {
            k: {"courses": v["courses"], "credit": round(v["credit"], 2), "hours": round(v["total"], 2)}
            for k, v in by_cat.items()
        },
        "terms": {str(k): round(v, 2) for k, v in sorted(term_credit.items())},
        "excluded": [
            {"row": it["row"], "code": it["code"], "name": it["name"], "credit": it["credit"], "hours": it["total"]}
            for it in excluded_items
        ],
        "issues": issues,
    }


def analyze(rows, args, header=None):
    if getattr(args, "profile", "vocational-college") == "vocational-bachelor":
        return analyze_vocational_bachelor(rows, header or [], args)
    return analyze_vocational_college(rows, args)


def render_md(res, path):
    s = res["summary"]
    is_vb = s.get("profile") == "vocational-bachelor"
    title = (
        "# 职业本科人才培养方案 红线与编码一致性检查表"
        if is_vb
        else "# 人才培养方案 学时学分一致性检查表"
    )
    lines = [
        title,
        "",
        f"- 数据源：`{os.path.basename(path)}`",
    ]
    if is_vb:
        lines.append(
            f"- 校验档位：`vocational-bachelor`（职业本科硬红线）｜全表 {s['courses']} 门（计入统计 S_eff={s['effective_courses']} 门，排除不计统任选 {s['excluded_courses']} 门）"
        )
        lines.append(
            f"- 有效合计：{s['credit']:g} 学分 / {s['hours']:g} 学时（理论 {s['theory_hours']:g}h + 实践 {s['practice_hours']:g}h）｜"
            f"实践占比 {s['practice_ratio']}%（>60%）｜选修学时占比 {s['elective_hours_ratio']}%（>10%）｜公共基础占比 {s['public_hours_ratio']}%（>25%）"
        )
    else:
        lines.append(
            f"- 课程门数：{s['courses']}　学分合计：{s['credit']:g}　学时合计：{s['hours']:g}　实践占比：{s['practice_ratio']}%"
        )

    lines += [
        "",
        "## 一、逐项检查",
        "",
        "| 结论 | 检查项 | 说明 |",
        "| --- | --- | --- |",
    ]
    for c in res["checks"]:
        lines.append(f"| {c['level']} | {c['title']} | {c['detail']} |")
    lines += ["", "## 二、课程结构" + ("（基于有效统计集合 S_eff）" if is_vb else ""), "", "| 课程类别 | 门数 | 学分 | 学时 |", "| --- | --- | --- | --- |"]
    for k, v in sorted(res["structure"].items(), key=lambda kv: -kv[1]["credit"]):
        lines.append(f"| {k} | {v['courses']} | {v['credit']:g} | {v['hours']:g} |")
    if res["terms"]:
        lines += ["", "## 三、学期学分分布", "", "| 学期 | 学分 |", "| --- | --- |"]
        for k, v in res["terms"].items():
            lines.append(f"| 第 {k} 学期 | {v:g} |")
    if s["errors"]:
        lines += ["", "## 四、无法计算的行（需人工修数据）", ""] + [f"- {e}" for e in s["errors"]]
    lines += [
        "",
        "---",
        "",
        "本表由规则计算生成，只报不平的地方，不对课程设置合理性作判断。",
        "标「预警」的项若学校另有规定，按学校规定执行并在方案说明中注明依据。",
    ]
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser(description="人才培养方案学时/学分/结构一致性校验")
    ap.add_argument("path", help="课程数据 .csv 或 .xlsx")
    ap.add_argument("--sheet", default=None, help="xlsx 工作表名（默认第一个）")
    ap.add_argument(
        "--profile",
        choices=["vocational-college", "vocational-bachelor"],
        default="vocational-college",
        help="校验档位：vocational-college（默认，高职专科）或 vocational-bachelor（职业本科硬红线）",
    )
    ap.add_argument("--major-prefix", default=None, help="职业本科 4 位院系+专业前缀 DDMM（如 0401 或 BK0401）")
    ap.add_argument(
        "--course-code-style",
        choices=["A1", "A2"],
        default="A1",
        help="跨学期开课子码样式参考（A1: {母码}-{k}；A2: {母码}T{k}）",
    )
    ap.add_argument("--credits", type=float, default=None, help="方案声明的总学分")
    ap.add_argument("--hours", type=float, default=None, help="方案声明的总学时")
    ap.add_argument("--hours-per-credit", type=float, default=None, help=f"每学分对应学时（默认 {DEFAULT_HOURS_PER_CREDIT:g}）")
    ap.add_argument("--public-base-min", type=float, default=None, help="公共基础课最低学时（学校硬底线）")
    ap.add_argument("--graduation", default=None, help="毕业要求编号，逗号分隔，如 GR1,GR2,GR3")
    ap.add_argument("--stdlib-xlsx", action="store_true", help="强制使用纯标准库解析 .xlsx（不依赖 openpyxl）")
    ap.add_argument("--json", action="store_true", help="输出 JSON")
    ap.add_argument("--out", default=None, help="另存 Markdown 报告路径")
    args = ap.parse_args()

    if not os.path.isfile(args.path):
        print(f"文件不存在：{args.path}", file=sys.stderr)
        return 2

    try:
        rows, skipped, header = read_rows(args.path, args.sheet, force_stdlib_xlsx=args.stdlib_xlsx)
        if not rows:
            print("没有读到有效课程行。", file=sys.stderr)
            return 2
        res = analyze(rows, args, header=header)
    except (InputError, zipfile.BadZipFile, ET.ParseError, OSError, ValueError) as exc:
        print(f"输入错误：{exc}", file=sys.stderr)
        return 2

    res["summary"]["skipped_rows"] = skipped
    md = render_md(res, args.path)

    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        print(md)

    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(md)
        print(f"\n已保存：{args.out}", file=sys.stderr)

    return 1 if any(c["level"] == "不通过" for c in res["checks"]) else 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    sys.exit(main())
