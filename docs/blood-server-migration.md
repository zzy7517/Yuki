# Yuki 服务端 Blood 迁移手册

接手一个模块时，先选一条能从输入验证到最终结果的业务路径。以用量为例，宿主读取计费基线，Blood 根据累计 Token 数计算增量，宿主把计费结果和消息一起提交。交付时说明删除了哪些依赖和旧实现、谁负责提交、哪些结果经过了对照验证。

本页是开发计划。当前仓库中的模块、加载方式和宿主职责见 [native/README.md](../native/README.md)。第一批建议从 **U 用量** 开始。另一位 Agent 可同时分析 **G 工作区** 或 **M 记忆**。如果只负责一项，直接把下方任务编号和末尾的交接模板交给执行者。

- [划清模块职责和依赖方向](#architecture)
- [选择任务和分工](#plan)
- [安装并验证工具链](#setup)
- [从 Blood 源码到 Node 调用](#example)
- [把规则接入 Yuki](#integration)
- [验证、删旧代码与交接](#delivery)

<a id="architecture"></a>

## 先划清职责，再选实现语言

用三个问题检验模块划分。改一家供应商的计费方式，是否还要改消息拼接？改 SSH 重试策略，是否还要改任务队列？改 Git 比较规则，是否要同步维护本机和远端两套算法？如果仍然需要，先查清两个模块共享了什么状态和规则。

### 目标依赖关系

下图的箭头表示左边使用右边的接口。事件从哪里来和代码依赖谁是两件事。

```text
Host / Remote / Relay 装配入口
  ├─→ 业务流程（调度、会话执行、远端部署）
  │     ├─→ 本模块规则接口 → 按领域划分的 Wasm 适配 → Blood 纯规则
  │     └─→ 执行该流程所需的窄接口（读状态、提交、发起操作）
  └─→ 具体实现（SQLite、Git、OpenSSH、WebSocket、Agent SDK）
```

- **装配入口**负责连接具体实现。现有构造参数、普通函数或 `Pick` 能表达需要的能力时就继续用。只在存在真实的外部依赖或第二个调用方时抽接口。
- **业务流程**决定读哪些事实、何时调用规则、谁执行动作，以及失败后如何重新读取权威状态。一个转换只有一个提交方。记录身份和版本可能过期时，提交前复核。不要让新旧代码分别写状态或各自重试。
- **规则模块**拥有判定语义。相同的状态、事件和显式条件应当得出相同的结果。时间、随机值、连接代次和配置都从调用方传入。跨模块只交换必需的事实、结果和稳定标识。调用方不读取另一个模块的私有状态数组、缓存或数据库表来重算它的结论。
- **Wasm 适配**只在边界处理编码、单位、内存和返回值。领域调用方看见具名字段与结果，数字标签、位掩码、指针和元素偏移留在适配内部。保留已有公开入口，按需把实现拆成领域文件，避免业务判断重新堆进 [runtime.mjs](../packages/native/src/runtime.mjs)。
- **存储和执行**继续由对应宿主负责。事务、授权和外部动作的顺序是行为的一部分。仅在数据提交成功后发布代表已提交结果的事件。外部调用已发出但确认丢失时，先核实结果，不能默认重发。

一个领域可以包含几个规则文件，几个领域也可以共用一个 Wasm 包。先按**一起变化的规则**划分模块，再按部署位置、启动成本和包体积决定要不要分包。不要为了凑目录创建通用事件总线、全局状态仓库、通用 `dispatch(op, json)` 或每层只转发一次的类。

### 谁决定，谁保存

下表是拟议的拆分边界。开始开发前用当前调用链核实表里描述的角色，保留已有数据所有权和兼容行为。

| 领域     | 由本领域决定                       | 持久化与外部动作                                  | 其他模块只需要知道                |
| -------- | ---------------------------------- | ------------------------------------------------- | --------------------------------- |
| 用量 U   | 基线是否可用、应计多少、怎样汇总   | 会话宿主保存计费基线，用量宿主写请求账本          | 增量、下一基线、费用和报价状态    |
| 会话 S   | 事件归入哪条消息、工具调用何时结束 | 会话宿主保存历史、向 SDK 发送输入、发布预览       | 当前轮的进度和结束结果            |
| 任务 T   | 哪个运行可启动、何时等待或结束     | 任务宿主持有运行记录和队列，调用会话与工作区接口  | 运行 ID、等待原因、需要执行的动作 |
| 工作区 G | 比较对象、范围、差异与清理候选条件 | 所在机器读写 Git 和磁盘，清理执行者复核工作区归属 | 明确的比较结果或保留原因          |
| 连接 H   | 连接阶段、重试资格、哪些响应已过期 | 连接管理器持有进程、套接字、计时器和身份          | 机器可用性、代次和失败类别        |
| 记忆 M   | 词项范围、独立命中、候选次序       | 记忆插件按权限范围查询、写入和推进游标            | 可展示的线索、出处和截断信息      |

### 第一项可独立交付的重构 U1

当前 [requests.ts](../apps/host/src/usage/requests.ts) 从 [sessions/fold.ts](../apps/host/src/sessions/fold.ts) 导入 `usageBetween` 和 `UsageDelta`，[aggregate.ts](../apps/host/src/usage/aggregate.ts) 也从那里导入 `emptyUsage`。用量代码因此需要知道消息归并器把函数放在哪里。建议 U 和 S 共用下面的拆分顺序。

1. 先保持行为不变。将计数快照、增量类型、零值和差分接口收回用量目录，例如 `usage/counters.ts`。让 `Fold`、请求记账和统计共同使用这个入口。更新全部导入，不在 `fold.ts` 留旧入口。此步可独立验证。
2. 在[会话存储](../apps/host/src/sessions/store.ts)调用 `charge` 和 `reconcileRequests` 时，只传入它们用到的归属字段。在会话侧按 [spokeIn](../apps/host/src/sessions/spoke-in.ts) 解析聊天归属。用量模块不再接收整个 `SessionRecord`，也不导入会话内部类型。沿 [SessionAccounting.hooks](../apps/host/src/sessions/accounting.ts) 检查提交路径。
3. 保持 `append` 的事务边界。消息、请求记账和 `charged_usage` 仍在同一事务提交。保留原有请求唯一键。测试同一请求重放只计一次，事务中途失败时账本和基线一起回滚。[任务统计](../apps/host/src/tasks/usage.ts)继续使用用量汇总接口。
4. 检查下列命令的结果。基线中第一条命中四处导入，U1 完成后应为零（无匹配时 git grep 返回 1）。第二条保留从会话存储到用量接口的依赖。用定向测试守住这个方向，也检查经由重导出引入的间接依赖。纯计数测试应能脱离 Host 和数据库运行。

```bash
git grep -n 'sessions/' -- apps/host/src/usage
git grep -n 'usage/' -- apps/host/src/sessions/store.ts
```

**U1 到这里就可以单独审查。** 后续 U2 将差分及重置规则交给 Blood，U3 批量汇总。每次切换后删掉被替换的计算分支。不要在同一个 PR 里同时改数据库结构、计费语义和 Wasm 接口。

同样检查 T 与 H。现有 [TaskRunner 的依赖](../apps/host/src/tasks/runner.ts)已经提供 `standing(machineId)`。队列只消费可用性，SSH 连接管理器决定下一次重试。不要给任务规则传入连接对象、主机私钥或重试阶梯。工作区清理由 G 给出磁盘事实，T 判断运行是否仍占用它，执行者在同一目标上复查后才能删除。

### 开工时写下这份契约

在任务描述或 PR 正文填完下列信息。没有副作用的纯函数写明输入输出即可。只有跨事件的规则才需要列状态转换表。

```text
这次负责的决策和明确排除的职责
现有入口、调用方、当前依赖方向、准备删掉的依赖
输入事实及来源，字段单位，缺失值与零值的差异
当前状态 + 事件 + 条件 → 下一状态 + 返回结果或待执行动作
状态保存在谁那里，谁提交，失败、重放、过期结果如何处理
公开接口和调用方将如何保持兼容
无需外部服务的测试，宿主集成测试，性能基线
```

<a id="plan"></a>

## 迁移范围与分工

第一批覆盖用量、会话、任务、工作区、SSH 和记忆。每个模块都按**完整职责**分批交付。一次 PR 可以交付一条独立规则链，剩余规则明确列为下一步。不要用已改文件数或删除行数判断模块完成度。

以 `main` 的 `f285f231` 为起点，下面六个主要目录共 235 个文件、87,264 行。按 Git 跟踪的 `.ts` 文件统计，含注释和空行，排除 `.d.ts`。这些目录还包含数据库、进程、网络和 SDK 代码。此前估计首批可迁移 2.15 万至 3.7 万行，尚未逐函数核算。接手后以调用链和可删除的具体符号为准。

| 编号       | 主要目录                                           | 目录行数 | 建议先交付                       | 与其他人的边界                                  |
| ---------- | -------------------------------------------------- | -------: | -------------------------------- | ----------------------------------------------- |
| U 用量     | [usage](../apps/host/src/usage/)                   |    2,280 | 累计计数差分和批量汇总           | 与 S 共用 `fold.ts`，U 负责计费，S 负责事件顺序 |
| S 会话     | [sessions](../apps/host/src/sessions/)             |   14,949 | 一轮消息与工具调用的事件归并     | 与 U 约定好用量事件的输入和输出再接线           |
| T 任务     | [tasks](../apps/host/src/tasks/)                   |   36,305 | 排队、启动、中断、恢复的状态转换 | 消费 S 的会话结果，保留现行任务及会话协议       |
| G 工作区   | [reposcan](../packages/reposcan/src/)              |   14,957 | 比较目标选择和范围判定           | 本机与 SSH 守护程序走同一实现                   |
| H 机器连接 | [ssh](../apps/host/src/ssh/)                       |   11,756 | SSH 配置词法与连接恢复规则       | 先分清 SSH 管理连接、桌面直连和公网 Relay       |
| M 记忆     | [memory-log](../apps/host/src/plugins/memory-log/) |    7,017 | 词项提取、命中去重和证据排序     | 插件保持项目隔离及查询范围                      |

**先约定共享文件的负责人。** 每位 Agent 使用自己的 worktree。U、S、T 都可以先做基线回放和独立测试。共享 `fold.ts` 的改动按 U → S 集成。各模块先写自己的 `.blood` 文件，显式协调 `runtime.mjs`、类型声明、构建脚本和测试清单。改同一份 Wasm 的分支，后合入者同步最新基线后重新生成、重测。生成文件有冲突时，合并源码再编译，不能挑一边的压缩字符串。

### U · 从运行时计数到用户账单

- [ ] 从 [Fold 的 isCounterReset、usageBetween 和 #recordUsageEvent](../apps/host/src/sessions/fold.ts) 追到 [请求记账](../apps/host/src/usage/requests.ts) 和 [分组累计](../apps/host/src/usage/aggregate.ts)。复用 [usage.blood](../native/core/usage.blood) 已有的阶梯计价、缓存节省与来源判定。
- [ ] 先迁累计差分，再把多行数据分批送入 Wasm。把分组、父子归属和可选字段的存在性编码清楚。保留宿主的供应商目录、自定义价格读取和数据库事务。
- [ ] 对照无上报、明确的零、基线损坏、上下文压缩、缓存下降、父子重复上报。只有输入或输出累计值下降才算重置。计费基线损坏时，首次上报用于对齐。对比单次请求和十万行汇总的耗时、分配量及结果。
- 依据与测试见[会话用量](subsystems/sessions.md)、[差分](../apps/host/test/fold-usage.test.ts)、[记账](../apps/host/test/request-usage.test.ts)、[价格与分组](../apps/host/test/native-usage.test.ts)。

### S · 从事件流到会话历史

- [ ] 追踪 [Fold.see、child、end 和 take](../apps/host/src/sessions/fold.ts)。保存一轮脱敏事件，分别观察流式预览、最终消息和子会话归属。先覆盖文本、思考片段、工具开始、参数追加、结果与结束，再处理恢复。
- [ ] Blood 根据事件和当前状态返回追加、合并、结束等动作。宿主按顺序组装 SDK 对象，在 [live.ts](../apps/host/src/sessions/live.ts) 执行通知，在 [store.ts](../apps/host/src/sessions/store.ts) 保存记录。避免每个字都序列化完整历史。
- [ ] 回放交错的工具调用、子会话插入、取消、异常终止和恢复。逐事件比较预览及最终顺序，核对重复消息、工具调用 ID 和计费。普通聊天和任务共用执行流程，见 [ADR 0002](adr/0002-task-conversations.md)。
- 从[会话生命周期](../apps/host/test/session-lifecycle.test.ts)、[恢复](../apps/host/test/session-resume.test.ts)和[子会话](../apps/host/test/native-children.test.ts)补回归。

### T · 从任务排队到中断恢复

- [ ] 以[任务设计](subsystems/tasks.md)、[TaskRunner](../apps/host/src/tasks/runner.ts) 的 `start`、`recover`、`interrupt`、`rerun` 和[任务板](../apps/host/src/tasks/board.ts)为入口，先列出现有状态、触发事件、前置条件、下一状态和副作用。分清任务 ID、运行 ID 和会话 ID。
- [ ] 先迁依赖与启动资格，再迁中断、接续与重跑。Blood 返回允许的转换和原因，宿主在执行前复核运行身份，负责事务、并发控制和实际启动。把工作区清理资格单独验证，保留[清理器](../apps/host/src/tasks/cleanup.ts)执行前的磁盘复查。
- [ ] 验证离线等待、相同请求重试、旧运行的迟到结果、重启后接续远端、取消与完成交错。比较每次状态变更及启动、写入、交付次数。清理判定失去依据时保留工作区。
- 从[任务运行](../apps/host/test/task-runs.test.ts)、[不变量](../apps/host/test/task-invariants.test.ts)、[并发](../apps/host/test/task-workspace-concurrency.test.ts)和[清理](../apps/host/test/cleanup-run.test.ts)补回归。

### G · 从 Git 引用到工作区比较结果

- [ ] 从 [parseRemoteRefs 和 selectAutomaticComparisonTarget](../packages/reposcan/src/workspace-comparison.ts) 开始。批量解析引用，保持已保存选择、绑定远端、默认分支和各远端 HEAD 的现行优先级。接着迁比较范围和 [worktree 基线](../packages/reposcan/src/worktree-base.ts)中的纯判定。
- [ ] 复用 [git.blood](../native/core/git.blood) 与 [diff.blood](../native/core/diff.blood)。Git 进程、fetch、文件读取、权限、工作区保护仍归宿主。检查 [workspace-guard.ts](../packages/reposcan/src/workspace-guard.ts)，避免路径选择扩大可访问范围。
- [ ] 本机与远端使用同一组夹具。覆盖多个 remote、首次提交、分支被删、分离 HEAD、重命名、Unicode 路径和超大差异。核对比较对象、行数、裁剪标志和最终 JSON 的字节数，参见[复盘 076](../postmortem/076-workspace-diff-frame.md)。
- 从[共享工作区](../packages/reposcan/test/workspace-shared.test.ts)、[工作树](../packages/reposcan/test/worktree.test.ts)和[远端操作](../apps/remote/test/workspace-ops.test.ts)补回归。

### H · 从 SSH 配置到可恢复的机器连接

- [ ] 在 [config.ts](../apps/host/src/ssh/config.ts) 区分 `splitOpenSshArguments` 与 `splitQuotedArguments` 两套调用语义。先对照引号、转义、注释、别名、Include 和 `ssh -G` 输出。保留宿主的文件、环境变量、glob、密钥和 OpenSSH 调用。
- [ ] 再从 [connection.ts](../apps/host/src/ssh/connection.ts) 提取重连时机、阶段变化和过期响应判定。先核对 [route.blood](../native/transport/route.blood) 和 [relay.blood](../native/transport/relay.blood) 已覆盖的逻辑。宿主掌握连接实例、时钟、取消、主机密钥校验和部署。
- [ ] 区分静默超时、认证拒绝、主机身份变化和已建立连接后的断开。不得把认证失败当成网络故障切到公网。测试改名、换机和迟到的配对邀请，参见[复盘 125](../postmortem/125-devbox-handoff.md) 与[复盘 126](../postmortem/126-devbox-pairing-target.md)。
- 从 [SSH 设计](subsystems/ssh-hosts.md)、[配置](../apps/host/test/ssh.test.ts)、[重连](../apps/host/test/ssh-connection.test.ts)和[桌面与手机接续](../apps/host/test/relay-e2e.test.ts)补回归。

### M · 从用户输入到记忆线索

- [ ] 从 [extractPrecheckTerms](../apps/host/src/plugins/memory-log/terms.ts) 和 [countIndependentHits、runPrecheck](../apps/host/src/plugins/memory-log/precheck.ts) 开始。先迁候选范围、中文子词和重叠去重，再迁独立命中计数、排序与片段预算。
- [ ] 明确字符偏移相对原文、裁剪后文本还是规范化文本。JS 负责必要的 Unicode 转换、SQLite FTS、查询参数绑定和权限范围。Blood 接收批量词项和区间。未验证分词等价前，保留整项现有实现。
- [ ] 回放中文、英文、混合标识符、引号、网址、表情和命令。比较候选顺序、跨度、命中数量、截断和最终线索。重叠子词不能重复增加置信度。用不同项目和当前会话做负例，参见 [ADR 0010](adr/0010-memory-log-plugin.md) 和[复盘 093](../postmortem/093-memory-log-conversation-scope.md)。
- 从[记忆设计](subsystems/memory.md)、[插件](../apps/host/test/memory-log-plugin.test.ts)和[日志游标](../apps/host/test/memory-log-cursors.test.ts)补回归。

### 后续六项

这些任务可以先做测量和夹具。动实现前检查最新的 `main`，避免重复迁移。

| 方向         | 入口与下一步                                                                                                                                                                            | 验收重点                                                                                                                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP          | [FrameReader](../packages/machine-library/src/mcp/frame.ts) 支持按行与 Content-Length 两种输入。复用 [Blood 分行器](../native/core/mcp.blood)，增量读头，宿主持有正文片段，最后合并一次 | [后端测试](../apps/host/test/mcp-backend.test.ts)加多帧同块、跨块 CRLF、非 ASCII 正文和错误头。单独测 1 MiB 消息分成 4 KiB 块时的累计复制量。见[复盘 092](../postmortem/092-mcp-crlf-boundary.md) |
| 浏览器       | [computeLineDelta](../packages/browser-engine/src/aria-snapshot.ts) 的有序行差异。可先用精确相等的行共用整数 ID，再在 Wasm 计算最长公共子序列                                           | [回放](../packages/browser-engine/test/aria-and-tab.test.ts)重复行、等长取舍、移动、无变化，以及裁去相同首尾后 `m × n` 等于和超过 250,000 的情况。对比编号成本和总耗时                            |
| Relay        | [中继引擎](../packages/relay-core/src/engine.ts)与[数据连接](../apps/host/src/relay/data-legs.ts)逐个核对已迁规则，仅提取剩余纯判定                                                     | [中继设计](subsystems/relay.md)中的连接替换、撤销、超时与背压。Node 和 Cloudflare 共用测试向量，凭据存储和密码库留在宿主                                                                          |
| 定时任务     | [scheduleTick、scheduleOnStartup、scheduleAfterRun](../packages/runtimes/src/schedule-progress.ts) 的并发、补跑与次数限制                                                               | [测试](../packages/runtimes/test/schedule-progress.test.ts)重启、错过执行时间、达到次数上限。保留现有时区计算与 [ADR 0013](adr/0013-remote-schedule-changes.md) 的远端核实                        |
| 产物         | [trimIncompleteUtf8、validateLayout](../apps/host/src/artifacts/index.ts) 的截断边界、文件布局和预算                                                                                    | [包测试](../apps/host/test/artifact-packages.test.ts)加多字节截断、重复路径、非法入口与超限。保留文件权限检查和版本事务                                                                           |
| Agent 运行时 | [SessionWork](../packages/runtimes/src/session-work.ts) 的运行中任务、父子线程关联与结束判定                                                                                            | [回放](../packages/runtimes/test/session-work.test.ts)父回合先结束、子任务重开和重复完成。与 S 区分运行时任务状态和聊天记录                                                                       |

<a id="setup"></a>

## 安装并验证工具链

在仓库根目录操作。先读 [AGENTS.md](../AGENTS.md)、[代码规范](code-standards.md)、[子系统索引](subsystems/README.md)与 [ADR](adr/README.md)。按任务名和符号搜[事故库](../postmortem/README.md)与[教训台账](../LESSONS.md)，再打开相关源文件。安装依赖可以联网，测试只用临时目录、无头夹具和本机回环接口，别碰真实的 `~/.yuki`。

普通运行和消费已提交的 Wasm 无需 Blood。修改 Blood 时准备 Node.js 24、[根目录指定的 pnpm](../package.json)、[Blood 0.0.25 官方发布包](https://github.com/anomalyco/blood/releases/tag/v0.0.25)、Clang 和 LLD 21。Linux x86_64 上验证过 Node 24.22.3、pnpm 12.21.0、Clang 与 LLD 21.1.8。版本约束见 [scripts/native.mjs](../scripts/native.mjs) 和各包的 `package.blood`。

以下命令适用于 Bash。已有正确版本的 Blood 可跳过下载。Linux x86_64 示例从发布页下载到临时目录，按该版本官方资产的 SHA-256 校验，保留随包的 `std-store`。其他架构使用对应的包和摘要。不要直接套用本例的摘要。

```bash
BLOOD_DIR=$(mktemp -d) && (
  archive=blood-0.0.25-linux-x86_64.tar.gz
  cd "$BLOOD_DIR" || exit 1
  gh release download v0.0.25 --repo anomalyco/blood --pattern "$archive" || exit 1
  echo "0c5e90877eda2a174500dbe02f37b35b0c5e771a7e60919b3eb42cb517fd7e84  $archive" | sha256sum --check || exit 1
  tar -xzf "$archive"
) && export PATH="$BLOOD_DIR:$PATH"
```

Clang 用于原生单测，`wasm-ld` 用于生成 Wasm。先用系统包管理器安装对应版本的 Clang 和 LLD。以下命令假设两个工具名已在 PATH 中。如果系统用 `clang-21` 和 `wasm-ld-21`，将下面两处查找改成带版本的名称。临时目录要可写。

```bash
node --version
pnpm --version
pnpm install --frozen-lockfile
export BLOOD_CC="$(command -v clang)"
export BLOOD_WASM_LD="$(command -v wasm-ld)"
export BLOOD_OFFLINE=1 BLOOD_CPU=generic
blood --version
"$BLOOD_CC" --version
"$BLOOD_WASM_LD" --version
(cd native/transport && blood check && blood lint && blood test)
pnpm test:native
```

第一次 `pnpm test:native` 在改代码前跑。它会逐包检查、运行 Blood 单测、编译到临时目录、与仓库中的生成文件逐字节比较，再跑脚本列出的集成测试。输出里留意 `refused`、`failed` 和平台跳过项。如果基线就提示 `Rebuild with pnpm build:native`，先核对 HEAD、工作树、LF 换行、Node、Blood 与 LLD 版本，避免将无关的产物漂移混入 PR。

<a id="example"></a>

## 从 Blood 源码到 Node 调用

下面的实验在临时目录复制包描述和入口。复制整个代码块即可运行。它演示 U 任务中「已有前后两次完整计数」的一个分支。缺失字段、损坏基线、缓存和父子会话仍需按 U 的用例处理。示例不会改仓库，也无需把示例文件提交。

```bash
(
  set -eu
  demo=$(mktemp -d)
  cp native/core/main.blood native/core/package.blood "$demo/"
  cd "$demo"
  cat >counter.blood <<'BLOOD'
namespace yuki

@export("yuki_counter_reset")
pub fn counter_reset(old_in: f64, old_out: f64, new_in: f64, new_out: f64) -> u32 {
    if new_in < old_in || new_out < old_out { 1 } else { 0 }
}

test "either cumulative counter can reset" {
    assert counter_reset(10.0, 2.0, 10.0, 2.0) == 0
    assert counter_reset(10.0, 2.0, 9.0, 3.0) == 1
    assert counter_reset(10.0, 2.0, 11.0, 1.0) == 1
}
BLOOD
  blood check
  blood lint
  blood test
  blood build --target wasm32 --emit cdylib --release --opt z -o "$demo/demo.wasm"
  node --input-type=module <<'JS'
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
const mod = new WebAssembly.Module(readFileSync("demo.wasm"))
assert.deepEqual(WebAssembly.Module.imports(mod), [])
const api = new WebAssembly.Instance(mod).exports
api.__wasm_call_ctors?.()
assert.equal(api.yuki_counter_reset(10, 2, 11, 1), 1)
assert.equal(api.yuki_counter_reset(10, 2, 11, 2), 0)
console.log("Blood → Wasm → Node OK")
JS
)
```

成功时最后一行是 `Blood → Wasm → Node OK`。`namespace yuki` 与 [main.blood](../native/core/main.blood) 保持一致。[package.blood](../native/core/package.blood) 声明入口、工具链和 FFI 符号范围。`pub fn` 声明可见函数，`@export` 指定宿主调用的名字。这里的 `f64` 接收 JS 数值，`u32` 返回约定的 0 或 1。`test` 直接测试 Blood 函数，Node 再验证导出名称和返回值。

需要数组时，对照 [frame.blood](../native/frame/frame.blood) 与 [frame.mjs](../packages/native/src/frame.mjs)。`header: [u8]` 从 JS 传入字节地址和元素个数，`mut fields: [u32]` 写入调用方分配的输出区。地址按字节计算，长度按元素计算。`u32` 数组的四个元素占 16 字节。读写前核对长度、对齐和容量。数组有界、可分批返回的实现见 [mcp.blood](../native/core/mcp.blood)。

<a id="integration"></a>

## 把规则接入 Yuki

### 选包和调用边界

| 目录                                     | 适用位置                                                             | 实现和声明                                                                                                         |
| ---------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| [native/core](../native/core/)           | Host、SessionBroker 和远端主程序的业务计算。首批大部分规则从这里开始 | [runtime.mjs](../packages/native/src/runtime.mjs) 和 [runtime.d.mts](../packages/native/src/runtime.d.mts)         |
| [native/frame](../native/frame/)         | 远端帧头。SSH 启动中继只带这个小包                                   | [frame.mjs](../packages/native/src/frame.mjs) 和 [frame.d.mts](../packages/native/src/frame.d.mts)                 |
| [native/transport](../native/transport/) | Host、Node Relay 和 Cloudflare Worker 共用的连接与配对规则           | [transport.mjs](../packages/native/src/transport.mjs) 和 [transport.d.mts](../packages/native/src/transport.d.mts) |

1. 按[构建脚本](../scripts/native.mjs)现有扫描范围，把 `.blood` 文件放在对应包的**顶层**。现在脚本写死了三个包，摘要只遍历顶层文件。若确实需要子目录或新包，先单独补构建、摘要、[产物校验](../packages/native/test/core.test.ts)、[导出](../packages/native/package.json)、打包和 CI。验证只改嵌套源码也会触发重建检查。
2. 写 Blood 单测，覆盖合法值、空值、上下限和非法转换。把业务函数与导出细节隔开。适配层显式处理未知返回码，不能把异常结果映射成允许执行。公开类型由当前 `.d.mts` 声明维护，构建脚本只生成 `*.gen.mjs`。
3. 让需要新能力的包通过 `@yuki/native` 或已导出的子路径调用。核对调用包声明的依赖、打包入口和锁文件。不要将 Node 专属代码引入 nsh 客户端或浏览器共享契约。客户端依旧按 `hello.ops` 展示能力，协议变更参照 [ADR 0012](adr/0012-client-protocol.md)。
4. 优先一次传一批记录，避免把每个字符、事件字段或统计行单独跨语言传递。传文本时说明 UTF-8 字节还是 UTF-16 码元。分批读取要能停止和续读，记录已消费位置。保留跨块 CRLF、空片段和回调重入测试。
5. 复用 `withBuffer`、`withText`、`withChunk` 或已有数值导出。`withBuffer` 对超过 1 MiB 的申请使用独立实例，指针只在本次调用内有效。回调内可能触发 Wasm 内存增长，旧视图会失效。回调前复制所需结果，或返回后重新建视图。跨 `await` 只保留宿主自己的数据。不要把不同会话的状态存在共享实例的可变全局变量里。

### 构建和定向验证

从根目录执行。下面以 U 为例，其他任务替换最后一组测试。`pnpm build:native` 重写三个包的生成文件，`pnpm test:native` 比对结果。不要手改生成文件或提交临时的 `.wasm`。

```bash
(cd native/core && blood check && blood lint && blood test)
pnpm build:native
git diff --stat -- packages/native/src
pnpm test:native
pnpm exec vitest run apps/host/test/fold-usage.test.ts \
  apps/host/test/request-usage.test.ts apps/host/test/native-usage.test.ts \
  apps/host/test/usage-ledger.test.ts packages/runtimes/test/native-usage.test.ts
```

新增测试要核对 [test:native 的文件清单](../scripts/native.mjs)和[平台工作流](../.github/workflows/blood.yml)的触发路径及测试清单。普通 Vitest 检查源码摘要，不会替你重新编译 Blood。平台任务当前运行在 macOS Intel 和 Windows，不能代替 Linux 上的可复现编译或真实设备测试。

| 症状                                              | 排查顺序                                                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `Expected Blood 0.0.25`                           | 检查 `command -v blood`、`blood --version` 和 PATH 顺序。别为了本机能跑而放宽仓库的版本判断 |
| `could not start clang`、`refused` 或临时目录只读 | 检查 `BLOOD_CC`、工具链动态库和 `TMPDIR` 的写权限。确认实际执行或缓存命中的测试数量         |
| `Unexpected host import`                          | 检查新代码是否间接用了文件、时钟或系统 API。把所需事实作为参数传入，保持 Wasm 零宿主导入    |
| 重编译不一致                                      | 先在未改的基线复现。只改了一个模块却出现多个包变化时，检查工具版本、换行和合并后的源码      |
| 单测通过但集成结果错误                            | 检查导出名、参数顺序、缓冲区长度单位、数字标签、可选字段、回调重入和批次边界                |

<a id="delivery"></a>

## 验证、删旧代码与交接

### 怎么证明迁移值得合入

- **行为**。记录基线 SHA，用同一组脱敏输入分别运行基线和新实现，固定时钟输入、随机值和事件顺序。比较输出、错误、状态、动作及其次数。发现差异先定位，不用更新快照掩盖。差分用的旧实现放在独立基线工作树，长期测试保留契约用例与预期值。
- **解耦**。纯规则能在 `blood test` 中独立运行。用宿主夹具验证事务、取消、重入、断线和恢复。列出移除的依赖边，检查是否经 `index.ts`、通用工具包或共享可变对象绕回原模块。让调用方替换执行器时，规则测试仍然成立。
- **性能**。在相同硬件、Node 版本、输入和预热条件下比较小请求、典型批次和极端输入。分别记录端到端耗时中位数、尾延迟、峰值内存、跨 Wasm 调用次数、复制量与产物体积。说明样本数和计量方法。统计包含编码、拷贝和组装的总成本。若出现可重复的回退，先调整批次或边界，再决定是否迁移。
- **删除**。在提交前按旧符号、导入路径和开关名搜索所有调用方。删除被替换的算法、旧导出、失效依赖和运行时双轨开关。保留有用户的输入格式、错误语义、权限检查与回归测试。某个既有环境无法运行同一实现时，先保留该功能原有的单一实现，在 PR 中注明该项未迁移。
- **回滚**。迁移尽量保持存储和协议兼容。需要回滚时一起还原源代码、适配和生成文件。涉及不可逆数据变化的工作另行设计和验证，避免夹在语言迁移里。

### 验收清单

- [ ] 在基线上验证新测试能抓住目标问题。纯等价迁移可验证可观测的性能或依赖边界，如重复拷贝、反向导入。功能输出应保持一致。记录实际失败原因，不能把编译失败或跳过算成回归证据。
- [ ] 完成 Blood 单测、生成文件比对、宿主定向测试、差分和基准。新源码、测试、生成文件和必要的设计文档在同一 PR 交付。用 `git diff --check`、`pnpm exec dprint check` 和 `pnpm lint:changed` 检查改动。
- [ ] 修改打包路径时运行 `node --test scripts/mac-desktop-host.test.mjs`。涉及 SSH 时补跑 `pnpm exec vitest run apps/host/test/ssh-remote-bundle.test.ts apps/remote/test/relay.test.ts`，确认仍部署主程序与中继两个文件，启动中继小于 16 KiB。涉及 Relay 时补测 Node 和 Worker。只用测试凭据，勿把密钥或配对链接写入 PR。
- [ ] 按[仓库验收规则](code-standards.md)核对最新提交的 [Commit gate](../.github/workflows/check.yml) 和适用的平台任务。客户端文案或设计改动跑 `pnpm lint:client`。区分模拟、真实 OpenSSH、打包检查和实机测试，未验证项单列。
- [ ] 更新对应的[子系统设计](subsystems/README.md)和[已迁模块清单](../native/README.md)。修复跨模块竞态、严重或复发问题时，同提交补[复盘与索引](../postmortem/README.md)。提交正文写入验证结果和基线证据，按当前工作区规则核对署名。合入前核对审查过的 SHA。

### 发给下一个 Agent 的任务模板

首个任务可以直接发下面这段。

> 按 `docs/blood-server-migration.md` 做 U1。先核对用量模块反向依赖会话模块的四处导入。保持消息和记账事务、聊天归属与现有计费结果，解除这些依赖。补上依赖方向、重复请求和事务回滚测试。交付一份能独立审查的改动，注明 U2 可以直接接入的接口。先不改 Wasm 或数据库结构。

后续任务按需填写。

```text
接手 docs/blood-server-migration.md 中的 [编号]，从 [基线 SHA] 开始。
本次交付的完整行为是 [输入 → 结果]，范围外是 [其他职责]。
先读对应设计、ADR、复盘和实际调用方。记录依赖变化、状态归属和验证方案后实施。
共享文件由 [负责人] 集成。需要先完成的任务是 [编号或无]。
仅在自己工作树内修改。优先用 Blood 实现可独立验证的规则，保留宿主 I/O。
提交前删除旧实现，核对生成文件和平台兼容性。不要修改生产环境或接触真实用户数据。
交接时给出提交 SHA、涉及的调用方、删除的旧符号与依赖、差分结果、基准对照、
实际执行的检查、未通过或未验证的项目，以及下一项可独立交付的行为。
```
