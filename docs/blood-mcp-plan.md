# 用 Blood 实现 Yuki 本地 MCP 转发器

原计划基于 `7a06b811`。Linux x64 源码试点的实际入口见 [Blood 辅助程序](../native/README.md)。macOS 打包、真机和默认启用仍待验证。接手时先对照当前分支核实下列入口。每完成一项，在对应复选框后补上 PR 或提交、验证平台与结果。文中的新路径、命令和启用方式均为建议。

目标是在同一仓库里，用 Blood 编译一个独立的 `yuki-mcp` 程序，降低启动开销和多个转发器并存时的内存占用。先验证 Linux x64，再验证 Apple Silicon。普通开发者和最终用户都能在没有 Blood 编译器的机器上使用 Yuki。

## 先认清要换的进程

Agent CLI 按主机提供的命令启动转发器。一次进程可以转发多条消息。主机继续管理凭据、权限、监听端点、上游服务和会话生命周期。

```text
Agent CLI  ← stdio →  yuki-mcp <endpoint>  ← Unix socket →  本机桥接服务
```

- **本机直连**。看 [opening.ts](../apps/host/src/sessions/opening.ts) 的 `bridge` 条件。运行时支持 stdio MCP、拒绝接收凭据且没有走远端或 Broker 时，[tool-servers.ts](../apps/host/src/sessions/tool-servers.ts) 可以调用 `bridgeLocalTools` 和 `bridgeLocalMcpServers`。两者都经过 [shimLaunchOf](../packages/mcp-bridge/src/local-bridge.ts)。本次首先替换这里的 [local-shim.mjs](../packages/mcp-bridge/src/local-shim.mjs)。
- **默认本机 SessionBroker**。在 [prepareMcp](../apps/remote/src/daemon/session-options.ts) 中分清 `selected.local` 和 `hostMcpServers`。前者通过同一个本地桥接接口转发带凭据的服务。后者使用 [broker-main.ts](../apps/host/src/local-daemon/broker-main.ts) 配置的 [local-mcp-shim.mjs](../apps/host/src/local-daemon/local-mcp-shim.mjs)，涉及 13 字节帧头、桥接 ID 和主机重启接回。本次保留这条路径。
- **SSH**。保留 [远端程序](../apps/remote/src/mcp-shim.ts) 现有的 `--local-socket` 和 `--bridge`。不向 SSH 主机部署 Blood 二进制。
- **nsh**。客户端继续通过现有主机协议工作。Blood 不链接进 nsh，不进入客户端依赖图，不改 [nsh 构建入口](../scripts/nsh.mjs)、`hello.ops` 或协议版本。共同需要验收的是 macOS 应用打包与启动。参见 [ADR 0012](adr/0012-client-protocol.md)。

## 开发待办

建议每项单独提交可验证的结果。第 1、2 项可并行，二者通过后再做第 3 项。第 4 项决定是否继续投入集成和发布。

- [x] 整理上方调用路径和 [Node 基准脚本](../scripts/bench-mcp.mjs)，已在 Linux x64 验证
- [x] 跑通 Blood 构建和双向通信探针，Linux x64 [试点数据](../native/README.md#如何复测)包含大消息与半关闭验证
- [ ] 用同一套黑盒测试验收两个转发器
- [ ] 补测并发内存和持续吞吐，再决定是否扩大试用范围
- [ ] 本机已接入并验证关闭开关和移走产物时的回退，待验证跨版本重启接回
- [ ] 验证打包、签名和客户端兼容性

### 1. 确认实际使用范围，保存 Node 基线

- 在 [本机桥接测试](../apps/host/test/local-mcp-bridge.test.ts) 和本机 Broker 夹具中，分别模拟接受凭据、拒绝凭据但支持 stdio、拒绝 MCP 的运行时。覆盖 Yuki 工具与带凭据的外部服务。核对模拟 CLI 收到的命令与实际启动次数，不记录密钥或完整环境。
- 列出直连、默认 Broker、SSH 三条路径各自启动了哪一个程序。先确认目标用户的常用路径会运行按行转发器。若主要开销来自带帧的 Broker 代理，把按行版保留为实验，另行评估带帧协议的迁移成本。
- 在临时目录里建 Unix socket 和模拟响应端。用 Node 启动现有脚本，发送一条 `ping`，读到预期答复后关闭 stdin 并等待正常退出。将流程保存为可切换命令的基准脚本，供第 4 项复用。

验收时提交调用路径表和可复跑的基线。模拟 CLI 与手动连接只能选一方发起同一次连接，先等所有子进程退出再清理目录。参见[复盘 031](../postmortem/031-duplicate-test-mcp-shim.md)和[复盘 032](../postmortem/032-mcp-fixture-teardown.md)。

### 2. 在仓库内建立最小 Blood 构建

- 在 `native/mcp/` 放 Blood 包、测试及简短开发说明。先做一个可以同时读取 stdin 和 socket、双向回传数据的探针，验证目标平台能半关闭写端、等待最后一条回复并及时退出。若需要 C 接口，记录系统依赖与调用范围。
- 查阅 [Blood 工具链说明](https://github.com/anomalyco/blood)和[编译目标](https://github.com/anomalyco/blood/blob/dev/docs/targets.md)，记录实测的编译器版本、下载来源、校验值和系统要求。构建前检查版本。仅在独立的工具准备步骤获取编译器，测试离线运行。
- 在根 [package.json](../package.json) 增加 `pnpm build:native`、`pnpm test:native`，由 `scripts/build-native.mjs` 等脚本调用工具链。输出到 `native/dist/<platform>-<arch>/yuki-mcp`，例如 `linux-x64`。不要提交二进制。

验收时从干净工作树构建并运行探针。没有编译器时，显式构建应提示缺少的版本，原有安装、主机启动、客户端检查和 Web 构建均不触发 Blood 下载。

### 3. 实现按行转发，用同一批输入比较两种实现

以 [local-shim.mjs](../packages/mcp-bridge/src/local-shim.mjs) 和 [line-reader.mjs](../packages/mcp-bridge/src/line-reader.mjs) 为行为基准。转发器只接收一个端点参数。不要把服务令牌、请求头或上游环境变量加入启动配置。stdout 只写协议数据，诊断写 stderr 并避免输出消息正文。

- [ ] 输入按字节限长，默认 64 MiB，兼容 `YUKI_MCP_SHIM_MAX_LINE_BYTES`。覆盖空白行、多行合包、多字节 UTF-8、CRLF 跨块、嵌入回车、刚好到上限、超一字节和最后一行没有换行。用小上限穷举每个切分点，参考[复盘 092](../postmortem/092-mcp-crlf-boundary.md)。
- [ ] 发往 socket 的非空行以 LF 结束。反向输出保持收到的字节和顺序。覆盖批量请求、通知、交错响应、慢读端和大消息，限制待写队列，避免双向等待。
- [ ] stdin 结束时发送最后一行并关闭 socket 写端，继续读回包。覆盖缺少端点、连接失败、超长、stdout 关闭、对端退出和正常退出。比较传输字节、退出码和错误类别，确认超长后的消息不会送达。

验收时让同一个黑盒测试分别启动 Node 脚本和真实 Blood 程序。原生测试缺少产物应明确失败。主动破坏一次 CRLF 边界处理，确认测试能捕获差异。

### 4. 决定是否值得接入主机

同机、同负载、同一套模拟端点交替运行两版。建议预热后各启动至少 30 次，记录从创建进程到收到首条完整回复的中位数和 P95。再比较单进程、多个并发进程的稳定内存、连续传输吞吐和退出后的残留进程。注明系统、架构、编译选项、样本数和内存口径，避免把共享页重复计入节省量。

只有在协议用例全部通过、真实使用路径有覆盖、启动或内存有可重复的改善且慢读和退出行为没有退化时，才建议进入第 5 项。把原始结果和继续或停止的理由附在 PR 中。不要把一次本机计时设为 CI 硬阈值。

### 5. 接入本机直连与 Broker 的按行路径

- 主机统一解析当前平台下可信安装目录中的可执行文件。开发时从仓库构建目录解析，打包时从应用资源目录解析。避免从用户项目工作目录或 PATH 搜索同名程序。先用显式开关试用，保留强制 Node 模式。
- 通过现有 `LocalBridgeOptions` 同时传 `shimCommand` 和 `shimArgs: endpoint => [endpoint]`。只传命令会把原 JS 脚本路径误作首个参数。直连的两个桥接调用共用选择逻辑。
- 本机 Broker 由宿主显式注入按行转发配置，只传给 `selected.local`。保留原有 `mcpShim` 和 SSH 打包分支。核对 [Broker 构建指纹](../apps/host/src/local-daemon/broker-main.ts) 是否覆盖新增产物与启用方式，验证切换版本后新会话使用新配置、旧会话仍可接回。参见[复盘 099](../postmortem/099-local-daemon-lifetime.md)。
- 平台未支持、文件缺失或不可执行时，在生成启动配置前选择 Node。CLI 已启动后若转发失败，沿用现有错误处理，不自动重发可能已执行的工具调用。关闭试用开关后验证新会话恢复 Node，原会话按原生命周期结束。

验收时检查真实子进程命令、凭据隔离、取消与释放、主机重启接回、SSH 配置未改变。临时移走原生产物再跑回退用例。行为落地时同步更新[会话引擎](subsystems/sessions.md)和[开发说明](development.md)。

### 6. 验证 nsh 共存、macOS 打包与发布

先核对两份上游实现。[Blood Terminal 打包脚本](https://github.com/anomalyco/blood/blob/dev/apps/bterm/scripts/package-mac.sh)展示了如何构建、签名和校验 Blood 应用。[OpenCode 桌面签名脚本](https://github.com/anomalyco/opencode/blob/dev/.github/release/sign-macos-bundle.sh)展示了如何按架构嵌入独立 CLI、签名并提交公证。两份脚本分别提供参考，Yuki 的组合仍需在 Mac 上实测。

- 按试点锁定版本复核 [Blood 目标表](https://github.com/anomalyco/blood/blob/dev/docs/targets.md)。目前两个 Mac 目标默认以 macOS 15 为最低版本，`macos-arm64` 有上游 CI，`macos-x64` 可交叉编译可执行文件，缺少上游 CI。先在 Apple Silicon 上单独构建和测试，保留[现有 Intel 发布任务](../.github/workflows/mac-release.yml)。若后续拆成两个任务，在签名前核对产物所属提交、架构与摘要。旧系统或未验证架构继续用 Node，保持 Yuki 原有系统要求。
- 在 [mac-desktop-host.mjs](../scripts/mac-desktop-host.mjs) 的资源布局中加入 `host/native/darwin-arm64/yuki-mcp`。检查复制后的执行位，并确认现有的 `findMachOBinaries` 会发现该文件。
- 在 [mac-release.mjs](../scripts/mac-release.mjs) 中确认辅助程序先于应用签名，覆盖临时签名和正式签名的文件清单。验证打包后的应用签名，在无编译器、安装路径含空格的隔离环境中无头启动内置主机，完成一次 MCP 往返。
- 给原生构建增加独立 CI 验证。保留无 Blood 的常规检查。确认 nsh 客户端仍能与主机握手并读取原有能力，Web 与 Android 构建不携带主机二进制。仅在实测通过的平台考虑默认启用。

验收时记录每个平台的实测和未测项、安装包体积变化、强制 Node 回退结果。确认发布包仍包含 Node 脚本及分行器。

## 接手时可用的现有检查

在仓库根目录按涉及范围选跑。遵守[代码规范](code-standards.md)，使用临时数据目录、模拟 CLI 和本机端点，全程无头，不访问真实服务或活的 `~/.yuki`。这些检查只覆盖现有路径，Blood 的对照测试和平台验收需要按上文补齐。

```sh
pnpm exec vitest run packages/mcp-bridge/test/jsonrpc-bridge.test.ts apps/host/test/local-mcp-bridge.test.ts
pnpm exec vitest run apps/host/test/local-daemon.test.ts apps/host/test/broker-reattach-fixes.test.ts apps/remote/test/permissions.test.ts
node --test scripts/mac-desktop-host.test.mjs scripts/mac-adhoc.test.mjs scripts/mac-release.test.mjs
```

## 后续候选

试点完成后按实际瓶颈选择一项。每项先复用现有测试、测量端到端成本，再决定是否替换。

- [ ] [仓库发现](../packages/reposcan/src/scan.ts)。只迁移 `scanNested`，比较大目录耗时，保持广度优先顺序、链接处理、深度与数量截断。
- [ ] [终端辅助进程](../apps/host/src/terminal/pty.ts)。用原生程序实现现有 Python 辅助进程的管道协议，验证窗口尺寸、退出码和进程组回收。
- [ ] [进程资源采样](../apps/remote/src/monitor/process-table.ts)。先验证 Linux 只读采样，核对 PID 复用、CPU 单位、内存口径和超时降级。
