#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Render the WeChat group analysis report (wa-analysis/v1 aware, legacy tolerant).

Contract kept from the previous implementation:
  python build_report.py --clean clean.json --analysis result.json --out report.html
                           [--template template_report.html]
Writes a UTF-8 with BOM HTML file and prints one JSON object to stdout.
All dynamic text is escaped with html.escape before it reaches the template.
The report is fully self-contained: inline CSS + inline SVG + one small inline
progressive-enhancement script, no external assets or fonts.  The JSON data
block is never executed; without JavaScript every report section stays readable.
"""

from __future__ import annotations

import argparse
import datetime as dt
import html
import json
import math
import re
import sys
import time
from collections import Counter
from pathlib import Path
from urllib.parse import quote as url_quote
from urllib.parse import urlsplit

REPORT_VERSION = "3.0"
SEARCH_ENDPOINT = "https://www.bing.com/search?q="

WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]
TYPE_ORDER = [
    "text", "quote", "image", "sticker", "link", "video", "file", "app",
    "chatlog", "voice", "other", "redpacket", "location", "system", "call",
]
TYPE_LABELS = {
    "text": "文本", "quote": "引用回复", "image": "图片", "sticker": "表情",
    "link": "链接", "video": "视频", "file": "文件", "app": "小程序 / 卡片",
    "chatlog": "合并转发", "voice": "语音", "other": "其它", "redpacket": "红包",
    "location": "位置", "system": "系统消息", "call": "音视频通话",
}
PLACEHOLDERS = {
    "", "-", "--", "—", "——", "n/a", "na", "none", "null", "nil", "undefined",
    "无", "暂无", "未知", "未提供", "未标注", "待补充", "tbd", "?", "？",
}
URL_RE = re.compile(r"https?://[^\s<>\"'，。；！？、）】》」』]+")
PLACEHOLDER_RE = re.compile(r"\{\{([A-Z][A-Z0-9_]*)\}\}")


class ReportError(Exception):
    def __init__(self, message, code="report_error"):
        super().__init__(message)
        self.code = code


# --------------------------------------------------------------------------
# small text / number helpers
# --------------------------------------------------------------------------

def clean_text(value):
    """Coerce a scalar to single-line plain text, stripping control chars and
    neutralising template delimiters."""
    if value is None or isinstance(value, bool):
        return ""
    if isinstance(value, (int, float)):
        if isinstance(value, float) and not math.isfinite(value):
            return ""
        return str(value)
    if not isinstance(value, str):
        return ""
    s = value.replace("\r\n", "\n").replace("\r", "\n")
    s = "".join(ch if (ch == "\n" or ord(ch) >= 32) else " " for ch in s)
    s = s.replace("\u00a0", " ").replace("\u200b", " ").replace("\ufeff", "")
    s = re.sub(r"\s+", " ", s).strip()
    return s


def esc(value):
    return html.escape("" if value is None else str(value), quote=True)


def field(value):
    """Optional free-text field: placeholders collapse to empty string."""
    s = clean_text(value)
    return "" if s.strip().lower() in PLACEHOLDERS else s


def clip(s, limit):
    s = "" if s is None else str(s)
    if limit < 2 or len(s) <= limit:
        return s
    return s[: limit - 1].rstrip() + "…"


def as_list(value):
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        return list(value)
    return [value]


def text_items(value):
    out = []
    seen = set()
    for item in as_list(value):
        if isinstance(item, (dict, list, tuple, set)):
            continue
        t = field(item)
        if t and t not in seen:
            seen.add(t)
            out.append(t)
    return out


def int_or(value, default=None):
    if isinstance(value, bool) or value is None:
        return default
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(round(value)) if math.isfinite(value) else default
    if isinstance(value, str):
        s = value.strip().replace(",", "")
        if re.fullmatch(r"-?\d+", s):
            return int(s)
        if re.fullmatch(r"-?\d+\.\d+", s):
            return int(round(float(s)))
    return default


def float_or(value, default=None):
    if isinstance(value, bool) or value is None:
        return default
    if isinstance(value, (int, float)):
        return float(value) if math.isfinite(float(value)) else default
    if isinstance(value, str):
        s = value.strip().rstrip("%").replace(",", "")
        try:
            f = float(s)
            return f if math.isfinite(f) else default
        except ValueError:
            return default
    return default


def fmt_int(value):
    try:
        return f"{int(value):,}"
    except (TypeError, ValueError):
        return "0"


def fmt_num(value):
    try:
        v = float(value)
    except (TypeError, ValueError):
        return "0"
    if not math.isfinite(v):
        return "0"
    if abs(v - round(v)) < 1e-9:
        return fmt_int(int(round(v)))
    return f"{v:,.1f}"


def fmt_share(value):
    try:
        v = float(value)
    except (TypeError, ValueError):
        return "0.0%"
    if not math.isfinite(v):
        return "0.0%"
    return f"{max(0.0, v):.1f}%"


def disp_time(value):
    s = clean_text(value)
    if not s:
        return ""
    s = s.replace("T", " ")
    s = re.sub(r"\.\d+", "", s)
    if re.match(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}", s):
        return s[:16]
    return s


def _iso_local(value):
    s = clean_text(value)
    if not s:
        return ""
    try:
        d = dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
        if d.tzinfo is not None:
            d = d.astimezone()
        return d.strftime("%Y-%m-%d %H:%M")
    except ValueError:
        return disp_time(s)


def _md(day_text):
    s = clean_text(day_text)
    if re.match(r"^\d{4}-\d{2}-\d{2}", s):
        return s[5:10]
    return ""


def _num_ts(value):
    f = float_or(value, None)
    if f is None or f <= 0:
        return None
    if f > 1e12:
        f = f / 1000.0
    return f


def _parse_time_text(s):
    s = clean_text(s)
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y/%m/%d %H:%M:%S", "%Y/%m/%d %H:%M"):
        try:
            return dt.datetime.strptime(s[:19], fmt).timestamp()
        except ValueError:
            continue
    return None


def safe_json_embed(value):
    s = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    for a, b in (("&", "\\u0026"), ("<", "\\u003c"), (">", "\\u003e"),
                 ("\u2028", "\\u2028"), ("\u2029", "\\u2029")):
        s = s.replace(a, b)
    return s.replace("{{", "{\u200b{")


# --------------------------------------------------------------------------
# statistics + speakers
# --------------------------------------------------------------------------

def normalize_messages(clean):
    rows = []
    for m in clean.get("messages") if isinstance(clean.get("messages"), list) else []:
        if not isinstance(m, dict):
            continue
        ts = _num_ts(m.get("ts"))
        time_text = clean_text(m.get("time"))
        if ts is None and time_text:
            ts = _parse_time_text(time_text)
        rows.append({
            "ts": ts,
            "time": time_text,
            "speaker": clean_text(m.get("speaker")),
            "type": clean_text(m.get("type")) or "text",
            "text": clean_text(m.get("text")),
        })
    return rows


def compute_from_messages(rows):
    total = len(rows)
    hours = [0] * 24
    weekdays = [0] * 7
    days = Counter()
    speakers = Counter()
    first_ts = None
    last_ts = None
    for r in rows:
        ts = r.get("ts")
        if ts is not None:
            d = dt.datetime.fromtimestamp(ts)
            hours[d.hour] += 1
            weekdays[d.weekday()] += 1
            days[d.strftime("%Y-%m-%d")] += 1
            if first_ts is None or ts < first_ts:
                first_ts = ts
            if last_ts is None or ts > last_ts:
                last_ts = ts
        if r.get("speaker"):
            speakers[r["speaker"]] += 1
    first_time = dt.datetime.fromtimestamp(first_ts).strftime("%Y-%m-%d %H:%M") if first_ts else ""
    last_time = dt.datetime.fromtimestamp(last_ts).strftime("%Y-%m-%d %H:%M") if last_ts else ""
    days_with = len(days)
    avg = round(total / days_with, 1) if days_with else 0
    trend = []
    if days:
        if days_with <= 45:
            for key in sorted(days):
                trend.append({"label": key[5:10], "count": int(days[key]), "type": "day"})
        else:
            weeks = Counter()
            for key, cnt in days.items():
                try:
                    d = dt.datetime.strptime(key, "%Y-%m-%d").date()
                except ValueError:
                    continue
                monday = d - dt.timedelta(days=d.weekday())
                weeks[monday.strftime("%Y-%m-%d")] += cnt
            for key in sorted(weeks):
                trend.append({"label": key[5:10], "count": int(weeks[key]), "type": "week"})
    hours_sum = sum(hours)
    wd_sum = sum(weekdays)
    peak_hour = max(range(24), key=lambda h: hours[h]) if hours_sum > 0 else None
    peak_weekday = max(range(7), key=lambda h: weekdays[h]) if wd_sum > 0 else None
    top = []
    for idx, (name, count) in enumerate(speakers.most_common(10), start=1):
        share = round(count * 100.0 / total, 1) if total else 0.0
        top.append({"name": name, "count": int(count), "share": share, "rank": idx})
    return {
        "total": total,
        "firstTime": first_time,
        "lastTime": last_time,
        "daysWithChat": days_with,
        "avgPerDay": avg,
        "hours": hours,
        "weekdays": weekdays,
        "trend": trend,
        "peakHour": peak_hour,
        "peakWeekday": peak_weekday,
        "topSpeakers": top,
        "speakersTotal": len(speakers),
    }


def _int_list(value, length):
    if not isinstance(value, (list, tuple)) or len(value) < length:
        return None
    out = []
    for item in list(value)[:length]:
        n = int_or(item, None)
        if n is None or n < 0:
            return None
        out.append(n)
    return out


def compute_stats(clean, analysis, rows):
    comp = compute_from_messages(rows)
    src = analysis.get("stats") if isinstance(analysis.get("stats"), dict) else {}

    src_hours = _int_list(src.get("hours"), 24)
    hours = src_hours if (src_hours is not None and sum(src_hours) > 0) else (comp["hours"] if sum(comp["hours"]) > 0 else (src_hours or comp["hours"]))
    src_wd = _int_list(src.get("weekdays"), 7)
    weekdays = src_wd if (src_wd is not None and sum(src_wd) > 0) else (comp["weekdays"] if sum(comp["weekdays"]) > 0 else (src_wd or comp["weekdays"]))

    trend = []
    if isinstance(src.get("trend"), list):
        for item in src["trend"]:
            if not isinstance(item, dict):
                continue
            label = clean_text(item.get("label"))
            count = int_or(item.get("count"), None)
            if not label or count is None or count < 0:
                continue
            kind = "week" if clean_text(item.get("type")).lower() == "week" else "day"
            trend.append({"label": label, "count": count, "type": kind})
    if not trend:
        trend = comp["trend"]

    total = int_or(src.get("total"), None)
    if total is None or total < 0:
        total = comp["total"]
    if total == 0 and comp["total"] > 0:
        total = comp["total"]

    first_time = clean_text(src.get("firstTime")) or comp["firstTime"]
    last_time = clean_text(src.get("lastTime")) or comp["lastTime"]
    days = int_or(src.get("daysWithChat"), None)
    if days is None or days < 0:
        days = comp["daysWithChat"]
    avg = float_or(src.get("avgPerDay"), None)
    if avg is None or avg <= 0:
        avg = comp["avgPerDay"]

    peak_hour = int_or(src.get("peakHour"), None)
    if peak_hour is None or not (0 <= peak_hour < 24) or hours[peak_hour] <= 0:
        peak_hour = max(range(24), key=lambda h: hours[h]) if sum(hours) > 0 else None
    peak_weekday = int_or(src.get("peakWeekday"), None)
    if peak_weekday is None or not (0 <= peak_weekday < 7) or weekdays[peak_weekday] <= 0:
        peak_weekday = max(range(7), key=lambda h: weekdays[h]) if sum(weekdays) > 0 else None

    top = []
    if isinstance(src.get("topSpeakers"), list):
        for i, item in enumerate(src["topSpeakers"]):
            if not isinstance(item, dict):
                continue
            name = clean_text(item.get("name"))
            count = int_or(item.get("count"), None)
            if not name or count is None or count < 0:
                continue
            share = float_or(item.get("share"), None)
            if share is None:
                share = round(count * 100.0 / total, 1) if total else 0.0
            top.append({"name": name, "count": count, "share": share, "rank": i + 1})
    if not top:
        top = comp["topSpeakers"]

    speakers_total = int_or(src.get("speakersTotal"), None)
    if speakers_total is None or speakers_total < 0:
        speakers_total = comp["speakersTotal"]
    if speakers_total == 0 and top:
        speakers_total = len(top)

    return {
        "total": total,
        "firstTime": first_time,
        "lastTime": last_time,
        "daysWithChat": days,
        "avgPerDay": avg,
        "hours": hours,
        "weekdays": weekdays,
        "trend": trend,
        "peakHour": peak_hour,
        "peakWeekday": peak_weekday,
        "topSpeakers": top,
        "speakersTotal": speakers_total,
    }


def build_speaker_rows(clean, rows, stats):
    counts = {}
    raw_speakers = clean.get("speakers")
    if isinstance(raw_speakers, list):
        for item in raw_speakers:
            if not isinstance(item, dict):
                continue
            name = clean_text(item.get("name"))
            count = int_or(item.get("count"), 0) or 0
            if name and count > 0:
                counts[name] = counts.get(name, 0) + count
    if not counts and rows:
        agg = Counter(r["speaker"] for r in rows if r["speaker"])
        counts = {k: int(v) for k, v in agg.items() if v > 0}
    if not counts and stats.get("topSpeakers"):
        counts = {s["name"]: s["count"] for s in stats["topSpeakers"] if s.get("count", 0) > 0}
    total = sum(counts.values())
    if total <= 0 and stats.get("total"):
        total = stats["total"]
    ordered = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
    out = []
    for i, (name, count) in enumerate(ordered, start=1):
        share = round(count * 100.0 / total, 1) if total else 0.0
        out.append({"name": name, "count": count, "share": share, "rank": i})
    return out


# --------------------------------------------------------------------------
# schema normalisation
# --------------------------------------------------------------------------

def normalize_evidence(value):
    out = []
    for item in as_list(value):
        if isinstance(item, dict):
            text = clean_text(item.get("quote") if item.get("quote") is not None else item.get("text"))
            speaker = clean_text(item.get("speaker"))
            tm = clean_text(item.get("time"))
        else:
            text = clean_text(item)
            speaker = ""
            tm = ""
        if not text:
            continue
        out.append({"quote": text, "speaker": speaker, "time": disp_time(tm)})
    return out


def normalize_quote(item, default_speaker=""):
    if isinstance(item, dict):
        text = clean_text(item.get("text") if item.get("text") is not None else item.get("quote"))
        speaker = clean_text(item.get("speaker")) or default_speaker
        tm = disp_time(item.get("time"))
    else:
        text = clean_text(item)
        speaker = default_speaker
        tm = ""
    if not text:
        return None
    return {"text": text, "speaker": speaker, "time": tm}


def normalize_group_deep(analysis):
    raw = analysis.get("groupDeep") if isinstance(analysis.get("groupDeep"), dict) else {}
    legacy = False
    legacy_group = {}
    if not raw:
        legacy_group = analysis.get("deep_group") if isinstance(analysis.get("deep_group"), dict) else {}
        if legacy_group:
            legacy = True
    failed = bool(raw.get("failed"))
    skipped = bool(raw.get("skipped"))
    headline = clean_text(raw.get("headline"))
    summary = clean_text(raw.get("summary"))
    summary_inferred = bool(raw.get("summaryInferred"))
    threads = []

    if legacy:
        for item in as_list(legacy_group.get("main_threads")):
            if not isinstance(item, dict):
                continue
            title = clean_text(item.get("title"))
            body = clean_text(item.get("summary"))
            if not title and not body:
                continue
            threads.append({
                "title": title, "summary": body, "proposer": "", "proposer_inferred": False,
                "leaders": [], "leaders_inferred": False, "stance": "", "evidence": [],
            })
    else:
        for item in as_list(raw.get("mainThreads")):
            if not isinstance(item, dict):
                continue
            title = clean_text(item.get("title"))
            body = clean_text(item.get("summary"))
            if not title and not body:
                continue
            proposer = clean_text(item.get("proposer"))
            evidence = normalize_evidence(item.get("evidence"))
            leaders = text_items(item.get("leaders"))
            leaders_inferred = bool(item.get("leadersInferred"))
            if not leaders:
                fallback = proposer or (evidence[0]["speaker"] if evidence else "")
                if fallback:
                    leaders = [fallback]
                    leaders_inferred = True
            threads.append({
                "title": title or "未命名主线",
                "summary": body,
                "proposer": proposer,
                "proposer_inferred": bool(item.get("proposerInferred")),
                "leaders": leaders,
                "leaders_inferred": leaders_inferred,
                "stance": field(item.get("stance")),
                "evidence": evidence,
            })

    quotes = []
    seen_quotes = set()
    if not legacy:
        for item in as_list(raw.get("quotes")):
            if not isinstance(item, dict):
                continue
            text = clean_text(item.get("text"))
            comment = clean_text(item.get("comment"))
            if not text or not comment:
                continue
            if text in seen_quotes:
                continue
            seen_quotes.add(text)
            quotes.append({
                "text": text,
                "speaker": clean_text(item.get("speaker")),
                "time": disp_time(item.get("time")),
                "comment": comment,
            })

    focus = []
    seen_focus = set()
    if not legacy:
        for item in as_list(raw.get("linkFocus")):
            if not isinstance(item, dict):
                continue
            topic = clean_text(item.get("topic")) or "链接关注"
            body = clean_text(item.get("summary"))
            links = []
            seen_links = set()
            for l in as_list(item.get("links")):
                if isinstance(l, dict):
                    title = clean_text(l.get("title"))
                    speaker = clean_text(l.get("speaker"))
                    tm = disp_time(l.get("time"))
                else:
                    title = clean_text(l)
                    speaker = ""
                    tm = ""
                if title and title not in seen_links:
                    seen_links.add(title)
                    links.append({"title": title, "speaker": speaker, "time": tm})
            if not links:
                for ex in as_list(item.get("examples")):
                    title = clean_text(ex)
                    if title and title not in seen_links:
                        seen_links.add(title)
                        links.append({"title": title, "speaker": "", "time": ""})
            if not body and not links:
                continue
            key = (topic, body)
            if key in seen_focus:
                continue
            seen_focus.add(key)
            focus.append({"topic": topic, "summary": body, "links": links})

    dynamics = clean_text(raw.get("dynamics")) or (clean_text(legacy_group.get("group_dynamics")) if legacy else "")

    if failed:
        if not headline:
            headline = "深度综述本次未完成"
        if not summary:
            summary = "本次未生成可用的核心综述，以下保留原始消息统计与基础分析。"
        summary_inferred = False
    elif skipped:
        if not headline:
            headline = "本期未启用深度综述"
        if not summary:
            summary = "按分析设置跳过群级深读，以下为原始消息统计。"
        summary_inferred = False
    elif not headline and not summary:
        if threads:
            headline = threads[0]["title"]
            summary = f"{threads[0]['title']}：{threads[0]['summary']}" if (threads[0]["title"] and threads[0]["summary"]) else (threads[0]["summary"] or "")
            summary_inferred = True
        else:
            headline = "群聊核心综述暂缺"
            summary = "本次分析未返回核心综述，以下仅展示原始消息统计与基础分析。"
    elif not headline:
        headline = threads[0]["title"] if threads else "群聊要点"
        summary_inferred = True
    elif not summary:
        summary = headline

    return {
        "headline": headline, "summary": summary, "summary_inferred": summary_inferred,
        "failed": failed, "skipped": skipped, "threads": threads, "quotes": quotes,
        "linkFocus": focus, "dynamics": dynamics, "legacy": legacy,
    }


def _is_internal_module(m):
    """内部质检模块不属于读者报告，也不进入内嵌数据。只按结构化键/明确标签识别。"""
    if not isinstance(m, dict):
        return False
    raw_key = clean_text(m.get("key")).lower().lstrip("_")
    label = clean_text(m.get("label"))
    return raw_key in ("qc", "quality", "quality_check", "quality_control") or bool(
        re.search(r"口径与质检|质量检查|质检报告|内部质检", label)
    )


def normalize_modules(analysis):
    out = []
    raw = analysis.get("modules")
    if not isinstance(raw, list):
        return out
    for i, m in enumerate(raw):
        if not isinstance(m, dict) or _is_internal_module(m):
            continue
        label = clean_text(m.get("label")) or clean_text(m.get("key")) or "专题观察"
        key = clean_text(m.get("key"))
        failed = bool(m.get("failed"))
        summary = clean_text(m.get("summary"))
        content = clean_text(m.get("content"))
        findings = []
        for f in as_list(m.get("findings")):
            if not isinstance(f, dict):
                continue
            claim = clean_text(f.get("claim"))
            evidence = normalize_evidence(f.get("evidence"))
            action = clean_text(f.get("action"))
            if not claim and not evidence and not action:
                continue
            findings.append({"claim": claim, "evidence": evidence, "action": action})
        if not summary and not failed and content:
            summary = content
        out.append({
            "index": i + 1,
            "label": label,
            "summary": summary,
            "content": content,
            "failed": failed,
            "evidenceDeduped": bool(m.get("evidenceDeduped")),
            "findings": findings,
        })
    return out


def normalize_recommendations(analysis):
    """专业建议的行动方案。正文可展示的结构由宿主先在原文中核对过；
    这里只做展示层归一化，不补造缺失的依据或效果判据。"""
    out = []
    raw = analysis.get("recommendations")
    if not isinstance(raw, list):
        return out
    for i, item in enumerate(raw, start=1):
        if not isinstance(item, dict) or len(out) >= 4:
            continue
        title = clean_text(item.get("title"))
        phenomenon = clean_text(item.get("phenomenon"))
        basis = clean_text(item.get("basis"))
        success = clean_text(item.get("success"))
        actions = [clean_text(a) for a in as_list(item.get("actions")) if clean_text(a)]
        actions = list(dict.fromkeys(actions))[:4]
        if not (title and phenomenon and basis and len(actions) >= 2 and success):
            continue
        p = clean_text(item.get("priority")).lower()
        priority = "high" if p in ("高", "high", "p0", "p1") else ("low" if p in ("低", "low", "p3") else "mid")
        out.append({
            "index": len(out) + 1,
            "priority": priority,
            "priorityLabel": "优先行动" if priority == "high" else ("可稍后" if priority == "low" else "建议行动"),
            "title": title,
            "phenomenon": phenomenon,
            "basis": basis,
            "actions": actions,
            "evidence": normalize_evidence(item.get("evidence")),
            "success": success,
        })
    return out


def _activity_for(nickname, raw_activity, speaker_rows, total):
    lookup = None
    for s in speaker_rows:
        if s["name"] == nickname:
            lookup = s
            break
    count = share = rank = None
    tier = ""
    name = nickname
    if isinstance(raw_activity, dict):
        name = clean_text(raw_activity.get("name")) or nickname
        count = int_or(raw_activity.get("count"), None)
        share = float_or(raw_activity.get("share"), None)
        rank = int_or(raw_activity.get("rank"), None)
        tier = clean_text(raw_activity.get("tier")).lower()
    if count is None:
        count = lookup["count"] if lookup else 0
    if rank is None and lookup:
        rank = lookup["rank"]
    if share is None:
        if lookup:
            share = lookup["share"]
        else:
            share = round(count * 100.0 / total, 1) if total else 0.0
    if count < 0:
        count = 0
    if share < 0:
        share = 0.0
    return {"name": name or nickname, "count": count, "share": share, "rank": rank, "tier": tier}


def _legacy_deep_profile(p):
    nickname = clean_text(p.get("nickname")) or clean_text(p.get("name"))
    if not nickname:
        return None
    quotes = []
    for q in as_list(p.get("evidence_quotes") or p.get("quotes")):
        nq = normalize_quote(q, nickname)
        if nq:
            quotes.append(nq)
    return {
        "nickname": nickname,
        "tier": "active",
        "oneLiner": field(p.get("one_line") or p.get("oneLiner")),
        "role": clip(field(p.get("role_in_group")), 90),
        "behavior": clip(field(p.get("personality")), 220),
        "impact": clip(field(p.get("relationships")), 220),
        "traits": [],
        "style": field(p.get("speaking_style")),
        "topics": text_items(p.get("topics_of_interest")),
        "quotes": quotes,
        "activity": None,
    }


def normalize_profiles(analysis, speaker_rows, stats):
    deep, low, missing = [], [], []
    total = stats.get("total") or 0
    raw = analysis.get("profiles")
    raw = raw if isinstance(raw, list) else []
    new_style = any(isinstance(p, dict) and any(k in p for k in ("tier", "oneLiner", "activity", "quotes")) for p in raw)

    legacy_deep = []
    if not new_style:
        for p in as_list(analysis.get("deep_profiles")):
            if not isinstance(p, dict):
                continue
            mapped = _legacy_deep_profile(p)
            if mapped:
                legacy_deep.append(mapped)
        deep_names = {p["nickname"] for p in legacy_deep}
        for p in legacy_deep:
            p["activity"] = _activity_for(p["nickname"], None, speaker_rows, total)
            deep.append(p)
        for p in raw:
            if not isinstance(p, dict):
                continue
            nickname = clean_text(p.get("nickname")) or clean_text(p.get("name"))
            if not nickname or nickname in deep_names:
                continue
            activity = _activity_for(nickname, {"count": p.get("message_count") if p.get("message_count") is not None else p.get("count")}, speaker_rows, total)
            low.append({"nickname": nickname, "tier": "light", "oneLiner": "", "activity": activity})
        return deep, low, missing

    seen = set()
    for p in raw:
        if not isinstance(p, dict):
            continue
        nickname = clean_text(p.get("nickname")) or clean_text(p.get("name"))
        if not nickname or nickname in seen:
            continue
        seen.add(nickname)
        tier_raw = clean_text(p.get("tier")).lower()
        if tier_raw not in ("core", "active", "light"):
            tier_raw = "active"
        evidence_status = clean_text(p.get("evidenceStatus") or p.get("profileStatus") or p.get("status")).lower()
        quotes = []
        for q in as_list(p.get("quotes")):
            nq = normalize_quote(q, nickname)
            if nq:
                quotes.append(nq)
        activity = _activity_for(nickname, p.get("activity"), speaker_rows, total)
        # 活跃成员进入了深度画像阶段，但模型失败/没有合格原话：这是“画像缺失”，不是“低参与”。
        # 必须单独呈现真实 tier 与 participation 事实，避免把发言很多的人折叠成低参与成员。
        if evidence_status == "deep_missing" or (tier_raw in ("core", "active") and len(quotes) == 0):
            missing.append({
                "nickname": nickname,
                "tier": tier_raw if tier_raw in ("core", "active") else "active",
                "evidenceStatus": "deep_missing",
                "oneLiner": field(p.get("oneLiner") if p.get("oneLiner") is not None else p.get("one_liner")),
                "statusNote": field(p.get("statusNote") or "深度画像缺失：本期模型未返回可用画像或可回查本人原话，仅保留客观参与记录，不贴标签，也不代表参与度低。"),
                "activity": activity,
            })
            continue
        is_light = (tier_raw == "light")

        if is_light:
            # Low participation / no first-person quote: objective facts only.
            low.append({
                "nickname": nickname,
                "tier": "light",
                "oneLiner": field(p.get("oneLiner") if p.get("oneLiner") is not None else p.get("one_liner")),
                "activity": activity,
            })
            continue

        deep.append({
            "nickname": nickname,
            "tier": tier_raw,
            "oneLiner": field(p.get("oneLiner") if p.get("oneLiner") is not None else p.get("one_liner")),
            "role": field(p.get("role")),
            "behavior": field(p.get("behavior")),
            "impact": field(p.get("impact")),
            "traits": text_items(p.get("traits")),
            "style": field(p.get("style")),
            "topics": text_items(p.get("topics")),
            "quotes": quotes,
            "activity": activity,
        })

    tier_rank = {"core": 0, "active": 1}
    deep.sort(key=lambda p: (tier_rank.get(p["tier"], 2), p["activity"].get("rank") if p["activity"].get("rank") else 10 ** 6, -p["activity"].get("count", 0), p["nickname"]))
    low.sort(key=lambda p: (p["activity"].get("rank") if p["activity"].get("rank") else 10 ** 6, -p["activity"].get("count", 0), p["nickname"]))
    missing.sort(key=lambda p: (p["activity"].get("rank") if p["activity"].get("rank") else 10 ** 6, -p["activity"].get("count", 0), p["nickname"]))
    return deep, low, missing


def build_media_types(clean, rows, analysis, stats):
    counts = {}
    src = clean.get("source") if isinstance(clean.get("source"), dict) else {}
    types = src.get("types") if isinstance(src.get("types"), dict) else None
    if types:
        for k, v in types.items():
            key = clean_text(k) or "other"
            n = int_or(v, 0) or 0
            if n > 0:
                counts[key] = counts.get(key, 0) + n
    if not counts and rows:
        agg = Counter(r["type"] for r in rows)
        counts = {k: int(v) for k, v in agg.items() if v > 0}
    if not counts:
        if isinstance(analysis.get("message_type_dist"), dict):
            for k, v in analysis["message_type_dist"].items():
                key = clean_text(k) or "other"
                n = int_or(v, 0) or 0
                if n > 0:
                    counts[key] = counts.get(key, 0) + n
        elif isinstance(analysis.get("media_distribution"), list):
            for item in analysis["media_distribution"]:
                if not isinstance(item, dict):
                    continue
                key = clean_text(item.get("type")) or clean_text(item.get("label")) or "other"
                n = int_or(item.get("count"), 0) or 0
                if n > 0:
                    counts[key] = counts.get(key, 0) + n
    total = sum(counts.values())
    order = {k: i for i, k in enumerate(TYPE_ORDER)}
    items = []
    for key, count in sorted(counts.items(), key=lambda kv: (order.get(kv[0], 99), -kv[1], kv[0])):
        label = TYPE_LABELS.get(key) or clip(key, 14)
        items.append({"key": key, "label": label, "count": count, "share": round(count * 100.0 / total, 1) if total else 0.0})
    return items


def collect_links(rows, stats):
    MAX_TITLES = 60
    MAX_URLS = 20
    link_total = 0
    seen_titles = set()
    titles = []
    urls = []
    seen_urls = set()
    for r in reversed(rows):
        if r["type"] == "link":
            raw_text = r["text"]
            if raw_text:
                link_total += 1
                title = raw_text
                if title.startswith("[链接]"):
                    title = title[len("[链接]"):].strip()
                title = clean_text(title)
                if title and title not in ("[链接]", "链接") and title.strip().lower() not in PLACEHOLDERS:
                    key = re.sub(r"\s+", "", title).casefold()
                    if key not in seen_titles:
                        seen_titles.add(key)
                        titles.append({"title": title, "speaker": r["speaker"], "time": disp_time(r["time"])})
        # real http(s) URLs present verbatim in any message text
        for m in URL_RE.finditer(r["text"]):
            url = m.group(0).rstrip(".,;:!?'\"")
            try:
                parts = urlsplit(url)
            except ValueError:
                continue
            if parts.scheme not in ("http", "https") or not parts.netloc:
                continue
            if url in seen_urls:
                continue
            seen_urls.add(url)
            if len(urls) < MAX_URLS:
                urls.append({"url": url, "host": parts.netloc, "speaker": r["speaker"], "time": disp_time(r["time"])})
    distinct = len(titles)
    kept = [{"title": clip(t["title"], 160), "speaker": t["speaker"], "time": t["time"]} for t in titles[:MAX_TITLES]]
    return {"title_items": kept, "title_total": link_total, "title_distinct": distinct, "direct_urls": urls}


def normalize_degraded(analysis):
    out = []
    seen = set()
    raw = analysis.get("degraded")
    for item in as_list(raw):
        if isinstance(item, dict):
            stage = clean_text(item.get("stage"))
            message = clean_text(item.get("message"))
        else:
            stage, message = "", clean_text(item)
        if not stage and not message:
            continue
        key = (stage, message)
        if key in seen:
            continue
        seen.add(key)
        out.append({"stage": stage, "message": message})
    return out


def build_model(clean, analysis):
    rows = normalize_messages(clean)
    stats = compute_stats(clean, analysis, rows)
    speaker_rows = build_speaker_rows(clean, rows, stats)
    gd = normalize_group_deep(analysis)
    modules = normalize_modules(analysis)
    recommendations = normalize_recommendations(analysis)
    deep_profiles, low_profiles, missing_profiles = normalize_profiles(analysis, speaker_rows, stats)
    media_types = build_media_types(clean, rows, analysis, stats)
    links = collect_links(rows, stats)
    degraded = normalize_degraded(analysis)

    group = clean.get("group") if isinstance(clean.get("group"), dict) else {}
    meta = analysis.get("meta") if isinstance(analysis.get("meta"), dict) else {}
    group_name = clean_text(group.get("name")) or clean_text(meta.get("group")) or "群聊"

    window = clean.get("window") if isinstance(clean.get("window"), dict) else {}
    w_from = clean_text(window.get("fromDate"))
    w_to = clean_text(window.get("toDate"))
    if w_from and w_to:
        window_text = f"{w_from} 至 {w_to}"
    elif w_from or w_to:
        window_text = w_from or w_to
    elif clean_text(window.get("label")):
        window_text = clean_text(window.get("label"))
    elif clean_text(meta.get("window")):
        window_text = clean_text(meta.get("window"))
    elif stats["firstTime"] and stats["lastTime"]:
        window_text = f"{stats['firstTime'][:10]} 至 {stats['lastTime'][:10]}"
    else:
        window_text = ""
    if not window_text:
        window_text = "窗口未标注"

    pc = analysis.get("presetContext") if isinstance(analysis.get("presetContext"), dict) else {}
    preset_name = clean_text(pc.get("name"))
    preset_role = clean_text(pc.get("role"))
    preset_purpose = clean_text(pc.get("purpose"))
    advice_focus = clean_text(pc.get("adviceFocus"))
    preset_legacy = False
    if not preset_name and not preset_role and not preset_purpose:
        preset_legacy = True
        preset_name = "群聊分析"
        preset_role = "群成员"
        preset_purpose = "回顾本期群聊的主要讨论、关注话题与成员参与情况。"
    else:
        preset_name = preset_name or "群聊分析"
        preset_role = preset_role or "群成员"

    model_info = analysis.get("model")
    if isinstance(model_info, dict):
        provider = clean_text(model_info.get("provider"))
        model_name = clean_text(model_info.get("model"))
        model_label = f"{provider} / {model_name}" if provider and model_name else (model_name or provider)
    else:
        model_label = clean_text(model_info) or clean_text(meta.get("model"))

    generated = _iso_local(analysis.get("generatedAt")) or _iso_local(meta.get("generated_at"))
    if not generated:
        generated = dt.datetime.now().strftime("%Y-%m-%d %H:%M")

    sample = analysis.get("sample") if isinstance(analysis.get("sample"), dict) else {}
    sample_norm = {
        "total": int_or(sample.get("total"), None),
        "analyzed": int_or(sample.get("analyzed"), None),
        "batches": int_or(sample.get("batches"), None),
        "batchSize": int_or(sample.get("batchSize"), None),
        "strategy": clean_text(sample.get("strategy")),
    }

    return {
        "group_name": group_name,
        "window_text": window_text,
        "stats": stats,
        "rows": rows,
        "speaker_rows": speaker_rows,
        "gd": gd,
        "modules": modules,
        "recommendations": recommendations,
        "deep_profiles": deep_profiles,
        "low_profiles": low_profiles,
        "missing_profiles": missing_profiles,
        "media_types": media_types,
        "links": links,
        "degraded": degraded,
        "preset": {"name": preset_name, "role": preset_role, "purpose": preset_purpose, "adviceFocus": advice_focus, "legacy": preset_legacy},
        "model_label": model_label,
        "generated": generated,
        "sample": sample_norm,
    }


# --------------------------------------------------------------------------
# inline SVG charts (pure data -> SVG, self-contained)
# --------------------------------------------------------------------------

def _nice_max(value):
    v = max(1, int(value or 0))
    return v


def svg_hours(hours, peak_hour):
    W, H = 760, 214
    L, R, T, B = 36, 10, 26, 34
    pw, ph = W - L - R, H - T - B
    base = T + ph
    vmax = _nice_max(max(hours) if hours else 0)
    slot = pw / 24.0
    bar_w = 16.0
    hours_total = sum(hours or [])
    out = [f'<svg class="chart-svg" data-wa-chart="hours" viewBox="0 0 {W} {H}" role="group" aria-label="24小时活跃时段柱状图；悬停或聚焦柱体查看详情" xmlns="http://www.w3.org/2000/svg">']
    out.append('<defs><linearGradient id="waHourPeak" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#a8471f"/><stop offset="1" stop-color="#dd9770"/></linearGradient>'
               '<linearGradient id="waHourBar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e2c2a9"/><stop offset="1" stop-color="#f0decd"/></linearGradient></defs>')
    for frac in (0, 0.5, 1):
        gy = base - frac * ph
        out.append(f'<line x1="{L}" y1="{gy:.1f}" x2="{W - R}" y2="{gy:.1f}" stroke="#eadfd2" stroke-width="1"/>')
        out.append(f'<text x="{L - 7}" y="{gy + 3.5:.1f}" text-anchor="end" font-size="10" fill="#93806d">{esc(fmt_int(round(vmax * frac)))}</text>')
    for i in range(24):
        v = hours[i] if i < len(hours) else 0
        cx = L + slot * (i + 0.5)
        is_peak = (peak_hour is not None and i == peak_hour and v > 0)
        share = (100.0 * v / hours_total) if hours_total else 0.0
        tip = f"{i:02d}:00–{i:02d}:59 · {fmt_int(v)} 条 · 占全天 {fmt_num(round(share, 1))}%" + (" · 高峰时段" if is_peak else "")
        tip_attr = f'class="wa-hit" data-wa-tip="{esc(tip)}" tabindex="0" role="img" aria-label="{esc(tip)}"'
        if v > 0:
            h = max(2.0, v / vmax * ph)
            x = cx - bar_w / 2.0
            y = base - h
            fill = "url(#waHourPeak)" if is_peak else "url(#waHourBar)"
            out.append(f'<rect x="{x:.1f}" y="{y:.1f}" width="{bar_w:.1f}" height="{h:.1f}" rx="4" fill="{fill}" {tip_attr}/>')
            if is_peak:
                out.append(f'<text x="{cx:.1f}" y="{y - 7:.1f}" text-anchor="middle" font-size="11" font-weight="700" fill="#8c3a1e">{esc(fmt_int(v))}</text>')
        else:
            # 零值也保留一个透明命中区，方便鼠标/键盘确认“这个时段没有消息”。
            out.append(f'<rect x="{cx - slot / 2:.1f}" y="{T}" width="{slot:.1f}" height="{ph:.1f}" fill="transparent" {tip_attr}/>')
        label_fill = "#8c3a1e" if is_peak else "#93806d"
        weight = ' font-weight="700"' if is_peak else ""
        out.append(f'<text x="{cx:.1f}" y="{base + 18}" text-anchor="middle" font-size="10" fill="{label_fill}"{weight}>{i:02d}</text>')
    out.append("</svg>")
    return "".join(out)


def svg_trend(trend, weekly=False):
    W, H = 360, 200
    L, R, T, B = 36, 16, 24, 32
    pw, ph = W - L - R, H - T - B
    base = T + ph
    n = len(trend)
    vmax = _nice_max(max(item["count"] for item in trend) if trend else 0)
    if n <= 1:
        xs = [L + pw / 2.0]
    else:
        xs = [L + pw * i / (n - 1) for i in range(n)]
    ys = [base - item["count"] / vmax * ph for item in trend]

    trend_total = sum(int_or(item.get("count"), 0) for item in trend)
    out = [f'<svg class="chart-svg" data-wa-chart="trend" viewBox="0 0 {W} {H}" role="group" aria-label="{"每周" if weekly else "每日"}消息量趋势图；悬停或聚焦数据点查看详情" xmlns="http://www.w3.org/2000/svg">']
    out.append('<defs><linearGradient id="waTrendArea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#c97852" stop-opacity="0.30"/><stop offset="1" stop-color="#c97852" stop-opacity="0.02"/></linearGradient></defs>')
    for frac in (0, 0.5, 1):
        gy = base - frac * ph
        out.append(f'<line x1="{L}" y1="{gy:.1f}" x2="{W - R}" y2="{gy:.1f}" stroke="#eadfd2" stroke-width="1"/>')
        out.append(f'<text x="{L - 7}" y="{gy + 3.5:.1f}" text-anchor="end" font-size="10" fill="#93806d">{esc(fmt_int(round(vmax * frac)))}</text>')
    if n > 0:
        area = f'M {xs[0]:.1f} {base:.1f} ' + " ".join(f'L {x:.1f} {y:.1f}' for x, y in zip(xs, ys)) + f' L {xs[-1]:.1f} {base:.1f} Z'
        out.append(f'<path d="{area}" fill="url(#waTrendArea)"/>')
        line = "M " + " L ".join(f'{x:.1f} {y:.1f}' for x, y in zip(xs, ys))
        out.append(f'<path d="{line}" fill="none" stroke="#b4532f" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round"/>')
        for i, (x, y) in enumerate(zip(xs, ys)):
            is_max = trend[i]["count"] == vmax
            out.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{3.6 if is_max else 2.9}" fill="{"#b4532f" if is_max else "#fffdf9"}" stroke="#b4532f" stroke-width="2"/>')
            count_i = int_or(trend[i].get("count"), 0)
            share_i = (100.0 * count_i / trend_total) if trend_total else 0.0
            tip_i = f"{trend[i]['label']} · {fmt_int(count_i)} 条 · 占图示 {fmt_num(round(share_i, 1))}%" + (" · 图示峰值" if is_max and count_i > 0 else "")
            # 小圆点额外叠加较大的透明命中区，鼠标不必精确压在 3px 圆点上。
            out.append(f'<circle class="wa-hit wa-hit-dot" cx="{x:.1f}" cy="{y:.1f}" r="10" fill="transparent" data-wa-tip="{esc(tip_i)}" tabindex="0" role="img" aria-label="{esc(tip_i)}"/>')
        if n <= 10:
            for i, (x, y) in enumerate(zip(xs, ys)):
                out.append(f'<text x="{x:.1f}" y="{y - 9:.1f}" text-anchor="middle" font-size="10.5" font-weight="600" fill="#4a382b">{esc(fmt_int(trend[i]["count"]))}</text>')
        else:
            mi = max(range(n), key=lambda i: trend[i]["count"])
            x, y = xs[mi], ys[mi]
            anchor = "start" if mi == 0 else ("end" if mi == n - 1 else "middle")
            dx = -2 if mi == 0 else (2 if mi == n - 1 else 0)
            out.append(f'<text x="{x + dx:.1f}" y="{y - 9:.1f}" text-anchor="{anchor}" font-size="10.5" font-weight="700" fill="#8c3a1e">{esc(fmt_int(trend[mi]["count"]))}</text>')
        if n <= 8:
            idxs = list(range(n))
        else:
            step = max(1, math.ceil(n / 6.0))
            idxs = sorted(set([0, n - 1] + list(range(0, n, step))))
        for i in idxs:
            out.append(f'<text x="{xs[i]:.1f}" y="{base + 19}" text-anchor="middle" font-size="10" fill="#93806d">{esc(trend[i]["label"])}</text>')
    out.append("</svg>")
    return "".join(out)


def svg_weekday(weekdays, peak_weekday):
    W, H = 360, 200
    L, R, T, B = 30, 10, 24, 32
    pw, ph = W - L - R, H - T - B
    base = T + ph
    vmax = _nice_max(max(weekdays) if weekdays else 0)
    slot = pw / 7.0
    bar_w = 24.0
    weekday_total = sum(weekdays or [])
    out = [f'<svg class="chart-svg" data-wa-chart="weekday" viewBox="0 0 {W} {H}" role="group" aria-label="一周各天消息量柱状图；悬停或聚焦柱体查看详情" xmlns="http://www.w3.org/2000/svg">']
    out.append('<defs><linearGradient id="waWeekPeak" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#a8471f"/><stop offset="1" stop-color="#dd9770"/></linearGradient>'
               '<linearGradient id="waWeekBar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e2c2a9"/><stop offset="1" stop-color="#f0decd"/></linearGradient></defs>')
    for frac in (0, 0.5, 1):
        gy = base - frac * ph
        out.append(f'<line x1="{L}" y1="{gy:.1f}" x2="{W - R}" y2="{gy:.1f}" stroke="#eadfd2" stroke-width="1"/>')
        out.append(f'<text x="{L - 6}" y="{gy + 3.5:.1f}" text-anchor="end" font-size="10" fill="#93806d">{esc(fmt_int(round(vmax * frac)))}</text>')
    for i in range(7):
        v = weekdays[i] if i < len(weekdays) else 0
        cx = L + slot * (i + 0.5)
        is_peak = (peak_weekday is not None and i == peak_weekday and v > 0)
        share = (100.0 * v / weekday_total) if weekday_total else 0.0
        tip = f"{WEEKDAYS[i]} · {fmt_int(v)} 条 · 占一周 {fmt_num(round(share, 1))}%" + (" · 最活跃日" if is_peak else "")
        tip_attr = f'class="wa-hit" data-wa-tip="{esc(tip)}" tabindex="0" role="img" aria-label="{esc(tip)}"'
        if v > 0:
            h = max(2.0, v / vmax * ph)
            x = cx - bar_w / 2.0
            y = base - h
            fill = "url(#waWeekPeak)" if is_peak else "url(#waWeekBar)"
            out.append(f'<rect x="{x:.1f}" y="{y:.1f}" width="{bar_w:.1f}" height="{h:.1f}" rx="5" fill="{fill}" {tip_attr}/>')
        else:
            out.append(f'<rect x="{cx - slot / 2:.1f}" y="{T}" width="{slot:.1f}" height="{ph:.1f}" fill="transparent" {tip_attr}/>')
        top_y = base - (v / vmax * ph if v > 0 else 0) - 6
        out.append(f'<text x="{cx:.1f}" y="{top_y:.1f}" text-anchor="middle" font-size="10" font-weight="{"700" if is_peak else "500"}" fill="{"#8c3a1e" if is_peak else "#6f5d4c"}">{esc(fmt_int(v))}</text>')
        out.append(f'<text x="{cx:.1f}" y="{base + 19}" text-anchor="middle" font-size="10.5" font-weight="{"700" if is_peak else "400"}" fill="{"#8c3a1e" if is_peak else "#93806d"}">{esc(WEEKDAYS[i])}</text>')
    out.append("</svg>")
    return "".join(out)


def svg_top_speakers(items):
    n = max(1, len(items))
    W = 760
    row_h = 30
    top = 8
    H = top + n * row_h + 6
    vmax = _nice_max(max((it["count"] for it in items), default=0))
    out = [f'<svg class="chart-svg" data-wa-chart="rank" viewBox="0 0 {W} {H}" role="group" aria-label="活跃成员发言占比横向条形图；悬停或聚焦某行查看详情" xmlns="http://www.w3.org/2000/svg">']
    out.append('<defs><linearGradient id="waRankHot" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#a8471f"/><stop offset="1" stop-color="#d98f66"/></linearGradient></defs>')
    for i, it in enumerate(items):
        cy = top + i * row_h
        mid = cy + 15
        rank_fill = "#b4532f" if i < 3 else "#a08c7a"
        name_weight = "700" if i < 3 else "500"
        rank_tip = f"第 {i + 1} 位 · {it['name']} · {fmt_int(it['count'])} 条 · 占全部 {fmt_share(it['share'])}"
        out.append(f'<g class="wa-rank-row" data-wa-tip="{esc(rank_tip)}" tabindex="0" role="img" aria-label="{esc(rank_tip)}">')
        out.append(f'<rect class="wa-row-bg" x="2" y="{cy + 1}" width="{W - 4}" height="{row_h - 2}" rx="8" fill="transparent"/>')
        out.append(f'<text x="8" y="{mid + 4}" font-size="10.5" font-weight="700" fill="{rank_fill}">{i + 1:02d}</text>')
        out.append(f'<text x="198" y="{mid + 4}" text-anchor="end" font-size="12" font-weight="{name_weight}" fill="#2a211b">{esc(clip(it["name"], 13))}</text>')
        out.append(f'<rect x="210" y="{cy + 8}" width="408" height="14" rx="7" fill="#f0e6d8"/>')
        if it["count"] > 0:
            bw = max(4.0, 408.0 * it["count"] / vmax)
            fill = "url(#waRankHot)" if i == 0 else ("#d18d63" if i < 3 else "#dbb292")
            out.append(f'<rect x="210" y="{cy + 8}" width="{bw:.1f}" height="14" rx="7" fill="{fill}"/>')
        out.append(f'<text x="628" y="{mid + 4}" font-size="11.5" fill="#4a382b">{esc(fmt_int(it["count"]))} 条 · {esc(fmt_share(it["share"]))}</text>')
        out.append('</g>')
    out.append("</svg>")
    return "".join(out)


# --------------------------------------------------------------------------
# HTML fragment renderers
# --------------------------------------------------------------------------

def _byline(speaker, time, name_class="who-name"):
    sp = esc(speaker) if speaker else ""
    tm = esc(disp_time(time)) if disp_time(time) else ""
    parts = []
    if sp:
        parts.append(f'<span class="{name_class}">{sp}</span>')
    if tm:
        parts.append(f'<span class="who-time">{tm}</span>')
    return '<span class="dot">·</span>'.join(parts)


def _search_href(title):
    return SEARCH_ENDPOINT + url_quote(clean_text(title), safe="")


def render_overview(model):
    st = model["stats"]
    gd = model["gd"]
    total = st["total"]
    hours = st["hours"]
    weekdays = st["weekdays"]
    trend = st["trend"]
    peak_hour = st["peakHour"]
    peak_weekday = st["peakWeekday"]
    hours_sum = sum(hours)
    wd_sum = sum(weekdays)

    if peak_hour is not None and hours[peak_hour] > 0:
        peak_hour_value = f"{peak_hour:02d}:00"
        peak_hour_sub = f"该小时 {fmt_int(hours[peak_hour])} 条"
    else:
        peak_hour_value, peak_hour_sub = "—", "暂无时段数据"
    if peak_weekday is not None and weekdays[peak_weekday] > 0:
        peak_wd_value = WEEKDAYS[peak_weekday]
        peak_wd_sub = f"当日 {fmt_int(weekdays[peak_weekday])} 条"
    else:
        peak_wd_value, peak_wd_sub = "—", "暂无星期数据"

    day_range = ""
    if st["firstTime"] and st["lastTime"]:
        a, b = _md(st["firstTime"]), _md(st["lastTime"])
        if a and b:
            day_range = f"{a} 至 {b}"
    day_sub = day_range or "有消息的自然日"

    kpis = [
        ("消息总量", fmt_int(total), "条", "窗口内全部消息"),
        ("日均消息", fmt_num(st["avgPerDay"]), "条 / 天", "有消息的自然日"),
        ("活跃天数", fmt_int(st["daysWithChat"]), "天", day_sub),
        ("参与成员", fmt_int(st["speakersTotal"]), "人", "发过言的成员"),
        ("高峰时段", peak_hour_value, "", peak_hour_sub),
        ("最活跃日", peak_wd_value, "", peak_wd_sub),
    ]
    kpi_html = ['<div class="kpi-grid">']
    kpi_targets = ["chart-hours", "chart-trend", "chart-trend", "chart-speakers", "chart-hours", "chart-weekday"]
    for idx, (label, value, unit, sub) in enumerate(kpis):
        unit_html = f'<span class="kpi-unit">{esc(unit)}</span>' if unit else ""
        target = kpi_targets[idx] if idx < len(kpi_targets) else ""
        jump_attr = f' data-wa-jump="{target}"' if target else ""
        kpi_html.append(f'<div class="kpi"{jump_attr}><div class="kpi-label">{esc(label)}</div><div class="kpi-value">{esc(value)}{unit_html}</div><div class="kpi-sub">{esc(sub)}</div></div>')
    kpi_html.append("</div>")

    charts = []
    if hours_sum > 0:
        note = f"峰值 {peak_hour:02d}:00 · {fmt_int(hours[peak_hour])} 条" if peak_hour is not None else ""
        charts.append(
            '<div class="chart-card wide" id="chart-hours"><div class="chart-head"><h3>24 小时活跃时段</h3><span class="chart-note">'
            + esc(note) + '</span></div><div class="chart-wrap">' + svg_hours(hours, peak_hour) + "</div></div>"
        )
    if trend:
        weekly = any(item["type"] == "week" for item in trend)
        title = "每周消息量趋势" if weekly else "每日消息量趋势"
        note = f"按周汇总 · {len(trend)} 周" if weekly else f"按日统计 · {len(trend)} 天"
        charts.append(
            '<div class="chart-card" id="chart-trend"><div class="chart-head"><h3>' + esc(title) + '</h3><span class="chart-note">'
            + esc(note) + '</span></div><div class="chart-wrap">' + svg_trend(trend, weekly) + "</div></div>"
        )
    if wd_sum > 0:
        note = f"最活跃 {WEEKDAYS[peak_weekday]} · {fmt_int(weekdays[peak_weekday])} 条" if peak_weekday is not None else ""
        charts.append(
            '<div class="chart-card" id="chart-weekday"><div class="chart-head"><h3>一周活跃分布</h3><span class="chart-note">'
            + esc(note) + '</span></div><div class="chart-wrap">' + svg_weekday(weekdays, peak_weekday) + "</div></div>"
        )
    top_items = st["topSpeakers"][:10] if st["topSpeakers"] else model["speaker_rows"][:10]
    if top_items:
        charts.append(
            '<div class="chart-card wide" id="chart-speakers"><div class="chart-head"><h3>活跃成员发言占比</h3><span class="chart-note">'
            + esc(f"发言条数前 {len(top_items)} 位 · 标注条数与占比") + '</span></div><div class="chart-wrap">'
            + svg_top_speakers(top_items) + "</div></div>"
        )

    # 先给读者一句结论和极短摘要，再让 KPI 与图表承担主要信息量（避免大段文字堆叠）。
    headline = clean_text(gd.get("headline"))
    if not headline:
        if peak_hour is not None and hours_sum:
            headline = f"本期共 {fmt_int(total)} 条消息，{peak_hour:02d}:00 前后最活跃"
            if peak_weekday is not None and wd_sum:
                headline += f"，{WEEKDAYS[peak_weekday]}讨论最集中。"
            else:
                headline += "。"
        else:
            headline = f"本期共 {fmt_int(total)} 条消息，{fmt_int(st['speakersTotal'])} 位成员参与。"
    summary = clean_text(gd.get("summary"))
    html_parts = [
        '<div class="overview-brief"><span class="overview-brief-tag">一句话结论</span>'
        f'<p class="overview-brief-text">{esc(headline)}</p>'
        + (f'<p class="overview-brief-sub">{esc(summary)}</p>' if summary else '')
        + '</div>'
    ]
    html_parts.append("".join(kpi_html))
    html_parts.append('<div class="charts-grid">' + "".join(charts) + "</div>")

    if gd["dynamics"]:
        html_parts.append(
            '<div class="insight"><span class="insight-label">讨论态势</span><p>' + esc(gd["dynamics"]) + "</p></div>"
        )
    html_parts.append(
        '<div class="overview-foot"><span>统计窗口：' + esc(model["window_text"]) + " · 按本地时间统计 · 共 "
        + esc(fmt_int(total)) + " 条消息</span><span>日均按有消息的自然日计算</span></div>"
    )
    return "".join(html_parts)


def render_threads(model):
    gd = model["gd"]
    if gd["failed"] or gd["skipped"]:
        note = "深度综述本次未完成，未生成可核对的讨论主线；以下仅保留原始统计与其他已完成的分析。"
        if gd["skipped"]:
            note = "本期按分析设置跳过群级深读，未生成讨论主线与金句。"
        return f'<div class="empty-state">{esc(note)}</div>'
    if not gd["threads"]:
        return '<div class="empty-state">本期未提炼出可核对的讨论主线。</div>'
    out = []
    for i, t in enumerate(gd["threads"], start=1):
        roles = []
        if t["proposer"] or t["leaders"] or t["proposer_inferred"] or t["leaders_inferred"]:
            prop_html = ""
            if t["proposer"]:
                badge = '<span class="badge inferred">由证据推断</span>' if t["proposer_inferred"] else ""
                prop_html = f'<span class="person proposer">{esc(t["proposer"])}</span>{badge}'
            elif t["proposer_inferred"]:
                prop_html = '<span class="badge inferred">由证据推断</span>'
            else:
                prop_html = '<span class="muted">未标注</span>'
            lead_html = ""
            if t["leaders"]:
                chips = "".join(f'<span class="person {"leader" if idx == 0 else "rest"}">{esc(name)}</span>' for idx, name in enumerate(t["leaders"]))
                if t["proposer"] and t["leaders"][0] == t["proposer"]:
                    chips = f'<span class="person leader">{esc(t["proposer"])}</span><span class="badge soft">提出者兼推动</span>' + "".join(
                        f'<span class="person rest">{esc(name)}</span>' for name in t["leaders"][1:]
                    )
                lead_badge = '<span class="badge inferred">推断</span>' if t["leaders_inferred"] else ""
                lead_html = f'<div class="role-people">{chips}{lead_badge}</div>'
            else:
                lead_html = '<span class="muted">未标注</span>'
            roles.append(f'<div class="role-box"><span class="role-label">提出者</span><div class="role-body">{prop_html}</div></div>')
            roles.append(f'<div class="role-box"><span class="role-label">主要推动</span><div class="role-body">{lead_html}</div></div>')

        evidence_html = ""
        if t["evidence"]:
            evs = []
            for ev in t["evidence"]:
                by = _byline(ev["speaker"], ev["time"])
                by_html = f'<div class="ev-by">{by}</div>' if by else ""
                evs.append(f'<div class="ev"><p class="ev-quote">“{esc(ev["quote"])}”</p>{by_html}</div>')
            evidence_html = '<div class="evidence"><div class="evidence-head">原话依据（逐字引用）</div>' + "".join(evs) + "</div>"

        stance_html = ""
        if t["stance"]:
            stance_html = f'<div class="stance"><span class="stance-tag">立场</span><p class="stance-text">{esc(t["stance"])}</p></div>'
        roles_html = f'<div class="thread-roles">{"".join(roles)}</div>' if roles else ""
        summary_html = f'<p class="thread-summary">{esc(t["summary"])}</p>' if t["summary"] else ""
        out.append(
            '<article class="thread-card">'
            f'<div class="thread-top"><span class="thread-idx">{i:02d}</span><h3 class="thread-title">{esc(t["title"])}</h3></div>'
            + roles_html + summary_html + stance_html + evidence_html + "</article>"
        )
    return "".join(out)


def render_quotes(model):
    quotes = model["gd"]["quotes"]
    if not quotes:
        return ""
    n = len(quotes)
    wall_class = "quote-wall one" if n == 1 else "quote-wall"
    out = [f'<div class="{wall_class}">']
    for i, q in enumerate(quotes):
        featured = (n >= 3 and i == 0)
        cls = "quote-card featured" if featured else "quote-card"
        foot_parts = []
        if q["speaker"]:
            foot_parts.append(f'<span class="quote-speaker">{esc(q["speaker"])}</span>')
        if q["time"]:
            foot_parts.append(f'<span class="quote-time">{esc(q["time"])}</span>')
        foot = f'<div class="quote-foot">{"".join(foot_parts)}</div>' if foot_parts else ""
        out.append(
            f'<article class="{cls}">'
            '<div class="quote-mark" aria-hidden="true">“</div>'
            f'<blockquote class="quote-text">{esc(q["text"])}</blockquote>'
            + foot
            + '<div class="quote-comment"><span class="comment-label">点评 · 为什么值得记住</span>'
            + f'<p>{esc(q["comment"])}</p></div></article>'
        )
    out.append("</div>")
    return "".join(out)


def render_modules(model):
    mods = model["modules"]
    if not mods:
        return ""
    out = []
    for m in mods:
        parts = [
            '<article class="module-card">',
            '<div class="module-head">'
            f'<span class="module-idx">专题 {m["index"]:02d}</span>'
            f'<h3 class="module-title">{esc(m["label"])}</h3></div>',
        ]
        findings = m["findings"]
        if m["failed"]:
            # 失败专题只给克制说明：不退回纯文字 content，也不展示可能缺失依据的 findings。
            parts.append('<div class="notice">该专题本次未完成分析，未生成可核对的结论。</div>')
            parts.append("</article>")
            out.append("".join(parts))
            continue
        if m["summary"]:
            parts.append(f'<p class="module-summary">{esc(m["summary"])}</p>')

        if findings:
            parts.append('<ol class="findings">')
            for idx, f in enumerate(findings, start=1):
                parts.append('<li class="finding">')
                if f["claim"]:
                    parts.append(f'<div class="finding-head"><span class="finding-tag">发现 {idx:02d}</span><p class="finding-claim">{esc(f["claim"])}</p></div>')
                else:
                    parts.append(f'<div class="finding-head"><span class="finding-tag">发现 {idx:02d}</span></div>')
                if f["evidence"]:
                    evs = []
                    for ev in f["evidence"]:
                        by = _byline(ev["speaker"], ev["time"], name_class="fe-name")
                        by_html = f'<span class="fe-by">{by}</span>' if by else ""
                        evs.append(f'<div class="finding-ev"><span class="fe-quote">“{esc(ev["quote"])}”</span>{by_html}</div>')
                    parts.append('<div class="finding-evidence">' + "".join(evs) + "</div>")
                if f["action"]:
                    parts.append(f'<div class="finding-action"><span class="action-label">可行动作</span><p class="action-text">{esc(f["action"])}</p></div>')
                parts.append("</li>")
            parts.append("</ol>")
        else:
            if m["evidenceDeduped"]:
                parts.append('<p class="module-note">本专题的证据引语已在其他板块使用并去重，仅保留上述概述，不再重复引用原文。</p>')
            elif not m["summary"]:
                parts.append('<div class="empty-state">本专题本次暂无可用内容。</div>')
        parts.append("</article>")
        out.append("".join(parts))
    return "".join(out)


def render_profiles(model):
    deep = model["deep_profiles"]
    low = model["low_profiles"]
    missing = model.get("missing_profiles") or []
    if not deep and not low and not missing:
        return '<div class="empty-state">本期暂无成员画像数据。</div>'
    out = []
    if deep:
        if low or missing:
            out.append('<p class="section-lead">仅展示有本人原话依据的记录：核心 / 活跃成员展开画像；画像缺失者单列客观记录，其余成员只保留客观参与数据，不做画像与标签。</p>')
        else:
            out.append('<p class="section-lead">仅展示有本人原话依据的记录：核心 / 活跃成员展开画像。</p>')
        out.append('<div class="profile-wall">')
        for p in deep:
            act = p["activity"]
            tier_label = "核心成员" if p["tier"] == "core" else "活跃成员"
            tier_cls = "core" if p["tier"] == "core" else "active"
            name = p["nickname"]
            initial = esc(name[:1]) if name else "·"
            act_parts = [f'发言 <b>{esc(fmt_int(act["count"]))}</b> 条', f'占比 <b>{esc(fmt_share(act["share"]))}</b>']
            if act.get("rank"):
                act_parts.append(f'发言榜第 <b>{esc(fmt_int(act["rank"]))}</b> 位')
            parts = [
                '<article class="profile-card">',
                '<div class="profile-top">'
                f'<div class="avatar" aria-hidden="true">{initial}</div>'
                '<div class="profile-id">'
                f'<div class="profile-name"><h3>{esc(name)}</h3><span class="tier {tier_cls}">{tier_label}</span></div>'
                f'<div class="profile-activity">{" · ".join(act_parts)}</div>'
                '</div></div>',
            ]
            if p.get("oneLiner"):
                parts.append(f'<p class="profile-oneliner">{esc(p["oneLiner"])}</p>')
            facts = []
            for label, key in (("角色定位", "role"), ("行为特征", "behavior"), ("影响作用", "impact")):
                if p.get(key):
                    facts.append(f'<div class="fact"><span class="fact-label">{label}</span><span class="fact-text">{esc(p[key])}</span></div>')
            if p.get("style"):
                facts.append(f'<div class="tag-row"><span class="fact-label">表达风格</span><span class="chips"><span class="chip style">{esc(p["style"])}</span></span></div>')
            if p.get("traits"):
                chips = "".join(f'<span class="chip trait">{esc(x)}</span>' for x in p["traits"])
                facts.append(f'<div class="tag-row"><span class="fact-label">性格特质</span><span class="chips">{chips}</span></div>')
            if p.get("topics"):
                chips = "".join(f'<span class="chip topic">{esc(x)}</span>' for x in p["topics"])
                facts.append(f'<div class="tag-row"><span class="fact-label">关注话题</span><span class="chips">{chips}</span></div>')
            if facts:
                parts.append('<div class="profile-facts">' + "".join(facts) + "</div>")
            if p.get("quotes"):
                qs = []
                for q in p["quotes"][:2]:
                    by = _byline(q["speaker"] or name, q["time"])
                    by_html = f"<cite>{by}</cite>" if by else ""
                    qs.append(f'<blockquote class="pq"><p>“{esc(q["text"])}”</p>{by_html}</blockquote>')
                parts.append('<div class="profile-quotes"><div class="pq-head">本人原话</div>' + "".join(qs) + "</div>")
            parts.append("</article>")
            out.append("".join(parts))
        out.append("</div>")
    elif low or missing:
        out.append('<p class="section-lead">本期暂无同时满足“核心 / 活跃且有本人原话”的深度画像；相关人员仅展示客观参与记录。</p>')

    if missing:
        mitems = []
        for p in missing:
            act = p["activity"]
            stat_bits = [f'发言 {fmt_int(act["count"])} 条', f'占 {fmt_share(act["share"])}']
            if act.get("rank"):
                stat_bits.append(f'第 {fmt_int(act["rank"])} 位')
            note = p.get("statusNote") or "本期模型未返回可用画像，仅保留客观参与记录，不代表参与度低。"
            mitems.append(
                '<div class="low-item missing-item"><div class="low-head">'
                f'<span class="low-name">{esc(p["nickname"])}</span>'
                f'<span class="tier missing">画像暂缺</span>'
                f'<span class="low-stat">{esc(" · ".join(stat_bits))}</span></div>'
                f'<div class="low-desc">{esc(p["oneLiner"]) if p.get("oneLiner") else esc(note)}</div>'
                + (f'<div class="missing-hint">{esc(note)}</div>' if p.get("oneLiner") and p.get("oneLiner") != note else "")
                + '</div>'
            )
        out.append(
            '<div class="profile-missing" role="note"><div class="missing-head">'
            f'<b>深度画像暂缺 · 仅客观参与记录（{len(missing)} 人）</b>'
            '<span>这些成员已达到本期的活跃门槛；画像缺失不等于低参与，也不据此贴任何标签。</span></div>'
            + '<div class="low-grid">' + "".join(mitems) + '</div></div>'
        )

    if low:
        items = []
        for p in low:
            act = p["activity"]
            stat_bits = [f'发言 {fmt_int(act["count"])} 条', f'占 {fmt_share(act["share"])}']
            if act.get("rank"):
                stat_bits.append(f'第 {fmt_int(act["rank"])} 位')
            desc = f'<div class="low-desc">{esc(p["oneLiner"])}</div>' if p.get("oneLiner") else ""
            items.append(
                '<div class="low-item"><div class="low-head">'
                f'<span class="low-name">{esc(p["nickname"])}</span>'
                f'<span class="low-stat">{esc(" · ".join(stat_bits))}</span></div>{desc}</div>'
            )
        out.append(
            '<details class="fold low-details"><summary><span class="fold-label">其他成员 · 客观参与记录（'
            + str(len(low))
            + ' 人）</span><span class="fold-hint">点击展开 / 收起</span></summary>'
            + '<div class="fold-body"><p class="low-note">仅列昵称与客观活跃数据：这些成员未进入本期深度画像范围（发言未达门槛或超出画像名额），因此不展示性格、角色等标签。</p>'
            + '<div class="low-grid">' + "".join(items) + "</div></div></details>"
        )
    return "".join(out)


def render_recommendations(model):
    recs = model.get("recommendations") or []
    if not recs:
        return ""
    out = ['<div class="recommendation-list">']
    for rec in recs:
        ev_html = ""
        if rec["evidence"]:
            blocks = []
            for ev in rec["evidence"]:
                by = _byline(ev["speaker"], ev["time"], name_class="rec-ev-name")
                by_html = f'<div class="rec-ev-by">{by}</div>' if by else ""
                blocks.append(f'<div class="rec-ev"><span class="rec-ev-quote">“{esc(ev["quote"])}”</span>{by_html}</div>')
            ev_html = '<div class="rec-evidence"><div class="rec-sub-label">原话依据</div>' + "".join(blocks) + "</div>"
        actions = "".join(
            f'<li><span class="rec-step-no">{n:02d}</span><span class="rec-step-text">{esc(a)}</span></li>'
            for n, a in enumerate(rec["actions"], start=1)
        )
        out.append(
            f'<article class="recommendation-card priority-{rec["priority"]}">'
            '<div class="rec-head">'
            f'<span class="rec-priority">{esc(rec["priorityLabel"])}</span>'
            f'<span class="rec-index">建议 {rec["index"]:02d}</span>'
            f'<h3 class="rec-title">{esc(rec["title"])}</h3></div>'
            '<div class="rec-why">'
            f'<div class="rec-block"><div class="rec-sub-label">针对的现象</div><p>{esc(rec["phenomenon"])}</p></div>'
            f'<div class="rec-block"><div class="rec-sub-label">依据</div><p>{esc(rec["basis"])}</p></div>'
            '</div>'
            f'<div class="rec-actions-wrap"><div class="rec-sub-label">具体怎么做</div><ol class="rec-actions">{actions}</ol></div>'
            + ev_html +
            f'<div class="rec-success"><span class="rec-success-label">怎么判断有效</span><p>{esc(rec["success"])}</p></div>'
            '</article>'
        )
    out.append("</div>")
    return "".join(out)


def render_speakers(model):
    rows = model["speaker_rows"]
    if not rows:
        return ""
    total_msgs = sum(r["count"] for r in rows)
    max_count = max(r["count"] for r in rows) or 1
    top1 = rows[0]["share"] if rows else 0
    top3 = round(sum(r["count"] for r in rows[:3]) * 100.0 / total_msgs, 1) if total_msgs else 0.0
    top5 = round(sum(r["count"] for r in rows[:5]) * 100.0 / total_msgs, 1) if total_msgs else 0.0
    note = f"发言集中于头部：前 3 位成员贡献 {fmt_share(top3)}，前 5 位贡献 {fmt_share(top5)}。"
    out = [
        '<div class="speaker-card">',
        f'<p class="speaker-note">{esc(note)}</p>',
        '<div class="speaker-list">',
    ]
    for r in rows:
        pct = r["count"] / max_count * 100.0
        hot = " hot" if r["rank"] <= 3 else ""
        rank_cls = "sp-rank top" if r["rank"] <= 3 else "sp-rank"
        fill_cls = "sp-fill hot" if r["rank"] <= 3 else "sp-fill"
        out.append(
            '<div class="speaker-row">'
            f'<span class="{rank_cls}">{r["rank"]:02d}</span>'
            '<div class="sp-main"><div class="sp-head">'
            f'<span class="sp-name">{esc(r["name"])}</span>'
            f'<span class="sp-val">{esc(fmt_int(r["count"]))} 条 · {esc(fmt_share(r["share"]))}</span>'
            '</div><div class="sp-bar">'
            f'<span class="{fill_cls}" style="width:{pct:.2f}%"></span>'
            '</div></div></div>'
        )
    out.append("</div></div>")
    return "".join(out)


def render_media_and_links(model):
    media = model["media_types"]
    links = model["links"]
    focus = model["gd"]["linkFocus"]
    has_titles = bool(links["title_items"])
    has_urls = bool(links["direct_urls"])
    if not media and not focus and not has_titles and not has_urls and not links["title_total"]:
        return ""
    out = []
    if media:
        tiles = []
        for it in media:
            tiles.append(
                f'<div class="media-tile"><span class="media-name">{esc(it["label"])}</span>'
                f'<span class="media-num">{esc(fmt_int(it["count"]))}<span class="media-share">{esc(fmt_share(it["share"]))}</span></span></div>'
            )
        out.append(
            '<div class="media-card"><div class="sub-head"><h3 class="sub-title">消息类型构成</h3>'
            f'<span class="sub-note">共 {esc(fmt_int(sum(m["count"] for m in media)))} 条 · 按消息类型统计</span></div>'
            '<div class="media-grid">' + "".join(tiles) + "</div></div>"
        )

    link_parts = []
    if links["title_total"]:
        note = f"共 {fmt_int(links['title_total'])} 条链接消息 · 去重后 {fmt_int(links['title_distinct'])} 个标题"
    else:
        note = "本期消息中未采集到链接消息"
    link_parts.append(
        '<div class="sub-head"><h3 class="sub-title">链接关注与热点</h3>'
        f'<span class="sub-note">{esc(note)}</span></div>'
    )
    if focus:
        for item in focus:
            parts = ['<div class="focus-item">', f'<div class="focus-topic">{esc(item["topic"])}</div>']
            if item["summary"]:
                parts.append(f'<p class="focus-summary">{esc(item["summary"])}</p>')
            if item["links"]:
                anchors = []
                for l in item["links"][:8]:
                    href = _search_href(l["title"])
                    title_attr = "原始链接未随导出保留，点击搜索标题"
                    meta = ""
                    by = _byline(l.get("speaker", ""), l.get("time", ""))
                    if by:
                        meta = f'<span class="focus-by">{by}</span>'
                    anchors.append(
                        f'<a class="search-link" href="{esc(href)}" target="_blank" rel="noopener noreferrer" title="{esc(title_attr)}">'
                        f'<span class="sl-text">{esc(l["title"])}</span><span class="sl-tag">搜索</span></a>{meta}'
                    )
                parts.append('<div class="focus-links">' + "".join(anchors) + "</div>")
            parts.append("</div>")
            link_parts.append("".join(parts))
    else:
        link_parts.append('<div class="empty-state compact">本期未形成可核对的链接热点观察。</div>')

    if has_urls:
        urls_html = []
        for u in links["direct_urls"]:
            by = _byline(u["speaker"], u["time"])
            by_html = f'<span class="url-meta">{by}</span>' if by else ""
            urls_html.append(
                '<li><a class="url-link" href="' + esc(u["url"]) + '" target="_blank" rel="noopener noreferrer" title="'
                + esc(u["url"]) + '">' + esc(u["host"]) + "</a>" + by_html + "</li>"
            )
        link_parts.append(
            '<div class="url-block"><div class="url-head">正文中出现的网址</div><ul class="url-list">'
            + "".join(urls_html) + "</ul></div>"
        )

    if has_titles:
        shown = len(links["title_items"])
        distinct = links["title_distinct"]
        label = f"链接标题清单（去重后 {fmt_int(shown)} 条）" if shown == distinct else f"链接标题清单（去重后共 {fmt_int(distinct)} 条，展示最近 {fmt_int(shown)} 条）"
        kept_note = "清单按最近出现优先排列，最多展示 60 条。"
        if links["title_total"] > shown:
            kept_note = f"原始链接消息 {fmt_int(links['title_total'])} 条，去重并截取最近 {fmt_int(shown)} 条；原始链接未随导出保留，点击标题将在新标签页搜索该标题（不是原始网址）。"
        else:
            kept_note = "原始链接未随导出保留，点击标题将在新标签页搜索该标题（不是原始网址）；清单按最近出现优先排列，最多展示 60 条。"
        rows_html = []
        for item in links["title_items"]:
            href = _search_href(item["title"])
            meta = _byline(item["speaker"], item["time"])
            meta_html = f'<div class="link-meta">{meta}</div>' if meta else ""
            rows_html.append(
                '<li><a class="search-link list-link" href="' + esc(href) + '" target="_blank" rel="noopener noreferrer" title="原始链接未随导出保留，点击搜索标题">'
                f'<span class="sl-text">{esc(item["title"])}</span><span class="sl-tag">搜索</span></a>{meta_html}</li>'
            )
        link_parts.append(
            '<details class="fold link-details"><summary><span class="fold-label">' + esc(label)
            + '</span><span class="fold-hint">点击展开 / 收起</span></summary>'
            + '<div class="fold-body"><p class="link-footnote">' + esc(kept_note) + '</p><ol class="link-list">'
            + "".join(rows_html) + "</ol></div></details>"
        )

    out.append('<div class="link-card">' + "".join(link_parts) + "</div>")
    return "".join(out)


def render_degraded(model):
    deg = model["degraded"]
    if not deg:
        return ""
    items = []
    for d in deg:
        stage = f'<span class="deg-stage">{esc(d["stage"])}</span>' if d["stage"] else ""
        items.append(f'<li class="deg-item">{stage}{esc(d["message"])}</li>')
    return (
        '<details class="fold deg-details"><summary><span class="fold-label">生成说明 / 未完成项（'
        + str(len(deg)) + ' 项）</span><span class="fold-hint">点击展开 / 收起</span></summary>'
        + '<div class="fold-body"><p class="deg-intro">以下环节在本次生成中未完成或被降级，相关板块仅保留已完成内容；未编造缺失结果。</p>'
        + '<ul class="deg-list">' + "".join(items) + "</ul></div></details>"
    )


# --------------------------------------------------------------------------
# top level render
# --------------------------------------------------------------------------

def _nav_html(sections):
    links = []
    for sid, num, title in sections:
        links.append(f'<a href="#{sid}"><b>{num}</b>{esc(title)}</a>')
    return "".join(links)


def render_report(clean, analysis, template_text):
    if not isinstance(clean, dict):
        raise ReportError("clean 数据顶层必须是对象。", code="invalid_clean")
    if not isinstance(analysis, dict):
        raise ReportError("分析结果顶层必须是对象。", code="invalid_analysis")
    model = build_model(clean, analysis)
    st = model["stats"]
    gd = model["gd"]
    total = st["total"]

    sections_html = []
    nav_sections = []

    def add_section(sid, num, title, body, aside="", in_nav=True):
        aside_html = f'<span class="sec-aside">{esc(aside)}</span>' if aside else ""
        # 章节号按实际展示顺序自动连续编号，折叠/隐藏空章节后不会留缺号。
        shown_no = f"{len(sections_html) + 1:02d}"
        sections_html.append(
            f'<section class="section" id="{sid}"><div class="section-head">'
            f'<span class="sec-no">{shown_no}</span><h2 class="sec-title">{esc(title)}</h2>{aside_html}</div>'
            f'{body}</section>'
        )
        if in_nav:
            nav_sections.append((sid, shown_no, title))

    # 01 core overview
    add_section(
        "sec-overview", "01", "核心综述",
        render_overview(model),
        f"{fmt_int(total)} 条消息 · {fmt_int(st['speakersTotal'])} 人参与",
    )

    # 02 discussion threads
    thread_body = render_threads(model)
    thread_count = len(gd["threads"]) if not (gd["failed"] or gd["skipped"]) else 0
    add_section(
        "sec-threads", "02", "讨论主线", thread_body,
        f"{thread_count} 条可核对主线" if thread_count else "",
        in_nav=thread_count > 0,
    )

    # 03 gold quotes (hidden entirely if no qualified comment-bearing quotes)
    quote_html = render_quotes(model)
    if gd["quotes"]:
        add_section("sec-quotes", "03", "金句墙", quote_html, f"{len(gd['quotes'])} 条 · 附点评")

    # 04 modules
    mods = model["modules"]
    mod_html = render_modules(model)
    if mods:
        ok_count = len([m for m in mods if not m["failed"]])
        aside = f"{len(mods)} 个专题" + (f" · {ok_count} 个已完成" if ok_count != len(mods) else "")
        add_section("sec-modules", "04", "专题观察", mod_html or '<div class="empty-state">本期暂无专题观察。</div>', aside, in_nav=bool(mod_html))

    # 05 profiles
    deep = model["deep_profiles"]
    low = model["low_profiles"]
    missing = model.get("missing_profiles") or []
    prof_html = render_profiles(model)
    deep_cnt, low_cnt, miss_cnt = len(deep), len(low), len(missing)
    if deep_cnt or low_cnt or miss_cnt:
        aside_bits = []
        if deep_cnt:
            aside_bits.append(f"含本人原话的画像 {deep_cnt} 人")
        if miss_cnt:
            aside_bits.append(f"画像暂缺 {miss_cnt} 人")
        if low_cnt:
            aside_bits.append(f"其他成员客观记录 {low_cnt} 人")
        add_section("sec-profiles", "05", "成员画像", prof_html, " · ".join(aside_bits))

    # 06 speakers leaderboard
    spk_html = render_speakers(model)
    if spk_html:
        add_section("sec-speakers", "06", "发言榜", spk_html, f"{len(model['speaker_rows'])} 位成员 · 按发言条数排序")

    # 07 media & links
    media_html = render_media_and_links(model)
    if media_html:
        aside = f"{len(model['media_types'])} 类消息" if model["media_types"] else ""
        if model["links"]["title_total"]:
            aside = (aside + " · " if aside else "") + f"{fmt_int(model['links']['title_total'])} 条链接消息"
        add_section("sec-media", "07", "媒体与链接", media_html, aside)

    # 专业建议：置于正文末尾，面向该报告角色与目的的行动清单。建议缺席不伪造填充。
    recs = model.get("recommendations") or []
    if recs:
        rec_focus = model["preset"].get("adviceFocus") or ""
        focus_html = (
            '<div class="rec-focus"><span class="rec-focus-label">本报告的建议重点</span>'
            f'<p>{esc(rec_focus)}</p></div>'
        ) if rec_focus else ""
        add_section(
            "sec-recommendations", "08", "专业建议",
            focus_html + render_recommendations(model),
            f"{len(recs)} 条 · 面向{model['preset']['role']} · 按优先级排序",
        )

    # hero header pieces
    preset = model["preset"]
    page_title = f"{model['group_name']} · {preset['name']}报告"
    hero_window = esc(model["window_text"])
    preset_name = esc(preset["name"])
    preset_role = esc(preset["role"])
    preset_purpose = esc(preset["purpose"])
    hero_headline = esc(gd["headline"])
    hero_summary = esc(gd["summary"])
    summary_badge = '<span class="badge inferred on-dark">由标题 / 首条主线补全</span>' if gd.get("summary_inferred") and not gd["failed"] and not gd["skipped"] else ""

    meta_pills = []
    smp = model["sample"]
    if smp["analyzed"] is not None and smp["total"] is not None:
        meta_pills.append(f"样本 {fmt_int(smp['analyzed'])} / {fmt_int(smp['total'])} 条")
    elif smp["analyzed"] is not None:
        meta_pills.append(f"样本 {fmt_int(smp['analyzed'])} 条")
    if model["model_label"]:
        meta_pills.append(f"模型 {model['model_label']}")
    if model["generated"]:
        meta_pills.append(f"生成于 {model['generated']}")
    hero_meta = "".join(f'<span class="meta-pill">{esc(p)}</span>' for p in meta_pills)

    nav_html = _nav_html(nav_sections)

    footer_bits = []
    footer_bits.append(f"生成于 {model['generated']}")
    if model["model_label"]:
        footer_bits.append(f"模型 {model['model_label']}")
    footer_bits.append(f"统计窗口 {model['window_text']}")
    footer_bits.append(f"共 {fmt_int(total)} 条消息")
    footer_meta = " · ".join(esc(b) for b in footer_bits)
    footer_note_parts = ["本报告由群聊记录自动分析生成，仅供群内回顾参考。"]
    if smp["strategy"]:
        footer_note_parts.append(f"抽样策略：{smp['strategy']}")
    footer_note = esc(" ".join(footer_note_parts))

    degraded_html = render_degraded(model)

    mapping = {
        "PAGE_TITLE": esc(page_title),
        "HERO_WINDOW": hero_window,
        "PRESET_NAME": preset_name,
        "PRESET_PURPOSE": preset_purpose,
        "PRESET_ROLE": preset_role,
        "HERO_HEADLINE": hero_headline,
        "HERO_SUMMARY": hero_summary,
        "HERO_SUMMARY_BADGE": summary_badge,
        "HERO_META": hero_meta,
        "NAV": nav_html,
        "REPORT_BODY": "".join(sections_html),
        "FOOTER_META": footer_meta,
        "FOOTER_NOTE": footer_note,
        "DEGRADED_DETAILS": degraded_html,
        # 内嵌数据与可见正文使用同一套模块过滤，内部质检资料不随报告泄露。
        "ANALYSIS_JSON": safe_json_embed(
            {**analysis, "modules": [m for m in as_list(analysis.get("modules")) if not _is_internal_module(m)]}
        ),
    }

    def _sub(match):
        name = match.group(1)
        if name not in mapping:
            raise ReportError(f"模板包含未知占位符：{{{{{name}}}}}", code="template_placeholder")
        return mapping[name]

    # 未闭合占位符只在模板层校验：正文/引语/昵称里的字面 "{{" 属用户内容，
    # 转义后原样展示，不能因此误判为模板错误。
    template_residual = PLACEHOLDER_RE.sub("", template_text)
    if "{{" in template_residual:
        idx = template_residual.find("{{")
        raise ReportError(f"模板存在未闭合或无法识别的占位符片段：{template_residual[idx:idx + 40]!r}", code="template_placeholder")
    html_text = PLACEHOLDER_RE.sub(_sub, template_text)
    # 报告只允许模板自带的白名单脚本：唯一的内联 JSON 数据块，以及可选的
    # 同文档渐进增强脚本（无 src、无网络请求）。用户正文不能注入任何脚本标签。
    script_opens = re.findall(r"<script\b[^>]*>", template_text, flags=re.I)
    allowed_data_tag = '<script type="application/json" id="analysis-data">'
    allowed_ui_tag = '<script id="wa-interactions">'
    if script_opens.count(allowed_data_tag) != 1:
        raise ReportError("模板必须包含唯一的内联 JSON 数据块。", code="template_invalid")
    for tag in script_opens:
        if tag not in (allowed_data_tag, allowed_ui_tag):
            raise ReportError("模板包含不在白名单内的脚本标签。", code="template_invalid")
    if script_opens.count(allowed_ui_tag) > 1:
        raise ReportError("模板的交互脚本标签重复。", code="template_invalid")
    if template_text.lower().count("</script>") != template_text.lower().count("<script"):
        raise ReportError("模板脚本标签未成对闭合。", code="template_invalid")

    metrics = {
        "messages": total,
        "speakers": len(model["speaker_rows"]) or st["speakersTotal"],
        "profiles": len(deep) + len(low),
        "threads": thread_count,
        "quotes": len(gd["quotes"]),
        "links": model["links"]["title_total"],
        "voice": int_or(next((m["count"] for m in model["media_types"] if m["key"] == "voice"), 0), 0),
        "modules": len(mods),
        "deepProfiles": len(deep),
        "lightProfiles": len(low),
        "linksListed": len(model["links"]["title_items"]),
        "degraded": len(model["degraded"]),
    }
    stats = {
        "ok": True,
        "version": REPORT_VERSION,
        "title": page_title,
        "metrics": metrics,
        "degraded": len(model["degraded"]),
        "linksListed": len(model["links"]["title_items"]),
        "linksTotal": model["links"]["title_total"],
        "sections": [s[0] for s in nav_sections],
    }
    return html_text, stats


def _reconfig_stdio():
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def _load_json(path, label, missing_code, invalid_code):
    p = Path(path)
    if not p.is_file():
        raise ReportError(f"找不到{label}文件：{p}", code=missing_code)
    try:
        raw = p.read_bytes()
    except OSError as exc:
        raise ReportError(f"无法读取{label}文件：{p}（{exc}）", code=missing_code)
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ReportError(f"{label}文件不是有效的 UTF-8：{exc}", code=invalid_code)
    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        raise ReportError(f"{label}文件不是有效 JSON：{exc}", code=invalid_code)


def _write_report(out_path, html_text):
    data = html_text.encode("utf-8-sig")
    if not data.startswith(b"\xef\xbb\xbf"):
        raise ReportError("报告编码缺少 UTF-8 BOM。", code="bom_missing")
    out = Path(out_path)
    try:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(data)
    except OSError as exc:
        raise ReportError(f"无法写入报告文件：{out}（{exc}）", code="write_failed")
    written = out.read_bytes()
    if written[:3] != b"\xef\xbb\xbf" or len(written) != len(data):
        raise ReportError("报告写入后校验失败（BOM 或长度不一致）。", code="write_failed")
    return data


def _emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main(argv=None):
    _reconfig_stdio()
    default_template = Path(__file__).resolve().parent / "template_report.html"
    parser = argparse.ArgumentParser(
        description="把 clean.json 与 wa-analysis/v1 分析结果渲染为单文件 HTML 报告（UTF-8 BOM）。",
    )
    parser.add_argument("--clean", required=True, help="clean.json 路径")
    parser.add_argument("--analysis", required=True, help="分析 result.json 路径（document.analysis 或顶层 analysis）")
    parser.add_argument("--out", required=True, help="输出 report.html 路径")
    parser.add_argument("--template", default=str(default_template), help="模板 HTML 路径（默认同目录 template_report.html）")
    args = parser.parse_args(argv)

    started = time.perf_counter()
    try:
        clean = _load_json(args.clean, " clean 数据", "clean_not_found", "clean_invalid_json")
        analysis = _load_json(args.analysis, "分析结果", "analysis_not_found", "analysis_invalid_json")
        if isinstance(analysis, dict) and "analysis" in analysis and isinstance(analysis.get("analysis"), dict) and "schema" not in analysis:
            analysis = analysis["analysis"]
        template_path = Path(args.template)
        if not template_path.is_file():
            raise ReportError(f"找不到模板文件：{template_path}", code="template_not_found")
        try:
            template_text = template_path.read_bytes().decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise ReportError(f"模板不是有效的 UTF-8：{exc}", code="template_invalid")
        except OSError as exc:
            raise ReportError(f"无法读取模板文件：{template_path}（{exc}）", code="template_not_found")

        html_text, stats = render_report(clean, analysis, template_text)
        data = _write_report(args.out, html_text)
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 1)
        result = {
            "ok": True,
            "version": stats["version"],
            "out": str(Path(args.out)),
            "bytes": len(data),
            "bom": data[:3] == b"\xef\xbb\xbf",
            "embedded": "analysis",
            "metrics": stats["metrics"],
            "degraded": stats["degraded"],
            "linksListed": stats["linksListed"],
            "linksTotal": stats["linksTotal"],
            "sections": stats["sections"],
            "elapsedMs": elapsed_ms,
        }
        _emit(result)
        return 0
    except ReportError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        _emit({"ok": False, "error": {"code": exc.code, "message": str(exc)}})
        return 1
    except Exception as exc:  # pragma: no cover - defensive
        message = f"{type(exc).__name__}: {exc}"
        print(f"错误：{message}", file=sys.stderr)
        _emit({"ok": False, "error": {"code": "internal_error", "message": message}})
        return 1


if __name__ == "__main__":
    sys.exit(main())
