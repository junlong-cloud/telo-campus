#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""职教微课导演分镜单「防 AI 偷懒 + 获奖课标准」8 项硬质检校验器（零第三方依赖）。

用法：
  python validate_storyboard.py storyboard.json [--json]

退出码：
  0 = 8 项门禁全部通过（允许放行进入渲染）
  1 = 存在不通过项（输出精确镜头号与打回重写指令）
  2 = 文件路径或 JSON 格式错误
"""
import json
import re
import sys
from collections import OrderedDict

ALLOWED_PARADIGMS = {"V1", "V2", "V3", "V4", "V5"}
ALLOWED_BOARD_STYLES = {"chalkboard", "whiteboard", "sketchnote", "blueprint"}
ALLOWED_AVATAR_MODES = {"full_center", "pip_bottom_right", "split_left_32", "hidden"}

ALLOWED_ENTER = {
    "spring_slide_up_damped",
    "mask_reveal_left",
    "split_screen_wipe",
    "zoom_focus_anchor",
    "callout_line_draw",
    "card_stagger_cascade",
    "data_counter_roll",
    "opacity_fade_basic",
    "camera_dolly_in_smooth",
    "camera_orbit_reveal",
    "exploded_3d_separate",
    "xray_shell_dissolve",
    "chalk_stroke_write",
    "marker_sketch_build",
    "blueprint_grid_trace",
    "sketchnote_panel_draw",
}

ALLOWED_ACTIONS = {
    "highlight_number_badge",
    "svg_callout_line_draw",
    "magnifier_loupe_zoom",
    "red_green_split_compare",
    "heatmap_color_shift",
    "curve_morph_transition",
    "slider_parameter_sweep",
    "3d_motion_articulate",
    "3d_hud_tag_track",
    "checklist_item_tick",
    "sketch_arrow_annotate",
    "spotlight_dim_surround",
}

ALLOWED_TRANSITIONS = {
    "hard_cut_on_beat",
    "smooth_wipe_left_300ms",
    "zoom_continuity_match",
    "board_pan_camera",
    "stage_title_divider",
}

ALLOWED_SFX = {
    "soft_tick",
    "callout_pop",
    "mechanical_damped_slide",
    "chalk_scratch",
    "marker_glide",
    "tension_alert_subtle",
    "error_buzzer_soft",
    "check_confirm_chime",
    "stage_whoosh_soft",
}

ALLOWED_BGM = {
    "upbeat_opening_light",
    "calm_analytical_low",
    "steady_practical_groove",
    "warm_wrapup_lift",
    "none_pure_focus",
}

KEY_SFX_ACTIONS = {
    "red_green_split_compare",
    "heatmap_color_shift",
    "checklist_item_tick",
    "magnifier_loupe_zoom",
}

BANNED_SLOP_PATTERNS = [
    r"自由发挥",
    r"加点动效",
    r"加些动效",
    r"酷炫一点",
    r"炫酷一点",
    r"适当过渡",
    r"类似\s*PPT",
    r"紫粉渐变",
    r"赛博霓虹",
    r"霓虹发光",
    r"无限弹跳",
    r"随机表情符号",
    r"卡通头像|矢量小人|火柴人|简笔画人物|圆柱体拼人",
    r"\bTBD\b",
    r"\bTODO\b",
    r"待补充|待定",
]

DIRECTORY_OPENING_PATTERNS = [
    r"今天我们来学习第",
    r"本节课的目录",
    r"下面先看学习目标",
    r"今天讲项目.{0,12}任务",
    r"大家好[，,]\s*欢迎来到第",
]

CLICHE_IDEOLOGY_PATTERNS = [
    r"弘扬正能量",
    r"为实现.{0,8}伟大复兴",
    r"贡献青春力量",
    r"牢记使命.{0,6}努力学习",
    r"争做新时代.{0,6}好青年",
]

PRECISION_ANCHOR_RE = re.compile(
    r"(?:\d+(?:\.\d+)?\s*(?:cm|mm|m|kg|kPa|MPa|V|A|Ω|Hz|ms|N·m|°|度|%|厘米|毫米|倍))"
    r"|(?:\d+\s*[:：]\s*\d+)"
    r"|(?:[A-Z]{2,}[0-9]*|FlexiForce|AMI3037|BP\s*点|SNP|GB/T|ISO|CAD|PLC|BMS|PID)"
    r"|(?:传感器|测定器|国标|公差|斜方肌|背阔肌|肩胛骨|锁骨|肱骨|肋骨|放码尺)"
)

FULL_STAGES = [
    ("任务导入", 0.10, 0.18),
    ("知识讲解", 0.30, 0.45),
    ("技能实操", 0.30, 0.45),
    ("小总结", 0.08, 0.16),
]

QUICK_STAGES = [
    ("抛题抓错因", 0.12, 0.25),
    ("逐步破题", 0.55, 0.75),
    ("口诀与变式", 0.12, 0.25),
]


def count_zh_chars(text):
    return len(re.findall(r"[\u4e00-\u9fff]", text or ""))


def count_spoken_units(text):
    """估算中文口播音节数：汉字按 1 计，数字/英文缩略词按实际读音估算。"""
    s = text or ""
    zh = len(re.findall(r"[\u4e00-\u9fff]", s))
    nums = sum(min(len(m), 4) for m in re.findall(r"\d+(?:\.\d+)?", s))
    eng = sum(min(len(m), 3) for m in re.findall(r"[A-Za-z]+", s))
    return zh + nums + eng


def compute_verbatim_overlap(screen_text, narration):
    """检查屏幕中文是否直接照搬口播长句（6 字滑窗重合率）。"""
    sc = "".join(re.findall(r"[\u4e00-\u9fff]", screen_text or ""))
    na = "".join(re.findall(r"[\u4e00-\u9fff]", narration or ""))
    if len(sc) < 6 or not na:
        return 0.0
    win = 6
    grams = [sc[i : i + win] for i in range(len(sc) - win + 1)]
    hits = sum(1 for g in grams if g in na)
    return hits / len(grams)


def validate(data):
    gates = []

    def add_gate(code, name, passed, issues, metrics=None):
        gates.append(
            {
                "code": code,
                "name": name,
                "status": "PASS" if passed else "FAIL",
                "issues": issues,
                "metrics": metrics or {},
            }
        )

    meta = data.get("courseMeta") or {}
    shots = data.get("shots") or []
    mode = meta.get("mode", "")

    if not shots or not isinstance(shots, list):
        add_gate("G0", "基础结构完整性", False, ["shots 不能为空，必须为分镜数组"])
        return {"passed": False, "gates": gates, "reworkShotIds": []}

    rework_shots = OrderedDict()

    def mark_rework(shot_id, reason):
        rework_shots.setdefault(shot_id, []).append(reason)

    # ---------------- G1: 结构与时长配比 ----------------
    g1_issues = []
    stage_spec = FULL_STAGES if mode == "full_microcourse" else QUICK_STAGES if mode == "quick_explainer" else None
    total_dur = sum(float(s.get("durationSec") or 0) for s in shots)
    if stage_spec is None:
        g1_issues.append(f"courseMeta.mode 非法：{mode!r}（仅支持 full_microcourse / quick_explainer）")
    else:
        min_tot, max_tot = (300, 600) if mode == "full_microcourse" else (60, 300)
        if not (min_tot <= total_dur <= max_tot):
            g1_issues.append(f"总时长 {total_dur:.0f}s 超出 {mode} 允许范围 [{min_tot}s, {max_tot}s]")

        expected_order = [st[0] for st in stage_spec]
        seen_seq = []
        stage_durs = OrderedDict((st[0], 0.0) for st in stage_spec)
        for s in shots:
            sid = s.get("shotId", "?")
            st = s.get("stage", "")
            if st not in stage_durs:
                g1_issues.append(f"{sid} 阶段名非法：{st!r}（允许：{expected_order}）")
                mark_rework(sid, "阶段名称不符合所选微课形态")
                continue
            stage_durs[st] += float(s.get("durationSec") or 0)
            if not seen_seq or seen_seq[-1] != st:
                seen_seq.append(st)

        if seen_seq != expected_order:
            g1_issues.append(f"阶段顺序或完整性不符：实际 {seen_seq}，期望 {expected_order}")

        if total_dur > 0:
            for st_name, lo, hi in stage_spec:
                ratio = stage_durs[st_name] / total_dur
                if not (lo <= ratio <= hi):
                    g1_issues.append(
                        f"阶段「{st_name}」占比 {ratio*100:.1f}%（{stage_durs[st_name]:.0f}s）超出区间 [{lo*100:.0f}%, {hi*100:.0f}%]"
                    )

    # 语速与开场钩子检查
    s01 = shots[0]
    for pat in DIRECTORY_OPENING_PATTERNS:
        if re.search(pat, s01.get("narration") or ""):
            sid = s01.get("shotId", "S01")
            g1_issues.append(f"{sid} 触发“念目录/模板开场”禁用句式，前 15 秒必须用真实痛点或对比切入")
            mark_rework(sid, "改写开场口播为真实痛点切入，严禁念课程目录")
            break

    speed_outliers = []
    for s in shots:
        sid = s.get("shotId", "?")
        dur = float(s.get("durationSec") or 0)
        units = count_spoken_units(s.get("narration") or "")
        if dur <= 0:
            g1_issues.append(f"{sid} durationSec 必须 > 0")
            mark_rework(sid, "补齐合法镜头时长")
            continue
        cps = units / dur
        if cps < 2.2 or cps > 4.8:
            speed_outliers.append(f"{sid}({cps:.2f}字/秒, {units}音节/{dur:.0f}s)")
            mark_rework(sid, f"口播与时长失衡（{cps:.2f}字/秒，应在 2.2–4.8 字/秒）")
    if speed_outliers:
        g1_issues.append("口播语速与时长不匹配：" + "、".join(speed_outliers))

    add_gate(
        "G1",
        "结构顺序、阶段配比与口播语速",
        len(g1_issues) == 0,
        g1_issues,
        {"totalDurationSec": round(total_dur, 1), "shotCount": len(shots)},
    )

    # ---------------- G2: 防静止干停 ----------------
    g2_issues = []
    max_gap_all = 0.0
    for s in shots:
        sid = s.get("shotId", "?")
        dur = float(s.get("durationSec") or 0)
        beats = s.get("visualBeats") or []
        if not beats:
            g2_issues.append(f"{sid} 缺少 visualBeats（视觉节拍点），严禁整镜静止不动")
            mark_rework(sid, "补齐 visualBeats 视觉节拍（每 <=6 秒一次视觉变化）")
            continue
        times = []
        for idx, b in enumerate(beats):
            t = b.get("atSec")
            if t is None or float(t) < 0 or float(t) > dur:
                g2_issues.append(f"{sid} 第 {idx+1} 个节拍时间越界：{t}（镜头时长 {dur}s）")
                mark_rework(sid, "修正 visualBeats 时间戳至镜头时长范围内")
            else:
                times.append(float(t))
        if len(times) != len(beats):
            continue
        if times != sorted(times):
            g2_issues.append(f"{sid} visualBeats 未按时间递增排列：{times}")
            mark_rework(sid, "按时间顺序排列 visualBeats")
        if times[0] > 2.5:
            g2_issues.append(f"{sid} 首拍启动过慢（{times[0]:.1f}s > 2.5s）")
            mark_rework(sid, "将首个视觉动作提前至 2.5 秒内")
        max_gap_all = max(max_gap_all, times[0])
        for a, b_t in zip(times, times[1:]):
            gap = b_t - a
            max_gap_all = max(max_gap_all, gap)
            if gap > 6.0:
                g2_issues.append(f"{sid} 在 {a:.1f}s–{b_t:.1f}s 间静止干停 {gap:.1f}s（上限 6.0s）")
                mark_rework(sid, f"在 {a:.1f}s–{b_t:.1f}s 之间补充标注/放大/高亮动作")
        tail = dur - times[-1]
        max_gap_all = max(max_gap_all, tail)
        if tail > 6.0:
            g2_issues.append(f"{sid} 尾段静止干停 {tail:.1f}s（{times[-1]:.1f}s–{dur:.1f}s，上限 6.0s）")
            mark_rework(sid, "缩短尾段静默或增加收尾强调动效")

    add_gate(
        "G2",
        "防静止干停（视觉节拍间隔 <=6s）",
        len(g2_issues) == 0,
        g2_issues,
        {"maxVisualGapSec": round(max_gap_all, 2)},
    )

    # ---------------- G3: 防敷衍动效 ----------------
    g3_issues = []
    enters = []
    for s in shots:
        sid = s.get("shotId", "?")
        mr = s.get("motionRecipe") or {}
        ent = mr.get("enter", "")
        tr = mr.get("transitionOut", "")
        comp = (mr.get("component") or "").strip()
        recipe_id = (mr.get("recipeId") or "").strip()
        if not comp:
            g3_issues.append(f"{sid} 缺少具体渲染组件名 motionRecipe.component")
            mark_rework(sid, "指定明确的组件名称")
        if recipe_id:
            m_rc = re.match(r"^RC-(\d{3})$", recipe_id)
            if not m_rc or not (1 <= int(m_rc.group(1)) <= 108):
                g3_issues.append(f"{sid} 配方卡编号非法：{recipe_id!r}（须为 RC-001 至 RC-108）")
                mark_rework(sid, "从 07 百张镜头配方卡索引选择合法 recipeId（RC-001..RC-108）")
        if ent not in ALLOWED_ENTER:
            g3_issues.append(f"{sid} 进场动效不在词典内：{ent!r}")
            mark_rework(sid, "从 01 动效词典选择合法的 enter 枚举值")
        enters.append((sid, ent))
        if tr not in ALLOWED_TRANSITIONS:
            g3_issues.append(f"{sid} 转场不在词典内：{tr!r}")
            mark_rework(sid, "从 01 动效词典选择合法的 transitionOut 枚举值")
        for b in s.get("visualBeats") or []:
            act = b.get("action", "")
            if act not in ALLOWED_ACTIONS:
                g3_issues.append(f"{sid} 镜内动作不在词典内：{act!r}")
                mark_rework(sid, f"将动作 {act!r} 替换为 01 词典中的明确枚举值")

    basic_fade_count = sum(1 for _, e in enters if e == "opacity_fade_basic")
    fade_ratio = basic_fade_count / len(shots)
    if fade_ratio > 0.35:
        g3_issues.append(f"基础淡入 opacity_fade_basic 占比 {fade_ratio*100:.1f}% 超过上限 35%")

    for i in range(len(enters) - 2):
        if enters[i][1] and enters[i][1] == enters[i + 1][1] == enters[i + 2][1]:
            triplet = f"{enters[i][0]}-{enters[i+1][0]}-{enters[i+2][0]}"
            g3_issues.append(f"连续 3 镜重复同一进场动效 {enters[i][1]}（{triplet}）")
            mark_rework(enters[i + 1][0], "调整进场动效打破连续 3 镜重复")

    add_gate(
        "G3",
        "防敷衍动效（词典约束 / 淡入<=35% / 禁连3重复）",
        len(g3_issues) == 0,
        g3_issues,
        {"basicFadeRatioPct": round(fade_ratio * 100, 1)},
    )

    # ---------------- G4: 防 PPT 堆字 ----------------
    g4_issues = []
    max_screen_zh = 0
    for s in shots:
        sid = s.get("shotId", "?")
        sc = (s.get("screenText") or "").strip()
        zh_n = count_zh_chars(sc)
        max_screen_zh = max(max_screen_zh, zh_n)
        if not sc:
            g4_issues.append(f"{sid} 缺少精简屏幕视觉主文案 screenText")
            mark_rework(sid, "补充 8–25 字以内的精简屏幕要点文案")
        elif zh_n > 35:
            g4_issues.append(f"{sid} 屏幕汉字过多（{zh_n} 字 > 35 字上限），违背视听分流原则")
            mark_rework(sid, "精简 screenText 至 35 汉字以内，只留核心关键词与数值")
        ov = compute_verbatim_overlap(sc, s.get("narration") or "")
        if ov > 0.60:
            g4_issues.append(f"{sid} 屏幕文案与口播逐字重合率过高（{ov*100:.0f}% > 60%），像 PPT 念稿")
            mark_rework(sid, "将 screenText 提炼为视觉标签/结论式短句，避免照抄口播原句")

    add_gate(
        "G4",
        "防 PPT 堆字与视听分流（<=35汉字 / 重合<=60%）",
        len(g4_issues) == 0,
        g4_issues,
        {"maxScreenZhChars": max_screen_zh},
    )

    # ---------------- G5: 防漏用教师原图 ----------------
    g5_issues = []
    req_assets = meta.get("teacherAssetsRequired") or []
    req_ids = {a.get("assetId"): a for a in req_assets if a.get("assetId")}
    used_ids = set()
    for s in shots:
        sid = s.get("shotId", "?")
        ta = s.get("teacherAsset")
        if ta:
            aid = ta.get("assetId")
            if aid:
                used_ids.add(aid)
            if not (ta.get("file") or "").strip() or not (ta.get("focusRegion") or "").strip():
                g5_issues.append(f"{sid} 绑定 teacherAsset 不完整（须同时含 file 与 focusRegion）")
                mark_rework(sid, "补全 teacherAsset 的文件路径与放大聚焦部位")
    missing_assets = [aid for aid in req_ids if aid not in used_ids]
    if missing_assets:
        g5_issues.append(f"以下声明的教师标准素材未被任何镜头绑定：{missing_assets}")

    add_gate(
        "G5",
        "教师标准图纸与实拍素材实绑核查",
        len(g5_issues) == 0,
        g5_issues,
        {"requiredAssets": len(req_ids), "boundAssets": len(used_ids)},
    )

    # ---------------- G6: 防静音死板 ----------------
    g6_issues = []
    visual_shots = [s for s in shots if s.get("visualParadigm") in {"V1", "V2", "V3", "V4"}]
    sfx_hit = 0
    for s in shots:
        sid = s.get("shotId", "?")
        dur = float(s.get("durationSec") or 0)
        aud = s.get("audio") or {}
        bgm = aud.get("bgmMood", "")
        sfx_list = aud.get("sfx") or []
        if bgm not in ALLOWED_BGM:
            g6_issues.append(f"{sid} bgmMood 不在词典内：{bgm!r}")
            mark_rework(sid, "选择合法的 BGM 情绪枚举值")
        valid_sfx = 0
        for item in sfx_list:
            st_t = item.get("atSec")
            st_type = item.get("type", "")
            if st_type not in ALLOWED_SFX:
                g6_issues.append(f"{sid} 音效类型不在词典内：{st_type!r}")
                mark_rework(sid, f"将音效 {st_type!r} 替换为词典中的合法音效")
            elif st_t is None or float(st_t) < 0 or float(st_t) > dur:
                g6_issues.append(f"{sid} 音效时间戳越界：{st_t}（镜头时长 {dur}s）")
                mark_rework(sid, "修正音效时间戳")
            else:
                valid_sfx += 1
        if s in visual_shots and valid_sfx > 0:
            sfx_hit += 1
        beat_actions = {b.get("action") for b in (s.get("visualBeats") or [])}
        need_key_sfx = bool(beat_actions & KEY_SFX_ACTIONS) or (
            (s.get("motionRecipe") or {}).get("transitionOut") == "stage_title_divider"
        )
        if need_key_sfx and valid_sfx == 0:
            g6_issues.append(f"{sid} 含对比/热力/放大/打勾或阶段转场但未配置音效")
            mark_rework(sid, "为关键视觉节点补配克制拟物或提示音效")

    sfx_cov = (sfx_hit / len(visual_shots)) if visual_shots else 1.0
    if sfx_cov < 0.70:
        g6_issues.append(f"视觉镜头音效覆盖率过低：{sfx_cov*100:.1f}%（底线 >=70%）")

    add_gate(
        "G6",
        "防静音死板（音效覆盖率>=70% & 关键节点必配音）",
        len(g6_issues) == 0,
        g6_issues,
        {"sfxCoveragePct": round(sfx_cov * 100, 1)},
    )

    # ---------------- G7: 防审美跑偏与缺高光 ----------------
    g7_issues = []
    # 排除生图/生视频否定约束字段（negativeConstraints）后再扫廉价黑名单词，避免“无霓虹光/无卡通头像”误报
    raw_dump = re.sub(
        r'"negativeConstraints"\s*:\s*(?:"(?:\\.|[^"\\])*"|\[[\s\S]*?\])',
        '"negativeConstraints":""',
        json.dumps(data, ensure_ascii=False),
    )
    slop_hits = [pat for pat in BANNED_SLOP_PATTERNS if re.search(pat, raw_dump, re.IGNORECASE)]
    if slop_hits:
        g7_issues.append(f"命中禁用廉价样式或空泛偷懒词：{slop_hits}")

    climax_dur = 0.0
    for s in shots:
        sid = s.get("shotId", "?")
        vp = s.get("visualParadigm", "")
        av = s.get("avatarMode", "")
        if vp not in ALLOWED_PARADIGMS:
            g7_issues.append(f"{sid} 视觉范式非法：{vp!r}")
            mark_rework(sid, "将 visualParadigm 设为 V1–V5 之一")
        if av not in ALLOWED_AVATAR_MODES:
            g7_issues.append(f"{sid} avatarMode 非法：{av!r}")
            mark_rework(sid, "将 avatarMode 设为合法值")
        if vp == "V4" and s.get("boardStyle") not in ALLOWED_BOARD_STYLES:
            g7_issues.append(f"{sid} 使用 V4 板书风但缺少合法 boardStyle（需 4 选 1）")
            mark_rework(sid, "补充合法 boardStyle（chalkboard/whiteboard/sketchnote/blueprint）")
        if vp in {"V2", "V3"}:
            climax_dur += float(s.get("durationSec") or 0)
        if (vp == "V2" or (vp == "V1" and s.get("teacherAsset"))) and av == "full_center":
            g7_issues.append(f"{sid} 为精密图纸/3D 特写镜，严禁使用 full_center 数字人遮挡画面")
            mark_rework(sid, "将 avatarMode 改为 hidden 或 pip_bottom_right")

    if mode == "full_microcourse" and climax_dur < 15.0:
        g7_issues.append(
            f"完整微课缺乏核心视觉高光（V2 3D透视 / V3 因果联动总时长仅 {climax_dur:.0f}s < 15s 底线）"
        )

    add_gate(
        "G7",
        "防审美跑偏、防遮挡图纸与必含高光镜头",
        len(g7_issues) == 0,
        g7_issues,
        {"highlightV2V3DurationSec": round(climax_dur, 1), "slopHits": len(slop_hits)},
    )

    # ---------------- G8: 获奖级节奏跃迁、专业参数密度与自然思政 ----------------
    g8_issues = []
    max_same_paradigm_run = 0.0
    cur_vp = None
    cur_run = 0.0
    for s in shots:
        vp = s.get("visualParadigm", "")
        dur = float(s.get("durationSec") or 0)
        if vp == cur_vp:
            cur_run += dur
        else:
            cur_vp = vp
            cur_run = dur
        if cur_run > max_same_paradigm_run:
            max_same_paradigm_run = cur_run
    if mode == "full_microcourse" and max_same_paradigm_run > 180.0:
        g8_issues.append(
            f"连续单一视觉范式时长达 {max_same_paradigm_run:.0f}s（上限 180s/3分钟），易造成审美疲劳，需穿插 3D/联动/板书跃迁"
        )

    anchor_corpus = "\n".join(
        f"{s.get('narration','')} {s.get('screenText','')} "
        + " ".join(b.get("detail", "") for b in (s.get("visualBeats") or []))
        for s in shots
    )
    anchor_hits = set(m.group(0).strip() for m in PRECISION_ANCHOR_RE.finditer(anchor_corpus))
    min_anchors = 6 if mode == "full_microcourse" else 2
    if len(anchor_hits) < min_anchors:
        g8_issues.append(
            f"专业量化参数/标准/仪器锚点不足（仅 {len(anchor_hits)} 处 < 底线 {min_anchors} 处），存在空洞口水科普风险"
        )

    ideology_cliches = [
        pat for pat in CLICHE_IDEOLOGY_PATTERNS if re.search(pat, anchor_corpus)
    ]
    if ideology_cliches:
        g8_issues.append(f"命中生硬贴标签式思政口号：{ideology_cliches}，应紧扣工艺精度/安全红线自然落点")

    add_gate(
        "G8",
        "获奖级节奏跃迁（<=180s单一范式 / 硬核参数密度 / 自然思政）",
        len(g8_issues) == 0,
        g8_issues,
        {
            "maxSameParadigmRunSec": round(max_same_paradigm_run, 1),
            "precisionAnchors": len(anchor_hits),
            "ideologyCliches": len(ideology_cliches),
        },
    )

    all_passed = all(g["status"] == "PASS" for g in gates)
    return {
        "passed": all_passed,
        "summary": {
            "courseName": meta.get("courseName", ""),
            "topic": meta.get("topic", ""),
            "mode": mode,
            "shotCount": len(shots),
            "totalDurationSec": round(total_dur, 1),
            "passedGates": sum(1 for g in gates if g["status"] == "PASS"),
            "totalGates": len(gates),
        },
        "gates": gates,
        "reworkShotIds": [{"shotId": k, "reasons": v} for k, v in rework_shots.items()],
    }


def main():
    if len(sys.argv) < 2:
        print("用法：python validate_storyboard.py storyboard.json [--json]", file=sys.stderr)
        return 2
    path = sys.argv[1]
    as_json = "--json" in sys.argv[2:]
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception as exc:
        print(f"读取或解析 JSON 失败：{exc}", file=sys.stderr)
        return 2

    report = validate(data)
    if as_json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        sm = report["summary"]
        print(
            f"=== 职教微课分镜防偷懒质检报告：{sm['courseName']}｜{sm['topic']} ==="
        )
        print(
            f"形态：{sm['mode']} ｜ 镜头数：{sm['shotCount']} ｜ 总时长：{sm['totalDurationSec']}s ｜ 结论：{'PASS（准予进入渲染）' if report['passed'] else 'FAIL（打回局部重写）'} ({sm['passedGates']}/{sm['totalGates']})"
        )
        print()
        for g in report["gates"]:
            print(f"[{g['status']}] {g['code']} {g['name']}  {g['metrics']}")
            for iss in g["issues"]:
                print(f"       - {iss}")
        if report["reworkShotIds"]:
            print("\n需打回局部重写镜头清单：")
            for rw in report["reworkShotIds"]:
                print(f"  * {rw['shotId']}: " + "；".join(rw["reasons"]))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
