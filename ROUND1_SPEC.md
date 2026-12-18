# wechat-analysis 优化实施规格（内部，三端共享契约）

先读 `OPTIMIZATION_CONTRACT.md`；本文件补充**精确的当前代码事实**与**跨端一致的键名/路由**，避免各端各写一套。

## 0. 不可回退的既有修复
`index.js` 模块级 `let sharedState = null; let bootstrapped = false;` 已修复「重复 inject 回调 → 误标宿主重启中断 + 孤儿 executeRun 后台写报告刷日志」。所有改动必须保留：
- `state` 保持在模块级，不得移回 `registerRoutes` 内部。
- 启动清理（running/queued → error）与 `reconcileRuns` 必须留在 `if (!bootstrapped) { bootstrapped = true; ... }` 内。

## 1. 跨端共享契约

### 1.1 终止 / 取消
- 路由：`POST /wechat-analysis/api/runs/:id/cancel`（`auth:'required'`，在 `handle` 内分发）。body 可空。
- 校验 `SAFE_ID=/^[A-Za-z0-9_-]+$/`；非 running/queued 返回 `409 {code:'run_not_active', error:'任务不在运行状态，无法终止。'}`。
- 宿主模块级 `const runningControllers = new Map()`；`startRun` 时 `const ac = new AbortController(); runningControllers.set(run.id, ac)`，finally 里 `runningControllers.delete(run.id)`。
- 处理：`run.status='cancelled'; run.stage='已终止'; run.error='用户主动终止'; run.finishedAt=nowIso(); log(run,'任务已被用户终止')` → `ac.abort()` → `await persist()` → `{ok:true, run:publicRun(run)}`。
- 客户端 `normRun` 当前把 `cancelled/canceled/aborted → error`；新增独立映射 `cancelled → 'cancelled'`，`STATUS_LABELS.cancelled='已终止'`，避免与真失败混淆。卡片样式可复用 `.status-error` 或加 `.status-cancelled`。
- 客户端按钮在 `activeRunHTML`（app.js:833-853）内，仅 queued/running 显示：`data-action="cancel-run" data-id="<id>"`；`handleAction` 新 case：先 `confirm('确定要终止这次生成吗？已生成的中间结果不会保留。')`，再 `apiPost('/runs/<id>/cancel', {})`，成功后 `refreshState()` + toast「任务已终止。」。

### 1.2 取消信号贯穿（宿主）
- `executeRun(runId, svc, state, helpers, signal)`（当前签名无 signal）。
- `callLLM(svc, settings, userText, helpers, run, label, signal)`：内部 300s `AbortController` 保留；增加 `signal?.addEventListener('abort', () => controller.abort(), {once:true})`；外部取消时让 `llm.stream` 抛 AbortError。
- `runCmd(exe, args, timeoutMs = 120000, signal)`：`spawn` 后 `signal?.addEventListener('abort', () => child.kill('SIGKILL'), {once:true})`。
- `mapLimit(items, limit, fn, signal)`（当前 L1307-1318）：worker 抛 AbortError 时**立即向外抛**，不再吞成 `{__error}`。
- `executeRun` catch：`isAbort(e)` 时只记日志，不写报告、不标 done、不产生 error toast；finally 仍 persist。
- 所有写文件前检查 `if (signal.aborted || run.status === 'cancelled') return;`（至少 analysis.json / report.html / report.png / qc.json 四处）。
- `serveGenerateTemplate` 已有自己的 180s controller，不需接 run signal。

### 1.3 任务过程落盘
- `helpers.log(run, msg)`（当前 L479-484）每次追加到 `<workspaceDir>/reports/<run.id>/任务过程.md`，行格式 `- [YYYY-MM-DD HH:MM:SS] msg`，本地时间。写失败静默（try/catch）。
- `reconcileRuns` 不得把 `任务过程.md` 当 junk；`serveDeleteRun` 随目录一起删。

### 1.4 分析风格（ style ）
- 宿主 `STYLES`（6 项，值为中文 system 前缀，只改语气/取向，不改 JSON 结构）：
  - `neutral` 中立客观（空前缀）
  - `sharp` 毒舌——犀利、一针见血、适度讽刺，但不人身攻击
  - `calm` 冷静克制——剥离情绪、只谈事实与结构
  - `contrarian` 杠精——刻意质疑主流共识、找反例与漏洞
  - `affirmative` 肯定——多看积极面、强调建设性
  - `sycophant` 舔狗——夸张吹捧、花式夸赞（仅娱乐取向，仍不得捏造事实）
- `normalizePreset(raw)` 补 `style`（默认 `neutral`，别名映射 毒舌→sharp 等）；`publicRun` 的 presetSnapshot 保留。
- 注入点：`ANALYST_SYSTEM`（L1218-1225）开头拼 `STYLES[preset.style] || ''`，放在「只输出 JSON」约束**之前**。
- `serveGenerateTemplate` 的 system 同样接受 body.style 注入，风格不破坏 `{name,description,modules}` 结构。
- 客户端编辑器 `editorHTML`（app.js:1721-1768）新增「分析风格」`<select data-ef="style">`，6 项 label 用中文；`blankEditor`/`blankPresetForNew`/`openEditor`/`buildEditorPayload` 同步带 style；`QUICK_TEMPLATES` 每项可带 `style`。

### 1.5 并行提速
- `analyze(clean, preset, settings, svc, helpers, run, signal)`（当前 L1353-1546，签名加 signal）。
- 片段概览（Stage1）完成后，**群级深读 / 成员画像 / 自定义模块** 三组用 `Promise.all` 并发（当前是顺序执行）。
- 组内仍用 `mapLimit`；默认 `concurrency` 由 3 改 **5**，`normalizeSettings` clamp **1-8**（当前 1-16）。
- 每组开始/完成各写一条日志；总日志不超过 MAX_LOGS。

### 1.6 QC 键名（engine 与 host 必须一致）
engine/qc.py 的 `checks[]` 使用这些 `key`：
- 硬失败集合（host 据此拦交付）：`name`、`duplicate`、`profile_empty`
- 仅警告：`mojibake`、`code`、`degraded`、`quote_truncation`、`timestamp`
每条含 `{key,label,ok,severity:'error'|'warn',detail}`。
host 当前只对 `name` 硬失败（index.js:1696-1699），改为遍历硬失败集合；警告只记录不拦截。
`run.report.qc.checks` 保留全部键，供报告渲染区分 warn/error。

## 2. 写作用域（互不重叠）
- **impl-host**：仅 `C:\DeepSeek works\插件创造\wechat-analysis\index.js`。
- **impl-client**：仅 `C:\DeepSeek works\插件创造\wechat-analysis\dist\app.js`、`app.css`、`index.html`。
- **impl-engine**：仅 `C:\DeepSeek works\插件创造\wechat-analysis\engine\*.py` 与 `engine\template_report.html`。
- `client.js` 本轮不动。

## 3. 验证口径
- 每个 JS：`node --check <file>`；每个 Python：`python -m py_compile <file>`。
- 不改前端构建产物入口（仍是 `dist/app.js` 单文件）。
- 用户要求「不操作电脑」，端到端由用户完成；实现方只做文件级验证。
