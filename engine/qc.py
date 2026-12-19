# -*- coding: utf-8 -*-
"""wechat-analysis · 质量扫描（QC）。

只读地扫描 clean.json（以及可选的报告 HTML 可见文本），给出三类结果：
  1. garble  —— 乱码扫描（U+FFFD、锟斤拷/烫烫烫/ÃÂ 等 mojibake 特征）
  2. code    —— 代码字符扫描（wxid、XML 标签、aeskey/cdnthumb 等加密字段、
                 占位模板“当前版本不支持…”、字面 \\n、%XX、未清洗的微信表情标记 [旺柴] 等）
  3. name    —— 昵称合规扫描（forbidden_terms.json 里的备注/实名/单位片段是否出现在
                 正文、发言人、群名中；是否残留 wxid_、 senderDisplay 原文是否出现）
round-1 新增（基于可选 analysis.json）：
    4. duplicate         —— 跨板块重复 / 重复块（warn）
   5. profile_empty     —— 深度画像核心字段全空占位（error）；tier=light 的客观事实卡合法，不参与
   6. quote_truncation  —— 超长无标点金句疑似截断（warn）
   7. timestamp         —— UTC ISO 生成时间需本地化的非阻断提示（warn，ok=True）
   8. degraded          —— analysis.degraded 非空（warn）
整体 ok 只由 severity=error 的检查决定；包括 duplicate 在内的 warn 检查不翻转整体 ok
（若所有检查都没有 severity 字段，则退回旧的「全部检查都 ok」口径以保持向后兼容）。

用法（任何带标准库的 Python 3.8+ 均可，不依赖 sqlcipher3）：
  python qc.py --clean <clean.json> [--forbidden <forbidden_terms.json>]
               [--html <report.html>] [--analysis <analysis.json>] [--out <qc.json>]
  stdout 最后一行输出一行 JSON：
   {"ok": true|false, "checks": [{"key","label","ok","severity","count","detail"}...],
   "samples": {...}, "stats": {...}}
退出码：0 = 扫描完成（结果看 ok）；2 = 参数/文件错误（仍会输出 JSON 当 --out 可写时）。
"""
from __future__ import annotations

import argparse
import html as _html
import json
import re
import sys
from datetime import datetime
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

# ---- garble patterns ------------------------------------------------------
GARBLE_PATTERNS = [
    r"\ufffd",
    r"锟斤拷",
    r"烫烫烫",
    r"屯屯屯",
    r"Ã[\u0080-\u00ff]?",
    r"Â[\u0080-\u00ff]?",
    r"â€",
    r"ï¿½",
    r"æ[\u0080-\u00ff]{1,3}å",
    r"[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]",
]

# ---- code-remnant patterns (should never appear in clean text) -------------
EMOTICON_NAMES = [
    "旺柴", "旺财", "捂脸", "破涕为笑", "偷笑", "抠鼻", "呲牙", "发呆", "炸弹", "让我看看", "社会社会",
    "苦涩", "裂开", "奸笑", "生病", "Emm", "可爱", "微笑", "撇嘴", "害羞", "大哭", "呲牙", "坏笑", "打脸",
]
CODE_PATTERNS = [
    ("wxid", r"wxid_[A-Za-z0-9_-]+"),
    ("xml_tag", r"<\??[/A-Za-z][^<>\n]{0,80}>"),
    ("xml_entity", r"&(?:lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);"),
    # 注意：sessionid= 要排除普通网址的查询参数（如政府网站链接），只抓真正的 wechat 加密字段名/长值
    ("wechat_enc_field", r"(?<![\w?&])(?:aeskey|cdnthumb(?:url|aeskey|md5)?|cdnmid(?:img|video)size|encryver|fromusername|tousername|appattach|sdkversion)\s*=|(?<![\w?&])(?:aeskey|encryver)\s*[:=]"),
    ("placeholder", r"当前(?:微信)?版本不支持展示该内容"),
    ("placeholder_en", r"current (?:wechat )?version does not support this content"),
    ("literal_escape", r"\\[nrt]"),
    ("time_marker", "⏎"),
    ("pct_encoding", r"%[0-9A-Fa-f]{2}"),
    ("emoji_tag", r"\[(?:" + "|".join(re.escape(x) for x in EMOTICON_NAMES) + r")\]"),
    ("hex_run24", r"(?<![A-Za-z0-9])[0-9a-fA-F]{24,}(?![A-Za-z0-9])"),
    ("base64_run40", r"(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_-]{40,}={0,2}(?![A-Za-z0-9+/_=-])"),
]

# 网址整体参与代码残留扫描：fetch_data.clean_url 仍会去掉网址中的 %XX、wxid、JWT、
# 24+ 位十六进制串与查询参数里的 40+ 位 base64；因此 clean.json 的网址里也不应再出现这些残留。
URL_RX = re.compile(r"https?://[^\s<>\"'，。；！？、）】》」』]+", re.I)


def _url_spans(t: str):
    return [(m.start(), m.end()) for m in URL_RX.finditer(t)]


def _code_units_for_text(t: str):
    """返回 (全文, 去掉网址后的文本)。长哈希/长 base64 只在网址之外检查：
    干净网址的路径/查询里可能天然有 ≥40 位字母数字串（如政府网站 /2026082816463825521/、
    NVIDIA-Announces-CEO-Transition/），这不是代码残留；网址里的 wxid/XML/占位/加密字段/%XX 等仍按全文扫描。"""
    spans = _url_spans(t)
    if not spans:
        return t, t
    keep = []
    pos = 0
    for a, b in spans:
        if a > pos:
            keep.append(t[pos:a])
        pos = b
        keep.append(" [URL] ")
    keep.append(t[pos:])
    return t, "".join(keep)


def _strip_urls_for_code(t: str) -> str:
    """保留网址原文参与大多数扫描；长 hex/base64 扫描改用 _code_units_for_text 的去网址版本。"""
    return t


# 这些模式在“去网址后的文本”上检查（网址里的真实路径数字串不误报）
CODE_PATTERNS_NO_URL = {"hex_run24", "base64_run40"}


def _load_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def _visible_text_from_html(html_text: str) -> str:
    t = re.sub(r"(?is)<(?:script|style)\b[^>]*>.*?</(?:script|style)>", " ", html_text)
    t = re.sub(r"(?s)<!--.*?-->", " ", t)
    # 长属性标签也要完整剥离：合法搜索结果链接的 href 含整段 URL 编码标题，常超过 300 字符；
    # 若截断阈值太小，属性里的 %XX 会被误当成「报告可见文本」而触发代码残留误报。
    t = re.sub(r"(?s)<[^>]{1,4000}>", " ", t)
    t = _html.unescape(t)
    return re.sub(r"[ \t]+", " ", t)


def _scan_patterns(units, patterns, limit=6):
    """units: list of (where, text). patterns: list of (name, regex). 返回 (count, samples, by_pattern)"""
    hits = []
    by_pat = {}
    compiled = [(n, re.compile(p, re.I)) for n, p in patterns]
    for where, text in units:
        if not text:
            continue
        for n, rx in compiled:
            m = rx.search(text)
            if m:
                hits.append((where, n, text[max(0, m.start() - 24) : m.end() + 24].replace("\n", " ")))
                by_pat[n] = by_pat.get(n, 0) + 1
    samples = [{"where": w, "pattern": n, "excerpt": ex} for w, n, ex in hits[:limit]]
    return len(hits), samples, by_pat


# ---- round-1 新增检查的辅助函数 -------------------------------------------

_PLACEHOLDERS = {
    "", "-", "无", "暂无", "未知", "未见明确记录", "无明确记录", "材料中未见明确记录",
    "none", "n/a", "na", "null", "undefined",
}
_QUOTE_PUNCT = set("。！？；，,、")


def _norm_ws(s: str) -> str:
    """归一化空白：去掉全部空白字符，便于跨段落比较重复片段。"""
    return re.sub(r"\s+", "", s or "")


def _flatten_strings(value):
    """递归把 list/dict/标量中的文本收成字符串片段（用于模块 content）。"""
    out = []
    if isinstance(value, str):
        if value.strip():
            out.append(value)
    elif isinstance(value, dict):
        for k in ("text", "content", "title", "summary", "evidence"):
            if k in value:
                out.extend(_flatten_strings(value.get(k)))
    elif isinstance(value, (list, tuple)):
        for el in value:
            out.extend(_flatten_strings(el))
    return out


def _analysis_sections(analysis):
    """从 analysis.json 收集可比较的正文片段：[(section_name, text), ...]。

    支持 wa-analysis/v1（threads 的 title/summary/stance，quotes 的 text/comment，
    modules 的 summary + findings[].{claim,evidence[].quote,action}，profiles 的
    文字字段）以及旧版结构。画像的逐字 quotes 是选摘而非新写正文，与金句墙/主线
    证据天然同源，不参与重复检测以免误报。
    """
    sections = []
    if not isinstance(analysis, dict):
        return sections
    gd = analysis.get("groupDeep") or {}
    gd = gd if isinstance(gd, dict) else {}
    srcs = []
    threads = gd.get("mainThreads") or []
    for i, t in enumerate(threads if isinstance(threads, list) else []):
        if isinstance(t, dict):
            txt = " ".join(str(t.get(k) or "") for k in ("title", "summary", "stance"))
            if txt.strip():
                srcs.append((f"mainThreads[{i}]", txt))
    quotes = gd.get("quotes") or []
    for i, q in enumerate(quotes if isinstance(quotes, list) else []):
        if isinstance(q, dict) and str(q.get("text") or "").strip():
            txt = " ".join(str(q.get(k) or "") for k in ("text", "comment"))
            srcs.append((f"quotes[{i}]", txt))
    modules = analysis.get("modules") or []
    for i, m in enumerate(modules if isinstance(modules, list) else []):
        if isinstance(m, dict):
            parts = [str(m.get("summary") or ""), str(m.get("content") or "")]
            findings = m.get("findings") or []
            if isinstance(findings, list):
                for f in findings:
                    if not isinstance(f, dict):
                        continue
                    parts.append(str(f.get("claim") or ""))
                    parts.append(str(f.get("action") or ""))
                    ev = f.get("evidence") or []
                    if isinstance(ev, list):
                        for e in ev:
                            if isinstance(e, dict):
                                parts.append(str(e.get("quote") or ""))
            txt = " ".join(x for x in parts if x.strip())
            if not txt.strip():
                txt = " ".join(_flatten_strings(m.get("content")))
            if txt.strip():
                srcs.append((f"modules[{i}]", txt))
    profiles = analysis.get("profiles") or []
    for i, p in enumerate(profiles if isinstance(profiles, list) else []):
        if isinstance(p, dict):
            tier = str(p.get("tier") or "").strip().lower()
            # tier=light 或空 quotes 的画像在报告中只呈现为客观参与事实卡（模板化 oneLiner），
            # 不是需要去重的新写正文；参与重复扫描会产生大量同模板误报。
            if tier == "light" or (tier in ("core", "active") and not p.get("quotes")):
                continue
            txt = " ".join(str(p.get(k) or "") for k in (
                "oneLiner", "oneliner", "quote", "summary", "role", "behavior", "impact", "style",
            ))
            if txt.strip():
                srcs.append((f"profiles[{i}]", txt))
    return srcs


def _duplicate_hits(analysis, limit=6):
    """近重复检测：60 字子串出现在 2+ 不同 section，或同一 20+ 字块重复 3+ 次。

    只基于 analysis.json 的结构化片段，不做跨 clean 正文的模糊匹配，以压低误报。
    """
    named = [(name, _norm_ws(txt)) for name, txt in _analysis_sections(analysis)]
    hits = []

    # 规则 A：60 字滑窗子串出现在 2+ 个不同 section。
    # 用 step=1 的滑动窗口，避免「两段正文前缀不同但中间有大段重合」时因采样错位而漏检；
    # 每个 section 最多取 8000 个窗口，防止异常超长文本导致内存暴涨。
    # 关键：按「section 组合」把连续/重叠的命中窗口折叠成一个代表性命中，
    # 否则一段被复用的长引文会产生几十个几乎相同的 60 字窗口（误报刷屏）。
    win, step, max_windows = 60, 1, 8000
    named_map = dict(named)
    # sub -> {section_name: 该 section 内此子串出现的最小位置}
    sub_sections = {}
    for name, txt in named:
        if len(txt) < win:
            continue
        for pos in range(0, len(txt) - win + 1, step):
            if pos >= max_windows:
                break
            d = sub_sections.setdefault(txt[pos:pos + win], {})
            if name not in d:
                d[name] = pos
    # pair(frozenset(sections)) -> {section: set(命中窗口起点)}
    pair_positions = {}
    for _sub, secpos in sub_sections.items():
        if len(secpos) < 2:
            continue
        key = frozenset(secpos)
        regs = pair_positions.setdefault(key, {})
        for sec, pos in secpos.items():
            regs.setdefault(sec, set()).add(pos)
    # 每个 section 组合内，把相邻/重叠的窗口起点合并为连续区间，每个区间出一个代表命中。
    for key, regs in pair_positions.items():
        sections = sorted(key)
        representative = sections[0]
        positions = sorted(regs[representative])
        merged = []  # [(start, end), ...]
        s = p = positions[0]
        for pos in positions[1:]:
            if pos - p < win:  # 与前一窗口重叠/紧邻 → 同一段复用区域
                p = pos
            else:
                merged.append((s, p))
                s = p = pos
        merged.append((s, p))
        for start, _end in merged:
            excerpt = named_map.get(representative, "")[start:start + win][:80]
            hits.append({"pattern": "cross_section_60", "excerpt": excerpt, "sections": sections})

    # 规则 B：完全相同的 20+ 字正文块重复 3+ 次。
    block_count = {}
    for _name, txt in named:
        if len(txt) >= 20:
            block_count[txt] = block_count.get(txt, 0) + 1
    for txt, cnt in block_count.items():
        if cnt >= 3:
            hits.append({"pattern": "repeat_block_20", "excerpt": txt[:80], "count": cnt})

    hits.sort(key=lambda h: len(h.get("excerpt", "")))
    return len(hits), hits[:limit]


def _is_placeholder_value(v) -> bool:
    if v is None:
        return True
    if isinstance(v, dict):
        vals = list(v.values())
        return not vals or all(_is_placeholder_value(x) for x in vals)
    if isinstance(v, (list, tuple)):
        return not v or all(_is_placeholder_value(x) for x in v)
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return False
    s = str(v).strip()
    return s.lower() in _PLACEHOLDERS


def _profile_empty_hits(analysis, limit=6):
    """深度画像核心字段全为空或占位 → 标记。

    wa-analysis/v1 中 tier=light 的成员按设计只给客观参与事实（oneLiner/activity，
    role/traits/quotes 均可为空），渲染层也会降级为客观记录，不属于空画像缺陷。
    """
    profiles = (analysis or {}).get("profiles") or [] if isinstance(analysis, dict) else []
    fields = ("traits", "topics", "quotes", "oneLiner", "oneliner", "role", "style", "behavior", "impact")
    hits = []
    for i, p in enumerate(profiles if isinstance(profiles, list) else []):
        if not isinstance(p, dict):
            continue
        tier = str(p.get("tier") or "").strip().lower()
        if tier == "light":
            continue
        if all(_is_placeholder_value(p.get(f)) for f in fields):
            hits.append({"index": i, "excerpt": str(p.get("name") or p.get("nickname") or p.get("label") or f"profiles[{i}]")[:60]})
    return len(hits), hits[:limit]


def _quote_truncation_hits(analysis, limit=6):
    """金句 >200 字且无句读标点 → 疑似原文整段截断（warn）。"""
    hits = []
    if not isinstance(analysis, dict):
        return 0, []
    gd = analysis.get("groupDeep") or {}
    gd = gd if isinstance(gd, dict) else {}
    quotes = gd.get("quotes") or []
    for i, q in enumerate(quotes if isinstance(quotes, list) else []):
        if not isinstance(q, dict):
            continue
        txt = str(q.get("text") or "")
        if len(txt) > 200 and not any(ch in _QUOTE_PUNCT for ch in txt):
            hits.append({"index": i, "length": len(txt), "excerpt": txt[:60]})
    return len(hits), hits[:limit]


def _timestamp_check(analysis, html_text):
    """非阻断提示：generatedAt 为 UTC ISO（Z 结尾）时，报告构建器必须本地化显示。"""
    ga = str((analysis or {}).get("generatedAt") or "") if isinstance(analysis, dict) else ""
    if not ga:
        return (True, 0, "未提供 analysis.generatedAt，跳过时间戳本地化检查。", [])
    ends_z = ga.strip().endswith(("Z", "z"))
    if not ends_z:
        return (True, 0, "generatedAt 非 Z 结尾，无需 UTC→本地换算提示。", [])
    samples = []
    detail = "generatedAt 为 UTC ISO（Z 结尾）；报告构建器须用 datetime.fromisoformat(...).astimezone() 转本地时间后再显示，禁止直显 ISO 前 16 字符。此项为非阻断提示。"
    if html_text:
        prefix = ga[:16]  # 例如 2026-12-17T01:07
        if prefix and prefix in html_text:
            detail += " 报告的可见文本中疑似出现了该 UTC ISO 前缀，请核对构建器是否已本地化。"
            samples.append({"pattern": "literal_iso_in_html", "excerpt": prefix})
    return (True, len(samples), detail, samples)


def _degraded_hits(analysis, limit=6):
    degraded = (analysis or {}).get("degraded") or [] if isinstance(analysis, dict) else []
    if not isinstance(degraded, list):
        degraded = []
    hits = []
    for d in degraded:
        if isinstance(d, dict):
            hits.append({"stage": str(d.get("stage") or ""), "message": str(d.get("message") or "")[:80]})
        else:
            hits.append({"stage": "", "message": str(d)[:80]})
    return len(hits), hits[:limit]


_ADVICE_PROMISE_RE = re.compile(
    r"^(?:(?:请|建议|需要|要|可以|尽量|多多|积极|主动|持续|进一步|加强|提高|提升|增强|促进|增加|改善|重视|注重|营造|保持|维护|鼓励)"
    r"(?:群内|群里|群友|成员|大家|日常|平时|更多|彼此|之间|良好|积极|有效|整体|团队)*"
    r"(?:沟通|互动|交流|参与|活跃|活跃度|氛围|讨论|关系|粘性|凝聚力|反馈|分享|表达|联系|温度|内容质量|质量|管理|运营)"
    r"(?:多|积极|主动|多多|及时|加强)?(?:沟通|互动|交流|参与|发言|分享|反馈)?)+$"
)


def _is_generic_advice_text(value):
    norm = re.sub(r"[\s，,。.!！?？、；;：:]+", "", str(value or ""))
    return not norm or bool(_ADVICE_PROMISE_RE.fullmatch(norm))


def _recommendation_hits(analysis, limit=6):
    """检查可执行建议是否存在、是否只有空口号。没有 recommendations 字段的旧分析不误报。"""
    if not isinstance(analysis, dict) or "recommendations" not in analysis:
        return None
    raw = analysis.get("recommendations")
    issues = []
    if not isinstance(raw, list) or not raw:
        return [{"where": "recommendations", "why": "报告没有专业建议"}]
    if len(raw) > 4:
        issues.append({"where": "recommendations", "why": "建议超过 4 条，未按重点收敛"})
    for i, rec in enumerate(raw):
        where = f"recommendations[{i}]"
        if not isinstance(rec, dict):
            issues.append({"where": where, "why": "建议不是结构化对象"})
            continue
        text_fields = {
            "title": str(rec.get("title") or "").strip(),
            "phenomenon": str(rec.get("phenomenon") or "").strip(),
            "basis": str(rec.get("basis") or "").strip(),
            "success": str(rec.get("success") or "").strip(),
        }
        missing = [k for k, v in text_fields.items() if len(v) < (4 if k == "title" else 6)]
        if missing:
            issues.append({"where": where, "why": "缺少 " + "/".join(missing)})
        actions = rec.get("actions")
        actions = [str(a).strip() for a in actions if str(a).strip()] if isinstance(actions, list) else []
        if len(actions) < 2:
            issues.append({"where": where, "why": "可执行动作少于 2 步"})
        elif any(len(a) < 10 for a in actions):
            issues.append({"where": where, "why": "动作步骤过短，缺少具体做法"})
        for key, value in list(text_fields.items()) + [(f"actions[{n}]", a) for n, a in enumerate(actions)]:
            if value and _is_generic_advice_text(value):
                issues.append({"where": where, "why": f"{key} 只是通用口号"})
            if re.search(r"口径与质检|系统提示|未返回可解析|undefined|\[object Object\]", value):
                issues.append({"where": where, "why": f"{key} 含内部流程词或占位符"})
        if len(issues) >= limit:
            break
    return issues[:limit]


def qc_scan(clean_path, forbidden_path=None, html_path=None, analysis_path=None,
            skip_mojibake=False, skip_code_chars=False):
    clean = _load_json(clean_path)
    checks = []
    analysis = None
    if analysis_path and Path(analysis_path).is_file():
        try:
            analysis = _load_json(analysis_path)
        except Exception:
            analysis = None
    units = []  # (where, text) for garble / code scans
    messages = clean.get("messages")
    if not isinstance(messages, list):
        messages = []
    for m in messages:
        if not isinstance(m, dict):
            continue
        units.append((f"messages[{m.get('idx')}].text({m.get('speaker')})", m.get("text") or ""))
    speakers = clean.get("speakers")
    if not isinstance(speakers, list):
        speakers = []
    for s in speakers:
        if not isinstance(s, dict):
            continue
        units.append((f"speakers[{s.get('name')}]", s.get("name") or ""))
    gname = (clean.get("group") or {}).get("name") or ""
    units.append(("group.name", gname))

    html_units = []
    html_text = ""
    if html_path:
        try:
            html_text = _visible_text_from_html(Path(html_path).read_text(encoding="utf-8-sig", errors="replace"))
            html_units = [(f"html_visible_text[{len(html_text)} chars]", html_text)]
        except Exception as e:
            html_units = []
    scan_units = units + html_units

    skipped_keys = []
    # 1. garble（宿主按 settings.scanMojibake 传 --skip-mojibake；跳过时明确标注 skipped，不计失败）
    if skip_mojibake:
        gc, gs, gb = 0, [], {}
        skipped_keys.append("garble")
        checks.append({
            "key": "garble", "label": "乱码扫描", "ok": True, "severity": "error", "count": 0,
            "skipped": True,
            "detail": "已按设置跳过乱码扫描（scanMojibake 关闭），未执行乱码/控制字符检测。",
            "by_pattern": gb,
        })
    else:
        gc, gs, gb = _scan_patterns(scan_units, [("garble", p) for p in GARBLE_PATTERNS])
        checks.append({
            "key": "garble", "label": "乱码扫描", "ok": gc == 0, "severity": "error", "count": gc,
            "detail": "未发现 U+FFFD、锟斤拷、烫烫烫、ÃÂ 类 mojibake 或控制字符。" if gc == 0 else f"发现 {gc} 处疑似乱码/控制字符。",
            "by_pattern": gb,
        })

    # 2. code
    # 全集：网址保留原样（wxid / XML / 占位 / 加密字段 / %XX / 表情标记 / 字面转义等照样抓）；
    # 去网址集：只用于 hex_run24 / base64_run40，避免把政府网站长编号等真实链接误判为残留。
    if skip_code_chars:
        cc, cs, cb = 0, [], {}
        skipped_keys.append("code")
        checks.append({
            "key": "code", "label": "代码字符扫描", "ok": True, "severity": "error", "count": 0,
            "skipped": True,
            "detail": "已按设置跳过代码字符扫描（scanCodeChars 关闭），未执行 wxid/XML/占位模板/字面转义/%XX/表情标记检测。",
            "by_pattern": cb,
        })
    else:
        cc = 0
        cs = []
        cb = {}
        for where, text in scan_units:
            if not text:
                continue
            full, nourl = _code_units_for_text(text)
            for name, pat in CODE_PATTERNS:
                src = nourl if name in CODE_PATTERNS_NO_URL else full
                rx = re.compile(pat, re.I)
                m = rx.search(src)
                if m:
                    cc += 1
                    cb[name] = cb.get(name, 0) + 1
                    if len(cs) < 6:
                        cs.append({"where": where, "pattern": name, "excerpt": src[max(0, m.start() - 24) : m.end() + 24].replace("\n", " ")})
        checks.append({
            "key": "code", "label": "代码字符扫描", "ok": cc == 0, "severity": "error", "count": cc,
            "detail": "未发现 wxid、XML、加密字段、占位模板、字面转义、%XX 或微信表情标记残留。" if cc == 0 else f"发现 {cc} 处疑似代码/模板/表情标记残留。",
            "by_pattern": cb,
        })

    # 3. name compliance
    terms = []
    notes = []
    if forbidden_path and Path(forbidden_path).is_file():
        try:
            fj = _load_json(forbidden_path)
            terms = [str(t) for t in (fj.get("terms") or []) if str(t)]
        except Exception as e:
            notes.append(f"forbidden_terms.json 无法解析：{type(e).__name__}")
    elif forbidden_path:
        notes.append("未找到 forbidden_terms.json，昵称合规扫描仅检查 wxid 形态。")
    name_hits = []
    for where, text in units:
        if not text:
            continue
        for t in terms:
            if t and t in text:
                name_hits.append({"where": where, "pattern": "forbidden_term", "excerpt": text[:120].replace("\n", " ")})
                break
        if re.search(r"wxid_[A-Za-z0-9_-]+", text):
            name_hits.append({"where": where, "pattern": "wxid_in_name_or_text", "excerpt": text[:120].replace("\n", " ")})
    # 注：group.name 已在 units 中扫描，这里不再重复追加，避免同一处命中计数翻倍。
    if html_text:
        for t in terms:
            if t and t in html_text:
                name_hits.append({"where": "html_visible_text", "pattern": "forbidden_term", "excerpt": t[:60].replace("\n", " ")})
        if re.search(r"wxid_[A-Za-z0-9_-]+", html_text):
            name_hits.append({"where": "html_visible_text", "pattern": "wxid_in_name_or_text", "excerpt": "wxid_"})
    nc = len(name_hits)
    checks.append({
        "key": "name", "label": "昵称合规扫描", "ok": nc == 0, "severity": "error", "count": nc,
        "detail": ("未发现禁用词（备注/实名/单位片段）或 wxid 出现在正文、发言人、群名" + ("或报告可见文本" if html_path else "") + "中。") if nc == 0 else f"发现 {nc} 处不合规名称残留。",
        "termsChecked": len(terms),
    })
    if notes:
        checks[-1]["notes"] = notes

    # --- round-1 新增检查 ---
    # 4. duplicate：跨 section 近重复（warn，不阻断交付）
    dup_count, dup_samples = _duplicate_hits(analysis)
    checks.append({
        "key": "duplicate", "label": "重复内容扫描", "ok": dup_count == 0, "severity": "warn", "count": dup_count,
        "detail": "未发现跨板块重复正文或 3 次以上重复块。" if dup_count == 0 else f"发现 {dup_count} 处重复/近似重复正文片段（跨 section 或高频重复），可能导致内容冗余。",
        "by_pattern": "cross_section_60 / repeat_block_20",
    })

    # 5. profile_empty：成员画像空占位（error）
    pec, pe_samples = _profile_empty_hits(analysis)
    checks.append({
        "key": "profile_empty", "label": "空画像扫描", "ok": pec == 0, "count": pec,
        "severity": "error",
        # 宿主只对这一项做有限自愈；下标让修复严格限定在 QC 实际命中的成员。
        "samples": pe_samples,
        "detail": "成员画像均有有效内容。" if pec == 0 else f"发现 {pec} 位成员画像的 traits/topics/quotes/oneliner/role 全为空或占位。",
    })

    # 6. quote_truncation：疑似原文整段截断（warn）
    qtc, qt_samples = _quote_truncation_hits(analysis)
    checks.append({
        "key": "quote_truncation", "label": "金句截断扫描", "ok": qtc == 0, "count": qtc,
        "severity": "warn",
        "detail": "未发现超长无标点金句。" if qtc == 0 else f"发现 {qtc} 条 >200 字且无句读标点的金句，疑似原文整段截断。",
    })

    # 7. timestamp：UTC 直显风险提示（warn，非阻断）
    tok, tcnt, tdetail, tsamples = _timestamp_check(analysis, html_text)
    checks.append({
        "key": "timestamp", "label": "时间戳本地化提示", "ok": tok, "count": tcnt,
        "severity": "warn", "detail": tdetail,
    })

    # 8. degraded：分析降级项（warn）
    deg_count, deg_samples = _degraded_hits(analysis)
    checks.append({
        "key": "degraded", "label": "分析降级扫描", "ok": deg_count == 0, "count": deg_count,
        "severity": "warn",
        "detail": "未记录降级项。" if deg_count == 0 else f"analysis.degraded 非空，含 {deg_count} 项降级/未完成环节。",
    })

    # 9. recommendations：每份新报告必须有针对读者角色与目的的实操建议。
    rec_issues = _recommendation_hits(analysis)
    if rec_issues is not None:
        rc = len(rec_issues)
        checks.append({
            "key": "recommendations", "label": "专业建议可用性扫描", "ok": rc == 0, "severity": "error", "count": rc,
            "detail": "专业建议包含针对的现象、依据、具体动作与可观察的完成判据。" if rc == 0
            else f"专业建议存在 {rc} 项不可用问题（缺失、空泛口号或缺少可执行步骤）。",
        })

    # 既有三项（garble / code / name）统一标注 severity='error'；
    # 新增项按性质标注 error / warn。为兼容旧调用方，若所有检查都没有 severity 字段，
    # 则退化为「全部检查都必须 ok」的旧逻辑。
    for c in checks:
        if c["key"] in ("garble", "code", "name"):
            c["severity"] = "error"

    if any("severity" in c for c in checks):
        ok = all(c["ok"] for c in checks if c.get("severity") == "error")
    else:
        ok = all(c["ok"] for c in checks)

    samples = {"garble": gs, "code": cs, "name": name_hits[:8]}
    samples["duplicate"] = dup_samples
    if analysis is not None:
        samples["profile_empty"] = pe_samples
        samples["quote_truncation"] = qt_samples
        samples["timestamp"] = tsamples
    samples["degraded"] = deg_samples
    if rec_issues is not None:
        samples["recommendations"] = rec_issues
    stats = {
        "messages": len(clean.get("messages", []) or []),
        "speakers": len(clean.get("speakers", []) or []),
        "group": gname,
        "scannedHtmlChars": len(html_text),
        "analysisLoaded": analysis is not None,
        "skipped": list(skipped_keys),
    }
    return {"ok": ok, "checks": checks, "samples": samples, "stats": stats, "skipped": list(skipped_keys)}


def _flag_on(value):
    """解析 --skip-* 开关：不带值（const="1"）或 1/true/yes/on 视为开启，0/false/no/off 视为关闭。"""
    if value is None:
        return False
    return str(value).strip().lower() not in ("", "0", "false", "no", "off")


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    ap = argparse.ArgumentParser(prog="qc.py", description="wechat-analysis 质量扫描：乱码 / 代码字符 / 昵称合规 / 重复 / 画像 / 金句截断 / 时间戳")
    ap.add_argument("--clean", required=True, help="clean.json 路径")
    ap.add_argument("--forbidden", default=None, help="forbidden_terms.json 路径（可选；同目录存在时默认读取）")
    ap.add_argument("--html", "--report", dest="html", default=None, help="可选：报告 HTML 路径，扫描其可见文本")
    ap.add_argument("--analysis", default=None, help="可选：analysis.json 路径，用于重复/画像/金句/降级/时间戳检查（缺失则优雅跳过）")
    ap.add_argument("--out", default=None, help="可选：把 QC 结果写入该 JSON 文件")
    ap.add_argument("--skip-mojibake", nargs="?", const="1", default=None,
                    help="跳过乱码扫描（宿主按 settings.scanMojibake=false 传入；不带值或 1/true 生效，输出标注 skipped）")
    ap.add_argument("--skip-code-chars", nargs="?", const="1", default=None,
                    help="跳过代码字符扫描（宿主按 settings.scanCodeChars=false 传入；不带值或 1/true 生效，输出标注 skipped）")
    try:
        args = ap.parse_args(argv)
    except SystemExit as e:
        return int(getattr(e, "code", 2) or 2)
    clean_p = Path(args.clean)
    if not clean_p.is_file():
        res = {"ok": False, "error": {"code": "bad_args", "message": f"找不到 clean.json：{clean_p}"}, "checks": []}
        _emit(args.out, res)
        return 2
    forb = args.forbidden
    if forb is None:
        cand = clean_p.parent / "forbidden_terms.json"
        if cand.is_file():
            forb = str(cand)
    analysis_p = args.analysis
    if analysis_p is None:
        cand_a = clean_p.parent / "analysis.json"
        if cand_a.is_file():
            analysis_p = str(cand_a)
    try:
        res = qc_scan(str(clean_p), forb, args.html, analysis_p,
                      skip_mojibake=_flag_on(args.skip_mojibake),
                      skip_code_chars=_flag_on(args.skip_code_chars))
    except Exception as e:
        res = {"ok": False, "error": {"code": "scan_failed", "message": f"QC 扫描失败：{type(e).__name__}: {e}"}, "checks": []}
        _emit(args.out, res)
        return 1
    _emit(args.out, res)
    return 0


def _emit(out, res):
    if out:
        try:
            p = Path(out)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(json.dumps(res, ensure_ascii=False, indent=1), encoding="utf-8")
        except Exception:
            pass
    try:
        print(json.dumps(res, ensure_ascii=False), flush=True)
    except Exception:
        print(json.dumps(res, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    sys.exit(main())
