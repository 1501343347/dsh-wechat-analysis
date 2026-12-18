# wechat-analysis 优化轮次契约（内部，不交付用户）

目标：10 轮优化，逐项解决用户 m10466 的 8 项要求。操作力求简洁，不一味做加法。

## 落点分工（写作用域不重叠）
- `index.js`（宿主）：并行分析、取消信号与路由、分析中台（进度/日志落盘）、风格模板、设置去重、QC 判定、模板生成。
- `dist/app.js` + `dist/app.css` + `dist/index.html`（客户端）：终止按钮+二次确认、模板快选与风格选择、设置去重展示、报告查看器小修。
- `engine/*.py` + `engine/template_report.html`（Python）：真实本地时间戳、长文结构化渲染、QC 增强。
- `client.js`：仅当桥接需要改动时才动；本轮尽量不动。

## 关键契约（必须一致）

### 1) 取消
- 宿主模块级 `const runningControllers = new Map()`；`startRun` 时 `const ac = new AbortController(); runningControllers.set(run.id, ac)`。
- `executeRun(run.id, svc, state, helpers, ac.signal)`；所有 `llm.stream({..., signal})` 传该 signal；Python 子进程用 `spawn` 并 `ac.signal.addEventListener('abort', ()=>child.kill())`。
- 路由 `POST /api/runs/:id/cancel` → 校验 SAFE_ID，run 仅 running/queued 可取消：设置 `status:'cancelled'`, `stage:'已终止'`, `error:'用户主动终止'`, `finishedAt`, `log('任务已被用户终止')`，`ac.abort()`，persist；返回 `{ok:true, run:publicRun(run)}`。非运行态返回 409 code `run_not_active`。
- 客户端按钮 `data-action="cancel-run"`，`confirm('确定要终止这次生成吗？已生成的中间结果不会保留。')` 后 POST `/api/runs/<id>/cancel`。

### 2) 并行分析
- `analyze(messages, speakers, meta, preset, modules, helpers, signal)` 内部：
  - 通用并发执行器 `mapLimit(items, limit, worker, signal)`；每个 worker 调 `llm.stream`，遇 AbortError 立即抛出并让整批失败。
  - 并发上限 = `state.settings.concurrency || 5`（设置项，默认 5，范围 1-8）。
  - 片段概览、成员画像、自定义模块都走 mapLimit；群级深读在片段概览之后执行（依赖其输出）。
  - 每完成一个任务 `helpers.log(run, ...)` + 可选 `helpers.progress()`。
- 保留 fail-closed：`degraded` 中服务级错误仍必须抛错（已有守卫不动）。
- 取消时不得写报告、不得标记 done；`executeRun` 捕获 AbortError 后只记录 cancelled。

### 3) 进度/任务过程落盘
- 每次 `helpers.log(run,msg)` 追加到 `runDir(state,run.id)/任务过程.md`（Markdown，带本地时间戳与阶段），失败不抛错。
- `analysis.json` / `report.html` / `report.png` 仍在 runDir；历史同步 `reconcileRuns` 不把这些文件当 junk 删除。

### 4) 时间戳
- `analysis.json.generatedAt` 保持 UTC ISO（`toISOString()`）。
- Python 渲染时统一用 `datetime.fromisoformat(...).astimezone()` 输出本地时间 `YYYY-MM-DD HH:MM`，禁止直接切 ISO 前 16 字符。禁止出现"分析产出时间 01:07"这种 UTC 直显。

### 5) 报告长文结构化
- 模块 `content` 可能是单个长字符串（旧数据）或数组（新数据）。渲染时：
  - 字符串按 `/(?:^|\s)(\d+)[.、．]\s*/` 切成条目，每条单独 `<div class="mod-item">`；保留"依据："作为 `<span class="mod-evidence">`。
  - 数组则每条一个 `mod-item`，支持 `title`/`text`/`evidence`。
  - 段落过长（>160 字）按句读插 `<br>` 或分段，不做截断。
- 质检区区分"降级"（warn）与"硬失败"（error）；无硬失败且降级数=0 才显示绿"质检通过"。

### 6) 模板与风格
- 宿主 `STYLES` 映射：neutral 中立 / sharp 毒舌 / calm 冷静 / contrarian 杠精 / affirmative 肯定；值是一段中文 system 前缀，注入所有分析提示词（不注入 JSON 结构指令，只改语气/取向）。
- 预设导出/快照增加 `style` 字段（默认 neutral）；`normalizePreset` 补齐。
- 客户端预设编辑器新增「分析风格」下拉（5 项）与「从模板创建」下拉（内置模板 + 已有预设名）。
- 内置模板 `BUILTIN_TEMPLATES` 的 3 个模板（weekly/people/full）均使用 defaultModules 结构；生成模板结果校验 modules 长度 2-8 且 requirement 非空。

### 7) 设置与模块去重
- 设置区只保留：工作区目录、时间范围、并发数（concurrency）、分析模型（只读显示）、每日自动报告等"全局/运行"项。
- "模块数量/成员画像上限/金句数量"这类**内容口径**移到模板模块的 requirement 文本；若设置里仍有这类字段，渲染时隐藏并在保存时不再写入。
- 具体重叠字段以 mapper-client / mapper-host 报告为准，实施时列清单再删。

### 8) QC 增强
- 新增检查：模块内容是否与 mainThreads 高度重复（>70% 字符重合→error）、金句是否为原文整段截断（超 200 字且无标点→warn）、成员画像是否空占位（traits/topics 全空→error）、degraded 非空→warn、时间戳是否 UTC 直显（报告文本匹配 `\b\d{2}:\d{2}\b` 与 generatedAt 小时不符→warn）。
- QC 结果写回 `analysis.json.qc`，供报告渲染；硬失败阻止 done。

## 验证清单
- 三个 JS 文件 `node --check`；Python `python -m py_compile`。
- 宿主改动后 remove+install bundle；客户端改动只需刷新（本轮用户要求不操作电脑，验证以文件/HTTP 读取为主）。
- 检查 `/api/templates`、`/api/runs/:id/cancel`、`/api/state` 返回结构。
