/**
 * wechat-analysis — 宿主（Host）半边。
 *
 * 在 `/wechat-analysis` 前缀路由下提供：
 *   - 静态 UI（dist/index.html + app.js + app.css）
 *   - 状态/设置/预设/依赖/群列表/模型列表 API
 *   - 一键运行：取数清洗 → 模型分析（逐人画像 + 群级深读 + 自定义模块）
 *     → 构建 HTML（含 BOM）→ 渲染 PNG → 质检 → 落盘并回传报告链接
 *
 * 所有状态（工作区、设置、预设、运行记录）通过 configEditor 持久化到 DSH
 * 插件配置，重启后保留；仅对微信 contact.db 做只读访问（由 engine/fetch_data.py
 * 经 weflow-cli 完成），不打印、不落盘任何密钥。
 */

import fsSync, { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';

export const name = 'wechat-analysis';
export const inject = ['webServer'];

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROUTE = '/wechat-analysis';
const ENGINE = path.join(__dirname, 'engine');
const DIST = path.join(__dirname, 'dist');
const HOME = os.homedir();
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const MAX_RUNS = 30;
const MAX_LOGS = 160;
// 正在运行的任务 → AbortController，供 /api/runs/:id/cancel 终止 LLM 流与 Python 子进程。
const runningControllers = new Map();

/* ------------------------------------------------------------------ *
 * 独立窗口（外部浏览器 --app 模式）的临时凭证
 *
 * DSH 主进程会拦截 window.open，所有 http(s) 都转交 shell.openExternal，
 * 系统浏览器因此拿不到仅存在于 Electron 会话里的 dsh-desktop-session
 * cookie，打开 /wechat-analysis/ 会 401。零补丁解法：宿主插件自己签发
 * 短期 bearer token，注册到 connection.authentication，命中后返回 owner
 * Peer；独立窗口的所有 /api/* 请求都带上该 token。token 只存内存、可过期、
 * 不落日志，进程退出即失效。
 * ------------------------------------------------------------------ */
const STANDALONE_TOKEN_TTL = 30 * 60 * 1000; // 30 分钟，命中后续期（滑动）
const standaloneTokens = new Map();
let standaloneOwnerConn = null;
let disposeStandaloneAuth = null;
let standaloneAuthRegistered = false;

function mintStandaloneToken() {
  const now = Date.now();
  for (const [t, exp] of standaloneTokens) if (exp < now) standaloneTokens.delete(t);
  const token = randomBytes(24).toString('base64url');
  standaloneTokens.set(token, now + STANDALONE_TOKEN_TTL);
  return token;
}

function verifyStandaloneToken(token) {
  if (typeof token !== 'string' || !token) return false;
  const exp = standaloneTokens.get(token);
  if (!exp) return false;
  if (exp < Date.now()) { standaloneTokens.delete(token); return false; }
  // 滑动续期：活动中的窗口不会因长时间使用而突然掉权。
  standaloneTokens.set(token, Date.now() + STANDALONE_TOKEN_TTL);
  return true;
}

/** 静态 UI 外壳不含任何敏感数据，允许无凭证加载；/api/* 仍须凭证。 */
function isShellPath(p) {
  return p === ROUTE || p === ROUTE + '/' || p === ROUTE + '/index.html' ||
    p.startsWith(ROUTE + '/app.') || p.startsWith(ROUTE + '/static/');
}

/** 从 WebAuthRequest 取 URL：webServer 传的是已解析的 URL，也兼容字符串形式。 */
function authUrl(req) {
  const raw = req && req.url;
  if (raw && typeof raw === 'object' && raw.searchParams) return raw;
  try { return new URL((raw && String(raw)) || '/', 'http://x'); } catch { return new URL('/', 'http://x'); }
}

/**
 * 前缀路由的鉴权策略函数。webServer 在调用 handler 前按每个请求求值：
 *   - 静态外壳（HTML/JS/CSS）→ anonymous，外部 --app 浏览器无 cookie 也能加载；
 *   - 带短期 token 的独立窗口请求 → anonymous（token 本身就是凭证）；
 *   - 其余（含嵌入面板的 /api/*）→ required，走 Electron 会话 cookie。
 * 这比在 connection.authentication 里返回 browserPeer 更可靠：browserPeer 仅供
 * 进程内可信调用方使用，并非为网络鉴权设计。
 */
function standaloneAuthRule(req) {
  try {
    const u = authUrl(req);
    if (isShellPath(u.pathname)) return 'anonymous';
    if (verifyStandaloneToken(u.searchParams.get('dsh_wx_token'))) return 'anonymous';
  } catch {}
  return 'required';
}

function registerStandaloneAuth(rctx) {
  const conn = rctx.connection;
  const auth = conn && conn.authentication;
  if (!auth || typeof auth.register !== 'function') return;
  standaloneOwnerConn = conn;
  // 复用连接服务自带的 owner Peer：它随连接服务生命周期销毁，避免为每个请求
  // 新建 Peer 造成作用域/信号泄漏。
  const ownerPeer = () => conn.browserPeer;
  disposeStandaloneAuth = auth.register({
    authenticate(req) {
      try {
        const u = new URL(req.url || '/', 'http://x');
        if (isShellPath(u.pathname)) return ownerPeer();
        if (verifyStandaloneToken(u.searchParams.get('dsh_wx_token'))) return ownerPeer();
      } catch {}
      return undefined;
    },
  });
}

/** 依次尝试 Edge / Chrome 的系统路径，拉起无地址栏的 --app 独立窗口。 */
async function spawnStandaloneBrowser(url) {
  const args = [
    '--app=' + url,
    '--window-size=1280,900',
    '--no-first-run',
    '--no-default-browser-check',
  ];
  const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
  const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
  const candidates = process.platform === 'win32'
    ? ['msedge', path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
       path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), 'chrome']
    : ['google-chrome', 'chromium', 'chromium-browser'];
  const launched = await new Promise((resolve, reject) => {
    let i = 0;
    const next = () => {
      if (i >= candidates.length) { reject(new Error('未找到可用的浏览器（Edge / Chrome）')); return; }
      const cmd = candidates[i++];
      let settled = false;
      let child;
      try {
        child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
      } catch { next(); return; }
      child.once('error', () => { if (!settled) { settled = true; next(); } });
      child.once('spawn', () => { if (!settled) { settled = true; child.unref?.(); resolve(cmd); } });
      setTimeout(() => { if (!settled) { settled = true; try { child.unref?.(); } catch {} resolve(cmd); } }, 1200);
    };
    next();
  });
  // 尽力把新窗口置前（Windows 用户会话中生效；无界面会话下静默失败）。
  await focusStandaloneWindow().catch(() => {});
  return launched;
}

/**
 * 尽力把标题为「微信聊天记录分析」的独立浏览器窗口置前。
 * 完全走 Win32 API、零补丁；仅在 Windows 生效。先用 AttachThreadInput 尝试
 * SetForegroundWindow；若被前台锁拒绝，则退回 HWND_TOPMOST 把窗口浮到 DSH
 * 之上，确保用户一定看得见（一旦窗口真正获得焦点就自动取消置顶）。
 */
async function focusStandaloneWindow() {
  if (process.platform !== 'win32') return;
  const ps = [
    '$src = @\'',
    'using System;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public class WAFocus {',
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);',
    '  public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);',
    '  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);',
    '  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr p);',
    '  [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool AttachThreadInput(uint a, uint b, bool attach);',
    '  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
    '  public static int Focus(string title){',
    '    IntPtr target = IntPtr.Zero;',
    '    for (int attempt = 0; attempt < 24; attempt++) {',
    '      EnumWindows((h,l) => { var sb = new StringBuilder(512); GetWindowText(h, sb, 512);',
    '        var s = sb.ToString();',
    '        // --app 窗口标题有时是页面 <title>（精确中文），有时是 URL（含 wechat-analysis）。',
    '        // 精确中文避免误匹配主会话窗口（其标题含「微信聊天记录分析」子串）。',
    '        bool exact = s.Equals(title, StringComparison.OrdinalIgnoreCase);',
    '        bool urlStyle = s.IndexOf("wechat-analysis", StringComparison.OrdinalIgnoreCase) >= 0;',
    '        if (IsWindowVisible(h) && (exact || urlStyle)) { target = h; return false; } return true; }, IntPtr.Zero);',
    '      if (target != IntPtr.Zero) break;',
    '      System.Threading.Thread.Sleep(250);',
    '    }',
    '    if (target == IntPtr.Zero) return 0;',
    '    ShowWindow(target, 9);',
    '    uint fg = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero);',
    '    uint me = GetCurrentThreadId();',
    '    uint tgt = GetWindowThreadProcessId(target, IntPtr.Zero);',
    '    bool a1 = AttachThreadInput(me, fg, true);',
    '    bool a2 = AttachThreadInput(me, tgt, true);',
    '    bool ok = SetForegroundWindow(target);',
    '    if (a1) AttachThreadInput(me, fg, false);',
    '    if (a2) AttachThreadInput(me, tgt, false);',
    '    if (ok) return 1;',
    '    // Foreground lock refused: float the window above DSH so it stays visible.',
    '    SetWindowPos(target, new IntPtr(-1), 0, 0, 0, 0, 3);',
    '    for (int i = 0; i < 40; i++) {',
    '      System.Threading.Thread.Sleep(250);',
    '      if (GetForegroundWindow() == target) {',
    '        SetWindowPos(target, new IntPtr(-2), 0, 0, 0, 0, 3);',
    '        return 3;',
    '      }',
    '    }',
    '    return 2;',
    '  }',
    '}',
    "'@",
    'Add-Type -TypeDefinition $src -ErrorAction SilentlyContinue | Out-Null',
    '$r = [WAFocus]::Focus("微信聊天记录分析")',
    'Write-Output $r',
  ].join('\n');
  try {
    await new Promise((resolve) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { detached: true, stdio: 'ignore' });
      child.once('error', () => resolve());
      child.once('spawn', () => { child.unref?.(); resolve(); });
      setTimeout(resolve, 4000);
    });
  } catch {}
}

/** 判断一个异常是否为“主动终止/外部取消”。 */
function isAbort(e) {
  if (!e) return false;
  return e?.name === 'AbortError' || /The operation was aborted/i.test(String(e?.message || e));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

/**
 * 分析模块默认结构。参照既有报告（逐人画像 + 群级深读 + 主线/金句 + 成员角色）
 * 与内置快捷模板整理，新建预设时预置这些字段，用户无需从零填写。
 * key 稳定，requirement 是可直接运行的具体分析要求。
 */
const DEFAULT_MODULES = [
  {
    key: 'topics',
    label: '热议话题',
    requirement: '梳理这段时间内群内讨论最多的 3–6 个话题，分别说明起因、主要观点与阶段性结论，并各附一句逐字原文作为依据。',
    enabled: true,
  },
  {
    key: 'threads',
    label: '讨论主线与共识',
    requirement: '提炼贯穿这段时间的主要讨论线索（3–6 条），说明每条主线的来龙去脉，指出群内达成的共识与仍有分歧的地方。',
    enabled: true,
  },
  {
    key: 'quotes',
    label: '金句墙',
    requirement: '摘录 8–15 句有观点、有温度或有趣的原话，标注发言人（只用群内显示名），每句附上为何值得记住的简短理由。',
    enabled: true,
  },
  {
    key: 'roles',
    label: '成员角色与互动',
    requirement: '根据发言内容概括活跃成员在群里的角色（如气氛担当、信息达人、提问者、组织者）与表达风格，并说明各自依据，称呼只用群内显示名。',
    enabled: true,
  },
  {
    key: 'atmosphere',
    label: '氛围与情绪',
    requirement: '描述这段时间群内的整体氛围与情绪变化，指出高峰与低谷可能对应的事件，并引用原文佐证。',
    enabled: false,
  },
  {
    key: 'decisions',
    label: '待办与结论',
    requirement: '汇总群里明确达成的决定、约定或待办事项，逐条列出并提出人（群内显示名）；若没有明确记录，写「材料中未见明确记录」。每条结论须附至少 1 条来自原文的可溯源依据（群内显示名 + 时间或逐字片段），不得编造。',
    enabled: false,
  },
  // 以下为模板专用模块：默认不启用，仅在套用对应模板时加入；每条要求都强调「结论 + 可溯源依据 + 群内显示名」。
  {
    key: 'swot',
    label: 'SWOT 态势分析',
    requirement: '用 SWOT 框架分析本群讨论：分别列出优势、劣势、机会、威胁四个维度。每个维度 2-4 条，每条必须给出「结论 + 至少 1 条来自原始消息的可溯源依据（群内显示名 + 时间或逐字片段）」，不得编造或使用实名/单位/wxid。',
    enabled: false,
  },
  {
    key: 'timeline',
    label: '关键事件时间线',
    requirement: '按时间顺序梳理本群关键事件：每条含「时间 + 事件结论 + 至少 1 条原文依据（群内显示名 + 逐字片段）」。只记录材料中有明确时间或先后线索的事件，不确定的时间标注「时间未明确」，严禁编造。',
    enabled: false,
  },
  {
    key: 'conflict',
    label: '争议与分歧',
    requirement: '梳理本群的真实争议与分歧：列出主要争议议题、各方立场与依据。每条立场须给出「结论 + 至少 1 条原文依据（群内显示名 + 逐字片段）」。只记录材料中确实出现的分歧，不夸大、不编造，称呼只用群内显示名。',
    enabled: false,
  },
];

// 内置模板：新建预设时可一键套用。适度扩充到 6 个高质量模板，每个 2-6 个模块，
// 每个 requirement 都要求「结论 + 可溯源依据 + 群内显示名」，不堆砌低质模板。
// 注意：本结构即 /api/templates 的响应契约（id/name/description/timeRange/modules），字段名勿改。
const BUILTIN_TEMPLATES = [
  {
    id: 'weekly',
    name: '群聊周报',
    description: '最近 7 天 · 话题 / 主线 / 金句',
    timeRange: 'last7d',
    modules: ['topics', 'threads', 'quotes'],
  },
  {
    id: 'people',
    name: '成员画像集',
    description: '全部记录 · 角色 / 互动 / 风格',
    timeRange: 'all',
    modules: ['roles', 'atmosphere'],
  },
  {
    id: 'full',
    name: '完整群聊洞察',
    description: '最近 30 天 · 话题 / 主线 / 金句 / 角色 / 氛围 / 结论',
    timeRange: 'last30d',
    // 明确列出默认启用的 6 个模块，避免把模板专用模块（swot/timeline/conflict）也带进来。
    modules: ['topics', 'threads', 'quotes', 'roles', 'atmosphere', 'decisions'],
  },
  {
    id: 'swot',
    name: 'SWOT 态势研判',
    description: '最近 30 天 · 优势 / 劣势 / 机会 / 威胁 + 结论依据',
    timeRange: 'last30d',
    modules: ['swot', 'decisions', 'threads'],
  },
  {
    id: 'timeline',
    name: '关键事件时间线',
    description: '全部记录 · 事件时间线 + 达成结论 + 金句',
    timeRange: 'all',
    modules: ['timeline', 'decisions', 'quotes'],
  },
  {
    id: 'decision',
    name: '决策与争议复盘',
    description: '最近 30 天 · 决策共识 / 争议分歧 / 主线',
    timeRange: 'last30d',
    modules: ['decisions', 'conflict', 'threads'],
  },
];

function defaultModules() {
  return DEFAULT_MODULES.map((m) => ({ ...m }));
}

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

function json(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
  });
  res.end(buf);
}

function text(res, status, body, contentType) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''));
  res.writeHead(status, {
    'content-type': contentType || 'text/plain; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
  });
  res.end(buf);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf || buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

function str(v, fallback = '') {
  return typeof v === 'string' ? v.trim() : fallback;
}

function intOf(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function nowIso() {
  return new Date().toISOString();
}

function dateStr(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// 任务过程落盘：每条 log 同时追加一行到本地 任务过程.md（本地时间，写失败静默）。
const taskLogChains = new Map();
function appendTaskLog(workspaceDir, run, msg) {
  try {
    if (!workspaceDir || !run?.id || !SAFE_ID.test(String(run.id))) return;
    const dir = path.join(workspaceDir, 'reports', String(run.id));
    const file = path.join(dir, '任务过程.md');
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
    const line = `- [${stamp}] ${String(msg ?? '').replace(/\r?\n/g, ' ')}\n`;
    // 同一目录的追加串行化，避免并发日志互相覆盖；失败一律吞掉。
    const prev = taskLogChains.get(file) || Promise.resolve();
    const next = prev.then(async () => {
      await fs.mkdir(dir, { recursive: true });
      await fs.appendFile(file, line, 'utf8');
    }).catch(() => {});
    taskLogChains.set(file, next);
  } catch {}
}

function shortText(v, limit = 220) {
  const s = typeof v === 'string' ? v : String(v ?? '');
  return s.length > limit ? s.slice(0, limit) + '…' : s;
}

function isFile(p) {
  if (typeof p !== 'string' || !p.trim()) return Promise.resolve(false);
  return fs.stat(p).then((s) => s.isFile()).catch(() => false);
}

/** 子进程执行（超时或外部取消后 kill），返回 {code,out,err}。 */
function runCmd(exe, args, timeoutMs = 120000, signal) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, out: '', err: String(e?.message || e) });
      return;
    }
    let out = '';
    let err = '';
    let done = false;
    // 用户主动终止时立即杀掉子进程，避免取数/渲染在后台继续跑。
    if (signal) {
      if (signal.aborted) { try { child.kill('SIGKILL'); } catch {} }
      else signal.addEventListener('abort', () => { try { child.kill('SIGKILL'); } catch {} }, { once: true });
    }
    const timer = setTimeout(() => {
      if (done) return;
      try { child.kill('SIGKILL'); } catch {}
      err += '\n[超时] 命令执行超过 ' + Math.round(timeoutMs / 1000) + ' 秒';
    }, timeoutMs);
    child.stdout?.on('data', (c) => { out += c.toString('utf8'); });
    child.stderr?.on('data', (c) => { err += c.toString('utf8'); });
    child.on('error', (e) => {
      if (done) return;
      done = true; clearTimeout(timer);
      resolve({ code: -1, out, err: err || String(e?.message || e) });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true; clearTimeout(timer);
      resolve({ code: typeof code === 'number' ? code : -1, out, err });
    });
  });
}

/** 从可能夹杂警告行的 stdout 中取最后一条 JSON 对象。 */
function lastJson(out) {
  if (typeof out !== 'string') return null;
  const lines = out.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const s = lines[i].trim();
    if (!s.startsWith('{')) continue;
    try {
      const o = JSON.parse(s);
      if (o && typeof o === 'object') return o;
    } catch {}
  }
  return null;
}

function extractJson(out) {
  if (typeof out !== 'string') return null;
  const a = out.indexOf('{');
  const b = out.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(out.slice(a, b + 1)); } catch { return null; }
}

function findNode() {
  // spawn('node', ...) 由操作系统在 PATH 上解析，天然跨机器、跨平台，不依赖
  // 任何写死的盘符/用户名。Node 安装器默认把 node 加入 PATH，因此直接返回
  // 'node' 即可；若某环境 PATH 未包含，调用方会拿到子进程 spawn 错误并可提示。
  return 'node';
}

function defaultSettings() {
  const pyName = process.platform === 'win32' ? 'python.exe' : 'python';
  const venvBin = process.platform === 'win32' ? 'Scripts' : 'bin';
  return {
    workspaceDir: '',
    weflowCliPath: path.join(APPDATA, 'npm', 'node_modules', 'weflow-cli', 'cli.cjs'),
    weflowConfigPath: path.join(HOME, '.weflow-cli', 'config.json'),
    venvPythonPath: path.join(HOME, '.weflow-cli', 'venv', venvBin, pyName),
    renderPythonPath: path.join(LOCALAPPDATA, 'Python', 'bin', pyName),
    preferGroupNick: true,
    // 本人昵称：空串表示「由引擎从微信数据自动推断」（群内显示名 > contact nick > alias > senderDisplay）。
    // 不使用 DSH 平台账号名（那是平台昵称，不是微信昵称）；遵守交接说明只用群内显示名，不用实名/wxid。
    selfLabel: '',
    remarkOverrides: [],
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    // 并发数上限即同时进行的 LLM 调用数上限，默认 5，范围 1-8。
    concurrency: 5,
    batchSize: 60,
    profilesEnabled: true,
    groupEnabled: true,
    // 以下两项是全局默认口径；模板模块的 requirement 文本可以引用这些口径，
    // 但不要在模块要求里再用数字重复一遍（避免设置与模板两处口径打架）。
    quoteTarget: 18,
    threadTarget: 11,
    thinking: false,
    outputDir: '',
    outputHtml: true,
    outputPng: true,
    scanMojibake: true,
    scanCodeChars: true,
    scanNickCompliance: true,
  };
}

function normalizeSettings(raw) {
  const d = defaultSettings();
  const r = raw && typeof raw === 'object' ? raw : {};
  const s = {
    ...d,
    workspaceDir: str(r.workspaceDir, d.workspaceDir),
    weflowCliPath: str(r.weflowCliPath, str(r.weflowCli, d.weflowCliPath)),
    weflowConfigPath: str(r.weflowConfigPath, str(r.weflowConfigDir, d.weflowConfigPath)),
    venvPythonPath: str(r.venvPythonPath, str(r.weflowVenvPython, d.venvPythonPath)),
    renderPythonPath: str(r.renderPythonPath, str(r.renderPython, d.renderPythonPath)),
    // 本人昵称：默认由引擎从微信数据自动推断（空串=自动），遵守交接说明只用群内显示名，
    // 不使用实名/wxid，也不取 DSH 平台账号名。用户显式填入有效值时原样使用。
    selfLabel: str(r.selfLabel, ''),
    provider: str(r.provider, d.provider) || d.provider,
    model: str(r.model, d.model) || d.model,
    // 并发数即同时进行的 LLM 调用数上限，限制在 1-8 防止打爆模型服务。
    concurrency: intOf(r.concurrency, d.concurrency, 1, 8),
    batchSize: intOf(r.batchSize, d.batchSize, 5, 1000),
    quoteTarget: intOf(r.quoteTarget, intOf(r.quotesTarget, d.quoteTarget, 1, 100), 1, 100),
    threadTarget: intOf(r.threadTarget, intOf(r.threadsTarget, d.threadTarget, 1, 50), 1, 50),
    outputDir: str(r.outputDir, ''),
  };
  const ov = Array.isArray(r.remarkOverrides) ? r.remarkOverrides : (Array.isArray(r.overrides) ? r.overrides : []);
  s.remarkOverrides = ov
    .filter((o) => o && typeof o === 'object')
    .map((o) => ({ from: str(o.from, str(o.remark, '')), to: str(o.to, str(o.nickname, '')) }))
    .filter((o) => o.from && o.to);
  s.profilesEnabled = r.profilesEnabled === undefined ? d.profilesEnabled : !!r.profilesEnabled;
  s.groupEnabled = r.groupEnabled === undefined ? d.groupEnabled : !!r.groupEnabled;
  s.thinking = !!r.thinking;
  s.outputHtml = r.outputHtml === undefined ? true : !!r.outputHtml;
  s.outputPng = r.outputPng === undefined ? true : !!r.outputPng;
  if (!s.outputHtml && !s.outputPng) s.outputHtml = true;
  s.scanMojibake = r.scanMojibake === undefined ? true : !!r.scanMojibake;
  s.scanCodeChars = r.scanCodeChars === undefined ? true : !!r.scanCodeChars;
  // 命名合规是硬约束：永远开，不接受关闭。
  s.scanNickCompliance = true;
  s.preferGroupNick = true;
  return s;
}

function normalizePreset(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const g = r.group && typeof r.group === 'object' ? r.group : {};
  let mode = 'all';
  let days = 7;
  let from = '';
  let to = '';
  const tr = r.timeRange;
  if (tr && typeof tr === 'object') {
    mode = str(tr.mode, 'all');
    days = intOf(tr.days, intOf(tr.lastNDays, 7, 1, 3650), 1, 3650);
    from = str(tr.from, '');
    to = str(tr.to, '');
  } else if (typeof tr === 'string') {
    mode = tr;
  }
  const alias = { last7d: 'last7d', last30d: 'last30d', lastN: 'lastN', custom: 'custom', all: 'all', week: 'last7d', month: 'last30d' };
  mode = alias[mode] || 'all';
  if (r.lastNDays !== undefined) days = intOf(r.lastNDays, days, 1, 3650);
  from = str(r.from, from);
  to = str(r.to, to);
  const modules = Array.isArray(r.modules) ? r.modules.filter((m) => m && typeof m === 'object').map((m, i) => ({
    key: str(m.key, `module-${i + 1}`),
    label: str(m.label, `模块 ${i + 1}`),
    requirement: str(m.requirement, ''),
    enabled: m.enabled !== false,
  })) : [];
  const outs = r.outputs && typeof r.outputs === 'object' ? r.outputs : {};
  const html = outs.html === undefined ? (r.outputHtml === undefined ? true : !!r.outputHtml) : !!outs.html;
  const png = outs.png === undefined ? (r.outputPng === undefined ? true : !!r.outputPng) : !!outs.png;
  return {
    id: str(r.id, '') || randomUUID(),
    name: str(r.name, '') || '未命名预设',
    group: { id: str(g.id, str(r.groupId, '')), name: str(g.name, str(r.groupName, '')) },
    timeRange: mode,
    lastNDays: days,
    from,
    to,
    label: str(r.label, ''),
    style: normalizeStyle(r.style),
    modules,
    outputs: { html: html || (!png && !html), png },
    createdAt: r.createdAt || nowIso(),
    updatedAt: nowIso(),
  };
}

/* ------------------------------------------------------------------ *
 * 宿主插件主体
 * ------------------------------------------------------------------ */

// Cordis 的 inject 回调会在其依赖服务（llm / web / attachments 等）就绪态
// 变化时重复触发。若每次都重建 state 并重跑“启动清理”，正在执行的任务会
// 被误判成“宿主重启导致中断”，而旧 executeRun 仍在被丢弃的 state 里继续
// 写报告——正是“界面报错 + 后台仍在生成 + 日志自己刷新看不到真实状态”。
// 因此 state 与一次性初始化都提升到模块级，重复进入 registerRoutes 时复用。
let sharedState = null;
let bootstrapped = false;
// 写入串行化提升到模块级：inject 重入时多个 registerRoutes 实例共享同一条链，
// 避免并发 persist() 互相覆盖快照（信任 sharedState 的单一来源）。
let persistChain = Promise.resolve();

export function apply(ctx, config = {}) {
  const entry = ctx.fiber?.entry;
  ctx.inject(['connection', 'workspaceRegistry', 'configEditor', 'llm', 'attachments', 'web'], (rctx) => {
    registerRoutes(rctx, config, entry);
  });
}

function registerRoutes(ctx, config, entry) {
  const ws = ctx.webServer;
  const editor = ctx.configEditor;
  // Cordis 注入的上下方只在 inject 回调同步执行期间处于 active 状态；
  // 异步任务（setImmediate 的报告生成）与部分请求回调里再读 ctx.llm / ctx.web /
  // ctx.attachments 等硬依赖 getter 会抛 "cannot get required service ... in inactive context"。
  // 因此在上下文仍活跃时一次性取出所需服务对象，后续一律经这个普通对象访问，
  // 不再跨异步边界重新读 ctx 的 getter。ws / editor / ctx.effect 仍用原 ctx。
  const svc = {
    connection: ctx.connection,
    workspaceRegistry: ctx.workspaceRegistry,
    llm: ctx.llm,
    attachments: ctx.attachments,
    web: ctx.web,
    webServer: ws,
  };

  // 注册独立窗口的临时凭证校验器（进程内只注册一次）。
  if (!standaloneAuthRegistered) {
    standaloneAuthRegistered = true;
    try { registerStandaloneAuth(ctx); } catch { standaloneAuthRegistered = false; }
  }

  if (!sharedState) {
    sharedState = {
      settings: normalizeSettings({ ...(config.settings || {}), workspaceDir: str(config.workspaceDir, '') || str(config.settings?.workspaceDir, '') }),
      presets: Array.isArray(config.presets) ? config.presets.map(normalizePreset) : [],
      runs: Array.isArray(config.runs) ? config.runs.slice(0, MAX_RUNS) : [],
    };
    sharedState.settings.workspaceDir = str(config.workspaceDir, '') || sharedState.settings.workspaceDir;
  }
  const state = sharedState;

  function snapshot() {
    return {
      workspaceDir: state.settings.workspaceDir,
      settings: state.settings,
      presets: state.presets,
      runs: state.runs.slice(0, MAX_RUNS),
    };
  }
  function persist() {
    const snap = snapshot();
    persistChain = persistChain.then(async () => {
      try {
        if (editor && entry && typeof editor.edit === 'function') {
          await editor.edit(entry, (cur) => ({ ...(cur && typeof cur === 'object' ? cur : {}), ...snap }));
        } else {
          Object.assign(config, snap);
        }
      } catch {
        Object.assign(config, snap);
      }
    });
    return persistChain;
  }
  // 启动清理与磁盘校正只在整个进程里做一次。inject 回调重入时绝不再跑，
  // 否则会把本进程正在跑的任务误标为中断（见上方说明）。
  if (!bootstrapped) {
    bootstrapped = true;
    let recovered = false;
    for (const r of state.runs) {
      if (r.status === 'running' || r.status === 'queued') {
        r.status = 'error';
        r.stage = '任务已中断';
        r.error = '宿主重启导致任务中断，请重新点击预设卡片生成。';
        r.finishedAt = nowIso();
        recovered = true;
      }
    }
    if (recovered) persist();

    // 启动时按磁盘实际文件校正历史记录（清理已被手工删除的旧报告，补齐 report 指针）。
    if (state.settings.workspaceDir) {
      reconcileRuns(state).then((changed) => { if (changed) persist(); }).catch(() => {});
    }
  }

  function log(run, msg) {
    if (!run) return;
    if (!Array.isArray(run.logs)) run.logs = [];
    run.logs.push(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`);
    if (run.logs.length > MAX_LOGS) run.logs = run.logs.slice(-MAX_LOGS);
    appendTaskLog(state.settings?.workspaceDir, run, msg);
  }

  ctx.effect(() => {
    const dispose = ws.register({
      kind: 'prefix',
      path: ROUTE,
      auth: standaloneAuthRule,
      handler: (req, res) => {
        handle(req, res, svc, state, { editor, entry, persist, log }).catch((err) => {
          if (res && !res.writableEnded) {
            json(res, 500, { error: '内部错误：' + shortText(err?.message || err), code: 'internal' });
          }
        });
      },
    });
    return dispose;
  });
}

async function handle(req, res, svc, state, helpers) {
  const connection = svc.connection;
  if (typeof connection?.requestRejection === 'function') {
    const rejection = connection.requestRejection(req);
    if (rejection) {
      res.writeHead(rejection);
      res.end();
      return;
    }
  }

  const url = new URL(req.url ?? '/', 'http://x');
  const rel = url.pathname.slice(ROUTE.length);

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (rel === '' || rel === '/' || rel === '/index.html') return serveIndex(req, res);
    if (rel.startsWith('/app.') || rel.startsWith('/static/')) return serveAsset(req, res, rel);
  }

  if (rel === '/api/state' && req.method === 'GET') return serveState(res, state);
  if (rel === '/api/deps' && req.method === 'GET') return json(res, 200, await checkDeps(state.settings));
  if (rel === '/api/models' && req.method === 'GET') return serveModels(res, svc);
  if (rel === '/api/groups' && req.method === 'GET') return serveGroups(res, state);

  // 启动独立窗口：签发短期凭证并拉起系统浏览器 --app 模式。必须由已鉴权
  // 的嵌入面板调用，避免任意本地页面借本服务开窗。
  if (rel === '/api/standalone/launch' && req.method === 'POST') {
    const token = mintStandaloneToken();
    const wsSvc = svc.webServer;
    let origin = '';
    try { if (wsSvc && typeof wsSvc.getOrigin === 'function') origin = wsSvc.getOrigin(); } catch {}
    if (!origin && wsSvc && wsSvc.port) origin = (wsSvc.protocol === 'https:' ? 'https' : 'http') + '://127.0.0.1:' + wsSvc.port;
    if (!origin) return json(res, 500, { error: '无法获取服务地址，请稍后重试。', code: 'no_origin' });
    const base = origin + ROUTE + '/';
    const target = base + '?dsh_wx_token=' + encodeURIComponent(token);
    try {
      const browser = await spawnStandaloneBrowser(target);
      return json(res, 200, { ok: true, browser: path.basename(browser), url: base });
    } catch (e) {
      return json(res, 500, { error: '启动独立窗口失败：' + shortText(e?.message || e), code: 'launch_failed' });
    }
  }

  if (rel === '/api/settings' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body || typeof body !== 'object' || !body.settings || typeof body.settings !== 'object') {
      return json(res, 400, { error: '设置内容无效，请检查后重试。', code: 'bad_request' });
    }
    const oldDir = state.settings.workspaceDir;
    state.settings = normalizeSettings(body.settings);
    if (!state.settings.workspaceDir && oldDir) state.settings.workspaceDir = oldDir;
    await helpers.persist();
    return json(res, 200, { ok: true, settings: state.settings });
  }

  if (rel === '/api/workspace' && req.method === 'POST') {
    const body = await readJson(req);
    const dir = str(body?.dir, '');
    if (!dir) return json(res, 400, { error: '请先选择或填写工作区文件夹路径。', code: 'bad_request' });
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.mkdir(path.join(dir, 'reports'), { recursive: true });
      const wsr = svc.workspaceRegistry;
      if (wsr && typeof wsr.create === 'function') {
        try { await wsr.create(dir, '微信聊天记录分析'); } catch {}
      }
      state.settings.workspaceDir = dir;
      await helpers.persist();
      return json(res, 200, { ok: true, workspaceDir: dir, dir });
    } catch (e) {
      return json(res, 500, { error: '创建工作区失败：' + shortText(e?.message || e), code: 'workspace_failed' });
    }
  }

  if (rel === '/api/check-deps' && req.method === 'POST') {
    return json(res, 200, await checkDeps(state.settings));
  }

  if (rel === '/api/configure' && req.method === 'POST') {
    return json(res, 200, await configureEnv(state.settings));
  }

  if (rel === '/api/presets' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body || !body.preset || typeof body.preset !== 'object') {
      return json(res, 400, { error: '预设内容无效，请检查后重试。', code: 'bad_request' });
    }
    const p = normalizePreset(body.preset);
    if (!p.group.id && !p.group.name) {
      return json(res, 400, { error: '请选择一个微信群，或手动填写群名称/群 ID。', code: 'bad_request' });
    }
    if (!p.group.id) p.group.id = p.group.name;
    const idx = state.presets.findIndex((x) => x.id === p.id);
    if (idx >= 0) state.presets[idx] = p;
    else state.presets.unshift(p);
    await helpers.persist();
    return json(res, 200, { ok: true, preset: p, presets: state.presets });
  }

  if (rel === '/api/presets/delete' && req.method === 'POST') {
    const body = await readJson(req);
    const id = str(body?.id, '');
    state.presets = state.presets.filter((p) => p.id !== id);
    await helpers.persist();
    return json(res, 200, { ok: true, presets: state.presets });
  }

  if (rel === '/api/templates' && req.method === 'GET') {
    return json(res, 200, {
      ok: true,
      defaultModules: defaultModules(),
      templates: BUILTIN_TEMPLATES.map((t) => ({
        id: t.id,
        name: t.name,
        description: t.description,
        timeRange: t.timeRange,
        modules: t.modules
          .map((k) => DEFAULT_MODULES.find((m) => m.key === k))
          .filter(Boolean)
          .map((m) => ({ ...m })),
      })),
    });
  }

  // 让 agent 分析已有文件 / 图片 / 网页，解析生成新的分析模块模板。
  if (rel === '/api/templates/generate' && req.method === 'POST') {
    return serveGenerateTemplate(req, res, svc, state);
  }

  // 终止正在运行/排队中的任务：置为 cancelled 并通过 AbortController 中断 LLM/子进程。
  const cancelMatch = rel.match(/^\/api\/runs\/([^/]+)\/cancel$/);
  if (cancelMatch && req.method === 'POST') {
    const id = cancelMatch[1];
    if (!SAFE_ID.test(id)) return json(res, 400, { error: '任务编号无效。', code: 'bad_request' });
    const run = state.runs.find((r) => r.id === id);
    if (!run || (run.status !== 'running' && run.status !== 'queued')) {
      return json(res, 409, { error: '任务不在运行状态，无法终止。', code: 'run_not_active' });
    }
    run.status = 'cancelled';
    run.stage = '已终止';
    run.error = '用户主动终止';
    run.finishedAt = nowIso();
    helpers.log(run, '任务已被用户终止');
    const ac = runningControllers.get(id);
    if (ac) ac.abort();
    await helpers.persist();
    return json(res, 200, { ok: true, run: publicRun(run) });
  }

  // 删除一条历史报告：同时删除状态记录与磁盘产物目录，保证两者一致。
  if (rel === '/api/runs/delete' && req.method === 'POST') {
    return serveDeleteRun(req, res, state, helpers);
  }

  // 以磁盘实际文件状态为准，校正历史记录（缺失产物的标记或移除）。
  if (rel === '/api/runs/sync' && req.method === 'POST') {
    const changed = await reconcileRuns(state);
    if (changed) await helpers.persist();
    return json(res, 200, { ok: true, runs: state.runs.map(publicRun), changed });
  }

  if (rel === '/api/run' && req.method === 'POST') {
    const body = await readJson(req);
    const presetId = str(body?.presetId, '');
    const rebuildRunId = str(body?.rebuildRunId, '');
    const preset = state.presets.find((p) => p.id === presetId);
    let base = preset;
    if (!base && rebuildRunId) {
      const old = state.runs.find((r) => r.id === rebuildRunId);
      if (old?.presetSnapshot) base = normalizePreset(old.presetSnapshot);
    }
    if (!base) {
      return json(res, 400, { error: '找不到该预设，可能已被删除。请重新创建预设后再试。', code: 'preset_not_found' });
    }
    if (!state.settings.workspaceDir) {
      return json(res, 409, { error: '请先在首页设置工作区文件夹，再生成报告。', code: 'no_workspace' });
    }
    const running = state.runs.find((r) => r.presetId === base.id && (r.status === 'running' || r.status === 'queued'));
    if (running && !rebuildRunId) {
      return json(res, 200, { ok: true, run: running });
    }
    const run = {
      id: randomUUID(),
      presetId: base.id,
      presetName: base.name,
      group: base.group,
      status: 'running',
      stage: '正在准备',
      progress: 2,
      message: '任务已创建，正在准备取数…',
      createdAt: nowIso(),
      finishedAt: null,
      error: '',
      logs: [],
      presetSnapshot: base,
      report: null,
    };
    // AbortController 必须在首次 await persist() 之前注册：否则“任务创建后、
    // controller 注册前”的取消请求会找不到 controller 而 abort 不到任何东西，
    // 随后 executeRun 仍照常启动（取消窗口竞态）。
    const ac = new AbortController();
    runningControllers.set(run.id, ac);
    helpers.log(run, `开始生成：${base.name}（${base.group.name || base.group.id}）`);
    state.runs.unshift(run);
    if (state.runs.length > MAX_RUNS) state.runs.length = MAX_RUNS;
    await helpers.persist();
    // 异步执行，不阻塞前端响应；前端通过轮询 /api/state 获取进度。
    // 若任务在排队期已被标记 cancelled，则不再启动取数子进程。
    setImmediate(() => {
      if (run.status === 'cancelled') return;
      executeRun(run.id, svc, state, helpers, ac.signal).catch((e) => {
        if (ac.signal.aborted || isAbort(e)) {
          // 主动终止：executeRun 已置为 cancelled，不覆盖为 error、不写报告。
          helpers.log(run, '任务已终止');
          helpers.persist();
          return;
        }
        run.status = 'error';
        run.error = '任务失败：' + shortText(e?.message || e);
        run.finishedAt = nowIso();
        helpers.log(run, run.error);
        helpers.persist();
      }).finally(() => {
        runningControllers.delete(run.id);
      });
    });
    return json(res, 200, { ok: true, run: publicRun(run) });
  }

  const revealMatch = rel.match(/^\/api\/runs\/([^/]+)\/reveal$/);
  if (revealMatch && req.method === 'POST') {
    const id = revealMatch[1];
    if (!SAFE_ID.test(id)) return json(res, 400, { error: '任务编号无效。', code: 'bad_request' });
    const run = state.runs.find((r) => r.id === id);
    const base = state.settings.workspaceDir;
    let target = base;
    if (run && base) {
      const candidate = path.join(base, 'reports', id);
      try { if ((await fs.stat(candidate)).isDirectory()) target = candidate; } catch {}
    }
    if (!target) return json(res, 409, { error: '尚未设置工作区，无法打开输出目录。', code: 'no_workspace' });
    try {
      const p = spawn(process.platform === 'win32' ? 'explorer.exe' : 'open', [target], { detached: true, stdio: 'ignore', windowsHide: true });
      p.on('error', () => {});
      p.unref?.();
      return json(res, 200, { ok: true, dir: target });
    } catch (e) {
      return json(res, 500, { error: '打开目录失败：' + shortText(e?.message || e), code: 'reveal_failed' });
    }
  }

  // 只返回解析后的输出目录，由客户端用受支持的 desktopFiles 服务打开；
  // 上面的 /reveal 保留为服务端兜底（spawn explorer/open）。
  const dirMatch = rel.match(/^\/api\/runs\/([^/]+)\/dir$/);
  if (dirMatch && req.method === 'GET') {
    const id = dirMatch[1];
    if (!SAFE_ID.test(id)) return json(res, 400, { error: '任务编号无效。', code: 'bad_request' });
    const base = state.settings.workspaceDir;
    if (!base) return json(res, 409, { error: '尚未设置工作区，无法定位输出目录。', code: 'no_workspace' });
    let target = path.join(base, 'reports', id);
    try { if (!(await fs.stat(target)).isDirectory()) target = base; } catch { target = base; }
    return json(res, 200, { ok: true, dir: target });
  }

  const htmlMatch = rel.match(/^\/api\/runs\/([^/]+)\/(html|png)$/);
  if (htmlMatch && req.method === 'GET') {
    const id = SAFE_ID.test(htmlMatch[1]) ? htmlMatch[1] : '';
    return serveReportFile(res, state, id, htmlMatch[2]);
  }

  return json(res, 404, { error: '未找到该接口：' + rel, code: 'not_found' });
}

function publicRun(r) {
  if (!r) return r;
  const { presetSnapshot, ...rest } = r;
  return rest;
}

/* ------------------------------------------------------------------ *
 * 历史记录与文件同步 / 删除 / 模板解析生成
 * ------------------------------------------------------------------ */

function runDir(state, id) {
  if (!state?.settings?.workspaceDir || !SAFE_ID.test(String(id || ''))) return '';
  return path.join(state.settings.workspaceDir, 'reports', id);
}

/**
 * 以磁盘实际文件为准校正历史记录：
 *  - 已 done 但报告文件缺失 → 从记录里移除（文件与历史保持同步）。
 *  - report 字段里的存在性与实际不一致 → 修正 htmlUrl/pngUrl。
 *  - 产物目录存在但 report 指针为空且状态 done → 补齐指针。
 * 返回是否发生变化。注意：不删除仍在 running/queued 的任务。
 */
async function reconcileRuns(state) {
  let changed = false;
  const kept = [];
  for (const run of state.runs) {
    if (run.status === 'running' || run.status === 'queued') { kept.push(run); continue; }
    const dir = runDir(state, run.id);
    let htmlExists = false;
    let pngExists = false;
    if (dir) {
      try { htmlExists = (await fs.stat(path.join(dir, 'report.html'))).isFile(); } catch {}
      try { pngExists = (await fs.stat(path.join(dir, 'report.png'))).isFile(); } catch {}
    }
    const hadReport = !!(run.report && (run.report.htmlUrl || run.report.pngUrl));
    if (run.status === 'done' && !htmlExists && !pngExists) {
      // 报告产物已不在磁盘上：移除这条历史，避免卡片点了没文件。
      changed = true;
      continue;
    }
    if (run.report) {
      const wantHtml = htmlExists ? `${ROUTE}/api/runs/${run.id}/html` : '';
      const wantPng = pngExists ? `${ROUTE}/api/runs/${run.id}/png` : '';
      if (run.report.htmlUrl !== wantHtml || run.report.pngUrl !== wantPng) {
        run.report = { ...run.report, htmlUrl: wantHtml, pngUrl: wantPng };
        changed = true;
      }
    } else if (hadReport === false && (htmlExists || pngExists) && run.status === 'done') {
      run.report = {
        htmlUrl: htmlExists ? `${ROUTE}/api/runs/${run.id}/html` : '',
        pngUrl: pngExists ? `${ROUTE}/api/runs/${run.id}/png` : '',
      };
      changed = true;
    }
    kept.push(run);
  }
  if (changed) state.runs = kept.slice(0, MAX_RUNS);
  return changed;
}

async function serveDeleteRun(req, res, state, helpers) {
  const body = await readJson(req);
  const id = str(body?.id, '');
  if (!SAFE_ID.test(id)) return json(res, 400, { error: '任务编号无效。', code: 'bad_request' });
  const idx = state.runs.findIndex((r) => r.id === id);
  if (idx < 0) {
    // 记录已不存在也视作成功（幂等），并顺带同步一次。
    const changed = await reconcileRuns(state);
    if (changed) await helpers.persist();
    return json(res, 200, { ok: true, runs: state.runs.map(publicRun), removed: false });
  }
  const run = state.runs[idx];
  if (run.status === 'running' || run.status === 'queued') {
    return json(res, 409, { error: '该任务仍在生成中，请等完成后再删除。', code: 'run_active' });
  }
  const dir = runDir(state, id);
  let removedFiles = false;
  if (dir) {
    try {
      const st = await fs.stat(dir);
      if (st.isDirectory()) { await fs.rm(dir, { recursive: true, force: true }); removedFiles = true; }
    } catch {}
  }
  state.runs.splice(idx, 1);
  await helpers.persist();
  return json(res, 200, { ok: true, runs: state.runs.map(publicRun), removed: true, removedFiles, dir: removedFiles ? dir : '' });
}

/** 读取来源材料（文件或网页），转为送入模型的文本/图片块。 */
async function readTemplateSource(svc, src, run) {
  const blocks = [];
  const kind = str(src?.kind, 'text');
  if (kind === 'url') {
    const url = str(src?.url, '');
    if (!/^https?:\/\//i.test(url)) throw new Error('网页地址须以 http:// 或 https:// 开头。');
    const web = svc.web;
    if (!web || typeof web.fetch !== 'function') throw new Error('当前环境不支持读取网页，请改用文件或图片。');
    const res = await web.fetch({ url }, undefined);
    const content = str(res?.content || res?.text || res?.markdown || (res?.data && (res.data.content || res.data.text)), '');
    if (!content) throw new Error('网页没有可解析的正文内容。');
    blocks.push({ type: 'text', text: `[网页：${url}]\n${cap(stripHtml(content), 18000)}` });
    helpersLogSafe(run, `已解析网页：${url}`);
    return blocks;
  }
  // 文件 / 图片：body 里带 base64 data（前端 FileReader 读入）。
  const name = str(src?.name, '附件');
  const dataUrl = str(src?.data, '');
  const m = dataUrl.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
  if (!m) throw new Error(`来源「${name}」缺少可解析的数据。`);
  const mediaType = m[1] || 'application/octet-stream';
  const isB64 = !!m[2];
  let buf = isB64 ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8');
  if (buf.length > 12 * 1024 * 1024) throw new Error(`来源「${name}」超过 12MB，请先精简后再解析。`);
  if (/^image\//i.test(mediaType)) {
    const attachments = svc.attachments;
    if (attachments && typeof attachments.saveImage === 'function') {
      try {
        const ref = await attachments.saveImage({ data: new Uint8Array(buf), mediaType, name });
        blocks.push({ type: 'image', attachment: ref });
        helpersLogSafe(run, `已解析图片：${name}`);
        return blocks;
      } catch (e) {
        blocks.push({ type: 'text', text: `[图片「${name}」无法送入视觉模型：${shortText(e?.message || e, 120)}]` });
        return blocks;
      }
    }
    blocks.push({ type: 'text', text: `[图片「${name}」：当前环境不支持图片输入]` });
    return blocks;
  }
  // 文本类文件：按 UTF-8 读取；HTML 去标签。
  let text = buf.toString('utf8');
  if (/\.html?$/i.test(name) || /html/i.test(mediaType)) text = stripHtml(text);
  if (!text.trim()) throw new Error(`来源「${name}」没有可读取的文本内容。`);
  blocks.push({ type: 'text', text: `[文件：${name}]\n${cap(text, 18000)}` });
  helpersLogSafe(run, `已解析文件：${name}`);
  return blocks;
}

function stripHtml(s) {
  return String(s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s{2,}/g, ' ').trim();
}

function helpersLogSafe(run, msg) {
  if (run && typeof run.__log === 'function') run.__log(msg);
}

// 模板模块名称归一化：去首尾空白后统一大小写，用于查重（中文标签按字面比较）。
function normalizeTemplateLabel(s) {
  return String(s || '').trim().toLowerCase();
}

async function serveGenerateTemplate(req, res, svc, state) {
  const body = await readJson(req);
  const sources = Array.isArray(body?.sources) ? body.sources.slice(0, 8) : [];
  const promptHint = str(body?.prompt, '');
  const stylePrefix = STYLES[normalizeStyle(body?.style)] || '';
  if (!sources.length && !promptHint) {
    return json(res, 400, { error: '请至少提供一个文件、图片、网页链接或一段文字说明。', code: 'bad_request' });
  }

  const parts = [];
  for (const src of sources) {
    try {
      const s = src && typeof src === 'object' ? src : {};
      const kind = str(s.kind, 'text');
      if (kind === 'url') {
        let urlText = str(s.text || s.url, '');
        if (!urlText) continue;
        // 若宿主提供 web.fetch，用它抓取网页正文；否则退回用户粘贴的文本。
        const web = svc.web;
        if (web && typeof web.fetch === 'function' && /^https?:\/\//i.test(urlText)) {
          try {
            const got = await web.fetch({ url: urlText }, new AbortController().signal);
            const content = got && (got.content ?? got.text ?? got.markdown);
            if (content) urlText = `${urlText}\n${cap(stripHtml(String(content)), 12000)}`;
          } catch (e) {
            urlText = `${urlText}\n（网页抓取失败：${shortText(e?.message || e, 100)}）`;
          }
        }
        parts.push({ type: 'text', text: `[网页来源]\n${cap(urlText, 14000)}` });
      } else if (kind === 'image' || (kind === 'file' && /^image\//i.test(str(s.mediaType, '')))) {
        const fakeRun = { __log: () => {} };
        try { parts.push(...(await readTemplateSource(svc, { ...s, kind: 'image' }, fakeRun))); }
        catch (e) { parts.push({ type: 'text', text: `[图片无法解析：${shortText(e?.message || e, 120)}]` }); }
      } else {
        // text / file
        try {
          if (str(s.data, '')) parts.push(...(await readTemplateSource(svc, s, { __log: () => {} })));
          else parts.push({ type: 'text', text: `[${str(s.name, '来源')}]\n${cap(str(s.text, ''), 14000)}` });
        } catch (e) {
          parts.push({ type: 'text', text: `[来源无法解析：${shortText(e?.message || e, 120)}]` });
        }
      }
    } catch (e) {
      parts.push({ type: 'text', text: `[来源解析失败：${shortText(e?.message || e, 120)}]` });
    }
  }
  if (promptHint) parts.push({ type: 'text', text: `[用户的模板要求]\n${cap(promptHint, 4000)}` });

  const system = [
    stylePrefix ? stylePrefix + '\n（以上为模板设计时的语气/取向参考，不影响下面的 JSON 结构约束。）' : '',
    '你是分析报告模板设计助手。根据用户提供的文件/图片/网页内容与要求，提炼出一组「分析模块」模板。',
    '输出必须是一个 JSON 对象：{"name":"模板名称","description":"一句话说明","modules":[{"label":"模块名","requirement":"具体到可直接执行的分析要求","enabled":true}]}。',
    '最多返回 8 个模块（至少 2 个）；每个 label 为 2-40 个字符且互不重复（去除首尾空白后不区分大小写比较），每个 requirement 为 8-800 个字符，必须具体可执行，不要使用「模块1」之类的占位符或空泛套话。requirement 要说明分析角度、输出形式、是否引用原文，称呼只用群内显示名；不要输出真实姓名或单位信息；只输出 JSON，不要代码块与解释。',
  ].filter(Boolean).join('\n');
  const messages = [{ role: 'user', content: parts }];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180000);
  let text = '';
  let fail = '';
  let sawThinking = false;
  try {
    const llm = svc.llm;
    if (!llm || typeof llm.stream !== 'function') throw new Error('模型服务不可用。');
    const provider = state.settings.provider || defaultSettings().provider;
    const model = state.settings.model || defaultSettings().model;
    // 与 callLLM 保持一致：关闭思考的模型必须显式传 reasoningEffort:'off'，
    // 否则思考型模型把全部输出放进 reasoning delta，text-delta 为空。
    let reasoningEffort;
    if (!state.settings.thinking && (await modelCanDisableThinking(svc, provider, model))) reasoningEffort = 'off';
    const stream = llm.stream({
      provider,
      model,
      system,
      messages,
      signal: controller.signal,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    });
    for await (const chunk of stream) {
      if (!chunk || typeof chunk !== 'object') continue;
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
      if (chunk.type === 'reasoning-delta' || chunk.type === 'thinking-delta') sawThinking = true;
      if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
        const f = chunk.reason.failure;
        fail = str(f?.message, typeof f === 'string' ? f : '') || '模型返回错误';
      }
    }
  } catch (e) {
    return json(res, 500, { error: '生成模板失败：' + shortText(e?.message || e, 200), code: 'generate_failed' });
  } finally {
    clearTimeout(timer);
  }
  if (!text && fail) {
    return json(res, 502, { error: '生成模板失败：' + shortText(fail, 200), code: 'generate_failed' });
  }
  if (!text) {
    const hint = sawThinking
      ? '模型只返回了思考内容，未生成正文，请换用非思考模型或在设置中开启思考后重试。'
      : '模型未返回正文，请补充更明确的要求后重试。';
    return json(res, 502, { error: hint, code: 'empty_template' });
  }
  const obj = parseLoose(text);
  const rawModules = (Array.isArray(obj) ? obj : (Array.isArray(obj?.modules) ? obj.modules : []))
    .filter((m) => m && typeof m === 'object');
  const charLen = (s) => [...s].length;
  const seenLabels = new Set();
  const list = [];
  let invalid = '';
  for (let i = 0; i < rawModules.length && i < 8; i++) {
    const m = rawModules[i];
    const label = str(m.label, '');
    const requirement = str(m.requirement, '');
    const n = i + 1;
    // 空模块（无名称且无要求）视为未返回，跳过；其余缺项一律报错，不静默丢弃。
    if (!label && !requirement) continue;
    if (!label) { invalid = `分析模块 ${n}：缺少字段名称。`; break; }
    if (!requirement) { invalid = `分析模块 ${n}（${label}）：缺少分析要求。`; break; }
    if (charLen(label) > 40) { invalid = `分析模块名称过长（>40 字）：「${shortText(label, 40)}」。请重新生成更简洁的模块名称。`; break; }
    if (charLen(requirement) > 800) { invalid = '模块要求过长（>800 字），请重新生成更简洁的模板。'; break; }
    if (charLen(label) < 2) { invalid = `分析模块 ${n}：名称至少需要 2 个字。「${label}」过短，疑似占位符。`; break; }
    if (charLen(requirement) < 8) { invalid = `分析模块 ${n}（${label}）：分析要求至少需要 8 个字，当前内容过短或过于空泛。`; break; }
    const key = normalizeTemplateLabel(label);
    if (seenLabels.has(key)) { invalid = `分析模块名称「${label}」重复了，请重新生成不重复的模块名称。`; break; }
    seenLabels.add(key);
    list.push({ key: `gen-${n}`, label, requirement, enabled: m.enabled !== false });
  }
  if (invalid) {
    return json(res, 502, { error: invalid, code: 'empty_template' });
  }
  if (list.length < 2) {
    return json(res, 502, { error: '模型返回的可用模块不足 2 个，请补充更明确的要求后重试。', code: 'empty_template' });
  }
  const warning = rawModules.length > 8
    ? `模型返回了 ${rawModules.length} 个模块，已保留前 8 个。`
    : '';
  return json(res, 200, {
    ok: true,
    name: str(obj?.name, '自定义模板').slice(0, 40) || '自定义模板',
    description: str(obj?.description, '').slice(0, 120),
    modules: list,
    ...(warning ? { warning } : {}),
  });
}

function serveState(res, state) {
  return json(res, 200, {
    ok: true,
    settings: state.settings,
    hasWorkspace: !!state.settings.workspaceDir,
    workspaceDir: state.settings.workspaceDir,
    wechatDataDir: '',
    presets: state.presets,
    runs: state.runs.map(publicRun),
    deps: null,
  });
}

async function serveIndex(req, res) {
  let html;
  try {
    html = await fs.readFile(path.join(DIST, 'index.html'), 'utf8');
  } catch {
    return json(res, 500, { error: '界面文件缺失，请确认插件 dist 目录完整。', code: 'dist_missing' });
  }
  html = html.replace(/<head[^>]*>/i, (m) => m + `<base href="${ROUTE}/">`);
  const buf = Buffer.from(html, 'utf8');
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'content-type': MIME['.html'], 'content-length': buf.length });
    res.end();
    return;
  }
  text(res, 200, buf, MIME['.html']);
}

async function serveAsset(req, res, rel) {
  const relPath = rel.replace(/^\/static\//, '');
  const target = path.normalize(path.join(DIST, relPath));
  if (target !== DIST && !target.startsWith(DIST + path.sep)) {
    return json(res, 403, { error: '禁止访问', code: 'forbidden' });
  }
  let data;
  try { data = await fs.readFile(target); } catch {
    return json(res, 404, { error: '未找到静态资源', code: 'not_found' });
  }
  const ext = path.extname(target).toLowerCase();
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'content-length': data.length });
    res.end();
    return;
  }
  text(res, 200, data, MIME[ext] || 'application/octet-stream');
}

async function serveReportFile(res, state, id, kind) {
  if (!id) return json(res, 400, { error: '任务编号无效。', code: 'bad_request' });
  const file = path.join(state.settings.workspaceDir, 'reports', id, kind === 'html' ? 'report.html' : 'report.png');
  try {
    const data = await fs.readFile(file);
    return text(res, 200, data, kind === 'html' ? MIME['.html'] : MIME['.png']);
  } catch {
    return json(res, 404, { error: kind === 'html' ? '报告 HTML 尚未生成或已被移动。' : '报告长图尚未生成（可能未勾选 PNG 输出）。', code: 'report_missing' });
  }
}

async function serveModels(res, svc) {
  const llm = svc.llm;
  if (!llm || typeof llm.listProviders !== 'function') {
    return json(res, 200, { ok: true, providers: [], models: [], error: '模型服务暂不可用，可使用设置中的默认模型。' });
  }
  try {
    const providers = await llm.listProviders();
    const models = [];
    for (const p of providers || []) {
      let list = [];
      try { list = await llm.listModels(p.id); } catch {}
      for (const m of list || []) {
        models.push({ provider: m.provider ?? p.id, id: m.id, name: m.name ?? m.id, description: m.description ?? null });
      }
    }
    return json(res, 200, { ok: true, providers: (providers || []).map((p) => ({ id: p.id, name: p.name })), models });
  } catch (e) {
    return json(res, 200, { ok: true, providers: [], models: [], error: '读取模型列表失败：' + shortText(e?.message || e) });
  }
}

async function listGroups(settings) {
  const cli = settings.weflowCliPath || defaultSettings().weflowCliPath;
  const r = await runCmd(findNode(), [cli, 'sessions', '-n', '1000', '--json'], 45000);
  const obj = extractJson(r.out);
  const arr = obj?.sessions || obj?.data || [];
  const map = new Map();
  for (const s of Array.isArray(arr) ? arr : []) {
    const id = str(s?.username, str(s?.talker, str(s?.id, '')));
    if (!id || !/@chatroom$/.test(id)) continue;
    const name = str(s?.displayName, str(s?.nickName, str(s?.name, id)));
    const ts = Number(s?.sortTimestamp || s?.lastTimestamp || 0);
    const prev = map.get(id);
    if (!prev || ts > prev.ts) map.set(id, { id, name, ts });
  }
  return [...map.values()].sort((a, b) => b.ts - a.ts).map(({ id, name }) => ({ id, name }));
}

async function serveGroups(res, state) {
  const settings = state.settings;
  let groups = [];
  let error = '';
  try {
    groups = await listGroups(settings);
  } catch (e) {
    error = '读取微信群列表失败：' + shortText(e?.message || e);
  }
  if (!groups.length) {
    const seen = new Map();
    for (const p of state.presets) {
      if (p.group?.id) seen.set(p.group.id, { id: p.group.id, name: p.group.name || p.group.id });
    }
    groups = [...seen.values()];
    if (!error) error = '未从本机微信读取到微信群；可在预设编辑器中手动填写群名称或群 ID。';
  }
  return json(res, 200, { ok: true, groups, error });
}

/* ------------------------------------------------------------------ *
 * 依赖检测 / 一键配置
 * ------------------------------------------------------------------ */

async function importCheck(py, mod) {
  if (!(await isFile(py))) return { ok: false, detail: '未找到 Python：' + (py || '未设置') };
  const r = await runCmd(py, ['-c', `import ${mod}; print("OK")`], 12000);
  const ok = r.code === 0 && /\bOK\b/.test(r.out);
  return { ok, detail: ok ? `可导入 ${mod}（${py}）` : `无法导入 ${mod}：${shortText(r.err || r.out || '未知错误', 160)}` };
}

async function checkDeps(settings) {
  const d = defaultSettings();
  const cli = settings.weflowCliPath || d.weflowCliPath;
  const venv = settings.venvPythonPath || d.venvPythonPath;
  const render = settings.renderPythonPath || d.renderPythonPath;
  const cfgPath = settings.weflowConfigPath || d.weflowConfigPath;
  const items = [];

  const cliOk = await isFile(cli);
  items.push({
    key: 'weflowCli', label: 'weflow-cli',
    ok: cliOk,
    detail: cliOk ? `已就绪：${cli}` : `未找到 weflow-cli（${cli}）。请先安装，或在设置中填写 cli.cjs 路径。`,
  });

  for (const [key, label, mod] of [
    ['sqlcipher3', 'sqlcipher3（读取微信库）', 'sqlcipher3'],
    ['cryptography', 'cryptography（解密密钥）', 'cryptography'],
  ]) {
    const r = await importCheck(venv, mod);
    items.push({ key, label, ok: r.ok, detail: r.detail });
  }

  const rp = await importCheck(render, 'playwright');
  const rp2 = rp.ok ? await importCheck(render, 'PIL') : rp;
  items.push({ key: 'playwright', label: 'Playwright（渲染长图）', ok: rp2.ok, detail: rp2.ok ? 'Playwright 与 Pillow 均可导入。' : rp2.detail });

  let cfg = null;
  if (await isFile(cfgPath)) {
    try { cfg = JSON.parse(await fs.readFile(cfgPath, 'utf8')); } catch {}
  }
  const cfgOk = !!(cfg && cfg.ntDbPath && cfg.contactDbPath && cfg.ntKey && cfg.contactKey);
  items.push({
    key: 'wechatConfig', label: '微信配置与密钥',
    ok: cfgOk,
    detail: cfgOk ? 'weflow 配置与密钥已就绪（密钥内容不展示）。' : '未找到有效的 weflow 配置/密钥。请在终端运行 weflow-cli init 完成初始化。',
  });

  const contact = str(cfg?.contactDbPath, '');
  const dbOk = contact ? await isFile(contact) : false;
  items.push({
    key: 'contactDb', label: '联系人数据库 contact.db',
    ok: dbOk,
    detail: dbOk ? 'contact.db 可读（仅只读访问）。' : '未找到 contact.db，请确认微信客户端已登录且数据目录有效。',
  });

  const allOk = items.every((i) => i.ok);
  return { ok: allOk, allOk, items, checkedAt: nowIso() };
}

async function configureEnv(settings) {
  const log = [];
  const d = defaultSettings();
  const cli = settings.weflowCliPath || d.weflowCliPath;
  const venv = settings.venvPythonPath || d.venvPythonPath;
  const render = settings.renderPythonPath || d.renderPythonPath;
  const node = findNode();

  if (!(await isFile(cli))) {
    log.push('未找到 weflow-cli：' + cli);
    log.push('请先安装 weflow-cli（例如 npm 安装），或到「设置 · 数据源」填写正确的 cli.cjs 路径。');
    return { ...(await checkDeps(settings)), log };
  }

  log.push('第一步：检查/创建 weflow-cli 自管 Python 环境…');
  const setup = await runCmd(node, [cli, 'setup', '--yes', '--non-interactive', '--json'], 600000);
  log.push('setup 退出码：' + setup.code);
  const sj = extractJson(setup.out);
  if (sj?.error?.message) log.push('setup 提示：' + shortText(sj.error.message, 200));
  if (setup.err.trim()) log.push('setup 输出：' + shortText(setup.err.trim().split(/\r?\n/).slice(-4).join(' | '), 300));

  const rp = await importCheck(render, 'playwright');
  if (!rp.ok && await isFile(render)) {
    log.push('第二步：渲染环境缺少 playwright/Pillow，尝试安装…');
    const pip = await runCmd(render, ['-m', 'pip', 'install', '--quiet', 'playwright', 'pillow'], 420000);
    log.push('pip 退出码：' + pip.code + (pip.code !== 0 ? '（' + shortText(pip.err || pip.out, 200) + '）' : ''));
  } else if (rp.ok) {
    log.push('第二步：渲染环境已就绪，跳过安装。');
  } else {
    log.push('第二步：未找到渲染用 Python，请在设置中填写装有 Playwright/Pillow 的解释器路径。');
  }

  const cfgPath = settings.weflowConfigPath || d.weflowConfigPath;
  if (!(await isFile(cfgPath))) {
    log.push('注意：weflow 配置尚未初始化，请在交互终端运行 `weflow-cli init` 提取本机微信密钥。');
  }

  const fresh = await checkDeps(settings);
  log.push(fresh.allOk ? '配置完成：所有检查项均已就绪。' : '配置结束：仍有检查项未就绪，请查看下方明细与日志。');
  return { ...fresh, log };
}

/* ------------------------------------------------------------------ *
 * 模型分析
 * ------------------------------------------------------------------ */

const ANALYST_SYSTEM = [
  '你是一名严谨的中文微信群聊记录分析师。',
  '硬性规则：',
  '1) 只能使用输入材料中出现的「发言人昵称」，严禁使用真实姓名、单位、备注名（例如 W_ 开头的备注）、wxid 或任何输入中没有的名字。',
  '2) 所有输出必须是简体中文；引用必须逐字摘自原文，不得改写、拼接或编造。',
  '3) 只输出一个合法 JSON 对象，不要 Markdown 代码块、不要解释文字。',
  '4) 若材料不足以支撑某项，宁可留空数组或写「材料中未见明确记录」，不得臆测。',
  '5) 严禁重复：同一句原文引用、同一段证据或高度相似的表述，最多只能出现在一个模块/板块/画像中；为不同板块选用互不重叠的证据，宁可少写也不要复用已用过的引文。',
  '分析框架（用业内通用结构，不写噱头话术）：',
  '6) 群级深读用「议题—立场—证据」：点明核心议题、主要立场分歧，每个立场配群内显示名与逐字证据，并梳理关键事件时间线。',
  '7) 成员画像用「角色—行为—影响」：说明该成员在群中扮演的角色、典型行为模式、对群氛围/决策的影响，须基于其本人真实发言。',
  '8) 自定义模块尽量输出结构化结论-证据卡：每条结论含 claim（结论）、evidence（数组，每项 source=群内显示名+时间、quote=逐字原文片段）、confidence（高/中/低）；复杂模块可用 framework + dimensions[{name,finding,evidence}]。每条结论至少 1 条可溯源依据，不得编造。',
  '9) 命名合规优先：本人一律用传入的 selfLabel（可能为空，由引擎推断），其余只用群内显示名，禁止实名/单位/wxid。',
  '兼容性：若任务只要求纯文本 content 字段，按任务指定的旧 schema 输出即可；结构化字段是加分项，不得因追求结构而破坏任务要求的 JSON 键名。',
].join('\n');

// 分析风格：只改语气/取向，不注入任何 JSON 结构约束（结构规则由 ANALYST_SYSTEM 负责）。
const STYLES = {
  neutral: '',
  sharp: '分析风格：毒舌。语言犀利、一针见血，适度讽刺与吐槽，直指问题本质；但只针对内容与观点，不得人身攻击、不得捏造事实。',
  calm: '分析风格：冷静克制。剥离情绪渲染，只谈可核实的事实、结构与因果，措辞平实客观。',
  contrarian: '分析风格：杠精。刻意质疑群内主流共识，主动寻找反例、漏洞与被忽略的假设，给出唱反调的解读；但仍须基于原文，不得无中生有。',
  affirmative: '分析风格：肯定。多看积极面，强调群员的建设性贡献、善意与亮点，措辞鼓励、正向。',
  sycophant: '分析风格：舔狗。以夸张、花式的方式吹捧与赞美群员，语气讨好；仅供娱乐取向，仍不得捏造事实或编造原文没有的优点。',
};
const STYLE_ALIASES = {
  中立: 'neutral', 客观: 'neutral', default: 'neutral',
  毒舌: 'sharp', 犀利: 'sharp',
  冷静: 'calm', 克制: 'calm',
  杠精: 'contrarian', 质疑: 'contrarian',
  肯定: 'affirmative', 积极: 'affirmative',
  舔狗: 'sycophant', 吹捧: 'sycophant',
};
function normalizeStyle(v) {
  const s = str(v, 'neutral');
  if (Object.prototype.hasOwnProperty.call(STYLES, s)) return s;
  return STYLE_ALIASES[s] || 'neutral';
}
/** 风格前缀 + 固定结构约束；风格在前，保证不破坏“只输出 JSON”规则。 */
function analystSystem(preset) {
  const prefix = STYLES[normalizeStyle(preset?.style)] || '';
  return prefix ? prefix + '\n' + ANALYST_SYSTEM : ANALYST_SYSTEM;
}

function cap(text, limit = 24000) {
  const s = String(text ?? '');
  return s.length > limit ? s.slice(0, limit) + '\n…（内容过长，已截断）' : s;
}

function digest(msgs) {
  return msgs.map((m) => `#${m.idx ?? ''} [${m.time || ''}] ${m.speaker}：${m.text}`).join('\n');
}

function parseLoose(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  let s = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  const c = s.indexOf('[');
  const e = s.lastIndexOf(']');
  const candidates = [];
  if (a >= 0 && b > a) candidates.push(s.slice(a, b + 1));
  if (c >= 0 && e > c) candidates.push(s.slice(c, e + 1));
  for (const cand of candidates) {
    try {
      const v = JSON.parse(cand);
      if (v && typeof v === 'object') return v;
    } catch {}
  }
  return null;
}

async function modelCanDisableThinking(svc, provider, model) {
  const key = provider + '/' + model;
  modelCanDisableThinking.cache ||= new Map();
  const cache = modelCanDisableThinking.cache;
  if (cache.has(key)) return cache.get(key);
  let value = false;
  try {
    const info = await svc.llm?.resolveModelInfo?.(provider, model);
    const efforts = info?.reasoning?.efforts;
    if (Array.isArray(efforts)) value = efforts.some((x) => x && x.id === 'off');
  } catch {}
  cache.set(key, value);
  return value;
}

// 思考过程日志：单片段最长 180 字，每个 label 最多 3 条，合计不超过 540 字，避免刷屏挤掉关键状态日志。
const THINK_FRAGMENT_MAX = 180;
const THINK_LOG_MAX_PER_LABEL = 3;
const THINK_CAPTURE_MAX = THINK_FRAGMENT_MAX * THINK_LOG_MAX_PER_LABEL;
function sanitizeThinkingText(s) {
  let t = String(s ?? '').replace(/[\r\n]+/g, ' ').trim();
  // 脱敏：wxid / 邮箱 / 手机号打码（真实姓名与单位由 prompt 约束只用群内显示名）。
  t = t.replace(/wxid_[A-Za-z0-9_-]+/gi, 'wxid_***')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '***@***')
    .replace(/1[3-9]\d{9}/g, '1***');
  return t;
}

async function callLLM(svc, settings, userText, helpers, run, label, signal) {
  const llm = svc.llm;
  if (!llm || typeof llm.stream !== 'function') throw new Error('模型服务不可用，请在设置中确认模型配置。');
  if (signal?.aborted) { const e = new Error('任务已终止'); e.name = 'AbortError'; throw e; }
  const provider = settings.provider || defaultSettings().provider;
  const model = settings.model || defaultSettings().model;
  let reasoningEffort;
  if (!settings.thinking && (await modelCanDisableThinking(svc, provider, model))) reasoningEffort = 'off';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300000);
  // 外部取消（用户点终止）转发到内部控制器，让 llm.stream 抛 AbortError。
  if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });
  // 分析风格前缀来自当前预设快照，贯穿全部四个分析阶段。
  const system = analystSystem(run?.presetSnapshot);
  let text = '';
  let fail = '';
  // 思考过程采集：按 180 字切片写入 run.logs，每个 label 最多 3 条；先攒够一片再输出，末尾不足一片的单列一条。
  let thinkBuf = '';
  let thinkCaptured = 0;
  let thinkEmitted = 0;
  const flushThink = (force) => {
    if (!thinkBuf) return;
    while (thinkBuf.length >= THINK_FRAGMENT_MAX && thinkEmitted < THINK_LOG_MAX_PER_LABEL) {
      const piece = thinkBuf.slice(0, THINK_FRAGMENT_MAX);
      thinkBuf = thinkBuf.slice(THINK_FRAGMENT_MAX);
      thinkCaptured += piece.length;
      helpers.log(run, `[思考·${label}] ${sanitizeThinkingText(piece)}`);
      thinkEmitted++;
    }
    if (force && thinkBuf && thinkEmitted < THINK_LOG_MAX_PER_LABEL) {
      const piece = thinkBuf.slice(0, THINK_FRAGMENT_MAX);
      thinkBuf = '';
      thinkCaptured += piece.length;
      helpers.log(run, `[思考·${label}] ${sanitizeThinkingText(piece)}`);
      thinkEmitted++;
    }
    // 达到上限后丢弃后续思考碎片，只保留前 THINK_CAPTURE_MAX 字。
    if (thinkEmitted >= THINK_LOG_MAX_PER_LABEL) thinkBuf = '';
  };
  try {
    const stream = llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: cap(userText, 60000) }] }],
      signal: controller.signal,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    });
    for await (const chunk of stream) {
      if (!chunk || typeof chunk !== 'object') continue;
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
      // 推理/思考增量：字段与类型在不同通道间不统一，逐一兼容；攒够一片再写日志。
      if (thinkCaptured + thinkBuf.length < THINK_CAPTURE_MAX &&
          (chunk.type === 'reasoning' || chunk.type === 'thinking' || chunk.type === 'reasoning-delta' ||
           typeof chunk.reasoning === 'string') &&
          chunk.type !== 'text-delta') {
        const d = typeof chunk.delta === 'string' ? chunk.delta
          : typeof chunk.text === 'string' && chunk.type !== 'text-delta' ? chunk.text
          : typeof chunk.reasoning === 'string' ? chunk.reasoning : '';
        if (d) { thinkBuf += d; flushThink(false); }
      }
      if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
        const f = chunk.reason.failure;
        fail = str(f?.message, typeof f === 'string' ? f : '') || '模型返回错误';
      }
    }
    flushThink(true);
  } finally {
    clearTimeout(timer);
  }
  if (!text && fail) throw new Error(`${label}失败：${shortText(fail, 180)}`);
  if (!text) throw new Error(`${label}失败：模型未返回文本。`);
  helpers.log(run, `${label}完成（${text.length} 字）`);
  return text;
}

async function mapLimit(items, limit, fn, signal) {
  const out = new Array(items.length);
  let i = 0;
  let aborted = null;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    while (i < items.length) {
      // 一旦外部终止，立即停止派发新任务。
      if (aborted || signal?.aborted) return;
      const idx = i++;
      try {
        out[idx] = await fn(items[idx], idx);
      } catch (e) {
        // 终止信号必须立即向外抛，不能被吞成 {__error} 降级结果继续跑。
        if (isAbort(e) || signal?.aborted) { aborted = e; return; }
        out[idx] = { __error: shortText(e?.message || e, 180) };
      }
    }
  });
  await Promise.all(workers);
  if (aborted) throw aborted;
  return out;
}

function chunks(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function verifyQuotes(quotes, clean, fallbackCount = 8) {
  const corpus = (clean.messages || []).map((m) => String(m.text || '').replace(/\s+/g, '')).join('\n');
  const seen = new Set();
  const out = [];
  for (const q of Array.isArray(quotes) ? quotes : []) {
    const t = typeof q?.text === 'string' ? q.text.trim() : '';
    const norm = t.replace(/\s+/g, '');
    if (norm.length < 2 || seen.has(norm) || !corpus.includes(norm)) continue;
    seen.add(norm);
    let speaker = str(q.speaker, '');
    if (!speaker) {
      const hit = (clean.messages || []).find((m) => String(m.text || '').replace(/\s+/g, '').includes(norm));
      speaker = str(hit?.speaker, '群友');
    }
    out.push({ text: t, speaker });
    if (out.length >= 60) break;
  }
  if (!out.length) {
    const cand = (clean.messages || [])
      .filter((m) => String(m.text || '').trim().length >= 6 && !/^\[(图片|表情|视频|语音|链接|文件|应用消息)\]/.test(String(m.text || '').trim()))
      .sort((a, b) => String(b.text).length - String(a.text).length)
      .slice(0, fallbackCount);
    for (const m of cand) out.push({ text: String(m.text).trim(), speaker: str(m.speaker, '群友') });
  }
  return out;
}

// 质检自愈：把「全空画像」用成员在窗口内的真实发言补写成简要画像。
// 返回本次修复的画像条数；0 表示该检查项无可用修复策略（应由调用方按真失败处理）。
function repairQCAnalysis(analysis, clean, qcJson, helpers, run) {
  const badKeys = new Set(
    (Array.isArray(qcJson?.checks) ? qcJson.checks : [])
      .filter((c) => c && c.ok === false && (c.severity === 'error' || c.key === 'qc'))
      .map((c) => str(c.key, ''))
  );
  let fixed = 0;
  if (badKeys.has('profile_empty')) {
    const profiles = Array.isArray(analysis?.profiles) ? analysis.profiles : [];
    const byName = new Map();
    for (const m of (Array.isArray(clean?.messages) ? clean.messages : [])) {
      const n = str(m?.speaker, '');
      if (!n) continue;
      if (!byName.has(n)) byName.set(n, []);
      const arr = byName.get(n);
      if (arr.length < 40) arr.push(m);
    }
    const fields = ['traits', 'topics', 'quotes', 'oneLiner', 'oneliner', 'role', 'style'];
    for (const p of profiles) {
      if (!p || typeof p !== 'object') continue;
      const empty = fields.every((f) => {
        const v = p[f];
        return Array.isArray(v) ? v.length === 0 : !str(v, '').trim();
      });
      if (!empty) continue;
      const n = str(p.nickname, '');
      const msgs = byName.get(n) || [];
      const texts = msgs
        .map((m) => str(m.text, '').trim())
        .filter((t) => t && !/^\[(图片|表情|视频|语音|链接|文件|应用消息)\]/.test(t));
      // 全部来自真实发言的客观描述，不编造性格/单位等信息。
      p.oneLiner = `本区间发言 ${msgs.length} 条` + (texts.length ? '，以短消息为主' : '');
      p.role = '';
      p.traits = [];
      p.style = '';
      p.topics = [];
      p.quotes = texts.slice(0, 2).map((t) => ({ text: t, speaker: n }));
      fixed++;
    }
    if (fixed) helpers.log(run, `质检自愈：为 ${fixed} 位空画像成员补写了基于真实发言的简要画像。`);
  }
  return fixed;
}

async function analyze(clean, preset, settings, svc, helpers, run, signal) {
  const degraded = [];
  const messages = Array.isArray(clean.messages) ? clean.messages : [];
  const speakers = Array.isArray(clean.speakers) ? clean.speakers : [];
  const names = [...new Set(speakers.map((s) => str(s.name, '')).filter(Boolean))];
  const model = { provider: settings.provider, model: settings.model };
  const analysis = {
    schema: 'wa-analysis/v1',
    generatedAt: nowIso(),
    model,
    profiles: [],
    groupDeep: { summary: '', mainThreads: [], quotes: [], dynamics: '' },
    modules: [],
    // structured 为可选字段（向后兼容）：若模型产出结论-证据卡/框架维度卡，按模块 label 汇总于此。
    structured: {},
    degraded,
  };

  const sampleCount = Math.min(messages.length, 900);
  const sample = messages.slice(0, sampleCount);
  const batchSize = settings.batchSize;
  const parts = chunks(sample, batchSize);

  helpers.log(run, `开始分析：${messages.length} 条消息 / ${names.length} 位发言人 / ${parts.length} 个片段`);
  run.stage = '正在分析聊天内容';
  run.progress = 38;
  await helpers.persist();

  // 终止信号必须向外抛，禁止被吞成降级结果继续跑。
  const rethrowIfAbort = (e) => { if (isAbort(e) || signal?.aborted) throw e; };

  // ============================================================================
  // 并行编排（效率可感知，正确性优先）：
  //   Wave1：阶段1（片段概览 mapLimit）与画像并行启动 —— 画像不依赖 partials，
  //          原本要干等阶段1完成，现提前重叠，节省串行等待。
  //   Wave2：群级深读 + 自定义模块，二者都依赖阶段1的 partials（群级深读要概览、
  //          自定义模块要用概览摘要替代重发原始样本），故在 partials 就绪后【互相并行】启动。
  //   屏障：await Promise.all([所有任务])，全部汇聚后才做失败检测。
  //   这样画像与阶段1真重叠，群级深读与自定义模块也真并行，且不重复发送原始样本。
  // ============================================================================
  const parallelStart = Date.now();
  helpers.log(run, '阶段1（片段概览）与成员画像 并行启动（2 路）；片段概览就绪后群级深读与自定义模块并行接续。');

  // 1) 阶段1：片段概览（先启动，与画像/自定义模块并行；群级深读将等待它）
  const partialsTask = mapLimit(parts, settings.concurrency, async (part, idx) => {
    const prompt = [
      `请分析微信群聊记录第 ${idx + 1}/${parts.length} 段。`,
      '输出 JSON：{"topics":[{"title":"","summary":"","evidence":["逐字引用"]}],"quotes":[{"text":"逐字引用","speaker":"昵称"}],"notes":""}',
      'evidence 与 quotes 的 text 必须逐字来自下面原文。',
      '',
      digest(part),
    ].join('\n');
    const raw = await callLLM(svc, settings, prompt, helpers, run, `片段 ${idx + 1} 概览`, signal);
    const obj = parseLoose(raw);
    return obj && typeof obj === 'object' ? obj : {};
  }, signal).then((partials) => {
    for (const p of partials) {
      if (p?.__error) degraded.push({ stage: '片段概览', message: p.__error });
    }
    helpers.log(run, '片段概览完成（阶段1）。');
    return partials;
  });

  // 3) 逐人画像（不依赖 partials，提前与阶段1并行启动）
  const profilesTask = (async () => {
    if (!settings.profilesEnabled || !names.length) {
      degraded.push({ stage: '成员画像', message: '按设置跳过逐人画像。' });
      analysis.profiles = names.map((n) => ({ nickname: n, oneLiner: '', role: '', traits: [], style: '', topics: [], quotes: [] }));
      return;
    }
    helpers.log(run, '开始生成成员画像…');
    try {
      const byName = new Map(names.map((n) => [n, []]));
      for (const m of messages) {
        const n = str(m.speaker, '');
        if (byName.has(n) && byName.get(n).length < 34) byName.get(n).push(m);
      }
      const items = names.map((n) => ({ nickname: n, messages: byName.get(n) || [] }));
      const batches = chunks(items, 6);
      const results = await mapLimit(batches, settings.concurrency, async (batch) => {
        const payload = batch.map((b) => ({ nickname: b.nickname, messages: b.messages.map((m) => ({ time: m.time, text: m.text })) }));
        const prompt = [
          '请为下列每位群成员生成中文画像，输出 JSON：{"profiles":[{"nickname":"必须原样使用输入的昵称","oneLiner":"","role":"","behavior":"","impact":"","traits":[""],"style":"","topics":[""],"quotes":[{"text":"逐字引用","speaker":"昵称"}]}]}',
          '采用「角色—行为—影响」结构：role 用一句话概括其在群中的角色，behavior 写典型行为模式，impact 写其对群氛围/决策的影响；oneLiner/traits/topics 为补充。',
          'nickname 必须与输入完全一致；quotes.text 必须逐字来自该成员的消息；不得输出任何输入之外的姓名、单位或备注。',
          '',
          JSON.stringify(payload).slice(0, 30000),
        ].join('\n');
        const raw = await callLLM(svc, settings, prompt, helpers, run, '成员画像', signal);
        const obj = parseLoose(raw);
        const list = Array.isArray(obj) ? obj : (Array.isArray(obj?.profiles) ? obj.profiles : []);
        return { list, names: batch.map((b) => b.nickname) };
      }, signal);
      const got = new Map();
      // 昵称归一化：模型偶尔会在昵称上加空格/标点，用归一化键匹配，避免误报“未获得画像”。
      const normName = (x) => str(x, '').replace(/\s+/g, '').replace(/[（）()\[\]【】"'“”·.。，,、\-_]/g, '').toLowerCase();
      const nameIndex = new Map();
      for (const n of names) {
        const k = normName(n);
        if (k && !nameIndex.has(k)) nameIndex.set(k, n);
      }
      for (const r of results) {
        if (r?.__error) { degraded.push({ stage: '成员画像', message: r.__error }); continue; }
        for (const p of r.list || []) {
          const n = str(p?.nickname, '');
          const canonical = nameIndex.get(normName(n));
          if (canonical && !got.has(canonical)) {
            got.set(canonical, {
              nickname: canonical,
              oneLiner: str(p.oneLiner, ''),
              role: str(p.role, ''),
              // 「角色—行为—影响」框架的可选补充字段（引擎/前端旧版忽略即可）。
              behavior: str(p.behavior, ''),
              impact: str(p.impact, ''),
              traits: (Array.isArray(p.traits) ? p.traits : []).map((x) => str(x, '')).filter(Boolean).slice(0, 8),
              style: str(p.style, ''),
              topics: (Array.isArray(p.topics) ? p.topics : []).map((x) => str(x, '')).filter(Boolean).slice(0, 8),
              quotes: verifyQuotes(p.quotes, clean, 3).filter((q) => q.speaker === canonical).slice(0, 5),
            });
          }
        }
      }
      analysis.profiles = names.map((n) => got.get(n) || {
        nickname: n,
        oneLiner: '',
        role: '',
        traits: [],
        style: '',
        topics: [],
        quotes: [],
      });
      const missing = names.filter((n) => !got.has(n));
      if (missing.length) degraded.push({ stage: '成员画像', message: `${missing.length} 位发言人未获得模型画像，已保留空画像占位：${missing.slice(0, 6).join('、')}${missing.length > 6 ? ' 等' : ''}` });
      helpers.log(run, '成员画像完成。');
    } catch (e) {
      rethrowIfAbort(e);
      degraded.push({ stage: '成员画像', message: shortText(e?.message || e, 200) });
      analysis.profiles = names.map((n) => ({ nickname: n, oneLiner: '', role: '', traits: [], style: '', topics: [], quotes: [] }));
    }
  })();

  // 2) 群级深读（依赖阶段1的 partials；在 partials 就绪后与自定义模块并行启动）
  const groupTask = (async () => {
    const partials = await partialsTask;
    if (!settings.groupEnabled) {
      degraded.push({ stage: '群级深读', message: '按设置跳过群级深读。' });
      analysis.groupDeep.quotes = verifyQuotes([], clean, settings.quoteTarget);
      return;
    }
    helpers.log(run, '开始群级深读…');
    try {
      const overview = partials.filter((p) => p && !p.__error).map((p, i) => ({
        index: i + 1,
        topics: Array.isArray(p.topics) ? p.topics.slice(0, 8) : [],
        quotes: Array.isArray(p.quotes) ? p.quotes.slice(0, 6) : [],
        notes: str(p.notes, '').slice(0, 300),
      }));
      const prompt = [
        `请综合 ${overview.length} 段聊天概览，输出整群深读 JSON：`,
        '{"summary":"核心综述（中文，200-500字）","mainThreads":[{"title":"议题","summary":"结论","stance":"主要立场分歧","evidence":[{"source":"群内显示名+时间","quote":"逐字原文"}]}],"timeline":[{"time":"","event":"","evidence":"逐字原文"}],"quotes":[{"text":"逐字引用","speaker":"昵称"}],"dynamics":"群内话语权与互动结构"}',
        '采用「议题—立场—证据」结构：每条主线点明议题、主要立场分歧，各自配群内显示名与逐字证据；并给出关键事件时间线。引用必须来自 evidence/quotes 中提供的原文。',
        `请给出 ${Math.max(3, settings.threadTarget)} 条主线、${Math.max(6, settings.quoteTarget)} 条金句；只使用群内显示名，禁止实名/单位/wxid。`,
        '',
        JSON.stringify(overview).slice(0, 30000),
      ].join('\n');
      const raw = await callLLM(svc, settings, prompt, helpers, run, '群级深读', signal);
      const obj = parseLoose(raw) || {};
      const groupSummary = str(obj.summary, '');
      if (!groupSummary) {
        degraded.push({ stage: '群级深读', message: '模型未返回有效综述，已用降级文案代替。' });
      }
      analysis.groupDeep = {
        summary: groupSummary || '本次群级综述未能生成，请查看下方的降级提示。',
        mainThreads: (Array.isArray(obj.mainThreads) ? obj.mainThreads : [])
          .filter((t) => t && (str(t.title, '') || str(t.summary, '')))
          .map((t) => ({
            title: str(t.title, '未命名主线'),
            summary: str(t.summary, ''),
            stance: str(t.stance, ''),
            evidence: (Array.isArray(t.evidence) ? t.evidence : []).map((ev) => ({ source: str(ev?.source, ''), quote: str(ev?.quote, '') })).filter((ev) => ev.quote),
          })),
        timeline: (Array.isArray(obj.timeline) ? obj.timeline : [])
          .filter((t) => t && str(t.event, ''))
          .map((t) => ({ time: str(t.time, '时间未明确'), event: str(t.event, ''), evidence: str(t.evidence, '') })),
        quotes: verifyQuotes(obj.quotes, clean, settings.quoteTarget),
        dynamics: str(obj.dynamics, ''),
      };
      helpers.log(run, '群级深读完成。');
    } catch (e) {
      rethrowIfAbort(e);
      degraded.push({ stage: '群级深读', message: shortText(e?.message || e, 200) });
      analysis.groupDeep = {
        summary: '群级深读未能完成，已保留取数与画像结果。请稍后重建重试。',
        mainThreads: [],
        timeline: [],
        quotes: verifyQuotes([], clean, settings.quoteTarget),
        dynamics: '',
      };
    }
  })();

  // 4) 自定义模块（依赖阶段1的 partials——用其概览摘要替代重发原始 sample.slice(0,260)，消除冗余；
  //    在 partials 就绪后与群级深读并行启动）
  const wanted = preset.modules.filter((m) => m.enabled && str(m.requirement, ''));
  const modulesTask = (async () => {
    const partials = await partialsTask;
    if (!wanted.length) return;
    helpers.log(run, '开始生成自定义模块…');
    try {
      // 去冗余：复用阶段1已生成的概览摘要，而非再次发送 sample.slice(0,260) 的原始消息。
      const overviewDigest = partials.filter((p) => p && !p.__error).map((p) => ({
        topics: Array.isArray(p.topics) ? p.topics.slice(0, 8) : [],
        quotes: Array.isArray(p.quotes) ? p.quotes.slice(0, 6) : [],
        notes: str(p.notes, '').slice(0, 300),
      }));
      const prompt = [
        '请按用户的自定义模块要求分析聊天记录，输出 JSON：{"modules":[{"label":"模块名（原样使用）","content":"中文分析内容","structured":{"claim":"结论","evidence":[{"source":"群内显示名+时间","quote":"逐字原文"}],"confidence":"高/中/低","framework":"","dimensions":[{"name":"","finding":"","evidence":[]}]}}]}',
        '每个模块必须单独给出 content，并尽量给出 structured 结论-证据卡：每条结论要有至少 1 条来自 clean.json 消息的可溯源依据（群内显示名 + 时间或逐字原文片段），不得编造；复杂模块可用 framework + dimensions[{name,finding,evidence}]。若模型只输出旧 schema 的纯文本 content 也可以（向后兼容）。',
        '只使用材料中出现的发言人昵称，禁止实名/单位/wxid。',
        '关键去重要求：各模块的 content 与引用必须互不重复——同一句原文、同一段证据或高度相似的分析表述只允许出现在一个模块里；为不同模块挑选不同的原文证据与切入角度，宁可某模块写得短一些，也不要复用其他模块已用过的引文或段落。',
        '',
        '模块要求：' + JSON.stringify(wanted.map((m) => ({ label: m.label, requirement: m.requirement }))).slice(0, 12000),
        '',
        '聊天概览摘要（来自阶段1，无需重发原文）：' + JSON.stringify(overviewDigest).slice(0, 16000),
      ].join('\n');
      const raw = await callLLM(svc, settings, prompt, helpers, run, '自定义模块', signal);
      const obj = parseLoose(raw);
      const list = Array.isArray(obj) ? obj : (Array.isArray(obj?.modules) ? obj.modules : []);
      const byLabel = new Map();
      for (const m of list) {
        const label = str(m?.label, '');
        const content = str(m?.content, '');
        if (label && content) {
          byLabel.set(label, {
            content,
            structured: m.structured && typeof m.structured === 'object' ? m.structured : null,
          });
        }
      }
      // 降级标记改由 map 当场登记，不再用内容匹配（避免模型正文出现“该模块未能”字样时被误判）。
      analysis.modules = wanted.map((m) => {
        const got = byLabel.get(m.label);
        if (!got) degraded.push({ stage: '自定义模块：' + m.label, message: '模型未返回该模块的有效内容。' });
        const mod = {
          key: m.key,
          label: m.label,
          content: got ? got.content : '该模块未能从模型返回有效内容，请稍后重建重试。',
        };
        if (got && got.structured) {
          // 结构化结论-证据卡：保留在模块内，同时按 label 汇总到 analysis.structured（可选字段）。
          mod.structured = got.structured;
          analysis.structured[m.label] = got.structured;
        }
        return mod;
      });
      helpers.log(run, '自定义模块完成。');
    } catch (e) {
      rethrowIfAbort(e);
      degraded.push({ stage: '自定义模块', message: shortText(e?.message || e, 200) });
      analysis.modules = wanted.map((m) => ({ key: m.key, label: m.label, content: '该模块分析失败：' + shortText(e?.message || e, 120) }));
    }
  })();

  run.stage = '正在分析聊天内容';
  helpers.log(run, '等待并行阶段汇聚…');
  // partialsTask 也被 groupTask/modulesTask 内部 await（Promise 可多次 await）；一并放入屏障确保终止信号向外抛。
  await Promise.all([partialsTask, profilesTask, groupTask, modulesTask]);
  const parallelSecs = ((Date.now() - parallelStart) / 1000).toFixed(1);
  helpers.log(run, `群级深读与自定义模块并行完成；本次并行段耗时 ${parallelSecs}s（含片段概览与画像）。`);

  // 失败即中止，绝不交付“看起来完成、内容却全是兜底垃圾”的假报告。
  // 服务级故障（连接失效 / 模型服务不可用）会让所有 LLM 调用一起失败；
  // 此时继续生成只会产出空画像 + 整段原文冒充金句的错报告。改为直接抛错，
  // 让 executeRun 把该次任务标记为 error，并在前端明确提示用户重建。
  const fatal = degraded.find((d) => {
    const msg = str(d?.message, '');
    return /inactive context|cannot get required service|模型服务不可用|服务不可用|service unavailable|not active|fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|connection reset|bad gateway|gateway timeout|upstream|overloaded|rate limit|insufficient balance|余额不足/i.test(msg);
  });
  if (fatal) {
    throw new Error('分析服务连接已失效，为避免生成内容错误的报告，已停止本次生成。请关闭并重新打开本插件面板后重试。');
  }

  return analysis;
}

/* ------------------------------------------------------------------ *
 * 运行编排
 * ------------------------------------------------------------------ */

function timeWindow(preset) {
  const today = new Date();
  const mode = preset.timeRange;
  if (mode === 'custom') {
    const from = str(preset.from, '');
    const to = str(preset.to, '');
    if (!from && !to) return { label: '全部' };
    return { from, to, label: from && to ? `${from} 至 ${to}` : (from || to) };
  }
  if (mode === 'last7d' || mode === 'last30d' || mode === 'lastN') {
    const days = mode === 'last7d' ? 7 : mode === 'last30d' ? 30 : intOf(preset.lastNDays, 7, 1, 3650);
    const start = new Date(today);
    start.setDate(start.getDate() - (days - 1));
    return { from: dateStr(start), to: dateStr(today), label: `最近 ${days} 天` };
  }
  return { label: '全部' };
}

async function executeRun(runId, svc, state, helpers, signal) {
  const run = state.runs.find((r) => r.id === runId);
  if (!run) return;
  // 主动终止后，任何写文件/标记完成都必须跳过。
  const cancelled = () => !!(signal?.aborted || run.status === 'cancelled');
  // 排队期就已被取消：连输出目录都不创建，直接返回（FIRST guard）。
  if (cancelled()) return;
  const preset = normalizePreset(run.presetSnapshot || state.presets.find((p) => p.id === run.presetId) || {});
  const settings = state.settings;
  const outDir = path.join(settings.workspaceDir, 'reports', run.id);

  const setProgress = async (stage, progress, message) => {
    if (cancelled()) return;
    run.stage = stage;
    run.progress = progress;
    run.message = message;
    await helpers.persist();
  };

  try {
    await fs.mkdir(outDir, { recursive: true });
    await setProgress('正在解析群会话', 6, '正在确认微信群…');

    // 群 ID 解析：优先用预设里保存的会话 ID；仅名称时按群列表匹配。
    let gid = preset.group.id;
    if (!gid || !/@chatroom$/.test(gid)) {
      let groups = [];
      try { groups = await listGroups(settings); } catch (e) { helpers.log(run, '读取群列表失败：' + shortText(e?.message || e, 140)); }
      const needle = preset.group.name || gid;
      const hit = groups.find((g) => g.id === needle)
        || groups.find((g) => g.name === needle)
        || groups.find((g) => needle && g.name.includes(needle))
        || groups.find((g) => needle && g.id.includes(needle));
      if (!hit) {
        throw new Error(`群「${needle || '未填写'}」没有匹配到本机微信群。请到「设置 · 数据源」重新检测群列表，或在预设编辑器里手动填写群 ID（形如 123456@chatroom）。`);
      }
      gid = hit.id;
      helpers.log(run, `群解析：${needle} → ${hit.name}（${hit.id}）`);
    }

    const win = timeWindow(preset);
    const args = [
      path.join(ENGINE, 'fetch_data.py'),
      '--group', gid,
      '--out', outDir,
      '--label', win.label,
      // 空串=让引擎从微信数据自动推断本人昵称；不再传字面「我」，也不取 DSH 平台账号名。
      '--self-label', settings.selfLabel || '',
      '--weflow-cli', settings.weflowCliPath || defaultSettings().weflowCliPath,
      '--config', settings.weflowConfigPath || defaultSettings().weflowConfigPath,
      '--timeout', '300',
    ];
    if (win.from) args.push('--from', win.from);
    if (win.to) args.push('--to', win.to);
    if (settings.remarkOverrides.length) {
      if (cancelled()) return;
      const ovPath = path.join(outDir, 'overrides.json');
      await fs.writeFile(ovPath, JSON.stringify(settings.remarkOverrides, null, 2), 'utf8');
      args.push('--overrides', ovPath);
    }

    await setProgress('正在导出并清洗聊天记录', 12, `正在读取「${preset.group.name || gid}」的聊天记录…`);
    helpers.log(run, `取数参数：${win.label}${win.from ? `（${win.from} 至 ${win.to}）` : ''}`);
    const fetchRes = await runCmd(settings.venvPythonPath || defaultSettings().venvPythonPath, args, 900000, signal);
    if (cancelled()) return;
    const fetchJson = lastJson(fetchRes.out);
    if (fetchRes.code !== 0 || !fetchJson || fetchJson.ok !== true) {
      const msg = fetchJson?.error?.message || shortText(fetchRes.err || fetchRes.out, 260) || '未知错误';
      throw new Error('取数失败：' + msg);
    }
    const cleanPath = fetchJson.cleanPath;
    if (!(await isFile(cleanPath))) throw new Error('取数成功但未找到 clean.json，请检查工作区权限。');
    const clean = JSON.parse(await fs.readFile(cleanPath, 'utf8'));
    helpers.log(run, `取数完成：${clean?.source?.messages ?? clean?.messages?.length ?? 0} 条消息，${clean?.speakers?.length ?? 0} 位发言人`);
    if (!clean.messages?.length) throw new Error('所选时间范围内没有可分析的聊天记录。请调整时间段后重试。');

    const analysisPath = path.join(outDir, 'analysis.json');
    const analysis = await analyze(clean, preset, settings, svc, helpers, run, signal);
    if (cancelled()) return;
    await fs.writeFile(analysisPath, JSON.stringify(analysis, null, 2), 'utf8');

    const renderPy = settings.renderPythonPath || defaultSettings().renderPythonPath;
    const htmlPath = path.join(outDir, 'report.html');
    const qcPath = path.join(outDir, 'qc.json');
    let buildJson = null;
    let pngPath = '';
    let qcJson = null;
    let checks = [];
    const MAX_QC_REPAIRS = 2; // 自愈重试上限；避免无法自动修复的问题无限循环。
    // 一个「构建 → 渲染 → 质检 → 可修复则自愈并重建」的闭环。 QC 未通过时，
    // 对有明确修复策略的 error 项（目前：空画像）就地修复 analysis 后重建，
    // 而不是把整份报告判失败。无修复策略或重试耗尽才真正失败。
    for (let attempt = 0; attempt <= MAX_QC_REPAIRS; attempt++) {
      await setProgress(attempt === 0 ? '正在生成 HTML 报告' : '质检自愈：正在重建报告', 84, '正在构建单文件 HTML 报告…');
      const buildRes = await runCmd(renderPy, [
        path.join(ENGINE, 'build_report.py'),
        '--clean', cleanPath,
        '--analysis', analysisPath,
        '--out', htmlPath,
      ], 180000, signal);
      if (cancelled()) return;
      buildJson = lastJson(buildRes.out);
      if (buildRes.code !== 0 || !buildJson?.ok) {
        throw new Error('HTML 报告生成失败：' + (buildJson?.error?.message || shortText(buildRes.err || buildRes.out, 240)));
      }

      pngPath = '';
      if (preset.outputs.png) {
        await setProgress('正在渲染 PNG 长图', 91, '正在把报告渲染为长图…');
        const metaPath = path.join(outDir, 'render-meta.json');
        const renderRes = await runCmd(renderPy, [
          path.join(ENGINE, 'render_png.py'),
          '--html', htmlPath,
          '--png', path.join(outDir, 'report.png'),
          '--meta', metaPath,
          '--width', '900',
          '--scale', '1.5',
        ], 300000, signal);
        if (cancelled()) return;
        const rJson = lastJson(renderRes.out);
        if (renderRes.code === 0 && rJson?.ok) {
          pngPath = path.join(outDir, 'report.png');
          helpers.log(run, `PNG 渲染完成：${rJson.pngWidth}×${rJson.pngHeight}`);
        } else {
          helpers.log(run, 'PNG 渲染失败，已保留 HTML：' + shortText(rJson?.error || renderRes.err || renderRes.out, 160));
        }
      }

      await setProgress('正在质量检查', 96, '正在扫描乱码、代码残留与昵称合规…');
      const qcRes = await runCmd(renderPy, [
        path.join(ENGINE, 'qc.py'),
        '--clean', cleanPath,
        '--html', htmlPath,
        '--analysis', analysisPath,
        '--out', qcPath,
      ], 180000, signal);
      if (cancelled()) return;
      try { qcJson = JSON.parse(await fs.readFile(qcPath, 'utf8')); } catch { qcJson = lastJson(qcRes.out); }
      if (!qcJson || !Array.isArray(qcJson.checks)) {
        helpers.log(run, '质检降级：质检脚本未返回有效结果。');
        qcJson = { ok: false, checks: [{ key: 'qc', label: '质量检查', ok: false, detail: '质检未返回有效结果，请检查 engine/qc.py。' }] };
      }
      checks = qcJson.checks.map((c) => ({
        key: str(c.key, ''), label: str(c.label, c.key || '检查项'),
        ok: !!c.ok, detail: str(c.detail, ''), severity: c.severity,
      }));
      // error 级（乱码/代码痕迹/姓名/空画像等）与质检块本身失败（key === 'qc'）
      // 阻止交付；warn 级（重复/引号截断/时间戳/降级）只记录、不拦截。
      const hardFail = checks.find((c) => !c.ok && (c.severity === 'error' || c.key === 'qc'));
      if (!hardFail) break;

      if (attempt < MAX_QC_REPAIRS) {
        const before = JSON.stringify(analysis);
        const fixed = repairQCAnalysis(analysis, clean, qcJson, helpers, run);
        if (fixed > 0 && JSON.stringify(analysis) !== before) {
          await fs.writeFile(analysisPath, JSON.stringify(analysis, null, 2), 'utf8');
          helpers.log(run, `质检自愈：已修复「${hardFail.label || hardFail.key}」，正在重新构建报告（第 ${attempt + 1} 次）。`);
          continue;
        }
      }
      throw new Error(`质量检查未通过（${hardFail.label || hardFail.key}）：${hardFail.detail || '请检查报告内容后重建。'}`);
    }

    run.report = {
      htmlUrl: `${ROUTE}/api/runs/${run.id}/html`,
      pngUrl: preset.outputs.png && pngPath ? `${ROUTE}/api/runs/${run.id}/png` : '',
      summary: buildJson.metrics || {},
      qc: { ok: !!qcJson.ok, checks },
      dir: outDir,
    };
    run.status = 'done';
    run.stage = '完成';
    run.progress = 100;
    run.message = '报告已生成。';
    run.finishedAt = nowIso();
    helpers.log(run, '任务完成，报告已保存至：' + outDir);
  } catch (e) {
    if (run.status === 'cancelled' || signal?.aborted) {
      // 仅显式取消状态才走终止分支：不写报告、不标 error/done。
      // 孤立 AbortError（无取消状态）必须落入下方 error 分支，避免任务卡在 running。
      helpers.log(run, '任务已终止');
    } else {
      run.status = 'error';
      run.stage = '生成失败';
      run.error = shortText(e?.message || e, 400);
      run.message = run.error;
      run.finishedAt = nowIso();
      helpers.log(run, '任务失败：' + run.error);
    }
  } finally {
    await helpers.persist();
  }
}
