# DSH 聊天机器人插件

项目使用 TypeScript。一个逻辑 Bot 统一管理授权、注册命令、会话、任务和长期记忆，通过渠道适配器接入 QQ、微信等平台，通过后端接口调用 DSH。QQ 使用腾讯官方 `@tencent-connect/qqbot-nodejs`；独立运行入口用于 QQ echo 收发联调，回复“收到：原文”。

核心已实现多渠道授权、命令注册、多策略会话、任务控制、原生交互、显式长期记忆和恢复投递。QQ 可通过官方 SDK 装配运行；微信已内置基于 iLink 协议的 ClawBot 私聊客户端（支持扫码绑定、长轮询游标、输入态提示、Markdown 纯文本排版与新鲜 contextToken 兜底恢复），同时保留外部 `weixinClientFactory` 注入能力。两个渠道共用业务服务，默认分别保存历史和个人记忆。主人可选开启私聊原生会话，上传附件后按短码取回原件和处理结果。

## 文档导航

| 文档 | 维护内容 |
| --- | --- |
| [插件架构设计](./DSH_插件架构.md) | 当前组件、依赖、身份与授权、命令、会话/记忆及回复恢复语义。 |
| [三模块分工与接口约定](./三模块划分与接口约定.md) | 微信、QQ、Bot 核心的维护边界、公共契约、交付状态与验收矩阵。 |
| [Phase 2 任务书](./phase_cli_2-研-1.md) | 课程任务与开发约束。 |

## 文件与职责

| 文件 | 职责 |
| --- | --- |
| `src/core/contracts.ts`、`src/core/ports/` | 公共消息、渠道身份、后端和分职责仓储接口。 |
| `src/core/bot.ts`、`src/core/application.ts` | 统一收发、队列、去重、稳定事件分类和业务协调。 |
| `src/core/authorization.ts` | 按渠道账号检查用户、群、操作权限和资源归属。 |
| `src/core/commands/`、`src/commands/` | 命令注册机制与帮助、会话、任务、交互、记忆命令模块。 |
| `src/core/session-router.ts`、`src/core/services/` | 会话策略、任务、交互、记忆、投递和恢复服务。 |
| `src/core/ports/files.ts`、`src/core/services/files.ts`、`src/host/dsh-files.ts` | 托管文件、存储/字节流契约、文件授权及可注入的 DSH 文件桥。 |
| `src/formatting/markdown.ts` | 从 `dsh-chat-bot/formatting` 导入 `markdownToPlainText(text)` 可获得完整纯文本。需要限制回复长度的渠道可用 `markdownToPlainTextChunks(text)` 逐段读取。 |
| `src/channels/qq/` | `index.ts` 为入口，`client.ts` 创建 SDK 客户端，`adapter.ts` 转换消息与回复；`types.ts`、`config.ts`、`reply.ts` 分别维护契约、配置和回复策略。 |
| `src/channels/weixin/` | `index.ts` 为入口，`types.ts` 定义客户端契约，`store.ts` 维护本机凭据与游标，`ilink.ts` 封装 iLink HTTPS 接口（含语音转写与引用解析），`media.ts` 负责 CDN 加密媒体下载与 AES-128-ECB 解密，`client.ts` 实现 ClawBot 长轮询与上下文兜底，`reply.ts` 负责私聊排版，`login.ts` 负责扫码登录，`adapter.ts` 负责消息归一化与私有上下文恢复。 |
| `src/handlers/echo.ts`、`src/handlers/dsh.ts` | 独立联调回复和原 QQ 业务入口的兼容门面。 |
| `src/runtime/` | 配置归一化、逻辑 Bot 与多账号装配、统一生命周期。 |
| `src/host/runtime.ts`、`src/host/config.ts`、`src/host/dsh-gateway.ts` | 原运行入口、配置和网关类型的兼容导出。 |
| `src/host/dsh-host-gateway.ts` | 对接固定版本的 `sessionController` 与 `workspaceRegistry`，关联请求与真实回合。 |
| `src/host/interactions.ts` | 自动同意当前管理员任务的审批、拒绝普通用户审批，桥接补充问题并维护宿主 timed wait 声明。 |
| `src/storage/file-store.ts`、`src/host/read-attachment.ts` | 私有附件存储、过期清理，以及 DSH 按需读取 Word、纯文本、Markdown 和 PDF 的工具。 |
| `src/storage/` | SQLite schema v3、稳定文件映射、事务与单实例锁；保存业务状态、记忆和回复引用。 |
| `src/index.ts`、`src/standalone.ts`、`src/weixin-login.ts`、`src/weixin-echo.ts` | 分别提供 DSH 插件入口、QQ 独立运行入口、微信扫码登录 CLI 与微信独立 echo 联调入口。 |
| `.nvmrc`、`.npmrc`、`package.json`、`package-lock.json` | 声明开发环境、依赖版本及完整依赖树。 |
| `.env.example`、`config/` | 提供个人 QQ 凭据与 DSH 模型配置模板。 |
| `tests/` | 使用模拟客户端验证收发、过滤、去重、取消和错误恢复。 |
| `.github/workflows/ci.yml` | 在 Linux 和 Windows 上执行干净安装、类型检查、编译与测试。 |

## 开发环境与依赖

团队使用以下开发基线；升级时通过同一个 PR 更新版本声明、锁文件和相关说明。

| 组件 | 版本 | 声明位置 |
| --- | --- | --- |
| Node.js | `24.23.0` | `.nvmrc` |
| npm | `11.21.3` | `package.json#packageManager` |
| DSH | `0.2.2-rc.5` | `package.json#engines.dsh` |
| pnpm | `11.28.5`，仅供 DSH 管理插件 | 宿主安装步骤 |
| QQ SDK | `1.0.6` | `package.json#dependencies` |
| `qrcode-terminal` | `0.12.0` | `package.json#dependencies` |
| TypeScript | `5.9.3` | `package.json#devDependencies` |
| Node.js 类型定义 | `24.19.4` | `package.json#devDependencies` |

`package.json#engines` 约定运行范围为 Node.js `>=24.9.0 <25`、npm `>=11.21.3 <12`；`.npmrc` 启用版本检查。开发和 CI 使用表中的具体基线。DSH 尚在快速迭代，当前插件只声明兼容已选定的 `0.2.2-rc.5`，其他版本需联调后再调整声明。

安装好基线 Node.js 后，在项目根目录执行：

```sh
npm install --global npm@11.21.3
npm ci
npm run check
```

已使用支持 `.nvmrc` 的版本管理器时，可由它读取 Node.js 基线。首次获取项目、切换分支和 CI 安装均使用 `npm ci`；只有新增或升级依赖时使用 `npm install`，并同时提交 `package.json` 和 `package-lock.json`。不要提交 `node_modules`，也不要在本项目根目录混用多种包管理器生成锁文件。

`npm run check` 顺序执行类型检查、编译和测试。测试使用本地模拟客户端，不需要 QQ 账号、模型密钥或已启动的 DSH。

## 配置由谁维护

| 配置 | 团队提交到仓库 | 每个人或部署环境维护 |
| --- | --- | --- |
| 依赖和宿主版本 | 版本声明、锁文件、CI | 本机安装 |
| QQ 机器人 | `.env.example` 中的变量名 | AppID、AppSecret、测试用户和测试群 |
| 模型提供商 | 字段格式、协议示例和所需能力 | API 地址、协议、模型 ID、密钥 |
| DSH 运行状态 | 接口和存储约定 | 独立的 `DSH_HOME`、会话、日志、Web 端口 |
| 验收环境 | 验收步骤与测试约定 | 指定的测试机器人和模型账号 |

`.env`、个人模型配置和密钥不进入版本控制。AppID 与模型 ID 也不要写进业务代码，由各自配置提供。多人共用同一台服务器时，使用独立系统账号，或分别指定 `DSH_HOME` 和 Web 端口，避免共享凭据、会话和本机配置。

### QQ 配置

将 `.env.example` 复制为个人 `.env`，填写：

```dotenv
QQ_BOT_APP_ID=自己的机器人AppID
QQ_BOT_APP_SECRET=自己的机器人AppSecret
```

每人优先使用独立的开发机器人，在 QQ 开放平台配置相应场景权限、测试用户或群，以及平台要求的 IP 白名单。同一套机器人凭据只由一个联调实例监听；共用机器人时，由指定服务器运行该实例，其余成员通过它测试。

### DSH 文字闭环配置

先用独立入口确认 QQ 收发。临时设置 `QQ_LOG_IDENTITIES=1` 后执行 `npm start`，私聊或在测试群 @ 机器人，终端会输出 `senderId` 和 `chatId`；日志不输出正文和密钥。把需要的标识填入白名单后关闭该选项，再停止独立入口。

在个人 `.env` 中补充：

```dotenv
CHAT_BOT_WORKSPACE_ID=DSH中已注册的工作区ID
QQ_OWNER_USER_ID=主人的个人事件OpenID
CHAT_BOT_PUBLIC_CHAT=1
QQ_ALLOWED_USER_IDS=用户OpenID一,用户OpenID二
QQ_ALLOWED_GROUP_IDS=群OpenID
QQ_ADMIN_USER_IDS=
QQ_GROUP_SESSION_MODE=shared
CHAT_BOT_PRESET_ID=
CHAT_BOT_OWNER_NATIVE=0
CHAT_BOT_TIMEOUT_MS=120000
CHAT_BOT_INTERACTION_TIMEOUT_MS=300000
CHAT_BOT_RECOVERY_INTERVAL_MS=5000
QQ_REPLY_TTL_MS=240000
```

`CHAT_BOT_WORKSPACE_ID` 是宿主工作区的注册 ID，不是目录路径。用户、群标识取自真实平台事件，不使用 QQ 号、昵称或群名；名单用逗号或空白分隔，不支持通配符。`QQ_OWNER_USER_ID` 固定 Bot 主人；`QQ_ADMIN_USER_IDS` 是可选的额外 Bot 管理员名单，与平台群管理员无关，默认留空时仅主人具有管理员权限。旧配置只有一个用户白名单 ID 时可沿用为主人，建议显式保存主人 ID。

默认 `CHAT_BOT_PUBLIC_CHAT=1`，普通用户均可受限私聊；设为 `0` 时，普通用户须在 `QQ_ALLOWED_USER_IDS` 中。主人及 Bot 管理员不依赖普通用户白名单。群白名单仍决定在哪些群启用，空值表示不开放群聊。

同一人在私聊和群里的标识可能不同，请分别采集事件中实际出现的 `senderId`，不要依据昵称自动关联。

| `QQ_GROUP_SESSION_MODE` | 行为 |
| --- | --- |
| `shared`（默认） | Bot 管理员在同一群和话题共用操作 Session；群消息附带发送者标识。 |
| `per-user` | Bot 管理员在同群分别保持操作 Session。答案仍发在原群。 |

私聊不受群策略切换影响。绑定键包含工作区、平台、Bot AppID、聊天类型、聊天 ID、话题和成员范围；没有话题时统一为空字符串。切换群策略使用另一组绑定，切回原策略会复用它原有的 Session。不同绑定之间不会自动合并历史。已有绑定保留创建时实际使用的 Preset，修改 `CHAT_BOT_PRESET_ID` 只影响新建绑定；省略时使用宿主默认 Preset。

普通用户的群聊始终按成员隔离，并使用独立的 restricted 会话绑定；`/new` 或 `\new` 只影响本人。管理员操作会话沿用原绑定；身份升降级时选择另一组绑定，不把操作历史交给普通会话。旧消息不会因角色变化重新执行。

绑定和任务保存至 `$DSH_HOME/plugins/dsh-chat-bot`（未设置 `DSH_HOME` 时为 `~/.dsh/plugins/dsh-chat-bot`）。`CHAT_BOT_ID` 默认 `default`，通过私有映射文件固定该逻辑 Bot 的 SQLite 位置；首次启动可关联原 AppID 数据库，后续增加渠道不改变位置。可用 `CHAT_BOT_DATA_DIR` 指定绝对路径。目录内含消息、结果和身份数据，按宿主私人数据保管；数据目录应随对应 `DSH_HOME` 使用。同一数据库只允许一个实例持有，异常退出后的进程锁会在确认原进程不存在后回收。

重启后复用活动绑定。任务提交前保存创建意图和请求 ID；同一 QQ 消息使用稳定请求 ID，配置变化不会把原消息解释成新任务。原任务与提交时的 Session 固定关联。QQ 就绪后按 `CHAT_BOT_RECOVERY_INTERVAL_MS` 扫描原任务，查询状态并继续跟踪结果，不重新提交模型任务。待发送结果会原路恢复，已发送和发送结果未知的记录不会自动重发；进程退出时处于“正在发送”的记录在重启后转为未知。

每条消息前台最多等待 120 秒，可将 `CHAT_BOT_TIMEOUT_MS` 调为 1000～600000 毫秒。超时后后台继续查询，宿主继续保存完整回答。

QQ 和微信私聊把 DSH 回答中的 Markdown 标题和加粗显示为普通文字。短回答直接显示，表格按行展示并保留列名。超过 360 字的长分析先发一条短摘要，优先选取原回答的结论，最多 150 字。

有更多要点时，在 QQ 回复那条摘要，或在微信长按摘要选择「引用」，发送 `展开`。Shiki 会用一条最多 360 字的详细摘要补充原文里的依据、限制或下一步。两层摘要都从同一份回答中提取，展开不会再次调用模型。只有零散文字、难以提取要点时会标为「节选」。完整回答保存在 DSH 原会话，发送 `/result [任务ID]` 可以重看任务摘要，也可以引用这条结果展开。

微信可展开的消息还带有 10 位编号。例如，收到 `【摘要 A13C592F80】` 后，也可以直接发送 `展开 A13C592F80`。引用缺少消息 ID 时，Bot 会尝试从被引用的文字或标题中读取编号。若无法确定是哪条摘要，Bot 会提示手动输入编号。只能在原聊天和原工作区展开本人已收到的摘要，重启后仍可用。

代码、差异和明确要求逐字展示的原文不会自动生成摘要。QQ 在 1000 个 Unicode 字符以内整条发送，更长时提供 DSH 会话 ID。微信超过 2000 个字符时保留前 1800 个字符，并提示前往 DSH 查看完整内容。

恢复只使用原聊天的被动回复地址和消息 ID，不自动转为主动推送。`QQ_REPLY_TTL_MS` 是本地时效预算，默认 240000 毫秒，可设置 1000～300000；实际有效性仍由 QQ 平台决定。上下文过期、历史记录缺少回复地址、当前授权撤销或路由策略不匹配时，不自动发送。普通用户默认可用 `/result` 在原聊天取回本人的文字结果。文件发送仍须具有相应权限。有效交互回答和停止命令会刷新该任务的回复地址，最终结果仍回到同一个聊天。

### 多渠道装配与授权

保留原 QQ 环境变量即可沿用现有部署。需要多个账号时，设置 `CHAT_BOT_CHANNELS` 为 JSON 数组，每项分别声明 `platform`、`accountId`、用户/群白名单、管理员、群策略与可选操作权限。QQ 的 `secretEnv` 指向保存密钥的环境变量名；微信默认使用内置 ClawBot 客户端（也可注入自定义客户端工厂）。完整示例见 [.env.example](./.env.example)。设置数组后以数组为准，`[]` 表示停用全部渠道。

所有渠道均检查注册来源与账号身份；两个平台相同的用户 ID 文本不会互相授权。渠道项使用 ownerUserId 指定主人、publicChat 控制公开普通对话。已获准的普通用户默认可对话、查看帮助、新建会话并管理本人任务。其他命令可通过注册声明或部署配置逐条开放，别名共用原命令的访问规则。查询、停止、取回结果和回答交互继续核对原聊天与任务提交者。

管理员名单只从部署配置读取，不提供聊天命令增删。QQ 在本机 `.env` 中设置 `QQ_OWNER_USER_ID` 为主人、`QQ_ADMIN_USER_IDS=用户OpenID1,用户OpenID2` 为额外管理员；额外名单留空时只有主人。微信对应 `WEIXIN_OWNER_USER_ID` 和 `WEIXIN_ADMIN_USER_IDS`；使用 `CHAT_BOT_CHANNELS` 时配置每个渠道账号的 `ownerUserId`、`adminUserIds`。修改后重启实例生效。仓库的 `.env.example` 只保存模板，真实身份名单保存在本机 `.env`。

DSH 使用同一个模型和 Preset，在 Agent 作用域限制工具并安装执行守卫。普通用户的文字会话只允许已有的 `web_search` 和 `web_fetch`。只读附件讨论对所有人只开放 `read_attachment`。Bot 主人可在独立的私聊会话中读取获准项目。管理员的操作会话默认自动同意 DSH 审批。主人原生会话处理外来附件后增加逐次确认，宿主沙箱和明确拒绝仍生效。每次工具调用检查当前身份。

通常无需配置渠道 permissions 数组。若设置，它作为部署权限上限继续生效，公开命令也不能绕过。普通模式内部的 task.read/memory.read 用于接收本人结果和读取可见资料；系统命令是否开放另由命令 access 决定。

`createBot`（包入口 `dsh-chat-bot/runtime`）可注入渠道、后端和存储，自行运行统一核心；`startDshBot` 装配具体 DSH 和 SQLite。DSH 插件入口支持 `botChannelFactories`、`weixinClientFactory`、`botCommands`，以及可选的 `botFileStore`、`dshFileBridge` 服务。多个渠道共用一套调度、去重和恢复循环，单独启用微信无需填写 QQ 凭据。

### 注册命令与长期记忆

默认同时支持 `/` 和反斜杠，例如 `/new`、`\new`。`CHAT_BOT_COMMAND_PREFIXES` 可覆盖前缀，`CHAT_BOT_COMMANDS` 可以按稳定命令 ID 调整名称、别名、停用及 access；重命名不会改变权限。未知命令返回提示，重复前缀如 `//new` 则把 `/new` 当普通文本交给模型，仍受工具执行限制。

命令的 `access` 支持 `user`（已通过渠道准入的普通用户及管理员）和 `admin`（仅管理员），省略时为 `admin`。`help`、`session.new`、`task.status`、`task.stop` 和 `task.result` 默认开放给普通用户。`session.history` 和 `session.resume` 还须通过私聊历史授权。部署配置优先于注册默认值，修改后重启。如需将停止命令收紧为仅管理员可用，可按下例设置。

```dotenv
CHAT_BOT_COMMANDS='{"access":{"task.stop":"admin"}}'
```

配置必须使用已注册的稳定 ID；`disabled` 优先于开放规则。执行、帮助展示、命令提示及待发回执恢复使用同一策略，收紧或停用后不再投递对应的旧命令回执，已执行的副作用不会重复运行。命令所声明的 `permissions` 通过仅适用于原用户、原聊天、原消息的授权服务视图使用，不授予普通会话全局能力；未声明的额外能力仍会拒绝。开放停止或取回结果仍仅限本人任务，开放记忆写入仍不能修改管理员维护的群记忆。

命令开放不会改变普通用户的 restricted 会话、DSH 工具白名单或自动审批资格。扩展命令是受信任的服务器代码，须通过上下文中的受控服务操作资源。

新增业务命令通过注册定义接入，例如：

```ts
import type { CommandDefinition, CommandContext } from 'dsh-chat-bot/core'

const ping: CommandDefinition<CommandContext> = {
  id: 'tools.ping', name: 'ping', aliases: ['pong'],
  description: '检查机器人连接', access: 'admin', permissions: ['help.read'],
  execution: 'control', execute: () => 'PONG',
}
```

将定义放入 `createBot` / `startDshBot` 的 `commands` 选项，或由 DSH 的 `botCommands` 服务提供。启动后注册表冻结；修改命令实现或注册配置后重启实例。命令使用受授权保护的核心服务，不直接操作平台 SDK、SQL 或宿主 Agent。

长期记忆默认启用，维护命令默认仅管理员可用，也可按命令 access 开放。`/remember 内容` 写入当前空间；私聊也可指定 `me`，群聊指定 `here`，显式授权的共享空间使用 `shared:空间ID`。`/memory` 列出可见条目，`/forget 记忆ID` 停止后续检索。普通用户仍可自动读取自己和当前群获准的记忆资料；跨聊天共享需在 `CHAT_BOT_MEMORY_GRANTS` 中显式授权，群记忆写入仍限管理员。

私聊记忆不进入群，QQ 与同名微信用户的个人记忆不合并。`/new` 保留记忆和旧历史；`/forget` 不会擦除已进入 DSH 历史的引用，需要干净上下文时另开会话。资料以带来源的参考数据交给目标回合，不作为系统授权。默认最多选取 5 条、4096 UTF-8 字节，可通过 `CHAT_BOT_MEMORY_MAX_ITEMS`、`CHAT_BOT_MEMORY_MAX_BYTES` 调整；这与模型的 token 窗口分别管理。

### 会话与任务命令

Bot 主人可以在私聊（QQ 与微信）中使用以下工作区命令。

| 命令 | 效果 |
| --- | --- |
| `/ws list` 或 `/ws` | 显示当前工作区和所有已获准切换的工作区名称、ID。超过 10 个时可发 `/ws list 2` 翻页。 |
| `/ws use dsh-chat-bot` | 结束 `/resume` 选择，回到同名工作区的普通 Bot 会话。也可使用列表中的完整 ID。 |
| `/ws rename QQ 联调` | 将当前工作区在 DSH 中的显示名称改为「QQ 联调」。原 ID、项目路径和已有会话继续有效。 |
| `/ws summary` 或 `/ws history` | 显示当前工作区内本人最近 3 条私聊问题及回答摘录或状态，包含 `/new` 前的记录。Bot 主人还可看到该工作区最近 3 个 DSH 原生主会话的标题。摘要直接读取已有记录。 |

默认工作区来自 `CHAT_BOT_WORKSPACE_ID`，可在本机 `.env` 的 `CHAT_BOT_WORKSPACE_IDS` 中追加其他已登记的 ID，使用逗号分隔。宿主启动时读取配置。配置了渠道 `permissions` 上限时，这组命令需要 `workspace.select`，改名另需 `workspace.rename`，摘要另需 `workspace.summary` 和 `task.read`，主人查看原生会话标题还需 `workspace.summary.native`。

选择按渠道账号、私聊及发送者保存。DSH 重启后，下一条提问会恢复原会话并重新安装工具权限。每个工作区保留独立的会话、记忆和文件范围。群聊使用默认工作区。`/new` 会在当前工作区开启新会话。

主人选好工作区后，可以在私聊中请 DSH 查找项目目录或代码。DSH 可用 `list_workspace_files` 列目录，用 `search_workspace_files` 按文件路径或正文关键词查找，再用 `read_workspace_file` 核对上下文。正文命中带相对路径和从 1 开始的行号。三个工具都遵守项目及子目录的 `.gitignore`，并跳过隐藏项、依赖目录和符号链接。

**在私聊里确认文件修改。** 主人用 `/ws use` 选中额外工作区后，可发「把 README.md 里那句旧说明改成这句新说明」。Bot 会发出文件路径、行号、原文（`-`）和替换文本（`+`）。在原私聊直接回「确认」，DSH 按预览时的文件版本写入。回「取消」则放弃。其他人已修改文件时，需要看新的预览再确认。每条请求可以改一个已有 UTF-8 文本文件的一处内容，差异须能完整放进一条预览。写入沿用 DSH 的文件版本检查和沙箱策略。

编辑使用额外工作区的文字会话。默认工作区管理员会话沿用宿主的原生工具，附件会话继续按只读权限处理。显式配置渠道 `permissions` 时，编辑需要 `chat.submit`、`task.read`、`workspace.select`、`workspace.edit` 和 `interaction.answer`。文字确认复用已启用的 `interaction.input`。预览过期或宿主重启后，重新发送修改请求即可。

下表中 `/help`、`/new`、`/status`、`/stop`、`/result` 默认对所有获准用户开放，其余命令默认限 Bot 管理员。可通过命令 `access` 逐条调整。命令只对当前工作区、机器人、聊天及成员范围生效，每次重新检查身份与归属。任务 ID 可以使用 `/status` 显示的 12 位末尾标识或完整请求 ID；省略时定位当前范围中本人最近任务。管理员不能直接控制他人的任务。

| 命令 | 行为 |
| --- | --- |
| `/help`、`/session` 或 `/topic` | 按当前账号、聊天和权限分类展示可用命令及别名。停用的命令、无权使用的工作区操作和空分类会隐藏。 |
| `/new` | 默认下条普通消息创建新 Session。开启 `CHAT_BOT_OWNER_NATIVE=1` 后，主人私聊立即创建并选中原生 DSH 会话。两种方式都保留已有记录。若 DSH 已删除原会话，可用此命令解除失效绑定。有任务运行、排队或回复待发送时拒绝切换。普通用户只切换本人的受限绑定。 |
| `/status [任务ID]` | 查询本人任务的排队、运行、等待、完成、取消或失败状态。 |
| `/stop [任务ID]` | 停止指定任务；运行中的任务在同步核对实时回合后取消，排队任务按自己的输入项移除，旧任务不会停止后来的回合。 |
| `/result [任务ID]` | 用当前消息取回已生成的结果，适用于超时、回复过期或发送结果未知的情况，不重新执行任务。 |
| `/input 交互ID 回答` | 回答指定问题；多问题使用 JSON 对象，例如 `{"name":"Alice","choice":["A","B"]}`。选项必须使用提示中的原标签。 |
| `/remember [me\|here\|shared:空间ID] 内容` | 显式保存当前有权修改空间中的记忆。 |
| `/memory [list]` | 列出当前可见记忆及其 ID。 |
| `/forget 记忆ID` | 删除当前有权修改的记忆，停止后续检索。 |

`/status`、`/stop` 和交互回答绕过普通任务队列，因此任务等待模型或人工输入时仍可处理。`/new` 的切换和命令回执持久化；消息重投不会再次切换或把旧停止请求作用于新任务。中断的控制命令不会在启动时自动重放。

### 从私聊查阅和接续 DSH 会话

| 命令 | 行为 |
| --- | --- |
| `/history current` | 查看当前会话的标题、来源、工作区和完整 ID。 |
| `/history 昨天 项目排期` | 按消息日期与标题或正文关键词查询。日期也可使用「今天」或 `YYYY-MM-DD`。 |
| `/history 昨天 项目排期 --extract 截止时间` | 能定位时取出原文；有多个结果时提供候选号。 |
| `/history read <候选号或完整ID> [关键词]` | 读取聊天原文。候选号供原私聊的发起者使用，保存 10 分钟。 |
| `/resume <完整ID>` | 恢复旧会话，后续普通消息进入原 ID。目标或当前会话忙时提示稍后切换。 |

主人可查询该 Bot 的各渠道历史及相连 DSH 宿主可列出的原生会话，可接续同一私聊中自己创建的普通 Bot 会话和 DSH 可恢复的原生会话。查到其他用户的私聊、共享群聊或附件讨论时可以读取原文。额外管理员与普通用户须单独获得授权，其历史范围仅包括本人通过对应渠道账号创建的个人会话。

`CHAT_BOT_HISTORY` 是可选 JSON 对象。`timeZone` 省略时使用宿主时区。`grants` 的每项填写 `platform`、`accountId`、`userId`，默认授予查询权限，`resume: true` 另外允许切回该用户在同一私聊中创建的普通会话。若渠道配置了权限上限 `permissions`，查询须包含 `history.read`，切换同时须包含 `session.resume`。

在电脑端完成一轮 DSH 工作后，可用手机查询原 ID 并 `/resume`。续聊使用原会话自己的 DSH 工作区。Bot 连接的 DSH 后台需要在线并能访问原工作目录。两端的消息写入同一历史，审批与补充问题由发起该轮的一端处理。当前选择跨 Bot 重启保存。`/new` 结束续聊，在当前 `/ws` 选定的工作区创建新会话。`/ws history` 汇总选定工作区，`/history` 可在授权范围内按日期、标题或正文查询会话。

### 主人私聊的原生会话与文件取回

在个人 `.env` 中设置 `CHAT_BOT_OWNER_NATIVE=1` 并重启 Bot。默认关闭。仅为已配置的渠道主人开放。需要模型交付文件时，选用支持 `present` 的 Preset。本仓库验证的 DSH 0.2.2-rc.5 Web 宿主可设置 `CHAT_BOT_PRESET_ID=standard`，`minimal` 缺少此工具。实际编辑能力取决于宿主中的工具和软件。

| 手机上的操作 | Bot 的处理方式 |
| --- | --- |
| `/ws use 周报项目` 后发送 `/new` | 在选中的工作区立即创建 DSH 原生会话，返回完整 ID。也可直接 `/resume <完整ID>` 接续电脑上的原生会话。 |
| 单独上传 `周报.docx` | 保存原件并回复短码，等候处理要求。附件和要求也可以一起发送。 |
| 发送「整理成一页，另存一份并交付」 | 自动使用本会话唯一待处理的原件。多份时发送 `#2A14FC5B08 整理成一页并交付` 选定文件。选定后，其他文件仍可按码使用。 |
| 发送「第二段再简短一点，交付新版」 | 在同一会话继续处理。每个成功交付文件的回合增加一个版本，保留旧版。 |
| `/files` 或 `/files page 2` | 每页列出最多 6 份有效文件，含原件或结果版本、来源会话 ID 末尾和短码。 |
| `/files 2A14FC5B08` | 直接回传指定的一份文件，无需调用模型。用清单中的实际短码替换示例值。 |

文件清单只包含当前渠道账号、主人私聊、话题和工作区内的文件。跨工作区接续以原生会话实际所属的工作区为准。该工作区须为默认工作区或已授权的额外工作区。`#短码` 处理要求还须匹配当前会话。短码随文件失效，默认保留期见下方文件接口说明。模型处理失败仍可取回已保存的有效原件。任务完成和 `/result` 只回复文字和取回入口。QQ 需具备私聊文件发送权限，微信需有效的回复上下文。

群聊（包括主人）、其他用户私聊（包括管理员）、未选中原生会话时的附件，以及之前的只读附件讨论都保留原权限。启用后，`/file` 是 `/files` 的默认别名，列表、分页和取回均可使用。两者共用 `owner.files` 的权限和停用配置。为该 ID 自定义 `aliases` 会替换默认别名。若设置了渠道权限上限，完整流程需要 `session.reset`、`history.read`、`session.resume`、`chat.submit`、`task.read`、`file.write`、`file.read`、`file.send` 和 `interaction.answer`。额外工作区还需 `workspace.select`。

**原生会话可使用项目工具。** 内置文件桥为每个任务建立工作副本，不能靠副本隔离项目文件。首次处理附件起，该会话的 Bot 回合及后续追问调用 `read_attachment` 和 `present` 以外的工具时，需要主人核对参数并发送 `/input <交互ID> 确认` 或 `/input <交互ID> 取消`。宿主额外审批可能再次要求确认。超时、停用 `/input` 或问题超过 1000 个字符时拒绝操作。电脑端发起的回合沿用宿主策略。

内置文件桥只登记本次成功回合通过 `present` 明确交付在任务 `out` 目录下的普通文件。子目录、链接和回答中提到的路径不能直接取回。成果保存在托管存储中，任务目录在任务结束 24 小时后清理。自定义文件桥需自行实现输入准备和成果收集。

### 宿主交互与恢复边界

插件只接管由自己提交的当前回合。除上文需要主人确认的原生会话外，DSH 发起审批请求时核对当前任务、操作会话、管理员身份及渠道授权，通过后自动返回一次性同意。普通用户、已撤权或已取消的请求直接拒绝。宿主的 `never` 策略仍直接拒绝，不能通过自动审批绕过；其他宿主会话继续使用原应答者。

需要补充任务信息时使用 `/input`。只有原任务发起人当前有权执行补充回答命令，Bot 才会等待回答。命令停用或渠道缺少 `interaction.answer` 时，Bot 结束该补充请求，并在回传任务结果时说明原因。待发送的提问也会在投递前重新核对权限。交互 ID 绑定实际问题回调，可取得宿主 call ID 时一并保存。并行问题各有独立 ID，回答需要匹配原任务、原聊天、提交者、类型和有效期。输入按问题 ID 校验完整性，选项问题继续校验原选项。

`CHAT_BOT_INTERACTION_TIMEOUT_MS` 用于补充问题，默认 300000 毫秒，可设置 1000～3600000。timed 问题会持有宿主等待声明，直到回答、业务取消或本地有效期结束。超过 1000 个 Unicode 字符、无法在一条提示中完整展示的问题会拒绝处理。

待回答的宿主 Promise 不能跨进程保存。插件卸载会撤销持有的交互，重启后的旧交互标记为失效，旧 `/input` 不会回答新的问题，历史人工审批记录也不会自动重放。任务仍按原回合核对状态；可恢复的结果自动回传，失效交互需重新发起。旧数据库会自动升级，原绑定和任务保留；旧记录没有可验证的回复地址时使用 `/result` 取回。

模型窗口与自动压缩由宿主和所选 Preset 管理；固定版本内置的 `standard`、`minimal` 等 Preset 已包含压缩能力，自定义 Preset 需自行确认。多话题群可使用按成员模式减少上下文混杂，按话题路由留待后续。不同 Session 分开聊天历史，共用工作区文件或记忆服务的权限需另外控制。

### 微信渠道接口

微信契约、ClawBot 客户端与适配器由 `dsh-chat-bot/weixin` 导出：

```ts
import { createWeixinAdapter, createClawBotWeixinClient, type WeixinClient } from 'dsh-chat-bot/weixin'
```

| 组件/类型 | 约定 |
| --- | --- |
| `WeixinConfig` | 保存已绑定账号的 `botId`、`baseURL` 和个人凭据引用 `tokenRef`。 |
| `WeixinReplyTarget` | 保留目标用户、入站 `contextToken` 与 `receivedAt`，供原路回复与动态时效检查使用。 |
| `WeixinTextMessage` | 统一私聊文字、发送者、原消息 ID、引用文本、被引用消息的服务端 ID 和回复上下文。 |
| `WeixinClient` | 持续接收消息的 `listen`、回复文字的 `sendText`、可选 `canReply` 有效性校验和 `startTyping` 输入态提示，均接收 `AbortSignal`。`sendText` 可以返回服务端消息 ID，未返回 ID 时仍支持按编号展开。 |
| `ClawBotWeixinClient` | 基于 iLink HTTPS JSON 协议实现扫码后长轮询（`getupdates`）、游标持久化、退避重连、`errcode -14` 停机、`sendmessage` 校验、`sendtyping` 输入态和同用户新鲜 `contextToken` 兜底。 |
| `WeixinLocalStore` | 按账号摘要隔离保存 `0o600` 凭据和同步游标至 `$DSH_HOME/plugins/dsh-chat-bot/weixin/`。 |
| `createWeixinAdapter` | 将 `WeixinClient` 接入公共 `ChannelAdapter`，负责私聊排版（`weixinReplyPolicy`）、输入态生命周期与私有上下文恢复。 |

扫码绑定与独立联调：

```sh
npm run build
npm run weixin:login
npm run weixin:echo
```

`npm run weixin:login` 在终端渲染二维码，确认后把 `botId`、`baseURL`、`botToken` 与扫码 `ownerUserId` 写入本机私有目录；设置 `WEIXIN_DEBUG_PROTOCOL=1` 可输出不含令牌与正文的接口调试摘要。`dsh web` 启动时若未显式设置 `CHAT_BOT_CHANNELS` 且未设 `WEIXIN_ENABLED=0`，会自动加载已扫码账号，`.env` 中对应变量可覆盖默认值；外部仍可通过 `weixinClientFactory` 或 `botChannelFactories` 注入自定义客户端。

当前适配器范围为私聊消息（含文本、语音转写文字、图片与文档附件入站、引用消息上下文及私聊 `/ws` 工作区读写编辑）；入站图片与文件在核心鉴权后按需从 iLink CDN 下载并经 AES-128-ECB 解密，接入 DSH 原生看图与 `read_attachment` 工具。`ClawBotWeixinClient` 默认按 `150000` 毫秒（可通过 `WEIXIN_REPLY_TTL_MS` 调整）校验 `contextToken` 有效性，原令牌过期时优先借用同一用户最近一次入站消息的新鲜 `contextToken` 送达，均过期则标为 `expired` 交由 `/result` 取回。主人可用 `/files 短码` 取回文件。内置客户端通过 iLink 申请上传地址、加密上传至 CDN，再发送文件消息，参见腾讯的[上传实现](https://github.com/Tencent/openclaw-weixin/blob/main/src/cdn/upload.ts)和[文件消息实现](https://github.com/Tencent/openclaw-weixin/blob/main/src/messaging/send.ts)。当前不支持微信群聊。

微信引用展开优先匹配成功发送后返回的 `message_id` 和入站 `ref_msg.svr_id`，兼容 `ref_msg.message_item.msg_id`。仅凭本地 `client_id` 或最近一条回答无法定位。字段可参考腾讯的 [iLink 接口类型](https://github.com/Tencent/openclaw-weixin/blob/v2.4.9/src/api/types.ts)和[引用消息处理](https://github.com/Tencent/openclaw-weixin/blob/v2.4.9/src/messaging/inbound.ts)。

### 文件接口与接入边界

Bot 默认接收各种文件。QQ 在核对账号、聊天权限和附件大小后下载原件，DSH 通过原生文件入口接收。模型可用 `read_attachment` 读取源代码、Word（`.doc`、`.docx`）、有文字层的 PDF 等文件。文字读取支持 UTF-8、带 BOM 的 UTF-16 和常见中文 GBK/GB18030 编码。文件无法处理时会返回原因。

图片由 DSH 校验格式和尺寸，当前模型须支持图片输入。只读讨论中单独发图时，Bot 会请模型简述画面并识别可辨认的文字。开启主人原生会话后，在该会话里单独发图会先保存原件并等候处理要求。可以使用[测试图](./tests/fixtures/qq-vision.png)联调。

在已授权的群里，A 可以随 @ 机器人消息上传附件。B 回复 A 的原附件消息并 @ 机器人提问，例如「刚才那个数字怎么算的」。两条提问使用同一份原件和同一个 DSH 会话，每条任务的查询和停止权仍归提问者。如果原文件消息没有 @ 机器人，QQ 需在首次引用时提供原件，之后的追问可复用这次保存的文件。

| 接口/字段 | 职责与接入位置 |
| --- | --- |
| `FileRef` / `ChatMessage.attachments` | 使用托管文件 ID 关联输入附件，正文允许为空；消息不保存平台下载凭据或本机路径。 |
| `ChatMessage.replyToMessageId` | 渠道从原始引用事件提供被引用消息 ID，引用原附件消息可继续同一讨论。 |
| `FileStore` | 实现 get/put/open/delete；私有持久化元数据和内容，按幂等键去重，校验实际格式、长度，失败清理和失效处理。 |
| `FileService` / `FileIngress` | 在接收、读取和发送前检查当前授权及文件归属，检查数量、大小、类型和有效期。 |
| `BackendGateway.fileSupport` / `SubmitTaskRequest.inputFiles` | 声明后端输入/输出能力及可接收类型；只有经过核心授权的元数据才能交给后端。 |
| `DshFileBridge` | `prepareInputs` 返回文本块或当前 DSH 会话的原生文件回执。`collectOutputs` 按请求 ID 登记结果文件。 |
| `TaskOutcome.files` / `ReplyContent.files` | 返回文件结果，可与文字同时存在，持久化文件引用而非二进制。 |
| `ChannelAdapter.sendFiles` / `FileTransfer` | 平台实现文件发送；核心提供描述及受授权保护的 open 流，不把任意 URL/路径当作可下载文件。 |

类型和 FileService 从 `dsh-chat-bot/core` 导出，DshFileBridge 从 `dsh-chat-bot/runtime` 导出。程序装配时可向 createBot 注入 fileStore，或通过 startDshBot 装配 DSH 的默认实现。DSH 插件可提供 botFileStore、dshFileBridge 服务覆盖对应实现。

QQ 适配器把本条消息的文件名、类型和延迟下载函数放在 `Delivery.incomingFiles` 中。核心校验授权和整组文件的数量、大小，再接收文件并生成 `FileRef`。其他渠道也可在监听启动后调用 `context.files.receive`，传入消息身份和字节流，将返回的 `FileRef` 放进 `message.attachments`。带文件的消息默认作为普通任务提交。主人原生会话单独上传时先保存并回执。

普通用户默认可通过 `file.write` 和 `file.read` 上传及读取授权附件。可选渠道 `permissions` 数组作为权限上限。除已开启的主人原生会话外，每条原附件消息绑定一个只读 DSH 会话。获准使用 Bot 的同群成员回复原附件消息时共用该会话和原件，DSH 逐条处理追问。私聊附件供本人引用。该会话对所有角色只开放 `read_attachment`，工具每次校验当前任务和附件归属。`/status`、`/stop`、`/result` 仅定位本人提交的附件任务，执行依据命令权限配置。

文件绑定逻辑 Bot、工作区、平台、账号、聊天/话题及所有者。群成员只有通过引用同群的原附件消息才能读取共享原件，输出文件必须属于原请求。共享讨论的历史来自原件和群内提问。发到群里的文件依照平台规则对群成员可见，托管授权不控制已发送副本。DSH 工作区访问由宿主工具与运行环境控制。

默认每次最多 8 个文件，单文件 20 MiB、总计 50 MiB。可用 `CHAT_BOT_FILES` JSON 配置 `maxFiles`、`maxFileBytes`、`maxTotalBytes`，并用可选的 `allowedMediaTypes` 收紧允许上传的类型。默认上传允许各类型文件，读取工具按实际内容选择解析方式。内置工具每次返回最多 4000 个 Unicode 字符，PDF 支持按页读取，长内容可用 `offset` 续读。自定义文件桥的文本块合计最多 65536 个 JSON UTF-8 字节。

文件发送前重新检查归属、有效期和权限。主人原生会话文件需用 `/files 短码` 主动取回。对于自定义桥直接随任务发送的文件，渠道不支持发送时给出明确文字提示，文件结果保持 blocked。发送结果不明记为 unknown，不自动重发，管理员可通过新消息 `/result` 取回本人结果。文字与文件不是平台原子操作，文字成功后文件失败时整组记为 unknown。元数据临时不可读时保留待发送状态，等待恢复扫描。

默认原件存放在 Bot 数据库旁的私有 `.attachments` 目录。原生通用附件引用这份原件，DSH 本地派生图和请求缓存随原件清理。未关联任务的文件从上传成功起保留 24 小时，已关联的文件从最后一个任务结束起保留 24 小时，活跃任务引用的文件会继续保留。Bot 在启动和运行期间清理过期文件，读取时直接核对过期时间。附件工具返回的文字随 DSH 会话历史保存。SQLite 记录任务和文件引用，自定义 `FileStore` 的生命周期由注入方管理。

### 模型配置

模型 API 由每个人自己的 DSH 环境管理。开发者可以选择 DeepSeek 官方 API 或第三方中转平台，插件通过 `DshGateway` 的会话切面使用宿主，渠道适配器不分别实现厂商鉴权。

使用内置 DeepSeek 提供商时，在 DSH 的“设置 → 模型”填写密钥并选择模型。使用第三方平台时，添加“自定义模型 API”，按平台文档填写协议、基础地址、精确模型 ID 和密钥；不能仅替换密钥而沿用另一平台的协议和地址。

仓库提供两个模板：

- `config/dsh-home.env.example`：密钥变量示例，可用于个人 `DSH_HOME` 下的 `.env`，也可由启动环境直接注入。中转示例引用 `CHAT_BOT_MODEL_API_KEY`，官方提供商使用 `DEEPSEEK_API_KEY`。
- `config/dsh-models.example.patch.yml`：第三方 OpenAI Chat Completions 提供商示例。复制为 `config/dsh-models.local.patch.yml`，修改地址和模型 ID，再加载个人副本。

```sh
dsh web --patch config/dsh-models.local.patch.yml
```

该模板只展示一种协议；使用 Responses、Anthropic Messages 或 Gemini 接口时，应选择平台实际支持的协议。已有其他提供商配置时，应通过设置页合并，或在个人 patch 中保留同一条目的其他配置。不要直接覆盖别人使用中的配置。模板不含真实密钥，也不会自动加载。

配置模型后还需在 DSH 中选择它。插件创建的 Session 使用宿主默认或 Preset 配置的模型；可在该 Session 中检查实际选择。独立 `npm start` 入口仍使用 echo。

### CFFF 校园 DeepSeek

仓库提供 `config/dsh-models.cfff.example.patch.yml`，按校园平台说明配置自定义提供商：

| 字段 | 值 |
| --- | --- |
| 提供商 ID | `cfff-deepseek` |
| 显示名称 | `CFFF-DeepSeek` |
| API 协议 | OpenAI Chat Completions，配置值为 `openai-completions` |
| Base URL | `http://console.cfff.fudan.edu.cn/token/v1` |
| 模型 ID | `deepseek-v4-flash` |
| 上下文窗口 | `132096` tokens（按当前校园路由返回的限制配置） |
| 最大输出 | `8192` tokens |
| 密钥引用 | `CFFF_DEEPSEEK_API_KEY` |

将个人密钥配置到启动环境，或填入个人 `DSH_HOME` 下的 `.env`：

```dotenv
CFFF_DEEPSEEK_API_KEY=自己的校园平台密钥
```

随后从项目根目录启动 DSH：

```sh
dsh web --patch config/dsh-models.cfff.example.patch.yml
```

在模型选择器中选择 `CFFF-DeepSeek` 下的 `DeepSeek V4 Flash（CFFF）`。也可以在 DSH 的“自定义模型 API”页面填写表中的协议、地址和模型 ID，并在该页面保存个人密钥。

模型 ID 使用 `deepseek-v4-flash`，不附加空格或模型文件路径。Base URL 保留 `/token/v1`，不手动附加 `/chat/completions`。若校园平台要求启用上游路由，需要按平台说明完成；本示例只配置 DSH 端，不会替平台开启路由。

示例显式限定窗口和输出预算。输入与最大输出之和需要小于路由的总窗口；沿用模型目录中较大的默认输出预算，会使普通 DSH 提示也因超出上下文窗口而被拒绝。校园路由的额度变化时，应同步调整这两个值。

发起模型请求的是 DSH 所在机器，该机器需要具备校园网访问条件。个人电脑能访问校园网，不代表另一台远程服务器也能访问。配置变化时可复制为 `config/dsh-models.cfff.local.patch.yml` 再修改，个人副本已被忽略；真实密钥不写入 YAML 或仓库。

该示例配置的是 DSH 宿主模型。再完成上面的工作区、授权和群策略配置，以 DSH 插件模式运行即可使用该模型执行 QQ 任务。

### 配置加载约定

- `npm start` 通过 Node.js 的 `--env-file-if-exists=.env` 加载项目 `.env`。
- 插件自身只读取 `process.env`。选定版本的 DSH 启动器会加载普通环境变量，优先级为：继承的进程环境、启动工作目录的 `.env`、`DSH_HOME` 下的 `.env`。从项目根目录启动宿主时，项目 QQ 配置可以由启动器加载。
- 宿主将所有 `DSH_*` 名称视为启动变量，只允许由进程环境提供。因此插件在 `.env` 中使用 `CHAT_BOT_*`。旧 `DSH_BOT_*` 名称仍兼容从进程环境传入；迁移旧 `.env` 时，将其前缀改为 `CHAT_BOT_`。
- `DSH_HOME`、`PATH` 等启动变量应在进程环境中设置，不写入上述环境文件；Web 端口使用 `--port` 参数指定。
- 项目的 `.env` 用于个人 QQ 配置；DSH 凭据设置或个人宿主环境用于模型密钥，避免多处重复设置导致覆盖。

## 启动与联调

QQ 应用需要先在 [QQ 开放平台](https://q.qq.com/) 创建，并具备所用场景的权限。连接协议和凭据说明见 [腾讯 SDK 使用指南](https://github.com/tencent-connect/qqbot-nodejs/blob/main/USAGE.md)。

独立运行用于验证 QQ 文字收发，填写个人 `.env` 后执行：

```sh
npm run build
npm start
```

看到“QQ 机器人已就绪，正在监听消息。”后，向机器人私聊发送文字，或在允许使用的群里 @ 它，预期得到“收到：原文”。Ctrl+C 停止连接。

作为 DSH 插件运行时，先安装固定版本宿主和插件管理工具：

```sh
npm install --global @deepseek-ai/dsh@0.2.2-rc.5 pnpm@11.28.5
npm run build
dsh plugin --profile web add "link:PROJECT_PATH"
dsh web
```

`PROJECT_PATH` 是占位符，替换为本地项目的绝对路径。命令从项目根目录执行；宿主读取凭据后加载 `dist/index.js`，等待 `sessionController`、`workspaceRegistry`、`agents` 就绪，再调用 `apply(ctx)`。请先完成 DSH 文字闭环配置。pnpm 只供 DSH 管理 profile 依赖，本项目自身仍使用 npm 和 `package-lock.json`。同一个 QQ 应用不要同时运行独立入口和 DSH 插件入口。

修改源码后重新编译；需要时重启 DSH 以加载新的构建产物。Web 访问地址以启动日志为准。服务器无需图形界面，可以使用 `dsh web --no-open`；多人联调时为各自实例指定不同端口。

## DSH 网关接口

核心的 `BackendGateway` 位于 `src/core/ports/backend.ts`。旧 `DshGateway` 名称与 `src/host/dsh-gateway.ts` 保留兼容导出：

```ts
import type { DshGateway } from 'dsh-chat-bot/gateway'
```

这是本项目的适配契约，不是 DSH 官方 SDK 的方法声明。`DshHostGateway` 已实现完整 `DshGateway`，由运行入口创建实例，连同宿主控制与交互桥接注入处理器。`DshMessageGateway` 保留为纯消息切面的类型别名。渠道和业务模块不依赖厂商模型 SDK。

| 方法 | 项目约定 |
| --- | --- |
| `createSession` | 已实现，调用宿主 `create`，持久化期望 ID 和实际返回的 Preset。 |
| `submitTask` | 校验路线与工作区，调用带稳定 `requestId` 的 `prompt`；保存原文与解析后输入，将授权资料作为带来源的参考数据注入。 |
| `getTask` | 已实现，按请求的 `source.rpcId` 定位真实 turn，结合该 turn 的结束事件判断状态。 |
| `waitForTask` | 已实现，使用宿主 `wait` 分段等待，再读取对应回合结果；只提取最终文字，排除推理与工具内容。 |
| `isSessionBusy` | 查询会话是否仍有运行、排队或等待的工作，作为切换前的检查。 |
| `cancelTask` | 按原请求定位，实时回合校验和 Agent 取消之间不让出事件循环；排队任务按具体输入 ID 移除。 |
| `respondToInteraction` | 向有效交互绑定的宿主回调提交一次性决定或结构化答案。 |

所有操作接收 `AbortSignal`。取消一次等待不等于停止宿主任务，停止必须显式调用 `cancelTask`。提交结果不明时，依据稳定请求 ID 核实已有回合，不盲目重投。网关实现还须检查原消息与会话的平台、Bot 和聊天一致；上层处理器在提交、查询、停止和回答交互前检查用户权限及任务归属。

当前 QQ 的 `botId` 使用 AppID。会话和投递键必须包含 Bot 标识，不能因为两个开发者使用相同测试文本，就把不同机器人的消息或历史合并。参考资料中的空间和条目 ID 用于检查可见范围，不能替代授权判断。

当前插件调用流程为：

```text
渠道适配器 → BotRuntime → BotApplication → 核心服务 → BackendGateway → DSH
                             ↓
                         outbox → 当前授权与回复检查 → 原渠道账号
```

宿主 `prompt` 只确认入队，不返回答案或本项目的 `runId`。`runId` 使用插件的稳定请求 ID，实际宿主 turn 另行持久化；不能把最新一条 assistant 消息直接当作本次结果。停止和回答前均核对具体回合，读取状态与控制操作分开记录。

## 现有实例升级

1. 等运行任务收尾，停止使用同一渠道账号的旧监听实例；不要让新旧程序同时连接一个 QQ 应用。
2. 对停止后的 Bot 数据目录和对应 DSH 状态做一致性备份，再编译并启动新版。SQLite 升级到 v3，沿用原绑定、请求 ID、任务和发送状态；逻辑 Bot 映射一旦建立，增加渠道不会搬动数据库。
3. 核对原 Session、任务与 outbox。旧任务只查询原回合，已发送和发送未知的结果不会自动重发。用一条新消息验证模型完成及平台发送成功。
4. 旧程序不能直接打开 v3 数据。需要回退时，停止新版并恢复匹配的备份；新版已接收新业务后，不直接覆盖数据库丢弃新增任务或发送记录，应先保存并核对新增状态。

## 开发与验收

修改公共接口前先约定类型和行为；接口变更在同一个 PR 中更新调用方、示例和说明。

功能在各自分支开发，通过 PR 合并。新增或升级依赖时由该 PR 同时更新版本清单和锁文件，其他人拉取后运行 `npm ci`。不要为个人 API 地址、模型 ID 或 Bot AppID 修改共享源代码。

CI 在 push 和 pull request 时分别使用 Linux、Windows 执行 `npm ci` 和 `npm run check`，npm 版本从项目声明读取。基础检查不注入真实密钥，不连接 QQ 或付费模型；真实网络联调单独进行。

日常开发使用模拟 QQ 客户端、模拟微信 iLink HTTP 响应及按固定宿主协议实现的测试替身，验证会话隔离、队列、重启、提交不确定和发送不确定状态。真实模型验收固定一套模型配置，检查任务状态、工具调用和回复归属，不要求不同模型生成相同措辞。发布前由指定联调环境验证 QQ 私聊、群 @、断线恢复及目标 DSH 版本的插件加载和卸载。

安装宿主后可运行 `npm run build`，再执行 `npm run check:host -- /absolute/path/to/node_modules/@deepseek-ai/dsh`。该检查在临时 `DSH_HOME` 中启动固定版本宿主，监听随机本地端口，使用内存模型，验证加载卸载、多轮历史、会话切换、主人新建原生会话、附件工具确认和 `present` 交付、任务控制、原生交互、数据库恢复，以及无 QQ 的微信装配、扩展命令、记忆注入和可选文件桥；结束后清理数据。无需 QQ 或模型凭据，不发起外部模型请求。普通 `npm run check` 与 CI 不依赖全局宿主。

自动化检查覆盖分层依赖、多渠道授权、注册命令、记忆隔离与引用、双渠道调度、微信回复恢复及旧 SQLite 兼容。真实 QQ→DSH→QQ 验收需同时确认对应回合 `completed` 和结果 outbox `sent`；仅发送错误提示不能算模型成功。真实微信登录与网络收发单独验收。
