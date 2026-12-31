# Yuki 服务端 Blood 迁移手册

**Blood Host 运行服务端。Yuki 用 Blood 实现 ACP Client 和 Lody 扩展协议，直接复用 LodyAI 的厂商 Adapter。`@botiverse/oar` 已在 Wave 9 移除。** 接手新一轮开发时，先读[Wave 13–15 任务和验收](#waves-13-15)，按 [T01 共享契约](#w13-00)核对本轮接口，再查[第三阶段分工](#native-parallel)。验收以生产入口、状态归属、旧实现退出和功能等价为准。第二阶段的 Wasm 规则和回放用例作为已有基础。

**所有步骤以现有的 `blood-migration-guide` 为开发和集成分支。** 该分支已同步 #455–#459。开工时由 T01 按 N0 核验并发布实际开发基线 SHA。可直接在该分支开发，也可从这个 SHA 切出[临时 worktree](#native-branch) 并行开发。每项完成后都合回 `blood-migration-guide`，不单独向 `main` 交付。

- [第三阶段 · 将 Yuki 服务端迁移到 Blood（N0–N7）](#native-server)
- [Wave 13–15 · 补齐执行链路、实机验收与切换默认入口](#waves-13-15)
- [W13-00 · T01 共享契约、分工与合入次序](#w13-00)
- [后续待办 · Windows 原生 Blood Host](#windows-native-host)
- [N2 · Blood ACP Client、Lody 扩展与 Adapter 接入](#native-acp)
- [13 个任务与联合验收](#native-parallel) · [按任务生成文件清单](#native-files)
- [分支与临时 worktree](#native-branch) · [单项任务提示词](#native-prompt)
- [第二阶段执行计划 P0 到 P6](#roadmap)
- [第二阶段 P0 到 P6 开发提示词](#phase-two)
- [MCP 和 Skills 管理计划与兼容性验收](#machine-library)
- [MCP 和 Skills 开发提示词](#library-prompt)
- [划清模块职责和依赖方向](#architecture)
- [第一阶段清单与测试入口](#plan)
- [安装并验证工具链](#setup)
- [从 Blood 源码到 Node 调用](#example)
- [把规则接入 Yuki](#integration)
- [验证、删旧代码与交接](#delivery)
- [上一轮实施进度与评估记录（PR #456）](#progress)
- [第二轮实施进度与评估记录（PR #458 · P0–P6）](#progress-phase-two)

<a id="native-server"></a>

## 第三阶段 · 将 Yuki 服务端迁移到 Blood

**目标架构**。Blood 负责启动、客户端连接、存储、会话、任务、远端执行和恢复。仅使用 ACP Agent 时，关闭 Yuki 的 Node Host 仍能聊天、执行工具和任务、重启续聊。JS 插件可按需使用独立进程，插件进程退出不能中断其他会话。外部 Agent 自身的运行时与 Yuki 的服务端分开核算。

**进度快照 · 2026-12-31 · 远端 Blood 统一收口**。SSH 远端执行已全面切换至原生 Blood `yuki-server remote-daemon`（含 `--stdio-bridge`）与跨平台 `remote-bins/<triple>/yuki-server` 分发，旧版 `apps/remote/`、`scripts/remote.mjs` 与 `.TwoFileJs`（`yuki-remote.cjs`）已彻底移除；跨平台共享测试已迁至 `packages/remote-protocol/test/protocol.test.ts`、`packages/reposcan/test/workspace-image.test.ts`、`packages/native/test/sysmon.test.ts` 与 `apps/host/test/blood-remote-stdio-bridge.test.ts`；3 个内置 JS 插件（`code-review`、`generative-ui`、`market-watch`）继续运行在按需隔离的 `blood-plugin-host.ts --worker` 中。首批 macOS、Linux 真机切换条件见 [Wave 14](#wave-14)。

**Wave 9 复审**（[复盘 196](../postmortem/196-leader-driver-retired.md)）。Linux x64 和 Apple Silicon 在存在可执行的 `yuki-server` 时自动选择 Blood Broker。本机 Codex、Claude 的受限启动使用内置 `leader-acp`，复用 [Leader 权限策略](../packages/runtimes/src/leader.ts)。两文件 SSH 部署由 Node 守护进程直接托管 Claude 和受限 Codex，见[复盘 197](../postmortem/197-ssh-cli-session.md)。已撤销 `YUKI_RUNTIME_ADAPTERS=oar`。验收时分开记录注册、启动、首轮、重连，不能从注册表的 17/16 项推断可用性。

- **Linux x64 已验证的入口**：
  - **N0–N1**：Linux x64 `LocalDaemon` 默认选用 Blood `yuki-server broker`（`ece59c47`），已补齐并发 ACP `session.start` 与 `N=1/20/100` 配对基准（`f99ad500`、[运行基线](blood-n0-baseline.md)）、版本代次隔离及握手超时回收测试（[blood-broker-n1.test.ts](../apps/host/test/blood-broker-n1.test.ts)、[blood-cutover-default-n3.test.ts](../apps/host/test/blood-cutover-default-n3.test.ts)）。
  - **N2（Wave 9 完成 OAR 全仓退场）**：正式 `startHost()` 已将 Lody 厂商 Adapter（`codex`、`claude`）、Tier-1 原生 ACP CLI（`opencode`、`antigravity`、`grok`、`vibe`、`codebuddy`、`devin`、`kimi`）及 `acp` / `acp.<slug>` 路由到 Blood ACP Client + Lody 扩展（`52edc06c`、`778b15cf`，见[blood-oar-exit-n2.test.ts](../apps/host/test/blood-oar-exit-n2.test.ts) 与[OAR 退场台账](blood-oar-exit-ledger.md)）。Wave 9 已彻底删除 `apps/remote/src/daemon/oar-adapter.ts`、`packages/runtimes/src/oar-boundary.ts`、Blood Broker 过渡 OAR 分支、`patches/@botiverse__oar@0.159.1.patch` 及 `pnpm-workspace.yaml` / `pnpm-lock.yaml` 中的全部 `@botiverse/oar` 记录（全仓代码、测试、脚本、配置与锁文件 **0** 处依赖/引用）；缺依赖或旧 `"oar"` 协议均失败关闭。
  - **N3**：完成正式 Host 会话语义对照、6 行故障注入矩阵、任务审批重启恢复与 `sessions/blood/*` 拆分（`27544391`、`8838aaeb`，见[blood-n3-parity.test.ts](../apps/host/test/blood-n3-parity.test.ts)、[blood-cp1-formal-host.test.ts](../apps/host/test/blood-cp1-formal-host.test.ts)）。
  - **N4–N6**：Linux x64 Host 生产装配已接入 `yuki-server` 的 `tasks-serve`、`workspace-serve`、`pty-serve`、`memory-serve`、`library-serve`、`remote-daemon`（含 SSH 原子部署）及按需隔离的 `blood-plugin-host.ts`（见[blood-n4-n5-prod-wire.test.ts](../apps/host/test/blood-n4-n5-prod-wire.test.ts)、[blood-n5-remote-ssh.test.ts](../apps/host/test/blood-n5-remote-ssh.test.ts)、[blood-n6-prod-wire.test.ts](../apps/host/test/blood-n6-prod-wire.test.ts)、[blood-terminal-n5.test.ts](../apps/host/test/blood-terminal-n5.test.ts)、[blood-memory-n5.test.ts](../apps/host/test/blood-memory-n5.test.ts)、[blood-schedules-t12.test.ts](../apps/host/test/blood-schedules-t12.test.ts)、[blood-cross-path-e2e.test.ts](../apps/host/test/blood-cross-path-e2e.test.ts)）。
  - **N7（Wave 11–12）**。独立 Host 实现 27 个领域模块，注册 292 个静态操作和 32 类常规状态目标，含 19 项首屏、5 项按需静态和 8 类动态目标。见[协议对齐矩阵](blood-n7-parity-matrix.md)、[执行回归](../postmortem/212-host-turn-dispatch.md)和[收尾任务](#waves-13-15)。接口注册和类型检查只证明协议覆盖，实际执行与平台发布分别验收。
- **尚未完成 / 尚未真机验证的边界**：
  - 默认主机入口与旧 Node Host 回滚路径**按计划继续保留**（`YUKI_HOST_BACKEND` 默认仍为 `node`，未删除旧 Node Host 代码）：按 Wave 14 的实机结果逐平台切换，仍有用户依赖的入口继续保留。
  - 真实在线厂商 CLI、真实远端 OpenSSH 机器（`YUKI_SSH_LAB`）、真实手机 Relay 配对、macOS Apple Silicon / Intel Mac / Linux arm64 / Windows 原生编译与签名/公证/升级包均**未实测**。**首批跨平台与全量切主联合验收尚未通过。**

**验证独立主机**。先用 `node scripts/native.mjs server:build` 构建本机二进制，再用私有临时数据目录启动。以下命令适用于 macOS 和 Linux 的源码检出。

```sh
YUKI_HOST_BACKEND=blood pnpm --filter @yuki/host serve --data-dir "$(mktemp -d)" --port 0
```

用输出的地址请求 `/version`，确认 `engine` 为 `blood`。CLI 在加载 Node Host 前把进程交给原生服务，已完整支持 `--host`、`--web-dir`、`--token-file`、`--allow-origin`、`--worktrees-dir`、`--relay`、`--relay-join-secret`、`--devbox`、`--checkout` 与 `--dev`。当前独立 Host 的[执行入口](../native/server/host_api.blood)需要显式指定 ACP 命令。测试可设置 `YUKI_ACP_COMMAND` 和按空白分隔的 `YUKI_ACP_ARGS`。这条路径只验证已指定命令时的执行。W13-02 还要验证两个变量都未设置的首次启动。默认仍启动 Node Host。

勾选只表示该条所列范围有证据。第一、二阶段的 Wasm 成果与第三阶段原生接管分别记录。

先按[任务表](#native-parallel)分配负责人，再用[单项任务提示词](#native-prompt)交接。T01–T13 是可以并行推进的工作，N0–N7 是原生服务端的验收阶段。第二阶段的 [P0–P6](#roadmap) 仅用于追溯已有 Wasm 行为。

[原 N0 契约](blood-n0-contracts.md)的 B.1 双后端、CP1 双驱动对照和 N7 保留 OAR 适配进程描述的是旧计划。后续执行以下 [N2](#native-acp) 和 N7 退出条件。OAR 已在 Wave 9 退场。T02 负责执行和协议转换，T03 只依赖规范化的驱动事件。

### 最终运行结构

```text
nsh 客户端 → 现有直连 / Relay → Blood Host
                                ├─ 客户端协议、身份与授权、项目、设置、存储
                                ├─ 会话、任务、调度、工具、用量、记忆
                                ├─ Git、工作区、终端、机器管理、资源库
                                └─ 同一套执行接口
                                    ├─ 本机 Blood Broker
                                    └─ SSH → 远端 Blood daemon

本机或远端执行端 → Blood ACP Client（标准 ACP + 按需协商的 Lody 扩展）
                    ├─ stdio → 原生支持 ACP 的 Agent
                    ├─ stdio → acp-extension-codex → Codex App Server
                    └─ stdio → acp-extension-claude → Claude Agent SDK
插件调用 → 独立 JS 插件宿主（按需启动）
```

- **必须退出主路径的旧代码**包括 OAR 驱动和适配进程、Node Host 的业务装配、运行状态机、重试与恢复决策、结算、持久化和远端调度。一个 Node 服务若仍在接收全部请求、维护会话或控制任务，整个服务端就尚未迁完。
- **明确保留的边界**包括 nsh 客户端、外部 Agent 的协议入口、JS 插件宿主、成熟的 TLS 与密码库。Cloudflare Worker 继续遵循平台约束，独立 Relay 与 Worker 的公共行为须保持一致。浏览器内部实现按此前决定延期，保留既有调用能力。任何新增例外都要点名具体调用方及保留原因。
- **平台策略**以 Linux glibc x64、macOS Apple Silicon 为首批真机目标。Linux arm64、Intel Mac、musl、Windows 分列证据。Windows 不阻塞前两端试点，未验证的平台继续使用已发布的稳定路径。不得删除仍有平台依赖的入口，也不得把平台例外写成全平台完成。
- **架构选择**以独立原生可执行程序为主。现有 Blood 规则优先复用源码。保留有实际使用者的 Wasm 产物，不为每个新功能增加 Node → Wasm 转发层。动态库只用于有实测收益的局部调用。动态库能链接不代表服务端能启动、恢复或通过签名验收。

### 全服务端的范围

按 [#459 合入后的主线 `ce8eb4f5`](https://github.com/zzy7517/Yuki/tree/ce8eb4f512a813f3293e9f557cf7455176531855) 清点下面 13 个目录的 `src/**/*.ts`（含直属文件，排除 `.d.ts`），共 **622 个文件、207,325 行**。这是要核对的范围，包含保留项，不是承诺删除的行数。首批会话链路的 54 个文件已包含其中。另查 `.mjs`、SQL 迁移、生成入口、脚本、安装包、CI 和目录外调用方，不能用这张表代替依赖检查。

| 路径                                                                                    | 文件 | TS 行数 | 最终交付                                         |
| --------------------------------------------------------------------------------------- | ---: | ------: | ------------------------------------------------ |
| `apps/host`                                                                             |  410 | 149,742 | Blood 接管产品入口与各业务模块，旧主机退出启动链 |
| `apps/remote`                                                                           |   53 |  12,090 | 远端独立执行、SSH 断开续跑、升级接回             |
| `packages/host-core`、`packages/places`                                                 |   21 |   3,304 | 事务、存储、错误、路径与机器定位                 |
| `packages/runtimes`、`packages/remote-protocol`                                         |   31 |  10,207 | Blood 选择运行时，协商 ACP 能力                  |
| `packages/reposcan`                                                                     |   52 |  14,738 | 仓库、工作树、索引、变更与清理                   |
| `packages/machine-library`、`packages/mcp-bridge`                                       |   37 |  13,340 | MCP、Skills、工具桥和资源归属                    |
| `apps/relay`、`apps/relay-cloudflare`、`packages/relay-core`、`packages/relay-contract` |   18 |   3,904 | 单独核对中继部署、协议与 Worker 保留项           |

<a id="native-parallel"></a>

### 13 个并行任务怎么分

**T01–T13 表示谁负责，N0–N7 表示要验收什么。** 一个任务可以跨几个验收阶段。每项指定一名负责人，一人可以兼任多项。任务数不决定进程数，也不要求同时启动 13 个开发者。

划分依据是哪些状态必须一起改变，哪些失败能独立恢复。会话提交与用量入账共用一次事务，交给 T03，计价算法仍是独立模块。蜂群由任务模型驱动，归 T04。定时触发有自己的远端核实规则，Relay 有独立部署和连接生命周期，插件与工件有各自的资源回收要求，因此这三项分别交付。每项内部仍按职责拆文件。

每个基线文件只计入一个任务。最后一列列出首个验收场景和可复用的测试入口，测试名相对 `apps/host/test/`，省略 `.test.ts`。负责人要补足该业务涉及的远端、包级与端到端测试。

| 任务              | 文件 | 拥有的状态与交付范围                                                                            | 首个验收场景与测试入口                                                                                     |
| ----------------- | ---: | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| T01 主机与存储    |   55 | 进程、Broker 装配、鉴权、协议、数据库连接与迁移、构建发布。只提供事务能力，业务表由所属模块定义 | 并发启动只能有一个所有者，升级时旧会话可排空。`local-daemon`                                               |
| T02 Agent Runtime |   45 | Blood ACP Client、Lody 扩展、Adapter 进程与取消回执、账号、安装、订阅读数、OAR 退场             | 同一会话只启动一个驱动，换账号不串用凭据。`runtime-bindings`                                               |
| T03 会话与记账    |   56 | 轮次、队列、子会话、事件折叠、游标、转录、请求与用量。记账模块仅消费显式增量                    | 回滚不前移游标，确认丢失不重复入账。`session-resilience`、`usage-transactions`                             |
| T04 任务与蜂群    |   99 | 任务依赖、派发、工作区使用权、人工答复、蜂群协作与结算                                          | 依赖变化时阻止过期派发，并发清理与结算只生效一次。`task-invariants`、`swarms-integration`                  |
| T05 项目与工作区  |   85 | 项目目录、仓库、Git、索引、Worktree、LayerFS 和磁盘操作                                         | 清理期间重新认领目录，旧请求不能删文件。`workspace-comparison`、`layerfs-slot-reclaim`                     |
| T06 机器与 SSH    |   26 | 机器身份、连接代次、OpenSSH、部署、重连与远端传输                                               | 旧回调不能接管新连接，断连不取消远端任务。`ssh-connection-policy`                                          |
| T07 终端与监控    |   13 | PTY、终端进程组、输入输出、尺寸、资源采样与 PID 归属                                            | 改尺寸、取消、回收后台进程，PID 复用不计入原会话。`native-pty` 和 `apps/remote/test/native-sysmon.test.ts` |
| T08 记忆          |   29 | 授权范围内的日志、索引、整理进度、召回与预算                                                    | 重放不重复索引，跨项目不泄露。`memory-log-cursors`、`memory-log-plugin`                                    |
| T09 机器资源库    |   41 | 按机器管理 MCP、Skills、原生配置归属、工具桥与调用去重。执行 [L0–L3](#machine-library)          | 切换目录后不能覆盖同名资源，撤回失败可重试。`mcp-found`、`skills-library`                                  |
| T10 聊天与渠道    |   72 | 参与者、话题、草稿、消息路由、协作、渠道收发与通知                                              | 两条聊天争用同一智能体时输入不串线，重连不重复投递。`conversation-concurrency`、`channels-session`         |
| T11 配对与中继    |   26 | Devbox 配对、设备授权、Relay 生命周期和 Worker 兼容                                             | 邀请过期被拒，Mac 离线时独立 Devbox Host 仍可接入。`relay-e2e`，另列真实手机验证                           |
| T12 定时计划      |   21 | 触发、归属、暂停、删除、补偿与远端执行核实                                                      | 远端不可核实时拒绝变更，恢复后不重复触发。`schedules` 和 `apps/remote/test/schedules.test.ts`              |
| T13 扩展与工件    |   44 | 插件注册与释放、工件版本、附件和访问权限。插件与工件分别存储                                    | 卸载后无残留订阅，旧工件版本仍可读。`plugin-lifetime`、`artifacts`                                         |

#### 哪些决定不能由两个模块同时做

| 交界处                         | 谁发起，谁决定                                                                                   | 必须保留的约束                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| 聊天、任务、计划 → 会话 → 驱动 | T10、T04、T12 只提交输入和运行标识。T03 管理一轮执行，T02 只执行驱动命令和返回事件               | 运行结果通过明确的回执返回。T03 不回调任务调度器或改任务表，T02 不决定是否重开一轮                             |
| 会话 → 存储 → 记忆             | T01 提供事务，T03 提交转录、请求、用量和游标。T08 从已提交位置读取授权增量                       | 事务回滚不能触发索引。T08 自己保存进度，不写会话游标。按提交位置补读遗漏通知                                   |
| 任务 → 工作区 → 机器           | T04 判断任务能否清理，独占任务锁。T05 复核目录、占用与保留项，T06 在目标机器执行                 | 任一身份或代次变化都中止旧操作。`tasks/cleanup.ts` 与 `tasks/layerfs-reclaim.ts` 由 T04 拆出执行接口，T05 实现 |
| SSH、终端与中继                | T06 提供当前机器和连接代次，T07 管理终端与采样，T11 管理配对与中继。T03 决定从哪条已提交事件接回 | 机器在线不等于会话可恢复。SSH 断开与取消任务分开处理，旧代不得释放新实例                                       |
| 工具与插件                     | T01 验证身份与授权，T03 关联审批，T09 解析资源并管理工具桥，T13 注册和撤回插件能力               | 同一调用 ID 不重复执行，迟到审批不能跨轮生效。运行时凭据留在 T02 或原授权服务                                  |
| 项目和账号变更                 | T05、T02 通过已注入的核实接口获取 T12 对远端计划的结论。T12 只消费执行方报告的在途事实           | 不能在线核实时拒绝相关变更。遵守 [ADR 0013](adr/0013-remote-schedule-changes.md)，避免相互导入内部实现         |

优先复用 [MachineWork](../apps/host/src/machine-work.ts)、[远端协议](../packages/remote-protocol/src/index.ts)和[资源库](../packages/machine-library/src/index.ts)的字段。T01 维护公共入口、协议、数据库迁移注册、根构建、CI 和生成产物。各模块自行交付领域实现、迁移脚本与契约测试。一次升级中断后，原库仍须可读，新旧进程不能同时写入。

**依赖检查**。公共接口只交换稳定标识、授权后的事实、动作和结果。禁止跨模块写表、导入私有实现或共享可写缓存。跨模块查询走所属模块的公开读接口。需要回执时由装配入口连接调用方和实现。每项补一条可独立运行的边界测试，证明依赖可以替换、被替换的旧入口不再可达。T01 负责汇总依赖图和循环检查，不承接其他模块的业务分支。

#### 按业务路径联调

- [x] **共同起点 N0**。见[契约与文件台账](blood-n0-contracts.md)、[运行基线](blood-n0-baseline.md)及[原生工程](../native/server/README.md)。T01 发布同一分支上的基线 SHA、最小可执行入口、公共契约、构建与测试命令。
- [ ] 其余任务分别盘点现有调用链、固定基线行为并提交输入、输出及拒绝样本。共享接口变更先交兼容定义和反例，明确哪个任务提供、哪些任务消费。
- [x] **第一组联调**。T01、T02、T03、T10 跑通本地聊天与工具审批。见[正式 Host 联调](../apps/host/test/blood-cp1-formal-host.test.ts)，Agent 使用离线夹具。
- [ ] T04、T05、T06、T07 跑通机器选取、工作区创建、终端和清理。T08、T09、T11、T12、T13 分别用已提交事件、隔离配置、模拟设备、可控时钟和测试插件并行开发。无需等会话主流程全部完成。
- [ ] **交叉联调**。从 T11 接入独立 Host，分别发起 T04 的远端任务和 T12 的计划，T03 通过 T02 启动 Agent，T09 提供工具，T13 记录工件。断开 SSH、重启 Host、接回后核对 T10 只投递一次、T08 只索引已提交结果、T07 归属正确、T05 不误删运行中目录。另测无 T11 的直接 SSH 路径。
- [ ] **N7 切换**。每项交付时在隔离环境禁用旧入口，沿真实调用方重跑共用夹具，标出替身测试和真实集成结果。全部对照[统一验收](#native-acceptance)，由 T01 汇总已删符号、保留依赖、平台证据与回滚记录。只用替身跑通的路径仍标为未集成。

<a id="native-files"></a>

#### 按任务生成文件清单

在 `blood-migration-guide` 或由它切出的临时 worktree 根目录用 Bash 运行。默认读取当前已提交代码，用 `BASE=ce8eb4f5` 可复查上表。输出为任务编号与路径，以制表符分隔。`h/`、`r/` 分别表示 Host 和 Remote 的 `src/`。先匹配具体文件，再匹配目录。

```bash
set -euo pipefail
base=${BASE:-HEAD}
git ls-tree -r --name-only "$base" -- \
  apps/{host,remote,relay,relay-cloudflare}/src \
  packages/{host-core,places,runtimes,remote-protocol,reposcan,machine-library,mcp-bridge,relay-core,relay-contract}/src |
while IFS= read -r file; do
  case "$file" in *.d.ts) continue ;; *.ts) ;; *) continue ;; esac
  key=${file/apps\/host\/src\//h/}
  key=${key/apps\/remote\/src\//r/}
  case "$key" in
    */browser*.ts) id=DEFER ;;
    r/daemon/daemon-monitor.ts) id=T07 ;;
    h/local-daemon/*|h/pipe/*|h/upgrade/*|h/access.ts|h/announce.ts|h/db.ts|h/host.ts|h/http.ts|h/main.ts|\
      h/product*.ts|h/redact.ts|h/settings.ts|h/work-in-flight.ts|packages/host-core/*|\
      packages/remote-protocol/*|r/index.ts|r/main.ts|r/run.ts|r/self.ts|r/daemon/daemon*.ts|r/daemon/errors.ts|\
      r/daemon/rpc.ts|r/daemon/writer.ts|r/daemon/service*.ts) id=T01 ;;
    h/subscription/*|h/agent*.ts|h/runtime-*.ts|h/rust-*.ts|packages/runtimes/*|r/login-env.ts|\
      r/rust-*.ts|r/daemon/oar-adapter.ts|r/daemon/rust-*.ts|r/daemon/permissions.ts|r/daemon/session-capabilities.ts|\
      r/daemon/session-environment.ts|r/daemon/session-options.ts|r/daemon/session-start.ts) id=T02 ;;
    h/sessions/*|h/usage/*|h/ssh/session-*.ts|r/daemon/session-*.ts|r/daemon/records.ts) id=T03 ;;
    h/tasks/*|h/swarms/*) id=T04 ;;
    h/project*.ts|h/git*.ts|h/layerfs-*.ts|h/place*.ts|packages/places/*|packages/reposcan/*|\
      r/daemon/work*-rpc.ts) id=T05 ;;
    h/ssh/machine-resources.ts|h/terminal/*|h/host-resources.ts|h/machine-resources.ts|\
      r/monitor/*) id=T07 ;;
    h/ssh/mcp-bridge.ts|h/mcp/*|packages/machine-library/*|packages/mcp-bridge/*|r/mcp-shim.ts|\
      r/daemon/mcp-bridges.ts) id=T09 ;;
    h/ssh/*|h/machine*.ts|r/relay*.ts|r/daemon/machine-rpc.ts) id=T06 ;;
    h/memory/*|h/plugins/memory-log/*) id=T08 ;;
    h/conversations/*|h/channels/*|h/collab/*|h/prompts.ts|h/reply-style.ts) id=T10 ;;
    h/devbox/*|h/relay/*|apps/relay*/*|packages/relay-*/*) id=T11 ;;
    h/schedules/*|r/daemon/schedule*.ts) id=T12 ;;
    h/artifacts/*|h/attachments.ts|h/media-header.ts|h/plugins/*|r/daemon/artifacts.ts) id=T13 ;;
    *) id=UNASSIGNED ;;
  esac
  printf '%s\t%s\n' "$id" "$file"
done
```

在 `ce8eb4f5` 上分到 13 项的有 **612 个文件**，另有 **10 个浏览器入口标为 DEFER**。手动复核混合文件内的浏览器职责，延期项只要求已有接口保持兼容。出现 `UNASSIGNED` 时先补负责人。开工时按真实基线重算并登记新增文件、测试和跨目录调用方。一个源文件只指定一位提交者，增加协作方不改变这一点。

`cd3e2e47` 复查共 624 个文件。新增的 `sessions/blood-engine.ts` 归 T03，`daemon/oar-adapter.ts` 归 T02 并列入删除清单。原 54 个首批文件都仍在，12 个发生变化。逐项核对旧符号及其调用者，不能按文件数计算完成率。

### 首批 N0–N3 · 直接接管会话执行

用户从 Yuki 发起普通聊天或任务，Agent 接收输入、执行经授权的工具、持续输出。主机断开再接入后，从已提交的位置继续读，最终只有一份转录和账单。**只完成原生编译、接通 ACP、迁移几个判断或增加测试，均不算完成第一批。**

按[分支约定](#native-branch)核对并记录 T01 发布的基线 SHA，先读[会话设计](subsystems/sessions.md)、[任务与单聊共用执行流程](adr/0002-task-conversations.md)、[运行中插话](adr/0001-default-steer-while-running.md)、[原 OAR 能力对照](oar-coverage.md)和[本机与 SSH 会话](subsystems/ssh-hosts.md)。[工具链与仓库规范](#setup)继续适用。开工时将新增、改名和删除的文件列入差异。

**N0–N3 首批清单共 54 个生产 TS 文件，18,400 行。** 前六行覆盖 `apps/host/src/sessions/` 全部 43 个文件，省略 `.ts`。后两行覆盖本地代理和执行端的会话路径。行数含注释和空行，用于防止漏项。列出的文件要逐一审阅，协议声明、SDK 调用等保留项须说明理由。

T01 负责 2 个本地代理文件。T02 负责执行端的 `session-capabilities`、`session-environment`、`session-options` 和 `session-start`。T03 负责另外 48 个文件，包含会话目录内的驱动调用方。接口两侧各自提交，T02 不写会话状态。

| 职责         | 文件                                                                                                                                                                                  |  行数 | 交付时谁负责                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----: | ----------------------------------------------------------------------- |
| 运行与恢复   | `index`、`session-state`、`lifecycle`、`connections`、`opening`、`owner`、`live`、`turns`、`controls`、`retirement`、`recovery`、`rejoin`、`interrupted-turn-continuation`、`failure` | 5,653 | Blood 决定启动、排队、取消、结束、替换与恢复，TS 不再持有第二份活动轮次 |
| 事件与提交   | `fold`、`prompt-events`、`tool-content`、`structured`、`accounting`、`store`、`record`、`spoke-in`                                                                                    | 2,582 | Blood 生成转录和记账增量，单个事务提交方写入                            |
| 子会话       | `children`、`native-child-steps`、`native-child-store`、`native-children`、`session-native-children`                                                                                  | 2,712 | Blood 管理父子关系、后台续跑与恢复                                      |
| 上下文与命令 | `context-report`、`context-sources`、`context`、`contexts`、`model-id`、`session-profile`、`commands`、`title`                                                                        | 1,934 | Blood 负责选择、作用域和失效规则，宿主提供授权后的事实                  |
| 运行时与工具 | `launch`、`runtime-host`、`session-host`、`session-runtimes`、`tool-servers`、`voyage`                                                                                                | 1,343 | Blood 选择能力与生命周期，T02 用 Blood ACP 驱动，凭据和工具按授权提供   |
| 展示与订阅   | `views`、`wire`                                                                                                                                                                       |   941 | TS 保持原有客户端契约，只投影已确认的状态                               |
| 本地代理     | `apps/host/src/local-daemon/{index,broker-main}.ts`                                                                                                                                   | 1,166 | 宿主管理拉起、版本选择与旧代排空，Blood 管理接管的会话                  |
| 执行端       | `apps/remote/src/daemon/session-*.ts` 和 `records.ts`                                                                                                                                 | 2,069 | 验证会话协议及重放，原远端继续服务未切换的机器                          |

清单之外还要追到[运行时注册](../packages/runtimes/src/offer.ts)、[SSH 镜像](../apps/host/src/ssh/session-mirror.ts)、聊天、任务、工具和用量的实际调用方。下面的命令直接从 Git 对象读取行数，修改 `base` 可以重算，不会切换工作树。

```bash
base=ce8eb4f5
git ls-tree -r --name-only "$base" -- apps/host/src/{sessions,local-daemon} apps/remote/src/daemon |
  grep -E '^apps/(host/src/(sessions|local-daemon)/.*|remote/src/daemon/(session-[^/]+|records))\.ts$' |
  while IFS= read -r file; do
    printf '%s\t%s\n' "$(git show "$base:$file" | awk 'END {print NR}')" "$file"
  done | awk '{print; lines += $1} END {print NR, "files,", lines, "lines"}'
```

- [x] 已在[首批 54 文件台账](blood-n0-contracts.md)中逐项列出 `旧入口 → 现有生产调用方 → 新入口 → 状态写入方 → 准备删除的符号 → 对照用例`。混合文件按职责拆行。先标明计划保留的 SDK、协议或 I/O 边界，不能在收尾时把未做的业务逻辑改称适配层。
- [ ] 验收时每项标为「已删除并切换」「保留边界，附理由」「仍由旧实现执行」。附上实际路径、提交和测试。**存在未归类文件或目标范围内仍执行的旧业务分支，就写部分完成**。不支持的平台单列，不能据此宣称全平台迁完。
- [ ] 分列生产 TS、JS 适配、Blood 业务、声明、生成文件、测试、文档的增删，列出仍在执行的旧入口和重复状态。若删了原函数却把相同判断搬到另一个 TS 文件，仍计为未迁。不能用新增行数或测试数量替代调用证据。

### 首批过渡期间的状态归属

第一批保持现有 Host 的客户端入口和事务边界，N7 再切换主进程。现有 [LocalDaemon](../apps/host/src/local-daemon/index.ts) 与[远端 daemon](../apps/remote/src/daemon/daemon.ts) 已经能在 Host 断开后继续运行。先从现有本机 Broker 接口接入，按会话绑定执行者，不为每个会话额外启动一套服务端。过渡期已有 OAR 适配器仅供未切换的运行时与行为对照使用。每个运行时通过 ACP 验收后删除对应的 OAR 分支。运行时进程必须能活过 Host 断开。先保持现有 SSH 两文件部署与客户端 [hello 协商](adr/0012-client-protocol.md)。

| 问题                               | 唯一负责方                                                       | 其他模块能做什么                                                    |
| ---------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------- |
| 一轮是否在运行，下一个输入能否发送 | Blood Session                                                    | Task 发起或取消运行，运行时报告回执，UI 读取投影                    |
| 哪些工具可用，用户是否批准         | 现有 Host 授权服务                                               | Blood 关联请求与答复。无权、超时、代次不符均不得执行                |
| 哪些消息和费用已提交               | 现有 [SessionStore](../apps/host/src/sessions/store.ts) 的事务   | Blood 保留未确认批次，收到提交结果后释放。传输层 ACK 不代表事务完成 |
| 哪段执行记录仍可重放               | 执行端的[记录缓冲区与日志](../apps/remote/src/daemon/records.ts) | 消费者带游标请求续读。缺口必须显式报告，不能凭空补齐                |
| 哪个任务可开始或结算               | N4 前由现有 Task 负责                                            | Session 只返回运行结果，不直接读写任务表                            |

先让 Blood 在临时库验证 SQLite 能力。现有产品库保持一个事务入口，禁止两进程各写同一份转录。N7 由 Blood 接管产品库时，将同一事务内的转录、用量、请求账目与游标一起切换，并先验证旧库升级和降级。

### N0 · 建立原生工程和可重复基线

<a id="native-branch"></a>

#### 分支与临时 worktree

**Wave 13–15、N0–N7、T01–T13、T09 的 L0–L3，以及后续修复、联调和文档更新，都以 `blood-migration-guide` 为唯一集成分支。** 单人可以直接在该分支开发。多人并行时，每项从该分支已确认的提交创建独立临时分支和 worktree，避免多个工作树同时检出同一个分支。

**主线已同步。** `blood-migration-guide` 已包含 #455–#459。[主线提交 `ce8eb4f5`](https://github.com/zzy7517/Yuki/pull/459) 用于复查文件清单，[合并提交 `d626e135`](https://github.com/zzy7517/Yuki/commit/d626e135078aba9a0ccbfe5ab5b07728820499a8) 用于核验同步记录。后续任务使用 T01 发布的实际基线。

1. **确认基线**。T01 在 `blood-migration-guide` 工作树核对分支、未提交改动和远端进度。确认本地与远端提交一致、包含上述同步记录后，发布完整 SHA。检查失败时先核对分支与本地历史是否完整。同步完成只满足版本前提，N0 的工具链、原生入口、事务与恢复验证、性能测量仍须执行。

```bash
(
  set -eu
  git fetch origin blood-migration-guide
  git status -sb
  test "$(git branch --show-current)" = blood-migration-guide
  base=$(git rev-parse origin/blood-migration-guide)
  test "$(git rev-parse HEAD)" = "$base"
  git merge-base --is-ancestor d626e135 "$base"
  echo "开发基线 $base"
)
```

2. **按需建树**。以下示例在已同步的仓库根目录执行。将 `t05` 换成自己的任务编号，核对远端 SHA 与 T01 发布的基线一致。若集成分支已前进，先由 T01 确认新的起点。已有临时工作树先检查状态再复用，不覆盖已有分支或目录。

```bash
(
  set -eu
  git fetch origin blood-migration-guide
  git worktree list
  base=$(git rev-parse origin/blood-migration-guide)
  echo "远端基线 $base"
  git merge-base --is-ancestor d626e135 "$base"
  read -r -p '输入 T01 发布的完整基线 SHA ' expected
  test "$base" = "$expected"
  git worktree add --no-track -b blood-t05 ../yuki-blood-t05 "$base"
  git -C ../yuki-blood-t05 status -sb
)
```

3. **开发与同步**。仅在自己的任务目录提交和运行定向测试。交付前获取最新 `origin/blood-migration-guide` 并合入临时分支，解决冲突后重测。共享契约先由 T01 合入，使用方再同步。生成文件从合并后的源码重建。
4. **合回并清理**。临时分支的 PR 目标选 `blood-migration-guide`，也可由 T01 逐项本地合入该分支。合入后在集成分支重跑受影响的真实路径，记录结果与提交。禁止强推覆盖其他任务。确认改动已集成、工作树干净且没有遗漏的提交后，再移除自己的临时 worktree 和分支。整体验收通过后再统一评估向 `main` 发布。

按[安装与验证](#setup)使用仓库锁定的工具链，编译器升级单独评估。

下面用已有的 transport 包验证本机原生编译链。它的 `main` 只返回 0，通过只说明工具链工作。真正的服务程序建议放在 `native/server/`，用自己的 `package.blood`、主入口和测试，不把服务端 I/O 编进现有零导入 Wasm 包。

```bash
set -eu
work=$(mktemp -d)
cp -R native/transport "$work/probe"
(
  cd "$work/probe"
  blood check && blood lint && blood test &&
  blood build --release --emit exe -o "$work/probe-bin" &&
  "$work/probe-bin"
)
```

- [x] 在 Linux x64 用真实可执行程序在临时目录打开 SQLite，完成事务、回滚、重启重读和旧库升级失败测试。验证本地套接字、异步读写、计时器、子进程双向管道、取消和退出回收。逐项记录使用的系统库、FFI、链接参数和分发依赖。不得读写真实用户目录。
- [x] 按[原服务端基线](blood-n0-baseline.md)固定 Node、Blood、操作系统、架构、Agent 版本、夹具和基线 SHA。测量原服务端从启动到可接收请求、首条有效事件、并发运行和关闭后的资源。后面每阶段沿用同一组场景。
- [x] 按[并行分工](#native-parallel)确认文件和事务归属。
- [ ] 各任务保留基线回放和真实集成测试，T01 汇总公共契约与生成文件。

### N1 · 让 Yuki 真正连上 Blood 服务（T01、T03）

- [x] 对照 [本地 Broker](../apps/host/src/local-daemon/index.ts) 和 [执行协议](../packages/remote-protocol/src/index.ts) 接入启动、握手、能力、请求取消、事件、关闭。
- [x] 验证版本升级。沿用现有操作和错误语义。客户端连接版本、执行端能力协商、ACP 版本各自独立（见[blood-broker-n1.test.ts](../apps/host/test/blood-broker-n1.test.ts) 用例 7）。
- [x] 同一用户、同一兼容版本复用服务。在 Linux 限制本机套接字访问，拒绝不匹配的调用者。两个启动者竞争只能有一个取得所有权。
- [x] 旧代仍有会话或未读结果时先排空，绝不删另一个实例的目录。[并发与排空测试](../apps/host/test/blood-broker-n1.test.ts)复现[事故 094](../postmortem/094-daemon-startup-ownership.md)和[事故 099](../postmortem/099-local-daemon-lifetime.md)。
- [x] 验证 `session.start`、`session.control`、`session.attach` 与 `session.record` 的真实调用。限制帧大小、队列字节和未确认窗口，慢客户端不能拖住其他会话。
- [x] 启动失败不导致 Host 崩溃，会话发布失败时清理本次取得的资源。
- [x] 补齐握手超时后的资源回收测试，见[事故 095](../postmortem/095-daemon-session-publication.md)与[blood-broker-n1.test.ts](../apps/host/test/blood-broker-n1.test.ts) 用例 6。

**验收**。从 Yuki 现有调用方连接新进程，两个并发会话交错输出，断开其中一个读者、恢复、排空、退出。记录 PID、连接代次、事件序号和最后一条确认。仅用自写 CLI 调自写服务还不够。

<a id="native-acp"></a>

### N2 · 用 Blood 实现 ACP Client 和 Lody 扩展，复用厂商 Adapter（T02、T03）

T02 负责 ACP 握手、能力协商、进程、输入输出和错误。T03 负责轮次、队列、提交位置与恢复。每个会话只允许一个驱动。启动结果未知时不得切换后端重试。下面的勾选项限于各自标明的驱动或 Broker 测试。独立 Host 的自动安装、随包交付和交互回传按 [W13-01 至 W13-03](#waves-13-15) 验收。

#### 接入边界

- **标准 ACP Client（Blood）**。T02 在执行机器上启动选定的 ACP 入口，通过 stdin/stdout 双向交换 JSON-RPC，统一处理分帧、请求关联、流式通知、审批、取消和退出。原生 ACP Agent 可直接连接。没有 Lody 扩展时，标准会话照常工作。
- **Lody 扩展协议（Blood）**。按 [LodyAI/acp-extension-core](https://github.com/LodyAI/acp-extension-core/blob/main/README.zh.md) 实现客户端需要的能力协商、消息编解码和事件转换。优先使用标准 ACP 字段与方法，其次使用 `_meta.lody`，仅在契约规定时使用 `_lody/` 方法。扩展复用同一条 ACP 连接和请求表。Yuki 服务端无需加载上游 TypeScript Core。
- **厂商 Adapter（外部进程）**。Codex 和 Claude 直接使用上游 [acp-extension-codex](https://github.com/LodyAI/acp-extension-codex) 和 [acp-extension-claude](https://github.com/LodyAI/acp-extension-claude)。由 Adapter 启动厂商服务或调用 SDK，维护私有协议转换。Yuki 只依赖其 ACP 接口，不移植厂商 SDK，不另写一层 Node 转发服务。Adapter 自身可使用 Node 或独立可执行文件。
- **会话与记账（T03）**。T02 将协商结果和回执转换为 Yuki 的驱动能力与事件。T03 只消费这些事件，独占会话状态、恢复游标与用量账本。会话、任务和界面无须识别 `_lody/` 方法或按厂商名称判断能力。

#### 实施与兼容性验证

[Core 0.4.0 能力矩阵与复现步骤](acp-extensions.md)区分原版 Adapter 进程、模拟厂商 CLI、同帧差分和正式 Host 回归。范围重启用两个独立的上游累计器实例模拟。

- [x] 固定 [Core 0.4.0 参考提交](https://github.com/LodyAI/acp-extension-core/tree/9fc8d81d3bcda55a731d8ceea297b195f09b3109) 和各 Adapter 的实际版本。逐项记录扩展的声明方、版本、请求与回执、对应驱动事件和测试。用上游样例或脱敏录制帧做离线对照，升级时重放。
- [x] 先接通 Codex，再用 Claude 和纯标准 ACP Agent 验证同一客户端。分别测试双方支持、单方声明、无扩展和未知版本。按每项契约独立启用能力，未协商的扩展不发送。覆盖会话分叉、目标、压缩、额度和输入请求，按入口记录支持差异。
- [x] 子代理事件须双方声明 `subagentEvents`。用运行 ID 区分同一线程的不同执行，断流导致观测丢失时保留未知状态与输出不完整标记。列表、取消和读取输出各自协商。
- [x] 插话按协商的传输方式发送。用会话、轮次和 `steerId` 关联 `_lody/session/steer_applied`，区分请求已接收、实际注入和失败。换轮或重连后的迟到回执不得改变新一轮。见[驱动归属复盘](../postmortem/137-driver-turn-ownership.md)。
- [x] 用量按 `usageScopeId` 区分累计范围。`modelUsage` 已包含本次 `delta`，两者不能相加。向记账模块只交付一次增量，费用缺失保留未知。验证重复通知、重接和 Adapter 重启换范围，见[会话回放复盘](../postmortem/136-session-replay.md)。
- [ ] 分别在本机和 SSH 目标机核对 Adapter 命令、版本、运行依赖、凭据归属及退出回收。保留现有 SSH 两文件部署，单独验证远端 Adapter 的安装与发现。依赖缺失时报告具体缺项，不切回 OAR。

#### 标准 ACP 实现选型

Yuki 是 ACP 客户端，连接外部 Agent。优先评估 [phil65/acp-blood](https://github.com/phil65/acp-blood) 的协议类型、编解码和客户端，参考 [phil65/agentblood](https://github.com/phil65/agentblood) 的进程连接、工具更新和权限交互。只引入服务端需要的部分，界面与会话调度留在 Yuki。两者均为候选，尚未引入依赖。

- [ ] 对照现有 `native/server/acp_protocol.blood`、`acp_client.blood` 和 `acp_tests.blood`，列出可直接复用、需要修改和应删除的实现。选定上游后记录仓库、固定提交、许可证及署名要求、Blood 版本、本地补丁和同步方法。
- [ ] 先用同一组 stdio 录制帧和离线 Agent 对照两版。覆盖协商、分片、流式输出、审批、取消、进程退出与恢复。沿用 T02 的驱动接口，替换重叠的编解码和请求管理，删除旧实现，避免同时维护两套 ACP 状态机。

#### 现有路径与 OAR 退出条件

- [x] [Blood ACP 客户端](../native/server/acp_client.blood)与[协议实现](../native/server/acp_protocol.blood)已接入。用[离线进程](../native/server/acp_tests.blood)验证握手、分片、无效帧、乱序通知、审批归属和 stderr 限量脱敏。
- [x] 过渡期从[执行端](../apps/remote/src/daemon/session-options.ts)分离 OAR 适配器，验证账号与 Leader 权限、启动参数及接回身份。当前 Blood 路径会拒绝显式图片输入。
- [ ] 以[原运行时清单](oar-coverage.md)逐项记录可用的 ACP 命令、版本、认证、模型、图文、工具、审批、取消、子会话、用量和恢复。对其余缺少原生 ACP 入口的 Agent，优先复用已有 Lody Adapter，未覆盖时再评估独立 ACP 桥。保持账号隔离，未通过对照的运行时列明缺口，不静默降级或删除能力。
- [ ] 在隔离目录使用真实本地 ACP CLI 和模拟模型服务，按下方验收对照旧版本。核对流式输出、错误、进程退出、工具调用次数和恢复。无法离线验证的 CLI 单列。
- [x] 每个运行时切换后删除 OAR 注册、探测、启动、查询和类型引用。Wave 9 已彻底删除 `apps/remote/src/daemon/oar-adapter.ts`、`packages/runtimes/src/oar-boundary.ts`、Broker 的 OAR 分支、安装与打包脚本中的相关入口、`patches/@botiverse__oar@0.159.1.patch`，以及 Host、Client、Remote、`packages/runtimes` 等包的全部 `@botiverse/oar` 依赖与 `pnpm-lock.yaml` 记录（见[OAR 退场台账](blood-oar-exit-ledger.md)）。历史对照使用旧提交，当前测试、基准和 CI 均已脱离 OAR。

**验收**。在未安装 OAR 且禁用旧会话入口的环境，从已有聊天入口和任务入口各跑一轮。授权后工具只在临时目录生成一份文件，拒绝后文件不存在。中途取消后没有遗留进程或挂起审批。核对实际由哪个进程处理每一步，确认没有绕回旧的 TS 会话主流程。

### N3 · 迁移完整 Session，删除被替换的旧实现（T03 牵头）

- [x] [正式入口测试](../apps/host/test/blood-cp1-formal-host.test.ts)禁用旧会话路径后验证聊天、审批、拒绝、取消、任务以及等待审批时重启接回。
- [ ] 从 [Sessions](../apps/host/src/sessions/index.ts) 的所有调用方开始。由 Blood 管理实例、轮次、插话与排队、消息折叠、子会话、工具结果、上下文、用量、空闲回收与异常恢复。聊天和任务共用执行入口。命名会话、Leader 限制、账号切换、旧记录分页和后台子任务按现有行为对照。
- [ ] 明确持久会话 ID、运行时会话 ID、运行 ID、连接代次和事件序号的作用域。传输按批交付增量，保留流式显示和取消响应。禁止逐事件往返整份会话或在 JS 与 Blood 各维护一份可写状态。
- [x] [事务回归](../apps/host/test/blood-cp1-e2e.test.ts)验证终批回滚时冻结游标、补交原批次、确认丢失后去重。等待补交期间禁止后续输入覆盖旧批次。
- [ ] 区分执行端已产生、主机已收到、数据库已提交三个位置。只有事务成功才能推进持久化游标。提交后确认丢失时按同一实例与序号去重，读回已提交结果。已发出的外部动作若无法核实结果，标明不确定，不能自动重发。
- [x] 用下表逐步注入故障（Linux x64 离线夹具 6 行矩阵已由[blood-n3-parity.test.ts](../apps/host/test/blood-n3-parity.test.ts) 覆盖，复现[重接归属事故 083](../postmortem/083-stale-ssh-session-replay.md)与[事务回滚事故 130](../postmortem/130-session-rejoin-reconcile-and-commit-rows.md)；真实远端 OpenSSH 硬件与非 Linux 平台仍待实测）。比较事件顺序、最终转录、请求账本、计费基线、调用次数、磁盘副作用和存活的进程。

| 注入点                                   | 必须观察到的结果                                                         |
| ---------------------------------------- | ------------------------------------------------------------------------ |
| 已提交到 10，处理 11–14 时数据库回滚     | 持久游标仍为 10。恢复后 11–14 各落库一次，没有遗漏或重复计费             |
| 提交 14 成功，回执丢失                   | 重接能核实已提交位置。重复记录不能触发第二次工具调用或计费               |
| Host 退出或 SSH 中断，执行端仍在运行     | 原 Agent 继续执行。重接原会话补读，不新开一次                            |
| 执行端进程崩溃或 Agent 已退出            | 区分恢复记录与恢复运行。只有会话身份和恢复能力均成立才续跑，否则明确中断 |
| 可重放记录过期，或旧连接迟到             | 返回缺口或按既有规则重新同步。过期回调不能释放或改写新实例               |
| 父轮结束、子任务仍在后台，或审批答复迟到 | 保留有效子任务。迟到答复不得作用于下一轮                                 |

首批定向用例分别在 N0 基线和候选版本上运行。保留旧版作为独立对照进程，新版必须跑同一组断言并能证明走了 Blood。旧 TS 单测自行通过不能代替原生集成测试。

```bash
pnpm exec vitest run \
  apps/host/test/{session-open,session-lifecycle,session-store,session-fold-replay,session-resilience}.test.ts \
  apps/host/test/{local-daemon,broker-reattach-fixes,p6-module-boundaries,p6-ssh-disconnect-replay}.test.ts \
  apps/remote/test/daemon.test.ts
```

**第一批交付证据**。在隔离环境让旧会话入口一经调用就失败，用生产装配路径再次完成聊天、任务、工具和恢复。切换后删掉对应的旧决策、缓存、回调和失效导出，保留黑盒回放夹具。若缺少平台证据、实际运行仍依赖原有业务分支或性能回退未解决，列明剩余入口，继续完成本批，不把未完成的部分推给 N7。

### N4–N7 · 从会话扩展到完整服务端

各任务在 N0 确认接口后即可并行开发。N4–N6 沿用逐文件清单、完整切换和删除要求。N7 由 T01 组织切换，T06 和 T11 验证跨版本部署与接入，各任务负责人复验自己的生产路径。

#### N4 · 任务、项目、聊天与调度（T04、T05、T10、T12）

- [x] [原生测试](../native/server/tasks_schedules_tests.blood)覆盖高扇入依赖、清理锁、远端计划删除预留和迟到回执。
- [ ] 从 [Task](subsystems/tasks.md)、[计划](subsystems/schedules.md) 和会话调用方追到实际状态写入处。接管项目与目录映射、聊天参与者、任务看板、依赖、队列、派发、提醒、人工答复、重跑、取消、结算和清理。主线已有的协作与蜂群模式必须保留。
- [ ] 用一条多依赖任务验证阻塞、唤醒、人工答复、运行中断、服务重启、子任务归并和最终结算。异步操作返回时复查运行归属与依赖。手动与自动清理并发时只有持锁者能释放。保留高扇入基准，复现[事故 131](https://github.com/zzy7517/Yuki/blob/e46ddc37857031341ba4b5e9e1d6d634b9ea5dd8/postmortem/131-cleanup-lock-and-layerfs-ghost-recheck.md)。
- [x] 在真实迁移至 `0084` 的临时库中，同事务提交蜂群消息、工作者回复预留和投递游标。由 [Host 队列和客户端解析器](../apps/host/test/fixtures/blood-swarm-consumer.ts)核对通知。
- [ ] 按[蜂群归属事故 132](../postmortem/132-task-swarm-ownership.md)复验全停和重启。以请求时的板尾为界，旧点名不能再次唤醒成员，新点名仍可投递。失效工作者不得回退到项目主目录，回滚不得删除替换目录中的草稿。

#### N5 · 执行机器、终端、工作区、用量与记忆（T03、T05–T08、T11）

- [x] Linux 上通过 [Host 资源服务](../apps/host/test/blood-resources.test.ts)调用 Blood `machine.resources`，核对 ACP 进程树归属。原生 PTY 已用真实 shell 验证交互、取消和退出，独立主机已覆盖[本机终端入口](../apps/host/test/blood-n7-client-bootstrap.test.ts)。远端见 W13-07。
- [x] Linux x64 Host 生产装配已将任务/蜂群（`tasks-serve`）、工作区/LayerFS（`workspace-serve`）、PTY 终端（`pty-serve`）与记忆日志（`memory-serve`）接入编译版 `yuki-server`，并提供独立 `remote-daemon` 与原子 SSH 部署路径（离线夹具验证见[blood-n4-n5-prod-wire.test.ts](../apps/host/test/blood-n4-n5-prod-wire.test.ts)、[blood-n5-remote-ssh.test.ts](../apps/host/test/blood-n5-remote-ssh.test.ts)、[blood-terminal-n5.test.ts](../apps/host/test/blood-terminal-n5.test.ts)、[blood-memory-n5.test.ts](../apps/host/test/blood-memory-n5.test.ts)；真实 SSH 宿主机、真实手机与非 Linux 平台未测）。
- [ ] **机器与远端执行**。接管机器注册、SSH 配置、部署、直连、重试、接回、PTY、进程树与资源统计。验证 Mac 直连 Devbox、断开 SSH 后续跑、独立 Devbox Host 经 Relay 接入手机。区分远端 daemon 和可独立接受配对的 Host。真实 SSH 与手机验证单独记证据。
- [x] 原生 Git 清理补扫后复查丢弃授权，读取中途发生 EIO 时停止。见[复盘 147](../postmortem/147-worktree-final-policy.md)。
- [ ] **Git 与工作区**。覆盖发现、索引、分支、比较、工作树、LayerFS 创建及回收。沿实际执行入口核对文件、未跟踪及忽略项。删除前重新读取占用与保留规则，不能靠扫描时的快照删除用户目录。
- [x] 原生临时库回放已覆盖工具结果脱敏、授权读取长文本和重启读回。仅处理新写入，未回扫历史。
- [ ] **用量与记忆**。按[记忆设计](subsystems/memory.md)迁移日志、授权范围、增量同步、召回、预算和清理。计价与重置遵循原语义。用跨项目同名数据、回滚和重放证明权限不扩大、进度不跳过、费用不重复。

#### N6 · 机器资源库、订阅、渠道与扩展（T02、T09、T10、T13）

- [x] SSH MCP 工具桥已调用 [Blood 重放规则](../native/core/mcp_bridge.blood)，保留原缓存键和 TTL。L1/L2 的 Wasm 接入见下文。
- [ ] 复用 [MCP 与 Skills 的 L0–L3](#machine-library)。本阶段将完整资源管理流程接入 Blood 服务端，复用已迁规则，按机器隔离配置与数据库。撤回失败、用户手改、软链接竞争和生效工具列表全部对照。不能只交付配置解析器。
- [x] Host 发布 HTML 前用 Blood 校验入口。插件重装后旧令牌失效、追加附件保留历史版本均已在原生临时库验证。
- [ ] 清点渠道、协作、订阅、工件、附件、资料与插件入口。Blood 负责业务路由、能力、生命周期和结果归属。保留 JS 插件调用边界，验证一个插件失败不终止其他会话。浏览器实现仍排除，调用它的工具权限和路由必须继续工作。

[TS Host](../apps/host/src/host.ts) 启用本机守护进程时按[资源库选择规则](../apps/host/src/mcp/blood-library-client.ts)启动服务。Linux x64 默认探测可用的 Blood 二进制，关闭本机守护进程时默认使用 TS。显式 `HostOptions.library.backend` 优先。迁移前可选 TS，迁移完成后 `library/catalog-owner.json` 绑定机器和库路径，意外降级、库丢失或归属不符时拒绝启动。

[原生资源库](../native/server/library_serve.blood)独占 `library/blood-library.sqlite`。首次按机器导入旧目录、授权、项目关联和配置归属，分帧导入在一个事务中提交。单条记录仍须容纳在 4 MiB 帧内。之后 [MCP 和 Skills 的读投影](../apps/host/src/mcp/blood-catalog-store.ts)只在内存中维护，提交回执丢失时核对持久版本和提交 ID。原有文件同步、OAuth、Git、会话工具桥仍由 TS 协调。SSH 守护进程的库未随本机切换。

[产品装配](../apps/host/src/product.ts)将 `HostOptions.isolatedPlugins` 声明的模块注册到现有插件管理器。启用时才启动独立 JS 进程，内置插件保留原执行方式。启动失败和停机都等待资源回收。验证见[正式入口回归](../apps/host/test/blood-n6-prod-wire.test.ts)。

#### N7 · 切换主进程、存储与发布链路（T01 牵头，全体复验）

- [x] Linux x64 隔离环境已验证[独立启动器](../apps/host/test/blood-host-launcher-n7.test.ts)、[内嵌迁移与服务启动](../apps/host/test/blood-n7-full-host-e2e.test.ts)、[Web 鉴权](../apps/host/test/blood-n7-web-auth.test.ts)、[Relay 与 Devbox 子命令](../apps/host/test/blood-n7-relay-devbox.test.ts)及[旧入口禁用](../apps/host/test/blood-n7-legacy-disabled.test.ts)。当前协议规模见 [Wave 12 快照](#native-server)，桌面默认入口仍为 Node Host。
- [ ] 从 [main.ts](../apps/host/src/main.ts)、[host.ts](../apps/host/src/host.ts) 和 [product.ts](../apps/host/src/product.ts) 逐项追踪启动与退出。接管设置、设备、账号、服务注册、迁移、数据库、HTTP、Wire、事件订阅、升级和资源释放。核对[客户端协议](adr/0012-client-protocol.md)与[中继](subsystems/relay.md)。不能遗漏仍由旧主机定时触发的后台任务。
- [x] [旧 Host 升级演练](blood-n7-sqlite-acceptance.md)验证同结构回滚保留已确认写入，结构或迁移校验值变化时停止自动降级。
- [ ] 切换数据库前停止旧写入，排空或隔离旧代会话，验证备份可恢复。迁移失败不发布新服务。成功后核对行数、关联、游标及旧客户端行为。旧版本读不了新库时，先提供可验证的降级或数据转换方案，禁止用旧备份直接覆盖升级后新增的数据。
- [ ] 桌面包逐架构检查签名、公证、安装后首次启动及升级。Linux 检查实际 libc 下限。若 SSH 远端随包增加原生文件，先提交版本协商、平台选择、校验、缓存与原子回滚方案并更新部署测试。保留未升级远端的两文件通道及中继体积约束。
- [ ] 在干净安装环境检查依赖树、桌面与 SSH 产物、进程树，确认无直接或间接 OAR 依赖、旧适配进程或回退入口。分别验证标准 ACP 直连和外部 Lody Adapter，记录实际启动命令及运行依赖。关闭 Node Host 自动启动，经 Blood Host 和 Blood ACP 完成聊天、任务、工具审批、取消、重启和接回。终止 JS 插件宿主，确认无关会话继续。清除旧启动器、打包项、依赖和回退开关。

<a id="waves-13-15"></a>

### Wave 13–15 · 从安装到独立 Blood Host 接管

[T01 共享契约](#w13-00) · [Wave 13 开发](#wave-13) · [Wave 14 实机验收](#wave-14) · [Wave 15 切换与清理](#wave-15)

**先做 macOS 和 Linux。** 用户安装 Yuki，选择 Codex 或 Claude，按提示登录或配置凭据，就能开始聊天。内置路径无需用户安装 Node、npm、ACP 扩展或另填启动命令。用户仍能指定自己的 CLI，原生 ACP 和自定义 Agent 保留各自的入口。[Windows 原生支持](#windows-native-host)另行排期。

**Wave 13 规划时的核对基线**为 [`66be2e38`](https://github.com/zzy7517/Yuki/tree/66be2e38cecb961c2784e9e94306bd73838528b1)。以下任务沿用 [T01–T13 分工](#native-parallel)和[分支约定](#native-branch)。每一步都从最新 `blood-migration-guide` 开发，可切临时 worktree，统一交回该分支。W 编号表示本轮交付，T 编号表示长期模块归属。

#### 已验证的起点

- [x] [独立 Host 注册表](../native/server/host_registry.blood)已有 292 个静态操作和 32 类常规状态目标。可用[契约测试](../apps/host/test/blood-contract-catalog.test.ts)核对名称、类型和动态子会话订阅。功能验收还要检查操作产生的外部结果。
- [x] Linux x64 的[离线回归](../apps/host/test/blood-n7-client-bootstrap.test.ts)已验证显式指定 ACP 命令后的聊天、本机单人任务重跑、手动与自动计划、启动失败、取消排队消息和重启续排。[无头客户端](../apps/host/test/blood-live-host-bootstrap.test.ts)已在正常和强制退出后重连。
- [x] [插件双客户端隔离](../apps/host/test/blood-n7-plugin-wire.test.ts)、[本机和模拟 SSH 额度](../postmortem/210-subscription-quota-probe.md)、[本机启停保留远端运行记录](../postmortem/208-host-restart-remote-runs.md)已有回归。真实厂商、SSH、手机和安装包证据另记在 Wave 14。

<a id="wave-13"></a>

#### Wave 13 · 接通实际执行

先读 [W13-00](#w13-00)，按同一份接口和离线夹具并行开发。每项合回前都要从真实客户端或 Wire 入口复验。

首个联合验收场景用空数据目录安装 Yuki。选择 Codex 后看到 CLI 安装进度，完成授权后给 Leader 发第一条消息。再建普通聊天，让工具在临时目录写一份文件，先拒绝再批准，核对落盘次数。退出并重开后确认历史保留，换 Claude 重跑。若安装、登录或请求失败，主机返回对应原因和可执行的下一步，客户端只显示主机声明的能力。

<a id="w13-00"></a>

##### W13-00 · T01 共享契约设计与交付

**一个执行请求只交给一个执行端。** 聊天、任务、蜂群和计划共用同一条启动路径。T01 连接模块、安排事务和发布协议。运行资格由发起方决定，轮次归 T03，进程归 T02。T01 不维护第二份业务状态。

- [x] **设计**。按 [`0bb89be9`](https://github.com/zzy7517/Yuki/tree/0bb89be9572875b1affabb1013ba1ebe7f836d7c) 核对现有接口，确定下述增量。沿用 [N0 契约](blood-n0-contracts.md) A 的 IPC 和提交规则、C 的单写约束。B.1 的双后端过渡已结束。
- [ ] **可编译的共同起点**。T01 与 T02、T03、T06 合入最小 Blood 类型、调用方和离线测试，发布 `origin/blood-migration-guide` 的完整 SHA、变动文件和复现命令。此前可并行准备领域实现与夹具，不能各自复制公共类型。
- [ ] **集成验收**。从真实 Wire 入口跑通本机和远端，核对启动次数、持久化结果和重启接回。移除被替换的入口后再跑一次。按 [Wave 14](#wave-14) 单列实机证据。

**一、跨模块只传什么**

下表是拟定的 Blood 内部接口。名称描述输入和结果，不新增同名客户端操作。T01 在 `native/server/execution_contracts.blood` 集中定义跨模块新增的值类型。已有类型从原模块引用，单个模块私有的安装进度、请求表和队列留在原处。

| 调用方 → 提供方                          | 输入 → 结果                                                    | 谁做决定                                                                                                                                                                                                                                     |
| ---------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T10 聊天、T04 任务与蜂群、T12 计划 → T03 | `RunRef + 输入引用 → 接受或拒绝`                               | `RunRef` 包含 Yuki 的 `session_id` 和带类型的来源 `Reply(reply_id) / Task(task_run_id) / Schedule(schedule_run_id)`。同一运行内每轮主输入另带稳定的 `turn_id`。蜂群沿用任务运行，Worker 用自己的会话 ID。手动重跑创建新运行，重连沿用原 ID。 |
| T03 → T06                                | `machine_id → ExecutionTarget`                                 | 目标取自已授权的项目或会话。T06 返回本机 Broker 或已核实机器身份、归属和连接代次的 SSH daemon。暂时离线与身份不符分开返回，均禁止换机器执行。                                                                                                |
| T03 → T05、T09                           | `RunRef + ExecutionTarget + 项目与账号引用 → 工作区与工具授权` | T05 返回目标机上的工作目录、附加目录与占用凭据，T09 返回该机器和账号获准使用的工具引用。T04 保留任务锁。释放时核对原持有者，准备失败只撤销本次新取得的资源。                                                                                 |
| T02 启动器 → T02 安装器                  | `机器、平台、架构、runtime_id、来源及版本 → RuntimeReady`      | 来源区分托管、显式路径和自定义命令。托管安装按机器与产物版本合并并发请求。`RuntimeReady` 固定本次进程使用的版本与执行端文件引用。取消一个等待者不影响其他等待者，旧版本在最后一个使用者退出后回收。                                          |
| T03 → T02                                | `RunRef + 目标 + 授权结果 + 运行配置引用 → 打开结果`           | T02 在执行端构造 [DriverOpenRequest](../native/server/driver.blood)，`host_id` 取 Yuki 会话 ID。返回原生会话 ID、协商能力或失败原因。T03 据此绑定 [SessionIdentity](../native/server/session_types.blood)，随后才能发首轮输入。              |
| T02 → T03 → 发起方                       | `已绑定的驱动事件 → 已提交的轮次结果`                          | T03 关联运行、轮次、连接和驱动实例，折叠 [DriverEvent](../native/server/driver.blood)。发起方只为仍拥有该运行的记录结算，T03 不写任务、计划或聊天业务表。                                                                                    |

**边界上的身份不能混用。** [CallerContext](../native/server/host_tx.blood) 来自已认证连接，决定谁能请求。`host.writer_epoch` 限定当前数据库写者。[SSH 连接代次](../native/server/ssh_policy.blood)限定机器连接。`SessionIdentity.conn_gen / instance_id` 限定会话连接与实例。`turn_gen / run_token` 限定本次派发。各模块在异步返回时核对自己持有的标识。重连后可以接回同一运行，旧连接的回调不能结束、取消或释放新实例。

Mac 直连 Devbox 优先 SSH。手机经 Relay 连接独立的 Devbox Host，权限限于该 Host 对设备授权的范围。已有 SSH 任务仍归原执行端。两个 Host 不能仅凭目录相同就接管、重发或同时写入。未核实归属时显示不可接管。T11 处理设备授权与撤销，T06 核实目标机器，T03 接回会话。

**二、从一次点击到一次结算**

1. **受理。** T01 鉴权。支持 `clientMutationId` 的写操作沿用[原有去重](../native/server/host_tx.blood)，有效期内同一调用者重发相同请求得到原结果，同键不同内容拒绝。按来源分别检查。T10 核对 `ConvTurnLease`，T04 复查依赖和任务锁，T12 复查计划归属与暂停状态。发起方与 T03 在一个短事务内保存输入引用、运行关系和待派发状态。回滚不得发帧、启动进程或推送成功。
2. **准备。** 提交后由 `CommittedTxBundle.io_actions` 唤醒执行。`pending_replies`、`pending_schedules` 只用于唤醒，重启从库中恢复。用运行引用替换 `SpawnOrSteerAcpTurn.launch_json`，派发记录只存配置引用和版本，不存展开的命令或环境变量。运行配置固定机器、Agent、运行时、账号和角色，重启不得改用当前默认账号。下载、SSH、目录准备和登录检查均在写事务外进行。T02 在目标机解析账号、模型、受限 Leader 权限和 Adapter，凭据只交给本次进程。
3. **派发。** 准备完成后重新核对授权、配置版本、机器、目录及运行资格。任一条件失效时停止派发，只释放本次取得的资源。通过后以运行 ID 和代次为条件，将待派发原子改为已认领，只有成功者可以发出请求。复用 [Broker 的打开与接回](../native/server/broker_rpc.blood)，本机和远端都按所属 Host、`RunRef` 和 `turn_id` 去重，换连接不换键。打开会话与投递输入分别记录结果，打开成功不代表输入已送达。
4. **入库。** T03 按 [SessionCommitBatch](../native/server/session_types.blood) 校验归属和连续位置，提交转录、待答请求、用量及游标。最后一批由 T01 在同一事务内调用发起方的结算接口。提交后才返回 `SessionCommitAck(ok=true)`、推送变更并通知 T08。T08 依自己的索引游标补读。传输确认只能用于背压。重放已提交批次返回原确认，缺失批次先补读。
5. **删旧。** 从 [host_api.blood](../native/server/host_api.blood) 的 `api_run_reply`、`api_run_task`、`api_run_schedule` 接入同一流程。对应场景通过后删掉 Host 直接创建第二条 ACP 执行路径的代码，合并 [host_db_commit_live_turn](../native/server/host_db.blood) 与 T03 重叠的记账逻辑。保留显式 ACP 命令作为运行配置，仍走同一驱动。

**执行端查询接口。** T01 定义结果类型，W13-03 在 Broker 实现，W13-07 透传并核实归属。按原派发键和本次 `run_token` 查询，返回以下四种结果。执行端在投递前登记请求，重复请求返回已有进度。投递中尚未确认、执行端丢失记录或无法确认身份时，均不能推断请求未执行。

- `NotAccepted` 确认未投递，且执行端已封住旧令牌，允许重新检查资格并认领。
- `Running` 返回会话身份和可回放位置，原地接回。仅打开会话不能返回此结果。
- `Finished` 返回终态与最后事件位置，补齐事件后结算。
- `Unknown` 保留原运行与占用，允许再次查询或人工核实，不自动重发。

**断点恢复示例。** 远端任务 `r7` 已发出输入，Mac 在收到回包前断线。重启后读取 `r7` 的原机器、会话和已提交位置，向原 Broker 查询。若返回 `Running`，用 `session.attach` 从已提交位置补读。若旧远端缺少查询能力，按 `Unknown` 处理。见[复盘 208](../postmortem/208-host-restart-remote-runs.md)和[复盘 212](../postmortem/212-host-turn-dispatch.md)。

**三、控制回执与恢复规则**

T03 从已绑定会话查找当前轮和待答请求，T02 核对活跃连接、实例和协商结果。用户答复还须通过当前调用者授权。沿用 [ACP 控制](../native/server/acp_controls.blood)和[驱动回执](../native/server/driver.blood)，插话另按输入 ID 去重，审批与表单按请求 ID 去重，同一轮可以有多次交互。

| 输入               | 何时生效                                                                                                                           | 失败后怎么办                                                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 启动或接回         | 绑定原生会话与能力后才可发送输入，接回从 `committed_seq` 继续                                                                      | 明确未发出时给出缺包、需登录、权限或连接原因。外部动作可能已发出时，先查询，超时本身不能证明失败。                  |
| 插话或排队         | 同一聊天当前轮按 [ADR-0001](adr/0001-default-steer-while-running.md) 处理。插话令牌只表示已接收，匹配 `SteerApplied` 才算应用      | 明确不支持时按既有队列规则处理。断线或换轮后不把结果未知的插话再投为普通消息。                                      |
| 工具审批或输入表单 | 按会话、轮次、请求 ID 和请求类型匹配。审批用 `DriverApprovalReply`，表单走 `answerInput`，以对应回执更新待答项                     | 类型不符、撤回或过期均不发送。待答项重启后先与原驱动核实。迟到答复不能关闭新请求。                                  |
| 停止或全停         | 先阻止被取消的运行继续派发，再取消当前轮。区分轮次结束与进程退出，按 [DriverCancelReceipt](../native/server/driver.blood) 核实回收 | 存在 `orphan_risk` 时保留占用并继续核实。蜂群在等待停止前保存 `stop_epoch` 与 `board_tail`，旧点名不得唤醒 Worker。 |

对客户端沿用 [ADR-0012](adr/0012-client-protocol.md) 的协议版本、`hello.ops` 和能力更新机制。操作已注册、机器可达、当前 Agent 支持某动作分别检查。新增远端查询或去重能力先协商，旧端缺能力时拒绝依赖它的新动作，保留已有兼容路径。内部错误映射到现有 Wire 错误，日志只记阶段、关联 ID 和脱敏原因。

**四、文件归属与合入次序**

Blood 文件相对于 `native/server/`，省略 `.blood`。各项负责人交付自己的实现和真实调用方测试。T01 统一修改 `host_api`、`host_boot`、`host_registry`、`host_tx`、`host_db` 和公共构建入口。迁移由业务方提供，T01 注册后重新生成内嵌文件。共享签名变动先交最小差异、受影响的调用方和失败用例，合回并更新基线后再同步到各 worktree。

| 交付项 | 主要修改范围                                                                                      | 联调依赖与验收点                                                                          |
| ------ | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| W13-01 | 托管安装器、`domain_runtime_profiles`                                                             | 用本机下载源验证并发、取消与版本固定                                                      |
| W13-02 | Adapter 资源定位、`domain_agents`、启动配置                                                       | 消费 01 的安装结果，交给 03 打开，验证受限 Leader                                         |
| W13-03 | `driver`、`acp_*`、`broker_driver`、`broker_rpc`                                                  | 先用显式命令测控制与回执，再与 01、02 联测首条回复                                        |
| W13-04 | `session_*`、`domain_sessions`、`domain_conversations`、`domain_channels`、`domain_collaboration` | 消费 03 的事件，提供提交、重放和接回入口                                                  |
| W13-05 | `domain_tasks`、`tasks_engine`、`domain_schedules`、`schedules_engine`                            | 复用 04，接 07、09 验证远端计划及工作区                                                   |
| W13-06 | `domain_swarms`、`swarms_engine`                                                                  | 复用 05 的任务执行会话做协调者，按 [ADR-0014](adr/0014-task-swarm-mode.md) 验收全停和恢复 |
| W13-07 | `domain_ssh`、`ssh_policy`、`remote_daemon`、`domain_terminal`                                    | 独立验证机器身份和 PTY，再与 03、04 联测断线续跑                                          |
| W13-08 | `domain_relay_devbox`、`host_devbox`、`host_relay`                                                | 07 完成首次部署后，断开 Mac，用手机发起新请求                                             |
| W13-09 | `domain_workspace`、`workspace_engine`、`task_checkout`                                           | 本地先行，远端接 07，向 05 提供占用与清理结果                                             |
| W13-10 | `domain_library`、`library_engine`、工具桥                                                        | 与 02、03 验证授权注入、实际调用和撤销                                                    |
| W13-11 | `domain_memory`、`domain_usage`、`domain_subscription`、`subscription_probe`                      | 消费 04 的提交位置及 01、02 的账号解析，禁止再写会话账本                                  |
| W13-12 | `apps/host/test/` 下的公共夹具、客户端差分和目录测试                                              | 第一天记录基线，逐项收集各模块用例，最后验证旧入口不可达                                  |

**五、T01 如何发布共同起点**

首次发布只要求本机显式命令经公共接口完成一轮，并通过受理回滚、重复投递和提交重放测试。其余用例随对应模块合入，全部通过才勾选集成验收。

1. 先用现有 [Wire 回归](../apps/host/test/blood-n7-client-bootstrap.test.ts) 和 [ACP 夹具](../apps/host/test/fixtures/mock-acp-agent.mjs) 固定基线。每例记录初始库、输入序列、断点、预期帧数、持久化结果、订阅和释放结果。隔离临时 HOME 与数据目录，禁止访问真实账号。
2. 至少覆盖同键重放与冲突、受理回滚、认领前取消、输入已投递但回包丢失、旧连接迟到、提交失败后重放、提交成功但确认丢失。分别断言未获准时零次投递，成功时一次投递一次记账，结果未知时零次自动重发。补一例 Worker 全停后旧消息重放，以及一例远端不可核实时拒绝变更计划。
3. 核对现有表能否恢复运行、归属、投递阶段与去重结果。缺字段再做增量迁移，验证升级中断后可恢复。开发时用 `node scripts/native.mjs server:check`，发布前执行 `node scripts/native.mjs server:test` 和受影响的 Wire 测试。发布 SHA 时分别列出已通过和待接通的场景。共享接口至少有一个生产调用方和可失败的边界测试，禁止仅靠类型声明或恒成功替身放行。

##### W13-01 · Blood 管理厂商 CLI，T02 负责

- [ ] 在**执行机器**上解析运行时。用户明确指定的 CLI 优先，指定无效时显示路径错误。否则使用已验证的托管版本，缺失时自动安装。识别现有本机 CLI，允许用户选择复用，禁止覆盖用户自行安装的文件。自定义 ACP 命令只用于相应配置。
- [ ] 按平台、架构和版本选择官方来源，下载到临时目录，核对固定摘要或签名后原子切换。并发首次启动只安装一次。安装与升级可查看进度、取消和重试。运行中的会话继续使用原版本，更新失败保留上一份可用版本。已安装时离线可启动，首次离线时明确指出缺项。
- [ ] 在设置中区分安装、登录、可用、失败，显示机器、来源和版本。切换账号时隔离凭据和缓存，测试连接与额度查询使用同一账号。用空目录、损坏缓存、下载中断、并发启动、路径含空格和双账号切换验收。自动化测试用本机回环下载源和临时目录。

##### W13-02 · 随包交付 Adapter，T02 负责，T01 配合打包

- [ ] 先用[已验证版本](acp-extensions.md)的 LodyAI Codex、Claude Adapter 构建独立入口。记录上游提交、依赖锁、产物摘要、许可证与署名。随桌面包提供兼容的 JS 运行环境，按需拉起。厂商 CLI 由 W13-01 管理。原生 ACP Agent 直接启动，不重复包一层 Adapter。
- [ ] 由 Blood 根据机器、运行时、账号和角色生成一份启动配置，交付可执行文件、参数数组、工作目录及授权附加目录、必要环境、模型、推理强度、系统提示和工具。聊天、任务、计划、重连复用同一解析流程。保留[受限 Leader 的权限检查](../postmortem/196-leader-driver-retired.md)。不把凭据写进命令行、日志、诊断包或版本清单。
- [ ] 桌面包、独立 Linux 服务和 SSH 目标分别验证资源定位。远端按目标平台安装或同步匹配的 Adapter 与运行环境，复用版本缓存。旧远端保留两文件兼容通道。对照[现有运行时目录](../apps/host/src/runtime-adapters.ts)逐个列出内置、原生直连、自定义及暂不支持的路径和原因。
- [ ] 使用未安装全局 Node、npm 和 Adapter 的隔离环境，不设置 `YUKI_ACP_COMMAND`。分别启动普通聊天、受限 Leader、任务和计划，验证实际调用的程序、参数、账号与首条回复。再测缺包、错误版本和进程退出。保留显式命令测试作为独立用例。

##### W13-03 · 双向 ACP 交互，T02 负责驱动，T03 管理轮次，T10 接入聊天

- [ ] 复用 [Blood ACP Client](../native/server/acp_client.blood) 和 [Broker](../native/server/broker_rpc.blood) 已有实现。每项能力优先使用协商成功的标准稳定方法，其次为明确启用的标准实验方法，最后使用已声明的 Lody 扩展。每次只选一种传输。未知扩展不影响基础聊天，协议升级单独验证。
- [ ] 从[聊天答复入口](../native/server/domain_conversations.blood)追到活跃 ACP 请求。工具授权与用户问答分别处理。按连接代次、会话、轮次和请求 ID 匹配，验证批准、拒绝、单选、多选、文本、超时及撤回。回包丢失时保留结果未知，禁止重复执行工具。旧连接或重复答复不得关闭新请求。见[复盘 180](../postmortem/180-acp-form-approval-mismatch.md)。
- [ ] 按 [ADR-0001](adr/0001-default-steer-while-running.md) 接通运行中插话、排队和停止。记录请求接收、实际应用、拒绝或失败，覆盖换轮、断线、迟到回执与取消。验证 Agent 实际收到对应输入、客户端显示正确状态，且用量只计一次。
- [ ] 用原版 Codex、Claude Adapter 加离线厂商夹具和一个无 Lody 扩展的标准 ACP Agent 回放同一组操作。测试双方能力不同、请求乱序和单端断开。直接断言进程收到的帧和工具执行次数，再核对订阅与重启后的记录。

**Lody 参考实现**固定在 `3a06d14e83`。参考[构建入口](https://github.com/LodyAI/Lody/blob/3a06d14e839feb049feb3fd72eb39bfefe0737e0/apps/cli/vite.config.ts#L132-L139)、[运行时安装](https://github.com/LodyAI/Lody/blob/3a06d14e839feb049feb3fd72eb39bfefe0737e0/apps/cli/src/agent/managed-agent-runtime.ts#L1080-L1155)、[启动配置](https://github.com/LodyAI/Lody/blob/3a06d14e839feb049feb3fd72eb39bfefe0737e0/apps/cli/src/agent/setting.ts#L811-L835)和[交互驱动](https://github.com/LodyAI/Lody/tree/3a06d14e839feb049feb3fd72eb39bfefe0737e0/apps/cli/src/agent/drivers)。复用上游 Adapter，安装逻辑与 ACP 客户端由 Blood 实现。T02 维护唯一的连接和请求表，T03 维护唯一的会话状态。JS 进程不参与 Yuki 的调度和记账。

##### 其他并行任务

- [ ] **W13-04 会话与恢复 · T03、T10**。验证图文和附件、上下文压缩、子代理、空闲切换运行时、渠道与协作消息去重。断开后先查原 Broker 的执行状态，再从已提交游标接回。覆盖待审批重启、提交成功但回执丢失和父轮先结束。禁止重复发起外部动作。
- [ ] **W13-05 任务与计划 · T04、T12**。让多依赖任务经历阻塞、唤醒、人工答复、审核、重试、取消和最终结算。手动与自动计划复用任务所属机器和运行配置。启动前复查暂停与删除，远端结果未知时先核实。验证重启后没有重复派发或并发清理。
- [ ] **W13-06 蜂群 · T04**。接通 [Host 任务执行入口](../native/server/host_api.blood)与蜂群协调器。实际启动 Leader 和多个 Worker，验证并行执行、点名、子任务归并、全停、重启和旧消息不再唤醒。Worker 失去目录时停止并报告。
- [ ] **W13-07 SSH · T06、T07**。从 [sshHosts.connect](../native/server/domain_ssh.blood) 走到实际握手、校验、部署、启动、断线续跑和接回。Mac 优先 SSH 直连 Devbox。身份变化或鉴权失败时禁止自动改走公网。验证远端 PTY、进程归属、部署失败回滚及旧连接迟到回调。
- [ ] **W13-08 Devbox 与手机 · T11、T06**。已启用远程访问时，首次 SSH 连接自动配置独立常驻 Host。设置页显示配对链接和二维码，支持过期、撤销和重配。验证手机经 Cloudflare Relay 在 Mac 离线时新建任务、读回最新文件并接收实时输出。仅有 SSH daemon 存活或能看历史均不算通过。
- [ ] **W13-09 工作区 · T05**。扩展[单仓库分配](../native/server/task_checkout.blood)到多仓库和远端，复核目录身份、基线、分支冲突及 LayerFS 回收。部分准备失败后能续用已确认目录。删除前重查实时占用、未跟踪与忽略文件，验证用户文件保留。
- [ ] **W13-10 MCP 与 Skills · T09**。执行 [L0–L3](#machine-library)。在目标机器验证安装、授权、实际注入、调用、撤回及动态刷新。检查未授权工具不可见、断线重放不重复执行、用户手改配置未丢失。
- [ ] **W13-11 记忆、记账和订阅 · T08、T03、T02**。用两项目同名内容验证授权召回、增量索引与预算。对照真实会话的用量、缓存、费用、额度和重置时间。验证回滚与重放不重计，远端独立账号不可读时明确报告，禁止使用本机默认账号代查。
- [ ] **W13-12 客户端差分 · T01 组织，各模块提供场景**。按[协议目录](../packages/client-contracts/src/operation-catalog.ts)记录每项操作、订阅及拒绝行为。用独立临时库分别跑基线和候选，比较返回、事件、外部动作和重启结果。以[已有差分](../apps/host/test/blood-node-differential.test.ts)和[客户端对照](../apps/host/test/blood-n7-client-parity.test.ts)为起点，覆盖[插件隔离](../apps/host/test/blood-n7-plugins-s4.test.ts)、不可变工件、附件权限和[现有浏览器调用](../apps/host/test/blood-n7-browser-s3.test.ts)。逐项复核 13 个可选辅助操作和 20 个历史操作的调用方。

按 [W13-00 的联调依赖](#w13-00)逐项合回。T01 统一跑[验收及回滚](#native-acceptance)，未通过的场景保留未勾选状态。

<a id="wave-14"></a>

#### Wave 14 · macOS 与 Linux 实机验收

- [ ] **干净安装**。先测 Apple Silicon 和 Linux x64，再按[平台矩阵](blood-platform-matrix.md)分别记录 Intel Mac、Linux arm64、musl。脱离源码树验证动态依赖、安装升级及服务启动。macOS 另验签名和公证，保留[原生冒烟测试](../scripts/blood-macos-smoke.mjs)的真机输出。确认没有 Node Host 进程，分别列出按需启动的 Adapter、插件与浏览器进程。
- [ ] **真实操作**。在授权的测试账号和隔离数据目录中，分别用 Codex、Claude 和一个原生 ACP Agent 完成聊天、工具审批、取消、任务和恢复。用真实 OpenSSH 与手机跑 W13-07、08，核实任务在哪台机器执行。实机结果与离线 CI 分开记录。
- [ ] **数据与性能**。从脱敏旧库升级，检查单写者、行数、关联和游标。模拟升级失败、进程崩溃和回滚，确认已提交写入不丢失。按[统一验收](#native-acceptance)对比 1、20、100 会话的首条输出、工具往返、恢复、吞吐、p50/p95 和整棵进程树内存，保存复现命令及异常记录。

<a id="wave-15"></a>

#### Wave 15 · 按平台切换并删除旧实现

- [ ] **切换默认入口**。只在 Wave 14 已通过的平台将桌面、CLI 和常驻服务默认切到 Blood。先排空或接回旧会话，停止旧写入，校验新主机就绪。启动失败时只退回可读当前数据的已验证版本，禁止覆盖升级后新增的数据。
- [ ] **清理与复验**。用最新调用清单逐项删除已被接管的 Node Host 业务、远端守护进程、重复状态、打包项、测试替身和后端开关。确认无调用方后再删历史协议。仍被其他平台或旧远端使用的入口单列负责人和退出条件。保留 nsh、上游 Adapter、隔离插件、浏览器伴生进程和 Cloudflare Worker。禁用已退场入口后重跑核心场景和 CI，提交符号删除清单与平台证据。

<a id="windows-native-host"></a>

#### 后续待办 · Windows 原生 Blood Host

**暂缓，先完成 macOS 和 Linux 的开发与验收。** Windows 单独排期，目标是让桌面客户端直接启动 `yuki-server.exe host`，无需安装 WSL2。建议先做 x64，ARM64 单独验证。现阶段保留 Windows 现有入口和[启动器](../apps/host/src/blood-host-launcher.ts)的限制。

- [ ] **构建原型**。在干净的 Windows x64 环境用仓库锁定的 Blood 版本构建服务端，记录首个失败点和工具链版本。用临时数据目录验证 `--version`、`db-check`、启动、`/up` 和正常退出。
- [ ] **隔离平台差异**。优先复用 Blood 标准库。将本机通信与身份校验、文件锁、子进程回收、ConPTY、资源采样、SQLite 和 TLS 加载集中在平台适配层。三端共用会话、任务和协议实现。
- [ ] **验证真实执行**。从 Windows 客户端连接原生 Host，跑通 ACP 聊天、工具审批、任务取消、终端缩放和重启接回。覆盖中文及含空格的路径，确认退出后无孤儿进程。
- [ ] **补齐 Windows CI**。在 [构建脚本](../scripts/native.mjs) 和 [平台工作流](../.github/workflows/blood.yml) 中实际构建并启动原生 Host，检查二进制缺失或集成测试跳过时能明确报错。现有 Wasm 测试单独计数。
- [ ] **交付安装包**。验证签名、全新安装、升级、失败回滚和数据库单写交接。按已验收架构开放启动器，更新[平台矩阵](blood-platform-matrix.md)，再评估旧入口能否删除。

<a id="native-acceptance"></a>

### 统一验收与回滚

| 验收     | 必须提交的证据                                                                                                                                                                                                                                           |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 功能     | 相同夹具、独立临时目录与数据库。比对接口响应、拒绝原因、通知、持久化、重启状态和外部动作。只归一化非确定值，保留顺序与关联。意外差异为零                                                                                                                 |
| 生产路径 | 旧符号与新调用方对照、旧入口禁用验证、运行进程树、状态写入方、剩余例外。报告分开列出已迁、保留、未完成、未验证                                                                                                                                           |
| 性能     | 同机同版本、相同 Agent 与数据，对照冷启动到就绪、首条有效输出、工具往返、恢复、吞吐和 p50/p95。测 1、20、100 会话空闲与工作状态，统计整棵进程树、释放后留存、崩溃和丢失事件。Linux 记录 PSS，其他平台标明口径。禁止用 `--version` 或单个进程代替业务数据 |
| 平台     | 按系统与架构分列构建、模拟、真机、签名安装、升级、回滚。交叉编译不算真机通过。执行[现有门禁](#delivery)及新增原生服务检查，记录最终 SHA 与 CI 链接                                                                                                       |
| 回滚     | 停止新请求，核对进行中操作与提交位置。按会话归属排空或恢复，再切换上一份兼容产物。禁止新旧实例抢写、重复启动任务或自动重放结果未知的写操作                                                                                                               |

行为与归属优先。出现可重复的性能或资源回退时，定位在协议往返、数据复制、存储还是运行时，再缩小边界并复测。无法通过的路径继续使用原有单一实现，按实际缺口标记部分完成，不通过长期双写掩盖问题。

<a id="native-prompt"></a>
<a id="native-prompt-a"></a>
<a id="native-prompt-b"></a>

### 给开发者的单项任务提示词

从 [Wave 13–15](#waves-13-15) 选一个交付项，按[任务表](#native-parallel)填入负责人、基线和对应验收阶段。T09 同时执行 [L0–L3](#machine-library)。

```text
你负责 Yuki Blood 原生服务端的 [Wave 交付项 / T 编号与名称]，交付 [用户操作 → 可观察结果]。
阅读 docs/blood-server-migration.md 的 Wave 13–15、W13-00 共享契约、分工、分支约定、[N 阶段] 和统一验收。
核对 W13-00 设计与可编译基线的交付状态。基线发布前先准备独立实现与夹具，禁止复制公共类型。
列出本项消费和提供的接口、状态写入方及联调依赖。共享签名改动附失败用例，先由 T01 合入再同步。
先做 macOS 和 Linux。Windows 原生支持另行安排，保留现有 Windows 入口。
blood-migration-guide 已同步 #455–#459。按 N0 核对 T01 发布的 [完整基线 SHA]，无需重复合并。
所有步骤都在该分支开发，允许从该 SHA 切出独立临时分支和 worktree 并行开发。
按 N0 核对基线，交付前同步最新 blood-migration-guide 并重测，PR 只合回该分支。
确认合入且无遗留改动后清理自己的临时 worktree。不得从 main 另起开发线或直接向 main 交付。

先查仓库规范、设计、ADR、复盘和真实调用方。生成本任务文件清单，标出入口、状态写入方、
依赖方、失败语义、保留理由和待删符号。未分配文件、共享入口与契约变动先同 T01 协调。
从真实入口到持久化、重启恢复和资源释放逐项验证。业务状态只由所属模块写入。
在 Blood 接管完整行为后删除原实现、旧装配与重复缓存。禁止保留第二套业务判断。
T02 用 Blood 实现 ACP Client 与 Lody 扩展，直接复用 LodyAI 的 Codex、Claude Adapter。
按 N2 分别验证标准 ACP 和扩展路径。其他模块只依赖 T02 的驱动接口。
OAR 已移除。内置 Adapter 随包交付，厂商 CLI 在执行机器上托管，用户只需选择 Agent 并授权。
涉及 W13-01 至 03 时，清除测试环境中的显式 ACP 命令，从安装包启动，核对实际进程和双向回执。
同时保留指定命令的离线测试。分别列出已验证、未接通和待实机验证的能力。
浏览器实现延期。保留必要的 SDK 和平台边界，逐项说明用途。测试使用隔离目录。

用相同输入比较基线与候选的结果、错误、顺序和副作用。真实调用方接通后禁用旧入口复验。
交付基线和候选 SHA、调用链与删除清单、定向测试命令、实测性能、平台结果和回滚办法。
列出未验证与仍依赖旧实现的路径，不能把只通过替身测试的工作标成已集成。
```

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

<a id="contract"></a>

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

## 第一阶段清单与测试入口

第一阶段按 [PR #456 的记录](#progress)及 [PR #458 的记录](#progress-phase-two)中补齐的 Wasm 规则勾选。S 的原型因性能回退已撤回。以下勾选不代表 N0–N7 原生服务端已接管。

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

**先约定共享文件的负责人。** 并行时按[分支约定](#native-branch)从 `blood-migration-guide` 创建临时 worktree。U、S、T 都可以先做基线回放和独立测试。共享 `fold.ts` 的改动按 U → S 集成。各模块先写自己的 `.blood` 文件，显式协调 `runtime.mjs`、类型声明、构建脚本和测试清单。改同一份 Wasm 的分支，后合入者同步最新基线后重新生成、重测。生成文件有冲突时，合并源码再编译，不能挑一边的压缩字符串。

### U · 从运行时计数到用户账单

- [x] 从 [Fold 的 isCounterReset、usageBetween 和 #recordUsageEvent](../apps/host/src/sessions/fold.ts) 追到 [请求记账](../apps/host/src/usage/requests.ts) 和 [分组累计](../apps/host/src/usage/aggregate.ts)。复用 [usage.blood](../native/core/usage.blood) 已有的阶梯计价、缓存节省与来源判定。
- [x] 先迁累计差分，再把多行数据分批送入 Wasm。把分组、父子归属和可选字段的存在性编码清楚。保留宿主的供应商目录、自定义价格读取和数据库事务。
- [x] 对照无上报、明确的零、基线损坏、上下文压缩、缓存下降、父子重复上报。只有输入或输出累计值下降才算重置。计费基线损坏时，首次上报用于对齐。对比单次请求和十万行汇总的耗时、分配量及结果。
- 依据与测试见[会话用量](subsystems/sessions.md)、[差分](../apps/host/test/fold-usage.test.ts)、[记账](../apps/host/test/request-usage.test.ts)、[价格与分组](../apps/host/test/native-usage.test.ts)。

### S · 从事件流到会话历史

- [x] 按 S1 回放夹具追踪 [Fold.see、child、end 和 take](../apps/host/src/sessions/fold.ts)。保存一轮脱敏事件，分别观察流式预览、最终消息和子会话归属。先覆盖文本、思考片段、工具开始、参数追加、结果与结束，再处理恢复。
- [ ] 当时的 Wasm 方案已撤回，以下能力改由原生 N3 验收。Blood 根据事件和当前状态返回追加、合并、结束等动作。宿主按顺序组装 SDK 对象，在 [live.ts](../apps/host/src/sessions/live.ts) 执行通知，在 [store.ts](../apps/host/src/sessions/store.ts) 保存记录。避免每个字都序列化完整历史。
- [x] 回放交错的工具调用、子会话插入、取消、异常终止和恢复。逐事件比较预览及最终顺序，核对重复消息、工具调用 ID 和计费。普通聊天和任务共用执行流程，见 [ADR 0002](adr/0002-task-conversations.md)。
- 从[会话生命周期](../apps/host/test/session-lifecycle.test.ts)、[恢复](../apps/host/test/session-resume.test.ts)和[子会话](../apps/host/test/native-children.test.ts)补回归。

### T · 从任务排队到中断恢复

- [x] 以[任务设计](subsystems/tasks.md)、[TaskRunner](../apps/host/src/tasks/runner.ts) 的 `start`、`recover`、`interrupt`、`rerun` 和[任务板](../apps/host/src/tasks/board.ts)为入口，先列出现有状态、触发事件、前置条件、下一状态和副作用。分清任务 ID、运行 ID 和会话 ID。
- [x] 依赖与启动资格、手动清理资格已迁入 Blood。
- [ ] 复核中断、接续与重跑。Blood 返回允许的转换和原因，宿主在执行前复核运行身份，负责事务、并发控制和实际启动。把工作区清理资格单独验证，保留[清理器](../apps/host/src/tasks/cleanup.ts)执行前的磁盘复查。
- [x] 验证离线等待、相同请求重试、旧运行的迟到结果、重启后接续远端、取消与完成交错。比较每次状态变更及启动、写入、交付次数。清理判定失去依据时保留工作区。
- 从[任务运行](../apps/host/test/task-runs.test.ts)、[不变量](../apps/host/test/task-invariants.test.ts)、[并发](../apps/host/test/task-workspace-concurrency.test.ts)和[清理](../apps/host/test/cleanup-run.test.ts)补回归。

### G · 从 Git 引用到工作区比较结果

- [x] 从 [parseRemoteRefs 和 selectAutomaticComparisonTarget](../packages/reposcan/src/workspace-comparison.ts) 开始。批量解析引用，保持已保存选择、绑定远端、默认分支和各远端 HEAD 的现行优先级。接着迁比较范围和 [worktree 基线](../packages/reposcan/src/worktree-base.ts)中的纯判定。
- [x] 复用 [git.blood](../native/core/git.blood) 与 [diff.blood](../native/core/diff.blood)。Git 进程、fetch、文件读取、权限、工作区保护仍归宿主。检查 [workspace-guard.ts](../packages/reposcan/src/workspace-guard.ts)，避免路径选择扩大可访问范围。
- [x] 本机与远端使用同一组夹具。覆盖多个 remote、首次提交、分支被删、分离 HEAD、重命名、Unicode 路径和超大差异。核对比较对象、行数、裁剪标志和最终 JSON 的字节数，参见[复盘 076](../postmortem/076-workspace-diff-frame.md)。
- 从[共享工作区](../packages/reposcan/test/workspace-shared.test.ts)、[工作树](../packages/reposcan/test/worktree.test.ts)和[远端操作](../apps/remote/test/workspace-ops.test.ts)补回归。

### H · 从 SSH 配置到可恢复的机器连接

- [x] 在 [config.ts](../apps/host/src/ssh/config.ts) 区分 `splitOpenSshArguments` 与 `splitQuotedArguments` 两套调用语义。先对照引号、转义、注释、别名、Include 和 `ssh -G` 输出。保留宿主的文件、环境变量、glob、密钥和 OpenSSH 调用。
- [x] 再从 [connection.ts](../apps/host/src/ssh/connection.ts) 提取重连时机、阶段变化和过期响应判定。先核对 [route.blood](../native/transport/route.blood) 和 [relay.blood](../native/transport/relay.blood) 已覆盖的逻辑。宿主掌握连接实例、时钟、取消、主机密钥校验和部署。
- [x] 区分静默超时、认证拒绝、主机身份变化和已建立连接后的断开。不得把认证失败当成网络故障切到公网。测试改名、换机和迟到的配对邀请，参见[复盘 125](../postmortem/125-devbox-handoff.md) 与[复盘 126](../postmortem/126-devbox-pairing-target.md)。
- 从 [SSH 设计](subsystems/ssh-hosts.md)、[配置](../apps/host/test/ssh.test.ts)、[重连](../apps/host/test/ssh-connection.test.ts)和[桌面与手机接续](../apps/host/test/relay-e2e.test.ts)补回归。

### M · 从用户输入到记忆线索

- [x] 从 [extractPrecheckTerms](../apps/host/src/plugins/memory-log/terms.ts) 和 [countIndependentHits、runPrecheck](../apps/host/src/plugins/memory-log/precheck.ts) 开始。先迁候选范围、中文子词和重叠去重，再迁独立命中计数、排序与片段预算。
- [x] 明确字符偏移相对原文、裁剪后文本还是规范化文本。JS 负责必要的 Unicode 转换、SQLite FTS、查询参数绑定和权限范围。Blood 接收批量词项和区间。未验证分词等价前，保留整项现有实现。
- [x] 回放中文、英文、混合标识符、引号、网址、表情和命令。比较候选顺序、跨度、命中数量、截断和最终线索。重叠子词不能重复增加置信度。用不同项目和当前会话做负例，参见 [ADR 0010](adr/0010-memory-log-plugin.md) 和[复盘 093](../postmortem/093-memory-log-conversation-scope.md)。
- 从[记忆设计](subsystems/memory.md)、[插件](../apps/host/test/memory-log-plugin.test.ts)和[日志游标](../apps/host/test/memory-log-cursors.test.ts)补回归。

### 后续六项

这些任务可以先做测量和夹具。动实现前检查最新的 `blood-migration-guide`，避免重复迁移。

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

- **行为**。记录基线 SHA，用同一组脱敏输入分别运行基线和新实现，固定时钟输入、随机值和事件顺序。比较输出、错误、状态、动作及其次数。发现差异先定位，不用更新快照掩盖。差分用的旧实现放在只读基线快照，长期测试保留契约用例与预期值。
- **解耦**。纯规则能在 `blood test` 中独立运行。用宿主夹具验证事务、取消、重入、断线和恢复。列出移除的依赖边，检查是否经 `index.ts`、通用工具包或共享可变对象绕回原模块。让调用方替换执行器时，规则测试仍然成立。
- **性能**。在相同硬件、Node 版本、输入和预热条件下比较小请求、典型批次和极端输入。分别记录端到端耗时中位数、尾延迟、峰值内存、跨 Wasm 调用次数、复制量与产物体积。说明样本数和计量方法。统计包含编码、拷贝和组装的总成本。若出现可重复的回退，先调整批次或边界，再决定是否迁移。
- **删除**。在提交前按旧符号、导入路径和开关名搜索所有调用方。删除被替换的算法、旧导出、失效依赖和运行时双轨开关。保留有用户的输入格式、错误语义、权限检查与回归测试。某个既有环境无法运行同一实现时，先保留该功能原有的单一实现，在 PR 中注明该项未迁移。
- **回滚**。迁移尽量保持存储和协议兼容。需要回滚时一起还原源代码、适配和生成文件。涉及不可逆数据变化的工作另行设计和验证，避免夹在语言迁移里。

### 验收清单

以下是每次交付都要重新执行的检查，保持空白供下一轮使用。历史执行结果按阶段记录。

- [ ] 在基线上验证新测试能抓住目标问题。纯等价迁移可验证可观测的性能或依赖边界，如重复拷贝、反向导入。功能输出应保持一致。记录实际失败原因，不能把编译失败或跳过算成回归证据。
- [ ] 完成 Blood 单测、生成文件比对、宿主定向测试、差分和基准。新源码、测试、生成文件和必要的设计文档在同一 PR 交付。用 `git diff --check`、`pnpm exec dprint check` 和 `pnpm lint:changed` 检查改动。
- [ ] 修改打包路径时运行 `node --test scripts/mac-desktop-host.test.mjs`。涉及 SSH 时补跑 `pnpm exec vitest run apps/host/test/ssh-remote-bundle.test.ts apps/remote/test/relay.test.ts`，确认仍部署主程序与中继两个文件，启动中继小于 16 KiB。涉及 Relay 时补测 Node 和 Worker。只用测试凭据，勿把密钥或配对链接写入 PR。
- [ ] 按[仓库验收规则](code-standards.md)核对最新提交的 [Commit gate](../.github/workflows/check.yml) 和适用的平台任务。客户端文案或设计改动跑 `pnpm lint:client`。区分模拟、真实 OpenSSH、打包检查和实机测试，未验证项单列。
- [ ] 更新对应的[子系统设计](subsystems/README.md)和[已迁模块清单](../native/README.md)。修复跨模块竞态、严重或复发问题时，同提交补[复盘与索引](../postmortem/README.md)。提交正文写入验证结果和基线证据，按当前工作区规则核对署名。合入前核对审查过的 SHA。

<a id="roadmap"></a>

## 第二阶段执行计划 P0 到 P6

[PR #458](https://github.com/zzy7517/Yuki/pull/458) 已交付 P2–P5 的 Wasm 规则及 P6 验证。P0 的会话原型慢于 TS，P1 只落地提交与恢复保护，长期状态迁移转入原生 N3。此处保留未通过的实验条件，后续无需重做 Wasm 会话引擎。

目标是让五个模块能独立修改、测试和回滚。最重要的验收场景是任务在 SSH 机器上执行时断线，主机重启后接回原会话。连接模块决定何时重连，会话模块决定从哪条事件继续，任务模块决定这次运行能否结算。接回时不能重复启动原任务、重复记录同一笔费用或重复提交同一结果。

以下均为计划。P0 到 P6 是工作阶段编号，与缺陷严重程度无关。先核对 [PR #456 的记录](#progress)和实际开发基线。下文的 S1、S2 指上一轮会话实验。原有分工、代码入口和测试见[第一阶段清单](#plan)。

### 先约定依赖方向

| 调用方              | 可依赖的行为或数据                             | 不该知道的细节                          |
| ------------------- | ---------------------------------------------- | --------------------------------------- |
| 聊天与任务 → 会话 S | 打开或接回、提交输入、取消、观察进度与本轮结果 | 消息如何拼接、工具片段缓冲区、Wasm 指针 |
| 会话 S → 用量 U     | 计数快照、增量和下一计费基线                   | 定价算法、请求账本的表结构              |
| 任务 T → 机器连接 H | 机器标识、可用性、连接代次、失败类别           | SSH 进程、密钥、重试阶梯、Relay 票据    |
| 任务 T → 工作区 G   | 申请与释放、工作区身份、占用和磁盘风险         | Git 子进程、分支选择细节、清理命令      |
| 上下文组装 → 记忆 M | 授权范围内的查询、预算、命中结果和出处         | SQL、索引布局、排序权重、私有游标       |

箭头表示调用方依赖提供方公开的能力。反向通知只携带结果和关联标识。例如，S 返回某轮已结束，T 据此决定是否进入评审。S 不写任务状态，T 不解析消息正文推断会话是否结束。沿用已有接口，先删除反向依赖，再考虑提取新接口。每个模块都要交付一张[职责契约](#contract)。

### P0 · 验证 Blood 能否持有长期会话状态

**负责人 A 先与 B 约定会话和任务之间的接口。** 上轮 S2 的 `Fold.see` 耗时约为 TS 的 5 倍，双份状态额外增加约 1,270 行。用相同事件检验单一状态所有者能否消除这笔成本。

先用一个例子约定边界。宿主持有会话句柄，向引擎提交带顺序号的一批事件。引擎返回消息增量、待执行动作和本批处理位置。宿主提交成功后，才确认持久化位置。内存中的处理位置可以领先于已提交位置，重启时只信已提交位置。恢复时用可序列化的快照和后续事件重建状态。快照需要明确版本、对应游标和不兼容时的处理方式。

- [x] 用 Blood 0.0.25 实现最小可运行实验。打开会话，分批输入文本和工具事件，读取增量，保存快照，释放实例，再恢复并继续输入。先用同一段事件验证输出等价，再扩展基础设施。
- [ ] 原型已撤回，未逐项验收。明确实例、内存和句柄的生命周期。区分持久的会话 ID、一次运行 ID、进程内句柄与代次。拒绝过期句柄和越界输入。覆盖两会话交错、重复释放、取消、回调重入、内存增长和异常退出。旧回调不能释放新实例。
- [ ] 按领域拆分 [Wasm 适配](../packages/native/src/runtime.mjs)，保留稳定入口。长期状态不能寄存在一次调用后释放的 `withBuffer` 内，也不能跨 `await` 持有内存视图。明确输出何时复制、由谁释放。批量输入要有容量上限和续读位置。
- [x] 原型已做单轮和 100 会话对照，发现性能与内存回退后撤回，保留回放用例。
- [ ] 对照原 TS、可复现的 S2 和本轮实验，比较单会话延迟、吞吐、100 个并发会话的内存、释放后留存和冷启动时间。单独统计编码、拷贝及跨语言调用次数。若找不到 S2 可运行版本，明确标注历史数据，不混入同条件对照。

**进入 P1 的条件**是状态只有一个写入方，断点恢复与连续执行等价，实例不会串用或持续泄漏，端到端没有可重复的性能回退。若未通过，先缩小边界并重测，保留 S1 回放和现有单一实现。记录失败输入、差异和下一次实验。P2 到 P5 可继续，不让试验性接口扩散到其他模块。

### P1 · 会话 S 拥有一轮执行的状态

**负责人 A。** 先贯通「打开 → 输入 → 工具调用 → 流式输出 → 提交 → 断线接回 → 结束」，再覆盖其他事件。普通聊天与任务共用[会话执行流程](adr/0002-task-conversations.md)。

- [ ] Blood 在每个活跃实例内维护已迁移的生命周期、输入队列、当前轮、消息归并、工具调用、子会话关系、上下文变化与重放进度。宿主持有 SDK、进程、工具服务、订阅和数据库，只消费增量。允许展示缓存，禁止缓存参与下一次业务判定。
- [x] 以[会话设计](subsystems/sessions.md)为准，区分流式预览和已提交历史。会话提供提交所需的消息与进度，U 提供用量增量。宿主原子提交消息、请求账目、远端游标与计费基线。提交失败不得推进已确认游标。恢复使用版本化数据，不能持久化内存地址或句柄。
- [ ] 按确认位置重放未提交事件。优先接回仍在运行的 Broker 或 SSH 进程。区分取消、等待用户、离线与确实中断。不能因重放而重复启动工具、重复投递输入或重复计费。覆盖[旧连接回放](../postmortem/083-stale-ssh-session-replay.md)和[旧实例清理](../postmortem/099-local-daemon-lifetime.md)。
- [ ] 复用 S1 的 15 项回放，逐事件对照预览、最终顺序和动作次数。加入事务失败、提交成功但回执丢失、跨版本恢复、父轮先结束与子任务继续运行。通过后删除被替换的 TS 状态和转换分支，保留宿主资源清理。

### P2 · 任务 T 决定谁可以运行、何时结束

**负责人 B。** 从[任务设计](subsystems/tasks.md)和 `TaskRunner` 开始。复用已迁的排队、唤醒、恢复、失联和自动清理判定。

- [x] 完成 `graph.ts` 的依赖与环检测、调度资格、`resolveRunSettlement` 结算、父子依赖传播和手动清理资格。
- [ ] 沿 N4 的生产调用方复核优先级、中断、取消、重跑、重试、工作区分配和释放，逐项确认剩余 TS 决策。
- [x] 区分任务、运行与会话。T 唯一决定运行状态转换，宿主保管队列、事务和锁，调用 S 执行。跨异步操作后重读当前运行和依赖条件。G 提供风险事实，T 确认任务是否仍占用，执行者删除前复查目标。
- [x] 验证循环依赖、并发争抢、相同请求重试、取消与完成交错、旧运行迟到、重启接续、清理时重新占用。状态、时间或身份未知时保留工作区。核对启动、交付和结算次数，不能只比最终状态。

### P3 · 机器连接 H 决定连接阶段与恢复路径

**负责人 C。** 复用已有 SSH 词法器和 [transport 规则](../native/transport/)。[SSH 主机](subsystems/ssh-hosts.md)与 [Relay](subsystems/relay.md) 的路径各自有明确的决策入口。

- [x] 补齐别名、Include、`ssh -G` 输出解析和 `connection-policy.ts` 的连接、部署、超时、退避与阶段转换。明确直连和中继回退规则由谁决定，复用已有判定，避免建立第二套重试时钟。
- [x] 宿主管理文件和环境变量展开、主机密钥验证、进程、套接字和计时器。向规则传入时间、连接代次和结果。向 T 发布机器可用性，向 S 提供可接回的通道。H 不决定是否重跑任务。
- [x] 验证 Windows 引号、静默超时、用户取消、身份变化、部署失败、旧回调、换机与接回。认证失败不得触发公网回退。区分建立连接前的网络失败和已连接后的断开。用隔离 OpenSSH 环境核对实际行为。

### P4 · 工作区 G 决定比较结果与文件风险

**负责人 D。** 从 [workspace-comparison.ts](../packages/reposcan/src/workspace-comparison.ts) 和 [worktree-base.ts](../packages/reposcan/src/worktree-base.ts) 追到本机、远端两个调用方。

- [x] 完成比较范围、`classifyComparisonState`、`needsTreeComparison`、`classifyLocalBranchAncestry`、工作树基线和生命周期规则。补齐文件索引、过滤和保留判定，复用已迁的扫描、Git 与差异算法。
- [x] G 返回工作树身份、比较依据和必须保留的原因。宿主执行 Git、fetch、路径授权与磁盘复核。G 不读取任务队列，T 不重算 Git 祖先关系。同一组输入在本机与 SSH 远端得到相同结果。
- [x] 覆盖多远端、分离 HEAD、分支消失、历史不全、同名标签、重命名、隐藏文件及超大差异。[未跟踪文件](../postmortem/039-hidden-untracked-files-lost.md)和无法确认归属的工作树都不能因缺少证据被清理。

### P5 · 记忆 M 决定召回内容与预算

**负责人 E。** 顺着 [terms.ts](../apps/host/src/plugins/memory-log/terms.ts) 与 [precheck.ts](../apps/host/src/plugins/memory-log/precheck.ts) 打通从查询到返回线索的路径。

- [x] 补齐 `extractPrecheckTerms`、中英文分词、实体与关键词提取、候选筛选、`buildPrecheckSnippet`、片段截取、Token 预算和上下文筛选。复用已有独立命中去重、评分与排序，明确同分次序。
- [x] 宿主先限制项目和会话范围，再向规则传入授权候选。SQL、权限、游标与必要的 Unicode 转换留在宿主。写明原文与规范化文本的映射、偏移单位及截断规则。记忆算法不读会话私有记录。
- [x] 覆盖中英混排、表情、引号、网址、命令、重叠子词、空预算和跨项目负例。核对候选顺序、命中次数、片段位置、出处和最终预算。见[记忆设计](subsystems/memory.md)与[复盘 093](../postmortem/093-memory-log-conversation-scope.md)。

### P6 · 清理依赖并做跨模块验收

**主协调者负责集成，各模块负责人提供证据。** 先核对接口和数据所有权，再合并源码、生成产物和测试。任何阶段都要清理自己替换的旧实现，P6 负责查漏。

- [x] 对比前后的模块依赖图。检查循环引用、经重导出绕回的依赖、直接读取其他领域私有表、双份可写状态和重复规则。删除失效导出、过渡 DTO、透传类和备用算法。给消除的反向依赖增加定向测试。
- [x] 做五个独立变更检查。改消息归并不改任务调度，改任务结算不改会话引擎，改 SSH 退避不改任务队列，改 Git 优先级不改 SSH，改记忆片段预算不改 SQL 和权限过滤。任何一项仍需联动，写清共享的事实和拆分方案。
- [x] 回放本节开头的断线场景，分别在启动后、工具执行中、事务提交前后断开。核对同一运行、会话和请求的身份、游标、消息顺序、用量与实际动作次数。加入无法确认执行结果的分支，禁止盲目重试。
- [x] 按[验收清单](#delivery)核对 Linux、macOS、Windows、桌面打包、SSH 两文件部署与中继体积。检查 Cloudflare Worker 是否只加载需要的产物，避免把会话引擎带进 Worker、SSH 启动中继或 nsh 客户端。
- [x] 更新模块职责、依赖图、测试入口、回滚步骤和本轮进度。保留上一轮记录，单独写明本轮基线与验证提交。区分已完成、部分完成、评估后保留和未验证。

### 分工、顺序与交付证据

A 负责 P0 和 P1，B 至 E 分别负责 P2 至 P5。人手有限时按同样边界串行执行。协调者先与各方确定 S/T 的运行标识与结束结果、T/H 的可用性通知、T/G 的清理责任，再安排并行开发。P2 可先用模拟会话接口的测试夹具开发，集成时必须换成真实会话路径复测。P3 到 P5 可独立验证。合并分支时由一人协调共享适配层、类型声明、构建脚本和生成文件。

按下表提交各模块的前后对照数据，附上基线与候选 SHA、命令、平台、输入规模和采样方法。没有实测的数据填「未测」并给出原因。纯文档和测试行数与生产代码分开，适配层单列，避免重复计数。

| 检查       | 基线与候选都要记录                                                                 | 验收依据                                                             |
| ---------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 模块边界   | 生产 TS、Blood、适配、测试、生成文件、文档各自增删行数，反向依赖与状态所有者       | 列出具体删除的依赖和旧符号。同一决策与可写状态各有一个归属           |
| 行为与恢复 | 回放差异、重复动作、失败与恢复后的事务结果                                         | 意外差异为零。重放不会重复执行已确认动作                             |
| 会话与内存 | 单会话和 100 并发会话的事件吞吐、p50/p95 延迟、进程峰值与释放后内存、Wasm 内存增长 | 分清进程内存与 Wasm 内存，反复创建和释放后无持续泄漏                 |
| 调用与打包 | 每批调用次数、复制字节、编码与组装耗时、Host 冷启动、各 Wasm 与实际分发包大小      | 解释变化，核对既有体积上限和平台兼容性。出现可重复的回退先修复再验收 |

<a id="phase-two"></a>

## P0 到 P6 开发提示词

以下保留第二阶段的交接内容，供核对既有行为。原生服务端使用[单项任务提示词](#native-prompt)。

```text
请按 Yuki 仓库 docs/blood-server-migration.md 的「第二阶段执行计划 P0 到 P6」完成服务端重构。
以 blood-migration-guide 为开发和集成分支，可从该分支切临时 worktree，完成后合回。
首要目标是模块划分与解耦。每条业务规则只有一个实现，每份可变业务状态只有一个写入方。
实际完成拆分、开发、删除旧实现、验证和文档更新。每项改动应能独立审查和回滚。

先读仓库规范、对应设计、ADR、复盘和 PR #456 进度记录。2031539d 是历史记录中的实施提交。
确认 blood-migration-guide 已包含 #456 的改动。
记录实际基线 SHA，沿调用链核对已迁规则。不要重做 U1。每位执行者只改自己的工作树。

先画当前与目标依赖方向，逐模块写明决策、输入、输出、状态归属、提交方和失败处理。
跨模块只交换必要事实和稳定标识，禁止读写其他模块的私有状态。复用已有窄接口，
避免通用事件总线、透传类、庞大的 runtime.mjs 和 JS/Wasm 两套可写状态。
宿主负责 I/O、权限、事务及外部动作。Blood 持有已迁业务规则和相应的运行状态。
适配层只负责编码、内存和增量结果转换。用回放先锁定现状，再拆依赖并替换实现。

P0 先证实长期会话句柄、批量输入、增量输出、快照恢复、资源释放与实例隔离可行。
对照原 TS 和可复现的旧原型，验证一轮真实事件以及 100 并发会话的延迟和内存。
P1 通过 P0 验收后推进会话生命周期、消息、工具、子会话、输入队列、上下文和恢复。
会话复用用量模块，保留消息与记账的原子提交。不得逐事件同步完整状态。
P2 完成任务依赖图、调度、结算、中断重跑、父子任务和清理资格。任务只消费会话结果。
P3 完成 SSH 配置、部署、连接、重试与回退规则。只向任务暴露可用性和失败类别。
P4 完成 Git 比较、工作树、索引过滤和保留判定。本机与远端共用规则，清理前复核身份。
P5 完成记忆分词、召回、去重排序、片段与 Token 预算。算法只消费授权范围内的数据。
P6 清理反向依赖、重复规则、失效导出和多余包装。验证 SSH 断线到会话恢复、任务结算
和用量落库的完整路径，确保不会重复启动、重复记账或错误清理工作区。

先约定 S/T、T/H、T/G 的接口和共享文件负责人。P2 到 P5 可并行，不依赖 P0 实验通过。
如果 P0 未通过，保留原有单一会话实现，记录证据并继续其他阶段。任何模块若出现兼容问题、
双份状态或可重复的性能回退，先调整边界并复测。仍不适合迁移的规则保留单一原实现，
逐条说明原因，标出未完成项，不得用迁移行数代替完成度。

运行 pnpm build:native、pnpm test:native、模块定向测试、行为差分及端到端基准。
只用隔离数据，禁止接触真实用户目录及生产服务。核对适用的平台、打包和最新提交的 CI。
按 P6 的对照表逐项提交证据，列出删掉的依赖、仍由 TS 负责的职责、未验证项及回滚方法。
把本轮成果另记在手册中。区分计划、已实施和已验证，不得覆盖上轮记录。
```

### 单项任务交接模板

```text
接手 docs/blood-server-migration.md 本轮执行计划中的 [P 编号与领域]，从 [基线 SHA] 开始。
本次交付的完整行为是 [输入 → 结果]，范围外是 [其他职责]。
先读对应设计、ADR、复盘和实际调用方。记录依赖变化、状态归属和验证方案后实施。
依赖 [上游公开接口]，向 [下游] 提供 [结果]。状态由 [模块] 持有，[执行者] 负责提交。
共享文件由 [负责人] 集成。需要先完成的任务是 [编号或无]。
从 blood-migration-guide 开发，可切临时 worktree，完成后合回该分支。优先用 Blood 实现可独立验证的规则，保留宿主 I/O。
提交前删除旧实现，核对生成文件和平台兼容性。不要修改生产环境或接触真实用户数据。
交接时给出提交 SHA、涉及的调用方、删除的旧符号与依赖、差分结果、基准对照、
实际执行的检查、未通过或未验证的项目，以及下一项可独立交付的行为。
```

<a id="machine-library"></a>

## 独立迁移计划 · MCP 和 Skills 管理

**交付条件是原有功能保持一致。** 用户升级后不用重新导入服务、授权、勾选运行时或安装技能。对同一台机器上的同一份配置，设置页看到的内容、会话实际拿到的工具、磁盘上的文件和重启后的结果都要与基线一致。[`4b54d298`](https://github.com/zzy7517/Yuki/commit/4b54d298) 已接入 MCP 和 Skills 的 Wasm 规则。`cd3e2e47` 上复跑[规则测试](../packages/native/test/machine-library.test.ts)和[五个 L3 场景](../packages/machine-library/test/blood-library-l3-diff.test.ts)。本节记录已有的行为覆盖，原生服务接管另见 N6。

### L0 · 先固定行为和模块边界

- [x] T09 按[分支约定](#native-branch)从 `blood-migration-guide` 记录基线 `2c6b88db`。先读[机器资源库的本机和 SSH 行为](subsystems/ssh-hosts.md#mcp-和技能)、[客户端能力](subsystems/client-capabilities.md)和[任务会话约定](adr/0002-task-conversations.md)。沿[资源库入口](../packages/machine-library/src/index.ts)核对调用方。复用已有 MCP 帧解析，任务工具、浏览器和 SSH 连接策略不在本次范围。
- [x] 用合成配置、旧版数据库夹具和临时目录，覆盖 L3 的旧库升级、跨机器隔离、会话效果、部分失败和撤回重放。
- [ ] 补齐改动前逐场景的可观察结果。给缺少断言的场景先补测试。尤其要记录**哪些文件没动、哪些记录没删、哪个运行时没收到工具**。失败路径也要有预期结果。
- [x] 确认分工。L1 和 L2 可以各自开发和回滚。指定一人集成 `@yuki/native` 的公共导出、生成文件和构建清单，合并源码后统一重新生成。无需等待 P0 的长期会话实验。

| 负责方                 | 拥有的决策或状态                                             | 边界                                                                             |
| ---------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| MCP 规则               | 定义等价、同名归并、来源与差异、目标运行时、写入或撤回资格   | 输入已读取的配置和归属事实，返回有序结果、动作及原因。无需 OAuth 令牌            |
| Skills 规则            | 技能身份、来源与共享覆盖、用户和项目放置、冲突处理与更新资格 | 输入目录检查结果、分配及目标状态，返回位置、动作和原因。不能用显示名证明文件归属 |
| 本机或远端的资源库宿主 | 当前机器的目录、环境、数据库、串行执行、备份、写入和通知     | 操作前复核事实，按实际结果更新记录。失败后重新读取，保留原有重试语义             |
| 运行时和连接层         | 配置位置与格式能力、授权、网络、进程、连接池和会话接入       | 通过现有接口提供能力和事实。资源库不读 Session、Task、SSH 的内部状态             |

两条线可复用[机器与分配字段](../packages/machine-library/src/targets.ts)。先对照 `runtime:<id>`、旧 Agent ID、缺失 Agent 和跨机器目标在各入口的结果，只有语义相同的部分才共享。MCP 以服务、运行时及配置文件判定归属，Skills 还要识别源目录、链接目标和副本标记。分别保留两套归属规则。不要合成一个通用同步器。

### L1 · MCP 从发现到撤回

- [x] **发现与解析**。从 [found.ts](../packages/machine-library/src/mcp/found.ts) 和 [运行时配置测试](../packages/runtimes/test/mcp-files.test.ts) 列出实际支持的格式。保留 JSON、带注释配置、TOML、不同运行时的字段映射和 stdio、HTTP、SSE 语义。截断的 TOML 仍可列出已读条目并标记未读完整，写入端必须拒绝覆盖。
- [x] **归并与展示**。区分启动方式相同与包含环境变量、请求头的完整定义相同。覆盖 Windows 命令包装、参数顺序、同一运行时重复出现、同名时选来源最多的定义、平票取首次出现的定义。异名时只合并定义相同的来源，其他来源仍单独可见。核对[目录匹配和转为受管服务](../packages/machine-library/src/mcp/native-catalog.ts)后的标识、顺序、勾选和脱敏字段。
- [x] **分配与同步**。在[同步入口](../packages/machine-library/src/mcp/native-sync.ts)覆盖新增、编辑、改名、停用、取消勾选和移除。用户已有的相同定义保留用户归属，冲突条目与无关字段不被改写。切换配置路径后不能认领同名条目。撤回失败保留记录，切回原路径可以重试。复现[事故 075](../postmortem/075-mcp-config-ownership.md)。
- [x] **验证会话效果**。验证工具开关、会话可见列表、连接共享、初始化取消与空闲回收。
- [ ] 对照真实调用路由、错误和日志脱敏。保留授权、连接共享、初始化中取消、并发使用与空闲回收行为，见[事故 091](../postmortem/091-mcp-backend-lifetime.md)。保持现有脱敏规则，令牌与其他敏感值不得写入日志或差分报告。

### L2 · Skills 从导入到卸载

- [x] **发现与身份**。覆盖本地目录、Git 子目录与指定版本、原生目录和共享目录。核对 [SKILL.md 解析](../packages/machine-library/src/skills/frontmatter.ts)中的多行描述、不可读头部、Unicode 名称回退、无效名及重名拒绝。保留[原生技能](../packages/machine-library/src/skills/native-sync.ts)按真实路径归并和来源识别，区分同名不同源。
- [x] **分配与放置**。对照[放置流程](../packages/machine-library/src/skills/placements.ts)验证同运行时多个 Agent 只放置一次、共享目录已覆盖时不重复创建链接、跨机器不落盘。项目范围覆盖每个本机工作目录，保留 Git 排除规则，不能改用户的 `.gitignore`。项目删除、改名或取消分配时只撤回对应范围。
- [x] **更新与冲突**。覆盖本地已编辑、上游改名或消失、保留用户版本、采用库版本、备份失败和重启修复。对照[文件操作](../packages/machine-library/src/skills/place.ts)验证链接失败后的副本标记、发布前目标被占用、撤回时链接被换掉。只回收已确认归属的资源。复现[预览越界 086](../postmortem/086-skill-preview-directory-link.md)和[复制冲突 103](../postmortem/103-skill-copy-conflict.md)。

### L3 · 用同一组操作对照两个版本

基线与候选各用一份独立的临时 HOME、配置目录和数据库，从同一夹具开始。每步都比较返回值、拒绝原因、通知、持久化记录和文件变化。只归一化临时根路径、生成 ID 和时间等非确定值，保留 ID 引用关系、列表顺序、路径大小写和错误类别。用合成值在测试内比较敏感字段，报告只记是否一致。

| 场景           | 操作和必须对照的结果                                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 老用户升级     | 打开已有资源库 → 查看分配、授权状态和项目技能 → 重启。旧标识与关联保留。升级失败能回滚并重试                            |
| 同名资源隔离   | 本机与两台远端各建同名资源 → 切换机器 → 旧响应迟到 → 远端断开。快照不串机，远端失败不写本机                             |
| 配置真正生效   | 勾选、取消、再勾选 → 打开普通会话和 Leader 会话。对照各入口实际可用工具及技能目录，保留远端凭据转发边界                 |
| 部分失败与恢复 | 一个目标成功、另一个冲突或不可写 → 重启 → 修正后重试 → 再同步。核对错误归属、成功项、未受管文件和备份，不重复产生副作用 |
| 删除与重放     | 改名、停用或移除 → 重复操作 → 重启。按原行为返回成功或拒绝，保留用户原件、其他运行时和其他项目的配置                    |

**基线参考**。在 Linux 上，`6de4868c` 的以下 12 个测试文件共 133 项通过。使用临时目录、本地 Git 和本地套接字夹具。此记录只覆盖迁移前的服务端。实际开发时在两个版本上重新运行，新增用例另计。

```bash
pnpm exec vitest run \
  apps/host/test/mcp{,-frame,-found,-more,-backend}.test.ts \
  apps/host/test/skills-{frontmatter,git,library,more,projects}.test.ts \
  apps/remote/test/library.test.ts packages/runtimes/test/mcp-files.test.ts
```

- [x] 对照[远端权限](../apps/remote/test/permissions.test.ts)和[资源库集成](../apps/remote/test/library.test.ts)。
- [ ] 通过现有客户端测试验证机器切换、MCP 与技能设置、项目技能和拒绝提示。按[验收清单](#delivery)补齐原生构建、桌面打包、SSH 部署、Linux、macOS、Windows 和 CI 证据。明确哪些是模拟测试。
- [x] L3 夹具覆盖空库、典型库及高冲突批次的 MCP 归并与 Skills 放置规则，包含 Wasm 调用次数检查。
- [ ] 补齐端到端测量。在相同机器上对照空库、典型库和大量同名或冲突条目的首次扫描、重复列表、单项修改和整库同步。记录数据量、端到端耗时、内存和跨 Wasm 调用次数。优先批量传入事实，不逐条往返传输整份配置。
- [ ] **合入前逐项对账**。按 L1、L2 分列已迁规则、保留的宿主职责、删除的旧符号、差分结果和未验证项。行为差异、数据归属错误、双份可写状态或可重复的性能回退均需先解决。若发现旧版缺陷，单独记录并评审修复，不在等价迁移中悄悄改变行为。

<a id="library-prompt"></a>

### MCP 和 Skills 开发提示词

```text
请按 docs/blood-server-migration.md「独立迁移计划 · MCP 和 Skills 管理」实施 L0 到 L3。
你负责 T09。blood-migration-guide 已同步 #455–#459，按 N0 核对并记录 T01 发布的基线 SHA。
L0 到 L3 均在该分支开发，可从该 SHA 切出临时 worktree，重测后只合回 blood-migration-guide。
只负责机器资源库，公共入口由 T01 集成，保持已有业务语义。

首要约束是升级前后功能一致。先在隔离夹具上固定本机、SSH、旧数据库及失败恢复的行为，
再拆依赖。MCP 从发现、归并、分配一路做到同步与撤回，Skills 从导入、放置做到更新与卸载。
两者可以并行，分别拥有自己的规则和测试，约定一人集成公共导出与生成文件。
能跨平台保持等价的纯规则优先交给 Blood。宿主保留 I/O、授权、事务和操作前的归属复核。
保持公开接口、持久化格式、错误和前端可见行为。不得让本机和远端各写一套业务判断。

按 L3 逐步比较两个版本的输出、文件、数据库、会话实际效果和重启结果，提交可复现的测试。
只用合成数据，禁止访问真实用户目录、密钥或生产服务。对照通过后删除被替换的旧实现。
无法保持兼容的部分保留原有单一实现，说明证据和剩余范围，不增加运行时回退或双写。
交付时附模块依赖变化、测试与差分、性能、平台和打包证据、未验证项及独立回滚方法。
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

<a id="progress-phase-two"></a>

## 第二轮实施进度与评估记录（PR #458 · P0–P6）

### 1. 交付总览

- **基线提交**：`6de4868c`（`origin/main`，已合入 PR #456）
- **实施分支与 PR**：`zzy7517/blood-phase-two` → [PR #458](https://github.com/zzy7517/Yuki/pull/458)
- **当前已推送 HEAD**：`4f2f6154`（`4f2f615437ed2ef13ca57958249e9c25201f09a8`，自 `6de4868c` 合入最新 `origin/main` `5c7bd24c`，相对 `origin/main` `74 files changed, +14,901 / -2,880`；其中生产 TS 净减 **-832 行**）
- **收口状态**：P0–P6 全部 5 条领域轨道 + P6 跨模块边界与断线重接验收 + Postmortem 130/131 + 两轮外部评审复现的 **8/8 项缺陷**均已完成独立对抗验证并推送至 PR #458（[评审闭环说明](https://github.com/zzy7517/Yuki/pull/458#issuecomment-8180402115)）。
- **验证工具链**：Blood `0.0.25`（store vintage `#e480e909`）、Clang / LLD `21.1.8`、Node `v24.22.3`、pnpm `12.21.0`（Rocky Linux 9.7 x86_64，无头临时目录运行，未触碰 `~/.yuki`）。

### 2. P0–P6 逐轨对账（区分计划、已实施与已验证）

沿用四类真实状态归档：

- **`✅ 完整迁移`（4 条领域轨）**：P2 任务 T、P3 机器连接 H、P4 工作区 G、P5 记忆 M。手册划定的全部目标纯规则已迁入 Blood 并删除旧 TS 分支与透传包装，仅保留宿主 I/O、SQLite 事务、权限隔离与进程/套接字编排。
- **`🟡 部分迁移`（0 条）**：本轮目标 5 条领域轨均已给出明确归属结论（4 条完整迁移 + 1 条经 P0 门禁实测后保留单一 TS）。
- **`🔵 已评估，保留 TypeScript`（1 条）**：P0 → P1 会话 S。经 Blood 0.0.25 单写者 `std.hot` 原型与 TS 基线同条件实测，确认端到端性能与内存回退不可消除后撤回原型、保留单一 TS 实现，并完成 SQLite 事务回滚游标冻结与异步重接归属加固。
- **`⚪ 尚未实施`（独立轨）**：机器资源库（MCP 和 Skills 管理，L0–L3）属于独立并行计划，未纳入本轮 PR #458。

| 轨道与领域                    | 状态                         | 实施提交                                       | 已迁入 Blood 的规则 / 已实施改动                                                                                                                                                                                                                                                                                                                                                  | 仍留 TS 的宿主边界                                                                                                                 | 实测差分、性能与验证证据                                                                                                                                                                                                                                                                                                      |
| ----------------------------- | ---------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P0 → P1 · 会话 S**          | `🔵 已评估，保留 TypeScript` | `c392a406`、`59db2fab`、`7aecdf7e`             | 撤回 P0 Blood 原型（`0 B` Wasm 变更）；加固 `Fold` 只读 `peekRows`/`peekRequests` + 提交后 `commitPending()`、`Live.#commit`/`#finish` 事务失败冻结 `remote_seq`/`charged_usage`、以及 `rejoin.ts` 跨 `await reconcile` 复核 `nativeId`（Postmortem 130）                                                                                                                         | 单一 TS 写入方保留在 `apps/host/src/sessions/{fold,live,rejoin,store}.ts`；用量差分继续经 `usage/counters.ts` 委托给 `usage.blood` | P0 `std.hot` 原型通过功能/快照/零泄漏检查（10×100 周期 `0 B` Wasm 泄漏），但 238 事件/轮较 TS `6de4868c` 慢 **2.61×–3.56×**（单批）/**6.65×–10.02×**（逐事件），100 会话 RSS `+5.4 MiB` vs `+0.5 MiB`、`core.gen.mjs +28.6 KiB`，按 P0 门禁保留 TS；`session-resilience.test.ts` **7/7** 与 12 套会话/用量测试 **97/97** 通过 |
| **P2 · 任务 T**               | `✅ 完整迁移`                | `383b171a`、`ea3b3134`、`729ca154`、`c778ee27` | `native/core/tasks.blood`（12 导出）：新增 `yuki_task_settlement`（删除 TS `resolveRunSettlement`）、`yuki_workspace_manual_verdict`、整数索引 `TaskGraph`（`edge_state`/`derive`/开放定址 O(1) `gate`/`propagate`/迭代 DFS `check_mutation`）；加固全量跨 `await` 实时复查、`#verifyPreLaunch` 启动前依赖重查、`#taking` 非重入锁与 LayerFS `ghost` 活占用复查（Postmortem 131） | SQLite 事务（`runs.ts`/`board.ts`/`store.ts`）、宿主编排（`runner.ts`/`cleanup.ts`）、PR 交付提示词策略与 LayerFS 磁盘挂载 I/O     | 1,000 组随机图差分 **0 差异（45,755 断言）**；高扇入 `TaskGraph.gate()`（Node 24.22.3，7 次中位数×2 轮）对比 `6de4868c`：`N=20` **1.35×–1.72×**、`N=200` **2.11×–2.56×**、`N=1000` **4.35×–5.66×**、`N=3000` **5.01×–7.08×** 加速；200 节点 DAG：`checkEdge` **5.03×**、`checkParent` **4.76×**、`reconcile` **13.68×**       |
| **P3 · 机器连接 H**           | `✅ 完整迁移`                | `ce7bba0f`                                     | 合并 `ssh_lexer.blood` → `native/core/ssh.blood`（12 导出，删除 `ssh_lexer.blood`/`ssh-lexer.mjs`）：单趟指令/`Include`/`Host` 块/`ssh -G` 解析、连接失败/断连/就绪轮询/时钟预算/状态阶段判定；统一单一重试时钟与 H→T 窄 `availability()`/`standing()`                                                                                                                            | 文件/环境/glob、OpenSSH 进程、askpass、主机密钥校验、`deploy.ts` 部署编排（保持纯 TS）                                             | 生产 TS 净减 **-230 行**；`frame.gen.mjs`（`2,208 B`）、`transport.gen.mjs`（`2,256 B`）与 `yuki-remote-relay.cjs`（`6,911 B < 16 KiB`）零膨胀；认证/主机密钥拒绝绝不触发 `4410` 公网回退；10 套 SSH/中继测试（含真实回环 `sshd`）**144/144** 通过                                                                            |
| **P4 · 工作区 G**             | `✅ 完整迁移`                | `c3540a73`、`d160df7c`、`1b52d43f`             | `native/core/{comparison,git}.blood`：迁移 `classifyComparisonDecision`、比较范围（HEAD/共同祖先/拉取远端）、工作树分支/同步/祖先关系、批量 `filterIgnoredFiles`、`rankAtRiskPaths` 与 `gitCleanupCounts`；修复跨命名空间 symref 与 `compare_target` `O(N²)`；本机与远端 RPC `takeAwayWorktree`/`worktree.remove` 补齐删除前 `keepIgnoredFiles` 实时复查                          | Git/fetch 子进程、`workspace-guard.ts` 保护、LayerFS 与 `cleanup.ts` 短路 I/O 编排                                                 | 生产 TS 净减 **-218 行**；2,722/2,722 差分 0 差异；`filterIgnoredFiles(10k)` **18.04×**、`rankAtRiskPaths(100→3)` **3.61×**、`gitCleanupCounts(1k)` **2.02×**；5,000 任务分支 `selectAutomaticComparisonTarget` 从旧 `O(N²)` `314 ms` 降至 **`0.516 ms`**（快于基线 TS `3.16 ms`）                                            |
| **P5 · 记忆 M**               | `✅ 完整迁移`                | `234c826d`                                     | `native/core/memory.blood`（9 导出）：补齐 `hasRecallCue`、`extractPrecheckTerms`（5 种引号/CJK 切分/停用词/去重）、`filterMandatoryIdentifiers`、`findIdentifier`、`buildPrecheckSnippet` 与单次批量 `formatPrecheckClues`（消除缩窗循环 Wasm 分配抖动）                                                                                                                         | `terms.ts` URL 改写与 `precheck.ts` SQLite FTS5/LIKE 及 ADR 0010 / 复盘 093 权限范围隔离                                           | 生产 TS 净减 **-836 行**；11,050/11,050 差分 0 差异 + 全量 `0..0x10FFFF`（1,114,112 码点）Unicode `\p{L}\p{N}` 0 差异；端到端查词→线索 p50：小查询 **-18.2%**、典型 **-2.7%**、上限 **+0.1% 持平**                                                                                                                            |
| **P6 · 跨模块验收与文档同步** | `✅ 已实施并本机验证`        | `8bdb2d3f`、`59db2fab`                         | 新增静态 AST 边界/零环/分发隔离守卫（`p6-module-boundaries.test.ts`）与端到端 SSH 断线/主机重启/原会话接回回放（`p6-ssh-disconnect-replay.test.ts`）；同步 `native/README.md`、`docs/subsystems/*.md`、`docs/workspace/README.md`、`.github/workflows/blood.yml` 与 `scripts/native.mjs`                                                                                          | —                                                                                                                                  | 0 个运行时循环依赖（全量 `apps/host/src`、`packages/reposcan/src`、`packages/native/src`）；5 项独立变更检查通过；Cloudflare Worker / SSH 启动中继 / nsh 客户端零引入 `core.gen.mjs`；907/907 文档链接有效                                                                                                                    |

### 3. 前后对照数据与 Wasm / 分发体积（`6de4868c` → `4f2f6154`）

- **代码行数分项（74 个变更文件，总计 `+14,886 / -2,880`）**：
  - 生产 TS：27 文件，`+1,425 / -2,257`（净 **-832 行**）
  - Blood 源码（`.blood`，含只读词表与内联单测）：6 文件，`+4,192 / -179`（净 `+4,013` 行）
  - Wasm 适配与类型声明（`packages/native/src/*.{mjs,d.mts}`）：7 文件，`+2,955 / -188`（净 `+2,767` 行）
  - 自动化测试：22 文件，`+6,076 / -94`（净 `+5,982` 行）
  - 文档与复盘：9 文件，`+212 / -160`（含 `postmortem/130`、`postmortem/131`）
  - CI 与脚本：2 文件，`+24 / -0`

| 生成 / 分发产物                          | 基线 `6de4868c` | 当前 `4f2f6154` |        变化 | 说明                                                                         |
| ---------------------------------------- | --------------: | --------------: | ----------: | ---------------------------------------------------------------------------- |
| `packages/native/src/core.gen.mjs`       |      `50,706 B` |      `88,594 B` | `+37,888 B` | 含 P2/P3/P4/P5 全部纯规则与记忆词表，零宿主导入，Host 与远端守护程序按需加载 |
| `packages/native/src/frame.gen.mjs`      |       `2,208 B` |       `2,208 B` |       `0 B` | 未变动，零宿主导入                                                           |
| `packages/native/src/transport.gen.mjs`  |       `2,256 B` |       `2,256 B` |       `0 B` | 未变动，零宿主导入（Cloudflare Worker 与 Relay 独占使用）                    |
| `apps/remote/dist/yuki-remote-relay.cjs` |       `6,911 B` |       `6,911 B` |       `0 B` | 仍严格 `< 16 KiB`，仅含帧模块，保持主程序 + 中继两文件部署                   |

### 4. 已验证 vs 留待 CI / 实机验证

- **已在本机无头验证通过（`4f2f6154`，`~/.yuki` 未触碰）**：
  - Blood 检查、Lint 与单测：`native/core` **57/57**、`native/frame` **1/1**、`native/transport` **7/7**（0 告警，零宿主导入，三份 `.gen.mjs` 与现编 Wasm 逐字节一致）。
  - `pnpm test:native`：**54/54** 测试文件通过（`528 passed | 2 expected win32 skipped`）。
  - 打包与分发边界：`node --test scripts/mac-desktop-host.test.mjs` **16/16** 通过；`ssh-remote-bundle.test.ts`（2/2）、`apps/remote/test/relay.test.ts`（6/6）、`apps/relay-cloudflare/test/worker.test.ts`（15/15）全部通过。
  - P6 跨模块验收与评审回归套件：`p6-module-boundaries`（4/4）、`p6-ssh-disconnect-replay`（4/4）、`session-resilience`（7/7）、`cleanup-run`（26/26）、`layerfs-slot-reclaim`（1/1）、`task-invariants`（21/21）、`packages/reposcan/test/{cleanup,workspace-shared}`（57/57）、`apps/remote/test/protocol`（16/16）合计 **11/11 文件、142/142 通过**。
  - 全部 11 个涉及包（`@yuki/{native,host,reposcan,remote,remote-protocol,runtimes,machine-library,browser-engine,relay-core,relay,relay-cloudflare}`）`typecheck`、`git diff --check 6de4868c..HEAD`、`pnpm exec dprint check`、`pnpm lint:changed`（57 变更文件，**0 新增诊断**）全部通过。
- **已在 GitHub Actions CI 全量验证通过（PR #458 @ `4f2f6154`，12/12 全绿）**：
  - `Commit gate`（`.github/workflows/check.yml`）：`Static checks`、4 分片全量 `Client tests (1/4–4/4)`、4 分片全量 `Host & package tests (1/4–4/4)` 与 `pnpm run check` **10/10 全部通过**；
  - `Blood platform tests`（`.github/workflows/blood.yml`）：`platform (macos-15-intel)` 与 `platform (windows-latest)`（含本机跳过的 2 项 `win32` 用例）**2/2 全部通过**。
- **留待实机 / 外部环境验证**：
  - 真实 `wrangler dev` Cloudflare 运行时与 `YUKI_SSH_LAB` 实机 OpenSSH 环境（本机与 CI 已由解包 Worker Wasm + `WorkerSocket` 单测及隔离回环 `sshd` 覆盖）。
- **回滚方式**：本轮 14 个提交均无不可逆 SQLite 结构变更或破坏性线协议变更；任意单轨均可独立 `git revert` 并通过 `pnpm build:native` 重建 `core.gen.mjs`，或整体回退至基线 `6de4868c`。
