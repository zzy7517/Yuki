# Yuki 服务端 Blood 迁移手册

接手一个模块时，先选一条能从输入验证到最终结果的业务路径。以用量为例，宿主读取计费基线，Blood 根据累计 Token 数计算增量，宿主把计费结果和消息一起提交。交付时说明删除了哪些依赖和旧实现、谁负责提交、哪些结果经过了对照验证。

下一轮从[四个模块的开发提示词](#phase-two)开始，先核对 [PR #456 的进度记录](#progress)。U1 已在该 PR 中完成，保留为解耦实例。原计划中的复选框用于说明范围，进度以对应提交的验证记录为准。已接入的模块、加载方式和宿主职责见 [native/README.md](../native/README.md)。

- [划清模块职责和依赖方向](#architecture)
- [选择任务和分工](#plan)
- [安装并验证工具链](#setup)
- [从 Blood 源码到 Node 调用](#example)
- [把规则接入 Yuki](#integration)
- [验证、删旧代码与交接](#delivery)
- [当前实施进度与评估记录（PR #456）](#progress)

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

### 解耦实例 U1 · 解除用量对会话的反向依赖

在基线 `f285f231` 上，[requests.ts](../apps/host/src/usage/requests.ts) 从 [sessions/fold.ts](../apps/host/src/sessions/fold.ts) 导入 `usageBetween` 和 `UsageDelta`，[aggregate.ts](../apps/host/src/usage/aggregate.ts) 也从那里导入 `emptyUsage`。用量代码因此需要知道消息归并器把函数放在哪里。以下是当时的拆分方案。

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

<a id="phase-two"></a>

## 第二阶段开发提示词 · 完成 G、M、T、H 的迁移与解耦

把下面整段发给负责本轮重构的开发者或 Agent。

```text
请继续完成 Yuki 服务端工作区 G、记忆 M、任务 T、机器连接 H 四个模块的 Blood 迁移。
首要目标是划清职责、解除反向依赖，让每条业务规则只有一个实现、每次状态变化只有一个提交方。
请实际完成拆分、迁移、删除旧实现和验证，按模块交付可独立审查、可单独回滚的改动。

先读 docs/blood-server-migration.md 的架构、验收和 PR #456 进度记录，以及对应的设计、ADR 和复盘。
文档记录的实施提交是 2031539d。若 #456 尚未合并，从包含其最新改动的分支开始。
若已合并，从含合并结果的最新 main 开始。写下实际基线 SHA，核对哪些规则已经迁完。
本轮不重做 U1，不扩大到其余八项。按实际代码补齐下列清单遗漏的同类规则。
只在自己的工作树内操作。以下符号用于定位，沿实际调用链检查所有入口，包括本机和远端。

每个模块先列出当前和目标依赖方向，标明输入事实、决策归属、状态所有者、提交方和失败处理。
先用行为测试锁定现状，再拆掉跨模块读取私有状态的依赖，最后替换规则实现。
Blood 根据显式输入给出结果、下一状态或待执行动作。宿主负责 I/O、授权、事务和动作执行。
适配层只做编码、内存管理与结果转换。避免全局可变状态、通用分发器、透传类和 TS/Wasm 双份状态。

G 工作区
完成比较范围、比较状态、是否需要比较目录树、分支祖先关系及 worktree 基线的剩余判定。
核对 classifyComparisonState、needsTreeComparison、classifyLocalBranchAncestry 和 worktree-base.ts。
Git 进程、fetch、磁盘访问和路径权限留在宿主。本机与 SSH 远端共用规则。
用同一组输入验证多远端、分离 HEAD、分支消失和历史不完整。未知状态不能推断为可清理。

M 记忆
完成 extractPrecheckTerms、中文子词提取、重叠去重、buildPrecheckSnippet 截取与预算判定。
明确原文和规范化文本的偏移单位。宿主负责权限过滤、SQLite 查询和必要的 Unicode 转换。
计算模块只接收授权范围内的候选。验证中英混排、表情、引号、重叠词、截断和跨项目隔离。

T 任务
完成 graph.ts 的依赖判定、resolveRunSettlement 的结算规则、中断与重跑资格及手动清理条件。
任务只消费机器可用性和工作区事实。调度器持有运行记录，执行前复核运行 ID 与当前状态。
验证循环依赖、重复请求、重启恢复、取消与完成交错、旧运行迟到和清理前工作区被重新占用。
状态无法确认时保留工作区。不要将磁盘删除、并发锁或实际启动移进 Blood。

H 机器连接
完成别名、Include、ssh -G 的解析规则和 connection-policy.ts 的重连时机与阶段转换。
宿主管理文件展开、环境变量、密钥、进程、套接字和计时器。规则只接收事件、时间和连接代次。
验证 Windows 引号、超时、主动取消、旧回调、换机和身份校验失败。认证失败不得触发公网回退。

用三个改动检验解耦。调整 SSH 退避不应修改任务队列，调整 Git 比较优先级不应修改 SSH，
调整记忆片段预算不应修改 SQL 或权限过滤。为已消除的反向依赖补定向测试，防止经重导出绕回。
每个模块的纯规则须能脱离 Host、数据库和网络独立测试。用宿主集成测试核对动作顺序与执行次数。

迁移后删除旧 TS 算法、失效导出、透传包装和备用分支。保留原有协议、权限、事务和平台行为。
不要为减少 TS 行数制造更多适配代码。若某条规则在现有平台不兼容、需要双份状态或持续性能回退，
先调整边界并复测。仍不合适时只保留原有单一实现，列明证据和未完成项，不得把该模块标成完整迁移。

运行 pnpm build:native、pnpm test:native、各模块定向测试、基线差分和端到端基准。
记录含编码和复制在内的耗时、峰值内存、调用次数及包体变化。同步生成文件和适用的 CI 测试清单。
覆盖 Linux、macOS、Windows 及适用的 SSH 远端。测试使用隔离数据，禁止操作生产服务。
按模块列出已删除的依赖与旧符号、保留在 TS 的职责和理由、测试结果、未验证平台及回滚方式。
分别统计生产 TS、Blood、适配层、测试、生成文件和文档的增删行数，避免重复统计。
更新手册进度，区分完整迁移、部分迁移和有证据支持的保留项。只在最新提交通过相应检查后报告完成。
```

### 单项任务交接模板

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

<a id="progress"></a>

## 当前实施进度与评估记录（PR #456）

### 1. 交付总览

- **基线提交**：`f285f231`（`main`）
- **实施分支与 PR**：`zzy7517/blood-server-migration` → [PR #456](https://github.com/zzy7517/Yuki/pull/456)
- **当前本地 HEAD（已推送）**：`2031539d`（`2031539d2276d92e78a53d77b113e4bfc61c9178`，自 `f285f231` 共 26 个提交，`109 files changed, 21,968 insertions(+), 2,707 deletions(-)`）
- **收口状态**：在完成 12 项迁移与审计并推上 PR #456（`fdf9a56f`）后，针对红队审查与老代码清理启动的 6 路收口提交及最终文档/CI 路径同步已 **6/6 全部验证落盘并推送更新至 PR #456**（`9d822dc9`、`691ce9bb`、`e890e978`、`a5aaac89`、`16f01d48`、`95d4011b`、`2031539d`）。
- **验证工具链**：Blood `0.0.25`（store vintage `#e480e909`）、Clang / LLD `21.1.8`、Node `v24.22.3`、pnpm `12.21.0`（Rocky Linux 9.7 x86_64，无头临时目录运行，未触碰 `~/.yuki`）。

### 2. 12 项逐项对账（按四类真实状态分类）

为避免后续接手者把“局部规则入 Blood”误判为“整模块已迁完”，全部 12 项按以下四类状态如实归档：

- **`✅ 完整迁移`（4 项）**：U 用量、MCP（`FrameReader`）、浏览器（`computeLineDelta`）、产物（`trimIncompleteUtf8` / `validateLayout`）。本手册划定的全部目标纯规则已迁入 Blood 并删除旧 TS 算法，仅保留宿主 I/O、定价目录、预算求和或事务边界。
- **`🟡 部分迁移`（4 项）**：G 工作区、M 记忆、T 任务、H 机器连接。核心子规则已迁入 Blood 并删除对应的旧 TS 分支与透传包装，但**该领域仍有纯规则留在 TS 尚未迁移**（见下表「未迁 / 仍留 TS」列，供后续继续深迁或决定保持原状）。
- **`🔵 已评估，保留 TypeScript`（4 项）**：S 会话、Relay、定时任务（`schedule-progress`）、Agent 运行时（`SessionWork`）。已完成逐条规则审计或原型实测，按手册第一性原理与回退准则明确留在 TS（其中 Relay 的 11 条核心传输规则原已在 `native/transport/*.blood`，本次原地加固并补齐双端测试向量）。
- **`⚪ 尚未实施`（0 项）**：第一批 6 项与后续 6 项均已完成评估或实施；后续若继续深迁，入口见下方 4 项 `🟡 部分迁移` 的未迁清单。

| 领域                                                | 状态                         | Blood 文件                                          | 已迁入 Blood 的规则                                                                                                                                                                                                                                          | 未迁 / 仍留 TS 的边界                                                                                                                                                                                               | 实测性能 / 复制量与验证摘要                                                                                                                                                                                |
| --------------------------------------------------- | ---------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **U 用量**                                          | `✅ 完整迁移`                | `native/core/usage.blood`                           | U1 解耦 + U2 `yuki_counter_reset`/`yuki_usage_between` + U3 `yuki_usage_batch`（4,096 行分块多分组累计）；旧单行 `yuki_usage`/`addUsage`/`UsageAccumulator.add()` 已删除                                                                                     | 仅宿主边界：供应商价格目录、自定义定价、聊天归属解析与 SQLite 单事务提交                                                                                                                                            | `apps/host/src/usage/` 对 `sessions/` 的 4 处反向依赖归零（`git grep` 为 0）；批量汇总 `totals` 仅拷贝进出各一次                                                                                           |
| **MCP（`FrameReader`）**                            | `✅ 完整迁移`                | `native/core/mcp.blood`                             | 增量按行与 `Content-Length` 双模式帧头状态机（`yuki_mcp_frame`）及精确逐事件消费游标                                                                                                                                                                         | 仅宿主边界：`frame.ts`（94 行）保留正文片段、同块 `SyntaxError` 后尾帧队列、单次 `Buffer.concat` 与 JSON 编解码                                                                                                     | 1 MiB / 257×4 KiB 分块实测：从基线 256 次拼接 / **135,786,523 B** 拷贝（129.50×，54.672 ms）降至 **1 次拼接 / 1,048,576 B** 拷贝（1.00×，4.660 ms）                                                        |
| **浏览器（`computeLineDelta`）**                    | `✅ 完整迁移`                | `native/core/aria.blood`                            | 基于整数行 ID 的有序行差异 LCS 内核（`yuki_diff_line_ids`）与 250,000 单元格上限回退，旧 TS DP/回溯已删除                                                                                                                                                    | 仅宿主边界：`aria-snapshot.ts` 的精确行驻留编号、快照截断与 DOM/CDP 交互                                                                                                                                            | 25 轮中位数：200×200 `0.313→0.172 ms`（**1.82×**），500×500 `2.511→0.798 ms`（**3.15×**）；超预算 501×500 自动跳过 Wasm 回退                                                                               |
| **产物（`trimIncompleteUtf8` / `validateLayout`）** | `✅ 完整迁移`                | `native/core/artifact_layout.blood`                 | `yuki_trim_incomplete_utf8`、`yuki_artifact_part_path`、`yuki_artifact_layout`（≤255 路径合法性、大小写/NFC 查重与文件/目录前缀冲突）；中间文件 `artifacts/layout.ts` 已删除并回并 `index.ts`                                                                | 仅宿主边界：5 行版本字节预算求和、文件权限、暂存与 SQLite 版本事务                                                                                                                                                  | 对比 Stage 1（n=25）：`checkPartPath` **1.39×**，`layout+budget` 5 文件/255 文件 **1.37× / 1.19×**；2 MiB UTF-8 裁剪仅 O(1) 复制 4 字节                                                                    |
| **G 工作区**                                        | `🟡 部分迁移`                | `native/core/comparison.blood`                      | `yuki_remote_refs`（`parseRemoteRefs`）、`yuki_compare_target`（10 级 `selectAutomaticComparisonTarget`）与 `yuki_worktree_base`（最长匹配 remote 拆分及默认/回退候选选择）；已删 `workspace-comparison-rules.ts`/`worktree-base-rules.ts` 透传层            | **未迁纯规则**：比较范围与状态分类（`classifyComparisonState`、`needsTreeComparison`、`classifyLocalBranchAncestry`）、部分 `worktree-base.ts` 辅助判定仍在 TS；**宿主边界**：Git/fetch I/O 与 `workspace-guard.ts` | 本机与远端共走同一实现；对比 G1（n=300）：`parseRemoteRefs(200/2000)` **1.77× / 1.31×**，`selectAutomaticComparisonTarget` **2.90× / 6.38×**，`resolveDefaultRemoteCandidate` **1.95× / 4.58×**            |
| **M 记忆**                                          | `🟡 部分迁移`                | `native/core/memory.blood`                          | `yuki_mem_estimate_tokens`、重叠去重独立命中 `yuki_mem_count_independent`、批量候选打分与严格全序排序 `yuki_mem_rank_candidates`；已删 `memory.d.mts` 与透传包装                                                                                             | **未迁纯规则**：`terms.ts` 的 `extractPrecheckTerms`（词项与中文子词提取）、`buildPrecheckSnippet` 片段截取与预算格式化仍在 TS；**宿主边界**：SQLite FTS5/LIKE 与 ADR 0010 / 复盘 093 权限隔离                      | 对比 M1（n=1000，0 差异）：small（5 候选）p50 `88.7→42.1 µs`（**-52.5%**），typical（25 候选）`159.0→97.5 µs`（**-38.7%**），max-cap（80 候选）`377.5→265.7 µs`（**-29.6%**），排序每批仅 1 次跨 Wasm 调用 |
| **T 任务**                                          | `🟡 部分迁移`                | `native/core/tasks.blood`                           | `yuki_task_queued`（排队资格）、`yuki_task_pending`（pending 唤醒）、`yuki_task_recovery`（重启恢复）、`yuki_task_away`（远端失联反应）、`yuki_workspace_verdict`（自动工作区清理判定）；已删 `tasks.d.mts`、`tasks/lifecycle.ts`、`tasks/cleanup-policy.ts` | **未迁纯规则**：`resolveRunSettlement`（6 字段结算）、依赖图 `graph.ts`、中断/重跑外围编排与手动清理规则仍在 TS；**宿主边界**：SQLite 事务、并发锁与两阶段磁盘复核                                                  | 5 项零堆分配标量导出（100k 次调用中位数 `83–94 ns/call`）；已加固 `f64` 天数 `.is_finite()` fail-closed 与 `runner.ts` 跨 `await` 状态重读                                                                 |
| **H 机器连接**                                      | `🟡 部分迁移`                | `native/core/ssh_lexer.blood`                       | 双模式 OpenSSH / Windows `Include` 引号与转义参数词法器（`yuki_ssh_split_args`）；已删 `ssh/config-lexer.ts` 与透传包装                                                                                                                                      | **未迁纯规则**：`config.ts` 的别名/Include/`ssh -G` 解析及 `connection-policy.ts` 的重连时机与阶段转换仍在 TS；**宿主边界**：进程、套接字、glob、环境变量与主机密钥校验                                             | 对比 H1（0 差异）：500-alias `Host` 行 p50 `151.80→97.43 µs`（**1.56×**）、p95 `230.59→117.42 µs`（**1.96×**）；200-host `parseSshConfig` 持平（`1444.86→1434.13 µs`）                                     |
| **S 会话**                                          | `🔵 已评估，保留 TypeScript` | 无新增（计费计数经 U1/U2 进 `usage.blood`）         | 仅保留 Stage S1 的 15 项黄金回放测试套件（`session-fold-replay.test.ts` 等）；Stage S2 原型已整体撤回                                                                                                                                                        | 完整保留在 `apps/host/src/sessions/fold.ts`、`live.ts`、`store.ts`                                                                                                                                                  | S2 Blood 原型实测热路径 `Fold.see` 较 TS **慢 5.0×** 且净增 **+1,270 行双影状态**，按手册回退准则撤回保留 TS                                                                                               |
| **Relay**                                           | `🔵 已评估，保留 TypeScript` | 既有 `native/transport/{relay,pairing,route}.blood` | 逐条核对确认全部 11 条核心传输策略原已在 Blood，无需新增 `.blood`；原地修复 3 处安全/背压边界缺陷并补齐 Node/Worker 共享黄金测试向量                                                                                                                         | 剩余 DB 行恢复/宽限检查、`data-legs.ts` 配对 nonce 校验与 4-string `splice` 关闭白名单留 TS                                                                                                                         | `native/transport` 7/7 Blood 单测与 79/79 关联 Vitest（含解包 Cloudflare Worker Wasm 与 `WorkerSocket`）通过                                                                                               |
| **定时任务（`schedule-progress`）**                 | `🔵 已评估，保留 TypeScript` | 无新增                                              | 无（清除 Stage 1 多余拆分层，保留精简 TS）                                                                                                                                                                                                                   | `packages/runtimes/src/schedule-progress.ts` 仅 ~40 行纯标量分支紧贴 `@yuki/client-contracts` IANA/DST cron                                                                                                         | 强迁需引入 6 组标签编组胶水与 `@yuki/runtimes → @yuki/native` 新依赖，得不偿失；保留精简 TS + 42 项回归                                                                                                    |
| **Agent 运行时（`SessionWork`）**                   | `🔵 已评估，保留 TypeScript` | 无新增                                              | 无（清除 Stage 1 多余 DTO/switch，保留确定性 `busy(session, now)` 边界）                                                                                                                                                                                     | `packages/runtimes/src/session-work.ts` 仅 19 行纯判断，核心 `Map`/`Set`/事件状态驻留 JS                                                                                                                            | 标量判断过薄不值跨语言 FFI；保留精简 TS + 12 项回归                                                                                                                                                        |

### 3. 对抗性审查与老 TS 清理闭环

在推送初版 PR #456 后，组织了 4 路对抗性审查（覆盖 499,081 次基线差分 Fuzz、直调 Wasm ABI 边界探测与 161/161 关联测试全扫），暴露出一批真实 P0/P1 缺陷以及 Stage 1 遗留的透传包装文件，随后拆分 6 路逐一闭环并已全部推送（**6/6 完成** + 最终文档/CI 同步）：

- **已全部落盘并推送（6/6 + 文档/CI 同步）**：
  1. **Docs / CI / Postmortem（`9d822dc9`）**：新增 `postmortem/127`（SSH 就绪时钟误停）、`postmortem/128`（Relay 配对 nonce 验签后未复查传输隔离）、`postmortem/129`（Relay `splice` 零水位快路径绕过）并索引；补齐 `.github/workflows/blood.yml` 与 `scripts/native.mjs` 的触发路径及测试清单；清理测试文件中的 `if (...) throw` 守卫改用 Vitest 断言。
  2. **U 用量（`691ce9bb`）**：删除死代码 `yuki_usage`、`addUsage`、`tagSlot`/`sourceTag`/`statusTag` 及 `UsageAccumulator.add()`；修复 P1 `aggregateUsageBatch` 早退绕过目标与空 `totals` 校验；修复 P2 `nonnegative` 将 `-0.0` 归零为 `+0.0` 及运行时 `null` 快照防护。
  3. **MCP / 浏览器（`e890e978`）**：修复 P0 `yuki_mcp_frame` 在非法 `remaining`（`NaN`/`±Infinity`/负数/非整数）下的死循环与正文截断；修复 P1 `diffLineIds` 当 `cellLimit > 0xFFFF_FFFF` 发生 u32 回绕；修复 P2 `FrameReader.push()` 同块触发 `SyntaxError` 后丢失后续完整/跨块帧；彻底删除 `mcpFrameMode`/`MCP_MODES`/`McpFrameMode` 并取消导出内部 `internLineSlices`。
  4. **SSH / 产物（`a5aaac89`）**：删除多余的 Stage 1 中间文件 `apps/host/src/artifacts/layout.ts`（-107 行）与 `apps/host/src/ssh/config-lexer.ts`（-562 行），删除 `ssh/connection.ts` 透传重导出与 SSH 单行包装；加固 `yuki_artifact_layout` 直接 Wasm 调用的 span 边界检查（fail-closed 返回 `0xFFFF_FFFF` 而非 `unreachable` trap）；补齐 `U+017F`（`ſ`）折叠至 `'s'` 以对齐基线 `/iu` 正则；将 `ssh-lexer.mjs` 与 `artifact-layout.mjs` 改为惰性 scratch 分配并移除 `fileCount > 255` 空转 Wasm 调用。
  5. **Memory / Reposcan（`16f01d48`）**：修复 P1 `yuki_mem_rank_candidates` 对 `NaN`/`Infinity` 的比较器偏序破坏（改严格全序 `cmp_f64_desc`）；修复 P1 `i64 → i32` 分数截断回绕（新增 `out_scores: [f64]` 输出槽）；移除 `memory.mjs` 静默 `>>> 0` 强转改严格 `RangeError` 与 Wasm `0xFFFF_FFFF` 哨兵；删除 `packages/native/src/memory.d.mts`、`packages/reposcan/src/workspace-comparison-rules.ts`、`packages/reposcan/src/worktree-base-rules.ts`、全部 6 处单行透传包装及 `workspace-output.ts` 透传重导出。
  6. **T 任务（`95d4011b`）**：修复 P0 `tasks.blood`/`tasks.mjs` 用 `i32` 传递天数导致非有限/越界值误触发自动清理（改显式 `has_merged`/`has_idle` 标志 + `f64` `.is_finite()` fail-closed，消除 `-1` 哨兵冲突，并加固 `yuki_task_away`/`yuki_workspace_verdict` 未知枚举直调 Wasm 返回 fail-closed）；修复 P1 `apps/host/src/tasks/runner.ts` 跨 `await this.#verify(reviewParentId)` 后未重读实时状态并补 3 场景并发回归测试；删除 `packages/native/src/tasks.d.mts`、`apps/host/src/tasks/lifecycle.ts` 与 `apps/host/src/tasks/cleanup-policy.ts`。
  7. **最终文档与 CI 路径同步（`2031539d`）**：同步更新 `native/README.md`、`docs/subsystems/ssh-hosts.md` 与 `.github/workflows/blood.yml`，清除上述已删除中间文件路径并核验 0 条失效链接。

### 4. 产物体积与验证证据（已验证 vs 未验证）

#### Wasm 生成产物体积（`2031539d` 对比基线 `f285f231`）

| 生成文件                                | 基线 `f285f231` | 当前 `2031539d` |        变化 | 说明                                                     |
| --------------------------------------- | --------------: | --------------: | ----------: | -------------------------------------------------------- |
| `packages/native/src/core.gen.mjs`      |      `34,362 B` |      `50,706 B` | `+16,344 B` | 含 U/G/M/T/H/MCP/Aria/Artifacts 全部新增规则，零宿主导入 |
| `packages/native/src/frame.gen.mjs`     |       `2,208 B` |       `2,208 B` |       `0 B` | 未变动，零宿主导入                                       |
| `packages/native/src/transport.gen.mjs` |       `2,256 B` |       `2,256 B` |       `0 B` | 未变动，零宿主导入                                       |

#### 已在本机无头验证通过的项（`2031539d`）

- **Blood 编译与单测**：`native/core`（42/42）、`native/frame`（1/1）、`native/transport`（7/7）全部 `blood check` / `blood lint`（0 告警）/ `blood test` 通过，3 份 `.gen.mjs` 与现编 Wasm 逐字节一致。
- **`pnpm test:native`**：49/49 测试文件通过（461 passed | 2 预期 `win32` 平台跳过：Windows CIM 与 Windows ConPTY）。
- **反向依赖与打包边界**：`git grep -n 'sessions/' -- apps/host/src/usage` 为 0 匹配；`node --test scripts/mac-desktop-host.test.mjs`（16/16 通过）与 `ssh-remote-bundle.test.ts` 通过，确认远端仍仅部署主程序与中继两文件且 `yuki-remote-relay.cjs = 6,911 B < 16 KiB`。
- **类型、格式与红队检查**：全部 10 个涉及包（`@yuki/{native,host,reposcan,remote,runtimes,machine-library,browser-engine,relay-core,relay,relay-cloudflare}`）`typecheck`、`git diff --check f285f231..HEAD`、`pnpm exec dprint check`、`pnpm lint:changed`（85 变更文件，0 新增诊断）以及 499,081 次基线差分 Fuzz 与全部 5 项 P0/P1 复现冒烟检查全部通过。

#### 留待 CI / 平台环境验证的项

- GitHub Actions `Commit gate`（`.github/workflows/check.yml`）4 分片全量 `pnpm test` 与 `pnpm test:client`；
- `.github/workflows/blood.yml` 在 macOS Intel 与 Windows 运行器上的平台测试（含 2 项本机跳过的 `win32` 用例）；
- 真实 Cloudflare `wrangler dev` 联调环境（本机已通过解包 Worker Wasm + `WorkerSocket` 单元测试覆盖）；
- 真实 OpenSSH 实验环境（`YUKI_SSH_LAB` 实机/容器回归）。

### 5. 供评审人讨论的下一步开放议题

1. **薄边界模块取舍**：`tasks.blood`、`artifact_layout.blood`、`ssh_lexer.blood` 与 `yuki_mem_estimate_tokens` 已通过语义等价与安全加固，但它们在 `core.gen.mjs` 中占用了相应字节预算且调用频次/热路径收益明显低于 U3 批量汇总、G2 比较目标、M2 候选排序、MCP 帧扫描与 Aria LCS。评审时可决定是否全部保留在 Blood，或将其中收益偏薄的几项回撤至纯 TS 以进一步压小 `core.gen.mjs`。
2. **PR 拆分合入策略**：当前 PR #456 已汇总全部 12 项（109 文件）。若为降低单次审查与回滚半径，建议按领域拆成 4 至 5 个独立小 PR 顺序合入 `main`（例如：① `U1–U3` 用量解耦与批量汇总；② `MCP + Aria` 帧扫描与行差异；③ `G` 工作区比较与 worktree 基线；④ `M` 记忆预检排序；⑤ `Relay` 加固 + `T/H/Artifacts` 或按评审意见裁剪）。
3. **后续深度迁移与回放测试体积**：是否继续向 `memory-log/terms.ts`（Unicode/CJK 切分）与 `ssh/config.ts`（`Include`/`ssh -G` 纯解析）下钻 Blood，以及 Stage S1 新增的约 2,682 行会话折叠回放测试是完整保留作为长期防回归网，还是精简抽取核心黄金用例。
