<p align="center">
  <a href="https://github.com/no-drool-cat/dsh-wechat-analysis">
    <img src="docs/assets/screenshots/home-hero.png" alt="微信聊天记录分析 · 把群聊里的声音，整理成值得细读的报告">
  </a>
</p>

<h1 align="center">微信聊天记录分析</h1>
<h3 align="center">把几千条群聊，变成有观点、有证据、有行动的中文洞察报告。</h3>

<p align="center">
  <a href="#安装与开始"><img alt="DeepSeek Harness Plugin" src="https://img.shields.io/badge/DeepSeek%20Harness-Plugin-c4552d?style=flat-square"></a>
  <img alt="10 role templates" src="https://img.shields.io/badge/Templates-10%20roles-b0895a?style=flat-square">
  <img alt="HTML and PNG export" src="https://img.shields.io/badge/Export-HTML%20%2B%20PNG-3f765f?style=flat-square">
  <img alt="MIT License" src="https://img.shields.io/badge/License-MIT-6f5b4b?style=flat-square">
</p>

> 群聊里的信息从来不缺。缺的是有人把散落的信号收拢起来：谁在推动事情，哪些共识已经形成，哪里还有没被回应的声音，以及下一步值得做什么。

**微信聊天记录分析（WeChat Group Digest）** 是一个为 [DeepSeek Harness](https://github.com/deepseek-ai/DeepSeek-Harness) 打造的中文群聊洞察插件。它不只替你「总结一下」，而是从你真正关心的读者角色和报告目的出发，把聊天记录整理成一份可以直接阅读、可以分享、也可以拿去行动的报告：

- 群主想看群为什么冷、下周怎么提活；
- 管理员想判断摩擦升级的信号和介入的分寸；
- 活动策划想从闲聊里找到下一次活动的真实需求；
- 创作者想找有信息增量的选题与素材；
- 品牌想听清用户到底在夸什么、抱怨什么；
- 新成员想用五分钟补课，自然加入话题；
- 项目组想追清哪些决定已经拍板、哪些承诺还没闭环。

同一份群聊，换一个读者、换一个目的，就应该得到一份不同的报告。这就是这套模板和报告引擎的出发点。

## 联系作者

用着顺手，或者遇到了问题，都欢迎来聊聊：使用反馈、问题交流、模板建议或定制需求，可以通过以下方式联系我。

- **邮箱：** [hello@haozilinag.com](mailto:hello@haozilinag.com)
- **QQ 交流群：** 248780384（扫码加入）

<p><img src="dist/contact/qq-group.png" width="180" height="180" alt="QQ 群 248780384 的二维码"></p>

## 为什么值得装

- **为读者而写，不只为群而写。** 10 套角色模板各自定义了读者、目的、分析模块与建议重点，不是把同一份摘要换个名字。
- **先给结论，再展开证据。** 开篇一句话回答报告目的，配合关键数字与活跃图表；之后才是讨论主线、金句、专题、画像和热点。
- **关键判断尽量有据可查。** 谁提出了什么、谁在推动、当时怎么说的，都尽量回落到带时间和昵称的原话，不放飞模型脑补。
- **建议从数据里长出来。** 每份报告末尾都有针对报告目的的专业建议：针对什么现象、依据是什么、具体怎么做、怎么判断有效。
- **模板会越用越贴合你。** 既有开箱即用的默认结构，也能让 Agent 解析一份已有报告、图片或网页，把它的分析框架变成你的新模板。
- **安装后不用先啃命令行。** 首次启动自动检测运行环境，缺什么就按顺序自动补齐；进度、已做的每一步以及确实需要人工处理的项目都会如实显示。

<p align="center"><sub>本 README 中的所有界面与报告截图，均由真实插件前端与内置报告引擎渲染，使用的是合成演示数据（群名、成员、对话均为虚构，模型标识为 synthetic-demo）；模板生成器弹窗中的模型回复为 mock 示例。不含任何真实聊天记录。</sub></p>

## 界面实拍

### 选一个角色，直接开一份报告

每张预设卡片都写清 **读者、目的、建议重点、分析专题与时间范围**。点「生成报告」之前，你就知道这份报告要为谁解决什么问题。

![预设与报告卡片：展示两份合成示例预设的读者、目的、建议重点与分析专题](docs/assets/screenshots/presets.png)

### 不会写模板？把你认可的样例交给 Agent

点「生成模板」，上传已有报告文件、图片或粘贴网页链接，再补一句你的要求。插件会把它解析成结构化模板：适用角色、报告目的、建议重点，以及可启用的分析专题。预览后可以一键带入新建预设继续调整。

![模板生成器：演示从网页样例生成「社群活动 · 从讨论到落地」模板，包含适用角色、报告目的、建议重点与三个分析专题](docs/assets/screenshots/template-generator.png)

十套内置模板全部陈列在模板库中，从氛围组到知识官，各有自己的问题意识和建议口径：

![内置模板库：十张角色模板卡片](docs/assets/screenshots/templates-gallery.png)

### 生成的报告，直接留在应用里看

完成分析后，可在应用内打开 HTML 报告或全高 PNG 长图；也可以打开输出目录，把自包含的 HTML 与长图拿去归档、分享或打印。

![应用内报告查看器：顶部可下载或关闭，正文为合成示例群「周末出逃计划」的提活复盘报告](docs/assets/screenshots/report-viewer.png)

## 报告里有什么

一份报告不是「一段长摘要 + 一个发言排行榜」。从打开到读完，它按你关心的顺序展开。

### 一句话结论，先回答你最关心的问题

核心综述直接给出面向报告目的的判断，再用关键数字和四张内联图表支撑：24 小时活跃分布、每日趋势、星期分布、成员发言分布。汇报和长图里需要的图，报告已经画好了。

![核心综述：一句话结论、关键指标、24 小时活跃柱状图、每日趋势、星期分布与成员发言条形图](docs/assets/screenshots/report-overview.png)

### 讨论主线，看得见是谁推进的

每条主线交代来龙去脉、当前状态与立场，也标明 **提出者、主要推动者**，并附上不同成员的原文依据。有人提出、有人接力、有人拍板——读者能顺着线索看清一场讨论是怎样被推动的。

![讨论主线：提出者与主要推动者、立场徽章、来龙去脉、逐字原文依据与时间](docs/assets/screenshots/report-threads.png)

### 金句墙，不只是摘一句好听的话

值得记住的句子会被单独呈现，并附上一段独立的 **「点评 · 为什么值得记住」**：它好笑在哪里、有洞见在哪里、为什么能代表这个群的表达风格。原文带发言人与时间，可复制、可收起。

![金句墙：主金句大卡片与双列金句卡，每条包含原文、发言人和独立点评](docs/assets/screenshots/report-quotes.png)

### 成员画像，有出处也有分寸

画像从行为、作用、表达风格、关注话题等角度描述成员价值，并附上 **本人原话与时间**。对发言较少的成员，不硬凑性格标签；对活跃但证据不足以支撑深描的成员，宁可如实标注「画像缺失」，也不编造结论。

![成员画像：双列成员卡片，展示角色定位、行为特征、影响作用、表达风格、关注话题、性格特质与本人原话](docs/assets/screenshots/report-profiles.png)

### 发言榜、媒体与链接热点

除了谁在说话，还会整理媒体分布、分享链接和大家的关注点。链接标题可以折叠展开、直接点击；报告关注的是「大家为什么讨论它、把它当什么用」，而不是把链接列成流水账。内置的专题、自定义分析模块也会按同样有结论、有证据的方式展开。

## 专业建议怎么写成

这是报告中最后、也最接近行动的一部分。它不会用「建议增强互动、提高活跃度」来凑数，而是依据这份报告的目的，回答四件事：

| 建议要说清什么 | 读者能直接看到什么 |
| --- | --- |
| **针对什么现象** | 报告里观察到的具体问题或机会，不是泛泛的群类型标签 |
| **依据是什么** | 结合本期数据、讨论主线与真实原话，把建议和证据连起来 |
| **具体怎么做** | 有对象、有场景、有时机的行动步骤；能直接用的开场、话术或分工更好 |
| **怎么判断有效** | 给出一两个可以事后观察的信号，避免建议停在「发完就散」 |

例如，面对一个由少数人驱动的提活诊断，专业建议可能不是让大家「多聊天」，而是把「发起人 + 推进者」组合固定为下一次活动的起手式：什么时间发、由谁补上截止时间和名单、若主推进者临时缺席由谁接替，以及用什么参与信号判断是否有效。

![专业建议：每条包含优先级、建议标题、针对的现象、依据、分步骤的具体做法、原话依据与验收方式](docs/assets/screenshots/report-recommendations.png)

每份报告末尾的「专业建议」都会围绕该模板的 **报告目的与建议重点** 生成：群主拿到提活动作，管理员拿到分级介入方案，自媒体拿到选题切口与核实清单，品牌拿到可转给产品与客服的跟进单。数据材料不足时，建议会被标为待确认，而不是编造承诺或普遍性。

## 十个角色模板

不想从空白页开始？选一个离你眼下问题最近的：

| 模板 | 为谁而写 | 它要回答的问题 | 报告最后的建议侧重 |
| --- | --- | --- | --- |
| **群主 · 提活诊断** | 群主 / 社群运营 | 群里什么时候最热、谁带得动、什么话题能让人愿意开口？ | 锁定活跃时段与冷场窗口，给出点火话题或开场话术、低打扰的成员联动与带动效果观察法。 |
| **群管理 · 秩序雷达** | 群管理员 / 社群治理者 | 哪些摩擦可能升级？刷屏、广告和规则争议要不要介入？ | 先私聊提醒还是公开说明、何时介入、简短话术、冲突是否降级的验收信号，避免误伤正常玩笑。 |
| **意见领袖 · 议题引领** | 群内意见领袖 / 话题发起者 | 哪些问题大家关心却没聊透？分歧和共鸣在哪里？ | 选优先议题、先补什么材料、怎样把观点变成有增量的提问、邀请谁参与、如何观察讨论质量变化。 |
| **乐子人 · 接梗与氛围手册** | 乐子人 / 气氛组 | 哪些梗真的响了？氛围开关在哪？下一句可以怎么接？ | 按具体对话节点给安全接法与互动对象，避开真实边界，并从回应判断玩笑有没有接住且不冒犯。 |
| **旁观者 · 五分钟补课** | 新入群或潜水成员 | 最近在聊什么、谁是谁？有哪些黑话、缩写和群内梗？ | 先补看什么、选哪个话题和时机开口、向谁请教什么、第一句话怎么发才自然不尴尬。 |
| **自媒体人 · 选题与素材** | 创作者 / 内容编辑 | 哪些真实讨论有传播力、有信息增量？边界在哪里？ | 排优先选题切口、读者为何关心、事实核实与补采清单、内容形式与发布检验；严禁把聊天线索当已核实事实。 |
| **活动策划 · 小活动孵化** | 活动策划 / 社群运营 | 群里有哪些真实兴趣和未被满足的需求，可以变成小活动？ | 优先验证哪个需求、先办什么低成本形式、邀请文案、各环节谁负责、冷场或报名不足怎么调、看哪些信号决定继续或停止。 |
| **品牌产品 · 用户声音雷达** | 品牌运营 / 产品客服 | 用户真实在评价什么、需要什么？哪些线索可以跟进？ | 哪条声音优先转给哪个责任角色、下一步核实与回应什么、怎么验证改善，不虚构承诺、补偿或需求普遍性。 |
| **新成员 · 融入破冰指南** | 刚加入的新成员 | 这里的交流习惯与边界是什么？谁与我同频？ | 先补看哪些近期对话、选择谁与哪个当前话题、怎样自我介绍或提问、需要避开哪些边界、哪些回应说明可以继续聊。 |
| **知识官 · 纪要待办追踪** | 知识管理员 / 项目协作者 | 哪些已拍板？谁承诺了什么？还有什么悬而未决？ | 优先整理哪条决定或承诺、找谁在何时确认负责人、截止时间与进展，怎样记录提醒，下一次用什么证据验收闭环。 |

模板不是写死的口径。你可以调整时间范围、分析风格、角色、目的、建议重点与分析专题，也可以从空白预设开始创建一套自己的。自定义预设自带默认的分析模块骨架（关键看点、成员视角、共识与分歧、下一步等六类，可按需开关与编辑），不用从零手写一套结构。

## 安装与开始

直接从 GitHub 安装到 DeepSeek Harness：

```sh
dsh plugin add https://github.com/no-drool-cat/dsh-wechat-analysis.git
```

也可以在 DeepSeek Harness 的插件管理中添加该 Git 仓库地址。从源码安装需要 Node.js 与 pnpm；如果依赖中包含原生构建脚本而安装失败，可按 DSH 的提示配置 `pnpm-workspace.yaml` 的 `allowBuilds`，或使用 GitHub Release 中的预构建包。

首次使用，三步即可开始：

1. **打开插件，让环境自动就绪。** 在 DeepSeek Harness 中打开「微信聊天记录分析」侧栏。首次启动会自动检测并配置依赖，无需逐条照着命令操作；选择报告输出工作区即可。进度和历史如实显示在「依赖与质检」。
2. **选一个预设，或者生成自己的模板。** 可以从十套角色模板开始，也可以把已有报告样例交给「生成模板」，再修改读者、目的与模块。
3. **点击生成，读一份有结论的报告。** 确认群聊、时间范围和分析模块，生成后即可在应用内查看 HTML 报告或 PNG 长图、打开输出目录；历史报告会与工作区文件同步，也可以删除不再需要的记录。

> 建议先拿一套目标明确的模板和较短时间范围试跑，读一读报告最后的专业建议是否正是你需要的；再按自己的群情调整模块与建议重点。

### 依赖自动配置（v1.1+）

插件首次启动（或升级到 v1.1 后首次启动）会在后台自动执行**检测 → 补齐 → 复检**，不阻塞界面；「依赖与质检」会实时显示当前步骤、进度与日志。之后再打开插件仍会自动检测；也可随时点击 **「自动检查并配置」** 补齐缺口，或点「重新检测」只做检查。

自动配置按以下顺序处理，已经可用的项目会跳过，不重复安装：

1. **Node.js / npm 与 weflow-cli**：检查运行时；缺少 `weflow-cli` 时用 npm 安装到插件自己的用户数据目录（Windows 为 `%LOCALAPPDATA%\DSHWeChatAnalysis\deps`），不要求全局安装或管理员权限。缺少 Node.js 时会尝试通过 Windows `winget` 自动安装。
2. **解密依赖**：调用 `weflow-cli setup --yes --non-interactive --json` 准备其自管的 Python 环境，并实际 `import sqlcipher3`、`cryptography` 验证。
3. **报告渲染依赖**：复用已装齐 Playwright + Pillow 的 Python；否则在插件用户目录创建独立渲染虚拟环境，安装两个库，并以无头浏览器实际启动验证 Chromium / Edge。只装包但没有可用浏览器不会被误报为就绪。
4. **微信数据访问**：若已有有效的 weflow 配置和密钥，**保持原配置不变，不会重跑 init 或 refresh**；若尚无配置，会自动尝试一次 `weflow-cli init`。密钥提取受微信版本、登录状态和系统授权影响：若需要 UAC 确认或无法无人值守完成，会自动停下并把该项标为「未就绪」，并给出操作提示，不会假装成功；按提示让微信保持登录、确认系统授权后重试即可。
5. **最终复检**：所有检查项都通过后，状态才变为「环境已就绪」；否则保留未通过项、原因与日志，便于定位。

自动配置默认只会在首次启动/升级后主动补齐；若首次失败，不会每次启动都反复弹窗或反复安装，可随时手动点击「自动检查并配置」再试。日志不含数据库密钥或 API Key。无 `winget`、无网络或权限不足时，界面会明确说明需要手动安装什么。

## 隐私与边界

- **报告只使用群昵称或群内显示名**，本人称「我」；不展示实名、单位、备注名或 wxid。
- **微信原始数据库只读。** 插件不会改写聊天记录；取数、清洗、报告排版与导出都在你选择的本机工作区完成，导出物由你自行保存和分享。
- **AI 分析使用你在 DeepSeek Harness 中配置的模型。** 插件不另设分析服务器；发送给模型的内容由你选择的模型提供方按其策略处理，请按群聊内容的敏感程度选择模型与分享范围。
- **不在界面、日志或报告中写入 API 密钥。** 密钥仅由 DeepSeek Harness 的模型配置管理。
- **删除历史报告会同时移除该报告在工作区的输出目录**（HTML、长图及中间产物）；重要报告请先下载归档。

## 项目结构

```text
index.js / dist/ / client.js     DeepSeek Harness 宿主路由、分析编排与创意工作台前端
engine/                         取数、报告构建、质检与 PNG 渲染
locale/                         插件市场多语言标题与介绍
dist/contact/                   联系作者二维码等静态素材
docs/assets/screenshots/        README 真实界面与报告引擎截图（合成演示数据）
```

## English

**WeChat Group Digest** is a [DeepSeek Harness](https://github.com/deepseek-ai/DeepSeek-Harness) plugin that turns WeChat group history into a visual, evidence-grounded Chinese report — and an actionable brief. Pick one of 10 role-specific templates (group owner, moderator, opinion leader, event planner, brand team, creator, new member, knowledge keeper, and more), or let an Agent turn an existing report, image, or web page into a new template. Each report opens with a one-sentence verdict and charts, then unwraps the discussion threads, annotated quotes, evidence-based member profiles, shared-link hotspots, and **purpose-specific recommendations** tied to data, evidence, concrete next steps, and success signals. Export a self-contained HTML report or a long PNG; reports use group nicknames only. Install with `dsh plugin add https://github.com/no-drool-cat/dsh-wechat-analysis.git`. All screenshots in this README show the real plugin UI and report engine with synthetic demo data.

**Contact:** email [hello@haozilinag.com](mailto:hello@haozilinag.com) or join the QQ group **248780384** (QR code in the [联系作者](#联系作者) section above).

**Zero-setup dependency bootstrap (v1.1+):** on first launch the plugin checks its environment in the background and automatically fills fixable gaps — installing `weflow-cli` into a private per-user npm prefix, running its non-interactive setup, creating an isolated render virtualenv with Playwright, Pillow and a verified Chromium/Edge runtime, and attempting the initial WeChat configuration only when no valid configuration exists. Existing weflow configuration and keys are never overwritten. If WeChat requires an OS authorization prompt or is not running, setup stops on that item with a clear status and log instead of claiming success. “Check & configure automatically” remains available at any time; progress is shown live under Dependencies & Quality. See `README` section “依赖自动配置” for the complete behavior and safety boundaries.

## License

[MIT](LICENSE) © no-drool-cat
