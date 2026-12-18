# -*- coding: utf-8 -*-
"""wechat-analysis 数据层：weflow-cli 导出微信群聊 → 命名合规 → 清洗 → clean.json。

由 weflow venv 的 python 运行（需要 sqlcipher3 读 contact.db，只读）。
用法：
  python fetch_data.py --group <群ID或群名> --out <工作目录>
      [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--label 最近7天]
      [--overrides <json文件或内联json>] [--self-label 我]
      [--weflow-cli <cli.cjs路径>] [--config-dir <目录>] [--config <config.json>]
产出（均在 <out> 下）：
  clean.json / name_map.tsv / forbidden_terms.json / result.json / raw/<room>_messages.json
stdout 最后一行输出与 result.json 相同的一行 JSON。
"""
from __future__ import annotations

import argparse
import html as _html
import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime, time as _dtime
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

SCHEMA = "wa-clean/v1"

TYPE_ORDER = ["text", "quote", "image", "sticker", "link", "video", "file", "app", "chatlog", "voice", "other"]
TYPE_BY_LOCALTYPE = {
    1: "text", 244813135921: "quote", 3: "image", 47: "sticker", 21474836529: "link", 43: "video",
    25769803825: "file", 219043332145: "app", 81604378673: "chatlog", 34: "voice",
    266287972401: "app", 49: "app",
    # 以下为实测长历史里出现的其他 localType（具体语义未完全确认，统一走“other”保留文本）
    17179869233: "link", 141733920817: "other", 34359738417: "other", 8594229559345: "other",
    48: "other", 270582939697: "other", 42: "other", 292057776177: "other", 395136991281: "other",
    154618822705: "other", 12884901937: "other", 4294967345: "other", 352187318321: "other",
    214748364849: "other", 515396075569: "other", 73014444081: "other",
}
SYSTEM_LOCALTYPE = 10000
PLACEHOLDERS = (
    "当前版本不支持展示该内容，请升级至最新版本。",
    "当前微信版本不支持展示该内容，请升级至最新版本。",
    "当前版本不支持展示该内容,请升级至最新版本。",
    "当前微信版本不支持展示该内容,请升级至最新版本。",
    "Your current version does not support this content. Update t…",
    "Your current WeChat version does not support this content. U…",
    "Your current version does not support this content. Update to the latest version to view it.",
    "Your current WeChat version does not support this content. Update to the latest version to view it.",
)
# parsedContent 被 weflow 截断到 64 字符时英文占位会带省略号，用正则兜底整句去掉
PLACEHOLDER_REGEXES = (
    re.compile(r"Your current (?:WeChat )?version does not support this content\.?\s*(?:Update[^。\n]*)?(?:…|\.\.\.)?", re.I),
)
PROTECTED_LABELS = ("图片", "表情", "视频", "文件", "链接", "聊天记录", "引用", "应用消息", "语音", "位置", "名片", "转账", "红包", "动画表情")
EMOTICON_TAGS = {"旺柴", "旺财", "捂脸", "生病", "破涕为笑", "强", "呲牙", "苦涩", "裂开", "Emm", "奸笑", "让我看看", "社会社会", "炸弹", "微笑", "撇嘴", "色", "发呆", "得意", "流泪", "害羞", "闭嘴", "睡", "大哭", "尴尬", "发怒", "调皮", "惊讶", "难过", "酷", "冷汗", "抓狂", "吐", "偷笑", "愉快", "白眼", "傲慢", "饥饿", "困", "惊恐", "流汗", "憨笑", "大兵", "奋斗", "咒骂", "疑问", "嘘", "晕", "折磨", "衰", "骷髅", "敲打", "再见", "擦汗", "抠鼻", "鼓掌", "糗大了", "坏笑", "左哼哼", "右哼哼", "哈欠", "鄙视", "委屈", "快哭了", "阴险", "亲亲", "吓", "可怜", "菜刀", "西瓜", "啤酒", "咖啡", "猪头", "玫瑰", "凋谢", "嘴唇", "爱心", "心碎", "蛋糕", "闪电", "刀", "足球", "瓢虫", "便便", "月亮", "太阳", "礼物", "拥抱", "弱", "握手", "胜利", "抱拳", "勾引", "拳头", "差劲", "爱你", "NO", "OK", "爱情", "飞吻", "跳跳", "发抖", "怄火", "转圈", "磕头", "回头", "跳绳", "投降", "激动", "乱舞", "献吻", "左太极", "右太极", "吃瓜", "狗头", "叹气", "失望", "无语", "哇", "皱眉", "加油", "天啊", "打脸", "哇哦", "翻白眼", "666", "赞", "踩", "敬礼", "强壮", "握拳", "笑脸", "黑脸", "苦瓜"}


class FetchError(Exception):
    def __init__(self, code, message, **extra):
        super().__init__(message)
        self.code = code
        self.message = message
        self.extra = extra


def short_text(s, n=220):
    t = re.sub(r"\s+", " ", str(s or "")).strip()
    return t if len(t) <= n else t[: n - 1] + "…"


def write_json(path, obj):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def extract_json_obj(text):
    if not text:
        return None
    t = text.strip().lstrip("\ufeff")
    try:
        v = json.loads(t)
        if isinstance(v, dict):
            return v
    except Exception:
        pass
    for line in reversed(t.splitlines()):
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            try:
                v = json.loads(line)
                if isinstance(v, dict):
                    return v
            except Exception:
                pass
    i, j = t.find("{"), t.rfind("}")
    if 0 <= i < j:
        try:
            v = json.loads(t[i : j + 1])
            if isinstance(v, dict):
                return v
        except Exception:
            pass
    return None


def is_send_true(rec):
    v = rec.get("isSend")
    if v is True:
        return True
    if isinstance(v, (int, float)) and not isinstance(v, bool) and int(v) == 1:
        return True
    if isinstance(v, str) and v.strip().lower() in ("1", "true", "yes"):
        return True
    return False


def norm_name(s):
    return re.sub(r"[\s\u3000_\-·.。,，!！?？~～'\"“”‘’()（）\[\]【】]+", "", str(s or "")).casefold()


def norm_ws(t):
    t = t.replace("\u2005", " ").replace("\u00a0", " ").replace("\u3000", " ")
    t = re.sub(r"[ \t]+", " ", t)
    t = re.sub(r" *\n *", "\n", t)
    t = re.sub(r"\n{3,}", "\n\n", t)
    return t.strip()


# ---------------------------- weflow 配置 / 只读 contact.db ----------------------------

def _npm_global_root():
    """尽力探测 npm 全局安装根目录；失败返回空列表（不致命）。"""
    roots = []
    for cmd in ("npm.cmd", "npm"):
        try:
            out = subprocess.run(
                [cmd, "root", "-g"], capture_output=True, text=True,
                timeout=15, shell=(os.name == "nt"),
            )
            line = (out.stdout or "").strip().splitlines()
            if line and Path(line[-1].strip()).is_dir():
                roots.append(Path(line[-1].strip()))
                break
        except Exception:
            continue
    return roots


def _cli_candidates():
    """跨平台枚举 weflow-cli 的可能安装位置（本机优先，环境无关）。"""
    cands = []
    # 1) 显式参数 / 环境变量优先，由调用方在 raw 中处理；这里给出自动探测路径。
    # 2) npm 全局根（Windows/macOS/Linux 通用）。
    for root in _npm_global_root():
        cands.append(root / "weflow-cli" / "cli.cjs")
    # 3) 常见 npm 全局目录兜底。
    appdata = os.environ.get("APPDATA")
    if appdata:
        cands.append(Path(appdata) / "npm" / "node_modules" / "weflow-cli" / "cli.cjs")
    for base in (Path.home() / ".npm-global", Path("/usr/local/lib/node_modules"),
                 Path("/usr/lib/node_modules")):
        cands.append(base / "weflow-cli" / "cli.cjs")
    return cands


def resolve_cli(arg, node_arg=None):
    raw = arg or os.environ.get("WEFLOW_CLI_PATH")
    tried = []

    def _check(p0):
        """给定文件或目录，返回可用的 cli.cjs（解析后），否则 None。"""
        p0 = Path(p0)
        cands = [p0 / "cli.cjs", p0 / "bin" / "cli.cjs"] if p0.is_dir() else [p0]
        for c in cands:
            tried.append(str(c))
            if c.is_file():
                return c.resolve()
        return None

    cli = None
    if raw:
        cli = _check(raw)
    if cli is None:
        for cand in _cli_candidates():
            cli = _check(cand)
            if cli is not None:
                break
    if cli is None:
        raise FetchError(
            "weflow_cli_missing",
            "未找到 weflow-cli。请确认已安装 weflow-cli（`npm i -g weflow-cli`），"
            "或在设置中填写 cli.cjs 的正确路径。（已尝试：" + ", ".join(tried[:6]) + "）",
        )

    node_raw = node_arg or os.environ.get("WEFLOW_NODE")
    node = Path(node_raw) if node_raw and Path(node_raw).is_file() else None
    if node is None and shutil.which("node"):
        node = Path(shutil.which("node"))
    if node is None:
        raise FetchError("weflow_cli_missing", "未找到 Node.js 运行环境（node）。请安装 Node.js 或在设置中检查路径。")
    scripts_dir = cli.parent / "scripts"
    if not (scripts_dir / "nt_common.py").is_file() or not (scripts_dir / "nt_decrypt.py").is_file():
        raise FetchError("weflow_cli_missing", f"weflow-cli 安装不完整：缺少 scripts 目录（{scripts_dir}）。请重新安装 weflow-cli。")
    return cli, node, scripts_dir


def load_config(config_path=None, config_dir=None):
    if config_path:
        p = Path(config_path)
    elif config_dir:
        p = Path(config_dir) / "config.json"
    elif os.environ.get("WEFLOW_CONFIG_PATH"):
        p = Path(os.environ["WEFLOW_CONFIG_PATH"])
    elif os.environ.get("WEFLOW_CONFIG_DIR"):
        p = Path(os.environ["WEFLOW_CONFIG_DIR"]) / "config.json"
    else:
        p = Path.home() / ".weflow-cli" / "config.json"
    if not p.is_file():
        raise FetchError("db_read_failed", f"未找到 weflow 配置文件（{p}）。请先完成 weflow-cli 初始化并登录微信。")
    try:
        cfg = json.loads(p.read_text(encoding="utf-8-sig"))
    except Exception:
        raise FetchError("db_read_failed", f"weflow 配置文件格式无效（{p}），请重新初始化 weflow-cli。")
    if not isinstance(cfg, dict):
        raise FetchError("db_read_failed", f"weflow 配置文件格式无效（{p}），请重新初始化 weflow-cli。")
    return cfg


def load_contact_db(cfg, scripts_dir):
    """只读打开 contact.db，返回 (contacts, room_names)。异常转 db_read_failed，不打印密钥。"""
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        import nt_common
        import nt_decrypt
        import _utils
    except Exception as e:
        raise FetchError("db_read_failed", f"无法加载 weflow-cli 的数据库读取组件：{short_text(type(e).__name__)}。")
    db = cfg.get("contactDbPath") or ""
    if not db or not os.path.isfile(str(db)):
        raise FetchError("db_read_failed", f"未找到微信联系人数据库 contact.db（{db or '配置缺少 contactDbPath'}）。请确认微信数据目录与 weflow 配置有效。")
    try:
        ck = _utils.decrypt_lock(cfg.get("contactKey", "") or "") if cfg.get("contactKey") else ""
        cs = _utils.decrypt_lock(cfg.get("contactSalt", "") or "") if cfg.get("contactSalt") else ""
        key_hex, salt_hex = nt_common.derive_database_key(str(db), ck, cs, "")
    except Exception:
        raise FetchError("db_read_failed", "解析微信联系人数据库密钥失败。请重新运行 weflow-cli 配置，或确认本机微信已登录。")
    if not key_hex or not salt_hex:
        raise FetchError("db_read_failed", "缺少微信联系人数据库密钥。请先完成 weflow-cli 初始化，或确认本机微信已登录。")
    conn = None
    try:
        conn, cur = nt_decrypt.connect_readonly(str(db), "x'" + str(key_hex) + str(salt_hex) + "'")
        cur.execute("SELECT username, remark, nick_name, alias FROM contact")
        contacts = {}
        for u, r, n, a in cur.fetchall():
            if u:
                contacts[str(u)] = {"remark": str(r or "").strip(), "nick": str(n or "").strip(), "alias": str(a or "").strip()}
        cur.execute("SELECT username, nick_name FROM contact WHERE username LIKE '%@chatroom'")
        rooms = {}
        for u, n in cur.fetchall():
            if u:
                rooms[str(u)] = str(n or "").strip()
        return contacts, rooms
    except FetchError:
        raise
    except Exception as e:
        raise FetchError("db_read_failed", f"读取微信联系人数据库失败（仅只读访问）：{short_text(type(e).__name__)}。请确认数据库未被占用且配置有效。")
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def make_self_matcher(cfg_wxid):
    full = str(cfg_wxid or "").strip()
    base = re.sub(r"_[0-9a-fA-F]{4}$", "", full) if full else ""

    def is_self(sid):
        if not sid:
            return False
        return sid == full or (bool(base) and (sid == base or base.startswith(sid + "_")))

    return is_self


def infer_self_label(raw, contacts, cs_map, is_self):
    """调用方未显式提供有效昵称时，从微信本地数据推断本人昵称。

    来源优先级仿 choose_name，且全部来自微信数据，不使用任何平台账号名、不编造：
      (a) cs_map[self_sid] —— 群成员资料里的「群内显示名」；
      (b) contacts[self_sid]['nick'] —— 微信昵称；
      (c) contacts[self_sid]['alias'] —— 微信号 alias；
      (d) 本人消息的 senderDisplay —— 原始数据里的展示名兜底。
    self_sid 由 make_self_matcher(cfg['wxid']) 与 isSend 共同判定（与 build_clean 一致）。
    任何候选若为空、占位/垃圾显示名、wxid 或字面「我」都跳过；全部找不到返回 ""，
    由调用方保留「我」兜底。
    """
    contacts = contacts or {}
    cs_map = cs_map or {}
    self_sids, self_displays = [], []
    for rec in raw or []:
        if not isinstance(rec, dict):
            continue
        sid = str(rec.get("senderUsername") or "").strip()
        if not (is_self(sid) or is_send_true(rec)):
            continue
        if sid and sid not in self_sids:
            self_sids.append(sid)
        disp = str(rec.get("senderDisplay") or "").strip()
        if disp and disp not in self_displays:
            self_displays.append(disp)
    # cs_map 中也可能收录了本人 userName（build_clean 同样按 is_self 扫描它）。
    for s in cs_map:
        if is_self(s) and s not in self_sids:
            self_sids.append(s)

    def usable(v):
        v = str(v or "").strip()
        if not v or v == "我" or junk_display(v):
            return False
        if re.match(r"^wxid_", v, re.I):
            return False
        return True

    # (a) 群内显示名 → (b) 微信昵称 → (c) alias → (d) 本人 senderDisplay。
    for sid in self_sids:
        d = str(cs_map.get(sid) or "").strip()
        if usable(d):
            return d
    for sid in self_sids:
        n = str((contacts.get(sid) or {}).get("nick") or "").strip()
        if usable(n):
            return n
    for sid in self_sids:
        a = str((contacts.get(sid) or {}).get("alias") or "").strip()
        if usable(a):
            return a
    for d in self_displays:
        if usable(d):
            return d
    return ""


# ---------------------------- weflow-cli 调用 ----------------------------

def run_cli(cli, node, args, timeout, fail_code, what):
    cmd = [str(node), str(cli)] + [str(a) for a in args]
    env = os.environ.copy()
    env.setdefault("PYTHONIOENCODING", "utf-8")
    env.setdefault("PYTHONUTF8", "1")
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=timeout, env=env, cwd=str(cli.parent))
    except FileNotFoundError:
        raise FetchError("weflow_cli_missing", "未找到 Node.js 或 weflow-cli，无法读取微信数据。请在设置中检查路径。")
    except subprocess.TimeoutExpired:
        raise FetchError(fail_code, f"{what}超时（超过 {timeout} 秒）。请确认微信客户端已登录后重试。")
    except OSError as e:
        raise FetchError("weflow_cli_missing", f"无法启动 weflow-cli：{short_text(type(e).__name__)}。请在设置中检查路径。")
    out = p.stdout.decode("utf-8", "replace") if isinstance(p.stdout, (bytes, bytearray)) else str(p.stdout or "")
    err = p.stderr.decode("utf-8", "replace") if isinstance(p.stderr, (bytes, bytearray)) else str(p.stderr or "")
    return p.returncode, out, err


def fetch_sessions(cli, node, timeout=120):
    try:
        # 实测 sessions 的 -n 仅接受 1-1000（超过会 INVALID_ARGUMENT），这里取 1000。
        rc, out, err = run_cli(cli, node, ["sessions", "-n", "1000", "--json"], timeout, "export_failed", "读取会话列表")
        if rc != 0:
            return []
        obj = extract_json_obj(out)
        if not obj:
            return []
        arr = obj.get("sessions") or obj.get("data") or []
        return arr if isinstance(arr, list) else []
    except FetchError:
        return []


def fetch_contact_schema(cli, node, room_id, timeout=180):
    """读取群成员群昵称；失败返回 {}（回退到微信昵称/别名/尾号）。"""
    try:
        rc, out, err = run_cli(cli, node, ["contact-schema", "--room", room_id, "--json"], timeout, "export_failed", "读取群昵称")
        if rc != 0:
            return {}
        obj = extract_json_obj(out)
        if not obj:
            return {}
        rooms = obj.get("rooms") or []
        picked = None
        for r in rooms:
            if isinstance(r, dict) and (r.get("username") == room_id or len(rooms) == 1):
                picked = r
                break
        if not picked:
            return {}
        m = {}
        for mem in picked.get("members") or []:
            if isinstance(mem, dict):
                u = str(mem.get("userName") or "").strip()
                d = mem.get("displayName")
                if u:
                    m[u] = str(d).strip() if isinstance(d, str) else ""
        return m
    except FetchError:
        return {}


def export_messages(cli, node, room_id, raw_dir, timeout=300, limit=110000, from_date=None, to_date=None):
    # 实测 weflow-cli 的 export：--limit 0（默认全量）以及过大的 limit（>=120000）会返回 EXPORT_FAILED「未找到消息」；
    # 显式 --limit 110000 可拿到 11 万条（约 43MB）。--from/--to 下推到导出可显著提速。
    raw_dir.mkdir(parents=True, exist_ok=True)
    cmd = ["export", room_id, "json", "--non-interactive", "--contract", "raw", "--limit", str(int(limit or 110000)), "-o", str(raw_dir), "--json"]
    if from_date:
        cmd += ["--from", str(from_date)]
    if to_date:
        cmd += ["--to", str(to_date)]
    rc, out, err = run_cli(cli, node, cmd, timeout, "export_failed", "导出聊天记录")
    obj = extract_json_obj(out)
    if rc != 0 or (obj is not None and obj.get("success") is False):
        detail = ""
        if obj:
            e = obj.get("error")
            if isinstance(e, dict):
                detail = str(e.get("message") or e.get("code") or "")
            elif e:
                detail = str(e)
            detail = detail or str(obj.get("message") or "")
        if not detail:
            detail = err.strip() or out.strip()
        raise FetchError("export_failed", f"weflow 导出聊天记录失败：{short_text(detail) or '未返回错误信息'}")
    p = None
    if obj:
        for k in ("path", "outputPath", "file", "filePath"):
            if isinstance(obj.get(k), str):
                p = obj.get(k)
                break
    cand = Path(p) if p and Path(p).is_file() else None
    if cand is None:
        files = [f for f in raw_dir.glob("*_messages.json") if f.is_file()]
        if not files:
            files = [f for f in raw_dir.glob("*.json") if f.is_file()]
        if files:
            cand = max(files, key=lambda x: x.stat().st_mtime)
    if cand is None:
        raise FetchError("export_failed", "weflow 导出未生成可用的聊天记录文件，请确认该群有本地聊天记录并重试。")
    target = raw_dir / (re.sub(r"[^A-Za-z0-9_.@-]", "_", room_id) + "_messages.json")
    try:
        if cand.resolve() != target.resolve():
            shutil.copyfile(cand, target)
    except Exception as e:
        raise FetchError("export_failed", f"保存原始导出文件失败：{short_text(type(e).__name__)}。请检查输出目录是否可写。")
    return target


def load_raw_messages(raw_path):
    try:
        obj = json.loads(Path(raw_path).read_text(encoding="utf-8-sig"))
    except Exception as e:
        raise FetchError("export_failed", f"weflow 导出的聊天记录文件无法解析：{short_text(type(e).__name__)}。")
    if isinstance(obj, dict):
        for k in ("messages", "data", "list"):
            v = obj.get(k)
            if isinstance(v, dict):
                v = v.get("messages")
            if isinstance(v, list):
                obj = v
                break
    if not isinstance(obj, list):
        raise FetchError("export_failed", "weflow 导出的聊天记录格式无法识别（不是消息列表）。")
    return [r for r in obj if isinstance(r, dict)]


# ---------------------------- 群解析 ----------------------------

def choose_room_name(room_id, room_names, sessions_map):
    n = (room_names.get(room_id) or "").strip()
    if n and "@chatroom" not in n:
        return n
    n2 = (sessions_map.get(room_id) or "").strip()
    if n2 and "@chatroom" not in n2:
        return n2
    return n or n2 or room_id


def resolve_group(query, rooms_from_db, sessions, contacts):
    q = str(query or "").strip()
    if not q:
        raise FetchError("bad_args", "参数错误：--group 不能为空，请填写群名称或群 ID（形如 123456@chatroom）。")
    sessions_map = {}
    for s in sessions or []:
        if isinstance(s, dict):
            u = str(s.get("username") or "").strip()
            dn = str(s.get("displayName") or "").strip()
            if u and u.endswith("@chatroom"):
                sessions_map[u] = dn
    if "@chatroom" in q:
        rid = q.strip()
        for cand_id in (rid, rid.lower()):
            if cand_id in rooms_from_db or cand_id in sessions_map or cand_id in contacts:
                real_id = cand_id
                if cand_id not in rooms_from_db and cand_id not in sessions_map:
                    for k in list(rooms_from_db.keys()) + list(sessions_map.keys()):
                        if k.lower() == cand_id:
                            real_id = k
                            break
                return real_id, choose_room_name(real_id, rooms_from_db, sessions_map)
        raise FetchError("group_not_found", f"未找到群 ID 为「{q}」的群聊。请确认群 ID 是否正确，或改用群名称搜索。")
    cands = {}
    for rid, nick in (rooms_from_db or {}).items():
        nm = (nick or "").strip() or sessions_map.get(rid, "")
        if rid.endswith("@chatroom"):
            cands[rid] = nm
    for rid, dn in sessions_map.items():
        if rid not in cands or not cands[rid]:
            if dn:
                cands[rid] = dn
    nq = norm_name(q)
    if not nq:
        raise FetchError("bad_args", "参数错误：群名称不能只包含空白或标点。")
    exact = [rid for rid, nm in cands.items() if nm and (norm_name(nm) == nq or nm.strip() == q)]
    if len(exact) == 1:
        return exact[0], choose_room_name(exact[0], rooms_from_db, sessions_map)
    if len(exact) > 1:
        items = [{"id": rid, "name": choose_room_name(rid, rooms_from_db, sessions_map)} for rid in exact]
        listing = "、".join(f"「{it['name']}」（{it['id']}）" for it in items)
        raise FetchError("group_ambiguous", f"找到多个名为「{q}」的群：{listing}。请改用完整群名或群 ID。", candidates=items)
    sub = [rid for rid, nm in cands.items() if nm and nq in norm_name(nm)]
    if len(sub) == 1:
        return sub[0], choose_room_name(sub[0], rooms_from_db, sessions_map)
    if len(sub) > 1:
        items = [{"id": rid, "name": choose_room_name(rid, rooms_from_db, sessions_map)} for rid in sub]
        items.sort(key=lambda x: x["name"])
        listing = "、".join(f"「{it['name']}」（{it['id']}）" for it in items[:12])
        more = "" if len(items) <= 12 else f" 等共 {len(items)} 个"
        raise FetchError("group_ambiguous", f"找到多个与「{q}」匹配的群：{listing}{more}。请改用完整群名或群 ID。", candidates=items)
    raise FetchError("group_not_found", f"未找到名称包含「{q}」的群聊。请确认群名称是否正确，或改用群 ID（形如 123456@chatroom）。")


# ---------------------------- 命名合规 ----------------------------

def split_remark_tokens(remark):
    r = str(remark or "").strip()
    out = []
    if not r:
        return out
    out.append(r)
    core = re.sub(r"^[Ww]_", "", r)
    for part in re.split(r"[_\s\u3000]+", core):
        p = part.strip(" -–—|｜/\\、,，;；:：()（）[]【】")
        if len(p) >= 2 and p not in out:
            out.append(p)
    return out


def junk_display(s):
    t = (s or "").strip()
    if not t:
        return True
    if re.match(r"^wxid_", t, re.I):
        return True
    if re.fullmatch(r"[\d\s\-+()（）]+", t):
        return True
    for w in ("[邀请]", "[链接]", "邀请你加入", "微信用户", "微信团队", "系统消息", "该用户已注销", "已注销", "已重置", "当前版本不支持", "拍了拍", "撤回了一条消息", "点击查看"):
        if w in t:
            return True
    if t.startswith("[") or (t.startswith("【") and "邀请" in t):
        return True
    if "\n" in t or "\t" in t:
        return True
    return False


def looks_like_remark(s, remark, remark_tokens):
    t = (s or "").strip()
    if not t:
        return True
    if not remark:
        return False
    nt, nr = norm_name(t), norm_name(remark)
    if nt == nr:
        return True
    if re.match(r"^[Ww]_", t):
        return True
    if remark in t or (len(nt) >= 3 and nt in nr):
        return True
    for tok in remark_tokens:
        if tok == remark:
            continue
        ntok = norm_name(tok)
        if len(ntok) >= 2 and ntok in nt:
            return True
    return False


def base_tier(sid, info, cs_map, remark, remark_tokens):
    cs = str(cs_map.get(sid) or "").strip()
    if cs and not junk_display(cs) and not looks_like_remark(cs, remark, remark_tokens):
        return "group_nick"
    nick = info.get("nick", "")
    if nick and not junk_display(nick) and nick != remark and norm_name(nick) != norm_name(remark) and not re.match(r"^[Ww]_", nick):
        return "wechat_nick"
    alias = info.get("alias", "")
    if alias and not junk_display(alias) and alias != remark and norm_name(alias) != norm_name(remark):
        return "alias"
    return "wxid_tail"


def match_override(info, overrides):
    remark = info.get("remark", "")
    raw_disps = info.get("raw", set())
    for ov in overrides:
        f, t = ov.get("from", ""), ov.get("to", "")
        if not f or not t:
            continue
        if remark and (f == remark or norm_name(f) == norm_name(remark)):
            return t
        for d in raw_disps:
            if d and (f == d or norm_name(f) == norm_name(d)):
                return t
    return None


def choose_name(sid, info, cs_map, overrides, self_label):
    remark, nick, alias = info.get("remark", ""), info.get("nick", ""), info.get("alias", "")
    remark_tokens = split_remark_tokens(remark)
    tier = base_tier(sid, info, cs_map, remark, remark_tokens)
    ov = match_override(info, overrides)
    if ov:
        name, src, ovr = ov, tier, True
    else:
        cs = str(cs_map.get(sid) or "").strip()
        if cs and not junk_display(cs) and not looks_like_remark(cs, remark, remark_tokens):
            name, src, ovr = cs, "group_nick", False
        elif nick and not junk_display(nick) and nick != remark and norm_name(nick) != norm_name(remark) and not re.match(r"^[Ww]_", nick):
            name, src, ovr = nick, "wechat_nick", False
        elif alias and not junk_display(alias) and alias != remark and norm_name(alias) != norm_name(remark):
            name, src, ovr = alias, "alias", False
        else:
            tail = sid[-4:] if len(sid) >= 4 else sid
            name, src, ovr = ("群友·" + tail if tail else "群友·系统"), "wxid_tail", False
    name = re.sub(r"\s+", " ", name).strip()
    if not name or name == self_label or re.match(r"^wxid_", name, re.I):
        tail = sid[-4:] if len(sid) >= 4 else sid
        name, src = "群友·" + (tail or "未知"), "wxid_tail"
    return name, src, ovr


W_PATTERN = re.compile(r"(?<![A-Za-z0-9_])W_(?:[A-Za-z0-9\u4e00-\u9fff-]+_){1,3}[A-Za-z0-9\u4e00-\u9fff-]+")


def apply_replacements(text, repl_sorted):
    if not text:
        return text
    t = text
    for tok, to in repl_sorted:
        if tok in t:
            t = t.replace(tok, to)
    return W_PATTERN.sub("群友", t)


def build_name_rules(infos, names_by_sid, self_tokens, self_label, group_name, overrides):
    """禁用词 = 备注全文 + 备注可识别片段 + 像备注/实名的原始 senderDisplay + 本人被污染的显示名 + 覆盖项 from。
    任何被合规显示名（含群名、本人文案）包含的 token 不进禁用词，避免误报。"""
    protected = [p for p in ([self_label, group_name] + list(names_by_sid.values())) if p]
    prot_norms = [norm_name(p) for p in protected]

    def is_protected(tok):
        nt = norm_name(tok)
        if not nt:
            return True
        for p, pn in zip(protected, prot_norms):
            if tok in p or (pn and nt in pn):
                return True
        return False

    forbid, repl = [], {}

    def add(tok, to):
        tok = str(tok or "").strip()
        if len(tok) < 2 or len(norm_name(tok)) < 2 or not to or is_protected(tok):
            return
        if tok not in repl:
            repl[tok] = to
        if tok not in forbid:
            forbid.append(tok)

    for sid, name in names_by_sid.items():
        info = infos.get(sid)
        if not info:
            continue
        remark = info.get("remark", "")
        r_tokens = split_remark_tokens(remark)
        if remark:
            for tok in r_tokens:
                add(tok, name)
        for d in info.get("raw", set()):
            d = (d or "").strip()
            if not d or d == name:
                continue
            remark_like = bool(remark) and (d == remark or d in remark or remark in d or any(len(t) >= 2 and t in d for t in r_tokens))
            if remark_like or re.match(r"^[Ww]_", d) or re.match(r"^[Ww]_.*_.+", d):
                add(d, name)
    for tok in self_tokens:
        add(tok, self_label)
    for ov in overrides:
        f, t = ov.get("from", "").strip(), ov.get("to", "").strip()
        if len(f) >= 2 and t:
            repl[f] = t
            if not is_protected(f) and f not in forbid:
                forbid.append(f)
    return sorted(forbid, key=lambda x: (-len(x), x)), sorted(repl.items(), key=lambda kv: (-len(kv[0]), kv[0]))


# ---------------------------- 正文清洗 ----------------------------

XML_TAG_RE = re.compile(r"""</?[A-Za-z][A-Za-z0-9:_-]*(?:\s+[A-Za-z_:][\w:.-]*\s*=\s*(?:"[^"]*"|'[^']*'))*\s*/?>""")
EMOJI_BRACKET_RE = re.compile(r"\[([^\[\]\n]{1,12})\]")
HEX_RUN_RE = re.compile(r"(?<![A-Za-z0-9])[0-9a-fA-F]{24,}(?![A-Za-z0-9])")
# 点分连接的 JWT（eyJ...eyJ...sig）或任意三段 base64url；以及单段 40+ base64 串
JWT_RUN_RE = re.compile(r"(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])")
B64_RUN_RE = re.compile(r"(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_-]{40,}={0,2}(?![A-Za-z0-9+/_=-])")
WXID_RE = re.compile(r"wxid_[A-Za-z0-9_-]+")
PCT_RE = re.compile(r"%[0-9A-Fa-f]{2}")
URL_RE = re.compile(r"https?://[^\s<>\"'，。；！？、）】》」』]+", re.I)
XML_ATTR_START_RE = re.compile(r"\b(?:aeskey|encryver|cdnthumb\w*|cdnmid\w*|appattach\w*|fromusername|tousername|sign|sdkversion)\s*=")


def _strip_emoticon_tags(s):
    def repl(m):
        tag = m.group(1)
        if tag in PROTECTED_LABELS:
            return m.group(0)
        if tag in EMOTICON_TAGS or re.fullmatch(r"[A-Za-z0-9+\u4e00-\u9fff]{1,6}", tag):
            return ""
        return m.group(0)

    return EMOJI_BRACKET_RE.sub(repl, s)


def clean_body(s):
    if s is None:
        return ""
    t = str(s)
    # 字面转义 \r\n \n \t \r（反斜杠+字母）→ 真实换行/空格；随后 norm_ws 折叠 3+ 换行
    t = t.replace("\\r\\n", "\n").replace("\\n", "\n").replace("\\t", " ").replace("\\r", " ")
    t = t.replace("\r\n", "\n").replace("\r", "\n").replace("⏎", " ")
    for ph in PLACEHOLDERS:
        t = t.replace(ph, "")
    for prx in PLACEHOLDER_REGEXES:
        t = prx.sub("", t)
    # XML / HTML 注释与 CDATA 包裹先处理，再去 XML 标签（仅含字母/等号属性者）；<数学式>、a<b and c>d 等不清洗
    t = re.sub(r"<!--.*?-->", "", t, flags=re.S)
    t = re.sub(r"<!\[CDATA\[(.*?)\]\]>", r"\1", t, flags=re.S)
    t = re.sub(r"<\?xml[^>]*\?>", "", t)
    for _ in range(4):
        t2 = XML_TAG_RE.sub("", t)
        if t2 == t:
            break
        t = t2
    # HTML 实体还原（还原后若出现标签会在下一轮由 XML 正则去掉）
    if "&" in t and re.search(r"&(?:lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);", t):
        u = _html.unescape(t)
        t = XML_TAG_RE.sub("", u) if ("<" in u and u != t) else u
    # 裸 XML 属性残留（aeskey="..." / encryver="1" 等）去掉整对 key="value"
    if XML_ATTR_START_RE.search(t):
        t = re.sub(r'\b[A-Za-z_][A-Za-z0-9_:-]*\s*=\s*"[^"]*"', "", t)
        t = re.sub(r"\b[A-Za-z_][A-Za-z0-9_:-]*\s*=\s*'[^']*'", "", t)
    t = _strip_emoticon_tags(t)
    t = WXID_RE.sub("", t)
    # URL 先摘出来：网址里的真实路径哈希/长 id 保留（只去 %XX 和 wxid/加密片段），不挖空成 art_.html
    urls = []

    def _keep_url(m):
        urls.append(m.group(0))
        return "\x00U" + str(len(urls) - 1) + "\x00"

    t = URL_RE.sub(_keep_url, t)
    t = JWT_RUN_RE.sub("", t)
    t = HEX_RUN_RE.sub("", t)
    t = B64_RUN_RE.sub("", t)
    t = PCT_RE.sub("", t)
    for i, u in enumerate(urls):
        t = t.replace("\x00U" + str(i) + "\x00", clean_url(u))
    return norm_ws(t)


def clean_url(u):
    """网址清洗：去 %XX/wxid/JWT 与 24+ 位 hex（含路径中的文件哈希，按契约一律去）；
    40+ 位 base64url 只在它是查询参数值（?x=... / &x=...）时整体去掉，避免吞掉正常路径段。"""
    u2 = PCT_RE.sub("", u)
    u2 = WXID_RE.sub("", u2)
    u2 = JWT_RUN_RE.sub("", u2)
    u2 = HEX_RUN_RE.sub("", u2)
    u2 = re.sub(r"([?&][^=&\s#]+=)([A-Za-z0-9+/_-]{40,}={0,2})(?=&|#|$)", r"\1", u2)
    return u2


def strip_sender_prefix(s, sid):
    if not s:
        return s
    s2 = s.lstrip("\ufeff")
    if sid and s2.startswith(sid + ":"):
        rest = s2[len(sid) + 1 :]
        return rest[1:] if rest.startswith("\n") else rest.lstrip()
    m = re.match(r"^[A-Za-z0-9_@.\-]{2,48}:\r?\n", s2)
    return s2[m.end() :] if m else s2


def body_for_text(rec, sid):
    p = rec.get("parsedContent")
    if isinstance(p, str) and p.strip():
        return p
    for k in ("content", "rawContent"):
        v = rec.get(k)
        if isinstance(v, str) and v.strip():
            return strip_sender_prefix(v, sid)
    return ""


def raw_body(rec, sid):
    p = rec.get("parsedContent")
    if isinstance(p, str) and p.strip():
        return p.strip()
    for k in ("content", "rawContent"):
        v = rec.get(k)
        if isinstance(v, str) and v.strip():
            return strip_sender_prefix(v, sid).strip()
    return ""


def build_quote_text(rec, sid):
    s = raw_body(rec, sid)
    if s.startswith("[引用]"):
        s = s[4:].strip()
    sep = next((c for c in ("｜ 引：", "｜ 引:", "| 引：", "| 引:") if c in s), None)
    reply, quoted = s.split(sep, 1) if sep else (s, "")
    reply_c = clean_body(reply)
    q = quoted.strip()
    qc = ""
    if q:
        if "<?xml" in q or "<msg" in q or "<appmsg" in q or re.search(r":\s*\n?\s*<\?xml", q) or ("wxid_" in q and "<" in q):
            m = re.search(r"<title>(.*?)</title>", q, re.S)
            if m:
                t = clean_body(_html.unescape(m.group(1)))
                qc = f"文章《{t}》" if t else "[文章]"
            elif "<img" in q:
                qc = "[图片]"
            elif "<videomsg" in q or "<video" in q:
                qc = "[视频]"
            elif "<emoji" in q:
                qc = "[表情]"
            elif "<appmsg" in q:
                qc = "[应用消息]"
            else:
                qc = "[内容]"
        else:
            qc = clean_body(q)
    if qc and reply_c:
        out = "[引用] " + reply_c + " ｜ 引：" + qc
    elif qc:
        out = "[引用] ｜ 引：" + qc
    elif reply_c:
        out = "[引用] " + reply_c
    else:
        out = "[引用]"
    return out


def build_typed_text(rec, type_, sid):
    if type_ == "text":
        return clean_body(body_for_text(rec, sid))
    if type_ == "quote":
        return build_quote_text(rec, sid)
    if type_ == "image":
        return "[图片]"
    if type_ == "sticker":
        return "[表情]"
    if type_ == "video":
        return "[视频]"
    if type_ == "voice":
        return "[语音]"
    p = raw_body(rec, sid)
    if type_ == "link":
        t = p[4:].strip() if p.startswith("[链接]") else p
        t = clean_body(t)
        return ("[链接] " + t) if t else "[链接]"
    if type_ == "file":
        t = p
        for lab in ("[文件]", "[文件消息]"):
            if t.startswith(lab):
                t = t[len(lab) :]
        t = clean_body(t)
        return ("[文件] " + t) if t else "[文件]"
    if type_ == "chatlog":
        t = p[len("[聊天记录]") :] if p.startswith("[聊天记录]") else p
        t = clean_body(t)
        return ("[聊天记录] " + t) if t else "[聊天记录]"
    if type_ == "app":
        t = p[len("[应用消息]") :] if p.startswith("[应用消息]") else p
        t = clean_body(t)
        # 内容完全不可展示的应用消息（含英文/截断占位）只保留类型标签
        return ("[应用消息] " + t) if t else "[应用消息]"
    if type_ == "link" and p.startswith("[链接]"):
        # parsedContent 里的 [链接] title 本身已是可读摘要；直接清洗标题
        t = clean_body(p[len("[链接]") :])
        return ("[链接] " + t) if t else "[链接]"
    # other：parsedContent 已带可读前缀（[红包]/[位置]/[名片]/[小程序]/[直播] 等），原样清洗保留；
    # 占位句被去掉后只剩前缀标签（如“[直播] ”）时保留该标签而不是丢弃成 [其他消息]。
    t = clean_body(p)
    if not t:
        m = re.match(r"\s*\[([^\[\]\n]{1,8})\]", p)
        if m and re.fullmatch(r"[A-Za-z0-9+\u4e00-\u9fff]{1,8}", m.group(1)):
            return "[" + m.group(1) + "]"
        return {
            "image": "[图片]", "sticker": "[表情]", "video": "[视频]", "voice": "[语音]", "link": "[链接]",
            "file": "[文件]", "chatlog": "[聊天记录]", "app": "[应用消息]", "quote": "[引用]",
        }.get(type_, "[其他消息]")
    return t


# ---------------------------- 主流程 ----------------------------

def parse_date(s, flag):
    try:
        return datetime.strptime(str(s).strip(), "%Y-%m-%d").date()
    except Exception:
        raise FetchError("bad_args", f"参数错误：{flag} 日期格式应为 YYYY-MM-DD，收到「{short_text(s, 40)}」。")


def load_overrides(spec):
    if not spec:
        return []
    raw_text = str(spec).strip()
    if raw_text.startswith("[") or raw_text.startswith("{"):
        try:
            data = json.loads(raw_text)
        except Exception:
            raise FetchError("bad_args", "参数错误：--overrides 的内联 JSON 无法解析，请检查格式（应为 [{\"from\": \"备注\", \"to\": \"昵称\"}]）。")
    else:
        p = Path(raw_text)
        if not p.is_file():
            raise FetchError("bad_args", f"参数错误：找不到覆盖项文件 {p}。")
        try:
            data = json.loads(p.read_text(encoding="utf-8-sig"))
        except Exception:
            raise FetchError("bad_args", f"参数错误：覆盖项文件 {p} 不是有效的 JSON。")
    if isinstance(data, dict):
        if isinstance(data.get("remarkOverrides"), list):
            data = data["remarkOverrides"]
        elif isinstance(data.get("overrides"), list):
            data = data["overrides"]
        else:
            data = [{"from": k, "to": v} for k, v in data.items() if isinstance(k, str) and isinstance(v, str)]
    if not isinstance(data, list):
        raise FetchError("bad_args", "参数错误：--overrides 应为 [{from,to}] 列表。")
    out = []
    for it in data:
        if not isinstance(it, dict):
            continue
        f = it.get("from", it.get("remark", ""))
        t = it.get("to", it.get("nickname", ""))
        if not isinstance(f, str) or not isinstance(t, str):
            continue
        f, t = f.strip(), t.strip()
        if not f or not t:
            continue
        if WXID_RE.search(t) or HEX_RUN_RE.search(t) or B64_RUN_RE.search(t):
            raise FetchError("bad_args", "参数错误：--overrides 的 to 不能包含 wxid、长串十六进制或编码残留。")
        out.append({"from": f, "to": t})
    return out


def build_clean(raw, group_id, group_name, contacts, cs_map, overrides, is_self, self_label, from_d, to_d, label, filter_from, filter_to):
    norm = []
    total_raw = len(raw)
    for order, rec in enumerate(raw):
        try:
            ts = int(float(rec.get("createTime")))
        except Exception:
            continue
        if ts > 10 ** 11:
            ts = ts // 1000
        try:
            lt = int(rec.get("localType"))
        except Exception:
            lt = -1
        norm.append((order, ts, lt, rec))
    in_win = []
    for order, ts, lt, rec in norm:
        if filter_from is not None and ts < filter_from:
            continue
        if filter_to is not None and ts > filter_to:
            continue
        in_win.append((order, ts, lt, rec))
    in_window = len(in_win)
    system_skipped = sum(1 for _, _, lt, _ in in_win if lt == SYSTEM_LOCALTYPE)
    non_system = [(o, ts, lt, rec) for o, ts, lt, rec in in_win if lt != SYSTEM_LOCALTYPE]
    if total_raw == 0:
        raise FetchError("no_messages", "该群没有可用的聊天记录（导出结果为空），无法生成分析。请确认微信客户端已登录且该群有本地记录。")
    if in_window == 0:
        raise FetchError("empty_window", f"所选时间范围内没有消息（{from_d or '最早'} 至 {to_d or '最新'}），请调整时间范围后重试。")
    if not non_system:
        raise FetchError("empty_window", "所选时间范围内只有系统消息，没有可分析的聊天内容，请调整时间范围后重试。")

    # 参与者（全部原始记录，用于命名与文本替换）
    infos, self_sids, self_displays = {}, set(), set()
    for order, ts, lt, rec in norm:
        sid = str(rec.get("senderUsername") or "").strip()
        disp = str(rec.get("senderDisplay") or "").strip()
        if is_self(sid) or is_send_true(rec):
            self_sids.add(sid)
            if disp:
                self_displays.add(disp)
            continue
        if not sid:
            continue
        if sid not in infos:
            c = contacts.get(sid) or {}
            infos[sid] = {"remark": c.get("remark", ""), "nick": c.get("nick", ""), "alias": c.get("alias", ""), "raw": set()}
        if disp:
            infos[sid]["raw"].add(disp)
    self_tokens = set(self_displays)
    for sid in list(self_sids) + [s for s in (cs_map or {}) if is_self(s)]:
        if not sid:
            continue
        c = contacts.get(sid) or {}
        for v in (c.get("nick", ""), c.get("alias", "")):
            if v and len(v) >= 2 and norm_name(v) != norm_name(self_label):
                self_tokens.add(v)
        d = str(cs_map.get(sid) or "").strip()
        if d and not junk_display(d) and norm_name(d) != norm_name(self_label):
            self_tokens.add(d)
    for ov in overrides:
        self_tokens.discard(ov.get("from"))

    names_by_sid, sources_by_sid, override_flag = {}, {}, {}
    for sid, info in infos.items():
        nm, src, ovr = choose_name(sid, info, cs_map, overrides, self_label)
        names_by_sid[sid], sources_by_sid[sid], override_flag[sid] = nm, src, ovr
    forbid, repl_sorted = build_name_rules(infos, names_by_sid, self_tokens, self_label, group_name, overrides)
    repl_map = dict(repl_sorted)

    messages, types_count, speaker_agg, sid_count, work = [], {k: 0 for k in TYPE_ORDER}, {}, {}, []
    for order, ts, lt, rec in non_system:
        sid = str(rec.get("senderUsername") or "").strip()
        if is_self(sid) or is_send_true(rec):
            speaker, src, sid_key = self_label, "self", (sid or "__self__")
        elif sid and sid in names_by_sid:
            speaker, src, sid_key = names_by_sid[sid], sources_by_sid.get(sid, "wxid_tail"), sid
        else:
            speaker, src, sid_key = "群友·系统", "wxid_tail", ""
        typ = TYPE_BY_LOCALTYPE.get(lt, "other")
        text = build_typed_text(rec, typ, sid)
        text = norm_ws(apply_replacements(text, repl_sorted))
        if not text:
            text = "[表情]" if typ == "text" else {"app": "[应用消息]", "image": "[图片]", "sticker": "[表情]", "video": "[视频]", "voice": "[语音]", "link": "[链接]", "file": "[文件]", "chatlog": "[聊天记录]", "quote": "[引用]"}.get(typ, "[其他消息]")
        for tok in forbid:
            if tok in text:
                text = text.replace(tok, repl_map.get(tok, "群友"))
        work.append({"order": order, "ts": ts, "speaker": speaker, "src": src, "sid_key": sid_key, "type": typ, "text": text})

    def sort_key(m):
        try:
            lid = int(raw[m["order"]].get("localId"))
        except Exception:
            lid = 0
        return (m["ts"], lid, m["order"])

    work.sort(key=sort_key)
    for i, m in enumerate(work, 1):
        messages.append({"idx": i, "ts": m["ts"], "time": datetime.fromtimestamp(m["ts"]).strftime("%Y-%m-%d %H:%M"), "speaker": m["speaker"], "type": m["type"], "text": m["text"]})
        types_count[m["type"]] += 1
        agg = speaker_agg.get(m["speaker"])
        if agg is None:
            speaker_agg[m["speaker"]] = {"name": m["speaker"], "count": 1, "source": m["src"], "firstTs": m["ts"], "lastTs": m["ts"]}
        else:
            agg["count"] += 1
            agg["firstTs"] = min(agg["firstTs"], m["ts"])
            agg["lastTs"] = max(agg["lastTs"], m["ts"])
        key = (m["sid_key"], m["speaker"])
        sid_count[key] = sid_count.get(key, 0) + 1

    speakers = sorted(speaker_agg.values(), key=lambda s: (-s["count"], s["firstTs"], s["name"]))
    ts_all = [m["ts"] for m in messages]
    from_date = from_d.isoformat() if from_d else datetime.fromtimestamp(min(ts_all)).strftime("%Y-%m-%d")
    to_date = to_d.isoformat() if to_d else datetime.fromtimestamp(max(ts_all)).strftime("%Y-%m-%d")
    if label:
        label_s = label
    elif from_d and to_d:
        label_s = f"{from_d.isoformat()} 至 {to_d.isoformat()}"
    elif from_d:
        label_s = f"{from_d.isoformat()} 起"
    elif to_d:
        label_s = f"截至 {to_d.isoformat()}"
    else:
        label_s = "全部"
    clean = {
        "schema": SCHEMA,
        "generatedAt": datetime.now().astimezone().isoformat(timespec="seconds"),
        "group": {"id": group_id, "name": group_name},
        "window": {"fromTs": int(filter_from if filter_from is not None else min(ts_all)), "toTs": int(filter_to if filter_to is not None else max(ts_all)), "fromDate": from_date, "toDate": to_date, "label": label_s},
        "source": {"totalRaw": total_raw, "inWindow": in_window, "messages": len(messages), "systemSkipped": system_skipped, "types": types_count},
        "speakers": speakers,
        "messages": messages,
    }
    name_rows = []
    for (sid_key, name), cnt in sid_count.items():
        if sid_key in sources_by_sid:
            src = sources_by_sid[sid_key]
            ovr = bool(override_flag.get(sid_key))
        elif sid_key in self_sids or sid_key == "__self__" or is_self(sid_key):
            src, ovr = "self", False
        else:
            src, ovr = "wxid_tail", False
        name_rows.append((sid_key, name, src, cnt, ovr))
    name_rows.sort(key=lambda r: (-r[3], r[1], r[0]))
    return clean, forbid, name_rows


def scan_clean_for_terms(clean, terms):
    hits = []
    for m in clean.get("messages", []):
        tx = m.get("text") or ""
        for t in terms:
            if t and t in tx:
                hits.append((m.get("idx"), t))
                break
    for s in clean.get("speakers", []):
        nm = s.get("name") or ""
        for t in terms:
            if t and t in nm:
                hits.append(("speaker", t))
                break
    gname = (clean.get("group") or {}).get("name") or ""
    for t in terms:
        if t and t in gname:
            hits.append(("group", t))
            break
    return hits


def cmd_fetch(args):
    out_dir = Path(args.out).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    from_d = parse_date(args.from_date, "--from") if args.from_date else None
    to_d = parse_date(args.to_date, "--to") if args.to_date else None
    if from_d and to_d and from_d > to_d:
        raise FetchError("bad_args", "参数错误：--from 不能晚于 --to，请检查日期范围。")
    overrides = []
    for spec in (args.overrides_file, args.overrides, args.overrides_json):
        if spec:
            overrides.extend(load_overrides(spec))
    # 调用方传入的自标签：非空、非字面「我」且不含 wxid 时视为有效显式值，原样保留（宿主会改传真实账号昵称）。
    supplied_label = re.sub(r"\s+", " ", str(args.self_label or "").strip())
    explicit_label = bool(supplied_label) and supplied_label != "我" and not WXID_RE.search(supplied_label)
    supplied_is_wxid = bool(WXID_RE.search(supplied_label))
    timeout = max(10, int(args.timeout or 300))
    cli, node, scripts_dir = resolve_cli(args.weflow_cli, args.node)
    cfg = load_config(args.config, args.config_dir)
    contacts, rooms_from_db = load_contact_db(cfg, scripts_dir)
    is_self = make_self_matcher(cfg.get("wxid", ""))
    sessions = fetch_sessions(cli, node, min(timeout, 180))
    group_id, group_name = resolve_group(args.group, rooms_from_db, sessions, contacts)
    group_name = re.sub(r"\s+", " ", group_name).strip() or group_id
    raw_dir = out_dir / "raw"
    raw_path = export_messages(cli, node, group_id, raw_dir, timeout, int(getattr(args, "limit", 0) or 110000), from_d.isoformat() if from_d else None, to_d.isoformat() if to_d else None)
    raw = load_raw_messages(raw_path)
    if not raw:
        raise FetchError("no_messages", "该群没有可用的聊天记录（导出结果为空），无法生成分析。请确认微信客户端已登录且该群有本地记录。")
    midnight = lambda d: int(datetime.combine(d, _dtime.min).timestamp())
    endofday = lambda d: int(datetime.combine(d, _dtime(23, 59, 59)).timestamp())
    cs_map = fetch_contact_schema(cli, node, group_id, min(timeout, 180))
    # 未显式提供有效昵称时，才从微信数据（群内显示名→微信昵称→alias→senderDisplay）推断本人昵称。
    # 推断不到则沿用「我」兜底；推断结果同样不得是 wxid。
    if explicit_label:
        self_label = supplied_label
    else:
        if supplied_is_wxid:
            raise FetchError("bad_args", "参数错误：--self-label 不能包含 wxid。")
        self_label = infer_self_label(raw, contacts, cs_map, is_self) or "我"
        if WXID_RE.search(self_label):
            self_label = "我"
    clean, forbid, name_rows = build_clean(raw, group_id, group_name, contacts, cs_map, overrides, is_self, self_label, from_d, to_d, args.label, midnight(from_d) if from_d else None, endofday(to_d) if to_d else None)
    leaks = scan_clean_for_terms(clean, forbid)
    if leaks:
        raise FetchError("export_failed", "清洗结果仍命中禁用词，已中止输出以防泄露。请检查覆盖项配置后重试。")
    for m in clean["messages"]:
        if WXID_RE.search(m["text"] or ""):
            m["text"] = WXID_RE.sub("", m["text"])
    clean_path = out_dir / "clean.json"
    write_json(clean_path, clean)
    lines = ["wxid\tname\tsource\tmessages\toverride"]
    for sid_key, name, src, cnt, ovr in name_rows:
        lines.append(f"{sid_key}\t{re.sub(r'[\t\r\n]+', ' ', name)}\t{src}\t{cnt}\t{1 if ovr else 0}")
    name_map_path = out_dir / "name_map.tsv"
    tmp = name_map_path.with_name("name_map.tsv.tmp")
    tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
    os.replace(tmp, name_map_path)
    forbidden_path = out_dir / "forbidden_terms.json"
    write_json(forbidden_path, {"terms": forbid})
    stats = dict(clean["source"])
    stats["speakers"] = len(clean["speakers"])
    stats["window"] = clean["window"]
    stats["groupName"] = group_name
    return {"ok": True, "cleanPath": str(clean_path), "nameMapPath": str(name_map_path), "forbiddenPath": str(forbidden_path), "rawPath": str(raw_path), "stats": stats}


def emit_result(out_dir, result, exit_code):
    if out_dir:
        try:
            d = Path(out_dir).expanduser().resolve()
            d.mkdir(parents=True, exist_ok=True)
            write_json(d / "result.json", result)
        except Exception:
            pass
    try:
        print(json.dumps(result, ensure_ascii=False), flush=True)
    except Exception:
        print(json.dumps(result, ensure_ascii=True), flush=True)
    return exit_code


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise FetchError("bad_args", "参数错误：" + message)


def build_parser():
    p = _Parser(prog="fetch_data.py", add_help=True, description="wechat-analysis 数据层：导出微信群聊并清洗为 clean.json")
    p.add_argument("--group", "--group-id", "--group-name", dest="group", default=None, help="群名称或群 ID（形如 123456@chatroom）")
    p.add_argument("--out", "--workdir", dest="out", default=None, help="输出工作目录")
    p.add_argument("--from", dest="from_date", default=None, help="起始日期 YYYY-MM-DD（本地时间，含当日）")
    p.add_argument("--to", dest="to_date", default=None, help="结束日期 YYYY-MM-DD（本地时间，含当日）")
    p.add_argument("--label", default="", help="时间范围显示文案，如 最近7天")
    p.add_argument("--overrides", default=None, help="覆盖映射 JSON 文件路径或内联 JSON：[{from,to}]")
    p.add_argument("--overrides-file", dest="overrides_file", default=None, help="覆盖映射 JSON 文件路径（--overrides 的别名）")
    p.add_argument("--overrides-json", dest="overrides_json", default=None, help="覆盖映射内联 JSON（--overrides 的别名）")
    p.add_argument("--self-label", "--selfLabel", dest="self_label", default="我", help="本人的显示文案，默认 我")
    p.add_argument("--weflow-cli", dest="weflow_cli", default=None, help="weflow-cli 的 cli.cjs 路径（或安装目录）")
    p.add_argument("--node", default=None, help="Node.js 可执行文件路径（默认自动探测）")
    p.add_argument("--config", default=None, help="weflow 配置 config.json 路径（默认 ~/.weflow-cli/config.json）")
    p.add_argument("--config-dir", dest="config_dir", default=None, help="weflow 配置目录（含 config.json）")
    p.add_argument("--timeout", default=300, help="单次 weflow-cli 调用超时秒数，默认 300")
    p.add_argument("--limit", default=110000, help="weflow 导出消息上限，默认 110000（实测 0 或 >=120000 时 weflow 会失败）")
    p.add_argument("--weflow-python", dest="weflow_python", default=None, help="（兼容占位，忽略）")
    return p


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    out_for_error = None
    for i, a in enumerate(argv):
        if a in ("--out", "--workdir") and i + 1 < len(argv):
            out_for_error = argv[i + 1]
        elif a.startswith("--out="):
            out_for_error = a.split("=", 1)[1]
    try:
        args = build_parser().parse_args(argv)
        out_for_error = args.out or out_for_error
        if not args.group:
            raise FetchError("bad_args", "参数错误：缺少 --group（群名称或群 ID）。")
        if not args.out:
            raise FetchError("bad_args", "参数错误：缺少 --out（输出工作目录）。")
        return emit_result(args.out, cmd_fetch(args), 0)
    except FetchError as e:
        err = {"code": e.code, "message": e.message}
        for k, v in (e.extra or {}).items():
            err[k] = v
        try:
            sys.stderr.write(f"[fetch_data] {e.message}\n")
            sys.stderr.flush()
        except Exception:
            pass
        return emit_result(out_for_error, {"ok": False, "error": err}, 2 if e.code == "bad_args" else 1)
    except KeyboardInterrupt:
        return emit_result(out_for_error, {"ok": False, "error": {"code": "export_failed", "message": "操作被中断。"}}, 1)
    except Exception as e:
        msg = "生成清洗数据时发生内部错误：" + short_text(type(e).__name__ + ": " + str(e), 300)
        try:
            sys.stderr.write(f"[fetch_data] {msg}\n")
        except Exception:
            pass
        return emit_result(out_for_error, {"ok": False, "error": {"code": "export_failed", "message": msg}}, 1)


if __name__ == "__main__":
    sys.exit(main())
