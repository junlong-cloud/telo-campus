#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
山东省教育厅职业本科 7 张课程导入表（TPL-01 ~ TPL-07）确定性校验器

只读、离线、零强制第三方依赖：
- .csv / .json 纯标准库解析；
- .xlsx 优先使用 openpyxl，若容器/环境中未安装 openpyxl（或传入 --stdlib-xlsx），
  自动回退纯标准库 zipfile + xml.etree.ElementTree 只读解析，确保仅装 python3 的 Linux Docker 容器 100% 可用。

校验规约依据：
- 《05-职业本科7张省厅导入表与人培红线研发校验规约（V1.0）》
- 《01-跨学期课程编码标准方案（本科重点版V1.0）》

用法：
    python check_provincial_7tables.py ./省厅7表目录 --major-prefix 0401
    python check_provincial_7tables.py 课程模板_4．实训课程.xlsx --major-prefix 0401
    python check_provincial_7tables.py 表1.xlsx 表2.xlsx --json --stdlib-xlsx

退出码：0 全部通过或仅预警；1 存在 ERROR（不通过项）；2 输入错误。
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
    """输入文件缺失、格式损坏或参数非法（统一返回退出码 2）。"""
    pass

RE_VB_PUBLIC_MASTER = re.compile(r"^BK9999(0[1-9]|1[0-3])[1-3]\d{3}$")
RE_VB_MAJOR_MASTER = re.compile(r"^BK(\d{2})(\d{2})(\d{2})(01|02|03|05)([1-3])\d{3}$")
RE_VB_CROSS_TERM_SUB = re.compile(
    r"^(BK9999(?:0[1-9]|1[0-3])[1-3]\d{3}|BK\d{6}(?:01|02|03|05)[1-3]\d{3})(-[1-9]|T[1-9]|0[1-9])$"
)
RE_FULLWIDTH_OR_SPACE = re.compile(r"[\s\u3000（）()【】［］－—–，、；：]")
RE_PURE_POSITIVE_NUM = re.compile(r"^\d+(?:\.\d+)?$")
RE_TERM_SUFFIX_BAD = re.compile(r"[WwHh周学期/]")

# 7 张官方省厅导入表精确规格（核验自省教育厅官方空白模板 R1–R4）
TPL_SPECS = {
    "TPL-01": {
        "name": "1．公共基础必修课程",
        "category": "公共基础",
        "implicit_nature": "必修",
        "col_count": 17,
        "r2_headers": [
            "公共基础课程名称", "课程编码", "总学时", "理论学时", "实践学时", "学分数",
            "课程目标", "主要内容和教学要求", "考核方式", "学期（周学时数）",
        ],
        "cols": {
            "name": 0, "code": 1, "total": 2, "theory": 3, "practice": 4, "credits": 5,
            "objectives": 6, "content": 7, "assessment": 8, "term_start": 9,
        },
        "allowed_cc": [],
        "allow_public_xx": "ALL",
    },
    "TPL-02": {
        "name": "2．公共基础选修课程",
        "category": "公共选修",
        "implicit_nature": "选修",
        "col_count": 19,
        "r2_headers": [
            "公共基础课程名称", "课程编码", "总学时", "理论学时", "实践学时", "学分数",
            "课程目标", "主要内容和教学要求", "选修课类型", "是否计入统计", "考核方式", "学期（周学时数）",
        ],
        "cols": {
            "name": 0, "code": 1, "total": 2, "theory": 3, "practice": 4, "credits": 5,
            "objectives": 6, "content": 7, "elective_type": 8, "include_stats": 9,
            "assessment": 10, "term_start": 11,
        },
        "allowed_cc": [],
        "allow_public_xx": "ALL",
    },
    "TPL-03": {
        "name": "1．专业基础课程",
        "category": "专业基础",
        "implicit_nature": None,
        "col_count": 20,
        "r2_headers": [
            "专业基础课程名称", "课程编码", "总学时", "理论学时", "实践学时", "学分数",
            "课程目标", "主要内容和教学要求", "课程性质（必修/选修）", "选修课类型", "是否计入统计",
            "考核方式", "学期（周学时数）",
        ],
        "cols": {
            "name": 0, "code": 1, "total": 2, "theory": 3, "practice": 4, "credits": 5,
            "objectives": 6, "content": 7, "nature": 8, "elective_type": 9, "include_stats": 10,
            "assessment": 11, "term_start": 12,
        },
        "allowed_cc": ["01"],
        "allow_public_xx": {"04", "09"},
    },
    "TPL-04": {
        "name": "2．专业核心课程",
        "category": "专业核心",
        "implicit_nature": None,
        "col_count": 21,
        "r2_headers": [
            "专业核心课程名称", "课程编码", "总学时", "理论学时", "实践学时", "学分数",
            "课程目标", "主要内容和教学要求", "典型工作任务描述", "课程性质（必修/选修）",
            "选修课类型", "是否计入统计", "考核方式", "学期（周学时数）",
        ],
        "cols": {
            "name": 0, "code": 1, "total": 2, "theory": 3, "practice": 4, "credits": 5,
            "objectives": 6, "content": 7, "typical_tasks": 8, "nature": 9,
            "elective_type": 10, "include_stats": 11, "assessment": 12, "term_start": 13,
        },
        "allowed_cc": ["02"],
        "allow_public_xx": set(),
    },
    "TPL-05": {
        "name": "3．专业拓展课程",
        "category": "专业拓展",
        "implicit_nature": None,
        "col_count": 20,
        "r2_headers": [
            "专业拓展课程名称", "课程编码", "总学时", "理论学时", "实践学时", "学分数",
            "课程目标", "主要内容和教学要求", "课程性质（必修/选修）", "选修课类型", "是否计入统计",
            "考核方式", "学期（周学时数）",
        ],
        "cols": {
            "name": 0, "code": 1, "total": 2, "theory": 3, "practice": 4, "credits": 5,
            "objectives": 6, "content": 7, "nature": 8, "elective_type": 9, "include_stats": 10,
            "assessment": 11, "term_start": 12,
        },
        "allowed_cc": ["03"],
        "allow_public_xx": set(),
    },
    "TPL-06": {
        "name": "4．实训课程/项目（学分单列）",
        "category": "集中实践",
        "implicit_nature": "必修",
        "col_count": 18,
        "r2_headers": [
            "实训课程/项目名称", "课程编码", "总学时", "理论学时", "实践学时", "学分数",
            "实训目标", "实训内容", "实训条件（实训室、实训设备）", "考核方式", "学期（周学时数）",
        ],
        "cols": {
            "name": 0, "code": 1, "total": 2, "theory": 3, "practice": 4, "credits": 5,
            "objectives": 6, "content": 7, "training_conditions": 8,
            "assessment": 9, "term_start": 10,
        },
        "allowed_cc": ["05"],
        "allow_public_xx": set(),
    },
    "TPL-07": {
        "name": "5．实习（学分单列）",
        "category": "集中实践",
        "implicit_nature": "必修",
        "col_count": 17,
        "r2_headers": [
            "实习名称（认识实习/岗位实习）", "课程编码", "总学时", "理论学时", "实践学时", "学分数",
            "实习目标", "实习单位要求", "考核方式", "学期（周学时数）",
        ],
        "cols": {
            "name": 0, "code": 1, "total": 2, "theory": 3, "practice": 4, "credits": 5,
            "objectives": 6, "content": 7, "assessment": 8, "term_start": 9,
        },
        "allowed_cc": ["05"],
        "allow_public_xx": {"13"},
    },
}

TPL_ORDER = ["TPL-01", "TPL-02", "TPL-03", "TPL-04", "TPL-05", "TPL-06", "TPL-07"]

CATEGORY_TO_TPL = {
    "公共基础": "TPL-01", "公共基础课": "TPL-01", "公共基础必修": "TPL-01", "公共基础必修课程": "TPL-01",
    "公共选修": "TPL-02", "公共基础选修": "TPL-02", "公共基础选修课程": "TPL-02", "公选": "TPL-02",
    "专业基础": "TPL-03", "专业基础课": "TPL-03", "专业基础课程": "TPL-03",
    "专业核心": "TPL-04", "专业核心课": "TPL-04", "专业核心课程": "TPL-04",
    "专业拓展": "TPL-05", "专业拓展课": "TPL-05", "专业拓展课程": "TPL-05", "专业选修": "TPL-05",
    "实训": "TPL-06", "实训课程": "TPL-06", "实训课程/项目": "TPL-06", "集中实践": "TPL-06",
    "实习": "TPL-07", "岗位实习": "TPL-07", "认识实习": "TPL-07",
}


def norm(v):
    if v is None:
        return ""
    if not isinstance(v, str):
        if isinstance(v, float) and v.is_integer():
            return str(int(v))
        return str(v).strip()
    return v.strip().replace("\u3000", "")


def raw_text(v):
    if v is None:
        return ""
    if not isinstance(v, str):
        if isinstance(v, float) and v.is_integer():
            return str(int(v))
        return str(v)
    return v.strip()


def to_float(v):
    s = raw_text(v)
    if not s:
        return None
    try:
        return float(s)
    except ValueError:
        return None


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


def _col_letters_to_index(letters):
    idx = 0
    for ch in letters:
        if "A" <= ch <= "Z":
            idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return idx - 1


def read_xlsx_workbook_stdlib(path):
    """纯标准库 zipfile + xml.etree.ElementTree 只读解析 .xlsx 全部工作表。"""
    try:
        zf = zipfile.ZipFile(path, "r")
    except (zipfile.BadZipFile, OSError) as exc:
        raise InputError(f"无法打开 .xlsx 文件（压缩包已损坏或非标准 xlsx）：{os.path.basename(path)} ({exc})")
    with zf:
        names = set(zf.namelist())
        if "xl/workbook.xml" not in names:
            raise InputError(f"无效 .xlsx 文件（缺少 xl/workbook.xml）：{os.path.basename(path)}")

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

        shared_strings = []
        if "xl/sharedStrings.xml" in names:
            sst_root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in sst_root:
                if _strip_ns(si.tag) == "si":
                    shared_strings.append(
                        "".join(
                            node.text or ""
                            for node in si.iter()
                            if _strip_ns(node.tag) == "t"
                        )
                    )

        sheet_names = []
        sheets_data = {}
        for elem in wb_root.iter():
            if _strip_ns(elem.tag) != "sheet":
                continue
            sname = elem.attrib.get("name", "")
            rid = ""
            for k, v in elem.attrib.items():
                if k.endswith("}id") or k == "r:id" or k == "id":
                    rid = v
                    break
            target = rel_map.get(rid, "")
            if not target:
                continue
            if target.startswith("/"):
                zpath = target.lstrip("/")
            elif target.startswith("xl/"):
                zpath = target
            else:
                zpath = "xl/" + target.lstrip("./")
            sheet_names.append(sname)
            if zpath not in names:
                sheets_data[sname] = []
                continue

            ws_root = ET.fromstring(zf.read(zpath))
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
                                node.text or ""
                                for node in is_el.iter()
                                if _strip_ns(node.tag) == "t"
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

            grid = []
            for r_idx in range(1, max_row + 1):
                cells = row_map.get(r_idx, {})
                grid.append([cells.get(c_idx, "") for c_idx in range(max_col)])
            sheets_data[sname] = grid
        return sheet_names, sheets_data, "stdlib-zipxml"


def read_xlsx_workbook(path, force_stdlib=False):
    if not force_stdlib:
        try:
            from openpyxl import load_workbook
            wb = load_workbook(path, data_only=True, read_only=True)
            sheet_names = list(wb.sheetnames)
            sheets_data = {}
            for sname in sheet_names:
                ws = wb[sname]
                sheets_data[sname] = [list(r) for r in ws.iter_rows(values_only=True)]
            wb.close()
            return sheet_names, sheets_data, "openpyxl"
        except ImportError:
            pass
        except Exception as exc:
            raise InputError(f"无法读取 .xlsx 文件：{os.path.basename(path)} ({exc})")
    return read_xlsx_workbook_stdlib(path)


def normalize_major_prefix(prefix):
    if not prefix:
        return None
    p = prefix.strip().upper()
    if p.startswith("BK"):
        p = p[2:]
    if not re.fullmatch(r"\d{4}", p):
        raise InputError(f"--major-prefix 格式错误（须为 4 位院系+专业码，如 0401 或 BK0401）：{prefix}")
    return p


def expected_teaching_mode(theory, practice):
    if theory > 0 and practice == 0:
        return "1"
    if theory > 0 and practice > 0:
        return "2"
    if theory == 0 and practice > 0:
        return "3"
    return None


def detect_tpl_id(r1_text, r2_row, filename, explicit_tpl=None):
    if explicit_tpl:
        t = explicit_tpl.strip().upper()
        if t in TPL_SPECS:
            return t
        raise InputError(f"--tpl 无效（仅允许 TPL-01 ~ TPL-07）：{explicit_tpl}")

    r2 = [norm(c) for c in r2_row]
    col_a = r2[0] if len(r2) > 0 else ""
    r2_joined = "|".join(r2)

    if col_a == "公共基础课程名称":
        if "选修课类型" in r2 or "是否计入统计" in r2:
            return "TPL-02"
        return "TPL-01"
    if col_a == "专业基础课程名称":
        return "TPL-03"
    if col_a == "专业核心课程名称" or "典型工作任务描述" in r2_joined:
        return "TPL-04"
    if col_a == "专业拓展课程名称":
        return "TPL-05"
    if "实训课程" in col_a or "实训条件" in r2_joined:
        return "TPL-06"
    if "实习名称" in col_a or "实习单位要求" in r2_joined:
        return "TPL-07"

    # 回退：从 R1 说明或文件名推断
    hint = (r1_text or "") + " " + os.path.basename(filename)
    if "公共基础必修" in hint:
        return "TPL-01"
    if "公共基础选修" in hint:
        return "TPL-02"
    if "专业基础" in hint:
        return "TPL-03"
    if "专业核心" in hint:
        return "TPL-04"
    if "专业拓展" in hint:
        return "TPL-05"
    if "实训" in hint:
        return "TPL-06"
    if "实习" in hint:
        return "TPL-07"
    return None


def cell_at(row, idx):
    return row[idx] if 0 <= idx < len(row) else ""


def is_example_row(name, code, texts):
    if name == "课程一" or code == "100000":
        return True
    for t in texts:
        if t.startswith("示例：") or t.startswith("示例:"):
            return True
    return False


def scan_non_template_workbook_codes(filepath, sheet_names, sheets_data, major_prefix, issues, add_issue):
    """对非省厅 7 表（如综合教学计划表 .xlsx）执行只读编码与考核方式诊断，捕获真实错码/全角括号/形态位误写。"""
    fname = os.path.basename(filepath)
    seen_in_sheet = {}
    scanned_rows = 0
    for sname in sheet_names:
        grid = sheets_data.get(sname, [])
        seen_in_sheet[sname] = {}
        # 尝试在前 6 行表头里动态定位 总学时 / 理论 / 实践 列索引
        hdr_tot = hdr_th = hdr_pr = None
        for hrow in grid[:6]:
            for ci, cell in enumerate(hrow):
                txt = norm(cell).replace("\n", "").replace(" ", "")
                if hdr_tot is None and ("总学时" in txt or txt == "学时"):
                    hdr_tot = ci
                elif hdr_th is None and ("理论" in txt or "讲授" in txt):
                    hdr_th = ci
                elif hdr_pr is None and ("实践" in txt or "实训" in txt) and "环节" not in txt:
                    hdr_pr = ci

        for r_idx, row in enumerate(grid, start=1):
            row_strs = [raw_text(c) for c in row]
            code_col = None
            code_val = ""
            for ci, cell in enumerate(row_strs):
                if cell.startswith("BK") and len(cell) >= 8:
                    code_col = ci
                    code_val = cell
                    break
            if code_col is None:
                continue
            scanned_rows += 1
            cname = norm(row_strs[code_col + 1]) if code_col + 1 < len(row_strs) else ""
            if not cname or cname in ("合计", "小计", "总计"):
                continue

            # 1) 全角括号/空格拦截
            if RE_FULLWIDTH_OR_SPACE.search(code_val):
                add_issue(
                    "R-CODE-01", "ERROR", f"{fname}::{sname}", r_idx, code_val, cname,
                    f"工作表『{sname}』第 {r_idx} 行《{cname}》编码『{code_val}』含全角括号或非法字符（课程组须拆为组码+独立子课码）。",
                    "请改为标准纯半角 BK 课程组母码及成员子课码。",
                )
                continue

            # 2) 跨学期子码混入
            if RE_VB_CROSS_TERM_SUB.match(code_val):
                add_issue(
                    "R-CODE-04", "ERROR", f"{fname}::{sname}", r_idx, code_val, cname,
                    f"工作表『{sname}』第 {r_idx} 行《{cname}》编码『{code_val}』为跨学期子码，禁止写入人培总表/省厅导入表。",
                    "省厅导入表与人培母表只保留 1 行母码并填写各学期负荷。",
                )
                continue

            # 3) 正则与形态位校验
            m_pub = RE_VB_PUBLIC_MASTER.match(code_val)
            m_maj = RE_VB_MAJOR_MASTER.match(code_val)
            if not m_pub and not m_maj:
                add_issue(
                    "R-CODE-01", "ERROR", f"{fname}::{sname}", r_idx, code_val, cname,
                    f"工作表『{sname}』第 {r_idx} 行《{cname}》编码『{code_val}』不符合 12 位公课码或 14 位专业课码规范。",
                    "请按《跨学期课程编码标准方案》修正课程编码。",
                )
                continue

            # 检查考核方式 * / 限*（在 code_col+2 .. code_col+5 间检查）
            for off in range(2, 6):
                if code_col + off < len(row_strs):
                    mark = norm(row_strs[code_col + off])
                    if mark in ("*", "限*"):
                        add_issue(
                            "R-TPL-04", "ERROR", f"{fname}::{sname}", r_idx, code_val, cname,
                            f"工作表『{sname}』第 {r_idx} 行《{cname}》考核标记为『{mark}』，导出省厅表前必须映射为『考试』或『考查』。",
                            "请将 * / 限* 替换为中文枚举『考试』或『考查』。",
                        )
                        break

            # 读取理实学时（优先用表头列位，否则在 code_col+2..+10 内定位满足 tot = th + pr 的三连数字列）
            tot = th = pr = None
            if hdr_tot is not None and hdr_th is not None and hdr_pr is not None:
                if max(hdr_tot, hdr_th, hdr_pr) < len(row_strs):
                    tot = to_float(row_strs[hdr_tot])
                    th = to_float(row_strs[hdr_th])
                    pr = to_float(row_strs[hdr_pr])
            if tot is None or th is None or pr is None:
                for start_c in range(code_col + 3, min(len(row_strs) - 2, code_col + 10)):
                    c0 = to_float(row_strs[start_c])
                    c1 = to_float(row_strs[start_c + 1])
                    c2 = to_float(row_strs[start_c + 2])
                    if c0 is not None and c1 is not None and c2 is not None and c0 >= 8 and c1 >= 0 and c2 >= 0 and abs(c1 + c2 - c0) <= 1e-6:
                        tot, th, pr = c0, c1, c2
                        break

            if tot is not None and th is not None and pr is not None and abs(th + pr - tot) <= 1e-6 and tot > 0:
                exp_y = expected_teaching_mode(th, pr)
                y_digit = code_val[8] if m_pub else code_val[10]
                if exp_y and y_digit != exp_y:
                    add_issue(
                        "R-CODE-03", "ERROR", f"{fname}::{sname}", r_idx, code_val, cname,
                        f"工作表『{sname}』第 {r_idx} 行《{cname}》编码 {code_val} 形态码为 {y_digit}，与实际学时（理论 {th:g} / 实践 {pr:g} → 应为 {exp_y}）不符。",
                        "请核对理论/实践学时是否填反，或修正编码形态位 Y。",
                    )

            if m_maj and major_prefix:
                ddmm = code_val[2:6]
                if ddmm != major_prefix:
                    add_issue(
                        "R-CODE-02", "ERROR", f"{fname}::{sname}", r_idx, code_val, cname,
                        f"工作表『{sname}』第 {r_idx} 行《{cname}》编码 {code_val} 专业前缀 {ddmm} 与 --major-prefix={major_prefix} 不符。",
                        "请核对专业课编码前 6 位 BK+DD+MM。",
                    )
    return scanned_rows


def parse_xlsx_provincial_file(filepath, explicit_tpl, force_stdlib, major_prefix, issues, add_issue):
    fname = os.path.basename(filepath)
    sheet_names, sheets_data, engine = read_xlsx_workbook(filepath, force_stdlib=force_stdlib)

    table_meta = {
        "file": fname,
        "format": "xlsx",
        "engine": engine,
        "sheets": sheet_names,
        "tpl_id": None,
        "tpl_name": None,
        "courses": 0,
        "effective_courses": 0,
        "structure_ok": True,
    }

    # R-TPL-01: Sheet 名必须为『课程』
    if sheet_names != ["课程"]:
        table_meta["structure_ok"] = False
        add_issue(
            "R-TPL-01", "ERROR", fname, 1, None, None,
            f"文件《{fname}》工作表名为 {sheet_names}，不符合省厅导入表唯一工作表『课程』规范。",
            "请使用官方省厅模板导出，保持单 Sheet 且命名为『课程』。",
        )
        if "课程" not in sheets_data:
            # 非省厅表（例如综合教学计划表），顺带执行编码诊断并结束该文件解析
            scanned = scan_non_template_workbook_codes(filepath, sheet_names, sheets_data, major_prefix, issues, add_issue)
            table_meta["diagnostic_rows"] = scanned
            return table_meta, []

    grid = sheets_data["课程"]
    if len(grid) < 4:
        table_meta["structure_ok"] = False
        add_issue(
            "R-TPL-01", "ERROR", fname, 1, None, None,
            f"文件《{fname}》行数不足 4 行（缺少 R1 说明行与 R2–R4 合并表头）。",
            "请保留省厅官方模板 R1–R4，数据从第 5 行开始填写。",
        )
        return table_meta, []

    r1_text = norm(cell_at(grid[0], 0))
    r2_row = grid[1]
    r3_row = grid[2]
    r4_row = grid[3]

    if not r1_text or "说明" not in r1_text:
        table_meta["structure_ok"] = False
        add_issue(
            "R-TPL-01", "ERROR", fname, 1, None, None,
            f"文件《{fname}》第 1 行缺少省厅官方『说明：』文本（当前：{r1_text[:24] or '空'}）。",
            "请勿删除官方模板第 1 行说明，以免导入行号错位。",
        )

    tpl_id = detect_tpl_id(r1_text, r2_row, filepath, explicit_tpl=explicit_tpl)
    if not tpl_id:
        table_meta["structure_ok"] = False
        add_issue(
            "R-TPL-01", "ERROR", fname, 2, None, None,
            f"文件《{fname}》无法识别为省厅 7 张导入表（TPL-01 ~ TPL-07），R2 表头异常。",
            "请核对 R2 列头是否与省厅官方模板逐字一致，或用 --tpl 显式指定模板编号。",
        )
        return table_meta, []

    spec = TPL_SPECS[tpl_id]
    table_meta["tpl_id"] = tpl_id
    table_meta["tpl_name"] = spec["name"]
    cols = spec["cols"]
    term_start = cols["term_start"]

    # R2 表头逐列核对
    r2_mismatches = []
    for ci, expected_hdr in enumerate(spec["r2_headers"]):
        actual_hdr = norm(cell_at(r2_row, ci))
        if actual_hdr != expected_hdr:
            r2_mismatches.append(f"第{ci + 1}列期望『{expected_hdr}』实际『{actual_hdr or '空'}』")
    if r2_mismatches:
        table_meta["structure_ok"] = False
        add_issue(
            "R-TPL-01", "ERROR", tpl_id, 2, None, None,
            f"《{fname}》（{tpl_id}）R2 表头与省厅官方模板不一致：{'；'.join(r2_mismatches)}。",
            "请勿手工增删或改名表头列，直接由标准模板生成。",
        )

    # R3 考核方式提示与第一~第四学年核对
    r3_assess = norm(cell_at(r3_row, cols["assessment"]))
    if r3_assess != "考试/考查":
        table_meta["structure_ok"] = False
        add_issue(
            "R-TPL-01", "ERROR", tpl_id, 3, None, None,
            f"《{fname}》（{tpl_id}）R3 考核方式提示格应为『考试/考查』（实际『{r3_assess or '空'}』）。",
            "请保留省厅官方模板 R2–R4 合并表头。",
        )
    expected_years = [(0, "第一学年"), (2, "第二学年"), (4, "第三学年"), (6, "第四学年")]
    bad_years = []
    for offset, ylabel in expected_years:
        actual_y = norm(cell_at(r3_row, term_start + offset))
        if actual_y != ylabel:
            bad_years.append(f"期望『{ylabel}』实际『{actual_y or '空'}』")
    if bad_years:
        table_meta["structure_ok"] = False
        add_issue(
            "R-TPL-01", "ERROR", tpl_id, 3, None, None,
            f"《{fname}》（{tpl_id}）R3 学年表头异常：{'；'.join(bad_years)}。",
            "请保留第一学年至第四学年 4 组双学期合并表头。",
        )

    # R4 1..8 学期号核对
    bad_r4 = []
    for k in range(8):
        actual_t = norm(cell_at(r4_row, term_start + k))
        if actual_t != str(k + 1):
            bad_r4.append(f"第{k + 1}学期格期望『{k + 1}』实际『{actual_t or '空'}』")
    if bad_r4:
        table_meta["structure_ok"] = False
        add_issue(
            "R-TPL-01", "ERROR", tpl_id, 4, None, None,
            f"《{fname}》（{tpl_id}）R4 学期号行异常：{'；'.join(bad_r4)}。",
            "请保持 R4 为连续数字 1 至 8。",
        )

    # 解析第 5 行起的课程明细
    courses = []
    for r_idx in range(4, len(grid)):
        excel_row = r_idx + 1
        row = grid[r_idx]
        if not any(norm(c) for c in row):
            continue

        name = norm(cell_at(row, cols["name"]))
        code = raw_text(cell_at(row, cols["code"]))
        if name in ("合计", "小计", "总计"):
            add_issue(
                "R-TPL-01", "ERROR", tpl_id, excel_row, code or None, name,
                f"《{fname}》第 {excel_row} 行包含汇总行『{name}』，省厅批量导入表禁止出现小计/合计行。",
                "请删除导入表中的小计/合计行，仅保留课程明细。",
            )
            continue

        objectives = norm(cell_at(row, cols["objectives"]))
        content = norm(cell_at(row, cols["content"]))
        typical_tasks = norm(cell_at(row, cols["typical_tasks"])) if "typical_tasks" in cols else ""
        training_cond = norm(cell_at(row, cols["training_conditions"])) if "training_conditions" in cols else ""

        if is_example_row(name, code, [objectives, content, typical_tasks, training_cond]):
            add_issue(
                "R-TPL-01", "ERROR", tpl_id, excel_row, code or None, name or None,
                f"《{fname}》（{tpl_id}）第 {excel_row} 行残留省厅官方示例数据（课程名『{name}』/编码『{code}』/示例占位文本）。",
                "导出前必须整行删除官方示例行并替换为真实课程。",
            )
            continue

        nature = spec["implicit_nature"] if spec["implicit_nature"] else norm(cell_at(row, cols["nature"]))
        elective_type = norm(cell_at(row, cols["elective_type"])) if "elective_type" in cols else ""
        include_stats = norm(cell_at(row, cols["include_stats"])) if "include_stats" in cols else ""
        assessment = norm(cell_at(row, cols["assessment"]))

        term_raws = [raw_text(cell_at(row, term_start + k)) for k in range(8)]

        courses.append({
            "file": fname,
            "tpl_id": tpl_id,
            "tpl_name": spec["name"],
            "category": spec["category"],
            "row": excel_row,
            "name": name,
            "code": code,
            "total_raw": raw_text(cell_at(row, cols["total"])),
            "theory_raw": raw_text(cell_at(row, cols["theory"])),
            "practice_raw": raw_text(cell_at(row, cols["practice"])),
            "credits_raw": raw_text(cell_at(row, cols["credits"])),
            "objectives": objectives,
            "content": content,
            "typical_tasks": typical_tasks,
            "training_conditions": training_cond,
            "nature": nature,
            "has_nature_col": "nature" in cols,
            "elective_type": elective_type,
            "has_elective_type_col": "elective_type" in cols,
            "include_stats": include_stats,
            "has_include_stats_col": "include_stats" in cols,
            "assessment": assessment,
            "term_raws": term_raws,
        })

    if not courses:
        add_issue(
            "R-TPL-01", "ERROR", tpl_id, 5, None, None,
            f"《{fname}》（{tpl_id}）未检测到任何有效课程数据行（空白模板或仅含示例行）。",
            "请填入真实课程数据后再校验导出。",
        )

    table_meta["courses"] = len(courses)
    return table_meta, courses


def _record_to_course(rec, fname, row_num, default_tpl=None):
    tpl_raw = norm(rec.get("tpl_id") or rec.get("模板编号") or rec.get("所属模板") or default_tpl or "").upper()
    if tpl_raw not in TPL_SPECS:
        cat_raw = norm(rec.get("课程类别") or rec.get("category") or "")
        tpl_raw = CATEGORY_TO_TPL.get(cat_raw, "")
    tpl_id = tpl_raw if tpl_raw in TPL_SPECS else None
    spec = TPL_SPECS.get(tpl_id) if tpl_id else None

    nature = norm(rec.get("课程性质") or rec.get("课程性质（必修/选修）") or rec.get("course_nature") or "")
    if not nature and spec and spec["implicit_nature"]:
        nature = spec["implicit_nature"]

    term_raws = []
    for k in range(1, 9):
        val = (
            rec.get(f"term_load_{k}")
            if f"term_load_{k}" in rec
            else rec.get(f"第{k}学期", rec.get(str(k), ""))
        )
        term_raws.append(raw_text(val))
    if not any(term_raws) and isinstance(rec.get("term_loads"), list):
        tl = rec["term_loads"]
        term_raws = [raw_text(tl[i]) if i < len(tl) else "" for i in range(8)]

    name = norm(
        rec.get("course_name")
        or rec.get("课程名称")
        or rec.get("公共基础课程名称")
        or rec.get("专业基础课程名称")
        or rec.get("专业核心课程名称")
        or rec.get("专业拓展课程名称")
        or rec.get("实训课程/项目名称")
        or rec.get("实习名称（认识实习/岗位实习）")
        or ""
    )
    code = raw_text(rec.get("master_course_code") or rec.get("课程编码") or rec.get("课程代码") or "")
    objectives = norm(
        rec.get("course_objectives")
        or rec.get("课程目标")
        or rec.get("实训目标")
        or rec.get("实习目标")
        or ""
    )
    content = norm(
        rec.get("content_and_requirements")
        or rec.get("主要内容和教学要求")
        or rec.get("实训内容")
        or rec.get("实习单位要求")
        or ""
    )
    typical_tasks = norm(rec.get("typical_work_tasks_desc") or rec.get("典型工作任务描述") or "")
    training_cond = norm(rec.get("training_conditions") or rec.get("实训条件") or rec.get("实训条件（实训室、实训设备）") or "")

    inc_raw = rec.get("include_in_total_stats")
    if isinstance(inc_raw, bool):
        include_stats = "是" if inc_raw else "否"
    else:
        include_stats = norm(inc_raw if inc_raw is not None else rec.get("是否计入统计", ""))

    return {
        "file": fname,
        "tpl_id": tpl_id or "UNKNOWN",
        "tpl_name": spec["name"] if spec else "未识别模板",
        "category": spec["category"] if spec else (norm(rec.get("课程类别") or "") or "未分类"),
        "row": row_num,
        "name": name,
        "code": code,
        "total_raw": raw_text(rec.get("total_hours", rec.get("总学时", ""))),
        "theory_raw": raw_text(rec.get("theory_hours", rec.get("理论学时", ""))),
        "practice_raw": raw_text(rec.get("practice_hours", rec.get("实践学时", ""))),
        "credits_raw": raw_text(rec.get("total_credits", rec.get("学分数", rec.get("学分", "")))),
        "objectives": objectives,
        "content": content,
        "typical_tasks": typical_tasks,
        "training_conditions": training_cond,
        "nature": nature,
        "has_nature_col": bool(spec and "nature" in spec["cols"]),
        "elective_type": norm(rec.get("elective_type") or rec.get("选修课类型") or ""),
        "has_elective_type_col": bool(spec and "elective_type" in spec["cols"]),
        "include_stats": include_stats,
        "has_include_stats_col": bool(spec and "include_stats" in spec["cols"]),
        "assessment": norm(rec.get("assessment_method") or rec.get("考核方式") or ""),
        "term_raws": term_raws,
    }


def parse_csv_provincial_file(filepath, explicit_tpl, add_issue):
    fname = os.path.basename(filepath)
    with open(filepath, "r", encoding="utf-8-sig", newline="") as f:
        rows = list(csv.DictReader(f))
    courses = []
    for idx, r in enumerate(rows, start=2):
        c = _record_to_course(r, fname, idx, default_tpl=explicit_tpl)
        if not c["name"] and not c["code"]:
            continue
        if is_example_row(c["name"], c["code"], [c["objectives"], c["content"], c["typical_tasks"], c["training_conditions"]]):
            add_issue(
                "R-TPL-01", "ERROR", c["tpl_id"], idx, c["code"] or None, c["name"] or None,
                f"《{fname}》第 {idx} 行残留官方示例数据（{c['name']}/{c['code']}）。",
                "请删除官方示例行。",
            )
            continue
        courses.append(c)
    tpl_ids = sorted({c["tpl_id"] for c in courses if c["tpl_id"] in TPL_SPECS})
    meta = {
        "file": fname,
        "format": "csv",
        "engine": "stdlib-csv",
        "sheets": [],
        "tpl_id": tpl_ids[0] if len(tpl_ids) == 1 else (",".join(tpl_ids) if tpl_ids else None),
        "tpl_name": TPL_SPECS[tpl_ids[0]]["name"] if len(tpl_ids) == 1 else "多表合并 CSV",
        "courses": len(courses),
        "effective_courses": 0,
        "structure_ok": True,
    }
    if not courses:
        add_issue("R-TPL-01", "ERROR", fname, 1, None, None, f"CSV 文件《{fname}》无有效课程行。", "请补充课程数据。")
    return meta, courses


def parse_json_provincial_file(filepath, explicit_tpl, add_issue):
    fname = os.path.basename(filepath)
    with open(filepath, "r", encoding="utf-8-sig") as f:
        data = json.load(f)
    courses = []
    if isinstance(data, dict) and isinstance(data.get("tables"), list):
        for tbl in data["tables"]:
            tid = (tbl.get("tpl_id") or explicit_tpl or "").upper()
            for idx, rec in enumerate(tbl.get("courses", []), start=1):
                c = _record_to_course(rec, fname, idx, default_tpl=tid)
                if is_example_row(c["name"], c["code"], [c["objectives"], c["content"], c["typical_tasks"], c["training_conditions"]]):
                    add_issue("R-TPL-01", "ERROR", c["tpl_id"], idx, c["code"] or None, c["name"] or None, f"《{fname}》残留官方示例数据。", "请删除示例行。")
                    continue
                courses.append(c)
    else:
        raw_list = data.get("courses", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
        for idx, rec in enumerate(raw_list, start=1):
            c = _record_to_course(rec, fname, idx, default_tpl=explicit_tpl)
            if is_example_row(c["name"], c["code"], [c["objectives"], c["content"], c["typical_tasks"], c["training_conditions"]]):
                add_issue("R-TPL-01", "ERROR", c["tpl_id"], idx, c["code"] or None, c["name"] or None, f"《{fname}》残留官方示例数据。", "请删除示例行。")
                continue
            courses.append(c)

    tpl_ids = sorted({c["tpl_id"] for c in courses if c["tpl_id"] in TPL_SPECS})
    meta = {
        "file": fname,
        "format": "json",
        "engine": "stdlib-json",
        "sheets": [],
        "tpl_id": tpl_ids[0] if len(tpl_ids) == 1 else (",".join(tpl_ids) if tpl_ids else None),
        "tpl_name": TPL_SPECS[tpl_ids[0]]["name"] if len(tpl_ids) == 1 else "多表合并 JSON",
        "courses": len(courses),
        "effective_courses": 0,
        "structure_ok": True,
    }
    if not courses:
        add_issue("R-TPL-01", "ERROR", fname, 1, None, None, f"JSON 文件《{fname}》无有效课程记录。", "请检查 JSON 结构（tables 或 courses）。")
    return meta, courses


def collect_input_files(paths):
    collected = []
    for p in paths:
        if os.path.isfile(p):
            collected.append(p)
        elif os.path.isdir(p):
            entries = sorted(os.listdir(p))
            xlsx_files = [
                os.path.join(p, e)
                for e in entries
                if not e.startswith("~$")
                and not e.startswith(".")
                and os.path.isfile(os.path.join(p, e))
                and os.path.splitext(e)[1].lower() in (".xlsx", ".xlsm")
            ]
            if xlsx_files:
                collected.extend(xlsx_files)
            else:
                alt_files = [
                    os.path.join(p, e)
                    for e in entries
                    if not e.startswith(".")
                    and os.path.isfile(os.path.join(p, e))
                    and os.path.splitext(e)[1].lower() in (".csv", ".json")
                ]
                collected.extend(alt_files)
        else:
            raise InputError(f"输入路径不存在：{p}")
    return collected


def validate_all(filepaths, args):
    major_prefix = normalize_major_prefix(args.major_prefix)
    issues = []
    checks = []

    def add_issue(rule_id, severity, target_tpl, row_index, course_code, course_name, message, fix_hint=""):
        item = {
            "rule_id": rule_id,
            "severity": severity,
            "target_tpl": target_tpl,
            "row_index": row_index,
            "message": message,
        }
        if course_code:
            item["course_code"] = course_code
        if course_name:
            item["course_name"] = course_name
        if fix_hint:
            item["fix_hint"] = fix_hint
        issues.append(item)

    def add_check(level, title, detail):
        checks.append({"level": level, "title": title, "detail": detail})

    tables_meta = []
    all_courses = []
    explicit_tpl = args.tpl if len(filepaths) == 1 else None

    for fp in filepaths:
        ext = os.path.splitext(fp)[1].lower()
        if ext in (".xlsx", ".xlsm"):
            meta, courses = parse_xlsx_provincial_file(
                fp, explicit_tpl, args.stdlib_xlsx, major_prefix, issues, add_issue
            )
        elif ext == ".csv":
            meta, courses = parse_csv_provincial_file(fp, explicit_tpl, add_issue)
        elif ext == ".json":
            meta, courses = parse_json_provincial_file(fp, explicit_tpl, add_issue)
        else:
            add_issue(
                "R-TPL-01", "ERROR", os.path.basename(fp), 0, None, None,
                f"不支持的文件格式：{os.path.basename(fp)}（仅支持 .xlsx/.csv/.json）。",
                "请传入省厅导入表 .xlsx/.csv/.json 或包含它们的目录。",
            )
            continue
        tables_meta.append(meta)
        all_courses.extend(courses)

    # ---- 逐行校验 ----
    code_seen = {}
    name_seen = {}
    parsed_courses = []

    for c in all_courses:
        tpl_id = c["tpl_id"]
        spec = TPL_SPECS.get(tpl_id)
        row = c["row"]
        name = c["name"]
        code = c["code"]

        # 必填课程名
        if not name:
            add_issue("R-TPL-03", "ERROR", tpl_id, row, code or None, None,
                      f"《{c['file']}》第 {row} 行缺少课程名称。", "请填写完整课程名称。")

        # R-TPL-03: 必填文本
        if not c["objectives"]:
            add_issue("R-TPL-03", "ERROR", tpl_id, row, code or None, name,
                      f"《{c['file']}》第 {row} 行《{name}》缺少必填项『目标』。", "请补充课程/实训/实习目标。")
        if not c["content"]:
            add_issue("R-TPL-03", "ERROR", tpl_id, row, code or None, name,
                      f"《{c['file']}》第 {row} 行《{name}》缺少必填项『主要内容/实训内容/实习单位要求』。", "请补充教学内容或实习要求。")
        if tpl_id == "TPL-04" and not c["typical_tasks"]:
            add_issue("R-TPL-03", "ERROR", tpl_id, row, code or None, name,
                      f"《{c['file']}》第 {row} 行专业核心课《{name}》缺少省厅必填项『典型工作任务描述』。",
                      "请补全对接岗位任务的『典型工作任务描述』。")
        if tpl_id == "TPL-06" and not c["training_conditions"]:
            add_issue("R-TPL-03", "ERROR", tpl_id, row, code or None, name,
                      f"《{c['file']}》第 {row} 行实训项目《{name}》缺少省厅必填项『实训条件（实训室、实训设备）』。",
                      "请补全实训室名称、工位数与核心设备说明。")

        # R-TPL-04: 考核方式
        if c["assessment"] not in ("考试", "考查"):
            add_issue("R-TPL-04", "ERROR", tpl_id, row, code or None, name,
                      f"《{c['file']}》第 {row} 行《{name}》考核方式为『{c['assessment'] or '空'}』，省厅仅接受『考试』或『考查』（禁止 * / 限*）。",
                      "请改为『考试』或『考查』。")

        # R-TPL-02: 课程性质与省厅静默默认值陷阱
        nature = c["nature"]
        if nature not in ("必修", "选修"):
            add_issue("R-TPL-02", "ERROR", tpl_id, row, code or None, name,
                      f"《{c['file']}》第 {row} 行《{name}》课程性质为『{nature or '空'}』，仅允许『必修』或『选修』。",
                      "请显式填写『必修』或『选修』。")
        else:
            if nature == "选修":
                if c["elective_type"] not in ("限选", "任选"):
                    add_issue("R-TPL-02", "ERROR", tpl_id, row, code or None, name,
                              f"《{c['file']}》第 {row} 行选修课《{name}》『选修课类型』为『{c['elective_type'] or '空'}』，省厅将静默按『限选』存入！",
                              "请显式填写『限选』或『任选』。")
                elif c["elective_type"] == "任选" and c["include_stats"] not in ("是", "否"):
                    add_issue("R-TPL-02", "ERROR", tpl_id, row, code or None, name,
                              f"《{c['file']}》第 {row} 行任选课《{name}》『是否计入统计』为『{c['include_stats'] or '空'}』，省厅将静默按『是』存入导致总学分虚高！",
                              "请显式填写『是』或『否』。")
            elif nature == "必修":
                if c["elective_type"] or c["include_stats"]:
                    add_issue("R-TPL-02", "ERROR", tpl_id, row, code or None, name,
                              f"《{c['file']}》第 {row} 行必修课《{name}》的『选修课类型』『是否计入统计』须留空（当前：{c['elective_type']}/{c['include_stats']}）。",
                              "必修课请清空『选修课类型』与『是否计入统计』列。")

        # R-MATH-01: 学时学分数值与行内守恒
        total = to_float(c["total_raw"])
        theory = to_float(c["theory_raw"])
        practice = to_float(c["practice_raw"])
        credits = to_float(c["credits_raw"])
        math_ok = True
        if total is None or theory is None or practice is None or credits is None:
            math_ok = False
            add_issue("R-MATH-01", "ERROR", tpl_id, row, code or None, name,
                      f"《{c['file']}》第 {row} 行《{name}》存在非数字学时或学分（总={c['total_raw']!r}, 理={c['theory_raw']!r}, 实={c['practice_raw']!r}, 分={c['credits_raw']!r}）。",
                      "请将学时与学分修正为有效数字。")
        else:
            if total <= 0 or credits <= 0 or theory < 0 or practice < 0:
                math_ok = False
                add_issue("R-MATH-01", "ERROR", tpl_id, row, code or None, name,
                          f"《{c['file']}》第 {row} 行《{name}》总学时/学分须 >0 且理论/实践学时须 >=0。",
                          "请修正学时与学分数值。")
            elif abs(theory + practice - total) > 1e-6:
                math_ok = False
                add_issue("R-MATH-01", "ERROR", tpl_id, row, code or None, name,
                          f"《{c['file']}》第 {row} 行《{name}》理论学时({theory:g}) + 实践学时({practice:g}) ≠ 总学时({total:g})。",
                          "请使理论学时与实践学时之和精确等于总学时。")

            # R-TPL-05: 实训/实习纯实践预警
            if tpl_id in ("TPL-06", "TPL-07") and theory > 0:
                add_issue("R-TPL-05", "WARN", tpl_id, row, code or None, name,
                          f"《{c['file']}》第 {row} 行《{name}》（{tpl_id}）理论学时为 {theory:g}（实训/实习模板常规应为 0）。",
                          "请确认纯实训/实习课程是否应将理论学时设为 0。")

        # R-MATH-05: 1-8 学期格纯正数、禁带 W 后缀、至少填 1 期
        valid_terms = []
        bad_terms = []
        for idx_t, t_raw in enumerate(c["term_raws"], start=1):
            if not t_raw:
                continue
            if RE_TERM_SUFFIX_BAD.search(t_raw) or not RE_PURE_POSITIVE_NUM.match(t_raw):
                bad_terms.append(f"第{idx_t}学期={t_raw!r}")
            else:
                val_t = float(t_raw)
                if val_t <= 0:
                    bad_terms.append(f"第{idx_t}学期={t_raw!r}")
                else:
                    valid_terms.append((idx_t, val_t))
        if bad_terms:
            add_issue("R-MATH-05", "ERROR", tpl_id, row, code or None, name,
                      f"《{c['file']}》第 {row} 行《{name}》学期格含非法后缀或非正值（{'、'.join(bad_terms)}）；省厅表 1–8 学期仅接受纯正数，禁止带 W/周/H 后缀。",
                      "请移除 W 等单位字母，仅保留纯数字周学时或周数。")
        if not valid_terms:
            add_issue("R-MATH-05", "ERROR", tpl_id, row, code or None, name,
                      f"《{c['file']}》第 {row} 行《{name}》第 1–8 学期均未填写开课负荷（至少须填写 1 个学期）。",
                      "请至少填写 1 个开课学期的周学时或实训/实习周数。")

        # R-CODE-01 / 02 / 03 / 04: 课程编码全量校验
        if not code:
            add_issue("R-CODE-01", "ERROR", tpl_id, row, None, name,
                      f"《{c['file']}》第 {row} 行《{name}》缺少课程编码。", "请分配标准 BK 课程母码。")
        else:
            if code in code_seen:
                prev = code_seen[code]
                add_issue("R-CODE-04", "ERROR", tpl_id, row, code, name,
                          f"课程编码 {code} 重复分配给了《{prev['file']}》第{prev['row']}行《{prev['name']}》与《{c['file']}》第{row}行《{name}》，导出省厅将引发覆盖冲突。",
                          "请为重复课程重新分配未占用的独立 BK 课号。")
            else:
                code_seen[code] = c

            if RE_FULLWIDTH_OR_SPACE.search(code):
                add_issue("R-CODE-01", "ERROR", tpl_id, row, code, name,
                          f"《{c['file']}》第 {row} 行《{name}》编码『{code}』含全角括号/空格/非法字符。",
                          "请改用标准纯半角 BK 编码（课程组须拆为组码+独立子课码）。")
            elif RE_VB_CROSS_TERM_SUB.match(code):
                add_issue("R-CODE-04", "ERROR", tpl_id, row, code, name,
                          f"《{c['file']}》第 {row} 行《{name}》编码『{code}』为跨学期开课子码，禁止写入省厅 7 表。",
                          "省厅 7 表每门跨学期课程只填 1 行母码并填写多个学期列。")
            else:
                m_pub = RE_VB_PUBLIC_MASTER.match(code)
                m_maj = RE_VB_MAJOR_MASTER.match(code)
                if not m_pub and not m_maj:
                    add_issue("R-CODE-01", "ERROR", tpl_id, row, code, name,
                              f"《{c['file']}》第 {row} 行《{name}》编码『{code}』不符合 12 位公课母码或 14 位专业课母码规范。",
                              "请核对 BK 编码位宽与各段位字典。")
                else:
                    if m_pub and spec:
                        xx = m_pub.group(1)
                        allow_xx = spec["allow_public_xx"]
                        if allow_xx != "ALL" and xx not in allow_xx:
                            add_issue("R-CODE-02", "ERROR", tpl_id, row, code, name,
                                      f"《{c['file']}》第 {row} 行《{name}》公课编码 {code}（XX={xx}）不应落入 {tpl_id}（{spec['name']}）。",
                                      "请将该公课放入对应公共基础表，或更换为本表对应的专业课编码。")
                    elif m_maj and spec:
                        dd, mm, _ff, cc, _y = m_maj.groups()
                        if cc not in spec["allowed_cc"]:
                            add_issue("R-CODE-02", "ERROR", tpl_id, row, code, name,
                                      f"《{c['file']}》第 {row} 行《{name}》编码 {code} 模块码 CC={cc} 与所属模板 {tpl_id}（期望 CC={spec['allowed_cc'] or '公课码'}）不匹配。",
                                      "请将该课程移至对应省厅分表，或按当前分类重新取号。")
                        if major_prefix and (dd + mm) != major_prefix:
                            add_issue("R-CODE-02", "ERROR", tpl_id, row, code, name,
                                      f"《{c['file']}》第 {row} 行《{name}》编码 {code} 院系专业前缀 {dd + mm} 与 --major-prefix={major_prefix} 不匹配。",
                                      f"请确认本专业编码前缀为 BK{major_prefix}。")

                    if math_ok and total and total > 0:
                        exp_y = expected_teaching_mode(theory, practice)
                        y_digit = code[8] if m_pub else code[10]
                        if exp_y and y_digit != exp_y:
                            add_issue("R-CODE-03", "ERROR", tpl_id, row, code, name,
                                      f"《{c['file']}》第 {row} 行《{name}》编码 {code} 教学形态码为 {y_digit}，与理实学时（理论 {theory:g}/实践 {practice:g} → 应为 {exp_y}）不符。",
                                      "请核对理论/实践学时是否填反，或更新编码形态位 Y。")

        # 课程名全局唯一
        if name:
            if name in name_seen:
                prev = name_seen[name]
                add_issue("R-CODE-04", "ERROR", tpl_id, row, code or None, name,
                          f"课程名称《{name}》在《{prev['file']}》第{prev['row']}行与《{c['file']}》第{row}行重复出现。",
                          "请合并或区分同名课程。")
            else:
                name_seen[name] = c

        in_eff = not (
            nature == "选修"
            and c["elective_type"] == "任选"
            and c["include_stats"] == "否"
        )
        parsed_courses.append({
            **c,
            "total": total or 0.0,
            "theory": theory or 0.0,
            "practice": practice or 0.0,
            "credits": credits or 0.0,
            "valid_terms": valid_terms,
            "in_eff": in_eff,
        })

    # 更新每张表的 effective_courses 计数
    eff_by_file = {}
    for pc in parsed_courses:
        if pc["in_eff"]:
            eff_by_file[pc["file"]] = eff_by_file.get(pc["file"], 0) + 1
    for tm in tables_meta:
        tm["effective_courses"] = eff_by_file.get(tm["file"], 0)

    # ---- 合并统计（基于有效统计集合 S_eff） ----
    eff_courses = [c for c in parsed_courses if c["in_eff"]]
    excluded_courses = [c for c in parsed_courses if not c["in_eff"]]

    total_credits = sum(c["credits"] for c in eff_courses)
    total_hours = sum(c["total"] for c in eff_courses)
    theory_hours = sum(c["theory"] for c in eff_courses)
    practice_hours = sum(c["practice"] for c in eff_courses)
    req_hours = sum(c["total"] for c in eff_courses if c["nature"] == "必修")
    ele_hours = sum(c["total"] for c in eff_courses if c["nature"] == "选修")
    ele_credits = sum(c["credits"] for c in eff_courses if c["nature"] == "选修")
    pub_hours = sum(c["total"] for c in eff_courses if c["tpl_id"] in ("TPL-01", "TPL-02") or c["category"] in ("公共基础", "公共选修"))

    practice_ratio = (practice_hours / total_hours) if total_hours > 0 else 0.0
    elective_ratio = (ele_hours / total_hours) if total_hours > 0 else 0.0
    elective_credit_ratio = (ele_credits / total_credits) if total_credits > 0 else 0.0
    general_ratio = (pub_hours / total_hours) if total_hours > 0 else 0.0

    present_tpls = {c["tpl_id"] for c in parsed_courses if c["tpl_id"] in TPL_SPECS} | {
        tm["tpl_id"] for tm in tables_meta if tm.get("tpl_id") in TPL_SPECS
    }
    missing_tpls = [t for t in TPL_ORDER if t not in present_tpls]

    # TPL-05 双性质硬约束：只要包含 TPL-05 即立刻严格判定
    if "TPL-05" in present_tpls:
        ext_all = [c for c in parsed_courses if c["tpl_id"] == "TPL-05"]
        ext_req = [c for c in ext_all if c["nature"] == "必修"]
        ext_ele_eff = [c for c in ext_all if c["nature"] == "选修" and c["in_eff"]]
        if len(ext_req) >= 1 and len(ext_ele_eff) >= 1:
            add_check("通过", "职本红线 4：专业拓展课双性质硬约束（TPL-05）",
                      f"必修 {len(ext_req)} 门 + 计统选修 {len(ext_ele_eff)} 门（另含 {len(ext_all) - len(ext_req) - len(ext_ele_eff)} 门不计统备用选修）")
        else:
            miss = []
            if len(ext_req) < 1:
                miss.append("至少 1 门必修课")
            if len(ext_ele_eff) < 1:
                miss.append("至少 1 门计入统计的选修课")
            msg = f"TPL-05 专业拓展课程须同时包含 ≥1 门必修与 ≥1 门计统选修，当前缺少：{'、'.join(miss)}。"
            add_check("不通过", "职本红线 4：专业拓展课不满足双性质硬约束", msg)
            add_issue("R-RED-05", "ERROR", "TPL-05", 0, None, None, msg,
                      "请在 TPL-05 中至少配置 1 门必修课及 1 门计入统计的选修课。")

    # 是否进入「全案合并五大红线硬阻断」判定：
    # 同时包含公共基础表（TPL-01/TPL-02）与专业表（TPL-03~TPL-07），或显式传入 --strict / --credits / --hours
    has_public_part = bool(present_tpls & {"TPL-01", "TPL-02"})
    has_major_part = bool(present_tpls & {"TPL-03", "TPL-04", "TPL-05", "TPL-06", "TPL-07"})
    is_full_suite = (has_public_part and has_major_part) or bool(args.strict or args.credits is not None or args.hours is not None)

    if is_full_suite and total_hours > 0:
        if missing_tpls:
            add_check("预警", "省厅 7 表完整性提示", f"已检出 {len(present_tpls)}/7 张分表，尚未包含：{'、'.join(missing_tpls)}")
        else:
            add_check("通过", "省厅 7 张导入表齐全", "TPL-01 ~ TPL-07 全部 7 张分表均已纳入合并核验")

        # 红线 1：实践 > 60%
        if practice_hours * 100.0 > total_hours * 60.0 + 1e-9:
            add_check("通过", "职本红线 1：整套 7 表实践教学学时占比（严格 > 60%）",
                      f"实践 {practice_hours:g}h / 总 {total_hours:g}h = {practice_ratio:.2%}")
        else:
            gap = max(0.0, total_hours * 0.60 - practice_hours)
            msg = f"整套 7 表实践学时占比为 {practice_ratio:.2%}（{practice_hours:g}/{total_hours:g}h），未达到职业本科严格 > 60% 红线（需再增 > {gap:g}h）。"
            add_check("不通过", "职本红线 1：整套 7 表实践学时占比未超 60%", msg)
            add_issue("R-RED-01", "ERROR", "ALL", 0, None, None, msg, "请增补专业课实践学时或实训/实习周数。")

        # 红线 2：选修 > 10%
        if ele_hours * 100.0 > total_hours * 10.0 + 1e-9:
            add_check("通过", "职本红线 2：整套 7 表选修课学时占比（严格 > 10%）",
                      f"计统选修 {ele_hours:g}h / 总 {total_hours:g}h = {elective_ratio:.2%}（选修学分占比参考：{elective_credit_ratio:.2%}）")
        else:
            gap = max(0.0, total_hours * 0.10 - ele_hours)
            msg = f"整套 7 表计统选修学时占比为 {elective_ratio:.2%}（{ele_hours:g}/{total_hours:g}h），未达到职业本科严格 > 10% 红线（需再增 > {gap:g}h）。"
            add_check("不通过", "职本红线 2：整套 7 表选修学时占比未超 10%", msg)
            add_issue("R-RED-02", "ERROR", "ALL", 0, None, None, msg, "请核查 TPL-02/TPL-05 选修课学时及『是否计入统计』标记。")

        # 红线 3：公共基础 > 25%
        if pub_hours * 100.0 > total_hours * 25.0 + 1e-9:
            add_check("通过", "职本红线 3：整套 7 表公共基础课学时占比（严格 > 25%）",
                      f"公共基础（TPL-01+TPL-02）{pub_hours:g}h / 总 {total_hours:g}h = {general_ratio:.2%}")
        else:
            gap = max(0.0, total_hours * 0.25 - pub_hours)
            msg = f"整套 7 表公共基础课学时占比为 {general_ratio:.2%}（{pub_hours:g}/{total_hours:g}h），未达到职业本科严格 > 25% 红线（需再增 > {gap:g}h）。"
            add_check("不通过", "职本红线 3：整套 7 表公共基础学时占比未超 25%", msg)
            add_issue("R-RED-03", "ERROR", "ALL", 0, None, None, msg, "请核对 TPL-01 公必底板与 TPL-02 公选课是否完整导入。")

        # 红线 5：三维汇总守恒 + 声明总量
        by_tpl_hours = sum(c["total"] for c in eff_courses)
        tri_ok = (
            abs(by_tpl_hours - total_hours) <= 1e-6
            and abs((req_hours + ele_hours) - total_hours) <= 1e-6
            and abs((theory_hours + practice_hours) - total_hours) <= 1e-6
        )
        if tri_ok:
            add_check("通过", "职本红线 5：三维汇总守恒（分表=必选=理实）",
                      f"有效总计 {total_credits:g} 学分 / {total_hours:g} 学时（必修 {req_hours:g}h + 选修 {ele_hours:g}h；理论 {theory_hours:g}h + 实践 {practice_hours:g}h）")
        else:
            msg = f"三维汇总不守恒：总学时 {total_hours:g}h vs 必选 {req_hours + ele_hours:g}h vs 理实 {theory_hours + practice_hours:g}h。"
            add_check("不通过", "职本红线 5：三维汇总不守恒", msg)
            add_issue("R-MATH-02", "ERROR", "ALL", 0, None, None, msg)

        if args.credits is not None:
            ok = abs(total_credits - args.credits) < 1e-4
            d = f"S_eff 学分合计 {total_credits:g} vs 声明 {args.credits:g}（差 {total_credits - args.credits:+g}）"
            add_check("通过" if ok else "不通过", "声明总学分一致性", d)
            if not ok:
                add_issue("R-MATH-02", "ERROR", "ALL", 0, None, None, d)
        if args.hours is not None:
            ok = abs(total_hours - args.hours) < 1e-4
            d = f"S_eff 学时合计 {total_hours:g} vs 声明 {args.hours:g}（差 {total_hours - args.hours:+g}）"
            add_check("通过" if ok else "不通过", "声明总学时一致性", d)
            if not ok:
                add_issue("R-MATH-02", "ERROR", "ALL", 0, None, None, d)
    elif parsed_courses:
        add_check(
            "预警",
            "局部单表/子集模式（暂跳过全案三大占比红线阻断）",
            f"当前仅包含 {', '.join(sorted(present_tpls)) or '未识别表'}（缺少 {', '.join(missing_tpls)}），已完成全部表结构、必填项、静默陷阱与 BK 编码校验；集齐整套 7 表后自动触发实践>60%/选修>10%/公基>25% 硬红线核验。",
        )

    # 汇总检查项（按规则大类归集展示）
    rule_groups = [
        ("R-TPL-01", "物理模板结构与防示例残留（Sheet名/R1–R4/示例行）"),
        ("R-TPL-02", "省厅静默默认值陷阱拦截（课程性质/选修课类型/是否计入统计）"),
        ("R-TPL-03", "分表必填文本校验（目标/内容/TPL-04工作任务/TPL-06实训条件）"),
        ("R-TPL-04", "考核方式枚举洁净校验（考试/考查，禁 */限*）"),
        ("R-MATH-01", "单行理实学时守恒（理论+实践=总学时）"),
        ("R-MATH-05", "1–8 学期格纯正数与必填校验（禁带 W 后缀）"),
        ("R-CODE-01", "职本 BK 12/14 位母码规范与全角字符拦截"),
        ("R-CODE-02", "模块码 CC 归表一致性与专业前缀校验"),
        ("R-CODE-03", "教学形态码 Y 与理实学时一致性校验"),
        ("R-CODE-04", "跨表课程编码全局去重与防子码混入校验"),
    ]
    summary_checks = []
    for rid, title in rule_groups:
        errs = [x for x in issues if x["rule_id"] == rid and x["severity"] == "ERROR"]
        if errs:
            summary_checks.append({
                "level": "不通过",
                "title": f"[{rid}] {title}",
                "detail": f"共命中 {len(errs)} 处：" + "；".join(e["message"] for e in errs[:4]) + ("…" if len(errs) > 4 else ""),
            })
        else:
            summary_checks.append({
                "level": "通过",
                "title": f"[{rid}] {title}",
                "detail": "全部通过",
            })

    all_checks = summary_checks + checks
    error_count = sum(1 for x in issues if x["severity"] == "ERROR")
    warn_count = sum(1 for x in issues if x["severity"] == "WARN")
    passed = error_count == 0 and not any(c["level"] == "不通过" for c in all_checks)

    return {
        "passed": passed,
        "error_count": error_count,
        "warn_count": warn_count,
        "is_full_suite": is_full_suite,
        "present_tpls": sorted(present_tpls),
        "missing_tpls": missing_tpls,
        "metrics": {
            "total_courses": len(parsed_courses),
            "effective_courses": len(eff_courses),
            "excluded_courses": len(excluded_courses),
            "total_credits": round(total_credits, 2),
            "total_hours": round(total_hours, 2),
            "theory_hours": round(theory_hours, 2),
            "practice_hours": round(practice_hours, 2),
            "practice_ratio_pct": round(practice_ratio * 100, 2),
            "elective_ratio_pct": round(elective_ratio * 100, 2),
            "elective_credit_ratio_pct": round(elective_credit_ratio * 100, 2),
            "general_ratio_pct": round(general_ratio * 100, 2),
        },
        "tables": tables_meta,
        "checks": all_checks,
        "issues": issues,
    }


def render_md(res):
    m = res["metrics"]
    verdict = "通过" if res["passed"] else f"不通过（ERROR {res['error_count']} 项，WARN {res['warn_count']} 项）"
    lines = [
        "# 职业本科省厅 7 张课程导入表确定性校验报告",
        "",
        f"- 总体结论：**{verdict}**",
        f"- 扫描文件数：{len(res['tables'])}｜识别模板：{', '.join(res['present_tpls']) or '无'}｜全案合并校验：{'是' if res['is_full_suite'] else '否（局部单表/子集）'}",
        f"- 课程门数：全表 {m['total_courses']} 门（计入统计 S_eff={m['effective_courses']} 门，排除不计统任选 {m['excluded_courses']} 门）",
        f"- 有效学分/学时：{m['total_credits']:g} 学分 / {m['total_hours']:g} 学时（理论 {m['theory_hours']:g}h + 实践 {m['practice_hours']:g}h）",
        f"- 关键占比：实践 {m['practice_ratio_pct']}%（红线 >60%）｜选修学时 {m['elective_ratio_pct']}%（红线 >10%，学分占比参考 {m['elective_credit_ratio_pct']}%）｜公共基础 {m['general_ratio_pct']}%（红线 >25%）",
        "",
        "## 一、已扫描导入表清单",
        "",
        "| 文件名 | 模板编号 | 模板名称 | 解析引擎 | 课程数(S_eff) | 结构校验 |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    for t in res["tables"]:
        lines.append(
            f"| {t['file']} | {t['tpl_id'] or '未识别'} | {t['tpl_name'] or '-'} | {t['engine']} | {t['courses']}({t['effective_courses']}) | {'通过' if t['structure_ok'] else '异常'} |"
        )
    lines += [
        "",
        "## 二、逐项规则核验结果",
        "",
        "| 结论 | 检查项 | 说明 |",
        "| --- | --- | --- |",
    ]
    for c in res["checks"]:
        lines.append(f"| {c['level']} | {c['title']} | {c['detail']} |")

    if res["issues"]:
        lines += [
            "",
            "## 三、必改问题与预警明细",
            "",
            "| 级别 | 规则编号 | 目标表 | 行号 | 课程编码 | 课程名称 | 问题描述 | 修复建议 |",
            "| --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
        for it in res["issues"]:
            lines.append(
                f"| {it['severity']} | {it['rule_id']} | {it.get('target_tpl', '')} | {it.get('row_index', '')} | "
                f"{it.get('course_code', '')} | {it.get('course_name', '')} | {it['message']} | {it.get('fix_hint', '')} |"
            )

    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser(description="山东省教育厅职业本科 7 张课程导入表确定性校验器")
    ap.add_argument("paths", nargs="+", help="单个或多个导入表文件（.xlsx/.csv/.json）或包含它们的目录路径")
    ap.add_argument("--tpl", default=None, help="单文件时显式指定模板编号（TPL-01 ~ TPL-07）")
    ap.add_argument("--major-prefix", default=None, help="职业本科 4 位院系+专业码 DDMM（如 0401 或 BK0401）")
    ap.add_argument("--credits", type=float, default=None, help="方案声明总学分")
    ap.add_argument("--hours", type=float, default=None, help="方案声明总学时")
    ap.add_argument("--strict", action="store_true", help="即使缺少部分分表也强制触发全案三大占比红线硬阻断")
    ap.add_argument("--stdlib-xlsx", action="store_true", help="强制使用纯标准库 zipfile+xml 解析 .xlsx（不依赖 openpyxl）")
    ap.add_argument("--json", action="store_true", help="输出结构化 JSON")
    ap.add_argument("--out", default=None, help="另存 Markdown 报告路径")
    args = ap.parse_args()

    try:
        filepaths = collect_input_files(args.paths)
        if not filepaths:
            print("指定路径中未找到可校验的 .xlsx/.csv/.json 文件。", file=sys.stderr)
            return 2
        res = validate_all(filepaths, args)
    except (InputError, zipfile.BadZipFile, ET.ParseError, json.JSONDecodeError, OSError, ValueError, KeyError) as exc:
        print(f"输入错误：{exc}", file=sys.stderr)
        return 2
    md = render_md(res)

    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        print(md)

    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(md)
        print(f"\n已保存：{args.out}", file=sys.stderr)

    return 0 if res["passed"] else 1


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    sys.exit(main())
