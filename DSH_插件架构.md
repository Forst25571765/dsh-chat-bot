# DSH 多平台机器人架构

本文从一条 QQ 或微信消息出发，介绍插件如何选择 DSH 会话、执行任务并把结果发回原聊天。

[消息流程](#3-消息处理流程) · [权限](#4-用户身份与权限) · [会话](#5-会话与工作区管理) · [命令](#6-命令注册与扩展) · [文件](#7-附件与文件管理) · [投递恢复](#9-回复与任务恢复) · [扩展接口](#11-公共接口与扩展方式)

## 1. 系统概述

一个逻辑 Bot 可以同时连接多个 QQ 和微信账号。QQ 使用官方 SDK，支持私聊和授权群里的 @ 消息。微信通过内置的 ClawBot（iLink）客户端接入，目前支持私聊。

两个渠道共用命令、授权、会话管理和任务恢复逻辑。DSH 负责模型、预设、会话历史和工具执行。插件记录聊天与 DSH 会话的对应关系，并跟踪每个请求的处理和投递结果。

例如，主人在手机上请机器人修改周报。渠道接收文档，核心检查会话和文件权限，DSH 处理文档并交付成品。主人用 `/file` 选择版本后，插件通过原账号发送文件。

日常操作见 [README](./README.md)，安装和接入见[配置与部署指南](./配置与部署指南.md)，代码归属和测试见[三模块分工与接口约定](./三模块划分与接口约定.md)。

## 2. 整体架构

[插件入口](./src/index.ts)读取配置后调用 [startDshBot](./src/runtime/create-bot.ts)，连接宿主、存储和渠道。`createBot` 把这些实现传给核心，多个渠道账号共用一个 `BotRuntime`。

```mermaid
flowchart TB
    QQ["QQ 适配器"] --> Runtime["BotRuntime · 去重与排队"]
    WX["微信适配器"] --> Runtime
    Runtime --> App["BotApplication · 授权与事件分类"]
    App --> Registry["CommandRegistry · 命令分发"]
    App --> Services["会话与历史、任务、交互、记忆、文件"]
    Registry --> Services
    Registry --> Permissions["PermissionsService · 工具确认策略"]
    Services --> Gateway["BackendGateway"]
    Gateway --> DSH["DshHostGateway · DSH 会话与工具"]
    Services --> Store["仓储接口 · SQLite 与本地文件"]
    Permissions --> Store
    App --> Delivery["DeliveryService · 回复投递"]
    Recovery["RecoveryService · 任务恢复"] --> Delivery
    Delivery --> Store
    Delivery --> Channels["ChannelRegistry · 找到原账号"]
```

| 要了解的内容 | 从这里读起 |
| --- | --- |
| 插件如何启动、装配和停止 | [runtime/config.ts](./src/runtime/config.ts)、[runtime/create-bot.ts](./src/runtime/create-bot.ts) |
| 平台事件如何变成统一消息 | [QQ 适配器](./src/channels/qq/adapter.ts)、[微信适配器](./src/channels/weixin/adapter.ts)、[消息契约](./src/core/contracts.ts) |
| 如何排队、判断权限和分发请求 | [BotRuntime](./src/core/bot.ts)、[BotApplication](./src/core/application.ts)、[AuthorizationService](./src/core/authorization.ts) |
| 命令如何调用业务服务 | [内置命令](./src/commands/)、[命令上下文](./src/core/commands/types.ts)、[核心服务](./src/core/services/) |
| 如何决定工具调用是否需要主人确认 | [PermissionsService](./src/core/services/permissions.ts)、[HostInteractions](./src/host/interactions.ts)、[HostAccess](./src/host/access.ts) |
| 如何调用 DSH 和保存状态 | [核心接口](./src/core/ports/)、[宿主适配](./src/host/)、[存储实现](./src/storage/) |
| 如何生成和发送回复 | [公共排版](./src/formatting/)、[DeliveryService](./src/core/services/delivery.ts)、[ChannelRegistry](./src/core/channels.ts) |

`core` 通过接口访问渠道、后端与存储。平台 SDK、DSH 服务和 SQLite 的具体实现由装配层传入。这样可以单独启动微信，也可以在测试中用受控的后端和渠道运行同一套业务逻辑。

## 3. 消息处理流程

1. **适配器接收消息**，提供 `ChatMessage`、回复地址和可按需读取的附件。QQ 会去掉群消息开头指向机器人的 @ 标记。微信将引用内容与本次输入分开。
2. **`BotRuntime` 去重并排队**，先核对注册账号，再过滤正在处理或近期处理过的重复事件。普通消息通常按会话排队。在同一主人私聊中，切换工作区和后续提问按顺序执行。
3. **`BotApplication` 检查权限并分类**，将事件记为任务、命令或摘要展开。首次分类、工作区、命令 ID 和参数随事件保存，重投时沿用原记录。
4. **核心服务执行请求**。普通任务由 [TaskService](./src/core/services/task.ts) 取得会话、附件和可见记忆，交给 DSH。命令调用对应服务。展开请求读取先前回答的详细摘要。
5. **投递服务把结果发回原聊天**。任务结果、命令回执和详细摘要进入待发记录表 `outbox`。发送前复核权限和回复地址，发送后记录渠道回执。

### 为什么要区分消息、任务和回合

同一条平台消息可能被多次投递。[requestIdFor](./src/core/session-router.ts) 根据平台、账号、聊天类型、聊天、话题和消息 ID 生成稳定的请求 ID。切换工作区或修改命令别名后，重复事件仍能找到原请求。

[宿主适配器](./src/host/dsh-host-gateway.ts)把请求关联到实际的 DSH 会话和回合。提交结果不明时，先查找原请求。等待超时只结束本次等待，用户发送 `/stop` 才会请求宿主取消任务。

## 4. 用户身份与权限

`CHAT_BOT_ID` 标识逻辑 Bot，默认值为 `default`。渠道账号由 `platform` 和 `accountId` 共同标识。`ChatMessage.botId` 存放渠道账号，`Principal.botId` 存放逻辑 Bot ID。QQ 和微信中相同的用户 ID 分别授权。

[AuthorizationService](./src/core/authorization.ts) 先检查渠道准入，再检查命令和具体资源。默认开放普通私聊。关闭 `publicChat` 后，普通用户需要进入用户白名单。QQ 群始终需要进入群白名单。

| 身份 | 默认能力 |
| --- | --- |
| 普通用户 | 对话、只读附件讨论、查看帮助、开启自己的会话、查询和控制本人的任务 |
| 额外管理员 | 由 `adminUserIds` 指定，可使用操作会话、回答交互问题和管理获准的记忆空间 |
| 主人 | 由 `ownerUserId` 指定，拥有管理员能力，还可在私聊中管理工作区、查看完整历史、接续原生会话和使用已开启的文件服务 |

QQ 群主和群管理员身份不会自动授予 Bot 管理权限。任务操作始终核对原渠道账号、聊天和提交者。即使多人共享一份附件讨论，每个人也只能停止自己的任务。

### 哪些操作要确认

[HostAccess](./src/host/access.ts) 根据会话类型限制可用工具，执行时复查任务、回合和用户身份。[HostInteractions](./src/host/interactions.ts) 处理宿主审批与交互，宿主明确拒绝的操作仍然禁止执行。

| 场景 | 处理方式 |
| --- | --- |
| 管理员常规操作 | 插件对当前仍获授权的管理员任务自动应答 DSH 审批。模型需要补充信息时，通过 `/input` 回答 |
| 主人在额外工作区的普通会话中修改文件 | [编辑工具](./src/host/workspace-edit.ts)先展示修改预览。主人在原私聊回复 `确认` 或 `取消`，写入前工具会再核对文件版本 |
| 主人在原生会话中处理上传文件 | 从首次处理附件的回合开始，当前及后续 Bot 回合按工作区的[工具确认策略](#工具确认策略)决定是否请求确认 |

### 工具确认策略

[DshHostGateway](./src/host/dsh-host-gateway.ts) 在原生会话首次使用上传文件时为任务设置 `confirmTools`，同一会话后续的 Bot 任务也会带上这个标记。`HostInteractions` 和 `HostAccess` 共用 `shouldConfirmTool`，分别在请求审批和执行工具时检查是否需要额外确认。

```mermaid
flowchart TB
    Task{"任务带有 confirmTools 标记？"} -->|否| Normal["沿用常规审批和工具限制"]
    Task -->|是| Mode["优先使用工作区设置，其次使用全局默认值"]
    Mode --> Select{"当前模式"}
    Select -->|bypass| Skip["跳过额外确认"]
    Select -->|strict| Tool{"读取附件、交付成品或本次调用已确认？"}
    Tool -->|是| Skip
    Tool -->|否| Ask["通过 /input 等待主人确认"]
    Ask -->|取消或超时| Deny["拒绝本次操作"]
    Ask -->|确认| Check["核对任务身份与宿主工具限制"]
    Skip --> Check
```

`PermissionsService` 优先使用工作区设置，其次使用全局默认值。两者均未设置时使用 `strict`。全局设置限定在同一逻辑 Bot、平台、渠道账号和主人身份内。

在 `strict` 下，`read_attachment` 和 `present` 免额外确认，其他工具由主人通过 `/input` 逐次确认。在 `bypass` 下，插件自动批准符合条件的宿主审批请求。两种模式都保留原有的工具权限、宿主拒绝规则和普通工作区的编辑预览。

运行时通过 [modeForTask](./src/runtime/create-bot.ts) 在每次检查时读取策略。任务中途切换模式会影响后续调用，已发出的确认请求仍等待主人回答或超时。

## 5. 会话与工作区管理

[SessionRouter](./src/core/session-router.ts) 按工作区、平台账号、聊天类型、聊天和话题查找会话。群成员、执行权限和原附件消息会进一步区分会话。管理员变为普通用户后，下一次普通对话进入受限会话。

| 使用场景 | 会话如何选择 | 工具范围 |
| --- | --- | --- |
| 普通用户对话 | 私聊独立，群内按成员隔离 | 公开网页搜索和读取 |
| 管理员常规对话 | 私聊按聊天绑定，群内可配置共享或按成员隔离 | 宿主预设和策略允许的工具 |
| QQ 群附件讨论 | 同群、同话题引用同一条原附件消息时共享讨论记录 | 只读本次授权的附件 |
| 普通私聊附件 | 按原附件消息建立独立讨论 | 只读本人授权的附件 |
| 主人切换到额外工作区 | 使用该项目的普通会话 | 列目录、搜索、读取，以及获准后预览和确认修改 |
| 主人接续或创建原生会话 | 直接使用 DSH 中的项目会话 | 原生项目工具，启用文件服务后可处理和交付文件 |

### 切换项目与接续会话

- `/ws use` 保存当前私聊选中的工作区，结束此前的接续，回到该项目的普通会话。QQ 和微信分别记住各自的选择。
- `/resume` 通过完整 ID 选中旧会话。后续消息沿用该会话实际所属的工作区，`/ws` 的选择保持不变。
- `/new` 在 `/ws` 选中的工作区开始新会话。默认先重置绑定，下一条普通消息到达时再创建。开启 `CHAT_BOT_OWNER_NATIVE=1` 后，主人私聊发送 `/new` 会立即创建并选中原生 DSH 会话。

`/permissions` 优先使用已选原生会话所属的工作区，否则使用 `/ws` 选中的工作区。执行工具时，`PermissionsService` 优先读取任务的 `fileScope.workspaceId`，缺省时取会话所属的工作区。

例如，主人用 `/ws use 周报` 选择周报项目，再用 `/resume` 接续预算项目的原生会话。此时提问、处理文件和调整确认模式都针对预算项目。发送 `/new` 后，新会话属于周报项目，使用该项目的确认模式。

查询或停止附件任务时，[TaskService](./src/core/services/task.ts) 还会核对命令接收和执行时的工作区。即使指定了任务 ID，切换项目后也需要先回到原项目才能操作之前的附件任务。

[SessionService](./src/core/services/session.ts) 在重置前检查排队、运行中的任务和待发回复。即使原会话已从 DSH 删除，确认删除且没有未完成的任务或回复后，`/new` 也能解除失效绑定。普通会话迁移、归档或暂时无法访问时保留原绑定。

### 历史查询和接续权限

[HistoryService](./src/core/services/history.ts) 合并插件保存的会话绑定与 [DSH 历史](./src/host/session-history.ts)。主人在私聊中能查到本 Bot 的跨平台记录，包括其他用户的私聊、群聊和附件讨论，以及 DSH 可列出的原生会话。

普通用户和额外管理员需要 `CHAT_BOT_HISTORY` 授权，只能查本渠道账号下自己的会话。授权中启用 `resume` 后才允许接续。查询候选号在原私聊中有效 10 分钟，进程重启后需重新查询。

接续普通会话时，目标必须属于本人在同一私聊中的普通对话。只读附件讨论通过引用原消息继续。主人还可接续 DSH 允许恢复的原生会话。切换前会检查当前会话和目标会话是否空闲。

## 6. 命令注册与扩展

[命令注册器](./src/commands/index.ts)在启动时合并内置命令、扩展命令和部署配置。运行后[注册表](./src/core/commands/registry.ts)冻结。命令 ID 用于配置、授权和事件重放，名称和别名供聊天时输入。

| 稳定 ID | 默认入口 | 调度 | 处理内容 |
| --- | --- | --- | --- |
| `help` | `/help`、`/session`、`/topic` | `control` | 生成当前用户的帮助菜单 |
| `session.new` | `/new` | `idle` | 检查会话空闲状态并开始新会话 |
| `task.status` | `/status` | `control` | 查看本人任务 |
| `task.stop` | `/stop` | `control` | 请求取消本人任务 |
| `task.result` | `/result` | `control` | 重新取得任务结果 |
| `interaction.input` | `/input` | `control` | 回答问题或确认操作 |
| `session.history` | `/history` | `control` | 查找会话、查看当前来源或读取原文 |
| `session.resume` | `/resume` | `serial` | 接续已有会话 |
| `workspace.select` | `/ws` | `serial` | 列出、切换、重命名或汇总工作区 |
| `owner.files` | `/files`、`/file` | `serial` | 列出或取回文件 |
| `owner.permissions` | `/permissions`、`/permission` | `control` | 查询或设置原生会话的工具确认模式 |
| `memory.list` | `/memory` | `control` | 列出可见记忆 |
| `memory.remember` | `/remember` | `serial` | 保存记忆 |
| `memory.forget` | `/forget` | `serial` | 删除记忆 |

`serial` 与普通消息排队执行。`control` 使用独立的控制队列，因此模型回答期间仍可查询或停止任务。`idle` 也走控制队列，由服务检查是否可以切换会话。默认前缀为 `/` 和反斜杠，输入 `//new` 会把 `/new` 当作普通文本发给模型。

### 帮助菜单如何生成

`access` 可设为 `user` 或 `admin`，省略时按 `admin` 处理。默认对普通用户开放 `/help`、`/new`、`/status`、`/stop` 和 `/result`。`/history`、`/resume` 还要检查私聊授权。

`/ws`、`/files` 和 `/permissions` 仅限主人私聊。后两条命令只在 `CHAT_BOT_OWNER_NATIVE=1` 时注册。若渠道配置了 `permissions` 权限列表，使用 `/permissions` 还需要列出 `owner.permissions`。即使将该命令的 `access` 设为 `user`，服务仍会核对主人身份和聊天类型。

`/help` 先筛选有权执行的命令，再由 [describeCommand](./src/core/commands/help.ts) 按当前聊天、可用工具和渠道能力调整子命令。比如渠道缺少文件发送能力时，`/files` 只展示列表用法。恢复待发的帮助消息时，插件会重新生成菜单。

### 如何添加命令

1. 在 [commands](./src/commands/) 注册内置命令。外部扩展可传给 `createBot` 或 `startDshBot` 的 `commands` 参数，也可以通过宿主的 `botCommands` 服务提供。
2. 在 `CommandDefinition` 中声明稳定 ID、名称、帮助分组、访问级别、业务权限和调度方式。处理函数通过 `CommandContext.services` 调用核心服务。
3. 用不同身份检查菜单和实际执行结果。`forCommand` 将命令声明的权限限定在本条消息，渠道 `permissions` 仍是上限，资源归属由业务服务核实。

`CHAT_BOT_COMMANDS` 支持停用、改名、配置别名和修改访问级别。`access` 中的未知 ID 或非法级别会阻止启动。`disabled`、`names`、`aliases` 中拼错的 ID 目前会被忽略。重名和别名冲突会在注册时报告。

## 7. 附件与文件管理

[FileService](./src/core/services/files.ts) 核对上传者、聊天、工作区及文件限制，随后读取渠道提供的字节流。[LocalFileStore](./src/storage/file-store.ts) 保存文件内容和元数据。业务记录用 `FileRef` 引用文件，渠道发送时才取得经过授权的 `FileTransfer`。

### 只读附件讨论

```mermaid
flowchart LR
    Upload["上传附件"] --> Save["校验并保存原件"]
    Save --> Chat["按原消息定位只读会话"]
    Quote["引用原附件追问"] --> Chat
    Chat --> Read["读取授权附件"]
    Read --> Reply["回复提问者"]
```

在授权 QQ 群里，小明上传预算表并 @ 机器人后，小红可以引用原消息并 @ 机器人追问。两人共享文件和讨论记录，任务各自独立。对同一附件的提问按顺序提交到 DSH，群附件讨论跳过长期记忆注入。主人参与这类讨论时同样只能读取附件。

[附件读取工具](./src/host/read-attachment.ts)支持 Word、带文字层的 PDF 和文本文件。图片由 [ManagedDshFiles](./src/host/native-attachments.ts) 交给支持图片输入的模型。

### 主人原生会话中的文件交付

```mermaid
flowchart TB
    Select["主人私聊选中原生会话"] --> Save["保存原件"]
    Save --> Process["按处理要求使用工作副本"]
    Process --> Present["DSH 通过 present 声明成品"]
    Present --> Version["登记本次结果版本"]
    Save --> List["/files 查看原件和各版结果"]
    Version --> List
    List --> Get["/file 短码 · 通过原账号发送"]
```

启用原生会话功能后，[OwnerFileService](./src/core/services/owner-files.ts) 检查主人身份、私聊、已选原生会话及其实际工作区。直接上传到普通会话的文件仍进入只读讨论。

| 环节 | 处理规则 |
| --- | --- |
| 选择输入 | 单独上传时先保存原件并返回短码。文件和要求一起发送时直接处理。只有一份待处理文件时自动选中，多份时用 `#短码 处理要求` 指定当前会话中的文件 |
| 处理附件 | 仅保存原件时不触发工具确认。实际处理时按[工具确认策略](#工具确认策略)检查每次工具调用，两种模式都要核对文件归属 |
| 登记成品 | [OwnerDeliveries](./src/host/owner-deliveries.ts) 为每次请求准备工作副本和输出目录。只收取本回合通过 `present` 声明、位于该目录顶层且通过校验的文件。回答中的路径不会自动成为交付文件 |
| 版本与取回 | 同一会话每次成功交付增加一个版本，同批成品共享版本号。`/result` 返回回答和取回提示。`/files` 可跨会话查看同一主人、私聊和工作区下的文件，`/file 短码` 复核归属后发送所选文件 |
| 保留时间 | 本地存储默认保留 24 小时。未使用的原件从上传时算起，任务使用中的文件暂不清理，最后一次相关任务结束后重新计时 |

## 8. 长期记忆

[MemoryService](./src/core/services/memory.ts) 管理显式保存的偏好和资料。每个空间都属于一个逻辑 Bot 和工作区，`/new` 保留已保存的记忆。

| 空间 | 可见范围 | 写入条件 |
| --- | --- | --- |
| 个人 | 同一平台账号下本人的私聊 | 本人拥有记忆写入权限 |
| 群 | 对应渠道账号下的当前群 | 具有写入权限的 Bot 管理员 |
| 共享资料 | `memory.grants` 指定的平台账号、聊天及可选成员 | 单独授予该空间的写权限，读写分别判断 |

提交任务前，服务先确定可见空间，再按关键词匹配和时间排序。默认最多引用 5 条、合计 4096 个 UTF-8 字节。DSH 将带来源的 `ReferenceFact` 作为本轮参考资料。`/forget` 给记录加上删除标记，后续检索跳过该条，原会话中的历史引用仍保留。

## 9. 回复与任务恢复

### 长回答与展开

QQ 和微信私聊都使用 [readLongAnswer](./src/formatting/answer-reader.ts) 从原回答中提取摘要。两端的短摘要上限为 150 字，详细摘要上限为 360 字。代码、差异和要求逐字展示的内容按渠道的原文长度规则处理。

| 渠道策略 | 用户如何展开 | 核心如何定位原回复 |
| --- | --- | --- |
| [QQ 私聊](./src/channels/qq/reply.ts) | 回复摘要并发送 `展开` | 用入站 `quotedReplyId` 匹配发送回执的消息 ID 或引用索引 |
| [微信私聊](./src/channels/weixin/reply.ts) | 引用摘要发送 `展开`，或发送 `展开 摘要编号` | 匹配服务端消息 ID，也可从引用标题或输入中取得 10 位摘要编号 |

[AnswerDetails](./src/core/services/answer-details.ts) 在发送成功后保存索引。展开时核对原账号、聊天、用户、工作区和任务读取权限。引用与编号指向不同记录时提示重新选择。展开直接读取详细摘要，无需再次调用模型。`/result` 返回的摘要也可展开。

### 任务完成后如何送达

[RecoveryService](./src/core/services/recovery.ts) 查询未结束的原任务，分页扫描待发记录。每个逻辑 Bot 只启动一个恢复循环。某个账号离线时，其他在线账号仍可继续投递。

| `outbox` 状态 | 含义与后续处理 |
| --- | --- |
| `ready` | 等待发送。权限、地址和渠道状态符合要求后，发送方领取这条记录 |
| `sending` | 已领取，等待平台调用返回 |
| `sent` | 平台调用报告成功，用户是否已读由平台决定 |
| `unknown` | 发送结果不明，保留记录并停止自动重发。重启时遗留的 `sending` 也转入此状态 |
| `expired` | 回复上下文、交互或文件已过期 |
| `blocked` | 当前权限、聊天归属或渠道能力无法满足投递条件 |

QQ 使用原消息 ID 被动回复。微信的 `ReplyAddress` 通过 `contextRef` 引用私有上下文。原 `contextToken` 失效时，内置客户端可使用同一用户最近入站的有效令牌。若回复上下文已过期，用户可在原聊天发起新的 `/result` 请求。

## 10. 数据存储与生命周期

| 保存位置 | 内容 |
| --- | --- |
| DSH 宿主 | 项目、会话历史、模型预设和工具执行记录 |
| [BotStore](./src/storage/bot-store.ts) | SQLite 中的会话绑定与历史、工作区选择、事件、任务、交互、记忆、文件索引、待发记录和回复上下文 |
| 本地文件目录 | 数据库路径加 `.attachments` 后缀存放托管文件，加 `.work` 后缀存放原生任务的临时工作副本 |
| [微信本机存储](./src/channels/weixin/store.ts) | 分账号保存扫码凭据与轮询游标 |

`BotStore` 在 SQLite 的 `owner_permissions` 表中按 `scope` 保存模式。工作区记录在全局身份信息之外还包含工作区 ID。新建会话、切换工作区或重启插件都会保留记录。`/permissions reset` 只删除当前工作区的记录，因此全局值为 `bypass` 时仍会免确认。

[存储模块](./src/storage/location.ts)记录逻辑 Bot 与数据库的对应关系，为旧 QQ 实例添加微信账号时会沿用原数据库。`BotStore` 使用单实例锁，支持将 v1、v2 数据结构升级到 v3。文件版本和任务结果在同一事务中登记，网络调用在事务外执行。

首个账号就绪后开始恢复。停止插件时，运行时取消监听、等待在途回调与恢复循环结束，再关闭交互、撤销工具注册并释放存储锁。

<a name="10-公共导出与验证"></a>

## 11. 公共接口与扩展方式

[package.json](./package.json) 声明以下包入口。

| 包入口 | 用途 |
| --- | --- |
| `dsh-chat-bot` | DSH 插件入口和宿主依赖声明 |
| `dsh-chat-bot/core` | 消息与文件契约、核心服务、命令定义、仓储和后端接口，保留单渠道 `runBot` |
| `dsh-chat-bot/commands` | `createCommandRegistry` 内置命令注册器 |
| `dsh-chat-bot/runtime` | `createBot`、`startDshBot` 和渠道工厂类型 |
| `dsh-chat-bot/formatting` | `markdownToPlainText`、`markdownToPlainTextChunks`、`readLongAnswer` |
| `dsh-chat-bot/weixin` | 微信客户端、适配器、登录、本机存储、协议和排版工具 |
| `dsh-chat-bot/gateway` | 后端接口及 `DshGateway` 等兼容类型 |

接入新平台时，实现 `ChannelAdapter`，通过 `startDshBot` 的 `factories` 或宿主 `botChannelFactories` 提供工厂。替换微信客户端可单独提供 `weixinClientFactory`。替换文件存储或 DSH 文件桥可注入 `botFileStore` 或 `dshFileBridge`，自定义文件桥需要自行处理输入和产物收集。

扩展时可对照[公共接口约定](./三模块划分与接口约定.md#3-公共接口约定)和[集成验收](./三模块划分与接口约定.md#7-集成验收)选择测试。
