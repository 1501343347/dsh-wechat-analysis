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
const PLUGIN_VERSION = '1.1.1';
// 自动配置安装的依赖放在用户数据目录，不污染系统 Python，也不依赖 npm -g 权限。
const MANAGED_DEPS_DIR = process.env.DSH_WA_MANAGED_DEPS_DIR || (process.platform === 'win32'
  ? path.join(LOCALAPPDATA, 'DSHWeChatAnalysis', 'deps')
  : path.join(HOME, '.local', 'share', 'dsh-wechat-analysis', 'deps'));
const WEFLOW_CLI_PACKAGE = 'weflow-cli@1.28.5';
const ENV_LOG_MAX = 120;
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
 * 分析模块默认结构：新建空预设时预置通用高质量字段，用户不必从零填写。
 * 与内置模板一样，每条要求都围绕“可行动的目的 + 原文证据 + 不编造”，
 * 是参考结构而不是强制填满的清单。
 */
const DEFAULT_MODULES = [
  {
    key: 'highlights',
    label: '关键看点与来龙去脉',
    requirement: '挑出 2–4 个最值得回看的讨论或事件，说清起因、谁参与、进展或结论，以及为什么值得关注；每条至少引用 2 条不同成员的原文作依据，不只描述某一个人的发言。',
    enabled: true,
  },
  {
    key: 'voices',
    label: '不同成员的视角与贡献',
    requirement: '分析核心话题中 2–4 位成员各自提供的视角和贡献：谁提供信息、谁提出质疑、谁促成共识或行动；每人引 1 条原文，不能凭活跃度给人硬贴标签，发言少的人不要强行凑特点。',
    enabled: true,
  },
  {
    key: 'consensus',
    label: '共识、分歧与未决问题',
    requirement: '分开列出群内已形成的共识、真实存在的分歧、以及仍悬而未决的问题；每条引用不同成员原话，材料不足就明说，不强行制造对立或统一。',
    enabled: true,
  },
  {
    key: 'next-steps',
    label: '可执行的下一步',
    requirement: '把讨论转成 2–4 条有具体对象、动作和完成信号的下一步建议（不要空泛的“多交流”），说明依据哪条原文或哪项统计事实；材料不足的建议标为待确认。',
    enabled: true,
  },
  {
    key: 'atmosphere',
    label: '氛围与情绪走向',
    requirement: '描述这段时间的 2–3 次氛围升温/降温节点或整体情绪走向，说明之前聊什么、什么触发了变化、谁接住了话；只基于可见互动和原文，不推断现实心理状态。',
    enabled: false,
  },
  {
    key: 'timeline',
    label: '关键事件时间线',
    requirement: '按时间顺序梳理有明确时间或先后线索的关键事件，每条含时间、事件、至少 1 条原文证据；时间不确定时标「时间未明确」，不编造先后关系。',
    enabled: false,
  },
];

/** 模板模块构造：确保 /api/templates 下发的模块是自包含对象，不再映射旧 key。 */
function tplModule(key, label, requirement, enabled = true) {
  return { key, label, requirement, enabled };
}

/**
 * 10 个按“谁在用这份报告、用来做什么决定”设计的预设模板。
 * 每个模板有明确的 role（读者）与 purpose（目的），该目的会注入系统提示词，
 * 让概述、主线、金句、画像和专题都围绕同一个使用场景取舍。
 * 注意：id/name/role/purpose/description/timeRange/style/modules 是 /api/templates 的契约。
 */
const BUILTIN_TEMPLATES = [
  {
    id: 'owner-vitality',
    name: '群主 · 提活诊断',
    role: '群主 / 社群运营',
    purpose: '找出群里的活跃节律、能带节奏的人和话题，给出下周可直接执行的提活动作，让更多人愿意开口。',
    adviceFocus: '面向群主给出提活行动：锁定具体活跃时段与冷场窗口、可复用的点火话题或开场话术、低打扰的成员联动；写清何时试、谁来发、如何判断带动效果。',
    description: '最近 14 天 · 活跃时段 / 点火话题 / 带动者 / 提活话术',
    timeRange: 'last14d',
    style: 'affirmative',
    modules: [
      tplModule('pulse', '活跃节律与冷场窗口', '结合系统给出的分时、星期与逐日统计，用具体数字指出 2 个最值得发起话题的活跃时段和 1–2 个冷场窗口。判断必须与统计一致；再引用 1–2 条真实消息，说明活跃时大家通常在聊什么、冷场前话题是怎么断掉的。'),
      tplModule('igniters', '点火话题与可直接用的话术', '找出 2–3 类曾让多人接话的话题类型，用原文证据说明它为何能点燃讨论（低门槛、有共鸣、有争议或实用等）。每类给出 1 条符合本群语气的开场话术，可直接复制发送；不要编造群外热点或数据。'),
      tplModule('bridges', '关键带动者与低打扰联动', '识别 2–3 位对他人接话影响最大的成员（不只按发言量）：说明他们具体怎么带动讨论（抛问题、接梗、给帮助、总结等），各引 1 条本人发言和 1 条他人回应作证。给群主 1–2 条自然、不尴尬的联动建议，如邀请谁补位、向谁请教什么。'),
    ],
  },
  {
    id: 'moderator-order',
    name: '群管理 · 秩序雷达',
    role: '群管理员 / 社群治理者',
    purpose: '尽早发现可能升级的摩擦、刷屏、广告与规则争议，用最少干预维持群秩序，避免误伤正常交流。',
    adviceFocus: '面向群管理员给出分级、克制、对事不对人的秩序行动：先澄清或私聊提醒还是公开说明，何时介入，使用什么简短话术，以及怎样确认冲突降级、避免误伤正常玩笑。',
    description: '最近 14 天 · 摩擦信号 / 秩序风险 / 共识与分级处理',
    timeRange: 'last14d',
    style: 'calm',
    modules: [
      tplModule('friction', '摩擦点与升级信号', '找出最近可能引发摩擦的 2–3 个具体事件或互动，按「轻微不适 / 需要关注 / 可能升级」仅基于原文判断程度。写清谁对什么不满、是否有回应或台阶，引用相关各方的原话；不揣测动机、不贴人格标签、不替人下心理结论。若没有明显摩擦，就直说群秩序总体平稳并说明证据边界。'),
      tplModule('order-risks', '刷屏、广告与规则风险', '检查刷屏或重复刷屏、广告引流链接、隐私信息暴露、深夜打扰等秩序风险；只列有原文证据的 2–3 项，说明频次或模式、是否引发他人反感。正常分享和玩笑不要误判，证据不足不列。'),
      tplModule('rule-actions', '群规共识与分级处理建议', '从成员明确表达的边界和期望中提炼 2–3 条群规共识或争议点，引用原话。给管理员 1–3 条分级处理建议（提醒、私聊、移出等对应的适用情形）以及可直接复制的简短提醒话术，语气克制、对事不对人；涉及处罚时提醒先核实事实。'),
    ],
  },
  {
    id: 'opinion-leader',
    name: '意见领袖 · 议题引领',
    role: '群内意见领袖 / 话题发起者',
    purpose: '找到群里关心却还没被讲透的议题与共鸣点，设计有信息增量的议题引领方式，提高讨论质量。',
    adviceFocus: '面向意见领袖给出议题引领行动：优先在哪个未聊透的问题上发言、怎样把观点转成有增量的提问、要先补充什么材料、邀请哪些有相关经验的成员、如何观察到讨论质量改善。',
    description: '最近 7 天 · 未被回答的问题 / 共鸣与分歧 / 议题引领方案',
    timeRange: 'last7d',
    style: 'neutral',
    modules: [
  tplModule('unanswered', '被问到却没聊透的问题', '找出 2–4 个群友真实提出、但没有得到充分回答或只得到单一观点的问题；引用提问者原话，说明缺的是哪类信息、经验或回应。已经被聊透或只是反问、起哄的不要列入。'),
      tplModule('resonance', '共鸣点、分歧点与被忽略视角', '找出近期最能引起多人附和或情绪共鸣的 1–2 个点，以及 1 个存在真实分歧的议题；各用不同成员的原文说明立场，不要只引用一个人，也不要把没表态的人算作支持。'),
      tplModule('lead-playbook', '下周议题引领方案', '给意见领袖 2–3 个下周可发起的议题（不是直接灌输结论）：每个含 1 条开场提问、需要准备的一条信息增量（材料没有的数据或事实标为「需作者补充核实」）、最适合邀请的 1–2 位成员（基于其此前发言证据）以及怎样算讨论成功。不要编造群外数据。'),
    ],
  },
  {
    id: 'joker-vibe',
    name: '乐子人 · 接梗与氛围手册',
    role: '乐子人 / 群内气氛组',
    purpose: '发现本群真正好笑的梗、接梗点和氛围开关，给出不冷场、不冒犯的玩法和下一句怎么接。',
    adviceFocus: '面向乐子人给出安全、自然的接梗与整活行动：在哪个具体对话节点接哪类梗、给出可直接发的一句接法、适合跟谁互动、避开哪条真实边界，以及如何从回应判断玩笑接住了且没冒犯。',
    description: '最近 14 天 · 本群梗图谱 / 氛围开关 / 安全整活清单',
    timeRange: 'last14d',
    style: 'sharp',
    modules: [
      tplModule('meme-map', '本群梗图谱：哪些梗真的响了', '找出 2–3 个真正引发多人接话、模仿或笑场的群内梗或固定笑点；每个用原文给出至少 2 条证据（出现/起因 + 他人如何接）。能确认最早使用才写谁先说的，不能确认就写「溯源不明」；没人接的自嗨冷笑话不算。'),
      tplModule('vibe-switch', '氛围温度与情绪开关', '描述这段群聊的 2–3 次氛围升温或降温节点：之前大家在聊什么、谁怎么转了气氛、其他人是否跟上。引用不同成员的原文；不嘲笑或贬低任何成员，不把玩笑解读成现实敌意。'),
      tplModule('safe-play', '不冒犯的整活与接梗清单', '给乐子人 3 条下周可直接用的轻量整活或接梗灵感（对应前面的真实证据），每条附一句可发的开场/接梗话术与适用场景。再列 1–2 条基于本群真实边界或常识的避雷提醒，不能把群友的个人特点或外貌、身份当笑料。'),
    ],
  },
  {
    id: 'observer-digest',
    name: '旁观者 · 五分钟补课',
    role: '刚进群的旁观者 / 潜水成员',
    purpose: '用最少时间看懂群里最近在聊什么、谁是谁、有哪些黑话和梗，以及怎样自然加入话题。',
    adviceFocus: '面向刚进群或潜水者给出低压力融入行动：先观察什么、选哪个具体话题和时机开口、向谁请教什么、可直接发的第一句话，以及如何判断对方愿意继续聊而不冒犯或像查户口。',
    description: '最近 7 天 · 群情速览 / 互动关系 / 黑话词典 / 加入切口',
    timeRange: 'last7d',
    style: 'neutral',
    modules: [
      tplModule('quick-map', '五分钟看懂：在聊什么、谁是谁', '给刚进群或潜水的人一份速览：用 3–5 条说清本期主要话题和进展，再用 3–5 位关键成员的一句话定位（他/她在这些话题里提供什么，引用 1 条本人近期发言）。不要重复完整成员画像，只做入群导航。'),
      tplModule('social-map', '互动关系与容易被忽略的人', '仅基于可见的回复、点名、接话，找出 2–3 组经常互动的成员组合，以及 1–2 位发言未必多但持续提供信息或善意的人；各给原文证据。不推断私交、现实关系或立场。'),
      tplModule('glossary', '黑话、缩写与群内梗词典', '挑 3–6 个新人可能看不懂的群内黑话、缩写、昵称代称或梗，给出原文用法和从上下文推断的含义；含义不确定就标「据上下文推测」，宁缺毋滥，不要编造来源。'),
      tplModule('starter-kit', '自然加入不尴尬的切口', '给旁观者或新成员 2–3 个现在就能用的话题切口或接话方式：对应哪个还没聊透的话题、可以问谁（显示名）、一句示例话术。要求不冒犯、不像查户口，并引用相关原话。'),
    ],
  },
  {
    id: 'creator-selection',
    name: '自媒体人 · 选题与素材',
    role: '自媒体创作者 / 内容编辑',
    purpose: '从群里真实讨论中筛出有传播力、有信息增量的选题与可引用素材，标清需要另行核实的边界。',
    adviceFocus: '面向创作者给出选题与内容制作行动：优先做哪个选题切口、受众为何关心、下一步先核实哪些事实或补采什么素材、采用什么内容形式与发布检验方式，严禁把聊天线索直接当已核实事实。',
    description: '最近 14 天 · 选题切口 / 读者痛点 / 内容形式与核实清单',
    timeRange: 'last14d',
    style: 'sharp',
    modules: [
      tplModule('angle-mine', '选题切口：有传播力的 3 个角度', '从真实讨论中筛 2–3 个有传播力的选题角度。每个写清角度是什么、为什么会被关注（实用、共鸣、反差、争议或信息差）、对应群内原文证据，以及哪些事实还需要作者另行核实。聊天内容只是线索，不能直接当已核实事实。'),
      tplModule('audience-pain', '读者痛点、误区与反常识经验', '提炼 2–3 个能迁移到更广读者的痛点、常见误区或反常识经验；每条引用不同群友的原话说明。若只是小圈子自嗨、没有外溢价值就直说，不要硬拔高成公共议题。'),
      tplModule('material-plan', '内容形式与补充清单', '给创作者 2–3 个可执行的内容形式建议（图文、问答、避坑清单、小调查等），分别对应上面的选题，并列出需要补充核实的问题或愿意进一步分享的群友类型。可点名已明确表达分享意愿的人，但不要编造联系方式、授权或未说过的经历。'),
    ],
  },
  {
    id: 'event-planner',
    name: '活动策划 · 小活动孵化',
    role: '活动策划 / 社群运营',
    purpose: '把群里的真实兴趣和未被满足的需求，变成低成本、高参与度的小活动点子与可执行流程。',
    adviceFocus: '面向活动策划给出可落地的小活动行动：优先验证哪一个真实需求、先办什么低成本形式、何时发出什么邀请文案、谁负责哪个环节、冷场或报名不足怎么调整，以及看哪些参与信号决定继续或停止。',
    description: '最近 14 天 · 需求信号 / 活动概念 / 预热与执行流程',
    timeRange: 'last14d',
    style: 'affirmative',
    modules: [
      tplModule('demand-signals', '兴趣与需求信号', '找出 2–4 个成员明确表达过的兴趣、困扰、愿望或反复被问到的问题（如想约活动、想学什么、抱怨什么不便）；引用原话并标信号强弱（多人附和或仅一人提及）。不要把未表态的人算进去，也不虚构投票结果。'),
      tplModule('event-concepts', '3 个低门槛活动点子', '基于上述信号给 2–3 个具体活动方案：名称、形式（线上/线下/混合）、为什么契合这群人（连到信号证据）、参与门槛与需要的人手。优先低成本、小规模也能成局的方案，没有证据支持的偏好不要编。'),
      tplModule('runbook', '预热—进行—复盘执行单', '为最推荐的一个活动写可落地流程：预热阶段 1 条群内邀请文案（符合本群语气、不硬广）、发布时间建议（只依据系统统计或已有证据，没有就写需试发）、现场角色分工、冷场或报名的备选方案，以及 2–3 个复盘指标。行动项要具体到谁做什么。'),
    ],
  },
  {
    id: 'brand-listening',
    name: '品牌产品 · 用户声音雷达',
    role: '品牌运营 / 产品与客服',
    purpose: '从真实对话里听见用户明确表达的需求、评价与可跟进线索，输出能转给产品与客服的行动清单。',
    adviceFocus: '面向品牌运营、产品与客服给出跟进行动：哪条用户声音优先转给哪个责任角色，下一步先核实什么、怎样回应或验证问题、在什么时限和方法验证改善，不虚构承诺、补偿或需求普遍性。',
    description: '最近 30 天 · 真实评价 / 未满足需求 / 产品客服跟进清单',
    timeRange: 'last30d',
    style: 'calm',
    modules: [
      tplModule('voice-of-customer', '真实评价与触发场景', '只提取群内明确提到具体品牌、产品或服务的使用评价（正面、负面、中立），每条引用原话并写清评价对象与触发场景。若本期没有明确评价，就直说「本期没有明确的品牌/产品评价」，不要把日常闲聊硬当用户反馈。'),
      tplModule('unmet-needs', '未被满足的需求与现有替代方案', '找出 2–3 个明确的痛点、抱怨或未满足需求（若有），说明用户现在怎么凑合解决、阻碍是什么，并引用原话。区分功能缺失、体验问题、价格或服务、信息不足；不要替用户杜撰需求。'),
      tplModule('followup-list', '给产品与客服的跟进清单', '把前两项转成 2–4 条可跟进事项：现象、建议责任角色（产品/客服/运营）、优先级（高/中/低）及理由、可公开回应时的回复口径（不承诺未确认的补偿或时间）。每条须有证据，或明确标注「待验证假设」。'),
    ],
  },
  {
    id: 'newcomer-guide',
    name: '新成员 · 融入破冰指南',
    role: '刚加入的新成员',
    purpose: '弄懂这里的交流习惯与边界，找到同频的人，写出不尴尬的第一条消息并自然加入当前话题。',
    adviceFocus: '面向新成员给出具体融入行动：先补看哪些近期对话、选择谁与哪个当前话题、怎样介绍自己或问一个自然的问题、需避开哪些边界，以及用什么可观察的回应判断可以继续聊。',
    description: '最近 7 天 · 群内相处习惯 / 同频成员 / 自我介绍与开口话术',
    timeRange: 'last7d',
    style: 'affirmative',
    modules: [
      tplModule('norms', '入群须知：这里喜欢怎样的交流', '根据群成员明显示意或互动反馈，总结 2–4 条这个群的交流习惯与边界（如喜欢简短直接、禁止广告、尊重隐私等）；给原话证据，不要把个人习惯当群规，不明确处写「尚不明确」。'),
      tplModule('people', '找到同频的人', '从近期真实发言中挑 2–3 位与新人在兴趣或需求上可能合拍的成员，说明他们常聊什么、愿意分享或帮助什么，并引用 1 条原话。理由必须来自材料，不臆测性格或私生活。'),
      tplModule('icebreakers', '自我介绍与第一次开口', '给新成员 1 条 60 字以内的群内自我介绍模板（符合本群语气、自然不自夸），以及 2–3 条可以接当前话题的第一句话；标注适合对话的对象或时机，并引用当前话题原文。'),
    ],
  },
  {
    id: 'knowledge-keeper',
    name: '知识官 · 纪要待办追踪',
    role: '知识管理员 / 项目协作者',
    purpose: '把群聊里的决定、承诺、待办与未解问题沉淀下来，明确下一步找谁确认，让讨论真正落地。',
    adviceFocus: '面向知识官或项目协作者给出落地行动：优先整理哪条决定或承诺、找谁在何时确认责任人/截止时间/进展、怎样记录与提醒未决问题、下一次检查什么证据判断待办是否真正闭环。',
    description: '最近 14 天 · 已定事项 / 承诺与负责人 / 未决问题与下一步',
    timeRange: 'last14d',
    style: 'calm',
    modules: [
      tplModule('decisions', '已拍板与共识', '只列材料里明确达成的决定或共识：谁提出、谁确认或附和、具体内容、时间；每条给逐字证据。没有明确拍板就写「本期未见明确决定」，不能把讨论意见或个人建议当成决定。'),
      tplModule('commitments', '承诺、待办与负责人', '提取成员明确承诺或认领的待办（如「我来…」「明天发…」）：任务、负责人（显示名）、时间点（没有就写未约定）、当前进展线索，必须引用原话。不要把建议、反问或玩笑当承诺。'),
      tplModule('open-questions', '悬而未决的问题与下一步', '列出 2–4 个仍未被回答或未定论的问题：卡在哪里、涉及谁（引用显示名及原话）、建议下一步找谁确认或补什么信息。若材料没有未决问题，就说明没有发现。'),
    ],
  },
];

/** 把内置模板转成 /api/templates 的稳定响应（不打补丁覆盖前端）。 */
function templateResponse(t) {
  return {
    id: t.id,
    name: t.name,
    role: t.role,
    purpose: t.purpose,
    adviceFocus: t.adviceFocus || '',
    description: t.description,
    timeRange: t.timeRange,
    style: t.style,
    modules: t.modules.map((m) => ({ ...m })),
  };
}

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
function appendTaskLog(reportsDir, run, msg) {
  try {
    if (!reportsDir || !run?.id || !SAFE_ID.test(String(run.id))) return;
    const dir = path.join(reportsDir, String(run.id));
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
  // 正常由 PATH 解析；自动安装 Node 后当前进程的环境变量不会刷新，因此再探测
  // 安装器的默认位置。仍找不到时返回 'node'，让 spawn 给出可读错误。
  const candidates = process.platform === 'win32' ? [
    process.env.DSH_NODE_PATH,
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
    path.join(LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'),
  ] : [process.env.DSH_NODE_PATH, '/usr/local/bin/node', '/usr/bin/node'].filter(Boolean);
  for (const p of candidates) { try { if (p && fsSync.existsSync(p)) return p; } catch {} }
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
    quoteTarget: 8,
    threadTarget: 6,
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
    batchSize: intOf(r.batchSize, d.batchSize, 20, 1000),
    // 质量优先：金句上限 10、主线上限 8（宁缺毋滥，不再靠堆条数显得丰富）。
    quoteTarget: intOf(r.quoteTarget, intOf(r.quotesTarget, d.quoteTarget, 3, GOLD_QUOTE_MAX), 3, GOLD_QUOTE_MAX),
    threadTarget: intOf(r.threadTarget, intOf(r.threadsTarget, d.threadTarget, 3, THREAD_MAX), 3, THREAD_MAX),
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

/** 所有模板都必须带明的建议方向；旧自定义模板未填写时，从报告目的派生而非留空。 */
function fallbackAdviceFocus(role, purpose) {
  const r = str(role, '').trim().slice(0, 50) || '读者';
  const p = str(purpose, '').trim().replace(/\s+/g, ' ').slice(0, 150);
  return `围绕报告目的${p ? `「${p}」` : ''}，给${r}可直接执行的优先行动：先处理什么、具体怎么做、何时由谁执行、怎样判断有效。`.slice(0, 300);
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
  const alias = { last7d: 'last7d', last7: 'last7d', last14d: 'last14d', last14: 'last14d', last30d: 'last30d', last30: 'last30d', lastN: 'lastN', custom: 'custom', all: 'all', week: 'last7d', month: 'last30d' };
  mode = alias[mode] || 'all';
  if (r.lastNDays !== undefined) days = intOf(r.lastNDays, days, 1, 3650);
  // 固定窗口的天数以 mode 为准：旧记录里可能残留 lastNDays:7，但 timeRange 已是 last14d/last30d。
  if (mode === 'last7d') days = 7;
  else if (mode === 'last14d') days = 14;
  else if (mode === 'last30d') days = 30;
  from = str(r.from, from);
  to = str(r.to, to);
  // 保留模板模块的稳定 key（模板设置与报告字段靠它对齐）；缺少 key 或与前面重复时才补位，
  // 不能让两个启用模块都叫 module-1，否则报告解析/编辑切换会把内容和来源串位。
  const usedKeys = new Set();
  const modules = Array.isArray(r.modules) ? r.modules.filter((m) => m && typeof m === 'object').map((m, i) => {
    let key = str(m.key, '') || `module-${i + 1}`;
    if (usedKeys.has(key)) key = `${key}-${i + 1}`;
    usedKeys.add(key);
    return {
      key,
      label: str(m.label, `专题 ${i + 1}`).slice(0, 40),
      requirement: str(m.requirement, '').slice(0, 2000),
      enabled: m.enabled !== false,
    };
  }) : [];
  const outs = r.outputs && typeof r.outputs === 'object' ? r.outputs : {};
  const html = outs.html === undefined ? (r.outputHtml === undefined ? true : !!r.outputHtml) : !!outs.html;
  const png = outs.png === undefined ? (r.outputPng === undefined ? true : !!r.outputPng) : !!outs.png;
  const templateId = str(r.templateId, '').slice(0, 80);
  const templateChoice = str(r.templateChoice, '').trim().slice(0, 160)
    || (templateId === 'generated' ? 'generated' : (templateId ? `builtin:${templateId}` : ''));
  const role = str(r.role, '').slice(0, 80);
  const purpose = str(r.purpose, str(r.goal, '')).slice(0, 500);
  const adviceFocus = str(r.adviceFocus, str(r.advice, '')).slice(0, 600)
    || fallbackAdviceFocus(role, purpose);
  return {
    id: str(r.id, '') || randomUUID(),
    name: str(r.name, '') || '未命名预设',
    // 报告读者/角色与目的：决定分析取舍（写什么、为谁解决什么问题），不是装饰字段。
    role,
    purpose,
    // 本模板希望交付的专业建议重点：与 purpose/role 同源，贯穿模板卡、编辑器、分析与报告。
    adviceFocus,
    // 模板意图随预设快照持久化：description 是适用场景说明，展示在模板/预设卡片；
    // 真正影响分析取舍与报告头部的是 role / purpose，不拿场景说明替代分析指令。
    description: str(r.description, str(r.desc, '')).slice(0, 600),
    templateId,
    templateName: str(r.templateName, '').slice(0, 80),
    templateChoice,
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

/**
 * 一次性升级旧版本界面默认生成的三个通用人物模块（「性格与表达风格 / 擅长与常聊 / 群内角色」）。
 * 这些通用模块正是“标签多、证据少、读完没有用途”的来源；保留用户已有预设的名称/群/时间/风格/输出设置，
 * 换成面向报告目的的新默认模块并补上场景 purpose。迁移后 key 不再是 module-N，因此不会重复触发；
 * 用户之后可自由编辑或清空 role/purpose。
 */
function upgradeLegacyPresets(presets) {
  let changed = 0;
  for (const p of Array.isArray(presets) ? presets : []) {
    if (!p || p.role || p.purpose || !Array.isArray(p.modules) || !p.modules.length) continue;
    const legacyKeys = p.modules.every((m) => /^module-\d+$/.test(str(m?.key, '')));
    const legacyLabels = p.modules.some((m) => /^(性格与表达风格|擅长与常聊|群内角色)$/.test(str(m?.label, '')));
    if (!legacyKeys || !legacyLabels) continue;
    p.role = '群主 / 群成员';
    p.purpose = '看懂近期群里在聊什么、谁在推动讨论、哪些话题能引发回应，并找到可执行的下一步。';
    p.adviceFocus = fallbackAdviceFocus(p.role, p.purpose);
    p.modules = defaultModules();
    p.updatedAt = nowIso();
    changed++;
  }
  return changed;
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
      autoConfig: {
        version: '',
        firstRunAt: '',
        lastFinishedAt: '',
        lastAttemptAt: '',
        lastAttemptOk: false,
        attempts: 0,
        ...(config.autoConfig && typeof config.autoConfig === 'object' ? config.autoConfig : {}),
      },
      runtimeDeps: null,
      envSetup: initialEnvSetup(),
      __configurePromise: null,
    };
    sharedState.settings.workspaceDir = str(config.workspaceDir, '') || sharedState.settings.workspaceDir;
    sharedState.__legacyUpgraded = upgradeLegacyPresets(sharedState.presets);
  }
  const state = sharedState;

  function snapshot() {
    return {
      workspaceDir: state.settings.workspaceDir,
      settings: state.settings,
      presets: state.presets,
      runs: state.runs.slice(0, MAX_RUNS),
      autoConfig: state.autoConfig,
    };
  }
  function persist() {
    const snap = snapshot();
    persistChain = persistChain.then(async () => {
      if (!(editor && entry && typeof editor.edit === 'function')) {
        Object.assign(config, snap);
        return;
      }
      let lastErr = null;
      for (let attempt = 0; attempt < 12; attempt++) {
        try {
          const editNow = () => editor.edit(entry, (cur) => ({ ...(cur && typeof cur === 'object' ? cur : {}), ...snap }));
          // Tasks started by a hot-reloaded plugin inherit HMR's transaction context.
          // Run the edit outside it so config-editor can take its own exclusive lock.
          const hmr = editor?.ownerContext?.get?.('hmr');
          await (hmr?.executing?.getStore?.() && typeof hmr.executing.exit === 'function'
            ? hmr.executing.exit(editNow)
            : editNow());
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          // On bundle reload, the startup check may finish while the HMR transaction is
          // still closing. Wait for it to release, then retry this valid snapshot.
          if (!/HMR transactions cannot be nested/i.test(String(err?.message || err))) break;
          await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
        }
      }
      if (lastErr) {
        console.warn('[wechat-analysis] config persist failed:', lastErr?.message || lastErr);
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
    if (recovered || state.__legacyUpgraded) persist();

    // 启动时按磁盘实际文件校正历史记录（清理已被手工删除的旧报告，补齐 report 指针）。
    if (state.settings.workspaceDir) {
      reconcileRuns(state).then((changed) => { if (changed) persist(); }).catch(() => {});
    }
    // 首次启动或升级到 v1.1：稍后在后台自动检测；缺失依赖会直接进入自动配置。
    // 不用用户打开设置页，也不阻塞宿主启动；进度通过 /api/state 暴露给面板。
    const startupTimer = setTimeout(() => {
      autoCheckOnStartup(state, persist).catch(async (err) => {
        state.envSetup = { ...state.envSetup, status: 'attention', step: '自动检测未完成', updatedAt: nowIso() };
        state.autoConfig.lastFinishedAt = state.autoConfig.lastFinishedAt || nowIso();
        try { await persist(); } catch {}
      });
    }, 1200);
    try { startupTimer.unref?.(); } catch {}
  }

  function log(run, msg) {
    if (!run) return;
    if (!Array.isArray(run.logs)) run.logs = [];
    run.logs.push(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`);
    if (run.logs.length > MAX_LOGS) run.logs = run.logs.slice(-MAX_LOGS);
    appendTaskLog(reportsRoot(state), run, msg);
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
  if (rel === '/api/deps' && req.method === 'GET') {
    const deps = await checkDeps(state.settings);
    state.runtimeDeps = deps;
    return json(res, 200, deps);
  }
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
    const deps = await checkDeps(state.settings);
    state.runtimeDeps = deps;
    return json(res, 200, deps);
  }

  if (rel === '/api/configure' && req.method === 'POST') {
    return json(res, 200, await configureEnv(state, { auto: false, persist: helpers.persist }));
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
      templates: BUILTIN_TEMPLATES.map(templateResponse),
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
      const candidate = runDir(state, id, run);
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
    const run = state.runs.find((r) => r.id === id);
    let target = runDir(state, id, run);
    try { if (!(await fs.stat(target)).isDirectory()) target = reportsRoot(state) || base; } catch { target = reportsRoot(state) || base; }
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

function reportsRoot(state) {
  const base = state?.settings?.workspaceDir;
  if (!base) return '';
  const custom = str(state?.settings?.outputDir, '').trim();
  if (!custom) return path.join(base, 'reports');
  return path.isAbsolute(custom) ? path.normalize(custom) : path.resolve(base, custom);
}

function runDir(state, id, run) {
  if (!SAFE_ID.test(String(id || ''))) return '';
  // 历史任务按生成时记录的实际目录追踪：之后修改设置里的输出目录，
  // 不能让旧报告突然“消失”，也不能误删新目录里的同名任务。
  const recorded = str(run?.report?.dir, str(run?.outputDir, '')).trim();
  if (recorded && path.isAbsolute(recorded)) return path.normalize(recorded);
  const root = reportsRoot(state);
  if (!root) return '';
  return path.join(root, String(id));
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
    const dir = runDir(state, run.id, run);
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
  const dir = runDir(state, id, run);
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
    '你是分析报告模板设计助手。根据用户提供的文件/图片/网页内容与要求，设计一套「有明确读者、明确用途」的群聊报告模板，而不是堆数据清单。',
    '先确定谁会用这份报告、要拿它做什么决定，再反推分析模块。输出必须是一个 JSON 对象：{"name":"模板名称（≤20字）","description":"一句话说明（≤60字，写清场景产出）","role":"报告读者/角色（≤30字，如：群主 / 活动策划）","purpose":"报告目的与可执行产出（≤150字：为谁解决什么问题、要给出什么行动结论）","adviceFocus":"专业建议重点（≤200字：读者拿到报告后，应针对哪些真实现象/数据给出哪些具体、可执行、可验收的建议；不要通用套话）","modules":[{"label":"模块名","requirement":"具体到可直接执行的分析要求","enabled":true}]}。',
    '最多返回 8 个模块（至少 2 个）；每个 label 为 2-40 个字符且互不重复（去除首尾空白后不区分大小写比较），每个 requirement 为 8-800 个字符，必须具体可执行，不要使用「模块1」之类的占位符或空泛套话。',
    '每个 requirement 必须写明：分析什么对象/角度、判断标准或输出结构、是否需要逐字原文证据（涉及时至少要求引用不同成员原话）、可执行产出（如话术/行动建议/清单要具体到对象和动作）。模块之间不要重复；不能只因某个成员发言多就贴性格标签；要求应服务于 purpose，避免泛泛的“分析氛围/总结话题”。',
    'adviceFocus 必须紧扣这个模板的读者角色与报告目的，说明最终「专业建议」要解决什么、给读者哪些能直接照做的动作、何时做、如何判断有效；不要写“加强互动、提升氛围”之类放到任何群都成立的泛泛表述。',
    '称呼只用群内显示名；不要输出真实姓名或单位信息；只输出 JSON，不要代码块与解释。',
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
  // 生成的是「有读者的报告模板」而非数据清单：没有适用角色/目的就无法指导分析取舍，宁可让用户重试也不落一个无目的模板。
  const genName = str(obj?.name, '自定义模板').slice(0, 40) || '自定义模板';
  const genRole = str(obj?.role, obj?.audience, '').trim().slice(0, 80);
  const genPurpose = str(obj?.purpose, obj?.goal, '').trim().slice(0, 500);
  const genAdviceFocus = str(obj?.adviceFocus, obj?.adviceGoal, '').trim().slice(0, 600);
  const genDesc = str(obj?.description, '').trim().slice(0, 200) || genPurpose.slice(0, 120);
  if (!genRole) return json(res, 502, { error: '模型没有给出模板的适用角色（role）。请重新生成，在补充说明中写明这份模板给谁用。', code: 'empty_template' });
  if (genPurpose.length < 6) return json(res, 502, { error: '模型没有给出明确的报告目的（purpose）。请重新生成，并说明读者要拿这份报告做什么决定。', code: 'empty_template' });
  if (genAdviceFocus.length < 12) return json(res, 502, { error: '模型没有给出具体的专业建议重点（adviceFocus）。请重新生成，并说明最终建议要帮助读者采取什么行动。', code: 'empty_template' });
  const warning = rawModules.length > 8
    ? `模型返回了 ${rawModules.length} 个模块，已保留前 8 个。`
    : '';
  return json(res, 200, {
    ok: true,
    name: genName,
    description: genDesc,
    role: genRole,
    purpose: genPurpose,
    adviceFocus: genAdviceFocus,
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
    deps: state.runtimeDeps || null,
    envSetup: state.envSetup || initialEnvSetup(),
    autoConfig: state.autoConfig || null,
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
  const run = state.runs.find((r) => r.id === id);
  const dir = runDir(state, id, run);
  const file = dir ? path.join(dir, kind === 'html' ? 'report.html' : 'report.png') : '';
  if (!file) return json(res, 404, { error: '报告文件路径无效。', code: 'report_missing' });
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

async function checkDepsLegacy(settings) {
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

async function configureEnvLegacy(settings) {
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
 * v1.1 自动依赖配置
 *
 * 首次启动 → 自动检测；只要存在可自动修复的缺口，就由后台逐项补齐：
 *   Node/npm → weflow-cli → weflow Python 环境 → 渲染环境 → 微信初始化
 * 每一步都写入 state.envSetup 供面板实时展示，并在结束后落盘 autoConfig。
 * 微信解密配置的自动初始化可能受系统权限/微信运行状态影响；若这一步无法
 * 无人值守完成，会诚实停在该项并给出可操作提示，不会伪报“已就绪”。
 * ------------------------------------------------------------------ */

function initialEnvSetup() {
  return {
    version: PLUGIN_VERSION, status: 'scheduled', auto: false, step: '已安排首次自动检测…',
    progress: 0, log: [], startedAt: '', finishedAt: '', updatedAt: '',
  };
}

function pushEnvLog(state, msg) {
  const env = state.envSetup;
  if (!env || !Array.isArray(env.log)) return;
  env.log.push(String(msg || '').replace(/\r?\n/g, ' ').slice(0, 500));
  if (env.log.length > ENV_LOG_MAX) env.log = env.log.slice(-ENV_LOG_MAX);
  env.updatedAt = nowIso();
}

function setEnvStep(state, progress, step) {
  if (!state.envSetup) state.envSetup = initialEnvSetup();
  state.envSetup.progress = Math.max(0, Math.min(100, Number(progress) || 0));
  state.envSetup.step = step;
  state.envSetup.updatedAt = nowIso();
}

function safeProcSnippet(r, limit = 260) {
  let t = String(r?.err || r?.out || '').trim();
  if (!t) return '';
  t = t
    .replace(/\b(?:sk|ghp|gho|ghs|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}/gi, '[已隐藏]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [已隐藏]')
    .replace(/\s+/g, ' ');
  return shortText(t, limit);
}

async function resolveWeFlowCli(settings) {
  const d = defaultSettings();
  const managed = path.join(MANAGED_DEPS_DIR, 'node_modules', 'weflow-cli', 'cli.cjs');
  const candidates = [settings.weflowCliPath, d.weflowCliPath, managed].filter(Boolean);
  for (const p of [...new Set(candidates)]) {
    if (await isFile(p)) return { found: true, path: p };
  }
  return { found: false, path: candidates[0] || managed };
}

function discoverNpmCli(nodeExe) {
  const dirs = [];
  if (nodeExe && path.isAbsolute(nodeExe)) dirs.push(path.dirname(nodeExe));
  dirs.push(path.dirname(findNode()));
  const candidates = [];
  for (const dir of dirs) {
    candidates.push(path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    candidates.push(path.join(dir, 'node_modules', 'npm', 'bin', 'npm.js'));
  }
  candidates.push(path.join(APPDATA, 'npm', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  for (const p of [...new Set(candidates)]) { try { if (fsSync.existsSync(p)) return p; } catch {} }
  return '';
}

async function nodeRuntimeInfo() {
  const exe = findNode();
  const ver = await runCmd(exe, ['--version'], 8000);
  const ok = ver.code === 0 && /^v\d+\./i.test(ver.out.trim());
  let resolved = exe;
  if (ok) {
    const rr = await runCmd(exe, ['-p', 'process.execPath'], 8000);
    if (rr.code === 0 && /node(?:\.exe)?$/i.test(rr.out.trim())) resolved = rr.out.trim();
  }
  const npmCli = ok ? discoverNpmCli(resolved) : '';
  return { ok, version: ver.out.trim(), exe: resolved, resolved, npmCli, npmOk: !!npmCli };
}

async function checkRenderBrowser(py) {
  if (!(await isFile(py))) return { ok: false, detail: '未找到渲染用 Python，无法验证浏览器。' };
  const probe = [
    'import os',
    'from playwright.sync_api import sync_playwright',
    'p = sync_playwright().start()',
    'ok = False',
    'tried = []',
    'try:',
    '    options = [{}, {"channel": "msedge"}]',
    '    for ep in [r"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", r"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"]:',
    '        if os.path.isfile(ep): options.append({"executable_path": ep})',
    '    for kw in options:',
    '        try:',
    '            b = p.chromium.launch(headless=True, **kw)',
    '            b.close()',
    '            ok = True',
    '            break',
    '        except Exception:',
    '            pass',
    'finally:',
    '    p.stop()',
    'print("BROWSER_OK" if ok else "BROWSER_FAIL")',
    'raise SystemExit(0 if ok else 1)',
  ].join('\n');
  const r = await runCmd(py, ['-c', probe], 30000);
  const ok = r.code === 0 && /\bBROWSER_OK\b/.test(r.out);
  return { ok, detail: ok ? 'Chromium 或系统 Edge 可启动（无头模式验证）。' : 'Playwright 无法启动 Chromium/Edge；自动配置会尝试安装 Chromium，或可手动安装 Edge。' };
}

/**
 * 依赖清单：Node/npm、weflow-cli、两项 Python 解密库、Playwright、真实浏览器、
 * weflow 配置、contact.db。所有密钥只检查字段是否存在，绝不写入返回值或日志。
 */
async function checkDeps(settings) {
  const d = defaultSettings();
  const settingsSafe = settings || d;
  const cliInfo = await resolveWeFlowCli(settingsSafe);
  const cli = cliInfo.path;
  const venv = settingsSafe.venvPythonPath || d.venvPythonPath;
  const render = settingsSafe.renderPythonPath || d.renderPythonPath;
  const cfgPath = settingsSafe.weflowConfigPath || d.weflowConfigPath;
  const items = [];

  const node = await nodeRuntimeInfo();
  items.push({
    key: 'node', label: 'Node.js 与 npm',
    ok: node.ok && node.npmOk,
    detail: node.ok
      ? (node.npmOk ? `${node.version}，npm 可用。` : `${node.version}，但未找到 npm；自动安装 weflow-cli 需要 npm。`)
      : '未找到 Node.js（需要 22 或更高版本）；可自动尝试安装，或从 nodejs.org 手动安装后重试。',
  });

  items.push({
    key: 'weflowCli', label: 'weflow-cli',
    ok: cliInfo.found,
    detail: cliInfo.found ? `已就绪：${cli}` : '未找到 weflow-cli；首次自动配置会用 npm 安装到插件用户数据目录。',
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
  items.push({ key: 'playwright', label: 'Playwright 与 Pillow（渲染长图）', ok: rp2.ok, detail: rp2.ok ? 'Playwright 与 Pillow 均可导入。' : rp2.detail });
  const browser = rp2.ok ? await checkRenderBrowser(render) : { ok: false, detail: '先安装 Playwright 与 Pillow，随后自动配置会继续验证浏览器。' };
  items.push({ key: 'renderBrowser', label: 'Chromium / Edge 浏览器', ok: browser.ok, detail: browser.detail });

  let cfg = null;
  if (await isFile(cfgPath)) {
    try { cfg = JSON.parse(await fs.readFile(cfgPath, 'utf8')); } catch {}
  }
  const cfgOk = !!(cfg && cfg.ntDbPath && cfg.contactDbPath && cfg.ntKey && cfg.contactKey);
  items.push({
    key: 'wechatConfig', label: '微信配置与密钥',
    ok: cfgOk,
    detail: cfgOk ? 'weflow 配置与密钥已就绪（密钥内容不展示）。' : '未找到有效的 weflow 配置/密钥；自动配置会尝试初始化，若系统要求授权或微信未运行，则需按提示完成一次人工确认。',
  });

  const contact = str(cfg?.contactDbPath, '');
  const dbOk = contact ? await isFile(contact) : false;
  items.push({
    key: 'contactDb', label: '联系人数据库 contact.db',
    ok: dbOk,
    detail: dbOk ? 'contact.db 可读（仅只读访问）。' : '未找到 contact.db，请确认微信客户端已登录且数据目录有效。',
  });

  const allOk = items.every((i) => i.ok);
  return { ok: allOk, allOk, items, checkedAt: nowIso(), version: PLUGIN_VERSION };
}

async function discoverRenderPython(preferred) {
  const candidates = [];
  if (preferred) candidates.push(preferred);
  const d = defaultSettings();
  candidates.push(d.renderPythonPath, path.join(LOCALAPPDATA, 'Python', 'bin', 'python.exe'));
  for (const ver of ['314', '313', '312', '311', '310']) {
    candidates.push(path.join(LOCALAPPDATA, 'Programs', 'Python', `Python${ver}`, 'python.exe'));
  }
  candidates.push(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Python312', 'python.exe'));
  for (const p of [...new Set(candidates.filter(Boolean))]) {
    if (await isFile(p)) return p;
  }
  for (const [cmd, prefix] of [['python', []], ['py', ['-3']], ['python3', []]]) {
    const r = await runCmd(cmd, [...prefix, '-c', 'import sys; print(sys.executable)'], 8000);
    const found = r.code === 0 ? r.out.trim().split(/\r?\n/).pop()?.trim() : '';
    if (found && await isFile(found)) return found;
  }
  return '';
}

async function renderModulesOk(py) {
  if (!py || !(await isFile(py))) return false;
  const a = await importCheck(py, 'playwright');
  if (!a.ok) return false;
  const b = await importCheck(py, 'PIL');
  return b.ok;
}

async function tryWingetInstall(pkgId, label, state) {
  const probe = await runCmd('winget', ['--version'], 12000);
  if (probe.code !== 0) {
    pushEnvLog(state, `未找到 winget，无法自动安装 ${label}；请手动安装后点击「自动检查并修复」。`);
    return false;
  }
  pushEnvLog(state, `未找到 ${label}，尝试通过 winget 自动安装（可能需要网络或 Windows 授权）…`);
  const r = await runCmd('winget', [
    'install', '--id', pkgId, '--exact', '--scope', 'user', '--silent',
    '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity',
  ], 900000);
  if (r.code === 0) {
    pushEnvLog(state, `winget 安装 ${label} 完成。`);
    return true;
  }
  pushEnvLog(state, `winget 安装 ${label} 未成功（退出码 ${r.code}）：${safeProcSnippet(r, 180) || '无错误输出'}。`);
  return false;
}

async function finishEnvSetup(state, persist, log, startIso, auto) {
  const result = await checkDeps(state.settings);
  state.runtimeDeps = result;
  const ac = state.autoConfig;
  ac.version = PLUGIN_VERSION;
  ac.lastAttemptAt = startIso;
  ac.lastFinishedAt = nowIso();
  ac.lastAttemptOk = result.allOk;
  if (!ac.firstRunAt) ac.firstRunAt = startIso;
  const failed = result.items.filter((i) => !i.ok);
  const finalLines = [...(Array.isArray(state.envSetup?.log) ? state.envSetup.log : []), result.allOk ? '自动配置完成：所有检查项均已就绪。' : '配置结束：仍有检查项未就绪，请查看上方明细与下方日志。'].slice(-ENV_LOG_MAX);
  state.envSetup = {
    ...state.envSetup,
    version: PLUGIN_VERSION,
    status: result.allOk ? 'ready' : 'attention',
    auto: !!auto,
    progress: 100,
    step: result.allOk ? '环境已就绪' : `仍有 ${failed.length} 项需要处理`,
    finishedAt: ac.lastFinishedAt,
    updatedAt: nowIso(),
    log: finalLines,
  };
  if (persist) { try { await persist(); } catch {} }
  return { ...result, log: [...(Array.isArray(log?.log) ? log.log : []), finalLines[finalLines.length - 1]] };
}

async function configureEnv(state, opts = {}) {
  if (state.__configurePromise) return state.__configurePromise;
  const auto = !!opts.auto;
  const persist = typeof opts.persist === 'function' ? opts.persist : null;
  state.__configurePromise = (async () => {
    const settings = state.settings;
    const startIso = nowIso();
    const log = [];
    state.runtimeDeps = null;
    state.envSetup = {
      version: PLUGIN_VERSION, status: 'running', auto, step: '开始自动配置…', progress: 3,
      log: ['开始自动检测本机依赖…'], startedAt: startIso, finishedAt: '', updatedAt: startIso,
    };
    const ac = state.autoConfig;
    ac.attempts = (Number(ac.attempts) || 0) + 1;
    if (!ac.firstRunAt) ac.firstRunAt = startIso;
    ac.version = PLUGIN_VERSION;
    if (persist) { try { await persist(); } catch {} }
    const stepLog = (progress, title, line) => {
      setEnvStep(state, progress, title);
      if (line) { pushEnvLog(state, line); log.push(line); }
    };
    try {
      stepLog(5, '正在检测已有依赖…', '正在检测已有依赖，已就绪的项目不会重复安装。');
      const initial = await checkDeps(settings);
      state.runtimeDeps = initial;
      if (initial.allOk) {
        pushEnvLog(state, '检测完成：所有依赖均已就绪，无需安装。');
        return await finishEnvSetup(state, persist, { ...initial, log }, startIso, auto);
      }

      // 1) Node/npm 与 weflow-cli
      let node = await nodeRuntimeInfo();
      if (!node.ok) {
        stepLog(8, '自动安装 Node.js…');
        await tryWingetInstall('OpenJS.NodeJS.LTS', 'Node.js LTS', state);
        node = await nodeRuntimeInfo();
      }
      let cliInfo = await resolveWeFlowCli(settings);
      if (cliInfo.found) settings.weflowCliPath = cliInfo.path;
      if (!cliInfo.found) {
        stepLog(12, '自动安装 weflow-cli…', '未找到 weflow-cli，准备从 npm 安装到插件独立的用户数据目录（无需管理员权限）。');
        if (node.ok && node.npmOk) {
          try { await fs.mkdir(MANAGED_DEPS_DIR, { recursive: true }); } catch {}
          const install = await runCmd(node.exe, [
            node.npmCli, 'install', '--prefix', MANAGED_DEPS_DIR, '--no-audit', '--no-fund', '--loglevel=error', WEFLOW_CLI_PACKAGE,
          ], 600000);
          log.push(`npm 安装 weflow-cli 退出码：${install.code}`);
          pushEnvLog(state, `npm 安装 weflow-cli 退出码：${install.code}${install.code !== 0 ? '；' + (safeProcSnippet(install, 180) || '无错误输出') : ''}`);
          cliInfo = await resolveWeFlowCli(settings);
          if (cliInfo.found) {
            settings.weflowCliPath = cliInfo.path;
            stepLog(24, 'weflow-cli 已安装', `weflow-cli 已安装：${cliInfo.path}`);
          } else {
            stepLog(24, 'weflow-cli 安装未完成', 'weflow-cli 安装后仍未找到 cli.cjs，请检查 npm 网络与上方错误。');
          }
        } else {
          stepLog(20, 'weflow-cli 暂未安装', 'Node.js/npm 不可用，暂时无法自动安装 weflow-cli。');
        }
      } else {
        stepLog(24, 'weflow-cli 已就绪', `weflow-cli 已就绪：${cliInfo.path}`);
      }

      // 2) weflow 自管 Python 环境（sqlcipher3 / cryptography）
      const cli = settings.weflowCliPath;
      if (cliInfo.found) {
        const pre = await checkDeps(settings);
        const venvReady = pre.items.find((i) => i.key === 'sqlcipher3')?.ok && pre.items.find((i) => i.key === 'cryptography')?.ok;
        if (venvReady) {
          stepLog(38, 'weflow Python 环境已就绪', 'sqlcipher3 与 cryptography 已可导入，跳过 setup。');
        } else {
          stepLog(38, '配置 weflow Python 环境…', '第一步：配置 weflow-cli 自管 Python 环境（sqlcipher3、cryptography）…');
          const setup = await runCmd(node.exe || findNode(), [cli, 'setup', '--yes', '--non-interactive', '--json'], 900000);
          log.push(`weflow setup 退出码：${setup.code}`);
          pushEnvLog(state, `weflow setup 退出码：${setup.code}${setup.code !== 0 ? '；' + (safeProcSnippet(setup, 180) || '无错误输出') : ''}`);
          if (await isFile(defaultSettings().venvPythonPath)) settings.venvPythonPath = defaultSettings().venvPythonPath;
          stepLog(50, 'weflow Python 环境配置完成');
        }
      } else {
        pushEnvLog(state, '尚无 weflow-cli，跳过其 Python 环境配置。');
      }

      // 3) 渲染环境：优先复用已装齐的 Python；缺包时在插件用户目录创建独立 venv。
      stepLog(54, '检查报告渲染环境…');
      let renderPy = await discoverRenderPython(settings.renderPythonPath);
      if (!renderPy) {
        await tryWingetInstall('Python.Python.3.12', 'Python 3.12', state);
        renderPy = await discoverRenderPython(settings.renderPythonPath);
      }
      if (!renderPy) {
        pushEnvLog(state, '未找到可用的 Python，无法安装 Playwright/Pillow；请安装 Python 3.10+ 后点击「自动检查并修复」。');
      } else if (await renderModulesOk(renderPy)) {
        settings.renderPythonPath = renderPy;
        stepLog(72, '报告渲染环境已就绪', `Playwright 与 Pillow 已安装在：${renderPy}`);
      } else {
        const venvDir = path.join(MANAGED_DEPS_DIR, 'render-venv');
        const vpy = process.platform === 'win32' ? path.join(venvDir, 'Scripts', 'python.exe') : path.join(venvDir, 'bin', 'python');
        let targetPy = await isFile(vpy) ? vpy : '';
        if (!targetPy) {
          stepLog(58, '创建独立渲染环境…', '当前 Python 缺少 Playwright/Pillow，创建插件独立的渲染虚拟环境；不影响系统 Python。');
          try { await fs.mkdir(MANAGED_DEPS_DIR, { recursive: true }); } catch {}
          const mk = await runCmd(renderPy, ['-m', 'venv', venvDir], 180000);
          pushEnvLog(state, `创建渲染虚拟环境退出码：${mk.code}${mk.code !== 0 ? '；' + (safeProcSnippet(mk, 170) || '无错误输出') : ''}`);
          if (mk.code === 0 && await isFile(vpy)) targetPy = vpy;
        }
        if (targetPy) {
          settings.renderPythonPath = targetPy;
          stepLog(62, '安装 Playwright 与 Pillow…', '正在安装 Playwright 与 Pillow（首次可能需要几分钟）…');
          const pip = await runCmd(targetPy, ['-m', 'pip', 'install', '--disable-pip-version-check', '--quiet', 'playwright', 'pillow'], 900000);
          log.push(`pip 安装渲染依赖退出码：${pip.code}`);
          pushEnvLog(state, `pip 安装渲染依赖退出码：${pip.code}${pip.code !== 0 ? '；' + (safeProcSnippet(pip, 180) || '无错误输出') : ''}`);
          if (pip.code === 0 && await renderModulesOk(targetPy)) {
            stepLog(72, '渲染依赖已安装', 'Playwright 与 Pillow 安装成功。');
          } else {
            stepLog(72, '渲染依赖尚未就绪', 'pip 安装后仍无法导入 Playwright/Pillow；可手动查看网络/代理后重试。');
          }
        } else {
          pushEnvLog(state, `无法创建独立渲染虚拟环境，改用现有 Python 安装（${renderPy}）。`);
          const pip = await runCmd(renderPy, ['-m', 'pip', 'install', '--disable-pip-version-check', '--quiet', 'playwright', 'pillow'], 900000);
          pushEnvLog(state, `pip 安装渲染依赖退出码：${pip.code}`);
          if (pip.code === 0 && await renderModulesOk(renderPy)) settings.renderPythonPath = renderPy;
        }
        if (settings.renderPythonPath && await renderModulesOk(settings.renderPythonPath)) {
          const rb = await checkRenderBrowser(settings.renderPythonPath);
          if (!rb.ok) {
            stepLog(78, '安装 Chromium 浏览器…', '未找到可用 Chromium/Edge，正在下载 Playwright Chromium（约 150 MB，可能需要几分钟）…');
            const bi = await runCmd(settings.renderPythonPath, ['-m', 'playwright', 'install', 'chromium'], 900000);
            pushEnvLog(state, `Playwright Chromium 安装退出码：${bi.code}${bi.code !== 0 ? '；' + (safeProcSnippet(bi, 180) || '无错误输出') : ''}`);
          } else {
            stepLog(78, '浏览器已就绪', 'Chromium 或系统 Edge 可正常启动。');
          }
        }
      }

      // 4) weflow 配置与密钥。已有配置时绝不重跑 init / refresh，避免打断微信或重新提取。
      stepLog(84, '检查微信数据配置…');
      let cfgOk = false;
      try {
        const cfgPath = settings.weflowConfigPath || defaultSettings().weflowConfigPath;
        const c = JSON.parse(await fs.readFile(cfgPath, 'utf8'));
        cfgOk = !!(c && c.ntDbPath && c.contactDbPath && c.ntKey && c.contactKey);
      } catch {}
      if (!cfgOk && cliInfo.found && node.ok) {
        pushEnvLog(state, '未发现可用的微信配置，尝试自动初始化；过程中微信可能需要保持登录，若系统弹出授权请允许。');
        const init = await runCmd(node.exe || findNode(), [cli, 'init'], 900000);
        pushEnvLog(state, `微信初始化退出码：${init.code}${init.code !== 0 ? '；' + (safeProcSnippet(init, 200) || '无错误输出') : ''}`);
      } else if (!cfgOk) {
        pushEnvLog(state, 'weflow-cli 尚未就绪，无法自动初始化微信配置。');
      } else {
        pushEnvLog(state, '微信配置与密钥已存在，保持原配置不变。');
      }

      stepLog(94, '正在做最后的就绪检查…');
      return await finishEnvSetup(state, persist, { ...initial, log }, startIso, auto);
    } catch (e) {
      pushEnvLog(state, '自动配置遇到异常：' + shortText(e?.message || e, 220));
      try {
        const result = await checkDeps(state.settings);
        state.runtimeDeps = result;
        state.envSetup.status = result.allOk ? 'ready' : 'attention';
        state.envSetup.step = result.allOk ? '环境已就绪' : '自动配置未完成，请按日志排查';
      } catch {}
      state.envSetup.finishedAt = nowIso();
      state.envSetup.progress = 100;
      state.autoConfig.lastFinishedAt = state.envSetup.finishedAt;
      state.autoConfig.lastAttemptAt = startIso;
      state.autoConfig.lastAttemptOk = state.envSetup.status === 'ready';
      if (persist) { try { await persist(); } catch {} }
      return { ...(state.runtimeDeps || { ok: false, allOk: false, items: [] }), log };
    } finally {
      state.__configurePromise = null;
    }
  })();
  return state.__configurePromise;
}

async function autoCheckOnStartup(state, persist) {
  if (state.__configurePromise) return state.__configurePromise;
  const started = nowIso();
  state.envSetup = {
    version: PLUGIN_VERSION, status: 'checking', auto: true, step: '正在自动检测本机依赖…', progress: 2,
    log: ['首次启动自动检测：正在检查 Node/npm、weflow-cli、Python 库、浏览器与微信配置…'],
    startedAt: started, finishedAt: '', updatedAt: started,
  };
  const deps = await checkDeps(state.settings);
  state.runtimeDeps = deps;
  if (deps.allOk) {
    const ac = state.autoConfig;
    const changed = !ac.firstRunAt || !ac.lastFinishedAt || ac.version !== PLUGIN_VERSION || !ac.lastAttemptOk;
    if (!ac.firstRunAt) ac.firstRunAt = started;
    ac.lastFinishedAt = nowIso();
    ac.lastAttemptAt = started;
    ac.lastAttemptOk = true;
    ac.version = PLUGIN_VERSION;
    state.envSetup = { ...state.envSetup, status: 'ready', progress: 100, step: '环境已就绪', finishedAt: ac.lastFinishedAt, updatedAt: nowIso() };
    state.envSetup.log.push('自动检测完成：全部依赖已就绪，无需安装。');
    if (changed) { try { await persist(); } catch {} }
    return deps;
  }
  const ac = state.autoConfig;
  // 第一次启动（或上次自动配置中途被关闭）自动修复；完成后只自动检测，不反复重装。
  if (!ac.firstRunAt || !ac.lastFinishedAt) {
    state.envSetup.log.push(`发现 ${deps.items.filter((i) => !i.ok).length} 项未就绪，开始自动配置（无需手动操作）…`);
    return configureEnv(state, { auto: true, persist });
  }
  state.envSetup = {
    ...state.envSetup, status: 'attention', progress: 100,
    step: `发现 ${deps.items.filter((i) => !i.ok).length} 项待处理`,
    finishedAt: nowIso(), updatedAt: nowIso(),
  };
  state.envSetup.log.push('自动检测完成：部分依赖仍未就绪。点击「自动检查并修复」可再次尝试配置。');
  return deps;
}

/* ------------------------------------------------------------------ *
 * 模型分析
 * ------------------------------------------------------------------ */

const ANALYST_SYSTEM = [
  '你是一名严谨的中文微信群聊分析师兼报告编辑。读者很忙：报告必须有用、好读、有证据，不写正确的废话。',
  '硬性规则：',
  '1) 只使用输入材料中真实出现的发言人昵称；严禁实名、单位、备注名（如 W_ 开头）、wxid 或输入外的名字。',
  '2) 全程简体中文；所有 quote/text 引用必须是原文中连续、逐字的一段（8–120 字为宜），不得改写、拼接、用省略号截断后冒充原话。',
  '3) 只输出一个合法 JSON 对象，不要 Markdown 代码块或解释文字。',
  '4) 凡判断须有依据：不能确定就少说或写「材料不足以判断」，绝不编造事件、数字、动机、群外热点或用户没说过的话。',
  '5) 取舍标准是「读者看完能做什么」：围绕当前报告的读者角色与目的，留下能支撑判断或行动的信息；不要为凑结构重复同一句原文、同一段证据或换壳同义表述。',
  '6) 群级主线用「议题—发起者—推动者—立场—证据」：写清谁提出、谁接话或推动、主要分歧/结论是什么；每条须有可核对的逐字原文，不能只凭发言量推定谁主导。',
  '7) 成员画像用「角色—行为—影响」，只写材料能支持的 1–3 个鲜明特点，证据不足就少写或不贴标签；低参与成员不做性格推断。',
  '8) 金句必须有记忆点且附点评：说明它为什么值得记住，不能只是普通寒暄、广告或长段截取。',
  '9) 专题观察是独立小研究，不是单人发言辑录：每个发现尽量用来自至少 2 位成员的不同证据；若确实只有一个来源，就明说样本局限。',
  '10) 命名合规：本人一律用传入的 selfLabel（可能为空，由引擎推断）；其余只用群内显示名。',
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
  const role = str(preset?.role, '');
  const purpose = str(preset?.purpose, '');
  const brief = (role || purpose || preset?.name)
    ? [
        '',
        '【本次报告的使用场景——这是取舍内容的最高准则】',
        `报告模板：${str(preset?.name, '群聊分析报告')}`,
         role ? `读者/角色：${role}` : '',
         purpose ? `报告目的：${purpose}` : '',
         str(preset?.adviceFocus, '') ? `专业建议重点：${str(preset.adviceFocus, '')}` : '',
         '只保留服务于该目的的洞察与行动，不要把每个话题、每个人都平均铺开；如果某项与目的无关，可以简短或省略。',
      ].filter(Boolean).join('\n')
    : '';
  return (prefix ? prefix + '\n' : '') + ANALYST_SYSTEM + brief;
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
      messages: [{ role: 'user', content: [{ type: 'text', text: cap(userText, 90000) }] }],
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

const QC_PROFILE_FIELDS = ['traits', 'topics', 'quotes', 'oneLiner', 'oneliner', 'role', 'style', 'behavior', 'impact'];
function isQcPlaceholder(v) {
  if (v === null || v === undefined) return true;
  if (Array.isArray(v)) return v.length === 0 || v.every(isQcPlaceholder);
  if (typeof v === 'object') {
    const vals = Object.values(v);
    return vals.length === 0 || vals.every(isQcPlaceholder);
  }
  if (typeof v === 'number') return false;
  const s = String(v).trim().toLowerCase();
  return !s || ['无', '未知', '暂无', '待补充', '待定', 'n/a', 'none', 'null', 'undefined', '-', '—'].includes(s);
}

// 质检自愈：只对 qc.py 实际判为 profile_empty 的深度画像，补入完整区间的真实发言计数
// 与原话引语。与 qc.py 使用同一组字段及 tier=light 排除规则；不改其它成员，
// 不把 40 条抽样冒充全量，也不推断性格、身份或“以短消息为主”这类无依据结论。
// 返回本次修复的画像条数；0 表示该检查项无可用修复策略（应由调用方按真失败处理）。
function repairQCAnalysis(analysis, clean, qcJson, helpers, run) {
  const rawChecks = Array.isArray(qcJson?.checks) ? qcJson.checks : [];
  const profileCheck = rawChecks.find((c) => c && c.key === 'profile_empty' && c.ok === false);
  let fixed = 0;
  if (profileCheck) {
    const profiles = Array.isArray(analysis?.profiles) ? analysis.profiles : [];
    const byName = new Map();
    for (const m of (Array.isArray(clean?.messages) ? clean.messages : [])) {
      const n = str(m?.speaker, '').trim();
      if (!n) continue;
      if (!byName.has(n)) byName.set(n, []);
      byName.get(n).push(m);
    }
    // 新 QC 返回命中下标；旧版 QC 无 samples 时按同一规则重新定位仍在案的命中项。
    const hitIndexes = new Set((Array.isArray(profileCheck.samples) ? profileCheck.samples : [])
      .map((s) => Number(s && s.index)).filter((n) => Number.isInteger(n) && n >= 0));
    for (let i = 0; i < profiles.length; i++) {
      const p = profiles[i];
      if (!p || typeof p !== 'object') continue;
      if (hitIndexes.size && !hitIndexes.has(i)) continue;
      if (str(p.tier, '').trim().toLowerCase() === 'light') continue;
      if (!QC_PROFILE_FIELDS.every((f) => isQcPlaceholder(p[f]))) continue;
      const n = str(p.nickname, '');
      const allMsgs = byName.get(n) || [];
      const texts = allMsgs
        .map((m) => str(m.text, '').trim())
        .filter((t) => t && !/^\[(图片|表情|视频|语音|链接|文件|应用消息)\]/.test(t));
      p.oneLiner = `本区间发言 ${allMsgs.length} 条` + (texts.length ? '；以下仅列本人原话，未生成性格或身份标签' : '；本区间仅见非文字消息，未生成推断');
      p.role = '';
      p.traits = [];
      p.style = '';
      p.topics = [];
      p.quotes = texts.slice(0, 2).map((t) => ({ text: t.slice(0, 160), speaker: n }));
      p.repaired = 'profile_facts';
      fixed++;
    }
    if (fixed) helpers.log(run, `质检自愈：为 ${fixed} 位 QC 命中的空画像成员补入全量发言计数与本人原话。`);
  }
  return fixed;
}

async function legacyAnalyze(clean, preset, settings, svc, helpers, run, signal) {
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

/* ==========================================================================
 * 报告质量核心：可核对证据、全窗口统计、分层画像与有目的的提示词
 * 设计原则：
 *   1) 判断必须能落到原文；引语/证据在宿主按 clean.json 逐字核对，模型说了不算。
 *   2) 报告要有用途：角色 + 目的进入系统提示与每个生成环节，内容取舍服务目的。
 *   3) 规模再大也要覆盖整个时间窗：等量连续块抽样，不再只取最开始 900 条。
 *   4) 低参与成员不硬贴标签；金句必须带真正有信息量的点评；宁缺毋滥。
 * ========================================================================== */

const ANALYSIS_MESSAGE_CAP = 2400;       // 单次送入模型的原文上限（不足则全量）
const PROFILE_MAX_DEEP = 16;              // 只对最活跃的少数成员做深度画像
const PROFILE_MESSAGE_SAMPLE = 36;        // 每位画像成员最多抽取的消息条数（全窗口均匀）
const PROFILE_MIN_BATCH = 20;             // 片段最小长度，避免切得过碎导致上下文丢失/调用爆炸
const GOLD_QUOTE_MAX = 10;                // 金句墙最多保留条数（宁缺毋滥）
const THREAD_MAX = 8;                     // 主线最多保留条数
const MODULE_FINDINGS_MAX = 4;            // 每个自定义模块最多保留的发现条数

function clipReportText(value, max) {
  const s = str(value, '').replace(/\r?\n+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return s.length > max ? s.slice(0, max).trim() : s;
}

function normalizeNameKey(value) {
  return str(value, '').replace(/\s+/g, '').replace(/[（）()\[\]【】"'“”·.。，,、\-_：:]/g, '').toLowerCase();
}

function resolveKnownName(value, names, nameIndex) {
  const raw = str(value, '').trim();
  if (!raw) return '';
  const exact = names.find((n) => n === raw);
  if (exact) return exact;
  const key = normalizeNameKey(raw);
  return key ? (nameIndex.get(key) || '') : '';
}

function normalizeLabelKey(value) {
  return str(value, '').toLowerCase().replace(/\s+/g, '').replace(/[0-9一二三四五六七八九十]+[、.．)）]\s*/g, '').replace(/[「」『』"“”《》【】\[\]（）()：:·\-_.。]/g, '');
}

function rankSpeakers(messages, names) {
  const counts = new Map(names.map((n) => [n, 0]));
  for (const m of Array.isArray(messages) ? messages : []) {
    const n = str(m?.speaker, '').trim();
    if (n) counts.set(n, (counts.get(n) || 0) + 1);
  }
  const total = Array.isArray(messages) ? messages.length : 0;
  return [...counts.entries()]
    .filter(([name, count]) => name && count > 0)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name, 'zh'))
    .map((x, i) => ({ ...x, share: Math.round((x.count / Math.max(1, total)) * 1000) / 10, rank: i + 1 }));
}

function computeChatStats(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const total = list.length;
  const hours = Array(24).fill(0);
  const weekdays = Array(7).fill(0); // 周一=0 … 周日=6
  const dayMap = new Map();
  const counts = new Map();
  let firstTime = '';
  let lastTime = '';
  for (let i = 0; i < list.length; i++) {
    const m = list[i] || {};
    const name = str(m.speaker, '').trim();
    if (name) counts.set(name, (counts.get(name) || 0) + 1);
    const time = str(m.time, '').trim();
    if (time) {
      if (i === 0 || !firstTime) firstTime = time;
      lastTime = time;
    }
    const mm = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):/.exec(time);
    if (!mm) continue;
    const y = Number(mm[1]);
    const mo = Number(mm[2]);
    const d = Number(mm[3]);
    const h = Math.max(0, Math.min(23, Number(mm[4])));
    const date = `${mm[1]}-${mm[2]}-${mm[3]}`;
    hours[h]++;
    const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
    weekdays[(dow + 6) % 7]++;
    dayMap.set(date, (dayMap.get(date) || 0) + 1);
  }
  const dayKeys = [...dayMap.keys()].sort();
  let trend;
  if (dayKeys.length <= 45) {
    trend = dayKeys.map((d) => ({ label: d.slice(5), count: dayMap.get(d), type: 'day' }));
  } else {
    const weeks = new Map();
    for (const d of dayKeys) {
      const [y, mo, da] = d.split('-').map(Number);
      const dt = new Date(Date.UTC(y, mo - 1, da));
      dt.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7));
      const key = dt.toISOString().slice(0, 10);
      weeks.set(key, (weeks.get(key) || 0) + dayMap.get(d));
    }
    trend = [...weeks.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => ({ label: k.slice(5), count: v, type: 'week' }));
  }
  const topSpeakers = [...counts.entries()]
    .map(([name, count]) => ({ name, count, share: Math.round((count / Math.max(1, total)) * 1000) / 10 }))
    .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name, 'zh'))
    .slice(0, 10);
  const maxIndex = (arr) => {
    let idx = 0;
    for (let i = 1; i < arr.length; i++) if (arr[i] > arr[idx]) idx = i;
    return idx;
  };
  return {
    total,
    firstTime,
    lastTime,
    daysWithChat: dayKeys.length,
    avgPerDay: dayKeys.length ? Math.round((total / dayKeys.length) * 10) / 10 : total,
    hours,
    weekdays,
    trend,
    peakHour: maxIndex(hours),
    peakWeekday: maxIndex(weekdays),
    topSpeakers,
    speakersTotal: counts.size,
  };
}

function pickEvenly(arr, n) {
  const list = Array.isArray(arr) ? arr : [];
  if (n <= 0 || !list.length) return [];
  if (list.length <= n) return list.slice();
  if (n === 1) return [list[Math.floor((list.length - 1) / 2)]];
  const out = [];
  let last = -1;
  for (let i = 0; i < n; i++) {
    const idx = Math.round((i * (list.length - 1)) / (n - 1));
    if (idx !== last) out.push(list[idx]);
    last = idx;
  }
  return out;
}

function buildQuoteIndex(clean) {
  const out = [];
  for (const m of Array.isArray(clean?.messages) ? clean.messages : []) {
    const text = String(m?.text ?? '').trim();
    const norm = text.replace(/\s+/g, '');
    if (!norm) continue;
    out.push({
      speaker: str(m?.speaker, '群友'),
      time: str(m?.time, ''),
      text,
      norm,
      // 媒体/链接占位不属于「谁说了什么」的可引用发言。
      media: /^\[(图片|表情|视频|语音|链接|文件|应用消息|动画表情|位置|名片|音乐|小程序|转账|红包|拍一拍)\]/.test(text),
    });
  }
  return out;
}

function normQuoteText(value) {
  return str(value, '')
    .replace(/\s+/g, '')
    .replace(/^[“”"'‘’「」『』《》【】]+/, '')
    .replace(/[“”"'‘’「」『』《》【】]+$/, '')
    .replace(/[。．.!！?？…,，;；、]+$/, '');
}

function originalSliceForNorm(hit, target) {
  let norm = '';
  const map = [];
  for (let i = 0; i < hit.text.length; i++) {
    const ch = hit.text[i];
    if (/\s/.test(ch)) continue;
    norm += ch;
    map.push(i);
  }
  const pos = norm.indexOf(target);
  if (pos < 0) return '';
  const end = map[pos + target.length - 1];
  if (end === undefined) return '';
  return hit.text.slice(map[pos], end + 1).trim();
}

// 在 clean.json 原文里核对一段话：返回实际消息的昵称/时间/原样片段；找不到即拒绝。
function findVerifiedQuote(index, rawText, hintSpeaker) {
  const target = normQuoteText(rawText);
  if (target.length < 4 || target.length > 320) return null;
  const hits = index.filter((it) => !it.media && it.norm.includes(target));
  if (!hits.length) return null;
  let hit = null;
  const hintKey = normalizeNameKey(hintSpeaker);
  if (hintKey) {
    hit = hits.find((it) => normalizeNameKey(it.speaker) === hintKey)
      || hits.find((it) => normalizeNameKey(it.speaker).includes(hintKey) || hintKey.includes(normalizeNameKey(it.speaker)));
  }
  hit = hit || hits[0];
  const quote = originalSliceForNorm(hit, target);
  if (!quote || normQuoteText(quote).length < 4) return null;
  return { hit, target: quote.replace(/\s+/g, ''), quote };
}

// 统一核对结论证据（模块/主线/画像）。
function verifyEvidence(rawList, index, opts = {}) {
  const max = opts.max ?? 2;
  const minLen = opts.minLen ?? 6;
  const maxLen = opts.maxLen ?? 240;
  const seen = opts.seen || new Set();
  const out = [];
  for (const raw of Array.isArray(rawList) ? rawList : []) {
    if (out.length >= max) break;
    let text = '';
    let hint = '';
    if (typeof raw === 'string') {
      text = raw;
    } else if (raw && typeof raw === 'object') {
      text = str(raw.quote, '') || str(raw.text, '') || str(raw.evidence, '');
      hint = str(raw.speaker, '') || str(raw.source, '') || str(raw.name, '') || str(raw.author, '');
    }
    const found = findVerifiedQuote(index, text, hint);
    if (!found) continue;
    if (found.target.length < minLen || found.target.length > maxLen) continue;
    if (seen.has(found.target)) continue;
    seen.add(found.target);
    out.push({ speaker: found.hit.speaker, time: found.hit.time, quote: found.quote });
  }
  return out;
}

// 金句：原话必须逐字核对通过，且必须有非空、非复述的点评；不再用「最长消息」冒充金句。
function verifyGoldQuotes(rawList, index, limit) {
  const out = [];
  const seen = new Set();
  let dropped = 0;
  for (const raw of Array.isArray(rawList) ? rawList : []) {
    if (out.length >= limit) break;
    if (!raw || typeof raw !== 'object') { dropped++; continue; }
    const text = str(raw.text, '') || str(raw.quote, '');
    const hint = str(raw.speaker, '');
    const comment = clipReportText(raw.comment || raw.reason || raw.note || raw.remark || '', 120);
    const found = findVerifiedQuote(index, text, hint);
    if (!found || found.target.length < 6 || found.target.length > 140) { dropped++; continue; }
    const cNorm = comment.replace(/\s+/g, '').replace(/[。！!，,、；;：:“”"'‘’]/g, '');
    const genericComment = /^(?:这?句?(?:话)?(?:很|太|真|确实|实在|非常|好)?(?:经典|搞笑|好笑|有道理|说得对|说得好|对|绝了|精辟|真实|戳心|一针见血|总结到位|笑死|好笑|有意思|不错|牛)(?:啊|了|的|呀|哈|呢|吧)*)$/.test(cNorm);
    if (comment.length < 6 || cNorm === found.target || genericComment) { dropped++; continue; }
    if (cNorm.includes(found.target) && cNorm.length - found.target.length < 8) { dropped++; continue; }
    if (seen.has(found.target)) { dropped++; continue; }
    seen.add(found.target);
    out.push({ text: found.quote, speaker: found.hit.speaker, time: found.hit.time, comment });
  }
  return { quotes: out, dropped };
}

function collectLinkItems(messages) {
  const out = [];
  const seen = new Set();
  for (const m of Array.isArray(messages) ? messages : []) {
    if (str(m?.type, '') !== 'link') continue;
    const original = str(m?.text, '').trim();
    const title = clipReportText(original.replace(/^\[链接\]\s*/, ''), 140);
    if (!title || seen.has(title)) continue;
    seen.add(title);
    out.push({ title, speaker: str(m?.speaker, '群友'), time: str(m?.time, '') });
    if (out.length >= 60) break;
  }
  return out;
}

function normLinkTitle(value) {
  return str(value, '')
    .replace(/^\[链接\]\s*/, '')
    .replace(/\s+/g, '')
    .replace(/[“”"'‘’「」『』《》【】（）()·.,，。!！?？:：;；~～\-—_]/g, '')
    .toLowerCase();
}

function normalizeLinkFocus(rawList, linkItems) {
  const out = [];
  for (const raw of Array.isArray(rawList) ? rawList : []) {
    if (out.length >= 3) break;
    if (!raw || typeof raw !== 'object') continue;
    const topic = clipReportText(raw.topic || raw.theme || '', 40);
    const summary = clipReportText(raw.summary || raw.insight || raw.focus || '', 220);
    if (!topic || !summary) continue;
    const exList = Array.isArray(raw.examples) ? raw.examples : (Array.isArray(raw.titles) ? raw.titles : []);
    const links = [];
    const seen = new Set();
    for (const ex of exList) {
      const en = normLinkTitle(typeof ex === 'string' ? ex : (ex?.title || ex?.quote || ''));
      if (en.length < 3) continue;
      const hit = linkItems.find((l) => {
        const tn = normLinkTitle(l.title);
        return !!tn && (tn === en || tn.includes(en) || (en.length >= 4 && en.includes(tn)));
      });
      if (!hit) continue;
      const key = normLinkTitle(hit.title);
      if (seen.has(key)) continue;
      seen.add(key);
      links.push({ title: hit.title, speaker: hit.speaker, time: hit.time });
    }
    if (!links.length) continue; // 对不上真实链接的「观察」一律不进入报告
    out.push({ topic, summary, links });
  }
  return out;
}

function normalizeGroupDeep(rawObj, ctx) {
  const { index, names, nameIndex, threadMax, quoteLimit, linkItems } = ctx;
  const obj = rawObj && typeof rawObj === 'object' ? rawObj : {};
  const threads = [];
  let droppedThreads = 0;
  const rawThreads = Array.isArray(obj.mainThreads) ? obj.mainThreads : [];
  for (const raw of rawThreads) {
    if (threads.length >= threadMax) break;
    if (!raw || typeof raw !== 'object') { droppedThreads++; continue; }
    const title = clipReportText(raw.title || raw.topic || '', 60);
    const summary = clipReportText(raw.summary || raw.takeaway || raw.content || '', 260);
    const evidence = verifyEvidence(raw.evidence, index, { max: 2, minLen: 6, maxLen: 240 });
    if (!title || !summary || !evidence.length) { droppedThreads++; continue; }
    // 推断提出者/推动者时按消息真实时间取最早可见发言，并汇集不同发言人，不再简单把 evidence[0] 当提出者。
    const byTime = evidence.slice().sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')));
    let proposer = resolveKnownName(raw.proposer || raw.proposedBy || raw.originator || raw.raiser || '', names, nameIndex);
    let proposerInferred = false;
    // 提出者必须能被证据里的真实发言人支撑；模型写了一个对不上证据的名字时，
    // 退回证据中排在前面的发言人，并把该归因标记为推断，报告据此措辞“最早可见回应者”。
    if (!proposer || !evidence.some((e) => e.speaker === proposer)) {
      proposer = byTime[0].speaker;
      proposerInferred = true;
    }
    let leaders = [];
    for (const l of Array.isArray(raw.leaders) ? raw.leaders : []) {
      const nm = resolveKnownName(typeof l === 'string' ? l : (l?.name || l?.nickname || ''), names, nameIndex);
      if (nm && !leaders.includes(nm)) leaders.push(nm);
    }
    let leadersInferred = false;
    if (!leaders.length) {
      // 只有证据里实际接话/回应的其他发言人才作为推动者候选；不凭发言总量推定主导。
      for (const e of byTime) {
        if (e.speaker && !leaders.includes(e.speaker) && leaders.length < 3) leaders.push(e.speaker);
      }
      if (!leaders.length) leaders = [proposer];
      leadersInferred = true;
    }
    const stance = clipReportText(raw.stance || raw.stanceSummary || '', 140);
    threads.push({ title, proposer, proposerInferred, leaders, leadersInferred, summary, stance, evidence });
  }
  const gold = verifyGoldQuotes(obj.quotes, index, quoteLimit);
  const linkFocus = normalizeLinkFocus(obj.linkFocus || obj.linkTopics || [], linkItems);
  const headline = clipReportText(obj.headline || obj.takeaway || obj.oneLiner || '', 60);
  const dynamics = clipReportText(obj.dynamics || '', 180);
  let summary = clipReportText(obj.summary || obj.overview || '', 600);
  let summaryInferred = false;
  if (!summary) {
    summaryInferred = true;
    if (headline) summary = headline;
    else if (threads.length) summary = `${threads[0].title}：${threads[0].summary}`;
    else summary = '本次群级深读未返回有效综述。';
  }
  return {
    groupDeep: {
      headline: headline || threads[0]?.title || '群聊要点',
      summary,
      summaryInferred,
      mainThreads: threads,
      quotes: gold.quotes,
      linkFocus,
      dynamics,
      timeline: [],
    },
    dropped: {
      threads: droppedThreads,
      quotes: gold.dropped,
      linkFocus: Math.max(0, (Array.isArray(obj.linkFocus) ? obj.linkFocus.length : 0) - linkFocus.length),
    },
  };
}

function compactOverview(partials, maxChars = 50000) {
  const valid = (Array.isArray(partials) ? partials : []).filter((p) => p && typeof p === 'object' && !p.__error);
  if (!valid.length) return [];
  const per = Math.max(150, Math.floor(maxChars / valid.length));
  let topicSlots = 4, quoteSlots = 3, maxTitle = 36, maxSummary = 90, maxEv = 64, maxQuote = 64, maxNotes = 70;
  if (per < 1100) { topicSlots = 3; quoteSlots = 2; maxTitle = 28; maxSummary = 72; maxEv = 48; maxQuote = 52; maxNotes = 50; }
  if (per < 700) { topicSlots = 2; quoteSlots = 1; maxTitle = 22; maxSummary = 50; maxEv = 36; maxQuote = 40; maxNotes = 36; }
  if (per < 380) { topicSlots = 1; quoteSlots = 1; maxTitle = 18; maxSummary = 36; maxEv = 28; maxQuote = 32; maxNotes = 24; }
  return valid.map((p, i) => {
    const topics = (Array.isArray(p.topics) ? p.topics : []).slice(0, topicSlots).map((t) => ({
      title: clipReportText(t?.title || t?.topic || '', maxTitle),
      summary: clipReportText(t?.summary || t?.detail || '', maxSummary),
      evidence: (Array.isArray(t?.evidence) ? t.evidence : []).slice(0, 1).map((e) => clipReportText(typeof e === 'string' ? e : (e?.quote || e?.text || ''), maxEv)).filter(Boolean),
    })).filter((t) => t.title || t.summary);
    const quotes = (Array.isArray(p.quotes) ? p.quotes : []).slice(0, quoteSlots).map((q) => ({
      text: clipReportText(q?.text || q?.quote || '', maxQuote),
      speaker: clipReportText(q?.speaker || '', 30),
    })).filter((q) => q.text);
    return { i: i + 1, t: topics, q: quotes, n: clipReportText(p.notes || p.note || '', maxNotes) };
  }).filter((x) => x.t.length || x.q.length || x.n);
}

function makeLightFactualProfile(name, activity, reason) {
  const share = Number(activity.share || 0).toFixed(1).replace(/\.0$/, '');
  const notes = reason === 'deep_missing'
    ? '画像模型未返回结果，仅保留客观参与记录。'
    : '未进入本期深度画像范围（发言未达门槛或超出画像名额），仅保留客观参与记录，不贴性格或角色标签。';
  return {
    nickname: name,
    // 缺失画像的成员本来就是达到门槛的活跃成员，保留其 core/active 层级；
    // 只有未达门槛、或明确为 light 的成员才归入轻量记录。
    tier: reason === 'deep_missing'
      ? (activity.tier === 'core' || activity.tier === 'active' ? activity.tier : 'active')
      : 'light',
    // deep_missing = 达到深度画像门槛但模型失败/无合格原话；no_evidence = 本来就未达门槛。
    // 报告必须区分这两者，不能把活跃成员的画像缺失写成“低参与成员”。
    evidenceStatus: reason === 'deep_missing' ? 'deep_missing' : 'no_evidence',
    statusNote: notes,
    oneLiner: `本期发言 ${activity.count} 条（占 ${share}%）；${notes}`,
    role: '',
    behavior: '',
    impact: '',
    traits: [],
    style: '',
    topics: [],
    quotes: [],
    activity: { ...activity, tier: 'light' },
  };
}

function acceptDeepProfile(raw, canonical, index) {
  if (!raw || typeof raw !== 'object') return null;
  const oneLiner = clipReportText(raw.oneLiner ?? raw.oneliner ?? raw.summary ?? raw.tagline ?? '', 80);
  const role = clipReportText(raw.role || '', 30);
  const behavior = clipReportText(raw.behavior || '', 120);
  const impact = clipReportText(raw.impact || '', 100);
  const style = clipReportText(raw.style || '', 24);
  const uniqStrings = (arr, max, len) => {
    const out = [];
    const seen = new Set();
    for (const x of Array.isArray(arr) ? arr : []) {
      const t = clipReportText(typeof x === 'string' ? x : (x?.name || x?.text || ''), len);
      const k = t.replace(/\s+/g, '');
      if (!t || seen.has(k)) continue;
      seen.add(k);
      out.push(t);
      if (out.length >= max) break;
    }
    return out;
  };
  const traits = uniqStrings(raw.traits, 4, 16);
  const topics = uniqStrings(raw.topics, 4, 18);
  const hasSubstance = !!(oneLiner || role || behavior || impact || style || traits.length || topics.length);
  if (!hasSubstance) return null;
  const verified = verifyEvidence(raw.quotes, index, { max: 8, minLen: 6, maxLen: 180 });
  const quotes = verified
    .filter((q) => q.speaker === canonical)
    .slice(0, 2)
    .map((q) => ({ text: q.quote, speaker: q.speaker, time: q.time }));
  // 没有一条能回查、且署名为本人的直接引语，就不给深度画像（改用客观参与事实），
  // 避免出现“发言很少、标签很多、零论据”的成员卡。
  if (!quotes.length) return null;
  return { nickname: canonical, oneLiner, role, behavior, impact, traits, style, topics, quotes };
}

function dedupeAnalysisEvidence(analysis) {
  const seen = new Set();
  const take = (text) => {
    const k = normQuoteText(text);
    if (k.length < 4 || seen.has(k)) return false;
    seen.add(k);
    return true;
  };
  const removed = { threads: 0, goldQuotes: 0, moduleFindings: 0 };
  const gd = analysis?.groupDeep;
  if (gd && Array.isArray(gd.mainThreads)) {
    const kept = [];
    for (const t of gd.mainThreads) {
      const ev = (Array.isArray(t.evidence) ? t.evidence : []).filter((e) => take(e?.quote));
      if (ev.length) { t.evidence = ev; kept.push(t); }
      else removed.threads++;
    }
    gd.mainThreads = kept;
  }
  if (gd && Array.isArray(gd.quotes)) {
    const before = gd.quotes.length;
    gd.quotes = gd.quotes.filter((q) => take(q.text));
    removed.goldQuotes += before - gd.quotes.length;
  }
  for (const mod of Array.isArray(analysis?.modules) ? analysis.modules : []) {
    if (!Array.isArray(mod.findings)) continue;
    const had = mod.findings.length;
    mod.findings = mod.findings.filter((f) => {
      const ev = (Array.isArray(f.evidence) ? f.evidence : []).filter((e) => take(e?.quote));
      if (!ev.length) return false;
      f.evidence = ev;
      return true;
    });
    removed.moduleFindings += had - mod.findings.length;
    if (had > 0 && !mod.findings.length) mod.evidenceDeduped = true;
  }
  // 画像的引语是“这个判断为何成立”的直接论据，不与主线/金句/专题做互斥去重：
  // 同一句本人原话可能既是金句又是画像依据；若在这里删空，画像会变成无依据的标签。
  // 画像内部的重复已在 acceptDeepProfile 中按本人、按条数收敛。
  return removed;
}

/* ------------------------------------------------------------------ *
 * 专业建议：面向报告角色与目的、由真实统计/结论/原文支撑的行动方案
 * ------------------------------------------------------------------ */

const RECOMMENDATION_MAX = 4;

function charLength(value) {
  return [...String(value ?? '')].length;
}

/** 纯粹的口号/通用套话（加上具体对象、时机、动作或判据后不会被误伤）。 */
function isGenericAdviceText(value) {
  const norm = String(value || '').replace(/[\s，,。.!！?？、；;：:]+/g, '');
  if (!norm) return true;
  return /^(?:(?:请|建议|需要|要|可以|尽量|多多|积极|主动|持续|进一步|加强|提高|提升|增强|促进|增加|改善|重视|注重|营造|保持|维护|鼓励)(?:群内|群里|群友|成员|大家|日常|平时|更多|彼此|之间|良好|积极|有效|整体|团队)*(?:沟通|互动|交流|参与|活跃|活跃度|氛围|讨论|关系|粘性|凝聚力|反馈|分享|表达|联系|温度|内容质量|质量|管理|运营)(?:，?(?:多|积极|主动|多多|及时|加强)(?:沟通|互动|交流|参与|发言|分享|反馈))*)+$/.test(norm);
}

/** 从已回查通过的正文证据中收集供建议引用的原话库（不改写、不新增假引语）。 */
function collectRecommendationEvidence(analysis) {
  const out = [];
  const seen = new Set();
  const add = (speaker, quote) => {
    const text = clipReportText(quote || '', 220);
    const key = normQuoteText(text);
    if (key.length < 6 || seen.has(key)) return;
    seen.add(key);
    out.push({ speaker: str(speaker, ''), quote: text });
  };
  const gd = analysis?.groupDeep;
  if (gd && typeof gd === 'object') {
    for (const t of Array.isArray(gd.mainThreads) ? gd.mainThreads : []) {
      for (const e of Array.isArray(t?.evidence) ? t.evidence : []) add(e?.speaker, e?.quote);
    }
    for (const q of Array.isArray(gd.quotes) ? gd.quotes : []) add(q?.speaker, q?.text);
  }
  for (const m of Array.isArray(analysis?.modules) ? analysis.modules : []) {
    for (const f of Array.isArray(m?.findings) ? m.findings : []) {
      for (const e of Array.isArray(f?.evidence) ? f.evidence : []) add(e?.speaker, e?.quote);
    }
  }
  for (const p of Array.isArray(analysis?.profiles) ? analysis.profiles : []) {
    for (const q of Array.isArray(p?.quotes) ? p.quotes : []) add(q?.speaker ?? p?.nickname, q?.text ?? q?.quote);
  }
  return out.slice(0, 36);
}

function buildRecommendationPrompt(analysis, preset, stats, evidencePool, feedback) {
  const gd = analysis?.groupDeep || {};
  const context = {
    template: {
      name: str(preset?.name, ''), role: str(preset?.role, ''), purpose: str(preset?.purpose, ''),
      description: str(preset?.description, ''),
      adviceFocus: str(preset?.adviceFocus, '') || `围绕报告目的，为「${str(preset?.role, '读者')}」给出能直接采用的下一步行动。`,
    },
    reportFindings: {
      headline: str(gd.headline, ''),
      summary: str(gd.summary, ''),
      dynamics: str(gd.dynamics, ''),
      mainThreads: (Array.isArray(gd.mainThreads) ? gd.mainThreads : []).map((t) => ({
        title: t.title, proposer: t.proposer, leaders: t.leaders, summary: t.summary, stance: t.stance,
      })),
      goldQuotes: (Array.isArray(gd.quotes) ? gd.quotes : []).map((q) => ({ speaker: q.speaker, text: q.text, comment: q.comment })),
      linkFocus: Array.isArray(gd.linkFocus) ? gd.linkFocus : [],
      modules: (Array.isArray(analysis?.modules) ? analysis.modules : []).map((m) => ({
        label: m.label, summary: m.summary || m.content,
        findings: (Array.isArray(m.findings) ? m.findings : []).map((f) => ({ claim: f.claim, action: f.action || '' })),
      })),
      profiles: (Array.isArray(analysis?.profiles) ? analysis.profiles : [])
        .filter((p) => p?.tier !== 'light' && (p?.oneLiner || p?.role))
        .map((p) => ({ nickname: p.nickname, oneLiner: p.oneLiner || '', role: p.role || '' })),
    },
  };
  return [
    '你是这份群聊分析报告的资深行动顾问。请只输出一个合法 JSON 对象，为报告新增独立的「专业建议」板块。',
    '这不是重复分析结论，也不是泛泛的社群运营口号；读者读完必须知道「针对哪个真实现象、凭什么、我具体该怎么做、做到什么算有效」。',
    `本次报告角色：${str(preset?.role, '群成员')}；报告目的：${str(preset?.purpose, '读懂本群')}。`,
    `本模板明确要求的建议重点：${context.template.adviceFocus}`,
    '',
    '输出格式：',
    '{"recommendations":[{"priority":"高|中|低","title":"≤24字：行动主题，不写泛泛口号","phenomenon":"≤90字：只写本报告数据/结论中确实存在的具体现象或问题（谁、在什么场景、发生什么）","basis":"≤150字：说明依据——引用本报告统计数字或结论，解释这个现象为什么需要处理/为何会导向下面的动作","actions":["≤90字：具体做法 1（谁、何时/什么触发条件、在哪里、做什么或说什么）","≤90字：具体做法 2（可直接照做的步骤、话术、材料或分工）","可选：具体做法 3"],"evidence":[{"speaker":"群昵称","quote":"原话池中的逐字原文"}],"success":"≤70字：可观察的效果判据或复盘时间点，例如看哪项回应/人数/完成信号，而不是空泛的“氛围更好”"}]}',
    '',
    '写建议的硬规则：',
    '1) 围绕上面的角色、目的和「建议重点」给 2–4 条不同优先级的建议，至少 1 条、最多 4 条；宁少勿凑，不要每条都写成同一个套子。必须给出真正能帮该角色推进事情的动作。',
    '2) phenomenon 必须来自 <report> 的现象/统计；basis 必须把它与下面 actions 连起来，所有数字、比例、时间只能用 <stats> 或正文里的，不能编造。若材料不足以支持某建议，直接不写。',
    '3) actions 至少 2 步，至少包含明确的对象与执行方式：发在哪里/给谁发、日期或触发时机、可直接采用的话术/清单/分工/核实步骤；不要只写“加强互动、保持沟通、鼓励参与、营造氛围、提升质量、定期复盘”这类通用话术。',
    '4) evidence 每条建议 1–2 句，必须从 <evidence_pool> 原样复制 speaker 和 quote（逐字、连续、不改写、不拼接、不省略）；它用于支撑前面的判断，不能拿一条无关原话硬配。若原话池为空才可留空。',
    '5) success 必须给出读者能实际检查的信号或时间点，与 actions 对应；不要写“增强凝聚力”之类无判据的话。',
    '6) 语气可以顺承本模板风格，但建议必须务实、克制、尊重群成员；不臆测私情、健康、身份，不编造群外热点，不建议骚扰式私信、操控或不当曝光。',
    '7) 禁止出现「口径与质检」「系统提示」「JSON」「QC」等内部流程词；称呼只用输入中的群昵称（本人由引擎标注），不写实名、单位、备注或 wxid。',
    ...(feedback ? ['', `上一次输出未被采用：${feedback}。请据此修正后重新输出完整 JSON。`] : []),
    '',
    '<stats>', JSON.stringify(stats), '</stats>',
    '<report>', JSON.stringify(context.reportFindings).slice(0, 26000), '</report>',
    `<evidence_pool>（共 ${evidencePool.length} 条，按此原样引用）`, JSON.stringify(evidencePool).slice(0, 16000), '</evidence_pool>',
  ].join('\n');
}

function normalizeRecommendations(rawObj, index, opts = {}) {
  const rawList = Array.isArray(rawObj) ? rawObj
    : (Array.isArray(rawObj?.recommendations) ? rawObj.recommendations
      : (Array.isArray(rawObj?.items) ? rawObj.items : []));
  const issues = [];
  const items = [];
  const seenTitles = new Set();
  let dropped = 0;
  const evidenceAvailable = Number(opts.evidenceAvailable || 0) > 0;
  for (let i = 0; i < rawList.length && items.length < RECOMMENDATION_MAX; i++) {
    const raw = rawList[i];
    const reject = (why) => { dropped++; if (issues.length < 8) issues.push(`第${i + 1}条：${why}`); };
    if (!raw || typeof raw !== 'object') { reject('不是对象'); continue; }
    const title = clipReportText(raw.title || raw.topic || raw.name || '', 48);
    const phenomenon = clipReportText(raw.phenomenon || raw.issue || raw.problem || raw.target || '', 180);
    const basis = clipReportText(raw.basis || raw.reason || raw.evidenceSummary || raw.rationale || '', 300);
    const pRaw = str(raw.priority, '中').trim().toLowerCase();
    const priority = /^(high|p0|p1|高|高优先|优先|紧急)$/.test(pRaw) ? '高'
      : /^(low|p3|低|较低|长期|低优先)$/.test(pRaw) ? '低' : '中';
    const actionsRaw = Array.isArray(raw.actions) ? raw.actions
      : (Array.isArray(raw.steps) ? raw.steps : (raw.action ? [raw.action] : []));
    const actions = [];
    for (const a of actionsRaw) {
      const t = clipReportText(typeof a === 'string' ? a : (a?.text || a?.action || a?.detail || ''), 150);
      if (t && !actions.some((x) => x.replace(/\s+/g, '') === t.replace(/\s+/g, ''))) actions.push(t);
      if (actions.length >= 4) break;
    }
    const success = clipReportText(raw.success || raw.successCriteria || raw.successMeasure || raw.measure || raw.signal || raw.kpi || '', 120);
    if (charLength(title) < 4) { reject('缺少具体的行动标题'); continue; }
    if (charLength(phenomenon) < 8) { reject('缺少针对的具体现象'); continue; }
    if (charLength(basis) < 16) { reject('缺少结合报告数据/结论的依据'); continue; }
    if (actions.length < 2) { reject('至少需要 2 个具体行动步骤'); continue; }
    if (actions.some((a) => charLength(a) < 10)) { reject('行动步骤过于简短空泛'); continue; }
    if (charLength(success) < 6) { reject('缺少可观察的完成/效果判据'); continue; }
    const allText = [title, phenomenon, basis, ...actions, success].join(' ');
    if (/口径与质检|系统提示|未返回可解析|undefined|null|\[object Object\]/.test(allText)) { reject('含内部流程词或占位符'); continue; }
    if ([title, phenomenon, basis, ...actions, success].some(isGenericAdviceText)) { reject('存在通用空话，未落到具体动作'); continue; }
    const evidence = verifyEvidence(raw.evidence, index, { max: 2, minLen: 6, maxLen: 240 });
    if (evidenceAvailable && !evidence.length) { reject('缺少能在原文中逐字核对的证据'); continue; }
    const tk = title.replace(/\s+/g, '');
    if (seenTitles.has(tk)) { reject('标题重复'); continue; }
    seenTitles.add(tk);
    items.push({ id: `rec-${items.length + 1}`, priority, title, phenomenon, basis, actions, evidence, success });
  }
  if (!rawList.length) issues.push('未返回任何建议');
  return { items, dropped, issues };
}

async function generateRecommendations(analysis, preset, settings, svc, helpers, run, signal, index) {
  const evidencePool = collectRecommendationEvidence(analysis);
  let feedback = '';
  let lastErr = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const prompt = buildRecommendationPrompt(analysis, preset, analysis.stats || {}, evidencePool, feedback);
      helpers.log(run, `开始生成专业建议（第 ${attempt}/2 次；围绕「${str(preset?.role, '读者')}」的报告目的，可用原话池 ${evidencePool.length} 条）…`);
      const rawText = await callLLM(svc, settings, prompt, helpers, run, `专业建议·第${attempt}次`, signal);
      const obj = parseLoose(rawText);
      if (!obj || typeof obj !== 'object') {
        lastErr = '模型未返回可解析的专业建议 JSON';
        feedback = '必须只返回一个含 recommendations 数组的合法 JSON 对象';
        helpers.log(run, `专业建议第 ${attempt} 次无效：${lastErr}`);
        continue;
      }
      const norm = normalizeRecommendations(obj, index, { evidenceAvailable: evidencePool.length });
      if (norm.items.length) {
        analysis.recommendations = norm.items;
        analysis.recommendationFocus = str(preset?.adviceFocus, '');
        helpers.log(run, `专业建议完成：保留 ${norm.items.length} 条可执行建议（${norm.items.map((x) => `${x.priority}·${x.title}`).join('；')}）。`);
        if (norm.dropped) helpers.log(run, `专业建议质量门槛剔除 ${norm.dropped} 条：${norm.issues.slice(0, 4).join('；')}`);
        return;
      }
      lastErr = norm.issues.slice(0, 4).join('；') || '未返回合格建议';
      feedback = lastErr;
      helpers.log(run, `专业建议第 ${attempt} 次未通过质量门槛：${lastErr}`);
    } catch (e) {
      if (isAbort(e) || signal?.aborted) throw e;
      lastErr = shortText(e?.message || e, 220);
      feedback = '模型调用未成功，请返回完整、结构正确的建议';
      helpers.log(run, `专业建议第 ${attempt} 次生成失败：${lastErr}`);
    }
  }
  throw new Error(`专业建议生成失败：${lastErr || '模型未返回符合要求的建议'}。为避免交付没有实用建议的报告，本次未完成。`);
}

async function analyze(clean, preset, settings, svc, helpers, run, signal) {
  const degraded = [];
  const messages = Array.isArray(clean.messages) ? clean.messages : [];
  const speakers = Array.isArray(clean.speakers) ? clean.speakers : [];
  const names = [...new Set([
    ...speakers.map((s) => str(s?.name, '').trim()),
    ...messages.map((m) => str(m?.speaker, '').trim()),
  ].filter(Boolean))];
  const model = { provider: settings.provider, model: settings.model };
  const stats = computeChatStats(messages);
  const ranking = rankSpeakers(messages, names);
  const index = buildQuoteIndex(clean);
  const linkItems = collectLinkItems(messages);
  const nameIndex = new Map();
  for (const n of names) {
    const k = normalizeNameKey(n);
    if (k && !nameIndex.has(k)) nameIndex.set(k, n);
  }
  const analysis = {
    schema: 'wa-analysis/v1',
    generatedAt: nowIso(),
    model,
    presetContext: { name: str(preset?.name, ''), role: str(preset?.role, ''), purpose: str(preset?.purpose, ''), adviceFocus: str(preset?.adviceFocus, ''), description: str(preset?.description, '') },
    stats,
    sample: null,
    profiles: [],
    groupDeep: { headline: '', summary: '', mainThreads: [], quotes: [], linkFocus: [], dynamics: '', timeline: [] },
    modules: [],
    // 报告最后一块「专业建议」：由宿主回查原文，独立于各分析模块生成。
    recommendations: [],
    // structured 为旧报告兼容字段；新报告直接读取各模块 findings / 主线 / quotes。
    structured: {},
    degraded,
  };

  // 覆盖整个时间窗的抽样：切成 ceil(N/cap) 个连续时段，每段取居中的连续对话块，保留上下文。
  let sampleMessages;
  if (messages.length <= ANALYSIS_MESSAGE_CAP) {
    sampleMessages = messages.slice();
  } else {
    sampleMessages = [];
    const blockCount = Math.ceil(messages.length / ANALYSIS_MESSAGE_CAP);
    const per = Math.floor(ANALYSIS_MESSAGE_CAP / blockCount);
    for (let b = 0; b < blockCount; b++) {
      const s = Math.floor((b * messages.length) / blockCount);
      const e = Math.floor(((b + 1) * messages.length) / blockCount);
      const size = Math.min(per, e - s);
      const start = s + Math.floor((e - s - size) / 2);
      sampleMessages.push(...messages.slice(start, start + size));
    }
  }
  // 设置面板与宿主共用同一合法区间（20–1000）：不再静默把较小的设置改大。
  const batchSize = intOf(settings.batchSize, 60, PROFILE_MIN_BATCH, 1000);
  const parts = chunks(sampleMessages, batchSize);
  const sampleInfo = {
    total: messages.length,
    analyzed: sampleMessages.length,
    batches: parts.length,
    batchSize,
    strategy: messages.length <= ANALYSIS_MESSAGE_CAP ? '全量分析' : '分时区等量抽样：每段取居中连续对话块，保留上下文并覆盖整个时间窗',
  };
  analysis.sample = sampleInfo;
  helpers.log(run, `开始分析：全窗口 ${messages.length} 条消息 / ${names.length} 位发言人；本次有效分析 ${sampleInfo.analyzed} 条（${sampleInfo.strategy}），分 ${parts.length} 个片段（每段≤${batchSize} 条）。`);
  run.stage = '正在分析聊天内容';
  run.progress = 38;
  await helpers.persist();

  const rethrowIfAbort = (e) => { if (isAbort(e) || signal?.aborted) throw e; };
  const threadLimit = Math.max(3, Math.min(intOf(settings.threadTarget, 8, 1, 50), THREAD_MAX));
  const goldLimit = Math.max(3, Math.min(intOf(settings.quoteTarget, 10, 1, 100), GOLD_QUOTE_MAX));
  const parallelStart = Date.now();
  helpers.log(run, '阶段1（片段概览）与成员画像并行启动（2 路）；概览就绪后群级深读与自定义模块并行接续，证据统一回查原文。');

  // 1) 片段概览（并行）
  const partialsTask = mapLimit(parts, settings.concurrency, async (part, idx) => {
    const first = str(part[0]?.time, '');
    const last = str(part[part.length - 1]?.time, '');
    const prompt = [
      `你是群聊片段分析员。请阅读第 ${idx + 1}/${parts.length} 段聊天记录（${part.length} 条，${first || '时间未标注'} 至 ${last || '时间未标注'}）。`,
      '只提取本段真实、有信息量的内容，不评价整群，不编造。输出严格 JSON：',
      '{"topics":[{"title":"≤12字","summary":"≤70字：谁在讨论什么、进展/分歧/结果","evidence":["逐字原文摘录，≤64字"]}],"quotes":[{"text":"逐字原文摘录","speaker":"昵称"}],"notes":"≤55字：仅记录氛围、冲突、链接/资源线索；没有就空串"}',
      'topics 最多 4 条，每条 1–2 条 evidence；quotes 最多 3 条，只收有观点/情绪/梗的原话；宁缺毋滥。',
      'evidence 与 quotes.text 必须逐字、连续摘自消息正文，不能引用“[图片]”等占位；speaker 用消息里的昵称；禁止实名/备注/单位。',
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

  // 分层门槛：发言量达到门槛的活跃成员才进入深度画像（最多 16 位）；其余只给客观参与事实。
  const activeFloor = messages.length < 80 ? 3 : Math.min(150, Math.max(6, Math.ceil(messages.length * 0.005)));
  const deepNames = ranking.filter((x) => x.count >= activeFloor).slice(0, PROFILE_MAX_DEEP).map((x) => x.name);
  const deepSet = new Set(deepNames);
  const activityFor = (a) => ({
    ...a,
    tier: !deepSet.has(a.name) ? 'light' : (a.rank <= 5 ? 'core' : 'active'),
  });

  // 2) 成员画像（不依赖 partials，与阶段1并行）
  const profilesTask = (async () => {
    if (!settings.profilesEnabled || !names.length) {
      if (!settings.profilesEnabled) degraded.push({ stage: '成员画像', message: '按设置跳过逐人画像。' });
      analysis.profiles = [];
      return;
    }
    const factualAll = (reason) => ranking.map((a) => makeLightFactualProfile(a.name, activityFor(a), deepSet.has(a.name) ? reason : 'light'));
    if (!deepNames.length) {
      analysis.profiles = factualAll('light');
      helpers.log(run, `成员画像：本期没有成员达到深度画像门槛（≥${activeFloor} 条），${ranking.length} 位发言人均只呈现客观参与事实，不贴性格/角色标签。`);
      return;
    }
    helpers.log(run, `开始生成成员画像：对 ${deepNames.length} 位最活跃成员（本期发言≥${activeFloor} 条）做深度画像；其余 ${Math.max(0, ranking.length - deepNames.length)} 位成员只保留客观参与记录。`);
    try {
      const byName = new Map(names.map((n) => [n, []]));
      for (const m of messages) {
        const n = str(m?.speaker, '').trim();
        if (byName.has(n)) byName.get(n).push(m);
      }
      const indicesByName = new Map(names.map((n) => [n, []]));
      messages.forEach((m, i) => {
        const n = str(m?.speaker, '').trim();
        if (indicesByName.has(n)) indicesByName.get(n).push(i);
      });
      const clipCtx = (m) => {
        if (!m) return '';
        const t = clipReportText(String(m?.text ?? ''), 90);
        return t ? `${str(m?.speaker, '群友')}：${t}` : '';
      };
      const items = ranking.filter((a) => deepSet.has(a.name)).map((a) => ({
        nickname: a.name,
        activity: { messages: a.count, sharePercent: a.share },
        // context 仅用于判断 behavior/impact（别人是否接话、追问、附和）；quotes 仍必须取 messages 里本人原话。
        context: pickEvenly(indicesByName.get(a.name) || [], 5).map((idx) => {
          const before = clipCtx(messages[idx - 1]);
          const after = clipCtx(messages[idx + 1]);
          const mine = clipCtx(messages[idx]);
          return (!before && !after) ? '' : [before ? `前文 ${before}` : '', `该成员 ${mine}`, after ? `后文 ${after}` : ''].filter(Boolean).join(' ｜ ');
        }).filter(Boolean),
        messages: pickEvenly(byName.get(a.name) || [], PROFILE_MESSAGE_SAMPLE).map((m) => ({ time: str(m?.time, ''), text: String(m?.text ?? '') })),
      }));
      const batches = chunks(items, 6);
      const results = await mapLimit(batches, settings.concurrency, async (batch) => {
        const payload = batch.map((b) => ({ nickname: b.nickname, activity: b.activity, context: b.context, messages: b.messages }));
        const prompt = [
          '请为下列群成员写「角色—行为—影响」画像。输入中 activity 是该成员在整个统计窗口的真实发言量与占比，messages 是从其全部发言中按时间均匀抽取的样本，context 是若干次发言的相邻对话（可据此判断他人是否回应/追问/附和）。',
          '输出严格 JSON：{"profiles":[{"nickname":"原样昵称","oneLiner":"≤36字：有信息量的参与特点（他通常怎么参与、关注什么），不写空泛的“很活跃/积极”","role":"≤14字：群内功能角色，必须由行为支撑，如话题发起者/答疑者/段子手/潜水观察者；拿不准留空","behavior":"≤60字：典型行为模式，须能在输入发言中找到依据","impact":"≤45字：对群内讨论/氛围的实际影响，如常被追问/带动接梗/促成决定","traits":["≤3个，每个≤8字，确有依据才写"],"style":"≤10字：表达风格","topics":["≤3个，每个≤10字，常聊话题"],"quotes":[{"text":"该成员本人的逐字原话","speaker":"昵称"}]}]}',
          '要求：只写材料能支撑的判断，证据少就少写；impact 必须能在 context 的他人回应里看到（如被追问/被附和/话题被接住），context 不能支撑就留空；不得编造成分、职业、单位、身份或群外关系；不得为了凑字段给任何人硬贴标签；不同成员不要套用同一段模板句。',
          'quotes 选 1–2 句最能支撑上述判断、有观点/情绪/个人特点的本人原文，逐字连续、不删改、不拼接、不用图片表情占位；没有合适原话就返回 []。speaker 必须是昵称，禁止实名/备注。',
          `本次报告角色：${str(preset?.role, '读者')}；目的：${str(preset?.purpose, '帮助读者了解这个群')}。画像只需突出与该目的相关的特点，但仍须诚实。`,
          '',
          '待画像成员：' + JSON.stringify(payload).slice(0, 70000),
        ].join('\n');
        const raw = await callLLM(svc, settings, prompt, helpers, run, '成员画像', signal);
        const obj = parseLoose(raw);
        const list = Array.isArray(obj) ? obj : (Array.isArray(obj?.profiles) ? obj.profiles : []);
        return { list, names: batch.map((b) => b.nickname) };
      }, signal);
      const got = new Map();
      for (const r of results) {
        if (r?.__error) { degraded.push({ stage: '成员画像', message: r.__error }); continue; }
        for (const rawP of r.list || []) {
          const canonical = resolveKnownName(rawP?.nickname, names, nameIndex);
          if (!canonical || got.has(canonical) || !deepSet.has(canonical)) continue;
          const accepted = acceptDeepProfile(rawP, canonical, index);
          if (accepted) got.set(canonical, accepted);
        }
      }
      const missing = [];
      analysis.profiles = ranking.map((a) => {
        if (!deepSet.has(a.name)) return makeLightFactualProfile(a.name, activityFor(a), 'light');
        const g = got.get(a.name);
        if (g) return { ...g, tier: activityFor(a).tier, activity: activityFor(a) };
        missing.push(a.name);
        return makeLightFactualProfile(a.name, activityFor(a), 'deep_missing');
      });
      if (missing.length) {
        degraded.push({ stage: '成员画像', message: `${missing.length} 位活跃成员未获得有效模型画像（${missing.slice(0, 6).join('、')}${missing.length > 6 ? ' 等' : ''}），已改用客观参与记录，未补写性格标签。` });
      }
      helpers.log(run, `成员画像完成：${got.size}/${deepNames.length} 位活跃成员生成深度画像，其余仅呈现客观参与事实。`);
    } catch (e) {
      rethrowIfAbort(e);
      degraded.push({ stage: '成员画像', message: shortText(e?.message || e, 200) });
      analysis.profiles = factualAll('deep_missing');
      helpers.log(run, '成员画像生成失败，已改用客观参与记录。');
    }
  })();

  // 3) 群级深读（依赖 partials；与自定义模块并行）
  const groupTask = (async () => {
    const partials = await partialsTask;
    if (!settings.groupEnabled) {
      degraded.push({ stage: '群级深读', message: '按设置跳过群级深读。' });
      analysis.groupDeep = { headline: '', summary: '', summaryInferred: false, mainThreads: [], quotes: [], linkFocus: [], dynamics: '', timeline: [], skipped: true };
      return;
    }
    helpers.log(run, '开始群级深读…');
    try {
      const overview = compactOverview(partials, 52000);
      const prompt = [
        '你正在为一篇有明确用途的群聊报告写「核心综述」。读者时间有限：先说结论，只保留服务报告目的、有原文可核对的内容。',
        `报告角色：${str(preset?.role, '群成员/读者')}。报告目的：${str(preset?.purpose, str(preset?.name, '读懂本群'))}。`,
        '严格输出一个 JSON 对象：',
        '{"headline":"≤22字，一句话总结论（有信息量、围绕报告目的，不是口号）","summary":"2–3句、≤150字：点明最值得关注的结论/趋势与最关键依据，不要逐个罗列话题","mainThreads":[{"title":"≤14字议题名","proposer":"最早提出/引出该议题的群昵称","leaders":["主要推动/接话互动的群昵称"],"summary":"≤80字：发生了什么—谁提出/谁推动—分歧或结果","stance":"≤40字：主要立场、分歧或共识","evidence":[{"speaker":"群昵称","quote":"逐字原文"}]}],"quotes":[{"text":"逐字原话","speaker":"群昵称","comment":"≤40字点评：它为什么值得记住/反映了什么，不要复述原话"}],"linkFocus":[{"topic":"≤14字：大家围绕链接关注/讨论了什么","summary":"≤70字：关注角度、争议或需求，不是复述标题","examples":["从下方链接标题中逐字选取的1–2个标题，用于核对"]}],"dynamics":"≤65字：讨论主要由谁带动、谁接话、有无单向输出；只写有行为证据的，材料不足可留空"}',
        `主线精选 ${Math.min(3, threadLimit)}–${threadLimit} 条（不必凑满）；金句最多 ${goldLimit} 条、通常 3–6 条（宁缺毋滥）；linkFocus 最多 3 条，没有链接材料就输出 []。`,
        '硬规则：',
        '- 主线必须写清谁提出、谁推动，不能只按发言量推定主导；每条 evidence 给 1–2 句不同发言人的逐字原话（优先能看出立场/接话关系的），不得改写、拼接或省略后冒充整句，也不能引用图片/表情占位。proposer/leaders 只能用输入里的昵称。',
        '- 金句不是随便一句长消息：要有记忆点；每条 comment 必须提供独立点评（为什么戳人/反映什么），禁止复述原话或写“很经典”。与主线证据不重复；没有合格的就减少。',
        '- 一切数字、时间必须与 <stats> 一致；不要根据标题臆测链接正文（只看得到标题与聊天反应，信息不足就少写）。',
        '- 所有昵称只能来自输入（selfLabel 由引擎推断）；禁止真实姓名、单位、备注、wxid。',
        '',
        '<stats>（程序按全窗口计算，供你引用）',
        JSON.stringify(stats),
        '</stats>',
        `<links>（${linkItems.length} 条链接消息的标题；只用于 linkFocus 核对，不需要罗列）`,
        linkItems.length ? JSON.stringify(linkItems).slice(0, 8000) : '[]',
        '</links>',
        `<segments>（按时间顺序的 ${overview.length} 段概览摘要；evidence/quotes 可从中选原话，但报告中的引用都会回查原文）`,
        JSON.stringify(overview).slice(0, 56000),
        '</segments>',
      ].join('\n');
      helpers.log(run, `群级深读素材：${overview.length} 段概览、全窗口统计（${stats.total} 条）、${linkItems.length} 条链接标题。`);
      const raw = await callLLM(svc, settings, prompt, helpers, run, '群级深读', signal);
      const obj = parseLoose(raw);
      if (!obj || typeof obj !== 'object') {
        degraded.push({ stage: '群级深读', message: '模型未返回可解析的群级深读 JSON。' });
      }
      const norm = normalizeGroupDeep(obj, { index, names, nameIndex, threadMax: threadLimit, quoteLimit: goldLimit, linkItems });
      analysis.groupDeep = norm.groupDeep;
      if (norm.groupDeep.summaryInferred) {
        degraded.push({ stage: '群级深读', message: '模型未返回完整核心综述，已用标题或首条主线补全概述。' });
      }
      helpers.log(run, `群级深读完成：${norm.groupDeep.mainThreads.length} 条主线、${norm.groupDeep.quotes.length} 条带点评金句、${norm.groupDeep.linkFocus.length} 条链接热点。`);
      if (norm.dropped.threads || norm.dropped.quotes || norm.dropped.linkFocus) {
        helpers.log(run, `群级深读质量门槛剔除：主线 ${norm.dropped.threads} 条（缺结论或可核对原文）、金句 ${norm.dropped.quotes} 条（缺点评或非原文）、链接观察 ${norm.dropped.linkFocus} 条（对不上真实标题）。`);
      }
    } catch (e) {
      rethrowIfAbort(e);
      degraded.push({ stage: '群级深读', message: shortText(e?.message || e, 200) });
      analysis.groupDeep = {
        headline: '',
        summary: '群级深读未能完成，已保留统计与成员参与数据，未编造综述。请稍后重建重试。',
        summaryInferred: false,
        mainThreads: [],
        quotes: [],
        linkFocus: [],
        dynamics: '',
        timeline: [],
        failed: true,
      };
    }
  })();

  // 4) 自定义模块（依赖 partials；与群级深读并行）
  const wanted = preset.modules.filter((m) => m.enabled && str(m.requirement, ''));
  const modulesTask = (async () => {
    const partials = await partialsTask;
    if (!wanted.length) return;
    helpers.log(run, `开始生成 ${wanted.length} 个自定义模块（专题分析）…`);
    try {
      const overview = compactOverview(partials, 42000);
      const prompt = [
        '请按每个已启用模块的 requirement 分别写一段「专题观察」。这不是单人语录合集：按主题综合多位成员的说法、立场和依据，回答该模块提出的问题。',
        `报告角色：${str(preset?.role, '群成员/读者')}。报告目的：${str(preset?.purpose, str(preset?.name, '读懂本群'))}。每个模块的取舍都要服务这个目的与它自己的要求。`,
        '严格输出一个 JSON 对象：',
        '{"modules":[{"label":"原样使用模块名","summary":"≤70字：一句话直接回答该模块要求（专题核心发现），不要写“本模块分析了…”","findings":[{"claim":"≤65字：一条具体、可核对的发现/判断","evidence":[{"speaker":"群昵称","quote":"逐字原话"}],"action":"可选，≤50字：读者可据此做什么/下一步"}]}]}',
        '质量要求：',
        '- 每个模块 2–4 条 findings，按重要性排序；每条 findings 配 1–2 条 evidence，优先来自不同发言人、能互相印证或呈现分歧；证据不足就少写，无原文依据的判断不要写。',
        '- 除非模块明确要求单人，不得只围绕一个人的发言：每个专题尽量综合 ≥2 位成员的不同视角；如果确实只有单一来源，必须在 claim 里明说样本局限，不得包装成普遍现象。',
        '- evidence.quote 必须逐字、连续摘自消息正文（8–100字为宜），不得改写、拼接、用省略号截断后冒充原文；不要把话题摘要改写成引语。引用会回查 clean.json，不通过即剔除。',
        '- 各模块之间、与群级主线之间不要复用同一句原文或换个说法重复同一观点；按模块目的选择各自最相关的证据。',
        '- 用语克制具体，不写“大家一致认为”“气氛热烈”这类无依据套话；禁止实名/单位/备注/wxid，只用群昵称。',
        '',
        '本次启用的模块及要求（label 必须原样返回）：',
        JSON.stringify(wanted.map((m) => ({ label: m.label, requirement: m.requirement }))).slice(0, 12000),
        '',
        '<stats>（全窗口，程序计算）',
        JSON.stringify(stats),
        '</stats>',
        `<links>（${linkItems.length} 条链接标题）`,
        linkItems.length ? JSON.stringify(linkItems).slice(0, 5000) : '[]',
        '</links>',
        `<segments>（按时间顺序的 ${overview.length} 段概览摘要）`,
        JSON.stringify(overview).slice(0, 45000),
        '</segments>',
      ].join('\n');
      const raw = await callLLM(svc, settings, prompt, helpers, run, '自定义模块', signal);
      const obj = parseLoose(raw);
      const list = Array.isArray(obj) ? obj : (Array.isArray(obj?.modules) ? obj.modules : []);
      const byLabel = new Map();
      for (const m of list) {
        const key = normalizeLabelKey(m?.label);
        if (key && !byLabel.has(key)) byLabel.set(key, m);
      }
      const missingMods = [];
      analysis.modules = wanted.map((m) => {
        const got = byLabel.get(normalizeLabelKey(m.label));
        let summary = clipReportText(got?.summary || got?.content || got?.overview || '', 500);
        const findingsRaw = Array.isArray(got?.findings) ? got.findings : [];
        const localSeen = new Set();
        const claimSeen = new Set();
        const findings = [];
        let rejected = 0;
        for (const fRaw of findingsRaw) {
          if (findings.length >= MODULE_FINDINGS_MAX) break;
          const claim = clipReportText(typeof fRaw === 'string' ? fRaw : (fRaw?.claim || fRaw?.finding || fRaw?.title || ''), 260);
          const evRaw = fRaw && typeof fRaw === 'object' ? fRaw.evidence : [];
          const action = fRaw && typeof fRaw === 'object' ? clipReportText(fRaw.action || fRaw.suggestion || fRaw.nextStep || '', 160) : '';
          if (!claim) { rejected++; continue; }
          const ck = claim.replace(/\s+/g, '');
          if (claimSeen.has(ck)) { rejected++; continue; }
          const evidence = verifyEvidence(evRaw, index, { max: 2, minLen: 6, maxLen: 240, seen: localSeen });
          if (!evidence.length) { rejected++; continue; }
          claimSeen.add(ck);
          findings.push({ claim, evidence, ...(action ? { action } : {}) });
        }
        if (findings.length && !summary) summary = findings[0].claim;
        if (!summary && !findings.length) {
          missingMods.push(m.label);
          return { key: m.key, label: m.label, content: '该模块未返回可核对的结论，未编造内容；请稍后重试。', summary: '', findings: [], failed: true };
        }
        if (!findings.length) {
          degraded.push({
            stage: '自定义模块：' + m.label,
            message: rejected
              ? `模型返回的 ${rejected} 条发现缺少可核对的逐字原文，已剔除；仅保留有依据的概述。`
              : '模型仅返回概述，未给出带原文证据的发现。',
          });
        } else if (rejected) {
          helpers.log(run, `自定义模块「${m.label}」质量门槛剔除 ${rejected} 条无原文依据或重复的发现。`);
        }
        return { key: m.key, label: m.label, content: summary, summary, findings };
      });
      for (const label of missingMods) degraded.push({ stage: '自定义模块：' + label, message: '模型未返回该模块的有效内容。' });
      const totalFindings = analysis.modules.reduce((n, m) => n + (m.findings?.length || 0), 0);
      helpers.log(run, `自定义模块完成：${analysis.modules.length - missingMods.length}/${wanted.length} 个模块，共 ${totalFindings} 条带原文证据的发现。`);
    } catch (e) {
      rethrowIfAbort(e);
      degraded.push({ stage: '自定义模块', message: shortText(e?.message || e, 200) });
      analysis.modules = wanted.map((m) => ({ key: m.key, label: m.label, content: '该模块分析失败：' + shortText(e?.message || e, 120), summary: '', findings: [], failed: true }));
    }
  })();

  helpers.log(run, '等待并行阶段汇聚…');
  await Promise.all([partialsTask, profilesTask, groupTask, modulesTask]);
  const parallelSecs = ((Date.now() - parallelStart) / 1000).toFixed(1);
  const deduped = dedupeAnalysisEvidence(analysis);
  const dedupeTotal = deduped.threads + deduped.goldQuotes + deduped.moduleFindings;
  if (dedupeTotal) {
    helpers.log(run, `跨板块引文去重：剔除重复/失去全部证据的主线 ${deduped.threads} 条、金句 ${deduped.goldQuotes} 条、模块发现 ${deduped.moduleFindings} 条（画像原话按成员保留，不参与互斥删除）。`);
  }
  helpers.log(run, `群级深读与自定义模块并行完成；本次并行段耗时 ${parallelSecs}s（含片段概览与画像）。`);

  // 5) 专业建议：等上述正文定稿并去重后生成，确保建议针对真实统计、结论与保留证据，
  // 而不是在分析前凭空写一段通用运营话术。失败重试一次；仍不合格则中止，不交付缺建议的报告。
  run.stage = '正在生成专业建议';
  run.progress = 80;
  await helpers.persist();
  await generateRecommendations(analysis, preset, settings, svc, helpers, run, signal, index);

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
  if (mode === 'last7d' || mode === 'last14d' || mode === 'last30d' || mode === 'lastN') {
    const days = mode === 'last7d' ? 7 : mode === 'last14d' ? 14 : mode === 'last30d' ? 30 : intOf(preset.lastNDays, 7, 1, 3650);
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
  const outDir = runDir(state, run.id, run);

  const setProgress = async (stage, progress, message) => {
    if (cancelled()) return;
    run.stage = stage;
    run.progress = progress;
    run.message = message;
    await helpers.persist();
  };

  try {
    if (!outDir) throw new Error('尚未设置有效的工作区或输出目录，无法生成报告。');
    run.outputDir = outDir;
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
          // 用户已勾选 PNG，交付时不能悄悄缺一张图；明确失败，由任务错误提示接手。
          throw new Error('PNG 长图渲染失败：' + shortText(rJson?.error || renderRes.err || renderRes.out, 180));
        }
      }

      await setProgress('正在质量检查', 96, '正在扫描乱码、代码残留与昵称合规…');
      const qcRes = await runCmd(renderPy, [
        path.join(ENGINE, 'qc.py'),
        '--clean', cleanPath,
        '--html', htmlPath,
        '--analysis', analysisPath,
        '--out', qcPath,
        ...(settings.scanMojibake === false ? ['--skip-mojibake'] : []),
        ...(settings.scanCodeChars === false ? ['--skip-code-chars'] : []),
      ], 180000, signal);
      if (cancelled()) return;
      try { qcJson = JSON.parse(await fs.readFile(qcPath, 'utf8')); } catch { qcJson = lastJson(qcRes.out); }
      if (!qcJson || !Array.isArray(qcJson.checks)) {
        helpers.log(run, '质检降级：质检脚本未返回有效结果。');
        qcJson = { ok: false, checks: [{ key: 'qc', label: '质量检查', ok: false, detail: '质检未返回有效结果，请检查 engine/qc.py。' }] };
      }
      checks = qcJson.checks.map((c) => ({
        key: str(c.key, ''), label: str(c.label, c.key || '检查项'),
        ok: !!c.ok, detail: str(c.detail, ''), severity: c.severity, skipped: c.skipped === true,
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

    // 输出开关必须真实控制交付物，而不只是界面上的勾选状态。
    // PNG 渲染需要 HTML；当只选 PNG 时 HTML 仅作中间件，完成后清理且不暴露下载入口。
    if (!preset.outputs.html) await fs.rm(htmlPath, { force: true });
    if (!preset.outputs.png) {
      await fs.rm(path.join(outDir, 'report.png'), { force: true });
      pngPath = '';
    }
    run.report = {
      htmlUrl: preset.outputs.html ? `${ROUTE}/api/runs/${run.id}/html` : '',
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

// 仅用于本仓库离线测试脚本；不是远程 API，也不会暴露到界面。
export const __test = {
  version: PLUGIN_VERSION, managedDepsDir: MANAGED_DEPS_DIR,
  initialEnvSetup, checkDeps, configureEnv, autoCheckOnStartup, normalizeSettings,
  discoverRenderPython, checkRenderBrowser, resolveWeFlowCli, nodeRuntimeInfo,
};
