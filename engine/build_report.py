#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""wechat-analysis 报告层构建脚本。

把清洗后的聊天记录（clean.json）与分析结果（analysis.json）渲染为
自包含、带 UTF-8 BOM 的中文单文件 HTML 报告。所有正文均在服务端
（本脚本）直接渲染为可见 HTML，JavaScript 只做平滑滚动与数据自检。

用法：
    python build_report.py --clean clean.json --analysis analysis.json --out report.html

成功时退出码 0，stdout 打印一行 JSON；失败时非零退出并在 stderr 输出中文原因。
仅依赖 Python 标准库，模板默认取同目录下的 template_report.html。
"""
from __future__ import annotations

import argparse
import html
import json
import math
import re
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

ENGINE_DIR = Path(__file__).resolve().parent
DEFAULT_TEMPLATE = ENGINE_DIR / "template_report.html"
MAX_LINK_ITEMS = 24
ZWSP = "\u200b"

TYPE_ORDER = [
    "text", "quote", "image", "sticker", "link", "video",
    "file", "app", "chatlog", "voice", "other",
]
TYPE_LABELS = {
    "text": "文字",
    "quote": "引用",
    "image": "图片",
    "sticker": "表情",
    "link": "链接",
    "video": "视频",
    "file": "文件",
    "app": "应用消息",
    "chatlog": "聊天记录",
    "voice": "语音",
    "other": "其他",
}
SOURCE_LABELS = {
    "group_nick": "群昵称",
    "wechat_nick": "微信昵称",
    "alias": "别名",
    "wxid_tail": "微信号尾号",
    "self": "本人",
}

EMPTY_SVG = (
    '<svg viewBox="0 0 48 48" width="38" height="38" fill="none" stroke="currentColor" '
    'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    '<path d="M9 12h30a3 3 0 0 1 3 3v16a3 3 0 0 1-3 3H24l-8 6v-6H9a3 3 0 0 1-3-3V15a3 3 0 0 1 3-3Z"/>'
    '<path d="M15 21h18M15 27h11"/></svg>'
)
LINK_SVG = (
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" '
    'stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    '<path d="M10 14a4.2 4.2 0 0 0 6 0l3.2-3.2a4.2 4.2 0 0 0-6-6L11.5 6.5"/>'
    '<path d="M14 10a4.2 4.2 0 0 0-6 0l-3.2 3.2a4.2 4.2 0 0 0 6 6l1.7-1.7"/></svg>'
)
CHECK_SVG = (
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" '
    'stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    '<path d="M5 12.5l4.5 4.5L19 7.5"/></svg>'
)
WARN_SVG = (
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" '
    'stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    '<path d="M12 4.5 21 20H3L12 4.5Z"/><path d="M12 10v4.5"/><path d="M12 17.4v.1"/></svg>'
)
INFO_SVG = (
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" '
    'stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><path d="M12 7.7v.1"/></svg>'
)

_TRAILING_ZERO_RE = re.compile(r"(?<=\d)\.0+$")
# 旧版长正文里内联的编号标记，如 "1. xxx 2、yyy 3．zzz"；(?:^|\s) 保证只匹配条目开头。
# (?!\d) 防止把小数（如 "3.14"）误切成编号条目。
_NUMBERED_SPLIT_RE = re.compile(r"(?:^|\s)(\d{1,2})[.、．]\s*(?!\d)")
# 句读字符：用于在超长段落里插入软换行（不截断内容）。
_SENTENCE_END_CHARS = "。；;！？"
_CLAUSE_END_CHARS = "，,、"


class ReportError(Exception):
    """带中文说明的可预期错误。"""


class ZhArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:  # type: ignore[override]
        raise ReportError(
            "参数错误：%s（用法：build_report.py --clean <clean.json> --analysis <analysis.json> --out <report.html>）"
            % message
        )


def _reconfig_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        except Exception:
            pass


def out_json(payload: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


# ---------------------------------------------------------------------------
# 文本与值清洗
# ---------------------------------------------------------------------------

def as_dict(value: Any) -> Dict[str, Any]:
    return value if isinstance(value, dict) else {}


def as_list(value: Any) -> List[Any]:
    return value if isinstance(value, list) else []


def to_int(value: Any) -> Optional[int]:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            return None
        return int(value)
    if isinstance(value, str):
        s = value.strip().replace(",", "")
        if re.fullmatch(r"-?\d+", s):
            try:
                return int(s)
            except ValueError:
                return None
    return None


def clean_text(value: Any) -> str:
    """把任意字段值收成可展示的纯文本；剔除空值占位与模板括号残留。"""
    if value is None or isinstance(value, bool):
        return ""
    if isinstance(value, (int, float)):
        if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
            return ""
        return str(value)
    if not isinstance(value, str):
        return ""
    s = value.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    s = re.sub(r"(?<![A-Za-z0-9_])(?:undefined|null)(?![A-Za-z0-9_])", "", s, flags=re.IGNORECASE)
    while "{{" in s:
        s = s.replace("{{", "{" + ZWSP + "{")
    s = "\n".join(line.rstrip() for line in s.split("\n"))
    return s.strip()


def esc(value: Any) -> str:
    return html.escape(clean_text(value), quote=True)


def paragraphs_html(text: str, p_class: str = "") -> str:
    """把文本按换行拆成若干 <p>；调用方已传入 clean_text 后的文本。"""
    chunks = [c.strip() for c in re.split(r"\n+", text) if c.strip()]
    cls = ' class="%s"' % p_class if p_class else ""
    return "".join("<p%s>%s</p>" % (cls, esc(c)) for c in chunks)


def fmt_inline(escaped_text: str) -> str:
    """对已 HTML 转义的文本做极简安全内联标记：`code` 与 **加粗**。"""
    s = re.sub(r"`([^`\n]+)`", r"<code>\1</code>", escaped_text)
    s = re.sub(r"\*\*([^*\n]+)\*\*", r"<strong>\1</strong>", s)
    return s


def fmt_int(n: int) -> str:
    return "{:,}".format(int(n))


def fmt_pct(part: float, total: float) -> str:
    if total <= 0 or part <= 0:
        return "0%"
    pct = part / total * 100.0
    if pct < 0.05:
        return "<0.1%"
    return "%.1f%%" % pct


def ts_to_date(value: Any) -> str:
    if value is None or isinstance(value, bool):
        return ""
    ts: Optional[float] = None
    if isinstance(value, (int, float)):
        ts = float(value)
    elif isinstance(value, str) and re.fullmatch(r"\d{9,13}(\.\d+)?", value.strip()):
        ts = float(value.strip())
    if ts is None:
        s = clean_text(value)
        if re.fullmatch(r"\d{4}[-/.]\d{1,2}[-/.]\d{1,2}", s):
            return s.replace("/", "-").replace(".", "-")
        m = re.match(r"(\d{4}-\d{2}-\d{2})", s)
        return m.group(1) if m else s
    if ts > 1e12:
        ts = ts / 1000.0
    if ts > 1e11:
        ts = ts / 1000.0
    try:
        return datetime.fromtimestamp(ts).strftime("%Y-%m-%d")
    except (OverflowError, OSError, ValueError):
        return ""


def timestamp_display(value: Any) -> str:
    """把 generatedAt 之类的时间戳规整为 YYYY-MM-DD HH:MM（本地时间）。

    - 带时区的 ISO-8601（结尾 Z 或 +HH:MM / -HH:MM，可含小数秒）：
      用 datetime.fromisoformat 解析后 .astimezone() 转成本地时间再格式化。
      generatedAt 用 toISOString() 产出的是 UTC，直显会得到错误的小时（如 01:07），
      必须本地化后才展示（真实本地时间 09:07）。
    - 不带时区的 naive ISO：按本地时间处理，仅重新格式化，不做偏移换算。
    - 数值/epoch（秒或毫秒）：沿用 datetime.fromtimestamp（本地时间）。
    """
    if value is None or isinstance(value, bool):
        return ""
    if isinstance(value, (int, float)) or (isinstance(value, str) and re.fullmatch(r"\d{9,13}(?:\.\d+)?", value.strip())):
        ts = float(value)
        if ts > 1e12:
            ts /= 1000.0
        try:
            return datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M")
        except (OverflowError, OSError, ValueError):
            return ""
    s = clean_text(value)
    if not s:
        return ""
    # 带时区的 ISO-8601：先解析成 aware datetime，再转本地时间。
    iso = s[:-1] + "+00:00" if s.endswith(("Z", "z")) else s
    if re.match(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}", iso) and re.search(r"(?:[+-]\d{2}:?\d{2}|Z)$", iso, re.I):
        try:
            dt = datetime.fromisoformat(iso)
            if dt.tzinfo is not None:
                return dt.astimezone().strftime("%Y-%m-%d %H:%M")
        except (ValueError, OverflowError, OSError):
            pass
    # naive ISO（无时区）：按本地时间重新格式化，不做换算。
    m = re.match(r"(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})", s)
    if m:
        return "%s %s" % (m.group(1), m.group(2))
    m = re.match(r"(\d{4}-\d{2}-\d{2})", s)
    if m:
        return m.group(1)
    return s


def safe_json_embed(obj: Any) -> str:
    """序列化为可安全嵌入 <script type="application/json"> 的 JSON 文本。

    转义 < > & 与 U+2028/2029，避免 </script> 闭合与 HTML 解析歧义；
    同时把字符串里成对出现的 {{ 写成 {\\u007b，使最终 HTML 不再出现模板括号，
    而 JSON.parse / json.loads 之后与原始对象完全相等。
    """
    raw = json.dumps(obj, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    raw = raw.replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
    raw = raw.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    while "{{" in raw:
        raw = raw.replace("{{", "{\\u007b")
    return raw


def empty_state(message: str) -> str:
    return '<div class="empty" role="status">%s<p>%s</p></div>' % (EMPTY_SVG, esc(message))


# ---------------------------------------------------------------------------
# 数据规整
# ---------------------------------------------------------------------------

def normalize_messages(clean: Dict[str, Any]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for m in as_list(clean.get("messages")):
        if isinstance(m, dict):
            out.append(m)
    return out


def compute_types(clean: Dict[str, Any], messages: List[Dict[str, Any]]) -> Dict[str, int]:
    source = as_dict(clean.get("source"))
    raw_types = as_dict(source.get("types"))
    counts: Dict[str, int] = {}
    for key, val in raw_types.items():
        n = to_int(val)
        if n is not None and n >= 0:
            counts[str(key)] = n
    if sum(counts.values()) <= 0:
        counts = {}
        for m in messages:
            t = clean_text(m.get("type")) or "other"
            counts[t] = counts.get(t, 0) + 1
    return counts


def normalize_speakers(clean: Dict[str, Any], messages: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    for s in as_list(clean.get("speakers")):
        if not isinstance(s, dict):
            continue
        name = clean_text(s.get("name")) or "未署名成员"
        count = to_int(s.get("count"))
        if count is None or count < 0:
            count = 0
        rows.append({"name": name, "count": count, "source": clean_text(s.get("source"))})
    if not rows and messages:
        agg: Dict[str, int] = {}
        for m in messages:
            nm = clean_text(m.get("speaker")) or "未署名成员"
            agg[nm] = agg.get(nm, 0) + 1
        rows = [{"name": k, "count": v, "source": ""} for k, v in agg.items()]
    # 按消息数降序；同数按昵称稳定排序
    rows.sort(key=lambda r: (-r["count"], r["name"]))
    return rows


# ---------------------------------------------------------------------------
# 各板块渲染
# ---------------------------------------------------------------------------

def render_hero(clean: Dict[str, Any], analysis: Dict[str, Any], now_text: str) -> Dict[str, str]:
    group = as_dict(clean.get("group"))
    window = as_dict(clean.get("window"))
    group_name = clean_text(group.get("name")) or "未命名群聊"
    page_title = "%s · 群聊深度阅读报告" % group_name

    label = clean_text(window.get("label"))
    from_d = clean_text(window.get("fromDate")) or ts_to_date(window.get("fromTs"))
    to_d = clean_text(window.get("toDate")) or ts_to_date(window.get("toTs"))
    pill = label or ("统计窗口" if (from_d or to_d) else "未标注时间窗口")
    win_parts = ['<span class="win-pill">%s</span>' % esc(pill)]
    if from_d and to_d and from_d != to_d:
        win_parts.append('<span class="win-dates">%s — %s</span>' % (esc(from_d), esc(to_d)))
    elif from_d or to_d:
        win_parts.append('<span class="win-dates">%s</span>' % esc(from_d or to_d))

    model = as_dict(analysis.get("model"))
    provider = clean_text(model.get("provider"))
    model_name = clean_text(model.get("model"))
    if provider and model_name and provider.lower() != model_name.lower():
        model_text = "%s · %s" % (provider, model_name)
    else:
        model_text = model_name or provider or "未注明模型"

    # 两行时间明确标注来源，且都只展示格式化后的本地时间，绝不直显原始 ISO。
    meta_items: List[Tuple[str, str]] = [("生成时间", now_text), ("分析模型", model_text)]
    clean_time = timestamp_display(clean.get("generatedAt"))
    if clean_time:
        meta_items.append(("数据清洗时间", clean_time))
    analysis_time = timestamp_display(analysis.get("generatedAt"))
    if analysis_time and analysis_time != clean_time:
        meta_items.append(("分析产出时间", analysis_time))
    meta_html = "".join(
        '<div class="hm"><span class="hm-label">%s</span><span class="hm-value">%s</span></div>'
        % (esc(k), esc(v))
        for k, v in meta_items
    )
    return {
        "PAGE_TITLE": esc(page_title),
        "GROUP_NAME": esc(group_name),
        "HERO_WINDOW": "".join(win_parts),
        "HERO_META": meta_html,
        "GROUP_NAME_PLAIN": group_name,
        "MODEL_TEXT": model_text,
    }


def render_nav() -> str:
    items = [
        ("summary", "01", "核心综述"),
        ("threads", "02", "讨论主线"),
        ("quotes", "03", "金句墙"),
        ("modules", "04", "专题观察"),
        ("profiles", "05", "成员画像"),
        ("speakers", "06", "发言榜"),
        ("media", "07", "媒体与链接"),
        ("qc", "08", "口径与质检"),
    ]
    return "\n".join(
        '<a href="#%s"><i>%s</i>%s</a>' % (sid, no, label) for sid, no, label in items
    )


def build_model(clean: Dict[str, Any], analysis: Dict[str, Any]) -> Dict[str, Any]:
    messages = normalize_messages(clean)
    types = compute_types(clean, messages)
    speakers = normalize_speakers(clean, messages)
    group_deep = as_dict(analysis.get("groupDeep"))
    profiles = [p for p in as_list(analysis.get("profiles")) if isinstance(p, dict)]
    # 只保留 dict 元素，避免单个畸形元素（字符串/数字/null）在渲染时崩溃。
    threads = [t for t in as_list(group_deep.get("mainThreads")) if isinstance(t, dict)]
    quotes = [q for q in as_list(group_deep.get("quotes")) if isinstance(q, dict) and clean_text(q.get("text"))]
    modules = [m for m in as_list(analysis.get("modules")) if isinstance(m, dict)]
    degraded = [d for d in as_list(analysis.get("degraded")) if isinstance(d, dict)]
    links = [m for m in messages if clean_text(m.get("type")) == "link" and clean_text(m.get("text"))]

    if "messages" in clean and isinstance(clean.get("messages"), list):
        message_count = len(messages)
    else:
        message_count = to_int(as_dict(clean.get("source")).get("messages")) or 0
    links_count = types.get("link", 0)
    if links_count == 0 and links:
        links_count = len(links)
    voice_count = types.get("voice", 0)
    metrics = {
        "messages": message_count,
        "speakers": len(speakers),
        "profiles": len(profiles),
        "threads": len(threads),
        "quotes": len(quotes),
        "links": links_count,
        "voice": voice_count,
        "modules": len(modules),
    }
    return {
        "messages": messages,
        "types": types,
        "speakers": speakers,
        "groupDeep": group_deep,
        "profiles": profiles,
        "threads": threads,
        "quotes": quotes,
        "modules": modules,
        "degraded": degraded,
        "links": links,
        "metrics": metrics,
    }


def render_metrics(metrics: Dict[str, int]) -> str:
    cards = [
        ("消息数", metrics["messages"], "条", "时间窗内纳入报告的消息"),
        ("发言人数", metrics["speakers"], "人", "榜上有发言记录的成员"),
        ("成员画像", metrics["profiles"], "位", "已生成的成员画像"),
        ("讨论主线", metrics["threads"], "条", "群级深读提炼的议题"),
        ("金句", metrics["quotes"], "句", "取自原文的代表表达"),
        ("链接", metrics["links"], "条", "聊天中分享的链接"),
        ("语音", metrics["voice"], "条", "窗口内的语音消息"),
        ("专题模块", metrics["modules"], "个", "自定义分析模块"),
    ]
    out: List[str] = []
    for i, (label, value, unit, caption) in enumerate(cards):
        out.append(
            '<article class="metric tone-%d">'
            '<div class="m-label">%s</div>'
            '<div class="m-value"><span class="m-num">%s</span><span class="m-unit">%s</span></div>'
            '<div class="m-cap">%s</div>'
            '</article>' % (i % 4, esc(label), fmt_int(value), esc(unit), esc(caption))
        )
    return "\n".join(out)


# -------------------- 结构化分析节点识别（专业分析框架渲染）--------------------
# 宿主后续可能把 summary/dynamics/modules[].content 升级为带 claim/evidence、
# dimensions/name/finding 等字段的结构化 JSON。这里用 duck-typing 识别：
# 只有识别成功才走新渲染分支；纯文本与旧式 dict（title/text/evidence）一律走原逻辑，
# 保证现有报告（这些字段都是纯字符串）的渲染逐字不变。

def _is_claim_node(value: Any) -> bool:
    """结论-证据节点：dict 且含 claim，或含 evidence 但不是旧式 text/content 文本项。"""
    if not isinstance(value, dict):
        return False
    if "claim" in value:
        return True
    return "evidence" in value and "text" not in value and "content" not in value


def _is_framework_node(value: Any) -> bool:
    """框架维度节点：dict 且含 dimensions，或同时含 name 与 finding。"""
    if not isinstance(value, dict):
        return False
    if "dimensions" in value:
        return True
    return "name" in value and "finding" in value


def _looks_structural(value: Any) -> bool:
    """值本身或其列表元素里是否出现可识别的结构化节点。"""
    if _is_claim_node(value) or _is_framework_node(value):
        return True
    if isinstance(value, (list, tuple)):
        return any(_is_claim_node(x) or _is_framework_node(x) for x in value if isinstance(x, dict))
    return False


def _evidence_html(evidence: Any) -> str:
    """把 evidence（字符串 / {source,quote} / 列表）渲染为溯源小卡片。"""
    items: List[Any] = []
    if isinstance(evidence, dict):
        items = [evidence]
    elif isinstance(evidence, (list, tuple)):
        items = [x for x in evidence if isinstance(x, (dict, str))]
    elif isinstance(evidence, str):
        items = [evidence]
    chips: List[str] = []
    for e in items:
        if isinstance(e, dict):
            source = clean_text(e.get("source") or e.get("label")) or "溯源"
            quote = clean_text(e.get("quote") or e.get("text") or "")
            head = '<span class="evidence-chip-src">%s</span>' % esc(source)
            body = ("：" + fmt_inline(esc(quote))) if quote else ""
        else:
            head = ""
            t = clean_text(e)
            body = fmt_inline(esc(t)) if t else ""
        if not body:
            continue
        chips.append('<span class="evidence-chip">%s%s</span>' % (head, body))
    return '<div class="evidence-chips">%s</div>' % "".join(chips) if chips else ""


def _claim_card_html(node: Dict[str, Any]) -> str:
    """结论-证据卡：突出 claim，附 evidence 溯源卡与可选解读。"""
    claim = clean_text(node.get("claim") or node.get("conclusion") or "")
    parts: List[str] = []
    if claim:
        parts.append('<p class="claim-text">%s</p>' % fmt_inline(esc(claim)))
    parts.append(_evidence_html(node.get("evidence")))
    reasoning = clean_text(node.get("reasoning") or node.get("interpretation") or "")
    if reasoning:
        parts.append('<p class="claim-reasoning">%s</p>' % fmt_inline(esc(reasoning)))
    return '<div class="claim-card">%s</div>' % "".join(p for p in parts if p)


def _framework_card_html(node: Dict[str, Any]) -> str:
    """框架维度卡：每个维度一行 name + finding，evidence 作为溯源小卡片随行。"""
    name = clean_text(node.get("name") or node.get("title") or "")
    rows: List[str] = []
    dims = node.get("dimensions")
    if isinstance(dims, (list, tuple)):
        for d in dims:
            if isinstance(d, str):
                dn, finding, ev = clean_text(d), "", None
            elif isinstance(d, dict):
                dn = clean_text(d.get("name") or d.get("dimension") or "")
                finding = clean_text(d.get("finding") or d.get("text") or "")
                ev = d.get("evidence")
            else:
                continue
            cells: List[str] = []
            if dn:
                cells.append('<span class="fdim-name">%s</span>' % esc(dn))
            if finding:
                cells.append('<span class="fdim-finding">%s</span>' % fmt_inline(esc(finding)))
            if not cells:
                continue
            row = '<div class="framework-dim">%s</div>' % "".join(cells)
            if ev is not None:
                row += _evidence_html(ev)
            rows.append(row)
    elif isinstance(dims, dict):
        for k, v in dims.items():
            finding = clean_text(v)
            cells = ['<span class="fdim-name">%s</span>' % esc(k)]
            if finding:
                cells.append('<span class="fdim-finding">%s</span>' % fmt_inline(esc(finding)))
            rows.append('<div class="framework-dim">%s</div>' % "".join(cells))
    if not rows:
        finding = clean_text(node.get("finding") or "")
        cells = []
        if name:
            cells.append('<span class="fdim-name">%s</span>' % esc(name))
        if finding:
            cells.append('<span class="fdim-finding">%s</span>' % fmt_inline(esc(finding)))
        if cells:
            rows.append('<div class="framework-dim">%s</div>' % "".join(cells))
    head = '<div class="framework-head">%s</div>' % esc(name) if name else ""
    return '<div class="framework-card">%s%s</div>' % (head, "".join(rows))


def render_structured(value: Any) -> Optional[str]:
    """识别并渲染结构化节点；返回 None 表示非结构化，调用方走原有纯文本逻辑。"""
    if not _looks_structural(value):
        return None
    nodes = [value] if isinstance(value, dict) else [x for x in value if isinstance(x, dict)]
    cards: List[str] = []
    for node in nodes:
        if _is_framework_node(node):
            cards.append(_framework_card_html(node))
        elif _is_claim_node(node):
            cards.append(_claim_card_html(node))
    return '<div class="structured-block">%s</div>' % "".join(cards) if cards else None


def render_summary(model: Dict[str, Any]) -> str:
    gd = model["groupDeep"]
    summary_raw = gd.get("summary")
    dynamics_raw = gd.get("dynamics")
    parts: List[str] = []
    summary_html = render_structured(summary_raw)
    if summary_html is not None:
        parts.append('<div class="card lead-card"><div class="summary-text">%s</div></div>' % summary_html)
    else:
        summary = clean_text(summary_raw)
        if summary:
            parts.append('<div class="card lead-card"><div class="summary-text">%s</div></div>' % paragraphs_html(summary))
    dynamics_html = render_structured(dynamics_raw)
    if dynamics_html is None:
        dynamics = clean_text(dynamics_raw)
        dynamics_html = paragraphs_html(dynamics) if dynamics else ""
    if dynamics_html:
        parts.append(
            '<div class="dynamics"><div class="mini-title">群体互动观察</div>'
            '<div class="dyn-text">%s</div></div>' % dynamics_html
        )
    if not parts:
        return empty_state("本次分析尚未产出群级综述。")
    return "\n".join(parts)


def render_threads(model: Dict[str, Any]) -> str:
    threads = model["threads"]
    if not threads:
        return empty_state("本次分析没有提炼出讨论主线。")
    cards: List[str] = []
    for i, t in enumerate(threads, 1):
        title = clean_text(t.get("title")) or "主线 %d" % i
        body = clean_text(t.get("summary"))
        body_html = paragraphs_html(body) if body else '<p class="mod-empty">该主线暂无展开说明。</p>'
        cards.append(
            '<article class="card thread">'
            '<div class="t-no" aria-hidden="true">%02d</div>'
            '<div class="t-main"><h3 class="t-title">%s</h3><div class="t-sum">%s</div></div>'
            '</article>' % (i, esc(title), body_html)
        )
    return '<div class="threads">%s</div>' % "".join(cards)


def render_quotes(model: Dict[str, Any]) -> str:
    quotes = model["quotes"]
    if not quotes:
        return empty_state("本次分析没有收录到可展示的金句。")
    cards: List[str] = []
    for q in quotes:
        text = clean_text(q.get("text"))
        speaker = clean_text(q.get("speaker"))
        text_html = "<br>".join(esc(line) for line in text.split("\n") if line.strip())
        by_html = '<div class="q-by"><b>%s</b></div>' % esc(speaker) if speaker else ""
        cards.append('<figure class="q-card"><blockquote class="q-text">%s</blockquote>%s</figure>' % (text_html, by_html))
    return '<div class="quotes">%s</div>' % "".join(cards)


def _soft_break(text: str) -> str:
    """对 >160 字的长文本按句读插入 <br>（约 80-120 字一个边界），不截断。

    返回的是已 esc() 的文本，调用方可直接再交给 fmt_inline 处理 ** / `code`。
    """
    if len(text) <= 160:
        return esc(text)
    lines: List[str] = []
    buf: List[str] = []
    for ch in text:
        buf.append(ch)
        n = len(buf)
        if ch in _SENTENCE_END_CHARS and n >= 80:
            lines.append("".join(buf))
            buf = []
        elif ch in _CLAUSE_END_CHARS and n >= 120:
            lines.append("".join(buf))
            buf = []
        elif n >= 140:
            # 兜底：整段无句读时按 140 字硬换行，仍不丢失任何字符。
            lines.append("".join(buf))
            buf = []
    if buf:
        lines.append("".join(buf))
    return "<br>".join(esc(seg) for seg in lines)


def _mod_item_body(body: str) -> str:
    """渲染单条正文：拆分尾部「依据：」段，长文软换行，并应用行内格式。"""
    evidence = ""
    # 依据段可从「结论先行，依据：…」处切开；非贪婪捕获到下一个编号/依据/换行/结尾为止，
    # 避免 (.*)$ 把后续的第二个「依据」和结论一起吞进第一条证据。
    m = re.search(r"(?:^|[\s。；;！？，,])依据[:：]\s*(.*?)(?=\n|$|依据[:：]|\d{1,2}[.、．]\s)", body, re.S)
    if m:
        body = body[: m.start()]
        evidence = m.group(1).strip()
    inner = fmt_inline(_soft_break(body.strip()))
    if evidence:
        inner += '<span class="mod-evidence">依据：%s</span>' % fmt_inline(esc(evidence))
    return inner


def _mod_item(idx: str, body: str, title: str = "") -> str:
    chip = '<span class="mod-item-chip">%s</span>' % esc(idx) if clean_text(idx) else ""
    title_html = '<div class="mod-item-title">%s</div>' % fmt_inline(esc(title)) if clean_text(title) else ""
    return (
        '<div class="mod-item">%s<div class="mod-item-body">%s%s</div></div>'
        % (chip, title_html, _mod_item_body(body))
    )


def render_module_content(content: Any) -> str:
    """把模块正文渲染为若干 .mod-item 卡片。

    - 字符串（旧版）：按内联编号标记切成条目；无编号则按空行分段。尾部的「依据：」
      段单独渲染为 .mod-evidence。
    - 列表/对象（新版）：每个元素一条，dict 支持 title/text/evidence。
    - 超长单条（>160 字）按句读插入 <br>，不截断；全程 esc()，并保留 ** / `code` 行内格式。
    """
    empty = '<p class="mod-empty">该模块没有输出正文。</p>'

    # --- 结构化分支：识别 claim/evidence、dimensions/name/finding 节点 ---
    # 仅在识别到结构化 dict/list 时生效；旧版纯字符串与其它 dict 完全走下面原逻辑。
    structured = render_structured(content)
    if structured is not None:
        return structured

    # --- 字符串分支：编号标记切分 / 空行分段 ---
    if isinstance(content, str):
        text = clean_text(content)
        if not text:
            return empty
        parts = _NUMBERED_SPLIT_RE.split(text)
        if len(parts) > 1:
            entries: List[Tuple[str, str]] = []
            lead = parts[0].strip()
            if lead:
                entries.append(("", lead))
            i = 1
            while i < len(parts):
                num = parts[i].strip()
                body = parts[i + 1].strip() if i + 1 < len(parts) else ""
                entries.append((num, body))
                i += 2
        else:
            paras = [p.strip() for p in re.split(r"\n\s*\n", text) if p.strip()]
            entries = [("", p) for p in paras]
        if not entries:
            entries = [("", text)]
        return '<div class="mod-items">%s</div>' % "".join(
            _mod_item(num, body) for num, body in entries
        )

    # --- 列表 / 对象分支：每个元素一条 ---
    if isinstance(content, (list, tuple)):
        seq = list(content)
    elif isinstance(content, dict):
        seq = [content]
    else:
        text = clean_text(content)
        return _mod_item("", text) if text else empty
    if not seq:
        return empty

    cards: List[str] = []
    for i, el in enumerate(seq, 1):
        if isinstance(el, dict):
            title = clean_text(el.get("title"))
            body = clean_text(el.get("text") or el.get("content") or "")
            evidence = clean_text(el.get("evidence"))
            if evidence:
                body = (body + ("\n" if body else "") + "依据：" + evidence).strip()
            if not body and not title:
                continue
            cards.append(_mod_item(str(i), body, title))
        else:
            t = clean_text(el)
            if t:
                cards.append(_mod_item(str(i), t))
    if not cards:
        return empty
    return '<div class="mod-items">%s</div>' % "".join(cards)


def render_modules(model: Dict[str, Any]) -> str:
    modules = model["modules"]
    if not modules:
        return empty_state("本次分析没有启用自定义专题模块。")
    cards: List[str] = []
    for i, m in enumerate(modules, 1):
        key = clean_text(m.get("key"))
        label = clean_text(m.get("label")) or key or "专题观察 %d" % i
        key_html = '<span class="mod-key">%s</span>' % esc(key) if key else ""
        cards.append(
            '<article class="card module">'
            '<div class="mod-head"><span class="mod-idx">%02d</span>'
            '<h3 class="mod-title">%s</h3>%s</div>'
            '<div class="mod-body">%s</div></article>'
            % (i, esc(label), key_html, render_module_content(m.get("content")))
        )
    return '<div class="modules">%s</div>' % "".join(cards)


def render_profiles(model: Dict[str, Any]) -> str:
    profiles = model["profiles"]
    if not profiles:
        return empty_state("本次分析没有生成成员画像。")
    cards: List[str] = []
    for i, p in enumerate(profiles):
        nick = clean_text(p.get("nickname")) or "未署名成员"
        one_liner = clean_text(p.get("oneLiner"))
        role = clean_text(p.get("role"))
        traits = [clean_text(x) for x in as_list(p.get("traits")) if clean_text(x)]
        topics = [clean_text(x) for x in as_list(p.get("topics")) if clean_text(x)]
        style = clean_text(p.get("style"))
        pquotes = [clean_text(x) for x in as_list(p.get("quotes")) if clean_text(x)]

        initial = nick[0]
        if initial.isspace():
            initial = "友"

        head = (
            '<div class="p-head"><div class="p-avatar" aria-hidden="true">%s</div>'
            '<div class="p-id"><h3 class="p-name">%s</h3>%s</div></div>'
            % (
                esc(initial),
                esc(nick),
                '<span class="p-role">%s</span>' % esc(role) if role else "",
            )
        )
        rows: List[str] = []
        if one_liner:
            rows.append('<p class="p-oneliner">%s</p>' % fmt_inline(esc(one_liner)))
        if traits:
            rows.append(
                '<div class="p-row"><div class="p-label">性格特质</div><div class="chips">%s</div></div>'
                % "".join('<span class="chip">%s</span>' % esc(t) for t in traits)
            )
        if topics:
            rows.append(
                '<div class="p-row"><div class="p-label">关注话题</div><div class="chips">%s</div></div>'
                % "".join('<span class="chip topic">%s</span>' % esc(t) for t in topics)
            )
        if style:
            rows.append(
                '<div class="p-row"><div class="p-label">表达风格</div><p class="p-style">%s</p></div>'
                % fmt_inline(esc(style))
            )
        if pquotes:
            q_html = "".join(
                '<p class="p-quote">%s<span class="p-quote-by">原文摘录</span></p>' % "<br>".join(esc(line) for line in q.split("\n") if line.strip())
                for q in pquotes
            )
            rows.append('<div class="p-quotes">%s</div>' % q_html)
        if not one_liner and not traits and not topics and not style and not pquotes:
            rows.append('<p class="p-bare">这位成员在本次分析中没有更多可展示的画像信息。</p>')
        cards.append('<article class="profile av-%d">%s%s</article>' % (i % 6, head, "".join(rows)))
    return '<div class="profiles">%s</div>' % "".join(cards)


def render_speakers(model: Dict[str, Any]) -> str:
    speakers = model["speakers"]
    if not speakers:
        return empty_state("窗口内没有可统计的发言记录。")
    total = sum(s["count"] for s in speakers)
    max_count = max(s["count"] for s in speakers) if speakers else 0
    rows: List[str] = []
    for i, s in enumerate(speakers, 1):
        count = s["count"]
        ratio = (count / max_count) if max_count > 0 else 0.0
        width = max(2.0, ratio * 100.0) if count > 0 else 0.0
        src_label = SOURCE_LABELS.get(s["source"], "")
        badge = '<span class="spk-src">%s</span>' % esc(src_label) if src_label else ""
        top_cls = " top" if i <= 3 else ""
        pct_text = fmt_pct(count, total) if total > 0 else "0%"
        rows.append(
            '<div class="spk%s">'
            '<span class="rk">%s</span>'
            '<span class="spk-name">%s%s</span>'
            '<span class="spk-bar" aria-hidden="true"><i style="width:%.2f%%"></i></span>'
            '<span class="spk-val"><b>%s</b>条<span>%s</span></span>'
            '</div>'
            % (top_cls, ("%02d" % i if i < 100 else str(i)), esc(s["name"]), badge, width, fmt_int(count), esc(pct_text))
        )
    sub = "共 %d 位发言人 · 合计 %s 条 · 占比按发言条数计算" % (len(speakers), fmt_int(total))
    return (
        '<div class="card rank-card">'
        '<div class="rank-head"><span class="rank-title">成员发言分布</span><span class="rank-sub">%s</span></div>'
        '<div class="rank-list">%s</div></div>' % (esc(sub), "".join(rows))
    )


def render_media(model: Dict[str, Any]) -> Tuple[str, str]:
    counts = model["types"]
    messages = model["messages"]
    links = model["links"]

    # --- 类型分布 ---
    positive = {k: v for k, v in counts.items() if v > 0}
    total = sum(positive.values())
    if total <= 0:
        type_card = '<div class="card type-card"><h3 class="inner-title">消息类型分布</h3>%s</div>' % empty_state(
            "窗口内没有可统计的消息类型。"
        )
    else:
        ordered_keys = [k for k in TYPE_ORDER if k in positive] + sorted(k for k in positive if k not in TYPE_ORDER)
        max_count = max(positive.values())
        rows: List[str] = []
        for k in ordered_keys:
            v = positive[k]
            label = TYPE_LABELS.get(k, k)
            width = max(2.0, (v / max_count) * 100.0) if max_count > 0 else 0.0
            text_cls = " is-text" if k == "text" else ""
            rows.append(
                '<div class="type-row%s"><span class="type-label">%s</span>'
                '<span class="type-bar" aria-hidden="true"><i style="width:%.2f%%"></i></span>'
                '<span class="type-val"><b>%s</b>%s</span></div>'
                % (text_cls, esc(label), width, fmt_int(v), esc(fmt_pct(v, total)))
            )
        note = "合计 %s 条消息 · 占比按消息条数计算" % fmt_int(total)
        type_card = (
            '<div class="card type-card"><h3 class="inner-title">消息类型分布</h3>'
            '<div class="type-grid">%s</div><p class="more-note">%s</p></div>' % ("".join(rows), esc(note))
        )

    # --- 链接列表 ---
    if not links:
        link_card = (
            '<div class="card links-card"><h3 class="inner-title">链接标题</h3>'
            '<p class="mod-empty">窗口内没有可展示的链接消息。</p></div>'
        )
    else:
        items: List[str] = []
        for m in links[:MAX_LINK_ITEMS]:
            title = clean_text(m.get("text"))
            speaker = clean_text(m.get("speaker"))
            when = clean_text(m.get("time"))
            meta_parts = [p for p in (speaker, when) if p]
            meta_html = '<div class="link-meta">%s</div>' % esc(" · ".join(meta_parts)) if meta_parts else ""
            title_html = "<br>".join(esc(line) for line in title.split("\n") if line.strip())
            items.append(
                '<div class="link-item"><span class="link-ico" aria-hidden="true">%s</span>'
                '<div class="link-main"><div class="link-title">%s</div>%s</div></div>'
                % (LINK_SVG, title_html, meta_html)
            )
        more = ""
        rest = len(links) - MAX_LINK_ITEMS
        if rest > 0:
            more = '<p class="more-note">另有 %d 条链接未在概览中展开，可回到原始记录查看。</p>' % rest
        link_card = (
            '<div class="card links-card"><h3 class="inner-title">链接标题</h3>'
            '<div class="link-list">%s</div>%s</div>' % ("".join(items), more)
        )

    body = '<div class="media-stack">%s%s</div>' % (type_card, link_card)
    if total > 0:
        count_text = "%s 条消息分布" % fmt_int(total)
    elif links:
        count_text = "%d 条链接" % len(links)
    else:
        count_text = "暂无媒体记录"
    return body, count_text


def render_media_dist(source: Dict[str, Any]) -> str:
    """由 clean.source.types 生成紧凑的媒体构成表 + 纯 CSS 横向条形图。

    types 为空、缺失或没有可用的正整数计数时返回空串（不渲染空表）。
    只使用清洗后已有的数据，不引入任何新依赖或 JS 图表库。
    """
    types = as_dict(source.get("types"))
    counts: List[Tuple[str, int]] = []
    for raw_key, raw_val in types.items():
        n = to_int(raw_val)
        if n is None or n <= 0:
            continue
        key = clean_text(raw_key) or "other"
        counts.append((key, n))
    if not counts:
        return ""

    counts.sort(key=lambda item: (-item[1], item[0]))
    total = sum(n for _, n in counts)
    if total <= 0:  # 防御性保护；上面已过滤正数，正常不会走到这里
        return ""

    label_map = dict(TYPE_LABELS)
    label_map.update({
        "emoji": "表情",
        "sticker": "表情",
    })

    table_rows: List[str] = []
    bar_rows: List[str] = []
    for key, n in counts:
        label = label_map.get(key, key)
        safe_label = esc(label)
        pct = n / total * 100.0
        pct_text = esc(fmt_pct(n, total))
        width = "%.2f" % pct
        table_rows.append(
            "<tr><td class=\"md-name\">%s</td><td class=\"md-num\">%s</td>"
            "<td class=\"md-pct\">%s</td></tr>"
            % (safe_label, fmt_int(n), pct_text)
        )
        bar_rows.append(
            "<div class=\"media-bar-row\"><span class=\"mb-label\">%s</span>"
            "<span class=\"media-bar\"><i style=\"width:%s%%\"></i></span>"
            "<span class=\"mb-val\">%s</span></div>"
            % (safe_label, width, pct_text)
        )

    return (
        '<section class="media-dist">'
        '<h3 class="inner-title">媒体消息构成</h3>'
        '<div class="md-table-scroll"><table class="md-table">'
        '<thead><tr><th>消息类型</th><th>条数</th><th>占比</th></tr></thead>'
        '<tbody>%s</tbody></table></div>'
        '<div class="md-chart">%s</div>'
        '<p class="md-note">以上条数与占比均来自清洗后数据统计。</p>'
        '</section>'
    ) % ("".join(table_rows), "".join(bar_rows))


def render_qc(clean: Dict[str, Any], analysis: Dict[str, Any], model: Dict[str, Any]) -> Tuple[str, str]:
    source = as_dict(clean.get("source"))
    notes: List[str] = []

    raw_bits: List[str] = []
    labels = [
        ("totalRaw", "原始抓取"),
        ("inWindow", "落入时间窗"),
        ("messages", "清洗后保留"),
        ("systemSkipped", "跳过系统消息"),
    ]
    for key, label in labels:
        n = to_int(source.get(key))
        if n is not None:
            raw_bits.append("%s %s 条" % (label, fmt_int(n)))
    if raw_bits:
        notes.append("<strong>数据口径</strong>：%s。" % esc("，".join(raw_bits)))

    notes.append(
        "<strong>命名口径</strong>：报告只使用群昵称或群内显示名；已按合规映射替换个人备注名与可识别身份片段，不展示真实备注信息。"
    )
    notes.append(
        "<strong>文本清洗</strong>：已清洗微信表情文字标记，以及 wxid、长串十六进制 / Base64、URL 编码、XML 标签等代码残留；图片、语音等媒体消息保留可读的类型说明。"
    )
    notes.append(
        "<strong>证据口径</strong>：金句与成员画像引语均取自清洗后的群聊原文；模型给出的主线与画像属于对文本的归纳，不等同于事实核验或当事人自述。"
    )

    notes_html = "".join('<div class="note-item"><span>%s</span></div>' % n for n in notes)

    media_dist_html = render_media_dist(source)

    degraded = model["degraded"]
    if degraded:
        rows: List[str] = []
        for d in degraded:
            stage = clean_text(d.get("stage")) or "未标注环节"
            message = clean_text(d.get("message")) or "未说明具体原因"
            rows.append(
                '<li class="deg-item"><span class="deg-stage">%s</span><span class="deg-text">%s</span></li>'
                % (esc(stage), esc(message))
            )
        verdict_html = (
            '<div class="verdict warn" role="note">'
            '<div class="v-head"><span class="v-icon">%s</span>未完成与降级项（%d）</div>'
            '<div class="v-text">以下环节未完整执行，报告对应部分可能不完整或为占位说明：'
            '<ul class="deg-list">%s</ul></div></div>' % (WARN_SVG, len(degraded), "".join(rows))
        )
        status = "存在 %d 项降级" % len(degraded)
    else:
        verdict_html = (
            '<div class="verdict ok" role="note"><span class="v-icon">%s</span>'
            '<span class="v-text">质检记录中未出现降级项，本次分析各环节均正常返回结果。</span></div>' % CHECK_SVG
        )
        status = "未记录降级项"

    qc_body = (
        '<div class="card qc-card">'
        '<div class="note-list">%s</div>%s%s</div>'
    ) % (notes_html, verdict_html, media_dist_html)
    return qc_body, status


# ---------------------------------------------------------------------------
# 组装与写盘
# ---------------------------------------------------------------------------

PLACEHOLDER_RE = re.compile(r"\{\{([A-Z0-9_]+)\}\}")


def load_json_file(path_text: str, label: str) -> Any:
    if not path_text or not str(path_text).strip():
        raise ReportError("%s 路径为空。" % label)
    path = Path(path_text)
    if not path.is_file():
        raise ReportError("找不到 %s 文件：%s" % (label, path))
    try:
        raw = path.read_text(encoding="utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ReportError("%s 文件不是有效的 UTF-8 文本：%s（%s）" % (label, path, exc))
    except OSError as exc:
        raise ReportError("读取 %s 文件失败：%s（%s）" % (label, path, exc))

    def _reject_constant(token: str) -> Any:
        raise ValueError("包含非标准 JSON 值 %s" % token)

    try:
        return json.loads(raw, parse_constant=_reject_constant)
    except json.JSONDecodeError as exc:
        raise ReportError("%s 不是合法的 JSON（第 %d 行第 %d 列）：%s" % (label, exc.lineno, exc.colno, exc.msg))
    except ValueError as exc:
        raise ReportError("%s 内容不符合 JSON 规范：%s" % (label, exc))


def render_report(clean: Dict[str, Any], analysis: Dict[str, Any], template_text: str) -> Tuple[str, Dict[str, Any]]:
    now_text = datetime.now().strftime("%Y-%m-%d %H:%M")
    model = build_model(clean, analysis)
    hero = render_hero(clean, analysis, now_text)
    threads_html = render_threads(model)
    quotes_html = render_quotes(model)
    modules_html = render_modules(model)
    profiles_html = render_profiles(model)
    speakers_html = render_speakers(model)
    media_html, media_count = render_media(model)
    qc_html, qc_status = render_qc(clean, analysis, model)

    values: Dict[str, str] = {
        "PAGE_TITLE": hero["PAGE_TITLE"],
        "GROUP_NAME": hero["GROUP_NAME"],
        "HERO_WINDOW": hero["HERO_WINDOW"],
        "HERO_META": hero["HERO_META"],
        "NAV": render_nav(),
        "METRICS": render_metrics(model["metrics"]),
        "SUMMARY_BODY": render_summary(model),
        "THREADS_COUNT": ("%d 条主线" % len(model["threads"])) if model["threads"] else "暂无主线",
        "THREADS_BODY": threads_html,
        "QUOTES_COUNT": ("%d 句金句" % len(model["quotes"])) if model["quotes"] else "暂无金句",
        "QUOTES_BODY": quotes_html,
        "MODULES_COUNT": ("%d 个模块" % len(model["modules"])) if model["modules"] else "暂无模块",
        "MODULES_BODY": modules_html,
        "PROFILES_COUNT": ("%d 位成员" % len(model["profiles"])) if model["profiles"] else "暂无画像",
        "PROFILES_BODY": profiles_html,
        "SPEAKERS_COUNT": ("%d 位发言人" % len(model["speakers"])) if model["speakers"] else "暂无发言记录",
        "SPEAKERS_BODY": speakers_html,
        "MEDIA_COUNT": media_count,
        "MEDIA_BODY": media_html,
        "QC_STATUS": qc_status,
        "QC_BODY": qc_html,
        "FOOTER_META": "%s · 生成于 %s · %s" % (esc(hero["GROUP_NAME_PLAIN"]), esc(now_text), esc(hero["MODEL_TEXT"])),
        "ANALYSIS_JSON": safe_json_embed(analysis),
    }

    missing_keys: List[str] = []

    def _sub(match: "re.Match[str]") -> str:
        key = match.group(1)
        if key not in values:
            missing_keys.append(key)
            return ""
        return values[key]

    rendered = PLACEHOLDER_RE.sub(_sub, template_text)
    if missing_keys:
        raise ReportError("模板包含未知占位符：%s" % "、".join(sorted(set(missing_keys))))
    if "{{" in rendered:
        raise ReportError("生成结果中仍残留未替换的模板占位符 {{。")

    expected_title = hero["PAGE_TITLE"]
    if expected_title not in rendered:
        raise ReportError("生成结果缺少页面标题。")

    stats = {
        "metrics": model["metrics"],
        "degraded": len(model["degraded"]),
        "sections": 8,
        "linksListed": min(len(model["links"]), MAX_LINK_ITEMS),
        "linksTotal": len(model["links"]),
        "types": model["types"],
    }
    return rendered, stats


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = ZhArgumentParser(
        prog="build_report.py",
        description="把 clean.json 与 analysis.json 构建为带 UTF-8 BOM 的自包含中文 HTML 报告。",
    )
    parser.add_argument("--clean", required=True, help="清洗后的聊天记录 clean.json 路径")
    parser.add_argument("--analysis", required=True, help="分析结果 analysis.json 路径")
    parser.add_argument("--out", required=True, help="输出 HTML 报告路径")
    parser.add_argument("--template", default=str(DEFAULT_TEMPLATE), help="可选：报告模板路径（默认同目录 template_report.html）")
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    _reconfig_stdio()
    started = time.perf_counter()
    try:
        args = parse_args(argv)
        clean = load_json_file(args.clean, "clean.json")
        if not isinstance(clean, dict):
            raise ReportError("clean.json 顶层必须是 JSON 对象。")
        analysis = load_json_file(args.analysis, "analysis.json")
        if not isinstance(analysis, dict):
            raise ReportError("analysis.json 顶层必须是 JSON 对象。")
        try:
            template_text = Path(args.template).read_text(encoding="utf-8-sig")
        except FileNotFoundError:
            raise ReportError("找不到报告模板：%s" % args.template)
        except OSError as exc:
            raise ReportError("读取报告模板失败：%s（%s）" % (args.template, exc))

        rendered, stats = render_report(clean, analysis, template_text)

        out_path = Path(args.out)
        if not str(args.out).strip() or out_path.is_dir():
            raise ReportError("输出路径无效：%s" % args.out)
        try:
            out_path.parent.mkdir(parents=True, exist_ok=True)
            data = rendered.encode("utf-8-sig")
            out_path.write_bytes(data)
            written = out_path.read_bytes()
        except OSError as exc:
            raise ReportError("写入报告失败：%s（%s）" % (out_path, exc))
        if written[:3] != b"\xef\xbb\xbf":
            raise ReportError("写入后的报告缺少 UTF-8 BOM（EF BB BF）。")

        result = {
            "ok": True,
            "out": str(out_path.resolve()),
            "bytes": len(written),
            "bom": True,
            "embedded": "analysis",
            "metrics": stats["metrics"],
            "degraded": stats["degraded"],
            "linksListed": stats["linksListed"],
            "linksTotal": stats["linksTotal"],
            "elapsedMs": round((time.perf_counter() - started) * 1000, 1),
        }
        out_json(result)
        return 0
    except ReportError as exc:
        sys.stderr.write("错误：%s\n" % exc)
        sys.stderr.flush()
        return 1
    except KeyboardInterrupt:
        sys.stderr.write("错误：构建已中断。\n")
        sys.stderr.flush()
        return 130
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write("错误：生成报告时发生未预期异常：%s: %s\n" % (type(exc).__name__, exc))
        sys.stderr.flush()
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
