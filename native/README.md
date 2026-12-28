# Yuki 的 Blood 辅助程序

当前仅在 Linux x64 源码环境试用。主机与客户端仍按原方式安装和启动。Mac 应用、Android、Web 和发往 SSH 主机的单文件程序都不携带这些可执行文件。

## 构建与运行

先按[开发说明](../docs/development.md)安装仓库依赖，准备 Clang 16+、glibc 开发头文件和 libutil。使用 [Blood 0.0.25](https://github.com/anomalyco/blood/releases/tag/v0.0.25)，官方 Linux x86_64 编译器需要支持 x86-64-v3 的 CPU。下载后对照发行页的 SHA256SUMS.txt 校验压缩包，将解压目录加入 PATH，保留其中的 std-store。试点使用的 `blood-0.0.25-linux-x86_64.tar.gz` 的 SHA-256 为 `0c5e90877eda2a174500dbe02f37b35b0c5e771a7e60919b3eb42cb517fd7e84`。

从仓库根运行。构建脚本使用离线模式，生成通用 CPU 的 release 产物。普通的 `pnpm install` 和 `pnpm dev` 不会下载或调用 Blood。

```sh
pnpm build:native
pnpm test:native
YUKI_NATIVE=1 pnpm dev
```

也可只构建和测试指定模块，如 `pnpm test:native mcp reposcan`。该命令先执行 Blood 检查、lint 和单元测试，再构建程序并运行相关 Vitest 用例。产物位于 `native/dist/linux-x64/`，不入库。

[路径解析](../packages/native/src/index.ts)只选择当前源码树里已构建、可执行的普通文件。设置 `YUKI_NATIVE=1` 会启用所有可用模块。关闭开关或设置 `YUKI_NATIVE=0` 后重启主机，新会话使用原实现。已有会话按原生命周期结束。MCP、仓库扫描和系统采样的原生程序内容计入本机 Broker 构建指纹，切换或重新构建后重启主机以使用新代 Broker。

## 模块边界

- [MCP](mcp/main.blood) 在标准输入输出和私有 Unix socket 之间双向转发按行分隔的 JSON-RPC。Blood 负责分行、限长、背压和半关闭，C 封装 POSIX 调用。沿用 64 MiB 默认行上限和 `YUKI_MCP_SHIM_MAX_LINE_BYTES`。服务端鉴权、HTTP、SSE、批量请求错误处理和带帧的 Broker 主机工具保持原有实现。见[会话引擎](../docs/subsystems/sessions.md)。
- [仓库与文件扫描](reposcan/main.blood) 按请求建立有序的相对路径列表。TypeScript 检查根目录归属，传入忽略目录和预算，校验返回路径。Blood 遍历目录并识别普通、裸仓库与关联工作树。列表不落盘。遇到不兼容的文件名、读元数据失败、超时或输出无效时，调用方重新执行原有的只读扫描。见[工作区](../docs/workspace/README.md)。
- [PTY](pty/README.md) 复用终端的管道与尺寸控制协议。启用时优先选用原生助手，缺少产物则继续探测 node-pty 和 Python。
- [系统采样](sysmon/README.md) 读取 Linux 机器和会话进程树的资源计数，采样失败时保留原有探测路径。见[机器与会话资源](../docs/subsystems/ssh-hosts.md)。

## 如何复测

构建 MCP 后执行 `node scripts/bench-mcp.mjs`。脚本在临时目录监听私有 socket，交替启动两个版本各 30 次，分别记录首条回复的 P50、P95 和该时点单个进程的 RSS、PSS 中位数。另比较大消息、无换行的最后一条请求及关闭输入后的回包。指标只描述转发器，不代表整次智能体会话的延迟或内存节省。

一次 Linux x64 源码试点的结果如下。两版各预热一次，运行 30 次。Blood 0.0.25 使用 `BLOOD_CPU=generic` 和 `--release`。结果支持继续试用，默认启用前仍需验证并发时的内存和吞吐。

| 转发器       | 首条回复 P50 | 首条回复 P95 | RSS 中位数 | PSS 中位数 |
| ------------ | -----------: | -----------: | ---------: | ---------: |
| Node 24.22.3 |     38.08 ms |     42.11 ms |  49.01 MiB |  22.63 MiB |
| Blood        |      2.72 ms |      3.39 ms |   1.67 MiB |   0.36 MiB |

仓库扫描的对照用例见 [native-scan.test.ts](../packages/reposcan/test/native-scan.test.ts)。真实耗时包含启动进程和传输文件列表的成本。应分开比较仓库发现和普通文件列表，以项目规模相近、缓存状态一致的目录做基准。
