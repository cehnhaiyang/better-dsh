# rewind —— 会话回退（双面插件）

把会话退回到更早的一条用户消息，可选一并把工作区文件还原到那一刻的状态。适配 DSH `0.3.0-rc.x`。

## 入口

每条用户消息的操作栏里有一个「回退到此消息」按钮（注册在 `conversation.chat.user-actions` 槽，并保留对聊天节点行组件的包装）。点击后弹层有两种模式：

- **仅回退对话**：只撤回上下文，不动工作区文件；
- **回退对话和文件**：先显示将还原/删除的文件清单，确认后连文件一起还原。

回退的语义：

- 日志只追加、不删除：在会话末尾追加一条带 `surfaceOp: { op: 'replace', startSeq, endSeq }` 的 `user/message` 标记，把目标消息及之后的上下文从模型可见表面遮蔽；
- 目标消息的文本/图片会放回输入框，方便改完重发；
- 正在生成时回退会先取消当前运行并等它停稳；未读的 steering（插话）消息也可回退，且不打断当前运行。

## 文件快照

- **写前首次触碰捕获**：`tools/execute` 对 `write`、`edit`、`apply_patch` 做捕获（`apply_patch` 从补丁文本解析 `Add/Update/Delete File` 与 `Move to` 路径；绑定到 remote environment 的工具调用跳过）。
- **检查点**：`agent/pre-step` 时按每条新用户消息的 `messageId` 建检查点，记录该消息发出前的工作区状态。
- **还原**：回退时按目标消息的 `messageId` 找检查点，`restoreAfter` 执行还原/删除，并带 restore journal 与 rescue 备份。
- **存储**：`<dsh home>/rewind-snapshots/session-<id>/`，包含 `format`、`meta.json`、`checkpoints/`、`versions/`、`.pending/`、`rescue/`；每个会话保留最近 100 个检查点。
- 目标消息没有检查点时，文件项显示「该消息没有快照」，对话回退照常工作。

## 宿主路由

经 `connection.fetch.register` 注册：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/dsh-rewind/v1/health` | 返回契约版本 |
| POST | `/api/dsh-rewind/v1/preview` | body `{ sessionId, seq \| messageId }`；返回 `{ headSeq, withdraw, files }`（`files` 含 `available`/`changes`/`skipped`） |
| POST | `/api/dsh-rewind/v1/commit` | body `{ sessionId, seq \| messageId, headSeq, mode }`，`mode` 为 `conversation` / `files` / `both` |

错误码：`bad-request`、`session-not-found`、`target-missing`、`head-changed`、`turn-running`、`commit-in-flight`、`internal`（对应 HTTP 400/404/404/409/409/409/500）。

## 配置

`Config`（会话为 volatile，可在设置里热改）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `snapshotDir` | `<dsh home>/rewind-snapshots` | 快照根目录 |
| `dshHome` | — | dsh home 覆盖 |
| `maxFileBytes` | 8 MiB | 单文件备份上限，`<=0` 不限制 |
| `uiOwner` | `auto` | `auto`：允许别的实现用页面上的 `data-dsh-rewind-claim` 标记接管回退入口（本插件的按钮让位）；`self`：本插件独占，不让位 |
| `fileCheckpointingEnabled` | `true` | 是否创建文件快照 |
| `autoCleanupEnabled` | `false` | 是否自动清理长期不活跃会话的快照 |
| `autoCleanupMaxAgeDays` | `30` | 自动清理的不活跃天数阈值 |

## 安装与契约

- 位置：`~/.dsh/plugins/rewind/`；由 profile 补丁里一行 `file:///.../plugins/rewind/lib/index.js`（`id: rewind`）挂载。
- **必须是 profile 的 `link:` 依赖**，且 `profiles/web/node_modules/dsh-rewind` 这条 junction 要在：宿主半边 `import` 了 `@deepseek-ai/dsh-home-paths`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-session`、`@deepseek-ai/schemastery`，裸 `@deepseek-ai` 说明符只对「linked root 内、且自身 `package.json` 声明了该 peer」的模块做拦截。这些包都列在 `peerDependencies` 里。
- `package.json`：`name` 为 `dsh-rewind`，**必须等于 `lib/client.js` 里 `__ModuleLoader__.load({ id })` 的 id**；`engines.dsh` 为 `>=0.3.0-rc.1 <0.4.0-0`；`exports` 提供 `.` / `./client` / `./locale/*.json`；`dsh.client.platform` 为 `web`。
- **`lib/client.js` 必须保持单文件**：客户端没有运行期打包器，整份文件是一段 `window.__ModuleLoader__.load({ id, factory })` 调用，factory 内是 CommonJS 模块体，`require` 由加载器注入。

## 结构

```
plugins/rewind/
├── package.json        双面声明（name / engines / peers / exports / dsh.client）
├── lib/
│   ├── index.js        宿主半边：Config、路由、快照库、回退引擎、apply（单文件）
│   └── client.js       浏览器半边：按钮、弹层、预览/提交、marker 隐藏（单文件，加载器交接格式）
├── locale/*.json       插件市场元数据（标题/简介，8 语言）
└── README.md
```

## 维护

- 改完 `lib/` 下任何文件都要**重启 dsh**（普通的 `file://` 插件行，不适用 HMR）。
- `node ~/.dsh/.js --apply` 会重跑 rewind 的契约校验（包目录、双面声明、文件齐全、`link:` 依赖与 junction），不通过即非零退出。

## 已知限制

- 日志是 append-only 的：回退只是追加替换标记，磁盘上的历史事件一个都不少；按原始日志逐条渲染的导出器（如「复制会话为 Markdown」）仍会看到旧内容——那是导出器的问题（见 `plugins/session-export-surface.js`）。
- 远程环境里的 `write`/`edit`/`apply_patch` 不做本地检查点。
- 文件回退不可撤销；需要保留被撤回内容时，先禁用插件以重新显示，再用「在新对话中分支」。
