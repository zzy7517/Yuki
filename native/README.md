# Yuki 的 Blood 模块

主机、本机 SessionBroker 和 SSH 守护程序通过 [@yuki/native](../packages/native/src/runtime.mjs) 加载 Blood 编译的 WebAssembly。十个模块随程序启用，没有平台开关和备用算法。启动时加载失败会直接报错。运行 Yuki 只需要原有的 Node 环境和随包安装的依赖。

| 模块                            | Blood 负责                                                  | 宿主负责                                                                                                                   |
| ------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| [MCP](core/mcp.blood)           | 按字节分行、跨块 CRLF、长度上限、SSE 数据字段提取           | [stdio 与套接字](../packages/mcp-bridge/src/socket-shim.mjs)、JSON 编解码、请求关联、HTTP、凭据和 Broker 连接              |
| [仓库扫描](core/reposcan.blood) | UTF-16 排序、下探与收录决策、深度和数量限制、搜索不完整标记 | [目录访问](../packages/reposcan/src/project-files.ts)、排除表、链接规则和 Git 标记读取                                     |
| [PTY](core/pty.blood)           | 尺寸校验、重复 resize、关闭后输入、退出状态                 | [主机](../apps/host/src/terminal/pty.ts) 通过 @lydell/node-pty 调用 forkpty 或 ConPTY，转发字节并向进程发信号              |
| [资源监控](core/sysmon.blood)   | CPU 差分、内存压力、根进程溯源、进程归属和计数              | [按需采样](../apps/remote/src/monitor/session-monitor.ts)、系统探针、独立 cgroup 优先级和快照发布                          |
| [Git 状态](core/git.blood)      | porcelain、raw 和 numstat 解析、新文件计数                  | [工作区状态](../packages/reposcan/src/workspace-status.ts)执行命令和读取文件                                               |
| [Git 差异](core/diff.blood)     | 统一差异分段、路径、行号、按编码大小截断                    | [差异适配](../packages/reposcan/src/workspace-diff-output.ts)和 JSON 序列化                                                |
| [图片和媒体](core/image.blood)  | 文件签名、容器结构、尺寸                                    | [工作区图片](../packages/reposcan/src/workspace-image.ts)计算 CRC、流式解压与预览输出                                      |
| [全文搜索](core/search.blood)   | 按 UTF-16 码元查找字面量、批量返回行列                      | [服务端搜索](../packages/reposcan/src/workspace-search.ts)筛选候选行，与客户端草稿共享声明识别和预览片段规则               |
| [帧协议](frame/frame.blood)     | 大端帧头编解码、完整性和长度检查                            | [协议适配](../packages/remote-protocol/src/frames.mjs)保留正文、分批交付及暂停恢复                                         |
| [用量统计](core/usage.blood)    | 阶梯计价、缓存节省、按组累计请求和费用                      | [价格目录](../apps/host/src/usage/pricing.ts)解析模型标识，[账本](../apps/host/src/usage/aggregate.ts)关联会话、分组和输出 |

## 产物与部署

[构建脚本](../scripts/native.mjs) 拒绝带外部导入的 Wasm。运行时用数值、字节数组和偏移量交换数据。同步调用结束后由调用者保留状态，跨异步操作不保存 Wasm 内存视图。超过 1 MiB 的输入缓冲区使用独立实例，以便释放峰值内存。

[核心模块](../packages/native/src/core.gen.mjs)和[帧模块](../packages/native/src/frame.gen.mjs)分别包含压缩的 Wasm 和源码摘要。主机和远端守护程序使用两者。每次 SSH 连接都要启动中继，[远端构建](../scripts/remote.mjs)只为中继打入帧模块，用于握手。中继必须小于 16 KiB。SSH 仍部署主程序与中继两个文件。SSH 终端在本机打开 PTY 执行 ssh -tt，远端无需安装终端绑定。

安装时保留可选依赖。终端绑定随 Linux、macOS 和 Windows 的 x64 或 arm64 对应包分发。主机加载不到对应绑定时不声明终端能力。Mac 打包检查两种架构的 pty.node 和可执行的 spawn-helper。nsh 客户端不加载 Wasm。

## 修改和验证

1. 将 Blood 0.0.25 放入 PATH，准备 LLVM 21 的 wasm-ld。本次生成使用 Linux x64、LLVM 21.1.8 和 Node 24.22.3。可设置 BLOOD_WASM_LD 指向链接器。
2. 修改 core 或 frame 下的源码。调整导出签名时同步修改 [运行时声明](../packages/native/src/runtime.d.mts)和适配代码。状态数组的字段顺序见各 Blood 文件。
3. 在仓库根运行 `pnpm build:native`，将源码与生成文件一并提交。构建使用 wasm32、cdylib 和体积优化。
4. 运行 `pnpm test:native` 做 Blood 静态检查、单测、重新编译比对和十个模块的集成测试。普通 Vitest 会核对源码摘要，无需本地编译器。
5. 验证打包时运行 `node --test scripts/mac-desktop-host.test.mjs`。跨系统用例见 [平台测试](../.github/workflows/blood.yml)，覆盖十个模块，包括真实 PTY、退出码和当前进程的计数。
