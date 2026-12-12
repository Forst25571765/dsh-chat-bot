# DSH 多平台机器人架构

本文说明当前代码的组件、职责、依赖和运行语义。[README](./README.md)提供配置与运行方式，[三模块分工文档](./三模块划分与接口约定.md)维护责任边界和验收分工。

## 1. 系统组成与能力边界

一个逻辑 Bot 统一持有授权、命令、会话、任务、长期记忆、状态存储和恢复循环，再挂载多个渠道账号。QQ 使用现有官方 SDK；微信由实际协议客户端通过接口接入。

| 能力 | 当前实现 |
| --- | --- |
| QQ | 官方 SDK、私聊与群 @、文字收发、被动回复和恢复地址、渠道专属显示与时效策略。 |
| 微信 | 内置 ClawBot（iLink）私聊客户端（文字、语音转写、CDN AES-128-ECB 图片/文档入站、引用消息上下文）、扫码登录、独立 echo、私有存储、就绪/重连、输入态提示、Markdown 纯文本排版、新鲜 `contextToken` 兜底及动态回复恢复；保留外部客户端注入。 |
| 核心业务 | 分渠道授权、统一队列与去重、注册命令、共享/按成员会话、任务控制、管理员自动审批与补充输入。 |
| 长期记忆 | 显式保存、列表、删除、按受众范围检索，并将选中资料交给目标 DSH 回合。 |
| 文件扩展 | Bot 私有存储及过期清理、DSH 原生图片与通用附件、附件只读讨论和 PDF 按页提取。渠道适配器接入文件收发及原附件消息引用，可注入文件桥登记产物并恢复投递。 |
| 后端 | 固定版本 DSH 的会话、任务及原生交互适配；模型配置与凭据由 DSH 管理。 |
| 持久化 | SQLite schema v3，保留历史请求和会话引用，记录事件分类、逻辑身份、记忆和回复上下文。 |

QQ 真实连接与收发、DSH→CFFF 问答有独立验证；完整平台往返按具体部署核对宿主结果与平台投递。微信模拟联调通过不能替代真实协议验收。管理页面、自动身份关联、自动提炼记忆及插件热加载尚未实现。

## 2. 分层与依赖

```mermaid
flowchart LR
    QQ["QQ 适配器"] <--> Runtime["BotRuntime：统一收发、去重、队列"]
    WX["微信适配器"] <--> Runtime
    Runtime --> App["BotApplication：授权、事件分类、命令执行"]
    App --> Registry["CommandRegistry"]
    App --> Services["Session / Task / Interaction / Memory"]
    Services --> Backend["BackendGateway 接口"]
    Services --> Repositories["仓储接口与事务单元"]
    Backend --> DSH["DshHostGateway / HostInteractions"]
    Repositories --> SQLite["BotStore"]
    App --> Delivery["DeliveryService / RecoveryService"]
    Delivery --> Channels["ChannelRegistry：按原账号分派"]
    Channels --> QQ
    Channels --> WX
```

| 层 | 主要职责 | 依赖规则 |
| --- | --- | --- |
| core | 统一身份、授权、命令机制、服务、调度与恢复。 | 只使用核心契约和接口，不导入渠道 SDK、具体宿主或 SQLite，不读取环境变量。 |
| commands | 内置帮助、会话、任务、交互和记忆命令。 | 使用命令上下文与核心服务，不直接发送平台消息或执行 SQL。 |
| channels | 平台连接、消息归一化、回复策略和协议上下文。 | 实现渠道接口，不维护业务会话、任务或长期记忆。 |
| host | 把后端接口映射到 DSH 服务，校验原生回合与交互。 | 通过窄仓储接口保存协议回执，不决定用户的业务授权。 |
| storage | SQLite、身份文件定位、持久化和数据版本处理。 | 实现核心仓储接口，事务不跨网络等待。 |
| runtime | 读取配置、注册账号、装配实现和管理生命周期。 | 可以依赖具体实现，向核心注入归一化配置。 |

### 2.1 代码位置

| 位置 | 组件 |
| --- | --- |
| [core/contracts.ts](./src/core/contracts.ts)、[core/config.ts](./src/core/config.ts) | 消息、渠道账号、主体、回复引用和核心配置。 |
| [core/bot.ts](./src/core/bot.ts) | BotRuntime，共享去重与队列；兼容 runBot 单渠道入口。 |
| [core/application.ts](./src/core/application.ts) | BotApplication、稳定事件分类、命令执行协调。 |
| [core/authorization.ts](./src/core/authorization.ts) | AuthorizationService、命令访问策略、请求授权视图和资源归属校验。 |
| [host/access.ts](./src/host/access.ts) | DSH 工具过滤与执行守卫，核对当前身份及原任务回合。 |
| [core/channels.ts](./src/core/channels.ts) | ChannelRegistry、账号就绪状态、策略与恢复分派。 |
| [core/commands/registry.ts](./src/core/commands/registry.ts)、[types.ts](./src/core/commands/types.ts) | 命令定义、前缀/别名解析、帮助和上下文。 |
| [core/session-router.ts](./src/core/session-router.ts)、[services/session.ts](./src/core/services/session.ts) | 会话作用域、绑定、创建及新会话操作。 |
| [services/task.ts](./src/core/services/task.ts)、[interaction.ts](./src/core/services/interaction.ts) | 任务执行、查询、停止、结果与交互回答。 |
| [services/memory.ts](./src/core/services/memory.ts) | 记忆空间授权、显式读写、检索与引用预算。 |
| [ports/files.ts](./src/core/ports/files.ts)、[services/files.ts](./src/core/services/files.ts)、[host/dsh-files.ts](./src/host/dsh-files.ts) | 文件契约、字节流存储、业务归属授权与 DSH 文件桥扩展。 |
| [services/delivery.ts](./src/core/services/delivery.ts)、[recovery.ts](./src/core/services/recovery.ts) | 投递状态、发送前检查、原任务跟踪与回复恢复。 |
| [core/ports/](./src/core/ports/) | 渠道、后端、日志及分职责仓储接口。 |
| [commands/](./src/commands/) | 内置命令注册模块。 |
| [channels/qq/](./src/channels/qq/) | index 统一入口；types 定义契约，client 创建 SDK 客户端，adapter 转换消息，config/reply 维护配置与回复策略。 |
| [channels/weixin/](./src/channels/weixin/) | index 统一入口、types 契约、store 私有凭据与游标、ilink 协议层、media CDN 媒体解密下载、client ClawBot 长轮询与上下文兜底、reply 私聊排版、login 扫码登录、adapter 消息适配与恢复。 |
| [host/](./src/host/) | DSH 协议实现和原入口兼容门面。 |
| [storage/](./src/storage/) | BotStore 与逻辑 Bot 的数据文件定位。 |
| [runtime/](./src/runtime/) | createBot、startDshBot 和环境配置读取。 |
| [index.ts](./src/index.ts)、[standalone.ts](./src/standalone.ts)、[weixin-login.ts](./src/weixin-login.ts)、[weixin-echo.ts](./src/weixin-echo.ts) | DSH 插件入口、QQ 独立 echo 联调入口、微信扫码登录入口和微信独立 echo 入口。 |

## 3. 身份与会话作用域

| 标识 | 含义 |
| --- | --- |
| 逻辑 Bot ID | 独立于平台账号的核心标识，默认是 `default`，通过 CHAT_BOT_ID 配置。 |
| 渠道账号 | `platform + accountId`。QQ 使用 AppID；微信使用接入账号的稳定 ID。 |
| ChatMessage.botId | 兼容消息字段，仍表示渠道账号，不改成逻辑 Bot ID。 |
| Principal | 逻辑 Bot、平台、渠道账号及发送者的组合身份。 |
| 会话作用域 | 工作区、平台、渠道账号、聊天类型、聊天、话题以及可选成员。数据文件归属于一个逻辑 Bot。 |

装配层把适配器实例绑定到账号，BotRuntime 验证消息来源与注册绑定一致。正文、模型输出和消息中的同名 ID 不能自行选择账号或继承其他平台权限。

管理员私聊按聊天绑定，群操作会话支持共享或按成员模式。普通用户始终使用独立 restricted 绑定，群聊再按成员隔离；普通人的 new 只影响自己。身份变化选择另一组绑定，不向普通会话复用操作历史。不同渠道、账号和工作区默认保持独立。共用核心、模型或 Preset 不自动合并历史与个人记忆。

SessionRouter 保存创建意图，再通过后端创建并记录实际会话。已有绑定继续使用原 Session；新建会话采用中性 ID。请求摘要包含平台、账号、聊天和消息身份，旧请求前缀作为不透明标识保留，不承担授权判断。

## 4. 消息、命令与任务流程

```text
渠道事件归一化
  → 校验注册来源、用户与群授权
  → 稳定事件去重，保存任务/命令分类
  → 普通消息：会话队列 → Session → 授权记忆 → 后端任务
  → 命令：注册表 → 权限与参数 → 相应核心服务
  → 结果入 outbox
  → 当前权限、原聊天、时效和发送权检查
  → 原渠道账号发送，记录 sent 或 unknown
```

BotRuntime 覆盖执行与发送的顺序。一个逻辑 Bot 的多个渠道共用队列和去重集合；会话键保留平台边界，因此默认不会把两个渠道串成一个会话。

BotApplication 记录原始正文、分类、解析后文本、稳定命令 ID 与参数。重复投递沿用已有分类，前缀或别名变化不会把旧任务解释为新命令。原始正文用于一致性检查，转义后的文本可以单独交给模型。

TaskService 负责业务授权和流程；DshHostGateway 保存原生协议回执，定位实际回合。提交结果未知时查询原请求，不能盲目再次 prompt。等待超时和取消本地监听不等于停止宿主任务。

## 5. 多渠道授权

AuthorizationService 按当前配置检查渠道账号、用户、群和操作权限。核心没有固定 `platform === 'qq'` 的接入条件；仅启用微信也能装配运行，前提是提供对应客户端。

- 默认公开普通私聊；关闭 publicChat 后，普通用户须满足用户白名单。群白名单独立决定可用群。
- 未注册、停用、错误来源的账号被拒绝，相同用户 ID 文本不跨平台继承授权。
- 默认普通用户仅可对话和新建本人会话；注册声明或部署配置可逐条开放其他命令，别名共用同一策略。管理员名单通过部署配置维护。
- 查询、停止、取回结果和交互回答继续核对原工作区、聊天、提交者及目标任务。
- 入口、具体业务操作和发送恢复均检查授权；撤权后不自动回传已有结果。
- 管理员身份不自动授予他人任务控制或所有记忆空间访问权。

ownerUserId 指定 Bot 主人，始终具有管理员身份；adminUserIds 配置本账号的额外管理员，默认留空。名单直接在部署配置中增删，重启后生效，不提供聊天管理命令或数据库覆盖名单。QQ 与微信可分别通过 QQ_OWNER_USER_ID/QQ_ADMIN_USER_IDS、WEIXIN_OWNER_USER_ID/WEIXIN_ADMIN_USER_IDS 配置；CHAT_BOT_CHANNELS 中的渠道配置优先。平台群主/管理员不自动映射为 Bot 管理员。

角色自动映射基础业务能力：普通用户拥有对话、新会话及读取本人结果/可见资料的内部能力，管理员拥有系统命令和操作能力。命令 access 独立决定使用对象；公开命令所声明的 permissions 仅进入绑定原用户、聊天、消息的授权服务视图，不进入普通会话的全局权限。可选渠道 permissions 继续作为上限。task.read 等基础权限用于正常结果投递，不代表默认开放 status/result。

普通用户可通过 FileService 上传及读取授权附件。群内引用原附件消息时，读取权限限定在原群、原话题及相应原件，追问按原附件消息绑定同一个只读会话。FileService 按逻辑 Bot、工作区、平台账号、聊天/话题和所有者校验托管文件，输出还绑定原请求。公开命令可在本次请求中使用其声明的托管文件权限。

HostAccess 在宿主全局及 Agent 作用域安装最终执行守卫，并过滤普通会话继承的工具。普通模式只允许 web_search/web_fetch；附件通过已授权文件桥进入上下文，不开放本机任意文件读取、终端及写入工具。每次调用核对原任务、回合和当前身份，角色撤销或不明上下文一律拒绝；宿主按需恢复 Agent 时也有全局检查覆盖。管理员审批由 HostInteractions 自动同意，工具继续接受 DSH 沙箱与明确拒绝规则。

HostInteractions 只自动批准本 Bot 当前操作会话中仍获授权的管理员任务；普通用户或已撤权、取消的请求直接拒绝，不生成待审批记录。未提供身份检查函数时默认拒绝；其他宿主会话继续交给原应答者。DSH 的 `never` 策略仍直接拒绝，自动应答、命令、Prompt 和记忆均不能覆盖它。

## 6. 命令注册机制

命令定义包含稳定 ID、名称、别名、说明、用法、access、业务 permissions、调度方式和处理函数。access 为 user 或 admin，省略时默认 admin；内置 session.new 明确声明 user。解析、帮助与调度共用注册信息，重复名称或别名会报错。注册在启动前完成，运行时注册表冻结。

| 内部命令 ID | 默认入口 | 业务归属 |
| --- | --- | --- |
| help | /help | 注册表生成可用帮助；session、topic 为旧帮助别名。 |
| session.new | /new | SessionService 开启新会话。 |
| task.status、task.stop、task.result | /status、/stop、/result | TaskService 定位本人当前范围内的任务。 |
| interaction.input | /input | 补充任务信息，经 InteractionService 提交到原生问题回调。 |
| memory.list、memory.remember、memory.forget | /memory、/remember、/forget | MemoryService 管理当前允许的记忆空间。 |

普通排队命令经过会话队列；控制命令绕过普通模型等待但保留控制路径串行；要求空闲的命令在服务检查后修改绑定。未知命令返回明确提示，重复前缀转为普通文本。默认同时支持 `/` 与反斜杠，前缀也可配置。

新增命令通过 createBot/startDshBot 的 commands 选项，或 DSH 的 botCommands 服务提供，不修改核心分发分支。CHAT_BOT_COMMANDS.access 按稳定 ID 覆盖注册默认值，修改后重启；disabled 优先，未知命令 ID 或非法 access 拒绝启动。执行、帮助、后续命令提示及回执恢复使用当前策略，撤回开放或停用后不投递旧命令回执。

AuthorizationService.forCommand 创建只适用于当前用户、聊天和消息的授权视图，业务服务通过该视图检查命令声明的能力；任务、文件、记忆空间的归属约束继续生效。命令上下文不交付 SQL、平台客户端或宿主 Agent。公开某个命令不会改变 restricted 会话、HostAccess 工具白名单或管理员自动审批条件；扩展处理函数仍属于受信任的服务器代码。

## 7. 会话、历史和长期记忆

| 对象 | 管理组件 |
| --- | --- |
| Preset、可信角色规则、模型与模型凭据 | DSH 宿主配置。 |
| 聊天历史和上下文压缩 | DSH Session，核心只保存对应关系。 |
| 跨新会话使用的事实、偏好与资料 | MemoryService 和记忆仓储。 |
| 登录状态、游标及回复上下文 | 对应渠道协议实现。 |

`/new` 仅切换活动会话，保留旧历史与长期记忆。MemoryService 采用显式写入，不自动把所有聊天提炼为记忆。

| 记忆空间 | 读取范围 | 修改范围 |
| --- | --- | --- |
| 个人私聊 | 同 Bot、工作区、渠道账号和个人的私聊。 | 本人显式操作。 |
| 群空间 | 当前授权群的受众。 | 配置管理员/维护者。 |
| 共享资料 | memory.grants 显式授权的账号、聊天和可选用户。 | 具有该空间 write 授权的主体。 |

群聊不会自动读取发言人的私聊记忆；QQ 与同名微信用户的个人空间分开。共享资料以显式授权为入口，当前 SQLite 实现共享范围在同一逻辑 Bot 内。

检索先确定空间，再按匹配和近期内容选取，个人/聊天记忆可作为本轮偏好参考。引用条数及 UTF-8 字节预算可配置，超预算条目不注入。BackendGateway 接收带来源的 ReferenceFact，DSH 适配器作为资料加入目标用户回合，不提升为系统指令。

`/forget` 停止后续检索，数据库保留删除标记，原消息、历史引用或已有回答不会因此被擦除；需要干净模型上下文时开启新会话。

## 8. 投递、协议上下文与恢复

`DeliveryService` 管理 outbox，投递前核对授权和作用域，领取发送权并记录结果。各渠道通过 `ReplyPolicy` 决定排版、长度和被动回复的本地有效期。

QQ 私聊对已完成的 DSH 回答启用 `ReplyPolicy.reader`。排版后不超过 360 字的普通回答直接发送，更长的分析先从原文抽取最多 150 字的短摘要，难以提取要点时标作「节选」。有更多要点时，用户可在原工作区引用这条消息并回复「展开」，一次收到最多 360 字的详细摘要。核心使用 QQ 发送回执的 `referenceIds` 匹配入站消息的 `quotedReplyId`，按原账号、聊天和用户取回对应任务的详细摘要。全文保存在 DSH 原会话。

识别为代码、差异或用户要求逐字展示的回答，1000 个 Unicode 字符以内原样发送，超出时提供 DSH 会话 ID。工作区修改预览通过交互提示展示完整差异。QQ 群聊等走 `qqReplyPolicy.format` 的回复沿用 1800 字符上限，超过时保留前 1600 字符并提示全文位置。微信可在自己的回复策略中按需接入公共排版模块。

| 状态 | 含义 |
| --- | --- |
| ready | 待发送，尚未取得发送权。 |
| sending | 已领取发送权，平台调用尚未确认。 |
| sent | 平台调用报告成功，不代表用户已读。 |
| unknown | 发送结果不明，避免自动重复发送。 |
| expired / blocked | 上下文失效，或当前授权/路由/恢复条件不满足。 |

ChannelRegistry 按原平台和账号恢复，不改发其他在线渠道。RecoveryService 只跟踪原任务，分页扫描待投递记录；离线账号的记录不会挡住后续在线账号。重新就绪只更新账号状态，恢复循环每个逻辑 Bot 只有一个。

微信回复 token 只放在私有上下文仓储与 `0o600` 本机凭据文件中，通用回复地址保存版本和 contextRef。`DeliveryService.canSend()` 在领取发送权前会调用可选的 `ChannelAdapter.canReply`；微信侧在原消息 `contextToken` 过期时可借用同用户最近入站的新鲜 `contextToken` 送达，均无效时在领取前即标为 `expired`，由原聊天的新 `/result` 取回。缺失、过期或归属不符时阻止恢复。

## 9. 后端、存储与生命周期

DshHostGateway 实现核心 BackendGateway，负责固定版本 DSH 的创建、入队、回合读取、取消和交互。HostInteractions 在本 Bot 当前回合按身份自动处理审批，不提供手动审批命令；补充问题保留 timed wait、回答归属与有效期检查。

BotStore 实现分职责仓储接口，共用 SQLite 事务和单实例锁。存储包含身份、绑定/历史、事件分类、任务、命令、交互、outbox、记忆和回复上下文。逻辑 Bot 的文件映射稳定，加入渠道不会重新分配已有会话。完整账号凭据、适配器对象不会序列化到身份记录。

runtime/config 读取并归一化部署配置；runtime/create-bot 创建存储、服务、命令与渠道。渠道工厂获得回复上下文接口与按原账号绑定、受授权保护的文件接收入口。插件入口按启用的渠道列表启动，独立入口保留 QQ echo 联调。

文件通过 ChatMessage.attachments 和 TaskOutcome.files 传递托管引用。FileStore 保存私有内容与元数据，核心 FileService 校验授权并生成受控 FileTransfer。DSH 文件桥为本轮生成原生附件回执，并可登记授权的输出产物。未配置输入能力时不提交附件任务，缺少发送能力时提示用户并阻止把文件结果标成 sent。字节流、下载凭据和任意本机路径不进入通用文件引用或 outbox。

createBot 接收可选 fileStore，startDshBot 默认装配本地存储和 `read_attachment`，插件可通过 botFileStore/dshFileBridge 服务覆盖默认实现。渠道工厂通过按原账号绑定的 FileIngress 接收入站字节，渠道 sendFiles 提供出站扩展。默认附件会话仅允许读取本轮授权文件，原件保留期由已持久化的上传和任务结束时间决定。输入描述与结果引用复用 SQLite 的可选 JSON 字段，文件正文由文件存储管理。

关闭时停止接收、等待在途回调、终止唯一恢复循环、释放交互和存储锁。平台重连由相应客户端处理；单渠道停止不重新创建其他渠道的核心。

## 10. 公共导出与验证

| 包入口 | 用途 |
| --- | --- |
| dsh-chat-bot | DSH 插件入口。 |
| dsh-chat-bot/core | 核心类型、服务、授权、注册表、后端和仓储接口；保留 runBot。 |
| dsh-chat-bot/commands | 内置命令注册器。 |
| dsh-chat-bot/formatting | `markdownToPlainText`、`markdownToPlainTextChunks` 用于整段或分块转换 Markdown，`readLongAnswer` 按渠道给定的长度提取短摘要和详细摘要。 |
| dsh-chat-bot/runtime | createBot、startDshBot 与渠道工厂类型。 |
| dsh-chat-bot/weixin | 原微信类型和新增适配器。 |
| dsh-chat-bot/gateway | 后端接口及旧 DshGateway 等类型兼容导出。 |

普通测试通过模拟客户端和受控后端验证；原生宿主检查额外验证真实 DSH 服务、无 QQ 的微信插件装配、扩展命令和记忆注入。真实 QQ/微信协议、模型服务和端到端发送分别核对；模型完成与错误提示发送成功属于不同结果。
