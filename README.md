# 微信聊天记录分析 / WeChat Group Digest

一个 [DeepSeek Harness](https://github.com/deepseek-ai/DeepSeek-Harness) 插件：把微信群聊记录蒸馏成中文 HTML 报告与 PNG 长图。

A [DeepSeek Harness](https://github.com/deepseek-ai/DeepSeek-Harness) plugin that turns WeChat group chat history into Chinese HTML reports and long PNG images.

## 功能 / Features

- 自选工作区与预设，按群名和时间段取数、分析、生成并质检，一键完成。
- 报告一律使用群昵称，不出现实名与单位备注名。
- 产出可直接阅读的中文 HTML 报告与便于分享的 PNG 长图。
- 附带规则共识、分级处理建议与可核对的原话引用。

- Pick a workspace and preset, then choose a group and a time window; fetch, analyze, render and quality-check in one flow.
- Reports use group nicknames only — no real names or organization notes.
- Produces a readable Chinese HTML report and a shareable long PNG image.
- Includes group-rule findings, graduated handling suggestions and verifiable quotes.

## 安装 / Install

从源码安装（需 Node.js 与 pnpm）：

```sh
dsh plugin add https://github.com/wechat-digest/dsh-wechat-analysis.git
```

或在应用内插件市场搜索 `dsh-wechat-analysis`。

Install from source (Node.js and pnpm required):

```sh
dsh plugin add https://github.com/wechat-digest/dsh-wechat-analysis.git
```

Or search for `dsh-wechat-analysis` in the in-app plugin market.

注意：依赖包含需要构建脚本的原生模块时，部分 profile 需要 `pnpm-workspace.yaml` 中的 `allowBuilds`。若安装失败，可改用 GitHub Release 中的预构建包。

## 隐私 / Privacy

聊天记录仅在本机解析与处理；报告中的人物一律以群昵称呈现。

Chat history is parsed and processed locally. People are referred to by group nicknames only.

## 许可 / License

MIT — 见 [LICENSE](LICENSE)。
