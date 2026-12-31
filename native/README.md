# Yuki 的 Blood 模块

主机、本机 SessionBroker、独立 Relay 和 SSH 守护程序通过 [@yuki/native](../packages/native/src/runtime.mjs)（按领域拆分在 `packages/native/src/*.mjs` 中）加载 Blood 编译的 WebAssembly。各程序按需加载编译产物，没有平台开关和备用算法。启动时加载失败会直接报错。运行 Yuki 只需要原有的 Node 环境和随包安装的依赖。

| 模块                                   | Blood 负责                                                                                                                           | 宿主负责                                                                                                                                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [MCP](core/mcp.blood)                  | 按字节分行、跨块 CRLF、长度上限、SSE 字段拼接、去除首尾空白与空事件、按行/`Content-Length` 双模式帧头扫描                            | [stdio 与套接字](../packages/mcp-bridge/src/socket-shim.mjs)、[FrameReader](../packages/machine-library/src/mcp/frame.ts) 正文缓存与 JSON 编解码、请求关联、HTTP、凭据和 Broker 连接         |
| [浏览器行差异](core/aria.blood)        | 预编号行序列的 LCS 差异计算、删除优先平手规则与阈值回退                                                                              | [ARIA 快照](../packages/browser-engine/src/aria-snapshot.ts)的行编号与增量拼装                                                                                                               |
| [仓库扫描](core/reposcan.blood)        | UTF-16 排序与小写相同项的原名比较、下探与收录决策、深度和数量限制、搜索不完整标记                                                    | [目录访问](../packages/reposcan/src/project-files.ts)、排除表、链接规则和 Git 标记读取                                                                                                       |
| [工作区比较](core/comparison.blood)    | 批量远端引用解析、10 级自动比较目标选择、比较状态与范围判定、工作树分支/远端同步与祖先关系分类、批量忽略文件过滤与高风险排序         | [比较规则](../packages/reposcan/src/workspace-comparison.ts)、[工作树基线](../packages/reposcan/src/worktree-base.ts)、[忽略文件](../packages/reposcan/src/ignored-files.ts)与 Git/fetch I/O |
| [PTY](core/pty.blood)                  | 尺寸校验、重复 resize、关闭后输入、退出状态                                                                                          | [主机](../apps/host/src/terminal/pty.ts) 通过 @lydell/node-pty 调用 forkpty 或 ConPTY，转发字节并向进程发信号                                                                                |
| [资源监控](core/sysmon.blood)          | CPU 差分、内存压力、根进程溯源、进程归属和计数                                                                                       | [按需采样](../apps/remote/src/monitor/session-monitor.ts)、系统探针、独立 cgroup 优先级和快照发布                                                                                            |
| [Git 状态](core/git.blood)             | 批量解析状态与行数、选择探测路径、改名行数归属与完整性、清理瓷器状态批量计数                                                         | [工作区状态](../packages/reposcan/src/workspace-status.ts)与[清理](../packages/reposcan/src/cleanup.ts)执行命令和读取文件                                                                    |
| [Git 差异](core/diff.blood)            | 差异分段与归类、行号、编码预算、整行裁剪与重计                                                                                       | [差异适配](../packages/reposcan/src/workspace-diff-output.ts)和 JSON 序列化                                                                                                                  |
| [图片和媒体](core/image.blood)         | 媒体类型与签名、尺寸、容器读取范围和 PNG 分块校验                                                                                    | [工作区图片](../packages/reposcan/src/workspace-image.ts)计算 CRC、流式解压与预览输出                                                                                                        |
| [全文搜索](core/search.blood)          | UTF-16 字面量查找、回调后的跳转、每行去重和停止                                                                                      | [服务端搜索](../packages/reposcan/src/workspace-search.ts)筛选候选行，与客户端草稿共享声明识别和预览片段规则                                                                                 |
| [产物布局](core/artifact_layout.blood) | 不完整 UTF-8 尾部字节裁剪、便携相对路径校验、批量大小写/NFC 冲突与文件-目录前缀冲突检查                                              | [产物存储](../apps/host/src/artifacts/index.ts)的体积预算、文件权限、符号链接防护和 SQLite 事务                                                                                              |
| [记忆预检](core/memory.blood)          | 回忆词检测、词项/中文子词提取、强制标识符判定与边界查找、Token 估算、重叠去重独立命中、候选排序、片段窗口截断与单批 Token 预算筛选   | [查询准备](../apps/host/src/plugins/memory-log/terms.ts)的链接改写与[预检](../apps/host/src/plugins/memory-log/precheck.ts)的 SQLite FTS/LIKE 与权限范围隔离                                 |
| [SSH 配置与连接](core/ssh.blood)       | OpenSSH 选项与 `Include` 引号/转义切分、`Host` 块与 `ssh -G` 单趟解析、重连阶梯/退避、就绪轮询与时钟预算及状态阶段判定               | [配置解析](../apps/host/src/ssh/config.ts)与[连接管理](../apps/host/src/ssh/connection.ts)的文件/环境/glob、OpenSSH 进程、askpass 与 SQLite 持久化                                           |
| [任务调度](core/tasks.blood)           | 排队准入、启动前守卫、重启恢复、远端在线态反应、运行结算、自动/手动工作区清理判定与整数索引任务图（依赖门禁/状态派生/传播/成环检测） | [TaskRunner](../apps/host/src/tasks/runner.ts)、[TaskGraph](../apps/host/src/tasks/graph.ts)与[清理器](../apps/host/src/tasks/cleanup.ts)的 SQLite 事务、并发互斥、跨异步状态复查与磁盘复核  |
| [帧协议](frame/frame.blood)            | 大端帧头编解码、完整性和长度检查                                                                                                     | [协议适配](../packages/remote-protocol/src/frames.mjs)保留正文、分批交付及暂停恢复                                                                                                           |
| [用量统计](core/usage.blood)           | 阶梯计价、缓存节省、来源与状态判定、累计计数重置与差分、多行批量按组累计                                                             | [计数接口](../apps/host/src/usage/counters.ts)、[价格目录](../apps/host/src/usage/pricing.ts)与[账本](../apps/host/src/usage/aggregate.ts)的会话归属、自定义价格和数据库事务                 |
| [中继](transport/relay.blood)          | 控制连接恢复与替换、心跳、连接期限、排队和背压                                                                                       | [Relay 引擎](../packages/relay-core/src/engine.ts)持有连接、凭据、计时器和数据库句柄                                                                                                         |
| [手机配对](transport/pairing.blood)    | 确定链接有效期，判断邀请过期、次数耗尽和冷却状态                                                                                     | [连接器](../apps/host/src/devbox/connector.ts) 通过 SSH 获取配对链接，[账本](../packages/relay-core/src/ledger.ts) 读写凭据记录                                                              |
| [选路](transport/route.blood)          | 直连失败后的路径选择、重连退避                                                                                                       | [连接器](../apps/host/src/devbox/connector.ts)启动 SSH，[控制桥](../apps/host/src/relay/bridge.ts)管理 WebSocket                                                                             |

## 产物与部署

[构建脚本](../scripts/native.mjs) 拒绝带外部导入的 Wasm。运行时用数值、字节数组和偏移量交换数据。Git、差异、搜索和 MCP 分批交换记录。JS 在边界转换对象、Map 和字符串，调用 Unicode 小写转换、JSON 序列化和 zlib CRC。回调可能再次分配内存，调用前要复制批次，或在返回后重新获取失效的视图。跨异步操作只保存宿主自己的数据。超过 1 MiB 的输入缓冲区使用独立实例，以便释放峰值内存。

[核心模块](../packages/native/src/core.gen.mjs)和[帧模块](../packages/native/src/frame.gen.mjs)分别包含压缩的 Wasm 和源码摘要。主机和远端守护程序使用两者。每次 SSH 连接都要启动中继，[远端构建](../scripts/remote.mjs)只为中继打入帧模块，用于握手。中继必须小于 16 KiB。SSH 仍部署主程序与中继两个文件。SSH 终端在本机打开 PTY 执行 ssh -tt，远端无需安装终端绑定。

[传输模块](../packages/native/src/transport.gen.mjs)单独供主机和独立 Relay 使用。Cloudflare Worker 构建时解压同一产物并静态导入，详见 [Relay](../docs/subsystems/relay.md)。SSH 远端启动中继仍仅依赖帧模块。

安装时保留可选依赖。终端绑定随 Linux、macOS 和 Windows 的 x64 或 arm64 对应包分发。主机加载不到对应绑定时不声明终端能力。Mac 打包检查两种架构的 pty.node 和可执行的 spawn-helper。nsh 客户端不加载 Wasm。

## 修改和验证

1. 将 Blood 0.0.25 放入 PATH，准备原生单测用的 Clang 和生成 Wasm 用的 wasm-ld。本次生成使用 Linux x64、LLVM 21.1.8 和 Node 24.22.3。可分别设置 `BLOOD_CC` 和 `BLOOD_WASM_LD`。安装、示例和模块边界见[服务端迁移手册](../docs/blood-server-migration.md)。
2. 修改 core、frame 或 transport 下的源码。Wasm 签名与适配代码同步修改，公开 API 变动时同步修改[运行时声明](../packages/native/src/runtime.d.mts)。状态数组的字段顺序见各 Blood 文件。
3. 在仓库根运行 `pnpm build:native`，将源码与生成文件一并提交。构建使用 wasm32、cdylib 和体积优化。
4. 运行 `pnpm test:native` 做 Blood 静态检查、单测、重新编译比对和集成测试。普通 Vitest 会核对源码摘要，无需本地编译器。
5. 验证打包时运行 `node --test scripts/mac-desktop-host.test.mjs`。跨系统用例见 [平台测试](../.github/workflows/blood.yml)，包括真实 PTY、退出码和当前进程的计数。
