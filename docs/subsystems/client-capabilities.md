# 客户端只画主机提供的能力

## 职责与边界

客户端是一套 nsh 应用。它不决定主机能做什么。[协议版本握手](../adr/0012-client-protocol.md)通过后，主机在 `hello` 里给出可调用的操作。客户端只绘制已声明的能力。项目页、SSH 主机、待我处理、更新，都服从这份名单。

客户端不执行任务，不起 git，也不伪造一份操作名单来打开主机没有的界面。

[主机推送](../../packages/host-core/src/pipe/wire-service.ts)在同一轮同步通知里为就绪的连接共享一次状态读取和区段版本计算。每个连接按自己的已送达版本计算差异，独立计费和限速。[调度器](../../packages/host-core/src/pipe/pacer.ts)等当前帧送达再处理重入推送，延迟到期时重读最新值。目标注销后，旧帧不能覆盖重新注册的版本。见[多连接与重入回归](../../apps/host/test/pipe-projections.test.ts)。

[独立 Blood Host 的首屏](../../native/server/host_snapshot.blood)在 `hello.state` 中用 `sections.list` 提供智能体、项目、聊天、任务和机器。每个区段按实际内容生成版本号。任务列表不加载任务正文和运行历史。独立主机的 `GET /api/v1/ops` 与 `hello.ops` 使用同一份按设备权限过滤的操作目录。WebSocket 发送队列默认上限为 16 MiB。队列达到 2 MiB 时暂缓投影，降至 512 KiB 以下后重读待发送目标。只有入队成功才推进订阅版本。首屏和订阅使用同一份投影，设置列表排除主机交接与配对记录。见[大库重连测试](../../apps/host/test/blood-n7-client-parity.test.ts)。

[导航层](../../apps/client/src/navigation/task-links.ts)只描述想打开的任务和标签，以及如何判断选中状态。[工作区](../../apps/client/src/app/workspace.tsx)装配[标签操作](../../apps/client/src/app/task-links.ts)，让侧栏、任务页和会话跳转使用同一份选中记录。任务标记、[任务状态](../../apps/client/src/services/task-facts.ts)和[子智能体状态](../../apps/client/src/services/native-child-status.ts)由共享组件及服务提供。[依赖守卫](../../apps/host/test/architecture-boundaries.test.ts)检查导航直接引入页面的静态导入、类型导入、再导出和动态导入。

## 事实来源

- 操作名单由主机维护。[Wire](../../packages/client-transport/src/index.ts) 收到 `hello` 后从 `hello.ops` 初始化。插件切换完成时，[主机](../../apps/host/src/plugins/wire.ts) 用同一注册表广播 `ops` 帧，完整替换当前连接的名单，保留订阅、快照和未完成调用。握手前忽略更新。新连接总以这次握手的声明为准。[独立 Blood 主机](../../native/server/host_boot.blood)会按每条连接的权限更新名单，[双客户端回归](../../apps/host/test/blood-n7-plugin-wire.test.ts)同时检查定向事件只发给指定的订阅者。
- Generative UI 的新差异卡片在调用前查询 `host.can("generativeUi.resolveDiff")`。同一连接停用后隐藏入口，再启用即可调用。[主机切换测试](../../apps/host/test/generative-ui-plugin.test.ts)和[客户端协议测试](../../packages/client-transport/test/wire.test.ts)覆盖名单增删及连接重建。
- 多个组件同时查看同一会话时，[客户端](../../apps/client/src/services/host.ts)在当前连接内共享一次 `sessions.resync`。失败后仍尝试订阅，再次进入时重新同步。[重连](../../apps/client/test/follow-session-reconnect.test.tsx)后不复用上次的结果。
- [待发消息](../../apps/client/src/pages/chat/outbox.ts)按消息 ID 去重，主机确认的位置优先。发送成功、丢弃或取回编辑时清除本次排队记录，移交草稿时保留。
- 聊天更新沿用任务列表引用时，[列表比较和完成提示](../../apps/client/src/services/rows-moved.ts)直接跳过。列表变动时按 ID 比对已完成任务。[千条任务用例](../../apps/client/test/rows-moved.test.ts)检查无关帧零读取和真实完成只提醒一次。
- 客户端问「能不能调用」：`createHost` 返回的 `can`（`apps/client/src/services/host.ts`），实现是 `state().ops.includes(op)`。
- 导航和设置里哪些区块出现：`useFeatures`（`apps/client/src/services/features.ts`），只看 `can` 和 `state.targets`。

测试夹具（`apps/client/test/fixtures/`）可以写一份假的 `ops`，因为那是在冒充一台主机。`apps/client/src` 里不能写。守卫是 `apps/host/test/architecture-boundaries.test.ts`。

[设置 → 机器](../../apps/client/src/pages/settings/machines/machines.tsx)先列本机。主机声明 `sshHosts.add` 时，同页显示 [SSH 主机](../../apps/client/src/pages/settings/ssh/ssh-hosts.tsx)。`machines.list` 中的 SSH 机器只通过对应的 `sshHosts.list` 行展示。手机目录的在线数按 `machines.list` 的在线状态统计。点击本机名称打开本机详情，点击 SSH 主机名称打开远端详情（需 `sshHosts.details`）。[本机详情](../../apps/client/src/pages/settings/machines/machine-detail.tsx)与[SSH 主机详情弹窗](../../apps/client/src/pages/settings/ssh/ssh-details-dialog.tsx)展示主机基本信息、本机运行中任务以及按能力门控的[资源监控区](../../apps/client/src/pages/settings/machines/machine-resources.tsx)，不再渲染 LayerFS 工作空间、Rust 构建加速面板或旧版「那台机器上的会话」区块；即使主机声明了 `sshHosts.sessions` 或 `sshHosts.stopSession`，也不会发起会话查询请求。仅当 `MachineView.resources` / `SshHostView.resources` 存在时，机器列表行以克制的等宽 `mono` 数值展示 CPU/内存/磁盘并在高负载或低磁盘阈值时给出 `warning`/`red` 提示；仅当主机在 `hello.ops` 声明 `machines.resources`（`features.machineResources`）且机器在线时，详情弹窗按需查询 `machines.resources` 展示资源条与活跃会话进程树排行（关闭弹窗即停止刷新）；旧主机、旧远端守护程序或离线机器无数据时安静隐藏不占位。[设置 → SSH 日志](../../apps/client/src/pages/settings/logs.tsx)由 `sshHosts.details` 门控，只按 SSH 连接的 `hostId` 读日志。默认自动选中第一台 SSH 主机，保留手动切换选择，当前选中主机被移除时自动回退到剩余列表首项，仅在无 SSH 主机时显示空态。[设置测试](../../apps/client/test/ssh-hosts.test.tsx)和[日志设置测试](../../apps/client/test/logs-settings.test.tsx)覆盖三种布局、能力门控、资源监控兼容和详情分离。

[设置目录与面包屑](../../apps/client/src/pages/settings/navigation.tsx)共用[同一份有序清单](../../apps/client/src/pages/settings/overview.ts)。智能体与工具、工作流、连接、此设备、用量与维护五组按能力隐藏不可用入口。机器数量和添加 SSH 的权限不改变分组。添加 SSH 在机器页，机器页始终列出所有机器。见[目录测试](../../apps/client/test/settings-page.test.tsx)。

[设置会话](../../apps/client/src/pages/settings/settings.tsx)关闭或主服务身份改变时清空选择。页头下的[主机页签](../../apps/client/src/pages/settings/host-picker.tsx)排除 pending 机器，显示离线状态，选择时不发起 SSH 连接。同名 SSH 主机在名称旁显示地址。只有一台可选机器时省去选择器。查看范围下已选机器被移除后需明确恢复筛选；编辑目标由 `resolveDefaultHost` 统一收口，优先选中本机（`primary`），无本机时选首台主机，手动切换后保持选择，当前选中主机被移除后按同一规则自动回退。

- 查看范围默认选中「全部主机」页签，用量、工作区列表和旧版智能体名册共享筛选。创建智能体以表单选定的机器为准，保存后保持原筛选。支持 `agents.resolveRuntime` 的主服务提供全局 Leader 设置，自定义智能体列表也不随筛选变化。
- 编辑目标只接受一台机器。运行方式（`Runtimes`）、Beta、任务按主机路由与支持 `agents.library` 的 MCP、技能页共用目标，进入时自动优先选中本机（无本机则选首台主机），不再停留在未选中的空态；仅在没有任何可用主机时显示空态。运行方式按当前选中的单机懒探测，不一次性探测全部 SSH 主机；切到另一台机器或机器重连上线时自动探测。切换时按机器重建详情，编辑或提交期间限制切换。旧主服务继续用自己的 MCP、技能资源库。见[运行方式测试](../../apps/client/test/runtimes.test.tsx)、[资源库测试](../../apps/client/test/machine-library.test.tsx)与[Beta 设置测试](../../apps/client/test/beta-settings.test.tsx)。
- SSH 日志页签按连接 ID 单独记忆选择。更新页区分客户端和主服务，SSH 主机只展示状态，远端程序随主服务更新。

SSH 连接已建立但远端程序启动失败时，主机页签和编辑页都按机器离线处理。[机器资源库](../../apps/client/src/pages/settings/library/machine-library.tsx)在写入期间锁定目标，离开后丢弃旧页面的授权跳转与通知。同一机器短暂离线时保留打开的表单并阻止提交，重连后重新读取列表，保留草稿，等待用户主动保存。[远端程序](../../packages/machine-library/src/index.ts)重启后响应序号会重置，客户端按连接区分新旧响应。预览文件时只消费读取结果，避免更新列表再次触发读取。移除机器、切换主服务或关闭设置会结束编辑，草稿不落盘。

[发现页](../../apps/client/src/pages/settings/library/machine-library.tsx)使用当前主服务声明的 `mcp.market` 和 `skills.market` 搜索公开目录。选择 SSH 机器后，已添加标记按该机器的清单名称判断，忽略主服务本机的安装别名。安装、编辑和移除仍发给所选机器。见[跨机器测试](../../apps/client/test/machine-library.test.tsx)。

[运行方式列表](../../apps/client/src/pages/settings/runtimes/runtime-list.tsx)、[技能与 MCP 共享库](../../apps/client/src/pages/settings/library/machine-library.tsx)及[智能体编辑器运行方式下拉](../../apps/client/src/pages/settings/agents/form.ts)统一按 `status !== "missing"`（`isInstalledRuntime`）过滤主列表中的未安装运行方式，保留已登录、未登录、待批准本机 CLI（`errorCode === "local_cli_unapproved"`）与探测异常项；运行方式页底部以默认折叠的「未安装 · N」分组承接未安装内置项；已有智能体若停留在未安装运行方式仍可读且可重试，技能与 MCP 切换或「全部」操作保留隐藏运行方式的底层配置。

[运行方式连接与自定义 ACP 配置](../../apps/client/src/pages/settings/runtimes/connection-dialog.tsx)由 `features.runtimeConfig`（主机在 `hello.ops` 中声明 `agents.configureRuntime`）门控；连接旧主机时隐藏页头「添加运行方式」、一键「使用本机 CLI」及弹窗内「程序路径」覆盖区块，平稳退化为零报错只读体验。主机声明 `agents.runtimeAdmin` 时，行内「登录」与[智能体编辑器](../../apps/client/src/pages/settings/agents/editor.tsx)中的「去登录…」直接打开统一连接弹窗并进入交互登录（[auth-flow.tsx](../../apps/client/src/pages/settings/runtimes/auth-flow.tsx)），无需额外确认步骤或离开表单；完成登录或批准本机 CLI 后自动刷新账号与模型列表，不丢失表单草稿。

[添加运行方式](../../apps/client/src/pages/settings/runtimes/add-runtime-dialog.tsx)以当前在线机器为目标。桌面并排显示可搜索的内置运行方式和配置表单，窄屏从列表进入表单，返回保留搜索词。内置项来自该机器的清单。缺少程序时可以重新探测或指定路径。主机声明账号与管理能力时，仅有 `plan` 就显示启动诊断，同时有 `install` 才允许预览并确认安装。[本机安装与升级](../../native/server/domain_agents_admin.blood)只为匹配当前平台且有固定 SHA-256 的制品声明操作。缺少校验值时可手动安装后重新探测或指定路径。主机返回 `unsupported_runtime` 的条目只展示限制原因，不列入未安装分组。

自定义 ACP 用一条启动命令录入程序与参数，保留引号内空白、空参数和 Windows 路径分隔符，默认从显示名或程序名生成可修改的 ID。保存自定义命令或非空指定路径前，以相同目标和参数调用 `agents.configureRuntime` 的 `testOnly` 模式。可用或待登录时才写入，切换选项或修改草稿后丢弃旧探测。新建自定义 ACP 时探测和写入都带 `createOnly`。旧主机没有确认该标志时停止写入。写入时同机 ID 已被占用则保留草稿，提示换一个 ID。编辑已有配置不带该标志。路径框回车与保存按钮共用提交条件。见[运行方式交互测试](../../apps/client/test/runtimes.test.tsx)。

[聊天失败提示](../../apps/client/src/pages/chat/message/answer.tsx)识别远端启动时缺失 CLI 的诊断。消息可重试、智能体运行方式仍匹配、远端在线且主机支持探测和配置时，用户可直接打开对应的连接弹窗。关闭后由用户决定是否重试消息，见[聊天交互测试](../../apps/client/test/chat-task-navigation.test.tsx)。

[运行方式页](../../apps/client/src/pages/settings/runtimes/runtime-list.tsx)在桌面和手机上都显示状态文字，行尾按状态提供一个操作。自定义 ACP 由用户配置命令，不能调用内置登录。待授权时只展示检测到的程序与路径设置，批准前不请求账号。编辑连接参数会清除之前的测试结果。

设置保存或批量读取返回 `modelsPending: true` 时，[列表](../../apps/client/src/pages/settings/runtimes/listing.ts)用同一台机器和运行方式查询最终结果，不强制刷新。再次配置或移除会使上一次请求失效。旧主机可省略这个字段。

[运行方式多账号 Profile](../../apps/client/src/pages/settings/runtimes/profiles.tsx)由 `features.runtimeProfiles`（主机声明 `runtimeProfiles` 状态目标或 `runtimeProfiles.create` / `update` / `delete`）门控；连接旧主机时隐藏独立账号分区与编辑器中的「账号」下拉菜单。主机默认账号沿用宿主原生目录；支持隔离的运行方式（`claude`、`codex`、`grok`）在执行机 `<dataDir>/agent-profiles/<runtime>/<profileId>/`（本机）或 `~/.yuki-remote/agent-profiles/<runtime>/<profileId>/`（SSH 远端）创建 `0o700` 隔离目录，并支持按 Profile 切换只读共享宿主 `skills` / 指令文件（`sharedHostAssets`，默认关闭，绝不共享凭证、设置或历史）。受厂商 ToS 限制的运行方式（`antigravity`、`kimi`）在界面明示仅使用机器默认登录。登录流程（[auth-flow.tsx](../../apps/client/src/pages/settings/runtimes/auth-flow.tsx)）抑制自动打开默认浏览器并提供「复制链接」与「打开登录页面」；[订阅额度条](../../apps/client/src/app/subscription-bar.tsx)通过 `SubscriptionMachine.profileReadings` 按 Profile 独立展示并刷新额度（不读取全局 Magpie 缓存，上游未声明 `usageDirectoryEnv` 时明确标示暂不支持，不串显默认账号额度）。验证见 [agent-profiles.test.ts](../../packages/runtimes/test/agent-profiles.test.ts)、[runtime-profiles.test.ts](../../apps/host/test/runtime-profiles.test.ts) 与 [runtime-profiles.test.tsx](../../apps/client/test/runtime-profiles.test.tsx)。

[设置 → Beta](../../apps/client/src/pages/settings/beta.tsx)由 `features.beta`（主机声明 `layerfs.status` 或 `rustAcceleration.status`）门控，按主机独立承载 [LayerFS 工作空间](../../apps/client/src/pages/settings/layerfs-panel.tsx)与 [Rust 构建加速（huacnlee/cargo）](../../apps/client/src/pages/settings/rust-acceleration-panel.tsx)面板。单机直接展开分组卡，多机按编辑目标独立探测与开关，切机时丢弃过期回执。验证见 [Beta 设置测试](../../apps/client/test/beta-settings.test.tsx)。

[模型价格](../../apps/host/src/usage/pricing.ts)由主机解析别名、变体和通配优先级。用量快照中的自定义价格可带 `appliesTo`，列出小时记录中实际使用该价格的供应商与模型。空数组表示没有命中。旧主机不提供这个字段时，[编辑器](../../apps/client/src/pages/settings/usage.tsx)沿用原有精确匹配。

[用量](../../apps/client/src/pages/settings/machine-usage.ts)按智能体固定的机器归属筛选小时记录，未指定机器的智能体归本机。无法关联智能体的记录和旧版本的汇总数据只在「全部主机」中统计。模型价格由所有主机共用，Magpie 按行写入对应机器。[主机](../../apps/host/src/subscription/index.ts)通过已有的 `profileReadings` 返回额外的 Magpie 账号，[底栏](../../apps/client/src/app/subscription-bar.tsx)沿用现有的账号详情与刷新操作。[额度图标](../../apps/client/src/app/subscription-overview.tsx)、[智能体默认头像](../../apps/client/src/components/agent-face.tsx)、运行时列表和侧栏共用 [runtimeLogo](../../apps/client/src/components/runtime-logos.ts)，优先使用[本地生成的 LobeHub 单色图标](../../scripts/provider-logos.mjs)，缺少对应品牌时保留原有运行时图标。额外账号按品牌 ID 查询，旧主机没有品牌 ID 时按服务标签匹配，未知服务显示通用图标。见[订阅额度](../oar-coverage.md#订阅额度)。工作区扫描、清理规则、立即清理和历史记录属于全部主机。单机筛选下仍可逐项移除工作区，返回全局清理区只重置查看范围。见[用量与智能体测试](../../apps/client/test/usage-settings.test.tsx)、[运行方式测试](../../apps/client/test/runtimes.test.tsx)和[工作区测试](../../apps/client/test/workspaces.test.tsx)。

[LayerFS 设置](../../apps/client/src/pages/settings/layerfs-panel.tsx)在主机声明 `layerfs.status` 时显示。安装、停用和调整挂载上限分别检查 `layerfs.install`、`layerfs.disable` 和 `layerfs.setLimit`；工作区页的一键安全卸载已完成挂载检查 `workspaces.unmountFinished`，并在 `workspaces.report.layerfsMachines` 非空时按机器展示挂载槽位进度条（≥80% 警告、满槽错误）及列表项的运行中/已结束/空闲占槽标记。检测和包管理只传机器 ID，状态和安装包由主机决定。有 `layerfs.guide` 时，组件读取执行机检查结果并[按缺项给出操作](../../apps/client/src/pages/settings/layerfs-guide.tsx)。命令由客户端根据已知包管理器选择固定文本，只能复制。旧主机沿用 `layerfs.status`。项目概述和「设置 → Beta」复用同一个面板，直接显示主操作。打开时只检测，点击后按机器发起安装、停用或保存上限并重新读取状态，切换机器时丢弃迟到的结果。命令和检查项按需展开。[设置测试](../../apps/client/test/layerfs.test.tsx)、[工作区测试](../../apps/client/test/workspaces.test.tsx)和 [Beta 设置测试](../../apps/client/test/beta-settings.test.tsx)覆盖中英文、手机、重新检查、槽位释放、上限调整和指定机器的操作。

主机提供 `layerfs.installChat` 且面板传入 `onConversation` 时，在线的本机与 SSH 机器在 `noPackage` 或 `needsFuse` 状态下都显示「让智能体来安装」。点击后调用 [layerfs-chat.ts](../../apps/host/src/layerfs-chat.ts) 直接创建或复用该机器的临时安装会话，无需选择项目，只在机器上尚无可用智能体时就地弹出运行方式选择；收到会话 ID 后关闭设置并打开该聊天。返回时恢复进入安装会话前的项目或聊天和草稿。未声明安装会话能力时仅展示手动步骤。历史安装任务仍可按普通任务查看。

请求期间禁用重复点击。切机、切项目、离开面板或重新检查后，旧回执不再跳转。任务列表推送即使先于创建回执到达也不作废请求。验证见[面板和工作区测试](../../apps/client/test/layerfs.test.tsx)。

[问答弹层和聊天侧栏](../../apps/client/src/pages/chat/approvals.tsx)遇到原生提问时，按主机声明的 `conversations.answerAsk` 和问题中的会话、回复定位信息显示[原生问答卡片](../../apps/client/src/pages/chat/ask.tsx)。缺少能力或定位信息时只读，不把多题及保密字段合并成单条答复。见[问答回归](../../apps/client/test/global-question.test.tsx)。

跨轮问题依赖 `inbox.answer`。缺少对应操作的主机只显示题面，重连期间按钮和快捷键均不能提交。原生和跨轮问题统一检查 `answered` 回执。另一窗口先处理时提示请求已失效，只有确认作答后才调用完成回调。

原生题号由运行时指定，可以直接是题目原文。[卡片](../../apps/client/src/pages/chat/ask.tsx)、[协议解析](../../packages/client-contracts/src/ask.ts)与[主机交付](../../apps/host/src/conversations/questions.ts)按原文保存键，主机只交付本次请求里出现的题号。

全局 Leader [待我处理](../task-reports.md#全局-leader-右栏的待我处理)以 `inbox.review` 识别按事项展示的主机，各类操作再按 [hello.ops 和来源状态](../../apps/client/src/services/needs-you.ts)过滤。已配置全局 Leader 且支持此页签时，各设备的聊天列表通过头像圆点提示相同事项。未读定时任务结果需要 `inbox.markRead`。渠道设置按 `channels.confirmPair` 与 `channels.rejectPair` 分别显示允许和拒绝。

顶栏双气泡从统一的 `conversations.list` 展示未归档的[自由聊天](../workspace/README.md#任务自由聊天与首发落库)。[任务页菜单](../../apps/client/src/pages/chat/center-add-menu.tsx)按 `workspaceTask.taskId` 筛选当前任务的聊天。

[定时任务页](../../apps/client/src/pages/schedules/schedules.tsx)和侧栏/手机「更多」里的入口由 `schedules` 目标与 `schedules.*` 操作名单控制，详见[定时任务](schedules.md)。主机未声明 `schedules.*` 时隐藏入口且不渲染该页；「待我处理」中有关联会话的 `kind: "schedule"` 条目点击后直接打开其独立会话，验证见[定时任务客户端测试](../../apps/client/test/schedules.test.tsx)。

[设置 → 提示词](../../apps/client/src/pages/settings/prompts.tsx)归属「工作流」分组紧邻「聊天」，由 `features.prompts`（主机声明 `prompts` 状态目标或 `prompts.*` 操作：`prompts.create`、`prompts.update`、`prompts.delete`）门控；连接未声明该能力的旧主机时静默隐藏导航入口与输入框提示词补全。主机端由 [PromptShortcuts](../../apps/host/src/prompts.ts) 持久化到 `prompt_shortcut` 表（迁移 `0072-prompt-shortcuts.sql`）并随 `hello` 主动推送 `prompts.list`，严格校验字段长度、`/slug` 格式与唯一性（冲突返回 `prompt_slug_conflict`）。设置页始终列出全部提示词（含绑定已归档项目或离线 SSH 机器的条目）供检索、编辑与删除；[聊天与任务输入框](../../apps/client/src/pages/chat/composer-slash.tsx)输入 `/`（或中文 `、`）时按当前会话的「项目 / 机器 / 运行方式」三轴作用域过滤候选（精确输入不兼容 `/slug` 时置灰并说明原因），保留运行时/插件精确原生命令不被劫持，点选或回车后将完整正文展开为可编辑草稿而不静默发送。验证见[契约与作用域单测](../../packages/client-contracts/test/prompt-shortcuts.test.ts)、[主机 CRUD 测试](../../apps/host/test/prompts.test.ts)、[提示词设置测试](../../apps/client/test/prompts-settings.test.tsx)与[输入框展开测试](../../apps/client/test/composer-prompts.test.tsx)。

[设置 → 手机远程连接](../../apps/client/src/pages/settings/remote-access.tsx)归属「连接」分组，由 `features.relay`（主机声明 `relay.createPairingCode` 或 `relay.configure`）门控；主机未声明时隐藏导航项，直接进入该页时显示不可用空状态。页内中转配置、生成配对二维码与撤销设备分别按 `relay.configure`、`relay.createPairingCode`、`relay.revokeDevice` 门控。[本机详情弹窗](../../apps/client/src/pages/settings/machines/machine-detail.tsx)不再内嵌中转面板。验证见[手机远程连接设置测试](../../apps/client/test/remote-access-settings.test.tsx)。

[输入框](../../apps/client/src/pages/chat/composer.tsx)按会话接收者选择任务命令。即使不能切换执行者，任务中已声明的插件命令仍可用。切换入口单独检查 `conversations.switchTaskAgent` 和项目归属。见[任务追问测试](../../apps/client/test/task-follow-up.test.tsx)。

[乐观显示](../../apps/client/src/services/host.ts)按行和字段区分修改。任务状态和聊天负责人在各自列表、详情收到目标值后，立即采用该区段后续的更新。请求被拒时撤销对应修改，成功后仍未回显的区段最多保留两秒。

[宿主插件动作槽位](../../apps/client/src/plugins/slot.tsx)（`<PluginActionSlot>`）、命令面板中的插件命令（[workspace.tsx](../../apps/client/src/app/workspace.tsx)）以及宿主拦截 Slash 命令（如 `/review`，见 [composer.tsx](../../apps/client/src/pages/chat/composer.tsx) 与 [slash.ts](../../apps/host/src/conversations/slash.ts)）严格受 `hello.ops` 中的 `plugins.invokeAction` / `plugins.runSlash` 以及主机 `plugins` 状态目标的 `actions` 节门控（详见 [ADR-0011](../adr/0011-host-plugin-platform-and-review-suite.md)）。连接未声明上述操作的旧主机或停用对应插件时，所有槽位与行间审查卡自动隐藏并零报错退回原有体验。验证见[宿主插件套件测试](../../apps/host/test/host-plugins-suite.test.ts)与[客户端插件槽位测试](../../apps/client/test/plugin-slots-and-triage.test.tsx)。

桌面客户端在非 Flatpak 桌面环境且主机声明 `browserHost.register` 时，在[设置 → 机器](../../apps/client/src/pages/settings/machines/machines.tsx)显示[本机浏览器节点卡片](../../apps/client/src/pages/settings/machines/desktop-browser-node.tsx)（默认关闭）。用户显式开启后，[BrowserHostBridge](../../apps/client/src/services/browser-host-bridge.ts)拉起本地伴生进程（[browser-agent.mjs](../../apps/host/browser-agent.mjs) / [browser-companion.ts](../../apps/host/src/browser-companion.ts)），通过现有 `/ws` 或 `apps/relay` 隧道调用 `browserHost.register` 注册为 `client` 类型 `BrowserNode`（支持托管 Chromium 与回环端口 Attach Chrome，绝不接入 Aside、拒绝远端上传并沿用全部 EMBRACE 护栏）；关闭开关或连接断开时自动调用 `browserHost.unregister` 摘除节点并回收本机托管进程。验证见[桌面浏览器节点测试](../../apps/client/test/desktop-browser-node.test.tsx)与[主机 W3 端到端测试](../../apps/host/test/browser-w3-e2e.test.ts)。

[新建标签菜单](../../apps/client/src/pages/chat/center-add-menu.tsx)只有一个浏览器入口。主机声明 `taskWorkspace.browserOpen` 后，点击按工作区默认节点和默认 Profile 打开。已打开但未挂载的会话仍可单独恢复。

[浏览器顶栏](../../apps/client/src/pages/chat/browser-toolbar.tsx)在标签页激活或主机重连时通过 `taskWorkspace.browserNodes` 读取节点。只有至少两个节点就绪时才能切换，否则只显示当前节点。选择其他节点沿用当前任务、目录与 Profile，由[主机](../../apps/host/src/tasks/browser.ts)选择目标节点的默认运行模式。切换 Profile 则保留原节点与运行模式。两种操作都在新标签页打开当前可访问的网址，隐私输入期间打开空白页。原标签页停止传帧，切回时恢复。

[内嵌浏览器](../../apps/client/src/pages/chat/center-browser-tab.tsx)在标签页激活、地址导航成功和接管时把焦点交给播放器。重连不抢焦点，导航失败时保留地址草稿。按下鼠标或按键、提交文字或使用剪贴板时，[TaskBrowsers.input](../../apps/host/src/tasks/browser.ts) 先从空闲或智能体操作切换到人工接管，再按顺序派发输入。移动指针、滚动和单按修饰键不接管。释放后智能体可以继续操作。

[工具栏](../../apps/client/src/pages/chat/browser-toolbar.tsx)显示该标签页控制台缓冲区中可查看的网页错误数。主机声明 [taskWorkspace.browserConsole](../../apps/host/src/pipe/browser-ops.ts) 时，点击可查看最近 20 条错误及可用的来源地址，过长的消息和地址会截短。旧主机只显示计数。隐私输入期间隐藏入口并禁止读取，期间产生的记录也不在退出后展示。验证见[标签页测试](../../apps/client/test/center-browser.test.tsx)和[主机端到端测试](../../apps/host/test/browser-mcp-and-wire.test.ts)。

[主机装配](../../apps/host/src/product.ts)统一持有操作和状态的注销函数。[协作](../../apps/host/src/collab/wire.ts)和 [LayerFS](../../apps/host/src/layerfs-ops.ts)分别注册各自的操作并返回清理函数。[项目 Git 操作](../../apps/host/src/project-git-ops.ts)每注册成功一项就交给主机登记。后续注册发生冲突时，主机按相反顺序撤销本次注册，保留原有操作。[生命周期测试](../../apps/host/test/product-dispose.test.ts)覆盖注册冲突和正常释放，确认连接仍打开时已释放的操作不可调用。

[审阅范围选择器](../../apps/client/src/pages/chat/workspace-review-picker.tsx)需要当前任务已有保存的链接、独立代码审查动作可用，且主机同时声明 `codeReview.pullRequests` 和 `codeReview.reviewPullRequests`。缺少任一条件时沿用当前工作区的能力判断。已完成任务仍可审阅已有链接，修改关联需要单独的 `tasks.linkPullRequest`。选择和取消都不读取远端差异。[工作区加载器](../../apps/client/src/pages/chat/workspace-change-loader.ts)负责本地差异队列、缓存和自动刷新。[关联 PR](../../apps/client/src/pages/chat/workspace-pr-review.ts)只读，首次显示快照后等待同版本的导览。显式刷新时等新报告校验通过再换版本，失败可重试。[解除关联](../../postmortem/117-linked-review-refresh-progress.md)会关闭包含该链接的标签页。关闭标签页或切换主机后丢弃迟到的回执。见[桌面和手机测试](../../apps/client/test/composer-git.test.tsx)。

任务聊天直接显示主机推送的 [PR 交付请求](tasks.md#任务-pr-交付)。[系统消息解析](../../packages/client-contracts/src/system-notice.ts)区分手动请求和自动步骤，[聊天面板](../../apps/client/src/pages/chat/system-notice.tsx)沿用交付按钮的名称。无法识别的事件沿用主机提供的简短文字。客户端不自行追加消息，见[显示测试](../../apps/client/test/system-notices.test.tsx)。

## 自动建议下一句

[设置 → 聊天](../../apps/client/src/pages/settings/chats.tsx)在主机同时声明 `conversations.setReplySuggestions` 和 `conversations.suggestReply` 时显示开关。每台主机独立保存，默认关闭。只有 `conversations.replySuggestions` 为真且仍有请求能力时才启用。

[输入框](../../apps/client/src/pages/chat/composer.tsx)只使用实时会话的末条消息。当前收件人答完且没有待发消息时，[编辑器插件](../../apps/client/src/pages/chat/composer-suggestion.tsx)等可写的输入框获得焦点并持续为空 250 毫秒，再把会话 ID、回复 ID 和修订号交给主机。手机、历史编辑、非活动标签页和输入法选字期间不发起请求。切换会话或开始输入后忽略迟到的结果。按键行为见[设计](../DESIGN.md#12-交互约定)，生成限制见[会话引擎](sessions.md#下一句建议)。验证见[聊天设置](../../apps/client/test/chats-settings.test.tsx)和[输入框测试](../../apps/client/test/chat-task-navigation.test.tsx)。

## Tradex 行情插件

在「设置 → 插件 → 工作区工具」启用 [Tradex](../../apps/host/src/plugins/market-watch/index.ts)（`yuki.market-watch`，默认关闭）。主机只读 Bitget 的 [USDT 合约公开行情](https://www.bitget.com/docs/catalog/classic-contract-market/classic-contract-market)，无需密钥，不注册智能体工具或下单操作。客户端在全局 Leader 的[右栏](../../apps/client/src/pages/chat/conversation-panel.tsx)底部显示[行情入口](../../apps/client/src/plugins/market-watch/leader.tsx)，手机从「会话信息」进入。当前连接必须同时声明 `marketWatch.quotes` 和 `marketWatch.candles`。缺少任意一项时，入口和看盘面板一起卸载，聊天草稿不变。

点开[看盘面板](../../apps/client/src/plugins/market-watch/page.tsx)可以切换标的和周期、查看成交量及逐根 K 线。主机提供 `marketWatch.symbols` 时可以[浏览全部合约或按代码搜索](../../apps/client/src/plugins/market-watch/picker.tsx)，最多自选 12 个。未提供时可以切换已有标的，隐藏添加与移除按钮。[自选列表](../../apps/client/src/plugins/market-watch/watchlist.ts)、当前标的、周期与右栏报价开关在本设备按主机保存。首次显示 BTC、ETH 和 SOL，清空后保留空列表。

[订阅](../../apps/client/src/plugins/market-watch/feed.ts)在右栏只请求当前标的，展开时换成整个自选列表。主机提供 `marketWatch.watch` 时，[行情流](../../apps/host/src/plugins/market-watch/stream.ts)复用一条 [Bitget WebSocket](https://www.bitget.com/zh-CN/docs/classic/websocket/contract/public/Tickers-Channel)，每秒合并每个标的的更新。心跳正常但部分合约停更时，主机每 30 秒最多单独补订一个持续静默的合约，保留其他订阅。[插件管理器](../../apps/host/src/plugins/manager.ts)为 `wire:ops` 处理函数提供可选的 [PluginWirePeer](../../apps/host/src/plugins/types.ts)。事件限于发起调用的连接与注册的目标，不广播、不重放。收起右栏、切到其他聊天、应用进入后台或连接断开时取消订阅。最后一位订阅者离开后关闭行情流，停用插件还会中止在途 HTTP 请求并注销操作。

首次进入和手动刷新时读取[行情快照](../../apps/host/src/plugins/market-watch/bitget.ts)。每 15 秒检查缺少推送的合约，按需补读快照。用合约的报价时间决定同一标的的先后顺序，用交易所快照和推送的发送时间估算当前行情时间。报价满 30 秒即标记延迟，右栏隐藏旧价。K 线仅在展开后每 10 秒刷新。报价、K 线和合约列表[分别限制并发读取](../../apps/client/src/plugins/market-watch/read.ts)，切换标的、周期或关闭视图后，旧答复不会替换当前数据。图表按设备时区标时。

离线验证用 `pnpm exec vitest run apps/host/test/market-watch-plugin.test.ts` 和 `pnpm --filter @yuki/client client:test test/market-watch-navigation.test.tsx test/market-watch.test.tsx test/market-chart.test.tsx test/plugins-settings.test.tsx --offline`。

## 任务统计与验收

[内置插件](../../apps/host/src/plugins/index.ts)已移除像素办公室、`Diff Explain`（`yuki.diff-explain`）与 `Task Triage`（`yuki.triage`）。[插件设置](../../apps/client/src/pages/settings/plugins.tsx)与[插件动作读取](../../apps/client/src/plugins/triggers.ts)会忽略旧主机仍列出的上述退役插件及其动作，启用数与总数也排除它们。[任务统计](tasks.md#任务统计)直接使用总览已有的任务数据。

[时间轴旁的验收卡](../../apps/client/src/pages/tasks/workspace-timing.tsx)只在主机声明 `inbox.review` 且[待我处理](../../apps/client/src/services/needs-you.ts)有对应交付事件时提供操作。验收和退回都使用当前交付 ID，重新提交后由主机校验。「晚点」和撤销复用[待我处理](../../apps/client/src/pages/chat/needs-you-item.tsx)的 `tasks.update` 能力。缺少能力或事件时仍可查看已有的计时数据。验证见[主机插件清单](../../apps/host/test/host-plugins-suite.test.ts)、[插件设置](../../apps/client/test/plugins-settings.test.tsx)和[任务统计交互](../../apps/client/test/task-dispatch-overview.test.tsx)。

[订阅读取](../../apps/host/src/subscription/route.ts)按机器和账号配置选择数据源，远端不可用时只报告该机器的错误。[升级检查](../../apps/host/src/upgrade/busy.ts)汇总本机重启会打断的任务、聊天与定时计划。已经可以重接的守护进程会话不阻塞升级。

## 蜂群模式

[任务蜂群模式](swarms.md)（[ADR-0014](../adr/0014-task-swarm-mode.md)）严格归属叶子任务，由 `useFeatures().swarms`（[`features.ts`](../../apps/client/src/services/features.ts)，要求 `host.can("swarms.get")`，不以 `!everConnected()` 占位）门控，`PROTOCOL_VERSION` 保持 `1`。主机未声明 `swarms.get` 时不订阅 `swarms` 状态目标、不发起 `swarms.*` RPC、不渲染状态条与工作者列表。普通聊天彻底无 Swarm 入口、无普通聊天列表嵌套（[`swarmWorkerConversationIds`](../../apps/client/src/services/swarms.ts) 在 [`Workspace`](../../apps/client/src/app/workspace.tsx) 与聊天列表/自由聊天选择器中防御性排除工作者会话）、无 `/swarm` 斜杠命令拦截（[`composer-slash.tsx`](../../apps/client/src/pages/chat/composer-slash.tsx) 仅保留内建命令）；[`createConversationController`](../../apps/client/src/pages/chat/conversation-controller.ts) 仅在 `access.kind === "task" || access.kind === "swarmWorker"` 时激活 [`createConversationSwarm`](../../apps/client/src/services/swarms.ts)。

任务页的单向切换与全停能力分别按 `hello.ops` 独立门控：

- **单向切换（`tasks.enableSwarm`）**：[`createTaskDetailState`](../../apps/client/src/pages/tasks/task-detail-state.ts) 结合 `host.can("tasks.enableSwarm")`、[`isTaskSwarmSwitchable`](../../packages/client-contracts/src/tasks.ts) 与项目未归档状态计算 `canEnableSwarm`，在桌面/平板顶栏与手机详情气泡（[`task-chat-layout.tsx`](../../apps/client/src/pages/tasks/task-chat-layout.tsx)）显示切换入口，并经 [`TaskDetailDialogs`](../../apps/client/src/pages/tasks/task-detail-dialogs.tsx) 的 `ConfirmDialog` 二次确认；旧主机未声明 `tasks.enableSwarm` 时静默隐藏，已启用任务在标题与草稿/列表卡片展示 [`TaskSwarmMark`](../../apps/client/src/components/task-marks.tsx) 并隐藏快速子任务入口。
- **全停（`tasks.stop`）与面板写入（`swarms.*`）**：[`ConversationComposer`](../../apps/client/src/pages/chat/conversation-compose.tsx)（Coordinator 即使自身空闲、只要 `hasActiveSwarmWork` 为真仍保留停止按钮）与 [`leader-tasks.tsx`](../../apps/client/src/pages/chat/leader-tasks.tsx) 在主机声明 `tasks.stop` 时调用 `tasks.stop({ taskId })` 执行全停，旧主机回退至 `conversations.stop` / 原中断路径；单个工作者标签页调用 `conversations.stop` 仅停止该工作者。看板发言检查 `swarms.post`（主机固定以 `"you"` 身份落帖）、成员移除检查 `swarms.kill`、概览结束检查 `swarms.end`，缺能力时隐藏入口保持只读，移除与结束均经 `ConfirmDialog` 确认。

**侧栏 L2 工作者与任务中央标签页**：[`TaskL2Children`](../../apps/client/src/navigation/project-work.tsx) 与 [`orderedSwarmWorkers`](../../apps/client/src/services/swarms.ts) 在侧栏任务行下按父子层级展示活跃 Swarm 工作者（带 [`SwarmMemberDot`](../../apps/client/src/components/swarm-dot.tsx)、运行时图标与阻塞标签）。点选侧栏工作者、面板成员或工作者原生提问，经 [`task-links.ts`](../../apps/client/src/navigation/task-links.ts)、[`app/task-links.ts`](../../apps/client/src/app/task-links.ts) 与 [`Workspace`](../../apps/client/src/app/workspace.tsx) 的 `openConversationTarget` 在所属任务页内打开 [`CenterSwarmWorkerTab`](../../apps/client/src/pages/chat/center-tabs-state.ts)（`kind: "swarmWorker"`），由 [`CenterTabBar`](../../apps/client/src/pages/chat/center-tab-bar.tsx) 与 [`TaskDetail`](../../apps/client/src/pages/tasks/task-detail.tsx) 以 `access.kind === "swarmWorker"` 嵌入渲染，无需跳离任务上下文。

**状态条、四页签面板与轮询**：[SwarmStrip](../../apps/client/src/pages/chat/swarm/swarm-strip.tsx) 与四页签 [SwarmPanel](../../apps/client/src/pages/chat/swarm/swarm-panel.tsx)（[概览](../../apps/client/src/pages/chat/swarm/swarm-overview-tab.tsx)含 0 工作者空态、[看板](../../apps/client/src/pages/chat/swarm/swarm-board-tab.tsx)支持首次打开/切换频道自动滚底与贴底自动跟随新帖、[成员](../../apps/client/src/pages/chat/swarm/swarm-members-tab.tsx)展示工作副本分支、`runtime · model`、[关系图](../../apps/client/src/pages/chat/swarm/swarm-graph-tab.tsx)）共用单份 [`createConversationSwarm`](../../apps/client/src/services/swarms.ts) 快照：非蜂群会话零轮询，参与蜂群且界面活跃时结合 `swarm_changed` 非持久事件与 2 秒（`SWARM_POLL_MS`）`etag` 轮询同步，已完成蜂群自动退避至 6 秒（`SWARM_DONE_POLL_MS`），读失败保留上次快照。看板投递消息经 [`systemNoticeOf`](../../packages/client-contracts/src/system-notice.ts) 在 [`SystemNotice`](../../apps/client/src/pages/chat/system-notice.tsx) 中渲染为可折叠卡片。

**「需要你」/ `Attention` / `Island` Swarm 告警**：主机声明 `swarms.get` 时，[`needsYou`](../../apps/client/src/services/needs-you.ts) 将活跃任务的 Swarm `@you` 提问与 `[stall]` 停滞提醒投影为 `kind: "swarm"` 事项（在 [`NeedsYou`](../../apps/client/src/pages/chat/needs-you.tsx)、[`NeedHeroCard`](../../apps/client/src/pages/chat/needs-you-item.tsx) 与 [`NeedsYouDrawer`](../../apps/client/src/pages/chat/needs-you-drawer.tsx) 展示，Swarm 草稿同时带模式徽章）；[`Attention`](../../apps/client/src/services/attention.tsx) 通过 `swarmAttentionItems` 与 `detectSwarmAttentionAlerts` 驱动系统通知、角标计数及 [`Workspace`](../../apps/client/src/app/workspace.tsx) 注入 [`Island`](../../apps/client/src/components/island.tsx) 的待办行。点选上述提醒统一经一次性 [`swarmPanelFocus`](../../apps/client/src/services/swarms.ts) 跳至对应任务并直开面板看板页签。验证见[蜂群单测](../../apps/client/test/swarm-unit.test.ts)、[任务 Swarm 模式测试](../../apps/client/test/task-swarm-mode.test.tsx)、[列表与 L2 嵌套测试](../../apps/client/test/swarm-chat-list.test.tsx)、[关系图布局测试](../../apps/client/test/swarm-graph-layout.test.ts)、[四页签面板测试](../../apps/client/test/swarm-panel.test.tsx)与[系统通知测试](../../apps/client/test/system-notices.test.tsx)。

## 主要运行路径

1. 直连或中转完成鉴权后，客户端先发含协议版本的 `hello`。[主机连接](../../apps/host/src/pipe/connection.ts)核实版本，随后发送操作目录和首屏状态。静默连接在 15 秒后关闭。双方的构建号可以不同。
2. [客户端解码器](../../packages/client-transport/src/frames.ts)拒绝缺少协议版本、版本不匹配或结构错误的握手。连接进入 `incompatible` 后清除旧能力与快照，停止后台重试，保留本地草稿。更新后可显式重连。SSH 主机与守护进程之间仍按能力协商。
3. `useFeatures` 和各页的 `host.can("…")` 决定导航、按钮和设置节在不在。
4. 用户的操作经 `host.call` 发给主机。主机没登记的操作，客户端不应画出入口。

## 运行配置

`agents.resolveRuntime` 启用[运行配置选择器](../../apps/client/src/pages/settings/agents/runtime.tsx)。客户端按主机给出的模型和思考等级绘制选项。提供 `agents.update` 时，Leader 旁显示「自定义智能体」。只展示普通具名记录，排除系统角色和 `runtimeOnly`。新建和删除分别检查主机权限。旧运行配置主机没有引用保护，客户端在这类主机上隐藏删除按钮。客户端用 `conversations.setModelOverride` 判断项目聊天里能否选具名智能体，避免把具名 ID 发给只接受运行配置的旧接口。已有聊天和任务按 [ADR-0009](../adr/0009-agent-and-runtime-selection.md) 只为 `runtimeOnly` 提供运行配置入口。全局 Leader 提示词用 `conversations.setLeaderInstructions`；项目不再有独立的项目默认运行配置（`projects.setRuntime` 已移除）。不提供这些能力的旧主机沿用现有的具名智能体入口。详见[项目聊天](../project-leader.md)。

选全局 Leader 时（选择器的 `purpose` 是 `leader`，或者输入框里换的正是全局 Leader 的配置），主机说了不能当的智能体和运行方式（`AgentView.canLead`、`AgentRuntimeInfo.canLead` 为 false）被提前拿掉并写明原因，见[项目聊天](../project-leader.md#运行时边界)。为 Leader 新建智能体的入口打开的表单也拿掉不能当的运行方式，为别的用途新建的照旧。这个判断来自主机：字段缺席的旧主机什么都不拿掉，会话开不成时仍由主机拒绝。

### Leader 资料

主机声明 `conversations.setLeaderProfile` 且 `conversations.leaderProfile` 已到达时，设置页才显示[资料编辑区](../../apps/client/src/pages/settings/leader-settings.tsx)。[主机](../../apps/host/src/conversations/leader-profile.ts)把显示名和图片保存在当前主机的 `leader.profile`，更新时只写调用方提供的字段，空字符串恢复默认。显示名去掉首尾空白后最多 64 个 UTF-16 码元，头像用缩小后的内嵌图片，包含前缀和 Base64 的字符串上限为 512 KiB。主机检查编码、媒体类型与[文件头](../../apps/host/src/media-header.ts)，校验失败时保留原资料。未设置时两项均为空字符串。保存的数据无法解析或字段不合法时，主机发布 `null`，设置页提示无法读取，主机拒绝写入以保留原记录。

[状态投影](../../packages/host-core/src/wire.ts)只为显式复制并冻结的扁平快照复用版本号。资料变化时生成新快照，普通可变区段仍逐次计算版本。更换运行配置和重启主机都保留资料，其他已连接的客户端通过会话状态推送同步。资料只用于显示，不改智能体记录、提示词或记忆。

[消息署名](../../apps/client/src/pages/chat/message/sender.tsx)按全局聊天和当前回复者、或任务消息的 Leader 角色识别。同一智能体作为 Worker 或在普通聊天中发言时仍显示自己的资料。验证见[主机角色测试](../../apps/host/test/leader-roles.test.ts)和[工作区交互测试](../../apps/client/test/leader-workspace.test.tsx)。

## 桌面启动

[应用入口](../../apps/client/App.tsx)在一层[服务上下文](../../apps/client/src/app/app-services.tsx)和[窗口](../../apps/client/src/app/app-frame.tsx)中切换加载页、连接页和工作区。恢复连接前[检查本地存储里的主机与 Relay 凭据](../../apps/client/src/services/remembered-host.ts)，异常时保留原始记录，不能把损坏的 Relay 地址当作直连。只有最后一次启动或配对仍然有效时才使用异步结果。

非 Flatpak 桌面端由 [bootLocalHost](../../apps/client/src/app/connection.ts) 自动启动本机主机。[Mac 独立包](../mac-updates.md)的 [desktop-launch.mjs](../../apps/host/desktop-launch.mjs) 先检查本机服务，未就绪时才启动监督进程。失败时返回退出信息或超时原因，并保留标准错误开头的诊断信息。[startLocalHost](../../apps/client/src/pages/connection/local-host.ts) 在启动器缺失或进程权限不足时仍尝试连接已运行的主机，探测共用 3.5 秒时限。无法连接时保留原启动错误。

[ConnectionDialog](../../apps/client/src/pages/connection/connection-errors.tsx) 用同一个对话框展示启动状态与失败原因。技术详情可折叠、滚动和复制。重试重新启动本机连接，不打开远程地址表单。Web 默认连接当前站点，保留开发联调用的 `?host=`。断网后重试原地址，授权失败时提示打开主机启动时给出的链接。启动页和重连横幅均不提供手动切换主机、填写地址或令牌的入口。Flatpak 仍禁止启动内置主机，本轮不提供 Linux 桌面发行包。

手机和平板保留扫码和粘贴配对链接。平板使用 [ConnectionFormDialog](../../apps/client/src/pages/connection/visuals.tsx)，扫码时让出整个屏幕，手机继续使用全屏表单。验证见[启动链路](../../scripts/mac-desktop-host.test.mjs)和[连接界面](../../apps/client/test/connection-convergence.test.tsx)。

## 手机配对

[手机远程连接](../../apps/client/src/pages/settings/remote-access.tsx)按主机声明的操作提供配对方式。在该页可用且本机声明 `relay.devboxPair` 时，可[为已连接的 Devbox 生成二维码](relay.md#手机配对)，使用该 Devbox 已配置的中继。只支持远程配对的本机仍可从「机器」菜单发起。本机未配置时优先选「同一 Wi-Fi」，一次点击启动本机中转并生成二维码。本机跨网使用「公网中转」，首次填写自建中转地址，连接后可更换。切换选项只清除当前二维码，点击连接或启动才会改动主机。配对码先到时等待对应地址的连接状态，断开后撤下。见[配对交互测试](../../apps/client/test/remote-access-settings.test.tsx)。

[手机远程连接](../../apps/client/src/pages/settings/remote-access.tsx) 按主机配对码和中转邀请中较早的过期时间撤下二维码和复制入口。扫码、粘贴和从系统链接打开都由 [createRelayProfileFromOffer](../../apps/client/src/services/relay-transport.ts) 检查有效期。新配对码过期，或启动时已没有可用的恢复凭据，手机会提示在电脑上生成新的二维码。

配对中断时，[selectDialCredential](../../apps/client/src/services/relay-transport.ts) 优先尝试已保存的待确认凭据，即使原邀请已过期。已关闭连接的回调不能再修改设备凭据。断网和回到前台时的行为见[已配对主机](../state-machines.md#已配对主机)。验证见[中转连接](../../apps/client/test/relay-connection.test.tsx)、[凭据恢复](../../apps/client/test/relay-transport.test.ts)和[远程连接设置](../../apps/client/test/remote-access-settings.test.tsx)。

## 更新与重连

「设置 → 更新」由 `upgrade.check` 控制。[更新说明](../../README.md#更新)列出更新范围和核验步骤。[registerUpgrade](../../apps/host/src/upgrade/index.ts) 返回的 [UpgradeCheckView](../../packages/client-contracts/src/upgrade.ts) 中，`runningCommit` 与 [startHost](../../apps/host/src/host.ts) 交给 `/version` 和监督进程的启动提交相同，值为空时显示未知。`commit` 表示检查时磁盘上的检出。原生应用另用 nsh 的 `appInfo()` 显示运行代码的版本与构建号。

[createUpgradeWatch](../../apps/client/src/services/upgrade-watch.ts) 跟踪看到正在运行的更新，也跟踪 `upgrade.start` 返回的 ID，以免漏掉第一次轮询前已结束的更新。跟踪到终态时，[createHost](../../apps/client/src/services/host.ts) 作废旧检查，连接已恢复就重新检查，否则等到下一次有能力的 hello。首次读到的历史结果只供设置显示。两次轮询之间若出现新的终态，也会补查一次，不弹窗或发起更新。

[UpgradeOverlay](../../apps/client/src/app/upgrade-overlay.tsx) 和设置共用[结果判定](../../apps/client/src/pages/settings/updates/view-model.ts)。提交相同表示没有新提交。只有主机在验证阶段报告完成且提交确实变化时，网页才请求自动刷新。单独更新主机时，原生应用不重载。

## Mac 双端更新

[临时签名试用包](../mac-updates.md)不写入更新源或发行提交，沿用普通构建的能力判断。只有公证发行流程提供下述双端更新。

[发行包](../mac-updates.md)内置更新地址、公钥和源码提交。[Mac 发布工作流](../../.github/workflows/mac-release.yml)在源码仓库新推送正式版本标签时触发。[预检](../../scripts/mac-release-source.mjs)核对标签提交已进入 `main`，随后按该提交构建并发布到独立的公开下载仓库。手动运行只试打包。nsh 从 Latest 读签名清单，归档地址固定到带源码提交的下载标签。应用还需从 hello 获得 `upgrade.check`、`upgrade.start`，且检查结果的 `releasePin` 为真才提供一起更新。未声明固定版本更新能力时只显示主机更新入口。[Upgrader.start](../../apps/host/src/upgrade/index.ts) 将可选的 `release` 与主机自己拉取的上游最新提交比较，等待结束再次拉取后还要一致。调用方不能指定任意历史版本。未传时沿用原流程。

[createMacUpdate](../../apps/client/src/services/mac-update.ts) 只接受本机用户确认。先让 nsh 验证更新清单和归档，再读取主机状态。主机已在目标提交时跳过主机更新，否则等待本次 ID 的已验证终态和重连后的检查。如果本次更新改变了协议，旧客户端无法再执行业务调用。直连客户端用已鉴权的 [HTTP 核验](../../apps/client/src/services/upgrade-watch.ts)核对本次更新 ID、目标提交和新主机的实际检出。核验失败或没有证明时应用保持打开。每次异步核验返回后还需要检查一次草稿和上传状态。主机错误保留完整结果界面。应用已经是发布版时用它内置的提交核对主机。切换主机、取消本机安装或等待超时都会解除自动重开的请求。

[应用的主机连接](../../apps/client/src/app/application-host.ts)在更新和重开前检查内存中的[工作区文件草稿和未发送的批注](../workspace/README.md#遇到外部修改)和[输入框写入及上传](../../apps/client/src/pages/chat/composer-draft.ts)。安装前只在本机记录主机来源、预期版本和提交。新进程连接后只核对一次，不重放安装或重启。安装失败允许单独补装应用，已验证的主机继续运行。

## 约束

- 生产代码里的能力来自 hello，不来自客户端常量。
- 还没连上过时，个别入口可以先占着位置（`everConnected` 为假）。一旦连上，以主机这份名单为准。
- 页面按主机能力决定展示哪些操作，再把数据和回调传给界面组件。[组件分层](../DESIGN.md#10-组件)、文案和设计值由 `pnpm lint:client` 检查。

## 现有验证命令

- `pnpm test` 中的 `apps/host/test/architecture-boundaries.test.ts`（客户端源码不得出现自己写的 `ops` 数组）。
- `pnpm test:client`（nsh）和 `pnpm lint:client`。
- 更新：`apps/host/test/upgrade-check.test.ts`、`apps/client/test/update-settings.test.tsx`、`apps/client/test/upgrade-overlay.test.tsx`。
- 双端更新走 `apps/client/test/mac-update.test.tsx`、`apps/client/test/task-workspace.test.tsx` 和 `apps/host/test/upgrade-run.test.ts`。发布脚本用 `pnpm exec node --test scripts/mac-release.test.mjs` 验证。
- 契约：`packages/client-transport/test/wire.test.ts`、`packages/client-contracts/test/operations.test.ts`、`packages/client-contracts/test/state-targets.test.ts`（核对主机 `publish` / `stateOf` 状态目标及 section 名称与 `packages/client-contracts/src/state-targets.ts` 登记表一致）。

## 独立主机与多设备

只有本地桌面 Host 声明 relay.devbox 时，[SSH 行菜单](../../apps/client/src/pages/settings/ssh/ssh-hosts.tsx)才提供独立主机入口。[切换器](../../apps/client/src/pages/settings/paired-hosts.tsx)放在远程访问页。每次只激活一台 Host。切换后重新取得 hello.ops 和订阅快照。桌面端启动时仍优先进入本机。手机按上次配对恢复。详见[安装与连接](ssh-hosts.md#连接独立-devbox)。

[持久化](../../apps/client/src/services/remembered-host.ts)保留 yuki.host，按 relayHostId 保存其他主机的设备身份及轮换凭据，排除桌面隧道票据。逐条校验配对记录，保留可读主机并在设置页提示读取异常。覆盖损坏记录前先在本设备保存原文。[连接适配](../../apps/client/src/services/paired-connection.ts)消费本机 Host 的选路结果，旧连接回调不能影响新连接。SSH 连接不依赖公网在线标记，也不会通过访问中继的 HTTP 状态页来诊断 SSH。见[切换测试](../../apps/client/test/relay-transport.test.ts)与[存储测试](../../apps/client/test/host-storage-key.test.ts)。

桌面、移动和安全来源的 Web 在支持远程访问及 `relay.status` 的设置页共用[配对链接校验](../../apps/client/src/pages/connection/pairing-input.ts)。Web 读写配对记录都要求 HTTPS 或 HTTP 回环地址，浏览器明确标记不安全时禁用。手机和平板还可扫码。配对连接失败时，「重试」保留目标，「返回本机」或「返回当前站点」是独立动作。[失败页](../../apps/client/src/pages/connection/saved-hosts.tsx)还提供其他有可用中继凭据的主机供用户选择。仅 SSH 的目标需要回到本机取得新票据。

### 手机 Blood 能力检查

桌面、手机、平板与 Web 共用 nsh 客户端的连接状态和 Wire。Host 和 Relay 执行 Blood 选路与中继策略，客户端无需加载 Wasm。测试夹具单独加载实际 Blood 传输产物，检查目标应用引擎能否实例化 Wasm、执行选路和计算退避。安装好相应 SDK、模拟器和 nsh 组件后，在 apps/client 执行对应命令。

```sh
node ../../scripts/nsh.mjs test --verbose --target android --headless test/wasm-capability.test.ts
node ../../scripts/nsh.mjs test --verbose --target ios --headless test/wasm-capability.test.ts
```

[探针](../../apps/client/test/fixtures/wasm-probe.tsx)输出 unavailable 表示该引擎缺少 WebAssembly 接口。输出 1,0,7000 才表示实际模块执行成功。无目标参数时测到的是无头引擎。即使模拟器通过，启用前仍需验证真机发行包、启动耗时和内存开销。
