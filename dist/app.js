/* 微信聊天记录分析 · 管理界面
 * 纯原生 JavaScript，无构建、无外部依赖。
 * API 基址：相对当前页面的 ./api（页面由宿主以 /wechat-analysis/ 提供）。
 */
(function () {
  'use strict';

  var API = './api';
  /* 独立窗口（外部浏览器 --app）没有 Electron 会话 cookie，宿主插件会签发
   * 短期 token 并作为 ?dsh_wx_token= 附到入口 URL。这里读出来后追加到每个
   * API 请求的查询串；嵌入模式（iframe）无此参数，仍走原本的同源 cookie。 */
  var STANDALONE_TOKEN = (function () {
    try { return new URLSearchParams(window.location.search).get('dsh_wx_token') || ''; } catch (e) { return ''; }
  })();
  function apiUrl(path) {
    if (!STANDALONE_TOKEN) return API + path;
    return API + path + (path.indexOf('?') >= 0 ? '&' : '?') + 'dsh_wx_token=' + encodeURIComponent(STANDALONE_TOKEN);
  }
  var POLL_BUSY = 1500;
  var POLL_IDLE = 5000;
  var DEFAULT_MODEL = { provider: 'deepseek-official', model: 'deepseek-flash' };

  /* ------------------------------------------------------------------ *
   * 图标（内联 SVG，全部使用 currentColor）
   * ------------------------------------------------------------------ */
  var ICON_PATHS = {
    chat: '<path d="M21 11.5a8.4 8.4 0 0 1-8.5 8.3 9.2 9.2 0 0 1-3.6-.7L4 20.5l1.5-4.2A8 8 0 0 1 4 11.5 8.4 8.4 0 0 1 12.5 3.2 8.4 8.4 0 0 1 21 11.5Z"/><path d="M8.5 10.5h8M8.5 14h5"/>',
    layers: '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 13 9 5 9-5"/><path d="m3 17.5 9 5 9-5" opacity=".5"/>',
    sliders: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
    shield: '<path d="M12 3 5 6v5.5c0 4.2 2.8 7.9 7 9.5 4.2-1.6 7-5.3 7-9.5V6l-7-3Z"/>',
    shieldCheck: '<path d="M12 3 5 6v5.5c0 4.2 2.8 7.9 7 9.5 4.2-1.6 7-5.3 7-9.5V6l-7-3Z"/><path d="m9 12 2.2 2.2L15.2 9.8"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    edit: '<path d="M4 20l1-4L16.5 4.5a2.12 2.12 0 0 1 3 3L8 19l-4 1Z"/><path d="m14 7 3 3"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V6.5A2.5 2.5 0 0 1 7.5 4H15"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4.8A1.8 1.8 0 0 1 10.8 3h2.4A1.8 1.8 0 0 1 15 4.8V7"/>',
    arrowUp: '<path d="M12 19V5M6 11l6-6 6 6"/>',
    arrowDown: '<path d="M12 5v14M6 13l6 6 6-6"/>',
    arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8"/><path d="M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16"/><path d="M20 20v-4h-4"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m4 8 8 6 8-6"/>',
    folder: '<path d="M3.5 7.5A2.5 2.5 0 0 1 6 5h3.6l2 2.5H18A2.5 2.5 0 0 1 20.5 10v6.5A2.5 2.5 0 0 1 18 19H6a2.5 2.5 0 0 1-2.5-2.5v-9Z"/>',
    terminal: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9 3 3-3 3M12.5 15H17"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    checkCircle: '<circle cx="12" cy="12" r="9"/><path d="m8.2 12.3 2.6 2.6 5-5.4"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    alert: '<path d="M12 4 3.2 19h17.6L12 4Z"/><path d="M12 10v4"/><circle cx="12" cy="16.6" r=".7" fill="currentColor" stroke="none"/>',
    alertCircle: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5"/><circle cx="12" cy="16.2" r=".7" fill="currentColor" stroke="none"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="8" r=".7" fill="currentColor" stroke="none"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5V12l3 2"/>',
    sparkles: '<path d="M12 3.5 13.8 9l5.5 1.8-5.5 1.8L12 18.1l-1.8-5.5L4.7 10.8 10.2 9 12 3.5Z"/><path d="M19 3v3M17.5 4.5h3M5 17.5v3M3.5 19h3"/>',
    lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>',
    tool: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
    cpu: '<rect x="6" y="6" width="12" height="12" rx="2.5"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
    save: '<path d="M5 4.5h11l3 3V19a1.5 1.5 0 0 1-1.5 1.5h-12A1.5 1.5 0 0 1 4 19V6a1.5 1.5 0 0 1 1-1.5Z"/><path d="M8 4.5V9h7V4.5M8 20.5v-6h8v6"/>',
    image: '<rect x="3.5" y="5" width="17" height="14" rx="3"/><circle cx="8.8" cy="10" r="1.6"/><path d="m4.5 17.5 4.7-4.2 3 2.6 2.7-2.4 4.6 4"/>',
    doc: '<path d="M7 3.5h6.5L18.5 8v11a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 19V5A1.5 1.5 0 0 1 7 3.5Z"/><path d="M13.5 3.5V8h5M8.5 12.5h7M8.5 16h5"/>',
    fileText: '<path d="M7 3.5h6.5L18.5 8v11a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 19V5A1.5 1.5 0 0 1 7 3.5Z"/><path d="M13.5 3.5V8h5M8.5 12h7M8.5 15.5h7M8.5 19h4"/>',
    database: '<ellipse cx="12" cy="6" rx="7.5" ry="3"/><path d="M4.5 6v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3V6"/><path d="M4.5 12v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-6"/>',
    plug: '<path d="M9 3v5M15 3v5M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0V8ZM12 17v4"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
    hash: '<path d="M9.5 4 7.5 20M16.5 4l-2 16M4.5 9h16M3.5 15h16"/>',
    list: '<path d="M8 6.5h12M8 12h12M8 17.5h12"/><circle cx="4.3" cy="6.5" r="1" fill="currentColor" stroke="none"/><circle cx="4.3" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="4.3" cy="17.5" r="1" fill="currentColor" stroke="none"/>',
    chevronDown: '<path d="m6 9 6 6 6-6"/>',
    external: '<path d="M14 4h6v6M20 4l-9 9M19 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-12A1.5 1.5 0 0 1 4 18.5v-12A1.5 1.5 0 0 1 5.5 5H10"/>',
    users: '<circle cx="9" cy="8.5" r="3.2"/><path d="M3 19.5c.5-3.2 2.8-5 6-5s5.5 1.8 6 5"/><path d="M16 5.6a3 3 0 0 1 0 5.8M17.5 14.8c1.8.6 3 2.2 3.5 4.7"/>',
    eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/>'
  };

  function icon(name, cls) {
    var p = ICON_PATHS[name];
    if (!p) return '';
    return '<svg class="ic' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + p + '</svg>';
  }

  /* ------------------------------------------------------------------ *
   * 常量 / 工具
   * ------------------------------------------------------------------ */
  var DEP_LABELS = {
    node: 'Node.js 与 npm',
    weflowCli: 'weflow-cli',
    sqlcipher3: 'sqlcipher3',
    cryptography: 'cryptography',
    playwright: 'Playwright 与 Pillow',
    renderBrowser: 'Chromium / Edge 浏览器',
    wechatConfig: '微信配置与密钥',
    contactDb: '联系人数据库 contact.db'
  };
  var DEP_DESC = {
    node: '运行 weflow-cli 与自动安装所需的 Node.js 运行时及 npm。',
    weflowCli: '读取并导出微信聊天记录的命令行工具。',
    sqlcipher3: '解密并读取加密的微信本地数据库。',
    cryptography: '校验并派生本地数据库的解密密钥。',
    playwright: '把 HTML 报告渲染成 PNG 长图所需的 Python 库。',
    renderBrowser: '真正打开 HTML 并截图的 Chromium 或系统 Edge；会以无头模式验证可启动。',
    wechatConfig: 'weflow 的本机配置，包含微信数据目录与密钥信息。',
    contactDb: '读取群成员昵称等信息，用于生成合规称呼。'
  };
  var DEP_ORDER = ['node', 'weflowCli', 'sqlcipher3', 'cryptography', 'playwright', 'renderBrowser', 'wechatConfig', 'contactDb'];
  var TIME_MODES = [
    { id: 'all', label: '全部' },
    { id: 'last7d', label: '最近 7 天' },
    { id: 'last14d', label: '最近 14 天' },
    { id: 'last30d', label: '最近 30 天' },
    { id: 'custom', label: '自定义起止' },
    { id: 'lastN', label: '最近 N 天' }
  ];
  var MODE_ALIAS = {
    all: 'all', last7: 'last7d', last7d: 'last7d', last14: 'last14d', last14d: 'last14d', last30: 'last30d', last30d: 'last30d', custom: 'custom', lastN: 'lastN', lastn: 'lastN'
  };
  /* 分析风格：宿主 STYLES 映射的键，仅改变语气/取向，不改 JSON 结构 */
  var STYLE_OPTIONS = [
    { value: 'neutral', label: '中立客观' },
    { value: 'sharp', label: '毒舌' },
    { value: 'calm', label: '冷静' },
    { value: 'contrarian', label: '杠精' },
    { value: 'affirmative', label: '肯定' },
    { value: 'sycophant', label: '舔狗' }
  ];
  /* 内置回退模板：与宿主 /api/templates 的 10 个场景模板保持同形（name/role/purpose/description/timeRange/style/modules）。
   * 运行时仍以后端实时返回为准；这里只在接口失败或未加载时兜底。 */
  var QUICK_TEMPLATES = {
    'owner-vitality': {
      name: '群主 · 提活诊断', role: '群主 / 社群运营', purpose: '找出群里的活跃节律、能带节奏的人和话题，给出下周可直接执行的提活动作，让更多人愿意开口。',
      adviceFocus: '面向群主给出提活行动：锁定具体活跃时段与冷场窗口、可复用的点火话题或开场话术、低打扰的成员联动；写清何时试、谁来发、如何判断带动效果。',
      description: '最近 14 天 · 活跃时段 / 点火话题 / 带动者 / 提活话术', timeRange: 'last14d', style: 'affirmative',
      modules: [
        { label: '活跃节律与冷场窗口', requirement: '结合系统给出的分时、星期与逐日统计，用具体数字指出 2 个最值得发起话题的活跃时段和 1–2 个冷场窗口。判断必须与统计一致；再引用 1–2 条真实消息，说明活跃时大家通常在聊什么、冷场前话题是怎么断掉的。', enabled: true },
        { label: '点火话题与可直接用的话术', requirement: '找出 2–3 类曾让多人接话的话题类型，用原文证据说明它为何能点燃讨论（低门槛、有共鸣、有争议或实用等）。每类给出 1 条符合本群语气的开场话术，可直接复制发送；不要编造群外热点或数据。', enabled: true },
        { label: '关键带动者与低打扰联动', requirement: '识别 2–3 位对他人接话影响最大的成员（不只按发言量）：说明他们具体怎么带动讨论（抛问题、接梗、给帮助、总结等），各引 1 条本人发言和 1 条他人回应作证。给群主 1–2 条自然、不尴尬的联动建议，如邀请谁补位、向谁请教什么。', enabled: true }
      ]
    },
    'moderator-order': {
      name: '群管理 · 秩序雷达', role: '群管理员 / 社群治理者', purpose: '尽早发现可能升级的摩擦、刷屏、广告与规则争议，用最少干预维持群秩序，避免误伤正常交流。',
      adviceFocus: '面向群管理员给出分级、克制、对事不对人的秩序行动：先澄清或私聊提醒还是公开说明，何时介入，使用什么简短话术，以及怎样确认冲突降级、避免误伤正常玩笑。',
      description: '最近 14 天 · 摩擦信号 / 秩序风险 / 共识与分级处理', timeRange: 'last14d', style: 'calm',
      modules: [
        { label: '摩擦点与升级信号', requirement: '找出最近可能引发摩擦的 2–3 个具体事件或互动，按「轻微不适 / 需要关注 / 可能升级」仅基于原文判断程度。写清谁对什么不满、是否有回应或台阶，引用相关各方的原话；不揣测动机、不贴人格标签、不替人下心理结论。若没有明显摩擦，就直说群秩序总体平稳并说明证据边界。', enabled: true },
        { label: '刷屏、广告与规则风险', requirement: '检查刷屏或重复刷屏、广告引流链接、隐私信息暴露、深夜打扰等秩序风险；只列有原文证据的 2–3 项，说明频次或模式、是否引发他人反感。正常分享和玩笑不要误判，证据不足不列。', enabled: true },
        { label: '群规共识与分级处理建议', requirement: '从成员明确表达的边界和期望中提炼 2–3 条群规共识或争议点，引用原话。给管理员 1–3 条分级处理建议（提醒、私聊、移出等对应的适用情形）以及可直接复制的简短提醒话术，语气克制、对事不对人；涉及处罚时提醒先核实事实。', enabled: true }
      ]
    },
    'opinion-leader': {
      name: '意见领袖 · 议题引领', role: '群内意见领袖 / 话题发起者', purpose: '找到群里关心却还没被讲透的议题与共鸣点，设计有信息增量的议题引领方式，提高讨论质量。',
      adviceFocus: '面向意见领袖给出议题引领行动：优先在哪个未聊透的问题上发言、怎样把观点转成有增量的提问、要先补充什么材料、邀请哪些有相关经验的成员、如何观察到讨论质量改善。',
      description: '最近 7 天 · 未被回答的问题 / 共鸣与分歧 / 议题引领方案', timeRange: 'last7d', style: 'neutral',
      modules: [
        { label: '被问到却没聊透的问题', requirement: '找出 2–4 个群友真实提出、但没有得到充分回答或只得到单一观点的问题；引用提问者原话，说明缺的是哪类信息、经验或回应。已经被聊透或只是反问、起哄的不要列入。', enabled: true },
        { label: '共鸣点、分歧点与被忽略视角', requirement: '找出近期最能引起多人附和或情绪共鸣的 1–2 个点，以及 1 个存在真实分歧的议题；各用不同成员的原文说明立场，不要只引用一个人，也不要把没表态的人算作支持。', enabled: true },
        { label: '下周议题引领方案', requirement: '给意见领袖 2–3 个下周可发起的议题（不是直接灌输结论）：每个含 1 条开场提问、需要准备的一条信息增量（材料没有的数据或事实标为「需作者补充核实」）、最适合邀请的 1–2 位成员（基于其此前发言证据）以及怎样算讨论成功。不要编造群外数据。', enabled: true }
      ]
    },
    'joker-vibe': {
      name: '乐子人 · 接梗与氛围手册', role: '乐子人 / 群内气氛组', purpose: '发现本群真正好笑的梗、接梗点和氛围开关，给出不冷场、不冒犯的玩法和下一句怎么接。',
      adviceFocus: '面向乐子人给出安全、自然的接梗与整活行动：在哪个具体对话节点接哪类梗、给出可直接发的一句接法、适合跟谁互动、避开哪条真实边界，以及如何从回应判断玩笑接住了且没冒犯。',
      description: '最近 14 天 · 本群梗图谱 / 氛围开关 / 安全整活清单', timeRange: 'last14d', style: 'sharp',
      modules: [
        { label: '本群梗图谱：哪些梗真的响了', requirement: '找出 2–3 个真正引发多人接话、模仿或笑场的群内梗或固定笑点；每个用原文给出至少 2 条证据（出现/起因 + 他人如何接）。能确认最早使用才写谁先说的，不能确认就写「溯源不明」；没人接的自嗨冷笑话不算。', enabled: true },
        { label: '氛围温度与情绪开关', requirement: '描述这段群聊的 2–3 次氛围升温或降温节点：之前大家在聊什么、谁怎么转了气氛、其他人是否跟上。引用不同成员的原文；不嘲笑或贬低任何成员，不把玩笑解读成现实敌意。', enabled: true },
        { label: '不冒犯的整活与接梗清单', requirement: '给乐子人 3 条下周可直接用的轻量整活或接梗灵感（对应前面的真实证据），每条附一句可发的开场/接梗话术与适用场景。再列 1–2 条基于本群真实边界或常识的避雷提醒，不能把群友的个人特点或外貌、身份当笑料。', enabled: true }
      ]
    },
    'observer-digest': {
      name: '旁观者 · 五分钟补课', role: '刚进群的旁观者 / 潜水成员', purpose: '用最少时间看懂群里最近在聊什么、谁是谁、有哪些黑话和梗，以及怎样自然加入话题。',
      adviceFocus: '面向刚进群或潜水者给出低压力融入行动：先观察什么、选哪个具体话题和时机开口、向谁请教什么、可直接发的第一句话，以及如何判断对方愿意继续聊而不冒犯或像查户口。',
      description: '最近 7 天 · 群情速览 / 互动关系 / 黑话词典 / 加入切口', timeRange: 'last7d', style: 'neutral',
      modules: [
        { label: '五分钟看懂：在聊什么、谁是谁', requirement: '给刚进群或潜水的人一份速览：用 3–5 条说清本期主要话题和进展，再用 3–5 位关键成员的一句话定位（他/她在这些话题里提供什么，引用 1 条本人近期发言）。不要重复完整成员画像，只做入群导航。', enabled: true },
        { label: '互动关系与容易被忽略的人', requirement: '仅基于可见的回复、点名、接话，找出 2–3 组经常互动的成员组合，以及 1–2 位发言未必多但持续提供信息或善意的人；各给原文证据。不推断私交、现实关系或立场。', enabled: true },
        { label: '黑话、缩写与群内梗词典', requirement: '挑 3–6 个新人可能看不懂的群内黑话、缩写、昵称代称或梗，给出原文用法和从上下文推断的含义；含义不确定就标「据上下文推测」，宁缺毋滥，不要编造来源。', enabled: true },
        { label: '自然加入不尴尬的切口', requirement: '给旁观者或新成员 2–3 个现在就能用的话题切口或接话方式：对应哪个还没聊透的话题、可以问谁（显示名）、一句示例话术。要求不冒犯、不像查户口，并引用相关原话。', enabled: true }
      ]
    },
    'creator-selection': {
      name: '自媒体人 · 选题与素材', role: '自媒体创作者 / 内容编辑', purpose: '从群里真实讨论中筛出有传播力、有信息增量的选题与可引用素材，标清需要另行核实的边界。',
      adviceFocus: '面向创作者给出选题与内容制作行动：优先做哪个选题切口、受众为何关心、下一步先核实哪些事实或补采什么素材、采用什么内容形式与发布检验方式，严禁把聊天线索直接当已核实事实。',
      description: '最近 14 天 · 选题切口 / 读者痛点 / 内容形式与核实清单', timeRange: 'last14d', style: 'sharp',
      modules: [
        { label: '选题切口：有传播力的 3 个角度', requirement: '从真实讨论中筛 2–3 个有传播力的选题角度。每个写清角度是什么、为什么会被关注（实用、共鸣、反差、争议或信息差）、对应群内原文证据，以及哪些事实还需要作者另行核实。聊天内容只是线索，不能直接当已核实事实。', enabled: true },
        { label: '读者痛点、误区与反常识经验', requirement: '提炼 2–3 个能迁移到更广读者的痛点、常见误区或反常识经验；每条引用不同群友的原话说明。若只是小圈子自嗨、没有外溢价值就直说，不要硬拔高成公共议题。', enabled: true },
        { label: '内容形式与补充清单', requirement: '给创作者 2–3 个可执行的内容形式建议（图文、问答、避坑清单、小调查等），分别对应上面的选题，并列出需要补充核实的问题或愿意进一步分享的群友类型。可点名已明确表达分享意愿的人，但不要编造联系方式、授权或未说过的经历。', enabled: true }
      ]
    },
    'event-planner': {
      name: '活动策划 · 小活动孵化', role: '活动策划 / 社群运营', purpose: '把群里的真实兴趣和未被满足的需求，变成低成本、高参与度的小活动点子与可执行流程。',
      adviceFocus: '面向活动策划给出可落地的小活动行动：优先验证哪一个真实需求、先办什么低成本形式、何时发出什么邀请文案、谁负责哪个环节、冷场或报名不足怎么调整，以及看哪些参与信号决定继续或停止。',
      description: '最近 14 天 · 需求信号 / 活动概念 / 预热与执行流程', timeRange: 'last14d', style: 'affirmative',
      modules: [
        { label: '兴趣与需求信号', requirement: '找出 2–4 个成员明确表达过的兴趣、困扰、愿望或反复被问到的问题（如想约活动、想学什么、抱怨什么不便）；引用原话并标信号强弱（多人附和或仅一人提及）。不要把未表态的人算进去，也不虚构投票结果。', enabled: true },
        { label: '3 个低门槛活动点子', requirement: '基于上述信号给 2–3 个具体活动方案：名称、形式（线上/线下/混合）、为什么契合这群人（连到信号证据）、参与门槛与需要的人手。优先低成本、小规模也能成局的方案，没有证据支持的偏好不要编。', enabled: true },
        { label: '预热—进行—复盘执行单', requirement: '为最推荐的一个活动写可落地流程：预热阶段 1 条群内邀请文案（符合本群语气、不硬广）、发布时间建议（只依据系统统计或已有证据，没有就写需试发）、现场角色分工、冷场或报名的备选方案，以及 2–3 个复盘指标。行动项要具体到谁做什么。', enabled: true }
      ]
    },
    'brand-listening': {
      name: '品牌产品 · 用户声音雷达', role: '品牌运营 / 产品与客服', purpose: '从真实对话里听见用户明确表达的需求、评价与可跟进线索，输出能转给产品与客服的行动清单。',
      adviceFocus: '面向品牌运营、产品与客服给出跟进行动：哪条用户声音优先转给哪个责任角色，下一步先核实什么、怎样回应或验证问题、在什么时限和方法验证改善，不虚构承诺、补偿或需求普遍性。',
      description: '最近 30 天 · 真实评价 / 未满足需求 / 产品客服跟进清单', timeRange: 'last30d', style: 'calm',
      modules: [
        { label: '真实评价与触发场景', requirement: '只提取群内明确提到具体品牌、产品或服务的使用评价（正面、负面、中立），每条引用原话并写清评价对象与触发场景。若本期没有明确评价，就直说「本期没有明确的品牌/产品评价」，不要把日常闲聊硬当用户反馈。', enabled: true },
        { label: '未被满足的需求与现有替代方案', requirement: '找出 2–3 个明确的痛点、抱怨或未满足需求（若有），说明用户现在怎么凑合解决、阻碍是什么，并引用原话。区分功能缺失、体验问题、价格或服务、信息不足；不要替用户杜撰需求。', enabled: true },
        { label: '给产品与客服的跟进清单', requirement: '把前两项转成 2–4 条可跟进事项：现象、建议责任角色（产品/客服/运营）、优先级（高/中/低）及理由、可公开回应时的回复口径（不承诺未确认的补偿或时间）。每条须有证据，或明确标注「待验证假设」。', enabled: true }
      ]
    },
    'newcomer-guide': {
      name: '新成员 · 融入破冰指南', role: '刚加入的新成员', purpose: '弄懂这里的交流习惯与边界，找到同频的人，写出不尴尬的第一条消息并自然加入当前话题。',
      adviceFocus: '面向新成员给出具体融入行动：先补看哪些近期对话、选择谁与哪个当前话题、怎样介绍自己或问一个自然的问题、需避开哪些边界，以及用什么可观察的回应判断可以继续聊。',
      description: '最近 7 天 · 群内相处习惯 / 同频成员 / 自我介绍与开口话术', timeRange: 'last7d', style: 'affirmative',
      modules: [
        { label: '入群须知：这里喜欢怎样的交流', requirement: '根据群成员明显示意或互动反馈，总结 2–4 条这个群的交流习惯与边界（如喜欢简短直接、禁止广告、尊重隐私等）；给原话证据，不要把个人习惯当群规，不明确处写「尚不明确」。', enabled: true },
        { label: '找到同频的人', requirement: '从近期真实发言中挑 2–3 位与新人在兴趣或需求上可能合拍的成员，说明他们常聊什么、愿意分享或帮助什么，并引用 1 条原话。理由必须来自材料，不臆测性格或私生活。', enabled: true },
        { label: '自我介绍与第一次开口', requirement: '给新成员 1 条 60 字以内的群内自我介绍模板（符合本群语气、自然不自夸），以及 2–3 条可以接当前话题的第一句话；标注适合对话的对象或时机，并引用当前话题原文。', enabled: true }
      ]
    },
    'knowledge-keeper': {
      name: '知识官 · 纪要待办追踪', role: '知识管理员 / 项目协作者', purpose: '把群聊里的决定、承诺、待办与未解问题沉淀下来，明确下一步找谁确认，让讨论真正落地。',
      adviceFocus: '面向知识官或项目协作者给出落地行动：优先整理哪条决定或承诺、找谁在何时确认责任人/截止时间/进展、怎样记录与提醒未决问题、下一次检查什么证据判断待办是否真正闭环。',
      description: '最近 14 天 · 已定事项 / 承诺与负责人 / 未决问题与下一步', timeRange: 'last14d', style: 'calm',
      modules: [
        { label: '已拍板与共识', requirement: '只列材料里明确达成的决定或共识：谁提出、谁确认或附和、具体内容、时间；每条给逐字证据。没有明确拍板就写「本期未见明确决定」，不能把讨论意见或个人建议当成决定。', enabled: true },
        { label: '承诺、待办与负责人', requirement: '提取成员明确承诺或认领的待办（如「我来…」「明天发…」）：任务、负责人（显示名）、时间点（没有就写未约定）、当前进展线索，必须引用原话。不要把建议、反问或玩笑当承诺。', enabled: true },
        { label: '悬而未决的问题与下一步', requirement: '列出 2–4 个仍未被回答或未定论的问题：卡在哪里、涉及谁（引用显示名及原话）、建议下一步找谁确认或补什么信息。若材料没有未决问题，就说明没有发现。', enabled: true }
      ]
    }
  };
  /* 分析专题默认结构：与宿主 DEFAULT_MODULES 逐项一致；新建空白预设时预置，
   * 不再是旧版「话题/主线/角色/待办」六件套（旧结构已由专题观察 findings 取代）。 */
  var DEFAULT_MODULES = [
    { key: 'highlights', label: '关键看点与来龙去脉', requirement: '挑出 2–4 个最值得回看的讨论或事件，说清起因、谁参与、进展或结论，以及为什么值得关注；每条至少引用 2 条不同成员的原文作依据，不只描述某一个人的发言。', enabled: true },
    { key: 'voices', label: '不同成员的视角与贡献', requirement: '分析核心话题中 2–4 位成员各自提供的视角和贡献：谁提供信息、谁提出质疑、谁促成共识或行动；每人引 1 条原文，不能凭活跃度给人硬贴标签，发言少的人不要强行凑特点。', enabled: true },
    { key: 'consensus', label: '共识、分歧与未决问题', requirement: '分开列出群内已形成的共识、真实存在的分歧、以及仍悬而未决的问题；每条引用不同成员原话，材料不足就明说，不强行制造对立或统一。', enabled: true },
    { key: 'next-steps', label: '可执行的下一步', requirement: '把讨论转成 2–4 条有具体对象、动作和完成信号的下一步建议（不要空泛的“多交流”），说明依据哪条原文或哪项统计事实；材料不足的建议标为待确认。', enabled: true },
    { key: 'atmosphere', label: '氛围与情绪走向', requirement: '描述这段时间的 2–3 次氛围升温/降温节点或整体情绪走向，说明之前聊什么、什么触发了变化、谁接住了话；只基于可见互动和原文，不推断现实心理状态。', enabled: false },
    { key: 'timeline', label: '关键事件时间线', requirement: '按时间顺序梳理有明确时间或先后线索的关键事件，每条含时间、事件、至少 1 条原文证据；时间不确定时标「时间未明确」，不编造先后关系。', enabled: false }
  ];
  var SUMMARY_ITEMS = [
    { key: 'messages', label: '消息' },
    { key: 'speakers', label: '发言成员' },
    { key: 'profiles', label: '成员画像' },
    { key: 'threads', label: '讨论主线' },
    { key: 'quotes', label: '金句' },
    { key: 'links', label: '链接' },
    { key: 'voice', label: '语音' }
  ];

  function esc(v) {
    if (v === null || v === undefined) return '';
    return String(v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  var attr = esc;

  function str(v) { return v === null || v === undefined ? '' : String(v); }
  function clone(v) { return v === null || v === undefined ? v : JSON.parse(JSON.stringify(v)); }
  function pickStr(a, b, fb) { if (typeof a === 'string') return a; if (typeof b === 'string') return b; return fb || ''; }
  function pickBool(a, fb) { return typeof a === 'boolean' ? a : fb; }
  function pickNum(a, b) {
    if (typeof a === 'number' && isFinite(a)) return a;
    if (typeof a === 'string' && a.trim() !== '' && isFinite(Number(a))) return Number(a);
    if (typeof b === 'number' && isFinite(b)) return b;
    return null;
  }
  function clampInt(v, min, max, fb) {
    if (v === null || v === undefined || v === '') return fb;
    var n = Number(v);
    if (!isFinite(n)) return fb;
    n = Math.round(n);
    if (n < min) n = min;
    if (n > max) n = max;
    return n;
  }
  function numOrNull(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }
  function pad2(n) { return n < 10 ? '0' + n : String(n); }
  function ymd(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function addDays(d, n) { var x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x; }
  function fmtTime(v) {
    if (v === null || v === undefined || v === '') return '';
    var d;
    if (typeof v === 'number') d = new Date(v < 1e12 ? v * 1000 : v);
    else if (typeof v === 'string' && /^\d+$/.test(v.trim())) { var n = Number(v); d = new Date(n < 1e12 ? n * 1000 : n); }
    else d = new Date(v);
    if (isNaN(d.getTime())) return typeof v === 'string' ? v : '';
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function fmtNum(v) {
    var n = Number(v);
    if (!isFinite(n)) return str(v);
    try { return n.toLocaleString('zh-CN'); } catch (e) { return String(n); }
  }
  function errText(e) {
    if (!e) return '';
    if (typeof e === 'string') return e.trim();
    if (typeof e === 'object') {
      var m = e.message || e.error || e.detail || e.msg;
      if (m && typeof m === 'object') return errText(m);
      if (m) return String(m);
    }
    return '';
  }
  function apiErrMessage(body, fallback) {
    if (!body) return fallback || '请求失败';
    var m = errText(body.error);
    if (m) return m;
    if (typeof body.message === 'string' && body.message) return body.message;
    if (typeof body.detail === 'string' && body.detail) return body.detail;
    return fallback || '请求失败';
  }
  function safeUrl(u) {
    var s = str(u).trim();
    if (!s) return '';
    if (/^(javascript|data|vbscript):/i.test(s)) return '';
    if (/^https?:\/\//i.test(s) || s.charAt(0) === '/' || s.charAt(0) === '.' || s.charAt(0) === '#') return s;
    return './' + s;
  }

  /* ------------------------------------------------------------------ *
   * 全局状态
   * ------------------------------------------------------------------ */
  /* 产出规模：与宿主 normalizeSettings 的上下限保持一致（金句 3–10、主线 3–8）。 */
  var GOLD_QUOTE_MIN = 3, GOLD_QUOTE_MAX = 10, GOLD_QUOTE_DEFAULT = 8;
  var THREAD_MIN = 3, THREAD_MAX = 8, THREAD_DEFAULT = 6;
  function defaultSettings() {
    return {
      workspaceDir: '',
      weflowCliPath: '', weflowConfigPath: '', venvPythonPath: '', renderPythonPath: '',
      preferGroupNick: true, selfLabel: '', remarkOverrides: [],
      provider: DEFAULT_MODEL.provider, model: DEFAULT_MODEL.model,
      concurrency: 5, batchSize: 60, profilesEnabled: true, groupEnabled: true,
      quoteTarget: GOLD_QUOTE_DEFAULT, threadTarget: THREAD_DEFAULT, thinking: false,
      outputDir: '', outputHtml: true, outputPng: true,
      scanMojibake: true, scanCodeChars: true, scanNickCompliance: true
    };
  }
  function blankEditor() {
    return {
      open: false, mode: 'new', id: null, saving: false, error: '', touched: false,
      name: '', role: '', purpose: '', adviceFocus: '', description: '', templateId: '', templateName: '', groupName: '', groupId: '', groupMode: 'list',
      timeRange: 'last7d', lastNDays: '7', from: '', to: '', style: 'neutral',
      modules: [], outputHtml: true, outputPng: true, returnFocus: null, templateChoice: ''
    };
  }
  /* 新建预设（含从未声明输出的模板套用）继承设置页当前默认输出；
   * 模板明确声明了 outputs 时则以模板为准。 */
  function newPresetOutputs() {
    var s = (state && state.settings) || {};
    var html = s.outputHtml !== false;
    var png = s.outputPng !== false;
    if (!html && !png) html = true;
    return { html: html, png: png };
  }

  var state = {
    booted: false, fetching: false, pendingRefresh: false, bootError: '',
    pollError: false, pollErrorMsg: '',
    tab: 'home',
    workspaceDir: '', hasWorkspace: false, rawWechatDir: '',
    settings: defaultSettings(), serverSettings: null, settingsDirty: false, saving: false, settingsStale: false,
    presets: [], runs: [], runStatus: null,
    /* 动态模板：来自 /api/templates，失败时回退到内置 QUICK_TEMPLATES。
     * key 为宿主模板 id（如 owner-vitality / moderator-order），旧字段 key/desc 仍由归一化层兼容。 */
    dynamicTemplates: null,
    deps: null, depsError: '', checkingDeps: false, configuring: false,
    envSetup: { version: '', status: 'scheduled', auto: true, step: '已安排首次自动检测…', progress: 0, log: [], startedAt: '', finishedAt: '' },
    models: { status: 'idle', list: [], error: '' },
    groups: { status: 'idle', list: [], error: '' }, uiPrefGroup: '',
    wsFormOpen: false, wsBusy: false, wsError: '', wsDraft: '',
    busyPreset: null, revealing: {}, logsOpen: {}, manualRefreshing: false,
    editor: blankEditor(),
    confirm: null,
    viewer: null,
    tplGen: null,
    toasts: []
  };
  /* 报告查看器：kind='html'|'image'，通过已鉴权的 fetch 取字节后在应用内呈现。 */
  var viewerSeq = 0;
  /* 模板生成器：让 agent 分析文件/图片/网页后产出分析模块模板。 */
  function blankTplGen() {
    return { open: false, busy: false, error: '', prompt: '', sources: [], modules: null, generatedName: '', description: '', role: '', purpose: '', adviceFocus: '', urlDraft: '' };
  }
  state.tplGen = blankTplGen();
  var sig = { header: '', conn: '', ws: '', home: '', settings: '', depsPage: '', depsSlot: '', qcSlot: '', modal: '', confirm: '', bootMode: '' };
  var pollTimer = null;
  var toastSeq = 0;

  function $(sel, root) { return (root || document).querySelector(sel); }
  function byId(id) { return document.getElementById(id); }

  /* ------------------------------------------------------------------ *
   * API
   * ------------------------------------------------------------------ */
  async function parseApi(res, path) {
    var text = '';
    try { text = await res.text(); } catch (e) { text = ''; }
    var body = null;
    try { body = text ? JSON.parse(text) : {}; } catch (e) { body = null; }
    if (!body || typeof body !== 'object') {
      throw new Error('插件服务返回了无法解析的内容（HTTP ' + res.status + '）');
    }
    if (!res.ok || body.ok === false) {
      throw new Error(apiErrMessage(body, '请求失败（HTTP ' + res.status + '）'));
    }
    return body;
  }
  async function apiGet(path) {
    var res;
    try {
      res = await fetch(apiUrl(path), { method: 'GET', headers: { 'Accept': 'application/json' }, cache: 'no-store' });
    } catch (e) {
      throw new Error('无法连接到插件服务，请确认宿主仍在运行。');
    }
    return parseApi(res, path);
  }
  async function apiPost(path, payload) {
    var res;
    try {
      res = await fetch(apiUrl(path), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(payload === undefined ? {} : payload)
      });
    } catch (e) {
      throw new Error('无法连接到插件服务，请确认宿主仍在运行。');
    }
    return parseApi(res, path);
  }
  /* 宽松请求：返回 {res, body}，供「依赖检测」这类顶层 ok 可能表示"环境未全部就绪"
   * 而不是"接口失败"的端点使用（HTTP 正常且有检测项时照常展示逐项结果）。 */
  async function rawRequest(method, path, payload) {
    var res;
    try {
      var init = { method: method, headers: { 'Accept': 'application/json' }, cache: 'no-store' };
      if (method !== 'GET') {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(payload === undefined ? {} : payload);
      }
      res = await fetch(apiUrl(path), init);
    } catch (e) {
      throw new Error('无法连接到插件服务，请确认宿主仍在运行。');
    }
    var text = '';
    try { text = await res.text(); } catch (e) { text = ''; }
    var body = null;
    try { body = text ? JSON.parse(text) : {}; } catch (e) { body = null; }
    return { res: res, body: body };
  }
  function hasDepList(b) {
    if (!b || typeof b !== 'object') return false;
    if (Array.isArray(b.items) || Array.isArray(b.checks)) return true;
    if (b.deps && typeof b.deps === 'object' && (Array.isArray(b.deps.items) || Array.isArray(b.deps.checks))) return true;
    return false;
  }

  /* ------------------------------------------------------------------ *
   * 数据归一化
   * ------------------------------------------------------------------ */
  function normSettings(raw) {
    raw = raw && typeof raw === 'object' ? raw : {};
    var s = {};
    s.workspaceDir = pickStr(raw.workspaceDir, null, '');
    s.weflowCliPath = pickStr(raw.weflowCliPath, raw.weflowCli, '');
    s.weflowConfigPath = pickStr(raw.weflowConfigPath, raw.weflowConfigDir, '');
    s.venvPythonPath = pickStr(raw.venvPythonPath, raw.weflowVenvPython, '');
    s.renderPythonPath = pickStr(raw.renderPythonPath, raw.renderPython, '');
    s.preferGroupNick = true; /* 始终开启，锁定 */
    /* 空串 = 自动从微信数据推断本人昵称（宿主引擎会校验禁止实名/wxid）；不再强行写成「我」。 */
    s.selfLabel = (pickStr(raw.selfLabel, null, '') || '').trim();
    var ov = Array.isArray(raw.remarkOverrides) ? raw.remarkOverrides : (Array.isArray(raw.overrides) ? raw.overrides : []);
    s.remarkOverrides = ov.filter(function (o) { return o && typeof o === 'object'; }).map(function (o) {
      return { from: str(o.from !== undefined ? o.from : o.remark), to: str(o.to !== undefined ? o.to : o.nickname) };
    });
    s.provider = pickStr(raw.provider, null, '') || (raw.defaultModel && raw.defaultModel.provider) || DEFAULT_MODEL.provider;
    s.model = pickStr(raw.model, null, '') || (raw.defaultModel && raw.defaultModel.model) || DEFAULT_MODEL.model;
    s.concurrency = clampInt(pickNum(raw.concurrency, null), 1, 8, 5);
    s.batchSize = clampInt(pickNum(raw.batchSize, null), 20, 1000, 60);
    s.profilesEnabled = pickBool(raw.profilesEnabled, pickBool(raw.perProfile, true));
    s.groupEnabled = pickBool(raw.groupEnabled, pickBool(raw.groupDeep, true));
    s.quoteTarget = clampInt(pickNum(raw.quoteTarget, pickNum(raw.quotesTarget, null)), GOLD_QUOTE_MIN, GOLD_QUOTE_MAX, GOLD_QUOTE_DEFAULT);
    s.threadTarget = clampInt(pickNum(raw.threadTarget, pickNum(raw.threadsTarget, null)), THREAD_MIN, THREAD_MAX, THREAD_DEFAULT);
    s.thinking = pickBool(raw.thinking, false);
    s.outputDir = pickStr(raw.outputDir, null, '');
    s.outputHtml = pickBool(raw.outputHtml, true);
    s.outputPng = pickBool(raw.outputPng, true);
    if (!s.outputHtml && !s.outputPng) s.outputHtml = true;
    s.scanMojibake = pickBool(raw.scanMojibake, pickBool(raw.qcGarbled, true));
    s.scanCodeChars = pickBool(raw.scanCodeChars, pickBool(raw.qcCodeChars, true));
    s.scanNickCompliance = true; /* 命名合规为内置强制校验：始终开启，不可关闭 */
    return s;
  }

  function normDeps(d) {
    d = d && typeof d === 'object' ? d : {};
    var rawChecks = [];
    if (Array.isArray(d.checks)) rawChecks = d.checks;
    else if (Array.isArray(d.items)) rawChecks = d.items;
    else if (d.deps && Array.isArray(d.deps.checks)) rawChecks = d.deps.checks;
    else if (d.deps && Array.isArray(d.deps.items)) rawChecks = d.deps.items;
    var checks = rawChecks.filter(function (c) { return c && typeof c === 'object'; }).map(function (c) {
      var key = str(c.key || c.id);
      return {
        key: key,
        label: str(c.label || c.name || DEP_LABELS[key] || key || '检查项'),
        ok: !!c.ok,
        detail: c.detail === undefined || c.detail === null ? '' : str(c.detail)
      };
    });
    var allOk = typeof d.allOk === 'boolean' ? d.allOk : (checks.length > 0 && checks.every(function (c) { return c.ok; }));
    return { checkedAt: d.checkedAt || '', allOk: allOk && checks.length > 0, checks: checks };
  }

  function normEnvSetup(e) {
    e = e && typeof e === 'object' ? e : {};
    var status = str(e.status || 'idle');
    if (['idle', 'scheduled', 'checking', 'running', 'ready', 'attention', 'error'].indexOf(status) < 0) status = 'attention';
    return {
      version: str(e.version || ''),
      status: status,
      auto: !!e.auto,
      step: str(e.step || ''),
      progress: clampInt(e.progress, 0, 100, 0),
      log: Array.isArray(e.log) ? e.log.map(function (x) { return str(x); }).filter(function (x) { return !!x; }) : [],
      startedAt: str(e.startedAt || ''),
      finishedAt: str(e.finishedAt || ''),
      updatedAt: str(e.updatedAt || '')
    };
  }
  function envIsBusy(env) {
    return !!env && (env.status === 'scheduled' || env.status === 'checking' || env.status === 'running');
  }

  function normPreset(p) {
    p = p && typeof p === 'object' ? p : {};
    var tr = p.timeRange;
    var mode = 'all';
    var daysRaw = p.lastNDays !== undefined ? p.lastNDays : (p.lastNDaysDays !== undefined ? p.lastNDaysDays : (p.days !== undefined ? p.days : undefined));
    var from = p.from !== undefined ? p.from : '';
    var to = p.to !== undefined ? p.to : '';
    if (tr && typeof tr === 'object') {
      mode = tr.mode || 'all';
      if (daysRaw === undefined) daysRaw = tr.days !== undefined ? tr.days : tr.lastNDays;
      if (!from) from = tr.from || '';
      if (!to) to = tr.to || '';
    } else if (typeof tr === 'string') {
      mode = tr;
    }
    mode = MODE_ALIAS[mode] || 'all';
    var g = p.group, gid = '', gname = '';
    if (g && typeof g === 'object') { gid = str(g.id); gname = str(g.name || g.id); }
    else if (typeof g === 'string') { gname = g; }
    if (!gid) gid = str(p.groupId || '');
    if (!gname) gname = str(p.groupName || gid);
    var modules = Array.isArray(p.modules) ? p.modules.filter(function (m) { return m && typeof m === 'object'; }).map(function (m) {
      var o = { key: m.key !== undefined && m.key !== null && m.key !== '' ? String(m.key) : '', label: str(m.label), requirement: str(m.requirement), enabled: m.enabled !== false };
      if (m.id !== undefined && m.id !== null && m.id !== '') o.id = String(m.id);
      return o;
    }) : [];
    var outs = p.outputs && typeof p.outputs === 'object' ? p.outputs : {};
    var html = outs.html !== undefined ? !!outs.html : (p.outputHtml !== undefined ? !!p.outputHtml : true);
    var png = outs.png !== undefined ? !!outs.png : (p.outputPng !== undefined ? !!p.outputPng : true);
    if (!html && !png) html = true;
    var templateId = str(p.templateId);
    var templateChoice = str(p.templateChoice) || (templateId === 'generated' ? 'generated' : (templateId ? 'builtin:' + templateId : ''));
    return {
      id: p.id !== undefined && p.id !== null ? String(p.id) : '',
      name: str(p.name) || '未命名预设',
      role: str(p.role),
      purpose: str(p.purpose),
      adviceFocus: str(p.adviceFocus),
      description: str(p.description),
      templateId: templateId,
      templateName: str(p.templateName),
      templateChoice: templateChoice,
      group: { id: gid, name: gname },
      timeRange: mode,
      lastNDays: (function () {
        /* 固定窗口以 range 为准：旧数据里可能残留 lastNDays:7，避免 14 天模板被存成 7 天。 */
        if (mode === 'last7d') return 7;
        if (mode === 'last14d') return 14;
        if (mode === 'last30d') return 30;
        return clampInt(daysRaw, 1, 3650, 7);
      })(),
      from: str(from), to: str(to),
      style: (function () {
        var raw = str(p.style);
        var aliases = { '毒舌': 'sharp', '冷静': 'calm', '杠精': 'contrarian', '肯定': 'affirmative', '舔狗': 'sycophant', '中立': 'neutral' };
        if (aliases[raw]) return aliases[raw];
        var v = raw.toLowerCase();
        return STYLE_OPTIONS.some(function (o) { return o.value === v; }) ? v : 'neutral';
      })(),
      modules: modules,
      outputs: { html: html, png: png },
      createdAt: p.createdAt || '', updatedAt: p.updatedAt || ''
    };
  }

  function normRun(r) {
    r = r && typeof r === 'object' ? r : {};
    var raw = String(r.status || '').toLowerCase();
    var status;
    if (raw === 'queued' || raw === 'pending' || raw === 'waiting') status = 'queued';
    else if (raw === 'running' || raw === 'processing' || raw === 'active') status = 'running';
    else if (raw === 'cancelled' || raw === 'canceled' || raw === 'aborted') status = 'cancelled';
    else if (raw === 'error' || raw === 'failed') status = 'error';
    else if (raw === 'done' || raw === 'success' || raw === 'completed' || raw === 'finished') status = 'done';
    else status = r.report ? 'done' : 'running';
    var progress = Number(r.progress);
    if (!isFinite(progress)) progress = status === 'done' ? 100 : 0;
    progress = Math.max(0, Math.min(100, Math.round(progress)));
    var group = '';
    if (r.group && typeof r.group === 'object') group = str(r.group.name || r.group.id);
    else if (typeof r.group === 'string' && r.group) group = r.group;
    else group = str(r.groupName || '');
    var report = r.report && typeof r.report === 'object' ? r.report : null;
    /* 兼容宿主把报告字段平铺在 run 上的返回形态 */
    if (!report && (r.htmlUrl || r.pngUrl || r.reportHtml || r.reportPng || r.reportHtmlUrl || r.reportPngUrl || r.summary || r.qc)) {
      report = {
        htmlUrl: r.htmlUrl || r.reportHtml || r.reportHtmlUrl || '',
        pngUrl: r.pngUrl || r.reportPng || r.reportPngUrl || '',
        summary: r.summary && typeof r.summary === 'object' ? r.summary : null,
        qc: r.qc && typeof r.qc === 'object' ? r.qc : null
      };
    }
    var logs = Array.isArray(r.logs) ? r.logs.filter(function (x) { return x !== null && x !== undefined; }).map(String) : [];
    var summary = report && report.summary && typeof report.summary === 'object' ? report.summary : null;
    var qc = report && report.qc && typeof report.qc === 'object' ? report.qc : null;
    return {
      id: r.id !== undefined && r.id !== null ? String(r.id) : '',
      presetId: r.presetId !== undefined && r.presetId !== null ? String(r.presetId) : '',
      presetName: str(r.presetName || ''),
      group: group,
      status: status,
      stage: str(r.stage || ''),
      progress: progress,
      message: str(r.message || ''),
      createdAt: r.createdAt,
      finishedAt: r.finishedAt,
      error: r.error,
      report: report,
      logs: logs,
      htmlUrl: report ? str(report.htmlUrl || report.html || '') : '',
      pngUrl: report ? str(report.pngUrl || report.png || report.image || '') : '',
      summary: summary,
      qc: qc
    };
  }

  function normGroup(g) {
    g = g && typeof g === 'object' ? g : {};
    var id = str(g.id || g.roomId || g.wxid || '');
    var name = str(g.name || g.displayName || g.nickname || id);
    var mc = g.memberCount !== undefined ? g.memberCount : (g.count !== undefined ? g.count : g.members);
    return { id: id, name: name, memberCount: numOrNull(mc) };
  }

  function normalizeModels(body) {
    var out = [];
    var seen = {};
    function add(provider, providerName, m) {
      m = m && typeof m === 'object' ? m : {};
      var id = str(m.id !== undefined ? m.id : m.model);
      var prov = str(m.provider || provider);
      if (!id && !prov) return;
      if (!id) id = prov;
      if (!prov) prov = DEFAULT_MODEL.provider;
      var key = prov + '::' + id;
      if (seen[key]) return;
      seen[key] = true;
      out.push({
        provider: prov,
        providerName: str(providerName || m.providerName || prov),
        id: id,
        name: str(m.name || m.label || id),
        description: str(m.description || ''),
        canDisableThinking: m.canDisableThinking !== false
      });
    }
    if (Array.isArray(body && body.models) && body.models.length) {
      body.models.forEach(function (m) { add(m && m.provider, m && m.providerName, m); });
    } else if (Array.isArray(body && body.providers) && body.providers.length) {
      body.providers.forEach(function (p) {
        if (!p || typeof p !== 'object') return;
        var pid = str(p.id || p.provider || p.name);
        var pname = str(p.name || pid);
        if (Array.isArray(p.models)) p.models.forEach(function (m) { add(pid, pname, m); });
        else add(pid, pname, { id: pid, name: pname });
      });
    }
    return out;
  }

  /* ------------------------------------------------------------------ *
   * Toast / 通用渲染
   * ------------------------------------------------------------------ */
  function toast(message, kind, ms) {
    message = str(message);
    if (!message) return;
    var id = 't' + (++toastSeq);
    state.toasts.push({ id: id, message: message, kind: kind || 'info' });
    if (state.toasts.length > 4) state.toasts.shift();
    renderToasts();
    var dur = ms || (kind === 'error' ? 7000 : 3600);
    setTimeout(function () { dismissToast(id); }, dur);
  }
  function dismissToast(id) {
    state.toasts = state.toasts.filter(function (t) { return t.id !== id; });
    renderToasts();
  }
  function renderToasts() {
    var root = byId('toast-root');
    if (!root) return;
    root.innerHTML = state.toasts.map(function (t) {
      var ico = t.kind === 'ok' ? 'checkCircle' : (t.kind === 'error' ? 'alertCircle' : 'info');
      return '<div class="toast toast-' + t.kind + '" role="' + (t.kind === 'error' ? 'alert' : 'status') + '">' +
        '<span class="toast-ico">' + icon(ico) + '</span>' +
        '<span class="toast-msg">' + esc(t.message) + '</span>' +
        '<button type="button" class="toast-x" data-action="toast-dismiss" data-id="' + t.id + '" aria-label="关闭提示">' + icon('x') + '</button>' +
        '</div>';
    }).join('');
  }

  function focusLater(sel, selectAll) {
    setTimeout(function () {
      var el = typeof sel === 'string' ? $(sel) : sel;
      if (!el || typeof el.focus !== 'function') return;
      try { el.focus({ preventScroll: false }); if (selectAll && el.select) el.select(); } catch (e) { /* ignore */ }
    }, 30);
  }

  /* ------------------------------------------------------------------ *
   * 顶栏 / 连接状态 / 工作区
   * ------------------------------------------------------------------ */
  function headerHTML() {
    var tab = state.tab;
    var activeCount = state.runs.filter(runIsActive).length;
    var presetCount = state.presets.length;
    function mkTab(id, ico, label, extra) {
      var on = tab === id;
      return '<button type="button" class="tab' + (on ? ' is-active' : '') + '" data-action="switch-tab" data-tab="' + id + '"' + (on ? ' aria-current="page"' : '') + '>' +
        icon(ico) + '<span>' + label + '</span>' + (extra || '') + '</button>';
    }
    return '<div class="topbar-inner">' +
      '<div class="brand" data-action="switch-tab" data-tab="home" role="button" tabindex="0" aria-label="微信聊天记录分析 · 返回预设与报告">' +
        '<span class="brand-mark">' + icon('chat') + '</span>' +
        '<span class="brand-text"><span class="brand-title">微信聊天记录分析</span><span class="brand-sub">群聊洞察 · 本地生成 · 隐私合规</span></span>' +
      '</div>' +
      '<nav class="tabs" aria-label="主导航">' +
        mkTab('home', 'layers', '预设与报告', (presetCount ? '<span class="tab-count">' + presetCount + '</span>' : '') + (activeCount ? '<span class="tab-live" title="' + activeCount + ' 个任务进行中"></span>' : '')) +
        mkTab('settings', 'sliders', '设置') +
        mkTab('deps', 'plug', '依赖与质检') +
      '</nav>' +
      '<div class="topbar-actions">' +
        '<a class="contact-top" href="#contact" title="联系作者 · 邮箱与 QQ 群" aria-label="联系作者：邮箱与 QQ 群">' + icon('mail') + '<span>联系作者</span></a>' +
        '<button type="button" class="icon-btn top-refresh' + (state.manualRefreshing ? ' is-spinning' : '') + '" data-action="manual-refresh" title="刷新状态" aria-label="刷新状态">' + icon('refresh') + '</button>' +
      '</div>' +
    '</div>';
  }
  function renderHeader() {
    var root = byId('header-root');
    if (!root) return;
    var html = headerHTML();
    if (sig.header !== html) { root.innerHTML = html; sig.header = html; }
  }
  function renderConn() {
    var root = byId('conn-root');
    if (!root) return;
    var html = '';
    if (state.booted && state.pollError) {
      html = '<div class="conn-banner" role="alert">' + icon('alertCircle') + '<span>与插件服务的连接中断：' + esc(state.pollErrorMsg || '状态暂时无法读取') + '。页面会自动重试。</span><button type="button" class="btn btn-ghost btn-sm" data-action="manual-refresh">立即重试</button></div>';
    }
    if (sig.conn !== html) { root.innerHTML = html; sig.conn = html; }
  }
  function getDirPicker() {
    try {
      var p = window.parent;
      if (p && p !== window && typeof p.__WA_PICK_DIR__ === 'function') return p.__WA_PICK_DIR__.bind(p);
    } catch (e) { /* 跨域时不可访问 */ }
    /* 独立窗口模式：本窗口即顶层，没有父桥；存在 opener 时走 postMessage 桥。 */
    try {
      if (window === window.top && window.opener && !window.opener.closed) {
        return function waPickerFallback() { return waBridgeCall('pick-dir', {}); };
      }
    } catch (e) { /* 无 opener 或跨域 */ }
    return null;
  }

  /* 独立窗口（window.open 打开）与 DSH 客户端不在同一 window，拿不到 __WA_PICK_DIR__ /
   * __WA_REVEAL_DIR__ 父桥。这里通过 window.opener.postMessage 与 client.js 通信，由客户端
   * 调 ctx.uiWorkspace.pickDirectory / ctx.remote.desktopFiles.open 后再回传结果。
   * 同域校验（location.origin）+ 请求 ID 配对，避免误收其它来源消息。 */
  var WA_BRIDGE_ORIGIN = (function () {
    try { return window.location.origin || '*'; } catch (e) { return '*'; }
  })();
  function isStandaloneWindow() {
    try { return window === window.top && !!window.opener; } catch (e) { return false; }
  }
  var waBridgeSeq = 0;
  var waBridgePending = Object.create(null);
  function waBridgeCall(kind, payload) {
    return new Promise(function (resolve) {
      if (!window.opener || window.opener.closed) { resolve(kind === 'pick-dir' ? null : false); return; }
      var id = 'wa-' + (++waBridgeSeq) + '-' + Date.now();
      var timer = setTimeout(function () {
        delete waBridgePending[id];
        resolve(kind === 'pick-dir' ? null : false);
      }, 60000);
      waBridgePending[id] = {
        done: function (ok, data) {
          clearTimeout(timer);
          delete waBridgePending[id];
          if (kind === 'pick-dir') resolve(ok && data ? data : null);
          else resolve(!!ok);
        }
      };
      try {
        window.opener.postMessage({
          __wa_bridge: 'request', id: id, kind: kind, payload: payload || {}, origin: WA_BRIDGE_ORIGIN
        }, WA_BRIDGE_ORIGIN);
      } catch (e) {
        clearTimeout(timer);
        delete waBridgePending[id];
        resolve(kind === 'pick-dir' ? null : false);
      }
    });
  }
  window.addEventListener('message', function (ev) {
    if (!ev || ev.origin !== WA_BRIDGE_ORIGIN) return;
    var d = ev.data;
    if (!d || d.__wa_bridge !== 'result' || typeof d.id !== 'string') return;
    var pending = waBridgePending[d.id];
    if (!pending) return;
    pending.done(!!d.ok, d.data);
  });
  function getDirRevealer() {
    try {
      if (window.parent && window.parent !== window && typeof window.parent.__WA_REVEAL_DIR__ === 'function') {
        return window.parent.__WA_REVEAL_DIR__.bind(window.parent);
      }
    } catch (e) { /* 跨域 */ }
    if (typeof window.__WA_REVEAL_DIR__ === 'function') return window.__WA_REVEAL_DIR__.bind(window);
    try {
      if (window === window.top && window.opener && !window.opener.closed) {
        return function waRevealFallback(dir) { return waBridgeCall('reveal-dir', { dir: dir }); };
      }
    } catch (e) { /* 无 opener */ }
    return null;
  }

  function wsFormHTML() {
    var busy = !!state.wsBusy;
    return '<form class="ws-form" data-form="workspace" autocomplete="off" novalidate>' +
      '<label class="field-label" for="ws-dir-input">工作区绝对路径</label>' +
      '<div class="ws-form-row">' +
        '<input id="ws-dir-input" class="input input-mono" type="text" name="dir" value="' + attr(state.wsDraft || '') + '" placeholder="例如 D:\\WeChatAnalysis" spellcheck="false" autocomplete="off"' + (busy ? ' disabled' : '') + '>' +
        '<button type="submit" class="btn btn-primary"' + (busy ? ' disabled' : '') + '>' + (busy ? '<span class="spinner"></span>正在设置…' : '使用此文件夹') + '</button>' +
      '</div>' +
      '<p class="field-hint">请输入本机绝对路径，支持中文和空格，例如 D:\\WeChatAnalysis。</p>' +
      (state.wsError ? '<p class="ws-error" role="alert">' + icon('alertCircle') + '<span>' + esc(state.wsError) + '</span></p>' : '') +
    '</form>';
  }

  function wsBarHTML() {
    var busy = !!state.wsBusy;
    var hasPicker = !!getDirPicker();
    var path = state.workspaceDir || '';
    var html = '<div class="ws-bar">' +
      '<div class="ws-info">' +
        '<span class="ws-ico">' + icon('folder') + '</span>' +
        '<div class="ws-text"><span class="ws-label">当前工作区</span><code class="ws-path" title="' + attr(path) + '">' + (path ? esc(path) : '（尚未设置路径）') + '</code></div>' +
      '</div>' +
      '<div class="ws-actions">' +
        '<button type="button" class="btn btn-ghost btn-sm" data-action="copy-path" data-path="' + attr(path) + '"' + (path ? '' : ' disabled') + '>' + icon('copy') + '复制路径</button>' +
        '<button type="button" class="btn btn-soft btn-sm" data-action="toggle-ws-form"' + (busy ? ' disabled' : '') + '>' + (state.wsFormOpen ? '收起' : '更换') + '</button>' +
      '</div>' +
    '</div>';
    if (state.wsFormOpen) {
      html += '<div class="ws-form-card">' +
        '<div class="ws-form-top">' +
          '<div class="ws-form-copy"><b>更换工作区</b><small>' + (hasPicker ? '选择一个文件夹，或直接填写绝对路径；已有报告不会自动迁移。' : (isStandaloneWindow() ? '独立窗口模式下请手动输入工作区绝对路径；已有报告不会自动迁移。' : '请输入新的工作区绝对路径；已有报告不会自动迁移。')) + '</small></div>' +
          (hasPicker ? '<button type="button" class="btn btn-soft btn-sm" data-action="pick-workspace"' + (busy ? ' disabled' : '') + '>' + icon('folder') + '选择文件夹…</button>' : '') +
        '</div>' +
        wsFormHTML() +
      '</div>';
    }
    return html;
  }
  function renderWorkspace() {
    var root = byId('workspace-root');
    if (!root) return;
    var html = (state.booted && state.hasWorkspace) ? '<div class="ws-inner">' + wsBarHTML() + '</div>' : '';
    if (sig.ws !== html) { root.innerHTML = html; sig.ws = html; }
  }

  /* ------------------------------------------------------------------ *
   * 首页：首次初始化 / 主视觉 / 预设 / 任务与报告
   * ------------------------------------------------------------------ */
  function runIsActive(r) { return r && (r.status === 'queued' || r.status === 'running'); }
  function findPreset(id) { var s = String(id === null || id === undefined ? '' : id); for (var i = 0; i < state.presets.length; i++) if (state.presets[i].id === s) return state.presets[i]; return null; }
  function findRun(id) { var s = String(id === null || id === undefined ? '' : id); for (var i = 0; i < state.runs.length; i++) if (state.runs[i].id === s) return state.runs[i]; return null; }

  function rangeText(p) {
    switch (p.timeRange) {
      case 'last7d': return '最近 7 天';
      case 'last14d': return '最近 14 天';
      case 'last30d': return '最近 30 天';
      case 'lastN': return '最近 ' + p.lastNDays + ' 天';
      case 'custom': return (p.from || '最早') + ' 至 ' + (p.to || '最新');
      default: return '全部记录';
    }
  }

  function heroHTML() {
    var doneCount = state.runs.filter(function (r) { return r.status === 'done'; }).length;
    return '<section class="hero" aria-label="欢迎">' +
      '<div class="hero-copy">' +
        '<span class="hero-eyebrow"><span class="dot"></span>WECHAT GROUP INSIGHT</span>' +
        '<h1 class="hero-title">把群聊里的声音，<br>整理成<span class="hl">值得细读</span>的报告。</h1>' +
        '<p class="hero-sub">挑一个分析预设，剩下的交给它：消息清洗、成员画像、讨论主线和金句提炼都在本机完成，最终得到一份可以离线打开、可以直接转发的群聊洞察报告。</p>' +
        '<div class="hero-actions">' +
          '<button type="button" class="btn btn-primary btn-lg" data-action="open-editor-new">' + icon('plus') + '新建分析预设</button>' +
          '<button type="button" class="btn btn-ghost btn-lg" data-action="scroll-runs">' + icon('doc') + '查看历史报告</button>' +
        '</div>' +
        '<ul class="hero-facts">' +
          '<li>' + icon('check') + '聊天记录只在本机处理</li>' +
          '<li>' + icon('check') + '只用群昵称 / 群内显示名</li>' +
          '<li>' + icon('check') + '一键导出 HTML 与 PNG 长图</li>' +
        '</ul>' +
      '</div>' +
      '<div class="hero-visual" aria-hidden="true">' +
        '<div class="hv-card hv-back2"></div>' +
        '<div class="hv-card hv-back"></div>' +
        '<div class="hv-card hv-main">' +
          '<div class="hv-head"><span class="hv-badge">' + icon('chat') + '</span><div class="hv-head-text"><b>群聊洞察报告</b><small>报告示例 · 最近 7 天</small></div><span class="hv-dots"><i></i><i></i><i></i></span></div>' +
          '<div class="hv-metrics"><div><b>1,375</b><span>消息</span></div><div><b>18</b><span>发言成员</span></div><div><b>07</b><span>讨论主线</span></div></div>' +
          '<div class="hv-sec"><i class="hv-bar w80"></i><i class="hv-bar w62"></i><i class="hv-bar w90"></i></div>' +
          '<div class="hv-chart"><i style="height:34%"></i><i style="height:58%"></i><i style="height:42%"></i><i style="height:76%"></i><i style="height:50%"></i><i style="height:88%"></i><i style="height:64%"></i><i style="height:40%"></i></div>' +
        '</div>' +
        '<span class="hv-chip hv-chip-1">' + icon('shieldCheck') + '命名合规 · 始终开启</span>' +
        '<span class="hv-chip hv-chip-2">' + icon('sparkles') + (state.presets.length ? '已配置 ' + state.presets.length + ' 个预设 · ' + doneCount + ' 份报告' : '从模板开始，三步搞定') + '</span>' +
      '</div>' +
    '</section>';
  }

  function onboardHTML() {
    var busy = !!state.wsBusy;
    return '<section class="onboard" aria-label="首次使用向导">' +
      '<div class="onboard-copy">' +
        '<span class="hero-eyebrow"><span class="dot"></span>开始之前 · FIRST RUN</span>' +
        '<h1 class="onboard-title">先为报告安一个<span class="hl">专属的工作区</span></h1>' +
        '<p class="onboard-sub">微信聊天记录分析需要本地文件夹来保存导出的原始数据、清洗结果和生成的报告。选一个文件夹就好，数据只留在你自己的电脑上。</p>' +
        '<div class="onboard-actions">' +
          '<button type="button" class="btn btn-primary btn-lg" data-action="pick-workspace"' + (busy ? ' disabled' : '') + '>' + (busy ? '<span class="spinner"></span>正在设置工作区…' : icon('folder') + '选择工作区文件夹') + '</button>' +
          '<button type="button" class="btn btn-ghost btn-lg" data-action="toggle-ws-form"' + (busy ? ' disabled' : '') + '>' + (state.wsFormOpen ? '收起手动输入' : '手动输入路径') + '</button>' +
        '</div>' +
        (state.wsFormOpen ? '<div class="onboard-form">' + wsFormHTML() + '</div>' : '') +
        '<p class="onboard-note">' + icon('info') + '<span>「选择工作区文件夹」会调用桌面端提供的文件夹选择框；如果没有弹出或当前环境不支持，请点「手动输入路径」填写绝对路径。</span></p>' +
      '</div>' +
      '<div class="onboard-steps">' +
        '<div class="steps-kicker">接下来只需三步</div>' +
        '<ol class="steps">' +
          '<li><span class="step-no">1</span><div><b>选好工作区</b><small>原始数据、清洗结果、报告都保存在这里，建议使用一个空文件夹。</small></div></li>' +
      '<li><span class="step-no">2</span><div><b>依赖自动就绪</b><small>首次打开后会自动检测并配置 weflow、解密库、Playwright 与浏览器；进度在「依赖与质检」实时可见。</small></div></li>' +
          '<li><span class="step-no">3</span><div><b>新建预设并生成</b><small>选群聊、时间范围和分析字段，点击卡片就能得到 HTML 报告与 PNG 长图。</small></div></li>' +
        '</ol>' +
      '</div>' +
    '</section>';
  }

  function presetCardHTML(p) {
    var isBusy = state.busyPreset === p.id;
    var hasActive = state.runs.some(function (r) { return r.presetId === p.id && runIsActive(r); });
    var groupName = p.group.name || p.group.id || '未指定群聊';
    var mods = p.modules || [];
    var enabledCount = mods.filter(function (m) { return m.enabled !== false; }).length;
    var chips = '';
    var shown = 0;
    mods.forEach(function (m) {
      if (m.enabled === false || !m.label) return;
      if (shown < 4) {
        chips += '<span class="chip" title="' + attr(m.label + (m.requirement ? '：' + m.requirement : '')) + '">' + esc(m.label) + '</span>';
        shown++;
      }
    });
    if (enabledCount > shown) chips += '<span class="chip chip-more">+' + (enabledCount - shown) + '</span>';
    var badges = '';
    if (p.outputs.html) badges += '<span class="fmt-badge fmt-html">HTML</span>';
    if (p.outputs.png) badges += '<span class="fmt-badge fmt-png">PNG</span>';
    var sceneNote = str(p.description || '').trim();
    var sceneHtml = sceneNote ? '<p class="pc-desc" title="' + attr('适用场景：' + sceneNote) + '"><span class="pc-desc-k">适用场景</span>' + esc(sceneNote) + '</p>' : '';
    /* 预设卡展示真正会进入分析链路的读者角色、报告目的与来源模板；不再只显示名称和格式，方便核对设置是否一致。 */
    var intent = '';
    if (p.role || p.purpose || p.adviceFocus) {
      intent += '<div class="pc-intent">';
      if (p.role) intent += '<div class="pc-intent-row"><span class="pc-intent-k">读者</span><span class="pc-intent-v">' + esc(p.role) + '</span></div>';
      if (p.purpose) intent += '<div class="pc-intent-row"><span class="pc-intent-k">目的</span><span class="pc-intent-v" title="' + attr(p.purpose) + '">' + esc(p.purpose) + '</span></div>';
      if (p.adviceFocus) intent += '<div class="pc-intent-row"><span class="pc-intent-k">建议重点</span><span class="pc-intent-v" title="' + attr(p.adviceFocus) + '">' + esc(p.adviceFocus) + '</span></div>';
      intent += '</div>';
    }
    var source = (p.templateId || p.templateName)
      ? '<div class="pc-source">' + icon('sparkles') + '<span>来源模板 · ' + esc(p.templateName || p.templateId) + '</span></div>'
      : '';
    var cta;
    if (isBusy) cta = '<span class="pc-cta is-busy"><span class="spinner spinner-sm"></span>正在启动…</span>';
    else if (hasActive) cta = '<span class="pc-cta is-running"><span class="live-dot"></span>生成中…</span>';
    else cta = '<span class="pc-cta">生成报告' + icon('arrowRight') + '</span>';
    return '<article class="preset-card' + (isBusy ? ' is-busy' : '') + (hasActive ? ' has-active' : '') + '" data-action="run-preset" data-id="' + attr(p.id) + '" tabindex="0" role="button" aria-label="按预设「' + attr(p.name) + '」立即生成报告">' +
      '<div class="pc-top">' +
        '<span class="group-pill">' + icon('hash') + '<span>' + esc(groupName) + '</span></span>' +
        '<div class="pc-tools">' +
          '<button type="button" class="icon-btn" data-action="edit-preset" data-id="' + attr(p.id) + '" title="编辑预设" aria-label="编辑预设「' + attr(p.name) + '」">' + icon('edit') + '</button>' +
          '<button type="button" class="icon-btn" data-action="duplicate-preset" data-id="' + attr(p.id) + '" title="复制预设" aria-label="复制预设「' + attr(p.name) + '」">' + icon('copy') + '</button>' +
          '<button type="button" class="icon-btn icon-btn-danger" data-action="delete-preset" data-id="' + attr(p.id) + '" title="删除预设" aria-label="删除预设「' + attr(p.name) + '」">' + icon('trash') + '</button>' +
        '</div>' +
      '</div>' +
      '<h3 class="pc-name">' + esc(p.name) + '</h3>' +
      sceneHtml +
      intent +
      '<div class="pc-meta">' +
        '<span class="pc-meta-item">' + icon('calendar') + esc(rangeText(p)) + '</span>' +
        '<span class="pc-meta-item">' + icon('layers') + (enabledCount ? enabledCount + ' 个分析专题' : '基础分析') + '</span>' +
      '</div>' +
      '<div class="pc-chips">' + (chips || '<span class="pc-empty-mod">' + (enabledCount ? '未命名分析专题' : '未设置自定义专题，将使用基础分析') + '</span>') + '</div>' +
      source +
      '<div class="pc-foot">' +
        '<div class="fmt-badges">' + (badges || '<span class="fmt-badge fmt-none">未设格式</span>') + '</div>' +
        cta +
      '</div>' +
    '</article>';
  }

  /* 模板目录：优先使用服务端 /api/templates 下发的模板（与宿主 BUILTIN_TEMPLATES 同步），
   * 失败或未加载时回退内置 QUICK_TEMPLATES。统一形状 {key, tpl:{name,desc,description,role,purpose,timeRange,modules,style}}；
   * role/purpose 可缺省为空字符串（兼容旧版后端）。 */
  function getTemplates() {
    if (state.dynamicTemplates && state.dynamicTemplates.length) return state.dynamicTemplates;
    return Object.keys(QUICK_TEMPLATES).map(function (k) {
      var raw = QUICK_TEMPLATES[k];
      var tpl = Object.assign({}, raw, {
        modules: (raw.modules || []).map(function (m, i) {
          return { key: m.key || (k + '-m' + (i + 1)), label: m.label, requirement: m.requirement, enabled: m.enabled !== false };
        })
      });
      return { key: k, tpl: tpl };
    });
  }
  function templateById(key) {
    var list = getTemplates();
    for (var i = 0; i < list.length; i++) if (list[i].key === key) return list[i].tpl;
    return null;
  }
  function loadTemplates() {
    apiGet('/templates').then(function (resp) {
      var raw = (resp && Array.isArray(resp.templates)) ? resp.templates : [];
      var list = raw.filter(function (t) { return t && (t.id || t.key) && Array.isArray(t.modules); }).map(function (t) {
        return {
          key: str(t.id || t.key),
          tpl: {
            name: str(t.name || t.title || t.id || t.key),
            desc: str(t.description || t.desc || ''),
            description: str(t.description || t.desc || ''),
            role: str(t.role || t.audience || ''),
            purpose: str(t.purpose || t.goal || ''),
            adviceFocus: str(t.adviceFocus || t.advice || ''),
            timeRange: t.timeRange,
            style: t.style,
            modules: t.modules.map(function (m, i) {
              return { key: str(m.key || ((t.id || t.key) + '-m' + (i + 1))), label: str(m.label || m.name), requirement: str(m.requirement || m.desc || ''), enabled: m.enabled !== false };
            })
          }
        };
      });
      state.dynamicTemplates = list.length ? list : null;
      renderHome();
    }).catch(function () {
      // 动态加载失败：保留内置 QUICK_TEMPLATES 回退，不打断首页。
      state.dynamicTemplates = null;
    });
  }

  function presetsSectionHTML() {
    var presets = state.presets;
    var tpls = '';
    getTemplates().forEach(function (item) {
      var t = item.tpl;
      var modTitles = (t.modules || []).map(function (m) { return str(m.label || m.name); }).filter(Boolean).join(' · ');
      var modCount = (t.modules || []).filter(function (m) { return str(m.label || m.name); }).length;
      var desc = str(t.desc || t.description || '');
      var role = str(t.role).trim();
      var purpose = str(t.purpose).trim();
      var modsLine = '';
      if (modCount) {
        var shownMods = (t.modules || []).map(function (m) { return str(m.label || m.name); }).filter(Boolean);
        modsLine = '<span class="tpl-mods" title="' + attr('包含 ' + modCount + ' 个分析字段：' + modTitles) + '">' +
          icon('layers') + '<span>' + esc(shownMods.slice(0, 3).join(' · ')) + (modCount > 3 ? ' 等 ' + modCount + ' 个字段' : '') + '</span></span>';
      }
      tpls += '<button type="button" class="tpl-btn" data-action="quick-preset" data-kind="' + attr(item.key) + '" title="' + attr('使用模板：' + (t.name || item.key)) + '">' +
        '<span class="tpl-top"><span class="tpl-ico">' + icon('sparkles') + '</span><b>' + esc(t.name || item.key) + '</b><span class="tpl-cta">使用' + icon('arrowRight') + '</span></span>' +
        (desc ? '<span class="tpl-desc">' + esc(desc) + '</span>' : '') +
        (role ? '<span class="tpl-role" title="' + attr('适用角色：' + role) + '"><span class="tpl-k">适用角色</span><span class="tpl-v">' + esc(role) + '</span></span>' : '') +
        (purpose ? '<span class="tpl-purpose" title="' + attr('报告目的：' + purpose) + '"><span class="tpl-k">报告目的</span><span class="tpl-v">' + esc(purpose) + '</span></span>' : '') +
        modsLine +
      '</button>';
    });
    var tplRow = '<div class="tpl-row"><div class="tpl-row-head"><span class="tpl-label">或者从模板开始</span><span class="tpl-label-sub">每个模板都写明了适用角色与报告目的，点击即可套用并继续修改</span></div><div class="quick-templates">' + tpls + '</div></div>';
    var html = '<section class="presets-section" id="presets-section">' +
      '<div class="section-head">' +
        '<div><div class="section-kicker">PRESETS</div><h2 class="section-title">我的分析预设' + (presets.length ? '<span class="count-pill">' + presets.length + '</span>' : '') + '</h2><p class="section-sub">点击下方任意预设卡片，立即按它的群聊、时间范围和分析字段生成报告。</p></div>' +
        '<div class="section-actions"><button type="button" class="btn btn-soft" data-action="open-tplgen">' + icon('sparkles') + '生成模板</button><button type="button" class="btn btn-soft" data-action="open-editor-new">' + icon('plus') + '新建预设</button></div>' +
      '</div>';
    if (!presets.length) {
      html += '<div class="empty">' +
        '<div class="empty-ico">' + icon('layers') + '</div>' +
        '<h3>还没有分析预设</h3>' +
        '<p>预设是一份「分析哪个群、看哪段时间、重点分析什么」的小清单。新建一个属于你的预设，或者从下面的模板开始，改成你喜欢的样子。</p>' +
        '<div class="empty-actions"><button type="button" class="btn btn-primary btn-lg" data-action="open-editor-new">' + icon('plus') + '新建分析预设</button></div>' +
        tplRow +
      '</div>';
    } else {
      var cards = '';
      presets.forEach(function (p) { cards += presetCardHTML(p); });
      cards += '<button type="button" class="preset-new" data-action="open-editor-new" aria-label="新建分析预设">' +
        '<span class="preset-new-ico">' + icon('plus') + '</span>' +
        '<b>新建分析预设</b>' +
        '<small>挑选群聊与时间范围<br>组合你想要的分析字段</small>' +
      '</button>';
      html += '<div class="preset-grid">' + cards + '</div>' + tplRow;
    }
    html += '</section>';
    return html;
  }

  var STATUS_LABELS = {
    queued: '排队中',
    running: '生成中',
    done: '已完成',
    cancelled: '已终止',
    error: '生成失败'
  };
  function statusLabel(status) {
    return STATUS_LABELS[status] || '生成失败';
  }

  function logsBlockHTML(run) {
    var logs = run.logs || [];
    if (!logs.length) return '';
    var open = state.logsOpen[run.id] !== false; // 默认展开
    var lines = logs.map(function (line) {
      var s = String(line === null || line === undefined ? '' : line);
      var thought = /^\s*\[思考[·•:：-]?/i.test(s) || s.indexOf('[思考·') === 0;
      if (thought) {
        var body = stripThoughtPrefix(s);
        return '<div class="log-line log-thought"><span class="log-tag">思考</span><span class="log-text">' + esc(body) + '</span></div>';
      }
      return '<div class="log-line"><span class="log-text">' + esc(s) + '</span></div>';
    }).join('');
    return '<div class="logs-wrap' + (open ? ' is-open' : '') + '">' +
      '<button type="button" class="logs-toggle" data-action="logs-toggle" data-id="' + attr(run.id) + '" aria-expanded="' + (open ? 'true' : 'false') + '">' + icon('terminal') + '<span>运行日志（' + logs.length + ' 行）</span><span class="logs-chev">' + icon('chevronDown') + '</span></button>' +
      '<div class="logs-pre log-list">' + lines + '</div>' +
    '</div>';
  }

  /* 去掉行首的 [思考·<label>] 前缀，只保留可显示的思考片段。 */
  function stripThoughtPrefix(s) {
    var out = String(s === null || s === undefined ? '' : s);
    out = out.replace(/^\s*\[思考[·•:：-]?[^\]]*\]\s*/i, '');
    if (out === String(s)) out = out.replace(/^\s*\[思考[·•:：-]?\s*/i, '').replace(/\]\s*$/, '');
    return out;
  }

  function activeRunHTML(run) {
    var queued = run.status === 'queued';
    var pct = Math.max(0, Math.min(100, run.progress));
    var width = queued ? 100 : Math.max(pct, 4);
    var lastLog = '';
    if (run.logs && run.logs.length) lastLog = run.logs[run.logs.length - 1];
    var lastLogIsThought = /^\s*\[思考[·•:：-]?/i.test(String(lastLog || '')) || String(lastLog || '').indexOf('[思考·') === 0;
    var lastLogText = lastLogIsThought
      ? stripThoughtPrefix(lastLog)
      : '';
    var groupName = run.group || '';
    var canCancel = run.status === 'queued' || run.status === 'running';
    return '<article class="run-active' + (queued ? ' is-queued' : '') + '" aria-label="进行中的任务">' +
      '<div class="ra-head">' +
        '<span class="status-pill status-' + run.status + '"><span class="live-dot"></span>' + statusLabel(run.status) + '</span>' +
        '<h3 class="ra-title">' + esc(run.presetName || '分析任务') + '</h3>' +
        (groupName ? '<span class="ra-group">' + icon('hash') + esc(groupName) + '</span>' : '') +
        '<span class="ra-time">' + (run.createdAt ? esc(fmtTime(run.createdAt)) + ' 发起' : '') + '</span>' +
      '</div>' +
      '<div class="progress" role="progressbar" aria-label="生成进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '"><div class="progress-bar" style="width:' + width + '%"></div></div>' +
      '<div class="ra-status"><span class="ra-stage">' + (queued ? '等待开始' : '') + (run.stage ? (queued ? ' · ' : '') + esc(run.stage) : '') + (!queued && !run.stage ? '处理中' : '') + '</span><span class="ra-pct">' + (queued ? '排队中' : pct + '%') + '</span></div>' +
      (run.message ? '<p class="ra-msg">' + esc(run.message) + '</p>' : '') +
      (lastLog ? '<div class="ra-log' + (lastLogIsThought ? ' is-thought' : '') + '"><span class="ra-log-label">' + (lastLogIsThought ? '思考中' : '最近日志') + '</span><code>' + esc(lastLogIsThought ? ('思考中：' + lastLogText) : lastLog) + '</code></div>' : '') +
      logsBlockHTML(run) +
      (canCancel ? '<div class="ra-actions"><button type="button" class="btn btn-danger-ghost btn-sm" data-action="cancel-run" data-id="' + attr(run.id) + '">' + icon('x') + '终止生成</button></div>' : '') +
    '</article>';
  }

  function qcChecks(qc) {
    if (!qc) return [];
    if (Array.isArray(qc.checks)) return qc.checks.filter(function (c) { return c && typeof c === 'object'; });
    if (Array.isArray(qc.items)) return qc.items.filter(function (c) { return c && typeof c === 'object'; });
    return [];
  }
  function qcIsOk(qc, checks) {
    if (!qc) return true;
    if (!checks || !checks.length) return typeof qc.ok === 'boolean' ? qc.ok : true;
    // 有明细时以明细为准：warn 级未通过（重复/降级等）虽不阻断交付，
    // 但必须显示“有提示”，不能因 qc.ok 只看 error 级就显示绿色“质检通过”，
    // 否则与下方失败明细自相矛盾。
    return checks.every(function (c) { return !!c.ok; });
  }

  function historyRunHTML(run) {
    var ok = run.status === 'done' && !!run.report;
    var cancelled = run.status === 'cancelled';
    var html = '<article class="run-card ' + (run.status === 'error' || (run.status === 'done' && !run.report) ? 'is-error' : (cancelled ? 'is-cancelled' : 'is-done')) + '">';
    html += '<div class="rc-head">' +
      '<div class="rc-title-wrap">' +
        '<h3 class="rc-title">' + esc(run.presetName || '分析任务') + '</h3>' +
        '<div class="rc-sub">' + (run.group ? '<span class="rc-group">' + icon('hash') + esc(run.group) + '</span>' : '') +
          (run.createdAt ? '<span class="dot">·</span><span class="rc-time">' + icon('clock') + ' ' + esc(fmtTime(run.createdAt)) + '</span>' : '') +
          (run.finishedAt ? '<span class="dot">·</span><span class="rc-time">完成于 ' + esc(fmtTime(run.finishedAt)) + '</span>' : '') +
        '</div>' +
      '</div>' +
      '<span class="status-pill status-' + run.status + '">' + (run.status === 'done' ? icon('check') : (cancelled ? icon('x') : icon('alert'))) + statusLabel(run.status) + '</span>' +
    '</div>';

    if (run.status === 'done' && run.report) {
      var s = run.summary;
      if (s) {
        var stats = '';
        SUMMARY_ITEMS.forEach(function (it) {
          if (s[it.key] === undefined || s[it.key] === null) return;
          var accent = it.key === 'messages' || it.key === 'profiles' ? ' is-accent' : '';
          stats += '<span class="stat-pill' + accent + '"><b>' + esc(fmtNum(s[it.key])) + '</b><span>' + it.label + '</span></span>';
        });
        if (stats) html += '<div class="rc-stats">' + stats + '</div>';
      }
      var qc = run.qc;
      if (qc) {
        var checks = qcChecks(qc);
        var qok = qcIsOk(qc, checks);
        var failed = checks.filter(function (c) { return !c.ok; });
        var skipped = checks.filter(function (c) { return c.skipped && c.ok; });
        if (qok) {
          html += '<div class="qc-banner ok">' + icon('shieldCheck') + (skipped.length
            ? '<span><b>其余质检通过</b>：已按你的设置跳过 ' + skipped.length + ' 项扫描（' + esc(skipped.map(function (c) { return str(c.label || c.key || '扫描'); }).join('、')) + '），跳过项不计入通过结论。</span>'
            : '<span><b>质检通过</b>：未发现乱码、代码残留或不合规称呼。</span>') + '</div>';
        } else {
          var failLine = failed.slice(0, 3).map(function (c) {
            var lbl = str(c.label || c.key || '质检项');
            return '<b>' + esc(lbl) + '</b>' + (c.detail ? '：' + esc(c.detail) : '');
          }).join('<br>');
          html += '<div class="qc-banner warn">' + icon('alertCircle') + '<div><b>质检提示</b>：发现 ' + (failed.length || checks.length) + ' 项需要留意。' + (failLine ? '<div class="qc-fail-lines">' + failLine + '</div>' : '') + '</div></div>';
        }
        if (checks.length) {
          html += '<details class="qc-details"><summary>查看质检明细（' + checks.length + ' 项' + (skipped.length ? '，' + skipped.length + ' 项已跳过' : '') + '）</summary><ul class="qc-detail-list">' + checks.map(function (c) {
            var st = c.skipped ? 'skip' : (c.ok ? 'ok' : 'fail');
            var si = c.skipped ? 'info' : (c.ok ? 'checkCircle' : 'alertCircle');
            return '<li class="' + st + '"><span class="qd-ico">' + icon(si) + '</span><div><b>' + esc(str(c.label || c.key || '质检项')) + (c.skipped ? ' <em class="qd-tag">已跳过 · 未执行</em>' : '') + '</b>' + (c.detail ? '<span>' + esc(c.detail) + '</span>' : '') + '</div></li>';
          }).join('') + '</ul></details>';
        }
      }
      var actions = '';
      if (run.htmlUrl) actions += '<button type="button" class="btn btn-primary btn-sm" data-action="view-report" data-id="' + attr(run.id) + '" data-kind="html">' + icon('doc') + '查看报告' + '</button>';
      if (run.pngUrl) actions += '<button type="button" class="btn btn-soft btn-sm" data-action="view-report" data-id="' + attr(run.id) + '" data-kind="image">' + icon('image') + '查看长图' + '</button>';
      actions += '<button type="button" class="btn btn-ghost btn-sm" data-action="reveal-run" data-id="' + attr(run.id) + '"' + (state.revealing[run.id] ? ' disabled' : '') + '>' + (state.revealing[run.id] ? '<span class="spinner spinner-sm"></span>正在打开…' : icon('folder') + '打开输出目录') + '</button>';
      if (run.presetId) {
        actions += '<button type="button" class="btn btn-ghost btn-sm" data-action="rebuild-run" data-id="' + attr(run.id) + '"' + (state.busyPreset === run.id ? ' disabled' : '') + '>' + (state.busyPreset === run.id ? '<span class="spinner spinner-sm"></span>正在重建…' : icon('refresh') + '在原预设上重建') + '</button>';
      }
      actions += '<button type="button" class="btn btn-ghost btn-sm btn-danger-ghost" data-action="delete-run" data-id="' + attr(run.id) + '">' + icon('trash') + '删除报告</button>';
      html += '<div class="rc-actions">' + actions + '</div>' + logsBlockHTML(run);
    } else {
      var msg = errText(run.error) || (run.status === 'done' ? '任务已结束，但没有生成报告。请展开运行日志查看详情，或重新运行。' : '生成过程中出现错误，请展开运行日志查看详情。');
      if (cancelled) {
        html += '<div class="rc-error is-cancelled">' + icon('x') + '<div><b>已终止</b><p>这次生成已由你主动终止，未生成报告。</p></div></div>';
      } else {
        html += '<div class="rc-error">' + icon('alertCircle') + '<div><b>生成失败</b><p>' + esc(msg) + '</p></div></div>';
      }
      var eactions = '';
      if (run.presetId) {
        eactions += '<button type="button" class="btn btn-primary btn-sm" data-action="rebuild-run" data-id="' + attr(run.id) + '"' + (state.busyPreset === run.id ? ' disabled' : '') + '>' + (state.busyPreset === run.id ? '<span class="spinner spinner-sm"></span>正在重试…' : icon('refresh') + '在原预设上重建') + '</button>';
      }
      eactions += '<button type="button" class="btn btn-ghost btn-sm" data-action="reveal-run" data-id="' + attr(run.id) + '"' + (state.revealing[run.id] ? ' disabled' : '') + '>' + (state.revealing[run.id] ? '<span class="spinner spinner-sm"></span>正在打开…' : icon('folder') + '打开输出目录') + '</button>';
      eactions += '<button type="button" class="btn btn-ghost btn-sm btn-danger-ghost" data-action="delete-run" data-id="' + attr(run.id) + '">' + icon('trash') + '删除记录</button>';
      html += '<div class="rc-actions">' + eactions + '</div>' + logsBlockHTML(run);
    }
    html += '</article>';
    return html;
  }

  function runsSectionHTML() {
    var active = [], history = [];
    state.runs.forEach(function (r) { if (runIsActive(r)) active.push(r); else history.push(r); });
    var html = '<section class="runs-section" id="runs-section">' +
      '<div class="section-head">' +
        '<div><div class="section-kicker">REPORTS</div><h2 class="section-title">任务与报告' + (active.length ? '<span class="live-pill"><span class="live-dot"></span>' + active.length + ' 个进行中</span>' : '') + '</h2><p class="section-sub">进行中的任务会实时更新进度；完成后可以查看 HTML 报告、PNG 长图，或打开输出目录。</p></div>' +
      '</div>';
    if (active.length) {
      html += '<div class="active-runs">' + active.map(activeRunHTML).join('') + '</div>';
    }
    html += '<div class="sub-head"><span>历史报告</span>' + (history.length ? '<span class="sub-count">' + history.length + '</span>' : '') + '</div>';
    if (history.length) {
      html += '<div class="run-grid">' + history.map(historyRunHTML).join('') + '</div>';
    } else {
      html += '<div class="empty empty-sm">' +
        '<div class="empty-ico empty-ico-sm">' + icon('doc') + '</div>' +
        '<h3>' + (active.length ? '报告生成后会出现在这里' : '还没有生成过报告') + '</h3>' +
        '<p>' + (active.length ? '任务完成后，可以在这里查看报告、长图与质检结果。' : '在上方挑选一张预设卡片，点击即可开始第一次分析。生成的 HTML 报告与 PNG 长图会保存在工作区里。') + '</p>' +
      '</div>';
    }
    html += '</section>';
    return html;
  }

  function homeHTML() {
    if (!state.hasWorkspace) return onboardHTML();
    return heroHTML() + presetsSectionHTML() + runsSectionHTML();
  }
  function renderHome() {
    var root = byId('main-root');
    if (!root) return;
    var html = homeHTML();
    if (sig.home !== html) { root.innerHTML = html; sig.home = html; }
  }
  var PAGE_ROOT_IDS = { home: 'main-root', settings: 'settings-root', deps: 'deps-root' };
  function applyTabVisibility() {
    ['home', 'settings', 'deps'].forEach(function (t) {
      var el = byId(PAGE_ROOT_IDS[t]);
      if (el) el.hidden = state.tab !== t;
    });
  }
  function switchTab(tab) {
    if (tab !== 'home' && tab !== 'settings' && tab !== 'deps') return;
    if (state.tab === tab) { try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { window.scrollTo(0, 0); } return; }
    state.tab = tab;
    applyTabVisibility();
    renderHeader();
    if (tab === 'settings') {
      if (!state.settingsDirty && state.serverSettings) state.settings = clone(state.serverSettings);
      renderSettings(true);
    }
    if (tab === 'deps') renderDeps(true);
    try { window.scrollTo({ top: 0, behavior: 'auto' }); } catch (e) { window.scrollTo(0, 0); }
  }
  function scrollToRuns() {
    var el = byId('runs-section');
    if (el && typeof el.scrollIntoView === 'function') {
      try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { el.scrollIntoView(); }
    }
  }

  /* ------------------------------------------------------------------ *
   * 设置页
   * ------------------------------------------------------------------ */
  function depsChecks() { return state.deps && Array.isArray(state.deps.checks) ? state.deps.checks : []; }
  function depDesc(key, item) {
    if (DEP_DESC[key]) return DEP_DESC[key];
    return str(item && item.desc);
  }

  function depsPanelHTML() {
    var d = state.deps;
    var env = normEnvSetup(state.envSetup || {});
    var envBusy = envIsBusy(env);
    var checks = depsChecks();
    var hasResult = !!d && checks.length > 0;
    var allOk = hasResult && (typeof d.allOk === 'boolean' ? d.allOk : checks.every(function (c) { return c.ok; }));
    var failedCount = checks.filter(function (c) { return !c.ok; }).length;
    var checkedAt = d && d.checkedAt ? fmtTime(d.checkedAt) : '';
    var busy = state.configuring || state.checkingDeps || envBusy;
    var sumClass = hasResult ? (allOk ? 'is-ok' : 'is-fail') : 'is-idle';
    var sumIco = hasResult ? (allOk ? 'checkCircle' : 'alertCircle') : 'plug';
    var sumTitle = hasResult ? (allOk ? '环境已就绪' : '还有 ' + failedCount + ' 项需要处理') : (d ? '未获取到检测项' : '尚未检测环境');
    var sumSub = envBusy ? (env.step || '正在自动检测并配置…') : (checkedAt ? '最近检测：' + checkedAt : (hasResult ? '检测完成' : '点击「重新检测」检查本机依赖是否齐备'));
    var html = '<div class="deps-panel">' +
      '<div class="deps-head">' +
        '<div class="deps-sum ' + sumClass + '">' +
          '<span class="deps-sum-ico">' + icon(sumIco) + '</span>' +
          '<div><b>' + sumTitle + '</b><small>' + esc(sumSub) + '</small></div>' +
        '</div>' +
        '<div class="deps-actions">' +
          '<button type="button" class="btn btn-soft btn-sm" data-action="deps-recheck"' + (busy ? ' disabled' : '') + '>' + (state.checkingDeps ? '<span class="spinner spinner-sm"></span>检测中…' : icon('refresh') + '重新检测') + '</button>' +
          '<button type="button" class="btn btn-primary btn-sm" data-action="deps-configure"' + (busy || state.saving ? ' disabled' : '') + ' title="自动检测并补齐缺失依赖，可能需要几分钟">' + (busy ? '<span class="spinner spinner-sm"></span>' + esc(env.step || '自动配置中…') : icon('tool') + '自动检查并配置') + '</button>' +
        '</div>' +
      '</div>';
    if (envBusy || state.configuring) {
      html += '<div class="deps-busy" role="status"><span class="spinner"></span><div><b>' + (env.auto ? '正在自动检测并配置本机环境…' : '正在检查并配置本机环境…') + '</b><small>' + esc(env.step || '准备中…') + ' · ' + env.progress + '%<br>无需手动操作；安装依赖可能需要几分钟，请保持页面打开。完成后这里会自动刷新并显示结果。</small><div class="deps-progress" aria-hidden="true"><i style="width:' + env.progress + '%"></i></div></div></div>';
    }
    if (state.depsError) {
      html += '<div class="inline-alert" role="alert">' + icon('alertCircle') + '<span>' + esc(state.depsError) + '</span></div>';
    }
    var logText = state.configureLog || (env.log || []).join('\n');
    if (logText) {
      html += '<details class="deps-log"' + (envBusy ? ' open' : '') + '><summary>' + icon('fileText') + '查看自动配置日志（' + logText.split('\n').length + ' 行）</summary><pre>' + esc(logText) + '</pre></details>';
    }
    if (hasResult) {
      html += '<div class="dep-grid">' + checks.map(function (c) {
        return '<div class="dep-item ' + (c.ok ? 'is-ok' : 'is-fail') + '">' +
          '<span class="status-dot ' + (c.ok ? 'is-ok' : 'is-fail') + '" aria-hidden="true"></span>' +
          '<div class="dep-body">' +
            '<div class="dep-name">' + esc(c.label || c.key || '检查项') + '<span class="dep-badge ' + (c.ok ? 'ok' : 'fail') + '">' + (c.ok ? '就绪' : '未就绪') + '</span></div>' +
            '<div class="dep-desc">' + esc(depDesc(c.key, c)) + '</div>' +
            (c.detail ? '<div class="dep-detail">' + esc(c.detail) + '</div>' : '') +
          '</div>' +
        '</div>';
      }).join('') + '</div>';
    } else if (!state.checkingDeps && !state.configuring) {
      html += '<div class="dep-grid">' + DEP_ORDER.map(function (k) {
        return '<div class="dep-item is-unknown">' +
          '<span class="status-dot" aria-hidden="true"></span>' +
          '<div class="dep-body">' +
            '<div class="dep-name">' + esc(DEP_LABELS[k]) + '<span class="dep-badge unknown">待检测</span></div>' +
            '<div class="dep-desc">' + esc(DEP_DESC[k]) + '</div>' +
          '</div>' +
        '</div>';
      }).join('') + '</div>';
    }
    html += '<p class="deps-foot">首次启动会在后台自动检测并配置：Node/npm、weflow-cli、解密与渲染依赖、浏览器，以及必要的微信初始化。之后可随时点「自动检查并配置」补齐缺口；已有微信配置不会被覆盖。若某项仍显示未就绪，请按明细提示处理（例如微信未登录或系统拒绝了授权）。</p>' +
    '</div>';
    return html;
  }

  function qcResultBlockHTML(qc, when, who) {
    if (!qc) return '';
    var checks = qcChecks(qc);
    var ok = qcIsOk(qc, checks);
    var failed = checks.filter(function (c) { return !c.ok; });
    var skipped = checks.filter(function (c) { return c.skipped && c.ok; });
    var head = '<div class="qc-head"><div class="qc-verdict">' +
      '<span class="qc-verdict-ico">' + icon(ok ? 'shieldCheck' : 'alertCircle') + '</span>' +
      '<div><b>' + (ok ? ('质检通过' + (skipped.length ? ' · ' + skipped.length + ' 项按设置跳过' : '')) : '质检有 ' + (failed.length || checks.length) + ' 项提示') + '</b><small>' + esc((who || '') + (when ? ' · ' + when : '')) + '</small></div>' +
    '</div></div>';
    var list;
    if (checks.length) {
      list = '<ul class="qc-list">' + checks.map(function (c) {
        var st = c.skipped ? 'is-ok is-skipped' : (c.ok ? 'is-ok' : 'is-fail');
        return '<li class="qc-item ' + st + '">' +
          '<span class="qc-ico">' + icon(c.skipped ? 'info' : (c.ok ? 'checkCircle' : 'alertCircle')) + '</span>' +
          '<div class="qc-body"><b>' + esc(str(c.label || c.key || '质检项')) + '</b>' + (c.detail ? '<span class="qc-detail">' + esc(c.detail) + '</span>' : '') + '</div>' +
          '<span class="qc-badge' + (c.skipped ? ' is-skipped' : '') + '">' + (c.skipped ? '已跳过' : (c.ok ? '通过' : '需留意')) + '</span>' +
        '</li>';
      }).join('') + '</ul>';
    } else {
      list = '<div class="qc-empty"><span>质检未返回具体检查项。</span></div>';
    }
    return '<div class="qc-panel ' + (ok ? 'is-ok' : 'is-warn') + '">' + head + list + '</div>';
  }

  function latestQcRun() {
    for (var i = 0; i < state.runs.length; i++) {
      if (state.runs[i].report && state.runs[i].qc) return state.runs[i];
    }
    return null;
  }
  function latestQCPanelHTML() {
    var run = latestQcRun();
    if (!run) {
      return '<div class="qc-empty qc-empty-lg">' + icon('shieldCheck') + '<div><b>还没有质检结果</b><span>成功生成一份报告后，这里会显示最近一次报告的内容质检明细（乱码、代码字符残留、昵称合规）。</span></div></div>';
    }
    var when = fmtTime(run.finishedAt || run.createdAt);
    var who = '「' + (run.presetName || '分析任务') + '」' + (run.group ? ' · ' + run.group : '');
    return qcResultBlockHTML(run.qc, when, who);
  }

  function qcHistoryHTML() {
    var rows = state.runs.filter(function (r) { return r.qc; });
    if (!rows.length) return '<p class="muted-line">暂无报告质检记录。</p>';
    return '<div class="qc-hist">' + rows.map(function (r) {
      var checks = qcChecks(r.qc);
      var ok = qcIsOk(r.qc, checks);
      var failed = checks.filter(function (c) { return !c.ok; }).length;
      var hu = safeUrl(r.htmlUrl);
      return '<div class="qc-hist-row">' +
        '<span class="status-dot ' + (ok ? 'is-ok' : 'is-fail') + '" aria-hidden="true"></span>' +
        '<b>' + esc(r.presetName || '分析任务') + '</b>' +
        (r.group ? '<span class="dot-sep">·</span><span>' + esc(r.group) + '</span>' : '') +
        '<span class="dot-sep">·</span><span>' + esc(fmtTime(r.finishedAt || r.createdAt)) + '</span>' +
        '<span class="qc-badge ' + (ok ? 'is-ok' : 'is-fail') + '">' + (ok ? '质检通过' : failed + ' 项提示') + '</span>' +
        (hu ? '<a class="link-btn qc-hist-link" href="' + attr(hu) + '" target="_blank" rel="noopener">' + icon('doc') + '查看报告</a>' : '') +
      '</div>';
    }).join('') + '</div>';
  }

  function groupsHelperHTML() {
    var gs = state.groups;
    if (gs.status === 'loading') {
      return '<div class="inline-hint">' + icon('refresh') + '<span>正在读取群聊列表…</span></div>';
    }
    if (gs.status === 'error') {
      return '<div class="inline-hint warn">' + icon('alertCircle') + '<span>读取群聊失败：' + esc(gs.error || '未知错误') + '。不影响使用，新建预设时可以手动输入群名或群 ID。</span></div>';
    }
    if (gs.status !== 'ok') {
      return '<div class="inline-hint">' + icon('info') + '<span>尚未读取群聊列表。点击「刷新」从 weflow 读取；这里选中的群聊会在新建预设时自动预选。</span></div>';
    }
    if (!gs.list.length) {
      return '<div class="inline-hint">' + icon('info') + '<span>weflow 中没有读取到群聊。新建预设时可以直接手动输入群名或群 ID。</span></div>';
    }
    var opts = '<option value="">（不预选，打开新建预设时再选）</option>' + gs.list.map(function (g) {
      var v = groupValue(g);
      return '<option value="' + attr(v) + '"' + (state.uiPrefGroup === v ? ' selected' : '') + '>' + esc(groupLabel(g)) + '</option>';
    }).join('');
    return '<div class="helper-row"><select id="ui-group-select" class="select" aria-label="预选群聊"><option value="">（不预选，打开新建预设时再选）</option>' + gs.list.map(function (g) {
      var v = groupValue(g);
      return '<option value="' + attr(v) + '"' + (state.uiPrefGroup === v ? ' selected' : '') + '>' + esc(groupLabel(g)) + '</option>';
    }).join('') + '</select><span class="helper-count">共 ' + gs.list.length + ' 个群聊</span></div>';
  }
  function renderGroupsHelperSlot() {
    var el = byId('groups-helper-slot');
    if (el) el.innerHTML = groupsHelperHTML();
  }

  function modelEntryFor(provider, model) {
    var list = state.models.status === 'ok' ? state.models.list : [];
    for (var i = 0; i < list.length; i++) if (list[i].provider === provider && list[i].id === model) return list[i];
    return null;
  }
  function modelControlsHTML() {
    var s = state.settings;
    var m = state.models;
    var sel = (s.provider || DEFAULT_MODEL.provider) + '::' + (s.model || DEFAULT_MODEL.model);
    var html = '';
    if (m.status === 'error') {
      html += '<div class="field full"><label class="field-label">分析模型</label>' +
        '<div class="model-fallback">' +
          '<span class="model-fallback-ico">' + icon('cpu') + '</span>' +
          '<div class="model-fallback-text"><b>默认模型：deepseek-official / deepseek-flash</b><small>暂时无法读取可用模型列表，将使用默认模型。' + (m.error ? '（' + esc(m.error) + '）' : '') + '</small></div>' +
          '<button type="button" class="btn btn-ghost btn-sm" data-action="models-retry">' + icon('refresh') + '重试</button>' +
        '</div></div>';
    } else if (m.status !== 'ok') {
      html += '<div class="field full"><label class="field-label" for="model-select">分析模型</label><div class="model-row"><select id="model-select" class="select" disabled><option>正在读取可用模型…</option></select></div><p class="field-hint">正在向插件服务请求模型列表…</p></div>';
    } else {
      var current = modelEntryFor(s.provider, s.model);
      var groups = {}, order = [];
      m.list.forEach(function (it) {
        var k = it.provider;
        if (!groups[k]) { groups[k] = { name: it.providerName || k, items: [] }; order.push(k); }
        groups[k].items.push(it);
      });
      var opts = '';
      if (!current) {
        opts += '<option value="' + attr(sel) + '" selected>当前设置：' + esc(s.provider || DEFAULT_MODEL.provider) + ' / ' + esc(s.model || DEFAULT_MODEL.model) + '（不在可用列表）</option>';
      }
      order.forEach(function (k) {
        opts += '<optgroup label="' + attr(groups[k].name) + '">' + groups[k].items.map(function (it) {
          var v = it.provider + '::' + it.id;
          var label = it.name && it.name !== it.id ? it.name + '（' + it.id + '）' : it.id;
          return '<option value="' + attr(v) + '"' + (v === sel ? ' selected' : '') + '>' + esc(label) + '</option>';
        }).join('') + '</optgroup>';
      });
      var desc = current ? (current.description || '') : '';
      html += '<div class="field full"><div class="field-label-row"><label class="field-label" for="model-select">分析模型</label><button type="button" class="link-btn" data-action="models-retry">' + icon('refresh') + '刷新列表</button></div>' +
        '<div class="model-row"><select id="model-select" class="select">' + opts + '</select><span class="model-id">' + esc(s.provider || '') + ' / ' + esc(s.model || '') + '</span></div>' +
        (desc ? '<p class="field-hint">' + esc(desc) + '</p>' : '<p class="field-hint">模型列表来自插件服务；切换后记得保存设置。</p>') +
      '</div>';
    }
    var curEntry = modelEntryFor(s.provider, s.model);
    var thinkLocked = state.models.status === 'ok' && curEntry && curEntry.canDisableThinking === false;
    var thinkOn = thinkLocked ? false : !!s.thinking;
    html += '<div class="toggle-row"><div class="toggle-text"><b>思考模式' + (thinkLocked ? '<span class="small-tag">当前模型不支持关闭</span>' : '') + '</b><span>' + (thinkLocked ? '所选模型始终使用默认思考行为，无法在此关闭。' : '开启后模型会先推理再作答，质量可能更好但耗时更长；不需要时保持关闭即可。') + '</span></div>' +
      '<button type="button" class="switch' + (thinkOn ? ' is-on' : '') + '" role="switch" aria-checked="' + (thinkOn ? 'true' : 'false') + '" aria-label="思考模式" data-action="toggle-setting" data-key="thinking"' + (thinkLocked ? ' disabled aria-disabled="true" title="当前模型不支持关闭思考"' : '') + '><span class="switch-track"><span class="switch-thumb"></span></span></button></div>';
    return html;
  }
  function renderModelsSlot() {
    var el = byId('models-slot');
    if (el) el.innerHTML = modelControlsHTML();
  }

  function overrideRowsHTML(list) {
    if (!list.length) return '<div class="map-empty">还没有手动映射规则。自动映射由数据层在工作区生成；如果你希望额外把某个备注名或片段替换成指定昵称，点下方按钮添加。</div>';
    var rows = '<div class="map-head"><span>备注名 / 可识别片段</span><span></span><span>合规展示昵称</span><span></span></div>';
    list.forEach(function (o, i) {
      rows += '<div class="map-row">' +
        '<input class="input" type="text" data-override="from" data-idx="' + i + '" value="' + attr(o.from || '') + '" placeholder="例如：王总" aria-label="备注名或可识别片段（第 ' + (i + 1) + ' 条）" autocomplete="off" spellcheck="false">' +
        '<span class="map-arrow" aria-hidden="true">' + icon('arrowRight') + '</span>' +
        '<input class="input" type="text" data-override="to" data-idx="' + i + '" value="' + attr(o.to || '') + '" placeholder="例如：群友·阿哲" aria-label="合规展示昵称（第 ' + (i + 1) + ' 条）" autocomplete="off" spellcheck="false">' +
        '<button type="button" class="icon-btn icon-btn-danger" data-action="del-override" data-idx="' + i + '" title="删除此映射" aria-label="删除第 ' + (i + 1) + ' 条映射">' + icon('trash') + '</button>' +
      '</div>';
    });
    return rows;
  }
  function overridesListHTML() {
    return overrideRowsHTML(Array.isArray(state.settings.remarkOverrides) ? state.settings.remarkOverrides : []);
  }
  function renderOverridesList() {
    var el = byId('override-list');
    if (el) el.innerHTML = overridesListHTML();
  }

  function textFieldHTML(key, label, opts) {
    opts = opts || {};
    var v = opts.value !== undefined ? opts.value : state.settings[key];
    if (v === undefined || v === null) v = '';
    var cls = 'input' + (opts.mono ? ' input-mono' : '') + (opts.num ? ' input-num' : '');
    var extra = '';
    if (opts.readonly) extra += ' readonly';
    else if (key) extra += ' data-setting="' + key + '"';
    if (opts.min !== undefined) extra += ' min="' + opts.min + '"';
    if (opts.max !== undefined) extra += ' max="' + opts.max + '"';
    if (opts.step !== undefined) extra += ' step="' + opts.step + '"';
    var id = 'set-' + (opts.id || key || ('ro' + Math.abs(hashCode(label))));
    var tag = opts.locked ? '<span class="lock-tag">' + icon('lock') + '只读</span>' : (opts.optional ? '<span class="opt-tag">可选</span>' : '');
    var input = opts.affix
      ? '<div class="input-affix"><input id="' + attr(id) + '" class="' + cls + '" type="' + (opts.type || 'text') + '" value="' + attr(v) + '" placeholder="' + attr(opts.placeholder || '') + '"' + extra + ' autocomplete="off" spellcheck="false"><span class="affix">' + esc(opts.affix) + '</span></div>'
      : '<input id="' + attr(id) + '" class="' + cls + '" type="' + (opts.type || 'text') + '" value="' + attr(v) + '" placeholder="' + attr(opts.placeholder || '') + '"' + extra + ' autocomplete="off" spellcheck="false">';
    return '<div class="field' + (opts.full ? ' full' : '') + '">' +
      '<label class="field-label" for="' + attr(id) + '">' + esc(label) + tag + '</label>' +
      input +
      (opts.hint ? '<p class="field-hint">' + esc(opts.hint) + '</p>' : '') +
    '</div>';
  }
  function hashCode(s) { s = str(s); var h = 0; for (var i = 0; i < s.length; i++) { h = ((h << 5) - h) + s.charCodeAt(i); h |= 0; } return h; }

  function outputChecksHTML(s) {
    return '<div class="check-cards">' +
      '<label class="check-card' + (s.outputHtml ? ' is-checked' : '') + '"><input type="checkbox" data-setting="outputHtml"' + (s.outputHtml ? ' checked' : '') + '><span class="check-box">' + icon('check') + '</span><span class="check-text"><b>HTML 单文件报告</b><small>可离线打开、适合存档与分享，也方便二次编辑。</small></span></label>' +
      '<label class="check-card' + (s.outputPng ? ' is-checked' : '') + '"><input type="checkbox" data-setting="outputPng"' + (s.outputPng ? ' checked' : '') + '><span class="check-box">' + icon('check') + '</span><span class="check-text"><b>PNG 长图</b><small>整份报告拼成一张长图，适合发到手机或群里。</small></span></label>' +
    '</div>';
  }

  function toggleRowHTML(key, title, desc, opts) {
    opts = opts || {};
    /* 群昵称优先与命名合规扫描都是强制项：始终开启，不提供关闭入口 */
    var locked = key === 'preferGroupNick' || key === 'scanNickCompliance';
    var on = locked ? true : !!state.settings[key];
    return '<div class="toggle-row"><div class="toggle-text"><b>' + esc(title) + (locked ? '<span class="small-tag tag-locked">' + icon('lock') + '始终开启</span>' : (opts.tag || '')) + '</b><span>' + desc + '</span></div>' +
      '<button type="button" class="switch' + (on ? ' is-on' : '') + (locked ? ' is-locked' : '') + '" role="switch" aria-checked="' + (on ? 'true' : 'false') + '" aria-label="' + attr(title) + '" data-action="toggle-setting" data-key="' + key + '"' + (locked ? ' disabled aria-disabled="true" title="' + (key === 'preferGroupNick' ? '群昵称优先始终开启，无法关闭' : '命名合规检查为内置强制校验，始终开启，无法关闭') + '"' : '') + '><span class="switch-track"><span class="switch-thumb"></span></span></button></div>';
  }

  function dataPanelHTML(s) {
    return '<section class="panel" id="set-panel-data">' +
      '<div class="panel-head"><span class="panel-ico">' + icon('database') + '</span><div><h2 class="panel-title">数据源与运行环境</h2><p class="panel-desc">告诉插件去哪里找微信数据与运行环境。路径留空时使用自动检测到的默认值；修改后记得保存。</p></div></div>' +
      '<div class="panel-body">' +
        '<div class="form-grid">' +
          '<div class="field full">' +
            '<label class="field-label" for="set-wechat-dir">微信数据目录<span class="lock-tag">' + icon('lock') + '只读</span></label>' +
            '<input id="set-wechat-dir" class="input input-mono" type="text" readonly value="' + attr(state.rawWechatDir || '') + '" placeholder="由 weflow 配置自动读取（在 weflow 中调整）">' +
            '<p class="field-hint">只读展示，来自 weflow 本机配置。如需更换数据目录，请在 weflow 配置中修改。</p>' +
          '</div>' +
          textFieldHTML('weflowCliPath', 'weflow-cli 路径', { full: true, mono: true, optional: true, placeholder: '留空自动检测，例如 C:\\Users\\你\\AppData\\Roaming\\npm\\node_modules\\weflow-cli\\cli.cjs', hint: '指向 weflow-cli 的 cli.cjs 或可执行入口；留空时自动检测默认安装位置。' }) +
          textFieldHTML('venvPythonPath', 'weflow venv Python 路径', { mono: true, optional: true, placeholder: '留空自动检测', hint: '装有 sqlcipher3 与 cryptography 的 Python 解释器。' }) +
          textFieldHTML('renderPythonPath', '渲染 Python 路径', { mono: true, optional: true, placeholder: '留空自动检测', hint: '装有 Playwright 的 Python 解释器，用于把报告渲染成长图。' }) +
          textFieldHTML('weflowConfigPath', 'weflow 配置目录 / 文件（手动覆盖）', { full: true, mono: true, optional: true, placeholder: '留空读取默认位置的 weflow 配置', hint: '仅在自动检测不到 weflow 配置时手动覆盖；一般留空即可。' }) +
          '<div class="field full">' +
            '<div class="field-label-row"><label class="field-label" for="ui-group-select">群聊列表</label><button type="button" class="link-btn" data-action="settings-groups-refresh">' + icon('refresh') + '刷新群聊</button></div>' +
            '<div id="groups-helper-slot">' + groupsHelperHTML() + '</div>' +
            '<p class="field-hint">列表来自本机 weflow；这里只用于新建预设时预选群聊，不会改变任何已有预设。</p>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</section>';
  }

  function depsSectionHTML() {
    return '<section class="panel" id="set-panel-deps">' +
    '<div class="panel-head"><span class="panel-ico">' + icon('plug') + '</span><div><h2 class="panel-title">依赖状态</h2><p class="panel-desc">首次启动会在后台自动检测并配置运行环境，完成后自动刷新；之后可随时「自动检查并配置」补齐缺失项，或单独重新检测。</p></div></div>' +
      '<div class="panel-body"><div id="deps-panel-slot">' + depsPanelHTML() + '</div></div>' +
    '</section>';
  }

  function privacyPanelHTML(s) {
    var list = Array.isArray(s.remarkOverrides) ? s.remarkOverrides : [];
    return '<section class="panel" id="set-panel-privacy">' +
      '<div class="panel-head"><span class="panel-ico panel-ico-green">' + icon('shieldCheck') + '</span><div><h2 class="panel-title">命名合规</h2><p class="panel-desc">报告与数据文件只使用群昵称 / 群内显示名，绝不输出备注名、实名或单位信息。</p></div></div>' +
      '<div class="panel-body">' +
        '<div class="compliance-card">' +
          '<div class="compliance-left">' +
            '<span class="compliance-ico">' + icon('shieldCheck') + '</span>' +
            '<div class="compliance-text"><b>命名合规：始终开启<span class="locked-badge">' + icon('lock') + '已锁定 · 不可关闭</span></b><span>备注名与可识别片段会在清洗阶段被替换为合规昵称，并由质检再次扫描。此保护始终生效。</span></div>' +
          '</div>' +
          '<span class="switch is-on is-locked" role="switch" aria-checked="true" aria-disabled="true" aria-label="命名合规始终开启" title="始终开启，不可关闭"><span class="switch-track"><span class="switch-thumb"></span></span></span>' +
        '</div>' +
        '<div class="toggle-list">' +
          toggleRowHTML('preferGroupNick', '优先使用群昵称', '群昵称优先于微信昵称，让报告里的称呼与群里看到的一致。为避免称呼混乱，此项始终开启、不可关闭。') +
        '</div>' +
        '<div class="field privacy-self">' +
          '<label class="field-label" for="set-selfLabel">「本人」显示文案<span class="opt-tag">留空自动</span></label>' +
          '<input id="set-selfLabel" class="input" type="text" data-setting="selfLabel" value="' + attr(s.selfLabel || '') + '" placeholder="留空：自动识别你的微信昵称" maxlength="12" autocomplete="off">' +
          '<p class="field-hint">报告里表示「你自己」的称呼。留空时引擎会从聊天记录自动识别你的微信昵称（优先群昵称，其次微信昵称），不接受实名或 wxid；只有自动识别失败时才显示「我」。填写后按你填的文案展示。</p>' +
        '</div>' +
        '<div class="map-block">' +
          '<div class="map-title-row"><div><b class="map-title">备注名 → 合规昵称 映射（手动覆盖）</b><p class="field-hint">自动映射由数据层在工作区生成并保存；这里可以补充或修改额外的替换规则，优先于自动映射。</p></div></div>' +
          '<div id="override-list" class="map-list">' + overridesListHTML() + '</div>' +
          '<button type="button" class="btn btn-soft btn-sm map-add" data-action="add-override">' + icon('plus') + '添加映射规则</button>' +
        '</div>' +
      '</div>' +
    '</section>';
  }

  function analysisPanelHTML(s) {
    return '<section class="panel" id="set-panel-analysis">' +
      '<div class="panel-head"><span class="panel-ico">' + icon('cpu') + '</span><div><h2 class="panel-title">分析参数</h2><p class="panel-desc">控制用哪个模型分析、分析力度与产出规模。默认值适合大多数群聊。</p></div></div>' +
      '<div class="panel-body">' +
        '<div id="models-slot">' + modelControlsHTML() + '</div>' +
        '<div class="form-grid num-grid">' +
          textFieldHTML('concurrency', '并发数', { type: 'number', num: true, min: 1, max: 8, step: 1, value: s.concurrency, hint: '同时向模型发起的请求数，1–8，默认 5。' }) +
        textFieldHTML('batchSize', '每批消息数', { type: 'number', num: true, min: 20, max: 1000, step: 1, value: s.batchSize, hint: '每批送去分析的消息条数，20–1000，默认 60；小于 20 会破坏上下文，不提供更小值。' }) +
          textFieldHTML('quoteTarget', '金句目标条数', { type: 'number', num: true, min: GOLD_QUOTE_MIN, max: GOLD_QUOTE_MAX, step: 1, value: s.quoteTarget, hint: '希望报告提炼的金句条数，3–10，默认 8；宁缺毋滥，只摘录真正值得记住的原话。' }) +
          textFieldHTML('threadTarget', '主线条数目标', { type: 'number', num: true, min: THREAD_MIN, max: THREAD_MAX, step: 1, value: s.threadTarget, hint: '希望报告梳理的讨论主线数，3–8，默认 6；只保留贯穿讨论的主要线索。' }) +
        '</div>' +
        '<div class="toggle-list analysis-toggles">' +
          toggleRowHTML('profilesEnabled', '逐人画像', '为每位活跃成员生成一张画像卡：一句话印象、角色、特质、表达风格、关注话题与代表原话。') +
          toggleRowHTML('groupEnabled', '群级深读', '提炼整群的核心综述、讨论主线、金句墙与群内互动动态。') +
        '</div>' +
      '</div>' +
    '</section>';
  }

  function outputPanelHTML(s) {
    return '<section class="panel" id="set-panel-output">' +
      '<div class="panel-head"><span class="panel-ico">' + icon('doc') + '</span><div><h2 class="panel-title">输出</h2><p class="panel-desc">全局输出选项；每个预设也可以单独指定输出格式，至少保留一种。</p></div></div>' +
      '<div class="panel-body">' +
        '<div class="form-grid">' +
          textFieldHTML('outputDir', '输出目录', { full: true, mono: true, optional: true, placeholder: '留空使用工作区内的 reports 文件夹', hint: '生成的报告保存位置；可填绝对路径或相对工作区的子目录。更改只影响之后新建的任务，历史报告仍按各自原位置打开和删除。' }) +
          '<div class="field full"><label class="field-label">默认输出格式<span class="opt-tag">至少一种</span></label>' + outputChecksHTML(s) + '<p class="field-hint">取消全部勾选会被自动阻止，保证每份报告至少有一种可查看的格式。</p></div>' +
        '</div>' +
      '</div>' +
    '</section>';
  }

  function qcPanelHTML(s) {
    return '<section class="panel" id="set-panel-qc">' +
      '<div class="panel-head"><span class="panel-ico">' + icon('search') + '</span><div><h2 class="panel-title">质检</h2><p class="panel-desc">生成后自动扫描报告内容，发现乱码、代码残留或不合规称呼时给出提示。</p></div></div>' +
      '<div class="panel-body">' +
        '<div class="toggle-list">' +
          toggleRowHTML('scanMojibake', '乱码扫描', '检查报告中是否残留不可读乱码、异常替换字符或损坏的编码片段。') +
          toggleRowHTML('scanCodeChars', '代码字符残留扫描', '检查是否泄漏 wxid、长串十六进制、Base64、URL 编码、XML 标签等原始代码痕迹。') +
          toggleRowHTML('scanNickCompliance', '命名合规扫描', '用禁词表复查报告是否出现备注名、实名或单位片段。命名合规是内置强制校验，始终开启、不可关闭。') +
        '</div>' +
        '<div class="qc-block">' +
          '<div class="qc-block-title">' + icon('shieldCheck') + '<span>最近一次质检结果</span></div>' +
          '<div id="qc-panel-slot">' + latestQCPanelHTML() + '</div>' +
        '</div>' +
      '</div>' +
    '</section>';
  }

  function saveBarHTML(s) {
    var dirty = !!state.settingsDirty, saving = !!state.saving;
    return '<div class="save-bar' + (dirty ? ' is-dirty' : '') + '">' +
      '<div class="save-info"><span class="save-dot" aria-hidden="true"></span><span class="save-text">' + (saving ? '正在保存设置…' : dirty ? '有未保存的更改' : '设置已保存') + '</span><span class="save-sub">' + (dirty ? '点击「保存设置」后写入插件配置，下次运行生效。' : '所有更改都已写入插件配置。') + '</span></div>' +
      '<div class="save-actions">' +
        '<button type="button" class="btn btn-ghost" data-action="settings-discard"' + (saving || !dirty ? ' disabled' : '') + '>撤销更改</button>' +
        '<button type="button" class="btn btn-primary" data-action="settings-save"' + (saving || !dirty ? ' disabled' : '') + '>' + (saving ? '<span class="spinner"></span>保存中…' : dirty ? icon('save') + '保存设置' : icon('check') + '已保存') + '</button>' +
      '</div>' +
    '</div>';
  }

  function settingsHTML() {
    var s = state.settings;
    var links = [
      ['data', 'database', '数据源'],
      ['deps', 'plug', '依赖状态'],
      ['privacy', 'shieldCheck', '命名合规'],
      ['analysis', 'cpu', '分析参数'],
      ['output', 'doc', '输出'],
      ['qc', 'search', '质检']
    ];
    var nav = links.map(function (l, i) {
      return '<a class="set-link' + (i === 0 ? ' is-active' : '') + '" href="#set-panel-' + l[0] + '">' + icon(l[1]) + '<span>' + l[2] + '</span></a>';
    }).join('');
    return '<div class="page-head">' +
        '<div><div class="page-kicker">SETTINGS</div><h1 class="page-title">设置</h1><p class="page-desc">配置数据源、本机依赖、命名合规与报告生成参数。修改后请点击页面底部「保存设置」。</p></div>' +
        '<div class="page-head-badge">' + icon('shield') + '<span>本地处理 · 不上传聊天内容</span></div>' +
      '</div>' +
      '<div class="set-layout">' +
        '<aside class="set-nav" aria-label="设置分区">' + nav + '</aside>' +
        '<div class="set-main">' +
          dataPanelHTML(s) + depsSectionHTML() + privacyPanelHTML(s) + analysisPanelHTML(s) + outputPanelHTML(s) + qcPanelHTML(s) +
          saveBarHTML(s) +
        '</div>' +
      '</div>';
  }
  function renderSettings(force) {
    var root = byId('settings-root');
    if (!root) return;
    var html = settingsHTML();
    if (force || sig.settings !== html) {
      root.innerHTML = html;
      sig.settings = html;
      sig.depsSlot = depsPanelHTML();
      sig.qcSlot = latestQCPanelHTML();
    }
    syncDirtyUI();
    renderDeps(false);
  }
  function syncDirtyUI() {
    var bar = $('.save-bar');
    if (!bar) return;
    var dirty = !!state.settingsDirty, saving = !!state.saving;
    bar.classList.toggle('is-dirty', dirty);
    var txt = $('.save-text', bar);
    if (txt) txt.textContent = saving ? '正在保存设置…' : dirty ? '有未保存的更改' : '设置已保存';
    var sub = $('.save-sub', bar);
    if (sub) sub.textContent = dirty ? '点击「保存设置」后写入插件配置，下次运行生效。' : '所有更改都已写入插件配置。';
    var discardBtn = $('[data-action="settings-discard"]', bar);
    var saveBtn = $('[data-action="settings-save"]', bar);
    if (discardBtn) discardBtn.disabled = saving || !dirty;
    if (saveBtn) {
      saveBtn.disabled = saving || !dirty;
      saveBtn.innerHTML = saving ? '<span class="spinner"></span>保存中…' : dirty ? icon('save') + '保存设置' : icon('check') + '已保存';
    }
  }
  function markSettingsDirty() {
    if (!state.settingsDirty) state.settingsDirty = true;
    syncDirtyUI();
  }

  function renderDeps(force) {
    var main = byId('deps-root');
    if (main) {
      var html = depsPageHTML();
      if (force || sig.depsPage !== html) { main.innerHTML = html; sig.depsPage = html; }
    }
    var slot = byId('deps-panel-slot');
    if (slot) {
      var dh = depsPanelHTML();
      if (force || sig.depsSlot !== dh) { slot.innerHTML = dh; sig.depsSlot = dh; }
    }
    var qslot = byId('qc-panel-slot');
    if (qslot) {
      var qh = latestQCPanelHTML();
      if (force || sig.qcSlot !== qh) { qslot.innerHTML = qh; sig.qcSlot = qh; }
    }
  }
  function depsPageHTML() {
    return '<div class="page-head">' +
    '<div><div class="page-kicker">HEALTH &amp; QUALITY</div><h1 class="page-title">依赖与质检</h1><p class="page-desc">自动检测并配置本机运行环境，查看每份报告的内容质检结果，确保产出干净、合规、可读。</p></div>' +
        '<div class="page-head-badge">' + icon('shieldCheck') + '<span>命名合规始终开启</span></div>' +
      '</div>' +
      '<div class="deps-layout">' +
        '<section class="panel"><div class="panel-head"><span class="panel-ico">' + icon('plug') + '</span><div><h2 class="panel-title">本机环境依赖</h2><p class="panel-desc">weflow-cli、解密与渲染依赖、微信配置与联系人数据库的可用性。</p></div></div><div class="panel-body">' + depsPanelHTML() + '</div></section>' +
        '<section class="panel"><div class="panel-head"><span class="panel-ico">' + icon('shieldCheck') + '</span><div><h2 class="panel-title">最近一次质检结果</h2><p class="panel-desc">取最近一份成功生成报告的质检明细；在「设置 → 质检」中可开关具体扫描项。</p></div></div><div class="panel-body">' + latestQCPanelHTML() + '</div></section>' +
        '<section class="panel"><div class="panel-head"><span class="panel-ico">' + icon('list') + '</span><div><h2 class="panel-title">各次报告的质检记录</h2><p class="panel-desc">按任务列出质检结论，点击可查看对应报告。</p></div></div><div class="panel-body">' + qcHistoryHTML() + '</div></section>' +
      '</div>';
  }

  /* ------------------------------------------------------------------ *
   * 预设编辑器（模态）
   * ------------------------------------------------------------------ */
  function cloneDefaultModules() {
    return DEFAULT_MODULES.map(function (m) { return { key: m.key, label: m.label, requirement: m.requirement, enabled: m.enabled }; });
  }
  function blankPresetForNew() {
    return { name: '', role: '', purpose: '', adviceFocus: '', description: '', templateId: '', templateName: '', templateChoice: '', group: { id: '', name: '' }, timeRange: 'last7d', lastNDays: 7, from: '', to: '', style: 'neutral', modules: cloneDefaultModules(), outputs: newPresetOutputs() };
  }
  /* 模板模块 → 编辑器模块：完整保留 key/label/requirement/enabled，避免丢失身份后宿主重建为 module-N。 */
  function templateModulesForEditor(list, prefix) {
    var seen = {};
    return (Array.isArray(list) ? list : []).map(function (m, i) {
      var base = str(m && m.key) || ((prefix || 'module') + '-m' + (i + 1));
      var key = base;
      if (seen[key]) key = base + '-' + (i + 1);
      seen[key] = true;
      return {
        key: key,
        label: str(m && m.label),
        requirement: str(m && m.requirement),
        enabled: !m || m.enabled !== false
      };
    });
  }
  function validStyleValue(v) {
    return STYLE_OPTIONS.some(function (o) { return o.value === v; }) ? v : 'neutral';
  }
  /* 把模板（或已有预设）的「意图三要素 + 模块 + 时间/风格/输出」一次性写入编辑器。
   * 切换模板时必须整体覆盖，不能与上一份模板的字段拼接，否则卡片意图与设置内容会错位。 */
  function applyTemplateToEditor(ed, src, opts) {
    opts = opts || {};
    var tplKey = str(opts.templateId !== undefined ? opts.templateId : src.templateId);
    var tplName = str(opts.templateName !== undefined ? opts.templateName : (src.templateName || src.name));
    ed.templateId = tplKey;
    ed.templateName = tplName;
    ed.templateChoice = str(opts.choice);
    ed.name = str(src.name);
    ed.role = str(src.role);
    ed.purpose = str(src.purpose);
    ed.adviceFocus = str(src.adviceFocus);
    ed.description = str(src.description !== undefined ? src.description : src.desc);
    ed.style = validStyleValue(str(src.style));
    ed.timeRange = MODE_ALIAS[src.timeRange] || 'last7d';
    if (ed.timeRange === 'last7d') ed.lastNDays = '7';
    else if (ed.timeRange === 'last14d') ed.lastNDays = '14';
    else if (ed.timeRange === 'last30d') ed.lastNDays = '30';
    else if (ed.timeRange === 'lastN') ed.lastNDays = String(clampInt(src.lastNDays, 1, 3650, 7));
    ed.from = str(src.from);
    ed.to = str(src.to);
    var outs = src.outputs && typeof src.outputs === 'object' ? src.outputs : {};
    var inherited = newPresetOutputs();
    var oh = outs.html !== undefined ? !!outs.html : (src.outputHtml !== undefined ? !!src.outputHtml : inherited.html);
    var op = outs.png !== undefined ? !!outs.png : (src.outputPng !== undefined ? !!src.outputPng : inherited.png);
    if (!oh && !op) oh = true;
    ed.outputHtml = oh; ed.outputPng = op;
    ed.modules = templateModulesForEditor(src.modules, tplKey || 'module');
    ed.touched = true; ed.error = '';
  }
  function groupLabel(g) {
    var s = g.name || g.id || '未命名群聊';
    if (g.memberCount !== null && g.memberCount !== undefined) s += ' · ' + g.memberCount + ' 人';
    if (g.id && g.name && g.id !== g.name) s += '  ·  ' + g.id;
    return s;
  }
  function groupValue(g) { return g.id ? g.id : ('name:' + g.name); }
  function findGroupByValue(v) {
    var list = state.groups.status === 'ok' ? state.groups.list : [];
    for (var i = 0; i < list.length; i++) {
      if (groupValue(list[i]) === v) return list[i];
    }
    if (v && v.indexOf('name:') === 0) {
      var nm = v.slice(5);
      for (var j = 0; j < list.length; j++) if (list[j].name === nm) return list[j];
    }
    return null;
  }
  function findGroupInEditorList() {
    var ed = state.editor;
    var list = state.groups.status === 'ok' ? state.groups.list : [];
    var gid = str(ed.groupId).trim(), gname = str(ed.groupName).trim();
    for (var i = 0; i < list.length; i++) {
      var g = list[i];
      if (gid && g.id && g.id === gid) return g;
    }
    for (var j = 0; j < list.length; j++) {
      var h = list[j];
      if (gname && h.name && h.name === gname) return h;
    }
    return null;
  }

  function openEditor(preset, mode) {
    var p = preset && typeof preset === 'object' ? preset : blankPresetForNew();
    var ed = blankEditor();
    var isEdit = mode === 'edit' && p.id;
    ed.open = true;
    ed.mode = isEdit ? 'edit' : (mode === 'duplicate' ? 'duplicate' : 'new');
    ed.id = isEdit ? String(p.id) : null;
    ed.name = mode === 'duplicate' ? (str(p.name) + ' · 副本') : str(p.name);
    ed.role = str(p.role);
    ed.purpose = str(p.purpose);
    ed.adviceFocus = str(p.adviceFocus);
    ed.description = str(p.description);
    ed.templateId = str(p.templateId);
    ed.templateName = str(p.templateName);
    ed.templateChoice = p.templateChoice ? String(p.templateChoice) : (ed.templateId === 'generated' ? 'generated' : (ed.templateId ? 'builtin:' + ed.templateId : ''));
    ed.groupName = str(p.group && p.group.name);
    ed.groupId = str(p.group && p.group.id);
    ed.timeRange = MODE_ALIAS[p.timeRange] || 'all';
    ed.lastNDays = String(clampInt(p.lastNDays, 1, 3650, 7));
    ed.from = str(p.from); ed.to = str(p.to);
    ed.style = pickStr(p.style, 'neutral', 'neutral') || 'neutral';
    var mods = Array.isArray(p.modules) ? p.modules : [];
    if (!mods.length && (ed.mode === 'new') && !p._fromTemplate) {
      ed.modules = [{ label: '', requirement: '', enabled: true }];
    } else {
      /* 新建、复制、编辑都保留模块 key；只有真正从零手写、旧数据缺失 key 时才补稳定编号。 */
      ed.modules = templateModulesForEditor(mods, ed.templateId || 'module');
      if (!ed.modules.length && ed.mode !== 'edit') ed.modules = [{ label: '', requirement: '', enabled: true }];
    }
    var outs = p.outputs && typeof p.outputs === 'object' ? p.outputs : {};
    ed.outputHtml = outs.html !== false;
    ed.outputPng = outs.png !== false;
    if (!ed.outputHtml && !ed.outputPng) ed.outputHtml = true;
    ed.returnFocus = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
    ed.groupMode = 'list';
    state.editor = ed;

    /* 新建时预选设置页里挑好的群聊 */
    if (ed.mode === 'new' && !ed.groupId && !ed.groupName && state.uiPrefGroup && state.groups.status === 'ok') {
      var pref = findGroupByValue(state.uiPrefGroup);
      if (pref) { ed.groupId = pref.id || ''; ed.groupName = pref.name || ''; }
    }
    /* 初始群选择模式 */
    var gs = state.groups;
    if (gs.status === 'error') ed.groupMode = 'manual';
    else if (gs.status === 'ok') {
      if (!gs.list.length) ed.groupMode = 'manual';
      else if ((ed.groupName || ed.groupId) && !findGroupInEditorList()) ed.groupMode = 'manual';
    } else {
      ed.groupMode = 'list';
    }
    document.documentElement.classList.add('modal-open');
    renderModal(true);
    if (gs.status === 'idle') loadGroups();
    focusLater('#ed-name', ed.mode !== 'new');
  }

  function openQuickTemplate(kind) {
    var t = templateById(kind);
    if (!t) return;
    var p = blankPresetForNew();
    applyTemplateToEditor(p, t, { templateId: kind, templateName: t.name, choice: 'builtin:' + kind });
    p._fromTemplate = true;
    openEditor(p, 'new');
  }

  /* 从模板创建：内置模板优先，其后列出已有预设；仅新建态可用。
     选中后把模板/预设的模块与口径填入编辑器，用户仍可继续修改后再保存。 */
  function templateChoicesHTML() {
    var choices = [{ value: '', label: '不使用模板（从空白开始）' }];
    getTemplates().forEach(function (item) {
      var t = item.tpl;
      choices.push({ value: 'builtin:' + item.key, label: '内置 · ' + (t.name || item.key) });
    });
    for (var i = 0; i < state.presets.length; i++) {
      var p = state.presets[i];
      choices.push({ value: 'preset:' + p.id, label: '我的预设 · ' + (str(p.name) || '未命名预设') });
    }
    var cur = state.editor.templateChoice || '';
    if (cur && !choices.some(function (c) { return c.value === cur; })) {
      var fallbackName = state.editor.templateName || state.editor.templateId || '自定义模板';
      choices.push({ value: cur, label: (cur === 'generated' ? 'AI 生成模板 · ' : '来源模板 · ') + fallbackName });
    }
    return choices.map(function (c) {
      return '<option value="' + attr(c.value) + '"' + (state.editor.templateChoice === c.value ? ' selected' : '') + '>' + esc(c.label) + '</option>';
    }).join('');
  }

  function applyTemplateChoice(value) {
    var ed = state.editor;
    if (!ed || !ed.open || ed.mode === 'edit') return;
    ed.templateChoice = value || '';
    if (!value) {
      /* 明确选择「不使用模板」：整体回到空白名称/角色/目的/风格 + 新版默认专题，避免残留上一份模板。 */
      ed.name = ''; ed.role = ''; ed.purpose = ''; ed.adviceFocus = ''; ed.description = '';
      ed.templateId = ''; ed.templateName = '';
      ed.timeRange = 'last7d'; ed.lastNDays = '7'; ed.from = ''; ed.to = '';
      ed.style = 'neutral';
      var noTplOut = newPresetOutputs();
      ed.outputHtml = noTplOut.html; ed.outputPng = noTplOut.png;
      ed.modules = cloneDefaultModules();
      ed.touched = true; ed.error = '';
      renderModal(true);
      toast('已切换为空白预设（保留默认专题结构，可自由修改）。', 'info');
      return;
    }
    var src = null;
    var opts = { choice: value };
    if (value.indexOf('builtin:') === 0) {
      var key = value.slice(8);
      var t = templateById(key);
      if (t) { src = t; opts.templateId = key; opts.templateName = t.name; }
    } else if (value.indexOf('preset:') === 0) {
      var p = findPreset(value.slice(7));
      if (p) {
        src = p;
        opts.templateId = p.templateId || '';
        opts.templateName = p.templateName || p.name || '';
      }
    }
    if (!src) return;
    applyTemplateToEditor(ed, src, opts);
    if (!ed.modules.length) ed.modules = cloneDefaultModules();
    renderModal(true);
    toast('已套用模板：名称、适用角色、报告目的、风格、时间范围全部分析专题已同步，可继续修改后保存。', 'ok', 5000);
  }

  function requestCloseEditor() {
    var ed = state.editor;
    if (!ed.open || ed.saving) return;
    if (ed.touched) {
      state.confirm = {
        title: '放弃未保存的修改？', text: '当前预设的编辑内容还没有保存，关闭后本次修改将丢失。', confirmLabel: '放弃修改', cancelLabel: '继续编辑', danger: true, busy: false,
        onConfirm: function () { closeEditor(true); return true; }
      };
      renderConfirm(true);
      focusLater('[data-action="confirm-cancel"]');
      return;
    }
    closeEditor(true);
  }
  function closeEditor(force) {
    var ed = state.editor;
    if (ed.saving) return;
    ed.open = false; ed.saving = false; ed.error = '';
    renderModal(true);
    document.documentElement.classList.remove('modal-open');
    var ret = ed.returnFocus;
    ed.returnFocus = null;
    if (ret && typeof ret.focus === 'function') { try { ret.focus(); } catch (e) { /* ignore */ } }
  }

  function editorModulesHTML() {
    var ed = state.editor;
    var mods = ed.modules || [];
    if (!mods.length) {
      return '<div class="mod-empty">' + icon('layers') + '<span>还没有分析专题。添加一个专题（例如「共识与分歧」「可执行的下一步」），每个启用的专题会生成带原文依据的发现；不添加则只生成基础数据报告。</span></div>';
    }
    return mods.map(function (m, i) {
      var enabled = m.enabled !== false;
      var last = i === mods.length - 1;
      return '<div class="mod-row' + (enabled ? '' : ' is-off') + '" data-mod-idx="' + i + '">' +
        '<div class="mod-top">' +
          '<span class="mod-idx" aria-hidden="true">' + pad2(i + 1) + '</span>' +
          '<input class="input mod-label" type="text" data-mod="label" value="' + attr(m.label || '') + '" placeholder="专题名称，例如：可执行的下一步" maxlength="40" autocomplete="off" aria-label="第 ' + (i + 1) + ' 个分析专题的名称">' +
          '<div class="mod-ops">' +
            '<button type="button" class="icon-btn" data-action="move-module" data-idx="' + i + '" data-dir="-1"' + (i === 0 ? ' disabled' : '') + ' title="上移" aria-label="上移第 ' + (i + 1) + ' 个分析专题">' + icon('arrowUp') + '</button>' +
            '<button type="button" class="icon-btn" data-action="move-module" data-idx="' + i + '" data-dir="1"' + (last ? ' disabled' : '') + ' title="下移" aria-label="下移第 ' + (i + 1) + ' 个分析专题">' + icon('arrowDown') + '</button>' +
            '<button type="button" class="icon-btn icon-btn-danger" data-action="del-module" data-idx="' + i + '" title="删除该分析专题" aria-label="删除第 ' + (i + 1) + ' 个分析专题">' + icon('trash') + '</button>' +
          '</div>' +
        '</div>' +
        '<textarea class="textarea mod-req" data-mod="requirement" rows="2" placeholder="专题要求：要回答的问题、必须引用的证据、可执行的输出…" aria-label="第 ' + (i + 1) + ' 个分析专题的要求">' + esc(m.requirement || '') + '</textarea>' +
        '<div class="mod-bottom">' +
          '<button type="button" class="switch' + (enabled ? ' is-on' : '') + '" role="switch" aria-checked="' + (enabled ? 'true' : 'false') + '" data-action="toggle-module" data-idx="' + i + '" aria-label="启用第 ' + (i + 1) + ' 个分析专题"><span class="switch-track"><span class="switch-thumb"></span></span><span class="switch-label">' + (enabled ? '启用' : '停用') + '</span></button>' +
          '<span class="mod-key">' + (m.key ? 'key：' + esc(m.key) : '') + '</span>' +
        '</div>' +
      '</div>';
    }).join('');
  }
  function renderModulesBlock() {
    var el = byId('ed-modules');
    if (el) el.innerHTML = editorModulesHTML();
  }

  function timeExtraHTML() {
    var ed = state.editor;
    if (ed.timeRange === 'custom') {
      return '<div class="time-extra">' +
        '<div class="field"><label class="field-label" for="ed-from">开始日期</label><input type="date" id="ed-from" class="input" data-ef="from" value="' + attr(ed.from) + '"></div>' +
        '<span class="time-sep" aria-hidden="true">至</span>' +
        '<div class="field"><label class="field-label" for="ed-to">结束日期</label><input type="date" id="ed-to" class="input" data-ef="to" value="' + attr(ed.to) + '"></div>' +
        '<p class="field-hint">按自然日闭区间筛选，包含起止两天；留空某一天时请补全后再保存。</p>' +
      '</div>';
    }
    if (ed.timeRange === 'lastN') {
      return '<div class="time-extra">' +
        '<div class="field time-n"><label class="field-label" for="ed-lastn">最近多少天</label><div class="input-affix"><input type="number" id="ed-lastn" class="input" data-ef="lastNDays" min="1" max="3650" step="1" value="' + attr(ed.lastNDays) + '"><span class="affix">天</span></div></div>' +
        '<p class="field-hint">从今天往前推 N 天（含今天），例如填 14 表示最近两周。</p>' +
      '</div>';
    }
    var tips = {
      all: '分析全部可见的历史记录，数据量较大时生成时间会更长。',
      last7d: '从今天往前 7 天（含今天），适合做一份轻量的群聊周报。',
      last14d: '从今天往前 14 天（含今天），适合做一份双周复盘。',
      last30d: '从今天往前 30 天（含今天），适合做一次月度回顾。'
    };
    return '<p class="time-tip">' + icon('info') + '<span>' + (tips[ed.timeRange] || '') + '</span></p>';
  }
  function renderTimeExtra() {
    var el = byId('ed-time-extra');
    if (el) el.innerHTML = timeExtraHTML();
  }

  function editorGroupSlotHTML() {
    var ed = state.editor, gs = state.groups;
    var head = '<div class="field-label-row"><label class="field-label" for="ed-group-select">群聊</label><button type="button" class="link-btn" data-action="editor-groups-refresh"' + (gs.status === 'loading' ? ' disabled' : '') + '>' + (gs.status === 'loading' ? '<span class="spinner spinner-sm"></span>正在读取群列表…' : icon('refresh') + '刷新列表') + '</button></div>';
    if (ed.groupMode === 'manual' || gs.status === 'error') {
      var note = '';
      if (gs.status === 'error') note = '<div class="inline-hint warn">' + icon('alertCircle') + '<span>无法读取群列表：' + esc(gs.error || '未知错误') + '。请直接手动输入群名或群 ID。</span></div>';
      else if (gs.status === 'ok') note = '<div class="inline-hint">' + icon('info') + '<span>共读取到 ' + gs.list.length + ' 个群聊；不确定是哪一个？可以点「从列表选择」。</span></div>';
      else if (gs.status === 'loading') note = '<div class="inline-hint">' + icon('refresh') + '<span>正在读取群聊列表，读取完成后可以切回列表选择。</span></div>';
      return '<div class="ed-group">' + head + note +
        '<div class="grid-2 ed-group-grid">' +
          '<div class="field"><label class="field-label" for="ed-group-name">群名称</label><input id="ed-group-name" class="input" type="text" data-ef="groupName" value="' + attr(ed.groupName) + '" placeholder="例如：周末读书会" autocomplete="off"></div>' +
          '<div class="field"><label class="field-label" for="ed-group-id">群 ID<span class="opt-tag">可选</span></label><input id="ed-group-id" class="input input-mono" type="text" data-ef="groupId" value="' + attr(ed.groupId) + '" placeholder="例如 39123924185@chatroom" autocomplete="off" spellcheck="false"></div>' +
        '</div>' +
        '<div class="ed-group-foot"><span class="field-hint">群名称或群 ID 填一个即可；两者都填时按群 ID 精确匹配。</span>' + ((gs.status === 'ok' && gs.list.length) ? '<button type="button" class="btn btn-ghost btn-sm" data-action="editor-group-list">' + icon('list') + '从列表选择</button>' : '') + '</div>' +
      '</div>';
    }
    /* 列表模式 */
    var found = findGroupInEditorList();
    var currentVal = found ? groupValue(found) : '';
    var selDisabled = gs.status === 'loading' && !gs.list.length;
    var opts;
    if (gs.status === 'loading' && !gs.list.length) opts = '<option value="">正在读取群聊列表…</option>';
    else if (gs.status === 'ok' && !gs.list.length) opts = '<option value="">未找到群聊，请手动输入</option>';
    else {
      opts = '<option value=""' + (currentVal ? '' : ' selected') + '>请选择群聊…</option>' + gs.list.map(function (g) {
        var v = groupValue(g);
        return '<option value="' + attr(v) + '"' + (v === currentVal ? ' selected' : '') + '>' + esc(groupLabel(g)) + '</option>';
      }).join('');
    }
    var footText = gs.status === 'ok' ? '共 ' + gs.list.length + ' 个群聊' : '正在读取群聊列表…';
    return '<div class="ed-group">' + head +
      '<select id="ed-group-select" class="select" data-editor-group' + (selDisabled ? ' disabled' : '') + ' aria-label="选择群聊">' + opts + '</select>' +
      '<div class="ed-group-foot"><span class="field-hint">' + esc(footText) + '；找不到目标群？可以直接</span><button type="button" class="btn btn-ghost btn-sm" data-action="editor-group-manual">手动输入群名 / ID</button></div>' +
    '</div>';
  }
  function renderGroupSlot() {
    var el = byId('ed-group-slot');
    if (el) el.innerHTML = editorGroupSlotHTML();
  }
  function setEditorGroupMode(mode) {
    var ed = state.editor;
    if (!ed.open) return;
    if (mode === 'manual') {
      ed.groupMode = 'manual';
      renderGroupSlot();
      focusLater('#ed-group-name', true);
    } else {
      if (state.groups.status === 'error') { toast('群列表读取失败，请先点「刷新列表」重试，或继续手动输入。', 'info'); return; }
      ed.groupMode = 'list';
      renderGroupSlot();
      focusLater('#ed-group-select');
    }
  }

  function editorHTML() {
    var ed = state.editor;
    var title = ed.mode === 'edit' ? '编辑预设' : (ed.mode === 'duplicate' ? '复制预设' : '新建分析预设');
    var kicker = ed.mode === 'edit' ? 'EDIT PRESET' : (ed.mode === 'duplicate' ? 'DUPLICATE PRESET' : 'NEW PRESET');
    var saveLabel = ed.mode === 'edit' ? '保存修改' : '保存预设';
    var pills = TIME_MODES.map(function (m) {
      return '<label class="radio-pill"><input type="radio" name="ed-time" value="' + m.id + '" data-editor-time' + (ed.timeRange === m.id ? ' checked' : '') + '><span>' + m.label + '</span></label>';
    }).join('');
    var styleOpts = STYLE_OPTIONS.map(function (o) {
      return '<option value="' + o.value + '"' + (ed.style === o.value ? ' selected' : '') + '>' + o.label + '</option>';
    }).join('');
    var sourceNote = ed.templateId || ed.templateName
      ? '<div class="inline-hint"><span>' + icon('sparkles') + ' 来源模板：' + esc(ed.templateName || ed.templateId) + (ed.templateId ? '（' + esc(ed.templateId) + '）' : '') + '。以下角色、目的、风格和专题均已按模板带入，保存时会随预设一起记录。</span></div>'
      : '';
    return '<div class="modal-backdrop" data-action="editor-backdrop">' +
      '<div class="modal editor-modal" role="dialog" aria-modal="true" aria-labelledby="ed-title">' +
        '<div class="modal-head">' +
          '<div class="modal-head-text"><div class="modal-kicker">' + kicker + '</div><h2 class="modal-title" id="ed-title">' + title + '</h2></div>' +
          '<button type="button" class="icon-btn modal-close" data-action="close-editor" aria-label="关闭"' + (ed.saving ? ' disabled' : '') + '>' + icon('x') + '</button>' +
        '</div>' +
        '<div class="modal-body">' +
          '<section class="ed-sec">' +
            '<div class="ed-sec-head"><span class="ed-sec-no">01</span><h3>基本信息</h3></div>' +
            '<div class="field"><label class="field-label" for="ed-name">预设名称</label><input id="ed-name" class="input" type="text" data-ef="name" value="' + attr(ed.name) + '" placeholder="例如：群聊周报 · 最近 7 天" maxlength="60" autocomplete="off"><p class="field-hint">起一个一眼能认出的名字，它会显示在预设卡片和任务列表中。</p></div>' +
            '<div class="field"><label class="field-label" for="ed-role">读者角色<span class="opt-tag">可选</span></label><input id="ed-role" class="input" type="text" data-ef="role" value="' + attr(ed.role) + '" placeholder="例如：群主 / 社群运营" maxlength="80" autocomplete="off"><p class="field-hint">这份报告写给谁看？读者是群主、管理员还是新成员，会直接影响分析的取舍与建议口径。</p></div>' +
            '<div class="field"><label class="field-label" for="ed-purpose">报告目的<span class="opt-tag">可选</span></label><textarea id="ed-purpose" class="textarea" data-ef="purpose" rows="2" placeholder="例如：找出下周能提高群活跃的时段、话题与可带动的人。" maxlength="500">' + esc(ed.purpose) + '</textarea><p class="field-hint">这份报告要帮你解决什么？说清目的，分析会据此决定重点看什么、给出什么行动建议。</p></div>' +
            '<div class="field"><label class="field-label" for="ed-advice-focus">专业建议重点<span class="opt-tag">可选</span></label><textarea id="ed-advice-focus" class="textarea" data-ef="adviceFocus" rows="2" placeholder="例如：针对活跃时段与冷场窗口，给出群主可照做的提活动作、话术和效果检查点。" maxlength="600">' + esc(ed.adviceFocus || '') + '</textarea><p class="field-hint">报告末尾的专业建议要帮读者解决什么？写清应针对哪些真实现象、给谁、给什么可执行动作与验收标准；留空时分析会依据报告目的自行提炼。</p></div>' +
          '<div class="field"><label class="field-label" for="ed-description">适用场景说明<span class="opt-tag">可选</span></label><textarea id="ed-description" class="textarea" data-ef="description" rows="2" placeholder="这份模板适合谁、在什么情况下使用，以及读者该怎样用它。" maxlength="600">' + esc(ed.description || '') + '</textarea><p class="field-hint">这段文字会展示在预设卡片上，帮助你分辨各模板的适用场景，不替代分析指令；真正约束分析取舍并出现在报告头部的是上方「读者角色」与「报告目的」。</p></div>' +
            '<div class="field"><label class="field-label" for="ed-style">分析风格</label><select id="ed-style" class="select" data-ef="style">' + styleOpts + '</select><p class="field-hint">决定分析的语气与取向；只改变表达方式，不影响报告结构。默认中立客观。</p></div>' +
            (ed.mode !== 'edit'
              ? '<div class="field"><label class="field-label" for="ed-template">从模板创建</label><select id="ed-template" class="select" data-template-choice>' + templateChoicesHTML() + '</select><p class="field-hint">一键套用内置模板或已有预设的分析模块与口径，之后仍可自由修改。</p></div>'
              : '') +
            sourceNote +
            '<div id="ed-group-slot">' + editorGroupSlotHTML() + '</div>' +
          '</section>' +
          '<section class="ed-sec">' +
            '<div class="ed-sec-head"><span class="ed-sec-no">02</span><h3>时间范围</h3></div>' +
            '<div class="radio-pills" role="radiogroup" aria-label="时间范围">' + pills + '</div>' +
            '<div id="ed-time-extra">' + timeExtraHTML() + '</div>' +
          '</section>' +
          '<section class="ed-sec">' +
            '<div class="ed-sec-head"><span class="ed-sec-no">03</span><h3>分析专题</h3><span class="sec-hint">启用的专题各成一章；每条发现都须附可回查原文，材料不足时如实留空</span></div>' +
            '<div id="ed-modules" class="mod-list">' + editorModulesHTML() + '</div>' +
            '<button type="button" class="btn btn-soft btn-block add-mod" data-action="add-module">' + icon('plus') + '添加分析专题</button>' +
          '</section>' +
          '<section class="ed-sec ed-sec-last">' +
            '<div class="ed-sec-head"><span class="ed-sec-no">04</span><h3>输出格式</h3><span class="sec-hint">至少选择一种</span></div>' +
            '<div class="check-cards">' +
              '<label class="check-card' + (ed.outputHtml ? ' is-checked' : '') + '"><input type="checkbox" data-ef="outputHtml"' + (ed.outputHtml ? ' checked' : '') + '><span class="check-box">' + icon('check') + '</span><span class="check-text"><b>HTML 报告</b><small>单文件、可离线打开，适合存档与分享</small></span></label>' +
              '<label class="check-card' + (ed.outputPng ? ' is-checked' : '') + '"><input type="checkbox" data-ef="outputPng"' + (ed.outputPng ? ' checked' : '') + '><span class="check-box">' + icon('check') + '</span><span class="check-text"><b>PNG 长图</b><small>整份报告拼成一张长图，适合直接转发</small></span></label>' +
            '</div>' +
          '</section>' +
        '</div>' +
        '<div class="modal-foot">' +
          '<div class="ed-error' + (ed.error ? ' is-on' : '') + '" id="ed-error" role="alert">' + icon('alertCircle') + '<span>' + esc(ed.error || '') + '</span></div>' +
          '<div class="modal-foot-actions">' +
            '<button type="button" class="btn btn-ghost" data-action="close-editor"' + (ed.saving ? ' disabled' : '') + '>取消</button>' +
            '<button type="button" class="btn btn-primary" data-action="save-preset" id="ed-save-btn"' + (ed.saving ? ' disabled' : '') + '>' + (ed.saving ? '<span class="spinner"></span>保存中…' : icon('save') + saveLabel) + '</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</div>';
  }
  function renderModal(force) {
    var root = byId('modal-root');
    if (!root) return;
    var html = state.editor.open ? editorHTML() : '';
    if (force || sig.modal !== html) { root.innerHTML = html; sig.modal = html; }
  }
  function syncEditorFooter() {
    var ed = state.editor;
    var errEl = byId('ed-error');
    if (errEl) {
      errEl.classList.toggle('is-on', !!ed.error);
      var sp = errEl.querySelector('span');
      if (sp) sp.textContent = ed.error || '';
      if (ed.error) errEl.scrollIntoView && errEl.scrollIntoView({ block: 'nearest' });
    }
    var btn = byId('ed-save-btn');
    if (btn) {
      btn.disabled = !!ed.saving;
      btn.innerHTML = ed.saving ? '<span class="spinner"></span>保存中…' : icon('save') + (ed.mode === 'edit' ? '保存修改' : '保存预设');
    }
    var closeBtn = $('.modal-close');
    if (closeBtn) closeBtn.disabled = !!ed.saving;
    var cancelBtn = $('.modal-foot [data-action="close-editor"]');
    if (cancelBtn) cancelBtn.disabled = !!ed.saving;
  }
  function clearEditorError() {
    var ed = state.editor;
    if (!ed.error) return;
    ed.error = '';
    var errEl = byId('ed-error');
    if (errEl) {
      errEl.classList.remove('is-on');
      var sp = errEl.querySelector('span');
      if (sp) sp.textContent = '';
    }
  }
  function focusModuleRow(idx) {
    setTimeout(function () {
      var row = document.querySelector('#ed-modules [data-mod-idx="' + idx + '"]');
      if (!row) return;
      var target = row.querySelector('[data-mod="label"]');
      if (target) { try { target.focus(); } catch (e) { /* ignore */ } }
    }, 20);
  }

  function addModule() {
    var ed = state.editor;
    if (!ed.open || ed.saving) return;
    ed.modules.push({ key: 'custom-' + Date.now().toString(36) + '-' + (ed.modules.length + 1), label: '', requirement: '', enabled: true });
    ed.touched = true; clearEditorError();
    renderModulesBlock();
    var idx = ed.modules.length - 1;
    focusModuleRow(idx);
    var row = document.querySelector('#ed-modules [data-mod-idx="' + idx + '"]');
    if (row && row.scrollIntoView) { try { row.scrollIntoView({ block: 'nearest' }); } catch (e) { /* ignore */ } }
  }
  function deleteModule(idx) {
    var ed = state.editor;
    if (!ed.open || ed.saving || !ed.modules[idx]) return;
    ed.modules.splice(idx, 1);
    ed.touched = true; clearEditorError();
    renderModulesBlock();
    if (ed.modules.length) focusModuleRow(Math.min(idx, ed.modules.length - 1));
  }
  function moveModule(idx, dir) {
    var ed = state.editor;
    if (!ed.open || ed.saving) return;
    var j = idx + dir;
    if (j < 0 || j >= ed.modules.length) return;
    var tmp = ed.modules[idx]; ed.modules[idx] = ed.modules[j]; ed.modules[j] = tmp;
    ed.touched = true; clearEditorError();
    renderModulesBlock();
    setTimeout(function () {
      var row = document.querySelector('#ed-modules [data-mod-idx="' + j + '"]');
      if (!row) return;
      var btn = row.querySelector('[data-action="move-module"][data-dir="' + dir + '"]');
      if (btn && !btn.disabled) { try { btn.focus(); } catch (e) { /* ignore */ } }
      else { var lbl = row.querySelector('[data-mod="label"]'); if (lbl) lbl.focus(); }
    }, 20);
  }
  function toggleModule(idx) {
    var ed = state.editor;
    if (!ed.open || ed.saving || !ed.modules[idx]) return;
    ed.modules[idx].enabled = ed.modules[idx].enabled === false;
    ed.touched = true; clearEditorError();
    renderModulesBlock();
    setTimeout(function () {
      var row = document.querySelector('#ed-modules [data-mod-idx="' + idx + '"]');
      if (row) { var sw = row.querySelector('[data-action="toggle-module"]'); if (sw) { try { sw.focus(); } catch (e) { /* ignore */ } } }
    }, 20);
  }

  function validateEditor() {
    var ed = state.editor;
    var name = str(ed.name).trim();
    if (!name) return '请填写预设名称。';
    var gName = str(ed.groupName).trim(), gId = str(ed.groupId).trim();
    if (!gName && !gId) return '请选择群聊，或手动填写群名称 / 群 ID。';
    for (var d = 0; d < state.presets.length; d++) {
      var other = state.presets[d];
      if (other.id !== ed.id && str(other.name).trim() === name) return '已存在同名预设「' + name + '」，请换一个名称。';
    }
    if (ed.timeRange === 'custom') {
      if (!ed.from || !ed.to) return '自定义时间范围需要同时填写开始日期和结束日期。';
      if (ed.from > ed.to) return '开始日期不能晚于结束日期。';
    }
    if (ed.timeRange === 'lastN') {
      var raw = str(ed.lastNDays).trim();
      if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 3650) return '「最近 N 天」需要填写 1–3650 之间的整数。';
    }
    var mods = ed.modules || [];
    var seen = {};
    for (var i = 0; i < mods.length; i++) {
      var m = mods[i] || {};
      var label = str(m.label).trim(), req = str(m.requirement).trim();
      var enabled = m.enabled !== false;
      if (!label && !req) continue;
      if (!label) return '分析专题 ' + (i + 1) + '：请填写专题名称。';
      if (enabled && !req) return '分析专题 ' + (i + 1) + '（' + label + '）已启用，请填写分析要求，或将其停用。';
      var k = label.toLowerCase();
      if (seen[k]) return '分析专题名称「' + label + '」重复了，请修改后再保存。';
      seen[k] = true;
    }
    if (!ed.outputHtml && !ed.outputPng) return '请至少选择一种输出格式（HTML 或 PNG）。';
    return '';
  }
  function buildEditorPayload() {
    var ed = state.editor;
    var mods = [];
    (ed.modules || []).forEach(function (m) {
      var label = str(m.label).trim(), req = str(m.requirement).trim();
      if (!label && !req) return;
      var o = { label: label, requirement: req, enabled: m.enabled !== false };
      if (m.key) o.key = String(m.key);
      mods.push(o);
    });
    var gName = str(ed.groupName).trim(), gId = str(ed.groupId).trim();
    var payload = {
      name: str(ed.name).trim(),
      role: str(ed.role).trim(),
      purpose: str(ed.purpose).trim(),
      adviceFocus: str(ed.adviceFocus).trim(),
      description: str(ed.description).trim(),
      templateId: str(ed.templateId).trim(),
      templateName: str(ed.templateName).trim(),
      templateChoice: str(ed.templateChoice).trim(),
      group: { id: gId, name: gName || gId },
      timeRange: ed.timeRange,
      style: STYLE_OPTIONS.some(function (o) { return o.value === ed.style; }) ? ed.style : 'neutral',
      modules: mods,
      outputs: { html: !!ed.outputHtml, png: !!ed.outputPng }
    };
    if (ed.mode === 'edit' && ed.id) payload.id = ed.id;
    if (ed.timeRange === 'last7d') payload.lastNDays = 7;
    else if (ed.timeRange === 'last14d') payload.lastNDays = 14;
    else if (ed.timeRange === 'last30d') payload.lastNDays = 30;
    else if (ed.timeRange === 'lastN') payload.lastNDays = parseInt(String(ed.lastNDays).trim(), 10);
    if (ed.timeRange === 'custom') { payload.from = ed.from; payload.to = ed.to; }
    return payload;
  }
  async function saveEditor() {
    var ed = state.editor;
    if (!ed.open || ed.saving) return;
    var err = validateEditor();
    if (err) { ed.error = err; syncEditorFooter(); return; }
    var payload = buildEditorPayload();
    ed.saving = true; ed.error = '';
    syncEditorFooter();
    try {
      var resp = await apiPost('/presets', { preset: payload });
      if (Array.isArray(resp.presets)) state.presets = resp.presets.map(normPreset);
      else if (resp.preset && typeof resp.preset === 'object') {
        var np = normPreset(resp.preset);
        var idx = -1;
        for (var i = 0; i < state.presets.length; i++) if (state.presets[i].id === np.id) { idx = i; break; }
        if (idx >= 0) state.presets[idx] = np; else state.presets.push(np);
      }
      ed.saving = false;
      var wasEdit = ed.mode === 'edit';
      ed.touched = false;
      closeEditor(true);
      toast(wasEdit ? '预设已保存' : '预设已创建，点击卡片即可生成报告', 'ok');
      renderHome();
      refreshState({ silent: true });
    } catch (e) {
      ed.saving = false; ed.error = errText(e) || '保存预设失败，请稍后重试。';
      syncEditorFooter();
    }
  }

  /* ------------------------------------------------------------------ *
   * 模板生成器（让 agent 解析文件/图片/网页生成分析模块模板）
   * ------------------------------------------------------------------ */
  function templateGenHTML() {
    var g = state.tplGen || { sources: [], prompt: '', busy: false, error: '', modules: null, generatedName: '', description: '', role: '', purpose: '', adviceFocus: '' };
    var srcRows = (g.sources || []).map(function (s, i) {
      return '<div class="tpl-src-row"><span class="tpl-src-ico">' + icon(s.kind === 'image' ? 'image' : (s.kind === 'url' ? 'external' : 'fileText')) + '</span>' +
        '<span class="tpl-src-name" title="' + attr(s.name || s.text || '') + '">' + esc(s.name || s.text || '来源 ' + (i + 1)) + '</span>' +
        '<button type="button" class="icon-btn icon-btn-danger" data-action="tpl-remove-source" data-idx="' + i + '" aria-label="移除来源">' + icon('x') + '</button></div>';
    }).join('');
    var resultHtml = '';
    if (g.modules && g.modules.length) {
      var chips = g.modules.map(function (m) {
        return '<div class="gen-mod"><b>' + esc(m.label) + '</b><span>' + esc(m.requirement) + '</span></div>';
      }).join('');
      var brief = '';
      if (g.description) brief += '<p class="gen-desc">' + esc(g.description) + '</p>';
      if (g.role) brief += '<div class="gen-kv"><span class="gen-k">适用角色</span><b title="' + attr(g.role) + '">' + esc(g.role) + '</b></div>';
      if (g.purpose) brief += '<div class="gen-kv"><span class="gen-k">报告目的</span><b title="' + attr(g.purpose) + '">' + esc(g.purpose) + '</b></div>';
      if (g.adviceFocus) brief += '<div class="gen-kv"><span class="gen-k">建议重点</span><b title="' + attr(g.adviceFocus) + '">' + esc(g.adviceFocus) + '</b></div>';
      resultHtml = '<div class="gen-result"><div class="gen-result-head">' + icon('checkCircle') + '<div><b>' + esc(g.generatedName || '生成模板') + '</b><small>已生成 ' + g.modules.length + ' 个分析专题 · 角色与目的将随预设保存</small></div></div>' +
        (brief ? '<div class="gen-brief">' + brief + '</div>' : '') +
        '<div class="gen-mod-list">' + chips + '</div>' +
        '<div class="gen-foot"><button type="button" class="btn btn-primary" data-action="tpl-apply-generated">' + icon('plus') + '用这个模板新建预设</button></div></div>';
    }
    return '<div class="modal-backdrop" data-action="tplgen-backdrop">' +
      '<div class="modal tplgen-modal" role="dialog" aria-modal="true" aria-label="生成分析模板">' +
        '<div class="modal-head"><div class="modal-head-text"><div class="modal-kicker">ANALYZE &amp; GENERATE</div><h2 class="modal-title">生成分析模板</h2></div>' +
          '<button type="button" class="icon-btn modal-close" data-action="tplgen-close" aria-label="关闭">' + icon('x') + '</button></div>' +
        '<div class="modal-body">' +
          '<p class="tpl-intro">添加已有的报告文件、图片或网页链接，让 agent 解析它们的结构，生成一套可直接使用的分析模块模板；结果同时会补全适用角色与报告目的。</p>' +
          '<div class="tpl-add-row">' +
            '<button type="button" class="btn btn-soft btn-sm" data-action="tpl-pick-file">' + icon('fileText') + '添加文件</button>' +
            '<button type="button" class="btn btn-soft btn-sm" data-action="tpl-pick-image">' + icon('image') + '添加图片</button>' +
            '<button type="button" class="btn btn-soft btn-sm" data-action="tpl-add-url">' + icon('external') + '添加网页链接</button>' +
            '<input type="file" id="tpl-file-input" multiple accept=".txt,.md,.json,.html,.csv,.log" hidden>' +
            '<input type="file" id="tpl-image-input" multiple accept="image/*" hidden>' +
          '</div>' +
          '<div class="tpl-url-row"><input type="url" id="tpl-url-input" class="input" placeholder="粘贴网页链接（http:// 或 https://），回车或点「添加」" value="' + attr(g.urlDraft || '') + '">' +
            '<button type="button" class="btn btn-soft btn-sm" data-action="tpl-add-url">添加链接</button></div>' +
          (srcRows ? '<div class="tpl-src-list">' + srcRows + '</div>' : '<div class="tpl-src-empty">尚未添加来源材料。</div>') +
          '<div class="field tpl-prompt-field"><label class="field-label" for="tpl-prompt">补充说明（可选）</label>' +
            '<textarea id="tpl-prompt" class="textarea" rows="2" placeholder="例如：偏重决策与待办、按项目分组、每条都要附原文引用…">' + esc(g.prompt || '') + '</textarea></div>' +
          (g.error ? '<div class="inline-alert" role="alert">' + icon('alertCircle') + '<span>' + esc(g.error) + '</span></div>' : '') +
          resultHtml +
        '</div>' +
        '<div class="modal-foot"><div class="ed-error' + (g.error ? ' is-on' : '') + '"></div>' +
          '<div class="modal-foot-actions">' +
            '<button type="button" class="btn btn-ghost" data-action="tplgen-close">取消</button>' +
            '<button type="button" class="btn btn-primary" data-action="tpl-generate"' + (g.busy ? ' disabled' : '') + '>' + (g.busy ? '<span class="spinner"></span>解析生成中…' : icon('sparkles') + '解析并生成模板') + '</button>' +
          '</div></div>' +
      '</div></div>';
  }
  function renderTplGen(force) {
    var root = byId('tplgen-root');
    if (!root) return;
    var html = state.tplGen && state.tplGen.open ? templateGenHTML() : '';
    if (force || sig.tplgen !== html) { root.innerHTML = html; sig.tplgen = html; }
    document.documentElement.classList.toggle('modal-open', !!(state.tplGen && state.tplGen.open));
  }
  function openTplGen() {
    state.tplGen = blankTplGen();
    state.tplGen.open = true;
    renderTplGen(true);
    focusLater('#tpl-prompt');
  }
  function closeTplGen() {
    state.tplGen = blankTplGen();
    renderTplGen(true);
  }
  function addTplUrl() {
    var g = state.tplGen;
    if (!g) return;
    var input = byId('tpl-url-input');
    var url = String((input && input.value) || g.urlDraft || '').trim();
    if (!url) { toast('请先粘贴网页链接。', 'info'); if (input) input.focus(); return; }
    if (!/^https?:\/\//i.test(url)) { toast('请输入以 http:// 或 https:// 开头的网址。', 'error'); return; }
    if (g.sources.length >= 8) { toast('最多添加 8 个来源材料。', 'info'); return; }
    g.sources.push({ kind: 'url', name: url, text: url, mediaType: 'text/uri-list', data: url });
    g.urlDraft = '';
    g.error = '';
    renderTplGen(true);
    focusLater('#tpl-url-input');
  }
  function removeTplSource(idx) {
    var g = state.tplGen;
    if (!g || !g.sources || !isFinite(idx)) return;
    g.sources.splice(idx, 1);
    renderTplGen(true);
  }
  function tplAddSources(files, kind) {
    if (!state.tplGen) return;
    Array.prototype.forEach.call(files || [], function (f) {
      if (state.tplGen.sources.length >= 8) return;
      var reader = new FileReader();
      reader.onload = function () {
        if (!state.tplGen) return;
        state.tplGen.sources.push({ kind: kind, name: f.name, mediaType: f.type || (kind === 'image' ? 'image/png' : 'text/plain'), data: String(reader.result || '') });
        state.tplGen.error = '';
        renderTplGen(true);
      };
      reader.onerror = function () { toast('读取文件失败：' + f.name, 'error'); };
      /* 宿主 readTemplateSource 只接受 data:<mime>;base64,… 的 data URL（文本文件也一样）。
       * 之前文本类文件用 readAsText 传裸字符串，会被宿主判为“缺少可解析的数据”，
       * 导致 .txt/.md/.json/.html/.csv/.log 文件实际上没有进入解析。所有来源统一走 data URL。 */
      reader.readAsDataURL(f);
    });
  }
  async function submitGenerateTemplate() {
    var g = state.tplGen;
    if (!g || g.busy) return;
    var prompt = byId('tpl-prompt');
    if (prompt) g.prompt = prompt.value;
    g.busy = true; g.error = ''; g.modules = null; g.generatedName = ''; g.description = ''; g.role = ''; g.purpose = ''; g.adviceFocus = '';
    renderTplGen(true);
    try {
      var resp = await apiPost('/templates/generate', { sources: g.sources, prompt: g.prompt || '' });
      g.modules = templateModulesForEditor(resp.modules, 'gen');
      if (!g.modules.some(function (m) { return m.enabled !== false; })) g.modules.forEach(function (m) { m.enabled = true; });
      g.generatedName = resp.name || '生成模板';
      g.description = str(resp.description || '').trim();
      g.role = str(resp.role || '').trim();
      g.purpose = str(resp.purpose || '').trim();
      g.adviceFocus = str(resp.adviceFocus || '').trim();
      if (!g.modules.length) throw new Error('未生成任何模块，请补充材料或说明。');
      toast('已生成 ' + g.modules.length + ' 个分析专题' + (resp.warning ? ' · ' + resp.warning : ''), 'ok', resp.warning ? 6000 : undefined);
    } catch (e) {
      g.error = errText(e) || '生成失败，请稍后重试。';
    } finally {
      g.busy = false;
      renderTplGen(true);
    }
  }
  function applyGeneratedTemplate() {
    var g = state.tplGen;
    if (!g || !g.modules || !g.modules.length) { toast('请先解析生成模板。', 'info'); return; }
    var p = blankPresetForNew();
    p.name = g.generatedName || '生成模板';
    p.role = str(g.role || '').trim();
    p.purpose = str(g.purpose || '').trim();
    p.adviceFocus = str(g.adviceFocus || '').trim();
    p.description = str(g.description || '').trim();
    p.templateId = 'generated';
    p.templateName = p.name;
    p.templateChoice = 'generated';
    p.modules = templateModulesForEditor(g.modules, 'gen');
    closeTplGen();
    openEditor(p, 'new');
  }

  /* ------------------------------------------------------------------ *
   * 确认对话框
   * ------------------------------------------------------------------ */
  function confirmHTML() {
    var c = state.confirm;
    if (!c) return '';
    return '<div class="modal-backdrop confirm-backdrop" data-action="confirm-backdrop">' +
      '<div class="confirm-card" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-text">' +
        '<div class="confirm-top">' +
          '<span class="confirm-ico">' + icon(c.danger ? 'trash' : 'info') + '</span>' +
          '<div><h3 id="confirm-title">' + esc(c.title || '请确认') + '</h3><p id="confirm-text">' + esc(c.text || '') + '</p></div>' +
        '</div>' +
        '<div class="confirm-actions">' +
          '<button type="button" class="btn btn-ghost" data-action="confirm-cancel"' + (c.busy ? ' disabled' : '') + '>' + esc(c.cancelLabel || '取消') + '</button>' +
          '<button type="button" class="btn ' + (c.danger ? 'btn-danger' : 'btn-primary') + '" data-action="confirm-ok"' + (c.busy ? ' disabled' : '') + '>' + (c.busy ? '<span class="spinner"></span>处理中…' : esc(c.confirmLabel || '确定')) + '</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }
  function renderConfirm(force) {
    var root = byId('confirm-root');
    if (!root) return;
    var html = confirmHTML();
    if (force || sig.confirm !== html) { root.innerHTML = html; sig.confirm = html; }
  }
  function cancelConfirm() {
    if (!state.confirm || state.confirm.busy) return;
    state.confirm = null;
    renderConfirm(true);
    if (state.editor.open) focusLater('#ed-save-btn');
  }
  async function runConfirmAction() {
    var c = state.confirm;
    if (!c || c.busy) return;
    c.busy = true;
    renderConfirm(true);
    try {
      if (typeof c.onConfirm === 'function') await c.onConfirm();
    } catch (e) {
      toast(errText(e) || '操作失败，请稍后重试。', 'error');
    }
    if (state.confirm === c) { state.confirm = null; renderConfirm(true); }
    if (state.editor.open) focusLater('#ed-save-btn');
  }
  function askDeletePreset(id) {
    var p = findPreset(id);
    if (!p) { toast('找不到该预设，可能已被删除。', 'error'); refreshState({ silent: true }); return; }
    state.confirm = {
      title: '删除预设「' + p.name + '」？',
      text: '删除后无法恢复。已生成的报告与任务记录不会被删除；如需保留这份配置，可以先使用「复制」再删除。',
      confirmLabel: '删除预设', cancelLabel: '取消', danger: true, busy: false,
      onConfirm: async function () {
        try {
          var resp = await apiPost('/presets/delete', { id: p.id });
          if (Array.isArray(resp.presets)) state.presets = resp.presets.map(normPreset);
          else state.presets = state.presets.filter(function (x) { return x.id !== p.id; });
          toast('已删除预设「' + p.name + '」', 'ok');
          renderHome();
          refreshState({ silent: true });
          return true;
        } catch (e) {
          toast('删除失败：' + (errText(e) || '请稍后重试'), 'error');
          return false;
        }
      }
    };
    renderConfirm(true);
    focusLater('[data-action="confirm-cancel"]');
  }

  /* ------------------------------------------------------------------ *
   * 任务操作
   * ------------------------------------------------------------------ */
  async function launchRun(presetId, rebuildRunId) {
    if (!presetId) { toast(rebuildRunId ? '这份报告缺少原预设信息，无法重建。请直接点击预设卡片重新生成。' : '预设缺少 ID，无法运行。', 'error'); return; }
    if (state.busyPreset) return;
    if (!rebuildRunId) {
      var existing = state.runs.filter(function (r) { return r.presetId === presetId && runIsActive(r); });
      if (existing.length) {
        toast('该预设已有任务在进行中，请稍候。', 'info');
        scrollToRuns();
        return;
      }
      var p = findPreset(presetId);
      if (!p) { toast('找不到该预设，可能已被删除。', 'error'); refreshState({ silent: true }); return; }
    }
    state.busyPreset = rebuildRunId ? String(rebuildRunId) : String(presetId);
    renderHome();
    try {
      var payload = { presetId: presetId };
      if (rebuildRunId) payload.rebuildRunId = rebuildRunId;
      var resp = await apiPost('/run', payload);
      var run = resp.run && typeof resp.run === 'object' ? normRun(resp.run) : null;
      if (run && run.id) {
        state.runs = [run].concat(state.runs.filter(function (r) { return r.id !== run.id; }));
        if (state.runStatus) state.runStatus[run.id] = run.status;
      }
      toast(rebuildRunId ? '已开始重建报告，可在「任务与报告」查看进度。' : '已加入队列，正在生成报告…', 'ok');
      if (state.tab !== 'home') {
        state.tab = 'home'; applyTabVisibility(); renderHeader();
      }
      scrollToRuns();
    } catch (e) {
      toast('启动任务失败：' + (errText(e) || '请稍后重试'), 'error');
    } finally {
      state.busyPreset = null;
      renderHome();
      if (!runBusyFromState()) refreshState({ silent: true });
      scheduleNextPoll();
    }
  }
  function runBusyFromState() {
    for (var i = 0; i < state.runs.length; i++) if (runIsActive(state.runs[i])) return true;
    return false;
  }
  async function revealRun(id) {
    if (!id || state.revealing[id]) return;
    state.revealing[id] = true;
    renderHome();
    try {
      // 优先走客户端桥接（受支持的 desktopFiles.open），失败则回退服务端 spawn。
      var revealed = false;
      try {
        var bridge = getDirRevealer();
        if (bridge) {
          var dirRes = await apiGet('/runs/' + encodeURIComponent(id) + '/dir');
          var dir = str(dirRes && dirRes.dir);
          if (dir) revealed = !!(await bridge(dir));
        }
      } catch (e) { revealed = false; }
      if (!revealed) await apiPost('/runs/' + encodeURIComponent(id) + '/reveal', {});
      toast('已在文件管理器中打开输出目录。', 'ok');
    } catch (e) {
      toast('打开输出目录失败：' + (errText(e) || '请稍后重试'), 'error');
    } finally {
      delete state.revealing[id];
      renderHome();
    }
  }
  /* 在应用内查看报告：用已鉴权的同源 fetch 取字节，避免 target=_blank 弹窗丢失会话 cookie。 */
  async function openReportViewer(id, kind) {
    if (!id || !findRun(id)) { toast('找不到该任务记录，请刷新后重试。', 'error'); return; }
    var token = 'v' + (++viewerSeq);
    var url = apiUrl('/runs/' + encodeURIComponent(id) + '/' + (kind === 'image' ? 'png' : 'html'));
    state.viewer = { key: token, id: id, kind: kind, loading: true, error: '', src: '', name: (findRun(id) || {}).presetName || '报告' };
    renderViewer();
    try {
      var res = await fetch(url, { method: 'GET', headers: { 'Accept': kind === 'image' ? 'image/png' : 'text/html' }, cache: 'no-store' });
      if (!res.ok) {
        var t = '';
        try { t = await res.text(); } catch (e) {}
        var m = '';
        try { var b = JSON.parse(t); m = apiErrMessage(b, ''); } catch (e) {}
        throw new Error(m || ('读取失败（HTTP ' + res.status + '）'));
      }
      var blob = await res.blob();
      if (!blob || blob.size === 0) throw new Error('报告文件为空。');
      var objUrl = URL.createObjectURL(blob);
      if (state.viewer && state.viewer.key === token) {
        state.viewer.loading = false;
        state.viewer.src = objUrl;
        state.viewer.objUrl = objUrl;
        renderViewer();
      } else {
        try { URL.revokeObjectURL(objUrl); } catch (e) {}
      }
    } catch (e) {
      if (state.viewer && state.viewer.key === token) {
        state.viewer.loading = false;
        state.viewer.error = errText(e) || '读取报告失败，请稍后重试。';
        renderViewer();
      }
    }
  }
  function closeReportViewer() {
    if (state.viewer && state.viewer.objUrl) {
      try { URL.revokeObjectURL(state.viewer.objUrl); } catch (e) {}
    }
    state.viewer = null;
    renderViewer();
  }
  function renderViewer() {
    var root = byId('viewer-root');
    if (!root) return;
    var v = state.viewer;
    if (!v) { root.innerHTML = ''; return; }
    var body = '';
    if (v.loading) body = '<div class="viewer-loading"><span class="spinner"></span><span>正在读取报告…</span></div>';
    else if (v.error) body = '<div class="viewer-error">' + icon('alertCircle') + '<span>' + esc(v.error) + '</span></div>';
    else if (v.kind === 'image') body = '<div class="viewer-scroll viewer-img-wrap"><img class="viewer-img" src="' + attr(v.src) + '" alt="报告长图"></div>';
    else body = '<iframe class="viewer-frame" src="' + attr(v.src) + '" title="报告内容"></iframe>';
    root.innerHTML = '<div class="viewer-backdrop" data-action="close-viewer">' +
      '<div class="viewer-panel" role="dialog" aria-modal="true" aria-label="报告查看器">' +
        '<div class="viewer-bar"><div class="viewer-title">' + icon(v.kind === 'image' ? 'image' : 'doc') + '<span>' + esc(v.name) + ' · ' + (v.kind === 'image' ? '长图' : 'HTML 报告') + '</span></div>' +
          '<div class="viewer-tools">' +
            (v.src && !v.loading ? '<a class="btn btn-ghost btn-sm" href="' + attr(v.src) + '" download="' + attr((v.name || 'report') + (v.kind === 'image' ? '.png' : '.html')) + '">' + icon('arrowDown') + '下载' + '</a>' : '') +
            '<button type="button" class="icon-btn" data-action="close-viewer-btn" aria-label="关闭">' + icon('x') + '</button>' +
          '</div></div>' +
        '<div class="viewer-body">' + body + '</div>' +
      '</div></div>';
  }
  async function deleteRun(id) {
    var run = findRun(id);
    if (!run) { toast('找不到该任务记录，请刷新后重试。', 'error'); refreshState({ silent: true }); return; }
    state.confirm = {
      title: '删除这份报告记录？',
      text: '将删除「' + (run.presetName || '分析任务') + '」的历史记录，并一并清除工作区里对应的报告文件夹（含 HTML、PNG 与原始数据）。此操作不可恢复。',
      confirmLabel: '删除报告', cancelLabel: '取消', danger: true, busy: false,
      onConfirm: async function () {
        try {
          var resp = await apiPost('/runs/delete', { id: run.id });
          if (Array.isArray(resp.runs)) state.runs = resp.runs.map(normRun);
          else state.runs = state.runs.filter(function (r) { return r.id !== run.id; });
          state.runStatus = {};
          state.runs.forEach(function (r) { state.runStatus[r.id] = r.status; });
          toast('已删除报告记录' + (resp.removedFiles ? '及产物文件' : ''), 'ok');
          renderHome();
          refreshState({ silent: true });
          return true;
        } catch (e) {
          toast('删除失败：' + (errText(e) || '请稍后重试'), 'error');
          return false;
        }
      }
    };
    renderConfirm(true);
    focusLater('[data-action="confirm-cancel"]');
  }
  async function cancelRun(id) {
    if (!id) return;
    state.confirm = {
      title: '终止生成',
      text: '确定要终止这次生成吗？已生成的中间结果不会保留。',
      confirmLabel: '终止', cancelLabel: '取消', danger: true, busy: false,
      onConfirm: async function () {
        try {
          await apiPost('/runs/' + encodeURIComponent(id) + '/cancel', {});
          toast('任务已终止。', 'ok');
          await refreshState({ silent: true });
          scheduleNextPoll();
          return true;
        } catch (e) {
          toast(apiErrMessage(e, '终止任务失败，请稍后重试。'), 'error');
          return false;
        }
      }
    };
    renderConfirm(true);
    focusLater('[data-action="confirm-cancel"]');
  }
  function toggleLogs(id) {
    if (!id) return;
    // 默认展开：首次点击收起，之后按状态翻转。
    state.logsOpen[id] = state.logsOpen[id] === false;
    renderHome();
  }

  /* ------------------------------------------------------------------ *
   * 设置页交互
   * ------------------------------------------------------------------ */
  function onSettingTextInput(el, isBlur) {
    var key = el.getAttribute('data-setting');
    if (!key) return;
    if (el.type === 'number') {
      if (el.value === '') {
        if (isBlur) {
          var defs = { concurrency: 5, batchSize: 60, quoteTarget: GOLD_QUOTE_DEFAULT, threadTarget: THREAD_DEFAULT };
          var dv = defs[key] !== undefined ? defs[key] : 1;
          el.value = String(dv);
          state.settings[key] = dv;
        } else {
          state.settings[key] = '';
        }
        markSettingsDirty();
        return;
      }
      var n = Number(el.value);
      if (!isFinite(n)) return;
      if (!isBlur) { state.settings[key] = n; markSettingsDirty(); return; }
      var min = el.min !== '' ? Number(el.min) : 0;
      var max = el.max !== '' ? Number(el.max) : 9999;
      n = Math.round(n);
      if (isFinite(min) && n < min) n = min;
      if (isFinite(max) && n > max) n = max;
      el.value = String(n);
      state.settings[key] = n;
      markSettingsDirty();
      return;
    }
    state.settings[key] = el.value;
    markSettingsDirty();
  }
  function onSettingCheckbox(el) {
    var key = el.getAttribute('data-setting');
    if (!key) return;
    var val = !!el.checked;
    if (key === 'outputHtml' || key === 'outputPng') {
      var otherKey = key === 'outputHtml' ? 'outputPng' : 'outputHtml';
      if (!val && !state.settings[otherKey]) {
        el.checked = true;
        toast('至少保留一种输出格式（HTML 或 PNG）。', 'info');
        return;
      }
    }
    state.settings[key] = val;
    var card = el.closest('.check-card');
    if (card) card.classList.toggle('is-checked', val);
    markSettingsDirty();
  }
  function onToggleSetting(btn) {
    var key = btn.getAttribute('data-key');
    if (!key || btn.disabled) return;
    if (key === 'preferGroupNick' || key === 'scanNickCompliance') return;
    var val = !state.settings[key];
    state.settings[key] = val;
    btn.classList.toggle('is-on', val);
    btn.setAttribute('aria-checked', val ? 'true' : 'false');
    markSettingsDirty();
  }
  function onModelSelectChange(el) {
    var v = String(el.value || '');
    var ix = v.indexOf('::');
    if (ix < 0) return;
    var provider = v.slice(0, ix), model = v.slice(ix + 2);
    if (!provider || !model) return;
    if (state.settings.provider === provider && state.settings.model === model) return;
    state.settings.provider = provider;
    state.settings.model = model;
    markSettingsDirty();
    renderModelsSlot();
  }
  function onOverrideFieldInput(el) {
    var idx = Number(el.getAttribute('data-idx'));
    var field = el.getAttribute('data-override');
    if (!state.settings.remarkOverrides) state.settings.remarkOverrides = [];
    if (!state.settings.remarkOverrides[idx]) return;
    state.settings.remarkOverrides[idx][field] = el.value;
    markSettingsDirty();
  }
  function addOverride() {
    if (!Array.isArray(state.settings.remarkOverrides)) state.settings.remarkOverrides = [];
    state.settings.remarkOverrides.push({ from: '', to: '' });
    markSettingsDirty();
    renderOverridesList();
    var inputs = document.querySelectorAll('#override-list [data-override="from"]');
    if (inputs.length) { var last = inputs[inputs.length - 1]; try { last.focus(); } catch (e) { /* ignore */ } }
  }
  function deleteOverride(idx) {
    if (!Array.isArray(state.settings.remarkOverrides) || !state.settings.remarkOverrides[idx]) return;
    state.settings.remarkOverrides.splice(idx, 1);
    markSettingsDirty();
    renderOverridesList();
  }

  function validateSettingsDraft() {
    var s = state.settings;
    var nums = [
      ['concurrency', '并发数', 1, 8], ['batchSize', '每批消息数', 20, 1000],
      ['quoteTarget', '金句目标条数', GOLD_QUOTE_MIN, GOLD_QUOTE_MAX], ['threadTarget', '主线条数目标', THREAD_MIN, THREAD_MAX]
    ];
    for (var i = 0; i < nums.length; i++) {
      var key = nums[i][0], label = nums[i][1], min = nums[i][2], max = nums[i][3];
      var raw = str(s[key]).trim();
      if (raw === '' || !/^-?\d+$/.test(raw)) return '「' + label + '」需要填写 ' + min + '–' + max + ' 之间的整数。';
      var n = Number(raw);
      if (n < min || n > max) return '「' + label + '」需要在 ' + min + '–' + max + ' 之间。';
    }
    var ov = Array.isArray(s.remarkOverrides) ? s.remarkOverrides : [];
    for (var j = 0; j < ov.length; j++) {
      var from = str(ov[j] && ov[j].from).trim(), to = str(ov[j] && ov[j].to).trim();
      if (from && !to) return '映射规则第 ' + (j + 1) + ' 条缺少「合规展示昵称」。';
      if (!from && to) return '映射规则第 ' + (j + 1) + ' 条缺少「备注名 / 可识别片段」。';
    }
    if (!s.outputHtml && !s.outputPng) return '至少保留一种输出格式（HTML 或 PNG）。';
    return '';
  }
  function collectSettingsPayload() {
    var s = state.settings;
    var ov = (Array.isArray(s.remarkOverrides) ? s.remarkOverrides : []).map(function (o) {
      return { from: str(o && o.from).trim(), to: str(o && o.to).trim() };
    }).filter(function (o) { return o.from && o.to; });
    return {
      weflowCliPath: str(s.weflowCliPath).trim(),
      weflowConfigPath: str(s.weflowConfigPath).trim(),
      venvPythonPath: str(s.venvPythonPath).trim(),
      renderPythonPath: str(s.renderPythonPath).trim(),
      preferGroupNick: true,
      /* 留空原样传空串，由宿主/引擎自动推断本人昵称；不再回落为硬编码「我」。 */
      selfLabel: str(s.selfLabel).trim(),
      remarkOverrides: ov,
      provider: str(s.provider) || DEFAULT_MODEL.provider,
      model: str(s.model) || DEFAULT_MODEL.model,
      concurrency: clampInt(s.concurrency, 1, 8, 5),
      batchSize: clampInt(s.batchSize, 20, 1000, 60),
      profilesEnabled: s.profilesEnabled !== false,
      groupEnabled: s.groupEnabled !== false,
      quoteTarget: clampInt(s.quoteTarget, GOLD_QUOTE_MIN, GOLD_QUOTE_MAX, GOLD_QUOTE_DEFAULT),
      threadTarget: clampInt(s.threadTarget, THREAD_MIN, THREAD_MAX, THREAD_DEFAULT),
      thinking: !!s.thinking,
      outputDir: str(s.outputDir).trim(),
      outputHtml: s.outputHtml !== false,
      outputPng: s.outputPng !== false,
      scanMojibake: s.scanMojibake !== false,
      scanCodeChars: s.scanCodeChars !== false,
      scanNickCompliance: true /* 强制开启，永不发送 false */
    };
  }
  async function saveSettings() {
    if (state.saving) return;
    var err = validateSettingsDraft();
    if (err) { toast(err, 'error', 6500); return; }
    var payload = collectSettingsPayload();
    state.saving = true;
    syncDirtyUI();
    renderDeps(false);
    try {
      var resp = await apiPost('/settings', { settings: payload });
      var merged = Object.assign({}, state.serverSettings || {}, payload, (resp.settings && typeof resp.settings === 'object') ? resp.settings : {});
      state.saving = false;
      state.serverSettings = normSettings(merged);
      state.settings = clone(state.serverSettings);
      state.settingsDirty = false;
      toast('设置已保存', 'ok');
      renderSettings(true);
      refreshState({ silent: true });
    } catch (e) {
      state.saving = false;
      toast('保存失败：' + (errText(e) || '请稍后重试'), 'error', 7000);
      syncDirtyUI();
      renderDeps(false);
    }
  }
  function discardSettings() {
    if (state.saving) return;
    state.settings = clone(state.serverSettings || defaultSettings());
    state.settingsDirty = false;
    state.settingsStale = false;
    renderSettings(true);
    toast('已撤销未保存的更改。', 'info');
  }

  /* ------------------------------------------------------------------ *
   * 依赖 / 模型 / 群列表 加载
   * ------------------------------------------------------------------ */
  async function fetchDeps() {
    /* 依赖接口的顶层 ok 表示「环境是否全部就绪」，不是接口成功与否：
     * 即使 ok:false，只要带回 items 就应按逐项结果展示，而不是当接口报错。 */
    try {
      var r = await rawRequest('GET', '/deps');
      var body = r.body;
      if (hasDepList(body)) {
        state.deps = normDeps(body);
        state.depsError = '';
      } else {
        var msg = errText(body && body.error) || (r.res && r.res.ok ? '' : '读取依赖状态失败（HTTP ' + r.res.status + '）');
        if (msg) state.depsError = msg;
        else state.deps = normDeps(body);
      }
    } catch (e) {
      state.depsError = errText(e) || '读取依赖状态失败';
    }
    renderDeps(false);
  }
  async function checkDeps() {
    if (state.checkingDeps || state.configuring) return;
    state.checkingDeps = true;
    state.depsError = '';
    state.configureLog = '';
    renderDeps(false);
    try {
      var r = await rawRequest('POST', '/check-deps', {});
      var body = r.body;
      if (!hasDepList(body) && (!r.res || !r.res.ok || !body)) {
        throw new Error(errText(body && body.error) || ('检测依赖失败（HTTP ' + (r.res ? r.res.status : '?') + '）'));
      }
      if (!hasDepList(body)) throw new Error(errText(body && body.error) || '检测结果格式异常，请稍后重试。');
      var nd = normDeps(body);
      state.deps = nd;
      toast(nd.allOk ? '检测完成：环境已就绪。' : '检测完成：还有 ' + nd.checks.filter(function (c) { return !c.ok; }).length + ' 项未就绪，请查看明细。', nd.allOk ? 'ok' : 'info');
    } catch (e) {
      state.depsError = errText(e) || '检测依赖失败';
      toast('检测失败：' + state.depsError, 'error');
    } finally {
      state.checkingDeps = false;
      renderDeps(false);
    }
  }
  async function configureEnv() {
    if (state.configuring || state.checkingDeps) return;
    if (state.saving) { toast('正在保存设置，请稍候再执行自动配置。', 'info'); return; }
    if (state.settingsDirty) { toast('有未保存的设置更改，请先保存或撤销，再执行自动配置。', 'info'); return; }
    state.configuring = true;
    state.depsError = '';
    state.configureLog = '';
    state.envSetup = Object.assign({}, normEnvSetup(state.envSetup || {}), { status: 'running', auto: false, step: '正在检查并配置本机环境…', progress: 3, log: ['开始检查本机依赖，已就绪的项目不会重复安装…'] });
    state.configureLog = state.envSetup.log.join('\n');
    renderDeps(false);
    try {
      var r = await rawRequest('POST', '/configure', {});
      var body = r.body;
      if (!body || typeof body !== 'object') throw new Error('自动配置失败（HTTP ' + (r.res ? r.res.status : '?') + '），服务返回内容无法解析。');
      if (!hasDepList(body) && (r.res && !r.res.ok || body.ok === false)) {
        throw new Error(errText(body.error) || '自动配置失败，请稍后重试。');
      }
      if (!hasDepList(body) && typeof body.ok !== 'boolean') {
        throw new Error(errText(body.error) || '自动配置返回内容不完整，请点击「重新检测」确认结果。');
      }
      var nd = normDeps(body);
      if (nd.checks.length) { state.deps = nd; state.depsError = ''; }
      var logArr = Array.isArray(body.log) ? body.log : (typeof body.log === 'string' ? body.log.split(/\r?\n/) : []);
      state.configureLog = logArr.filter(function (x) { return x !== null && x !== undefined && String(x).trim() !== ''; }).map(String).join('\n');
      if (nd.allOk) toast('自动配置完成：环境已就绪。', 'ok');
      else if (nd.checks.length) toast('自动配置已结束，但仍有 ' + nd.checks.filter(function (c) { return !c.ok; }).length + ' 项未就绪，请查看明细。', 'info', 6000);
      else toast('自动配置已结束，请查看下方结果。', 'info', 6000);
    } catch (e) {
      state.depsError = errText(e) || '自动配置失败';
      toast('自动配置失败：' + state.depsError, 'error', 8000);
    } finally {
      state.configuring = false;
      renderDeps(false);
      if (!state.depsError) fetchDeps();
      refreshState({ silent: true });
    }
  }
  async function loadModels() {
    state.models = { status: 'loading', list: [], error: '' };
    renderModelsSlot();
    try {
      var body = await apiGet('/models');
      var list = normalizeModels(body);
      if (!list.length) {
        state.models = { status: 'error', list: [], error: errText(body.error) || '可用模型列表为空' };
      } else {
        state.models = { status: 'ok', list: list, error: '' };
      }
    } catch (e) {
      state.models = { status: 'error', list: [], error: errText(e) || '读取模型列表失败' };
    }
    renderModelsSlot();
  }
  async function loadGroups() {
    if (state.groups.status === 'loading') return;
    state.groups = { status: 'loading', list: state.groups.list || [], error: '' };
    renderGroupsHelperSlot();
    if (state.editor.open) renderGroupSlot();
    try {
      var body = await apiGet('/groups');
      var arr = Array.isArray(body.groups) ? body.groups : [];
      state.groups = { status: 'ok', list: arr.map(normGroup).filter(function (g) { return g.id || g.name; }), error: '' };
    } catch (e) {
      state.groups = { status: 'error', list: [], error: errText(e) || '读取群列表失败' };
    }
    onGroupsChanged();
  }
  function onGroupsChanged() {
    renderGroupsHelperSlot();
    if (!state.editor.open) return;
    var ed = state.editor;
    if (state.groups.status === 'error') ed.groupMode = 'manual';
    else if (state.groups.status === 'ok') {
      if (!state.groups.list.length) ed.groupMode = 'manual';
      else if (ed.groupMode === 'list' && (ed.groupName || ed.groupId) && !findGroupInEditorList()) ed.groupMode = 'manual';
      else if (ed.groupMode === 'list') {
        var found = findGroupInEditorList();
        if (found) { ed.groupId = found.id || ''; ed.groupName = found.name || ''; }
      }
    }
    renderGroupSlot();
  }

  /* ------------------------------------------------------------------ *
   * 工作区流程
   * ------------------------------------------------------------------ */
  function toggleWsForm() {
    if (state.wsBusy) return;
    state.wsFormOpen = !state.wsFormOpen;
    state.wsError = '';
    if (state.wsFormOpen && !state.wsDraft) state.wsDraft = state.workspaceDir || '';
    renderWorkspace();
    renderHome();
    if (state.wsFormOpen) focusLater('#ws-dir-input');
  }
  async function pickWorkspace() {
    if (state.wsBusy) return;
    var picker = getDirPicker();
    if (!picker) {
      state.wsFormOpen = true;
      state.wsError = '';
      if (!state.wsDraft && state.workspaceDir) state.wsDraft = state.workspaceDir;
      renderWorkspace();
      renderHome();
      toast('当前环境不支持文件夹选择，请手动输入工作区绝对路径。', 'info');
      focusLater('#ws-dir-input', true);
      return;
    }
    var dir;
    try {
      dir = await picker();
    } catch (e) {
      toast('无法打开文件夹选择器：' + (errText(e) || '请改为手动输入路径'), 'error');
      return;
    }
    if (dir === null || dir === undefined || String(dir).trim() === '') return;
    state.wsDraft = String(dir);
    await submitWorkspace(dir);
  }
  async function submitWorkspace(dir) {
    if (state.wsBusy) return;
    dir = String(dir === null || dir === undefined ? '' : dir).trim().replace(/^"+|"+$/g, '');
    state.wsDraft = dir;
    if (!dir) {
      state.wsError = '请填写或选择工作区文件夹路径。';
      state.wsFormOpen = true;
      renderWorkspace(); renderHome();
      focusLater('#ws-dir-input');
      return;
    }
    state.wsBusy = true; state.wsError = '';
    renderWorkspace(); renderHome();
    try {
      var resp = await apiPost('/workspace', { dir: dir });
      state.workspaceDir = str(resp.workspaceDir || resp.dir || dir);
      state.hasWorkspace = true;
      state.wsBusy = false; state.wsFormOpen = false; state.wsDraft = '';
      toast('工作区已设置', 'ok');
      renderAll({ forceSettings: false });
      refreshState({ silent: true });
    } catch (e) {
      state.wsBusy = false;
      state.wsError = errText(e) || '设置工作区失败，请检查路径后重试。';
      state.wsFormOpen = true;
      renderWorkspace(); renderHome();
    }
  }

  /* ------------------------------------------------------------------ *
   * 轮询与状态应用
   * ------------------------------------------------------------------ */
  function applyServerState(st) {
    st = st && typeof st === 'object' ? st : {};
    var rawSettings = st.settings && typeof st.settings === 'object' ? st.settings : {};
    var wechatDir = str(st.wechatDataDir || rawSettings.wechatDataDir || state.rawWechatDir);
    state.rawWechatDir = wechatDir;
    var norm = normSettings(rawSettings);
    var hadBooted = state.booted;
    var serverChanged = !state.serverSettings || JSON.stringify(norm) !== JSON.stringify(state.serverSettings);
    state.serverSettings = norm;
    if (!hadBooted || !state.settingsDirty) {
      state.settings = clone(norm);
      if (hadBooted && serverChanged && state.settingsDirty === false) { /* 同步服务器端变更 */ }
    } else if (serverChanged) {
      state.settingsStale = true;
    }
    state.hasWorkspace = typeof st.hasWorkspace === 'boolean' ? st.hasWorkspace : !!(st.workspaceDir || rawSettings.workspaceDir);
    var wd = str(st.workspaceDir || rawSettings.workspaceDir || '');
    if (wd || !state.hasWorkspace) state.workspaceDir = wd;

    if (Array.isArray(st.presets)) state.presets = st.presets.map(normPreset).filter(function (p) { return !!p.id; });
    else if (!hadBooted) state.presets = [];

    if (Array.isArray(st.runs)) {
      var prevStatus = state.runStatus;
      state.runs = st.runs.filter(function (r) { return r && typeof r === 'object'; }).map(normRun);
      var newStatus = {};
      state.runs.forEach(function (r) { newStatus[r.id] = r.status; });
      if (hadBooted && prevStatus) {
        state.runs.forEach(function (r) {
          var prev = prevStatus[r.id];
          if (prev === 'queued' || prev === 'running') {
            if (r.status === 'done') {
              toast('报告已生成：' + (r.presetName || '分析任务') + (r.group ? '（' + r.group + '）' : '') + '，可在「任务与报告」查看。', 'ok', 5000);
            } else if (r.status === 'cancelled') {
              /* 用户主动终止，cancelRun 已提示，这里不再重复弹失败提示 */
            } else if (r.status === 'error') {
              toast('生成失败：' + (r.presetName || '分析任务') + ' — ' + (errText(r.error) || '请查看运行日志'), 'error', 8000);
            }
          }
        });
      }
      state.runStatus = newStatus;
    } else if (!hadBooted) {
      state.runs = [];
      state.runStatus = {};
    }

    if (st.envSetup && typeof st.envSetup === 'object') {
      var prevEnv = state.envSetup || {};
      var nextEnv = normEnvSetup(st.envSetup);
      state.envSetup = nextEnv;
      if (nextEnv.log && nextEnv.log.length) state.configureLog = nextEnv.log.join('\n');
      if (hadBooted && envIsBusy(prevEnv) && !envIsBusy(nextEnv)) {
        if (nextEnv.status === 'ready') toast(nextEnv.auto ? '首次自动配置完成：环境已就绪。' : '自动配置完成：环境已就绪。', 'ok', 5000);
        else if (nextEnv.status === 'attention') toast('自动配置已结束：' + (nextEnv.step || '仍有依赖未就绪') + '，请在「依赖与质检」查看明细。', 'info', 7000);
      }
    }
    if (st.deps && typeof st.deps === 'object' && !state.checkingDeps) {
      var nd = normDeps(st.deps);
      if (nd.checks.length) { state.deps = nd; state.depsError = ''; }
    }
  }

  function scheduleNextPoll() {
    clearTimeout(pollTimer);
    if (document.hidden) return;
    if (!state.booted) { pollTimer = setTimeout(pollTick, POLL_IDLE); return; }
    var busy = runBusyFromState() || !!state.busyPreset || state.configuring || state.checkingDeps || envIsBusy(state.envSetup);
    pollTimer = setTimeout(pollTick, busy ? POLL_BUSY : POLL_IDLE);
  }
  async function pollTick() {
    if (document.hidden) return;
    await refreshState({ silent: true });
  }
  async function refreshState(opts) {
    opts = opts || {};
    if (state.fetching) { state.pendingRefresh = true; return; }
    state.fetching = true;
    clearTimeout(pollTimer);
    try {
      var st = await apiGet('/state');
      var first = !state.booted;
      applyServerState(st);
      state.pollError = false; state.pollErrorMsg = '';
      state.bootError = '';
      if (first) {
        state.booted = true;
        state.tab = 'home';
        renderAll({ forceSettings: true });
        renderBoot();
        afterFirstLoad();
      } else {
        renderAll({ forceSettings: false });
        renderBoot();
      }
    } catch (e) {
      var msg = errText(e) || '无法读取插件状态';
      if (!state.booted) {
        state.bootError = msg;
        renderBoot();
      } else {
        state.pollError = true;
        state.pollErrorMsg = msg;
        renderConn();
      }
    } finally {
      state.fetching = false;
      if (state.pendingRefresh) {
        state.pendingRefresh = false;
        clearTimeout(pollTimer);
        pollTimer = setTimeout(pollTick, 40);
      } else {
        scheduleNextPoll();
      }
    }
  }
  function afterFirstLoad() {
    loadModels();
    loadTemplates();
    if (!state.deps && !envIsBusy(state.envSetup)) fetchDeps();
    // 首屏按磁盘实际文件校正历史记录（清理已被手工删除的报告）。
    apiPost('/runs/sync', {}).then(function (resp) {
      if (resp && Array.isArray(resp.runs)) {
        state.runs = resp.runs.map(normRun);
        state.runStatus = {};
        state.runs.forEach(function (r) { state.runStatus[r.id] = r.status; });
        renderHome();
      }
    }).catch(function () {});
  }
  function renderAll(opts) {
    opts = opts || {};
    applyTabVisibility();
    renderHeader();
    renderConn();
    renderWorkspace();
    renderHome();
    if (opts.forceSettings || !state.settingsDirty) renderSettings(!!opts.forceSettings);
    renderDeps(false);
    renderTplGen(false);
  }
  async function manualRefresh() {
    if (state.manualRefreshing) return;
    state.manualRefreshing = true;
    renderHeader();
    try { await refreshState({ silent: true }); } finally {
      state.manualRefreshing = false;
      renderHeader();
    }
    if (state.booted && state.pollError) toast('仍然无法连接插件服务：' + state.pollErrorMsg, 'error');
  }
  function retryBoot() {
    state.bootError = '';
    state.booted = false;
    renderBoot();
    refreshState({ silent: true });
  }

  /* ------------------------------------------------------------------ *
   * 首次加载骨架屏
   * ------------------------------------------------------------------ */
  function bootLoadingHTML() {
    return '<div class="boot-card">' +
      '<div class="boot-mark" aria-hidden="true">' + icon('chat') + '</div>' +
      '<div class="boot-title">微信聊天记录分析</div>' +
      '<div class="boot-text">正在读取工作区与预设…</div>' +
      '<div class="boot-bar"><span></span></div>' +
    '</div>';
  }
  function bootErrorHTML(msg) {
    return '<div class="boot-card">' +
      '<div class="boot-mark" aria-hidden="true">' + icon('alertCircle') + '</div>' +
      '<div class="boot-title">暂时无法读取插件状态</div>' +
      '<div class="boot-text boot-err-text">' + esc(msg || '插件服务没有响应') + '</div>' +
      '<div class="boot-text boot-err-sub">请确认插件服务正在运行，页面会自动重试。</div>' +
      '<button type="button" class="btn btn-primary boot-retry" data-action="retry-boot">' + icon('refresh') + '立即重试</button>' +
    '</div>';
  }
  function renderBoot() {
    var boot = byId('boot-root');
    if (!boot) return;
    var mode = state.booted ? 'hidden' : (state.bootError ? 'error' : 'loading');
    if (sig.bootMode === mode && mode !== 'error') {
      if (mode === 'hidden') boot.classList.add('is-hidden');
      return;
    }
    sig.bootMode = mode;
    if (mode === 'hidden') {
      boot.classList.remove('is-error');
      boot.classList.add('is-hidden');
      return;
    }
    boot.classList.remove('is-hidden');
    boot.classList.toggle('is-error', mode === 'error');
    boot.innerHTML = mode === 'loading' ? bootLoadingHTML() : bootErrorHTML(state.bootError);
  }

  /* ------------------------------------------------------------------ *
   * 事件处理
   * ------------------------------------------------------------------ */
  function onSettingFieldInput(el) {
    if (el.type === 'checkbox') return;
    onSettingTextInput(el, false);
  }

  function onInput(ev) {
    var el = ev.target;
    if (!el || !el.getAttribute) return;
    if (el.id === 'tpl-url-input' && state.tplGen) { state.tplGen.urlDraft = el.value; return; }
    if (el.id === 'tpl-prompt' && state.tplGen) { state.tplGen.prompt = el.value; return; }
    if (el.hasAttribute('data-setting')) { onSettingFieldInput(el); return; }
    if (el.hasAttribute('data-override')) { onOverrideFieldInput(el); return; }
    if (el.hasAttribute('data-ef')) {
      if (el.type === 'checkbox') return;
      var ed = state.editor;
      if (!ed.open) return;
      var f = el.getAttribute('data-ef');
      if (f === 'name' || f === 'role' || f === 'purpose' || f === 'adviceFocus' || f === 'description' || f === 'style' || f === 'from' || f === 'to' || f === 'lastNDays' || f === 'groupName' || f === 'groupId') {
        ed[f] = el.value; ed.touched = true; clearEditorError();
      }
      return;
    }
    if (el.hasAttribute('data-mod')) {
      var row = el.closest('[data-mod-idx]');
      if (!row) return;
      var idx = Number(row.getAttribute('data-mod-idx'));
      var m = state.editor.modules[idx];
      if (!m) return;
      m[el.getAttribute('data-mod')] = el.value;
      state.editor.touched = true;
      clearEditorError();
      return;
    }
    if (el.id === 'ws-dir-input') { state.wsDraft = el.value; return; }
  }

  function onEditorCheckbox(el) {
    var ed = state.editor;
    if (!ed.open) return;
    var f = el.getAttribute('data-ef');
    if (f === 'outputHtml') ed.outputHtml = !!el.checked;
    else if (f === 'outputPng') ed.outputPng = !!el.checked;
    var card = el.closest('.check-card');
    if (card) card.classList.toggle('is-checked', !!el.checked);
    ed.touched = true;
    clearEditorError();
  }
  function onEditorTimeChange(el) {
    var ed = state.editor;
    if (!ed.open) return;
    var v = el.value;
    if (!MODE_ALIAS[v]) return;
    ed.timeRange = MODE_ALIAS[v];
    if (ed.timeRange === 'custom') {
      var today = new Date();
      if (!ed.from) ed.from = ymd(addDays(today, -6));
      if (!ed.to) ed.to = ymd(today);
    }
    if (ed.timeRange === 'lastN') {
      if (!ed.lastNDays || !/^\d+$/.test(str(ed.lastNDays))) ed.lastNDays = '7';
    }
    ed.touched = true;
    clearEditorError();
    renderTimeExtra();
  }
  function onEditorGroupSelect(el) {
    var ed = state.editor;
    if (!ed.open) return;
    var v = String(el.value || '');
    if (v === '') { ed.groupId = ''; ed.groupName = ''; }
    else if (v === '__manual__') { ed.groupMode = 'manual'; renderGroupSlot(); focusLater('#ed-group-name', true); return; }
    else {
      var g = findGroupByValue(v);
      if (g) { ed.groupId = g.id || ''; ed.groupName = g.name || ''; }
      else { ed.groupId = ''; ed.groupName = v.replace(/^name:/, ''); }
    }
    ed.touched = true;
    clearEditorError();
  }

  function onChange(ev) {
    var el = ev.target;
    if (!el || !el.getAttribute) return;
    if (el.id === 'tpl-file-input') { if (el.files) tplAddSources(el.files, 'file'); el.value = ''; return; }
    if (el.id === 'tpl-image-input') { if (el.files) tplAddSources(el.files, 'image'); el.value = ''; return; }
    if (el.hasAttribute('data-editor-time')) { onEditorTimeChange(el); return; }
    if (el.hasAttribute('data-editor-group')) { onEditorGroupSelect(el); return; }
    if (el.hasAttribute('data-template-choice')) { applyTemplateChoice(el.value); return; }
    if (el.hasAttribute('data-ef')) {
      if (el.type === 'checkbox') { onEditorCheckbox(el); return; }
      /* 文本/日期/数字的 change 与 input 等价，确保日期选择后状态同步 */
      var evt = el.hasAttribute('data-mod') ? el : el;
      if (evt.hasAttribute('data-ef')) {
        var ed = state.editor;
        if (!ed.open) return;
        var f = el.getAttribute('data-ef');
        if (f === 'name' || f === 'role' || f === 'purpose' || f === 'adviceFocus' || f === 'description' || f === 'style' || f === 'from' || f === 'to' || f === 'lastNDays' || f === 'groupName' || f === 'groupId') {
          ed[f] = el.value; ed.touched = true; clearEditorError();
        }
      }
      return;
    }
    if (el.hasAttribute('data-mod')) {
      var row = el.closest('[data-mod-idx]');
      if (!row) return;
      var m = state.editor.modules[Number(row.getAttribute('data-mod-idx'))];
      if (m) { m[el.getAttribute('data-mod')] = el.value; state.editor.touched = true; clearEditorError(); }
      return;
    }
    if (el.hasAttribute('data-override')) { onOverrideFieldInput(el); return; }
    if (el.hasAttribute('data-setting')) {
      if (el.type === 'checkbox') { onSettingCheckbox(el); return; }
      onSettingTextInput(el, true);
      return;
    }
    if (el.id === 'ui-group-select') { state.uiPrefGroup = el.value; return; }
    if (el.id === 'model-select') { onModelSelectChange(el); return; }
  }

  function updateSetNavActive(clicked) {
    var links = document.querySelectorAll('.set-nav .set-link');
    for (var i = 0; i < links.length; i++) links[i].classList.toggle('is-active', links[i] === clicked);
  }

  function handleAction(action, el, ev) {
    switch (action) {
      case 'switch-tab': switchTab(el.getAttribute('data-tab')); break;
      case 'manual-refresh': manualRefresh(); break;
      case 'retry-boot': retryBoot(); break;
      case 'pick-workspace': pickWorkspace(); break;
      case 'toggle-ws-form': toggleWsForm(); break;
      case 'copy-path': copyText(el.getAttribute('data-path') || ''); break;
      case 'copy-email': copyText('hello@haozilinag.com', '邮箱已复制到剪贴板', '复制失败，请手动选中邮箱地址复制。'); break;
      case 'copy-qq': copyText('248780384', 'QQ 群号已复制到剪贴板', '复制失败，请手动选中 QQ 群号复制。'); break;
      case 'open-editor-new': openEditor(blankPresetForNew(), 'new'); break;
      case 'quick-preset': openQuickTemplate(el.getAttribute('data-kind')); break;
      case 'edit-preset': { var p = findPreset(el.getAttribute('data-id')); if (p) openEditor(clone(p), 'edit'); else toast('找不到该预设，可能已被删除。', 'error'); break; }
      case 'duplicate-preset': { var p2 = findPreset(el.getAttribute('data-id')); if (p2) openEditor(clone(p2), 'duplicate'); else toast('找不到该预设，可能已被删除。', 'error'); break; }
      case 'delete-preset': askDeletePreset(el.getAttribute('data-id')); break;
      case 'run-preset': launchRun(el.getAttribute('data-id'), null); break;
      case 'scroll-runs': scrollToRuns(); break;
      case 'close-editor': requestCloseEditor(); break;
      case 'editor-backdrop': if (ev.target === el) requestCloseEditor(); break;
      case 'save-preset': saveEditor(); break;
      case 'add-module': addModule(); break;
      case 'del-module': deleteModule(Number(el.getAttribute('data-idx'))); break;
      case 'move-module': moveModule(Number(el.getAttribute('data-idx')), Number(el.getAttribute('data-dir'))); break;
      case 'toggle-module': toggleModule(Number(el.getAttribute('data-idx'))); break;
      case 'editor-group-manual': setEditorGroupMode('manual'); break;
      case 'editor-group-list': setEditorGroupMode('list'); break;
      case 'editor-groups-refresh': loadGroups(); break;
      case 'reveal-run': revealRun(el.getAttribute('data-id')); break;
      case 'view-report': openReportViewer(el.getAttribute('data-id'), el.getAttribute('data-kind')); break;
      case 'close-viewer': if (ev.target === el) closeReportViewer(); break;
      case 'close-viewer-btn': closeReportViewer(); break;
      case 'delete-run': deleteRun(el.getAttribute('data-id')); break;
      case 'cancel-run': cancelRun(el.getAttribute('data-id')); break;
      case 'rebuild-run': { var r = findRun(el.getAttribute('data-id')); if (r) launchRun(r.presetId, r.id); else toast('找不到该任务记录。', 'error'); break; }
      case 'open-tplgen': openTplGen(); break;
      case 'tplgen-close': closeTplGen(); break;
      case 'tplgen-backdrop': if (ev.target === el) closeTplGen(); break;
      case 'tpl-pick-file': { var fi = byId('tpl-file-input'); if (fi) fi.click(); break; }
      case 'tpl-pick-image': { var ii = byId('tpl-image-input'); if (ii) ii.click(); break; }
      case 'tpl-add-url': addTplUrl(); break;
      case 'tpl-remove-source': removeTplSource(Number(el.getAttribute('data-idx'))); break;
      case 'tpl-generate': submitGenerateTemplate(); break;
      case 'tpl-apply-generated': applyGeneratedTemplate(); break;
      case 'logs-toggle': toggleLogs(el.getAttribute('data-id')); break;
      case 'toggle-setting': onToggleSetting(el); break;
      case 'settings-save': saveSettings(); break;
      case 'settings-discard': discardSettings(); break;
      case 'add-override': addOverride(); break;
      case 'del-override': deleteOverride(Number(el.getAttribute('data-idx'))); break;
      case 'deps-recheck': checkDeps(); break;
      case 'deps-configure': configureEnv(); break;
      case 'models-retry': loadModels(); break;
      case 'settings-groups-refresh': loadGroups(); break;
      case 'confirm-ok': runConfirmAction(); break;
      case 'confirm-cancel': cancelConfirm(); break;
      case 'confirm-backdrop': if (ev.target === el) cancelConfirm(); break;
      case 'toast-dismiss': dismissToast(el.getAttribute('data-id')); break;
      default: break;
    }
  }

  function onClick(ev) {
    var target = ev.target;
    if (!target || !target.closest) return;
    var setLink = target.closest('a.set-link');
    if (setLink) { updateSetNavActive(setLink); return; }
    var el = target.closest('[data-action]');
    if (!el) return;
    handleAction(el.getAttribute('data-action'), el, ev);
  }

  function trapFocus(ev) {
    var container = null;
    if (state.confirm) container = $('#confirm-root .confirm-card');
    else if (state.editor.open) container = $('#modal-root .modal');
    if (!container) return;
    var nodes = container.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
    var focusables = [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n.offsetParent !== null || n === document.activeElement) focusables.push(n);
    }
    if (!focusables.length) { ev.preventDefault(); return; }
    var first = focusables[0], last = focusables[focusables.length - 1];
    var active = document.activeElement;
    if (ev.shiftKey) {
      if (active === first || !container.contains(active)) { ev.preventDefault(); try { last.focus(); } catch (e) { /* ignore */ } }
    } else {
      if (active === last || !container.contains(active)) { ev.preventDefault(); try { first.focus(); } catch (e) { /* ignore */ } }
    }
  }

  function onKeyDown(ev) {
    var key = ev.key;
    if (key === 'Escape') {
      if (state.confirm) { ev.preventDefault(); cancelConfirm(); return; }
      if (state.editor.open) { ev.preventDefault(); requestCloseEditor(); return; }
      if (state.viewer) { ev.preventDefault(); closeReportViewer(); return; }
    }
    if (key === 'Tab') { trapFocus(ev); return; }
    if (key === 'Enter' && ev.target && ev.target.id === 'tpl-url-input') {
      ev.preventDefault(); addTplUrl(); return;
    }
    if ((key === 'Enter' || key === ' ') && ev.target && ev.target.closest) {
      var btnLike = ev.target.closest('[data-action][role="button"]');
      if (btnLike && btnLike.tagName !== 'BUTTON' && btnLike.tagName !== 'A') {
        ev.preventDefault();
        btnLike.click();
      }
    }
  }

  function onSubmit(ev) {
    var form = ev.target;
    if (!form || !form.getAttribute) return;
    if (form.getAttribute('data-form') === 'workspace') {
      ev.preventDefault();
      var dir = state.wsDraft;
      var input = form.querySelector('input[name="dir"]');
      if (input) dir = input.value;
      submitWorkspace(dir);
    }
  }

  async function copyText(text, okMsg, failMsg) {
    text = str(text);
    if (!text) return;
    var ok = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch (e) { ok = false; }
    if (!ok) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch (e) { ok = false; }
    }
    toast(ok ? (okMsg || '路径已复制到剪贴板') : (failMsg || '复制失败，请手动选中路径复制。'), ok ? 'ok' : 'error');
  }

  function onVisibilityChange() {
    if (document.hidden) {
      clearTimeout(pollTimer);
    } else if (state.booted) {
      pollTick();
    } else {
      pollTick();
    }
  }

  function bindListeners() {
    document.addEventListener('click', onClick);
    document.addEventListener('input', onInput);
    document.addEventListener('change', onChange);
    document.addEventListener('submit', onSubmit);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', function () { if (state.booted && !document.hidden && !document.getElementById('confirm-root').innerHTML) { /* 不强制刷新，等待轮询即可 */ } });
  }

  /* ------------------------------------------------------------------ *
   * 启动
   * ------------------------------------------------------------------ */
  async function init() {
    bindListeners();
    renderBoot();
    renderToasts();
    await refreshState({ initial: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  /* 调试钩子（只读状态，供排障使用） */
  try { window.__WA_UI__ = { state: state, refresh: function () { return refreshState({ silent: true }); } }; } catch (e) { /* ignore */ }
})();
