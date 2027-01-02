# 273: 原生子进程读错把 EINTR 当 EOF、长路径触发 MCP 套接字超限及超 2 MiB 帧死锁

2027-01-02 · 本地排查

## 发生了什么

独立 Blood 主机在三条核心进程通信路径上出现连接中断或死锁：第一，子进程标准输出读取遇到瞬时 `EINTR` 或 `WouldBlock` 时被当成 EOF，直接杀掉活跃的 MCP 代理、Broker 或远端 SSH 桥接连接；第二，在较长的 `run_dir`（如 macOS `/var/folders` 或长数据目录）下启动本地 MCP 代理因超出 Unix `sun_path` 长度上限直接失败（也是主线 `Audit #1163` 失败根因），启动失败还会泄漏 `/tmp/ym-*` 临时目录；第三，任何合法的 2.1–4 MiB 线协议帧（如大 diff 或工具输出）都会让 Broker 与远端事件轮询器永久死锁。

## 根因

1. [host_mcp_local_bridge.blood](../native/server/host_mcp_local_bridge.blood)、[broker_rpc_session_start.blood](../native/server/broker_rpc_session_start.blood)、[host_api_remote.blood](../native/server/host_api_remote.blood) 与 [host_broker_client.blood](../native/server/host_broker_client.blood) 中 7 处 `IoChild.read_stdout_within` 调用仅匹配 `IoKind.TimedOut`，将其余所有 `IoError`（含 `EINTR`/`WouldBlock`）误判为 EOF 或连接关闭。
2. [host_mcp_local_bridge.blood](../native/server/host_mcp_local_bridge.blood) 的 `LocalMcpProxyPool.start_proxies` 始终把 `AF_UNIX` 套接字放在 `run_dir` 下，未提供短路径回退；后续失败分支（如校验出错误权限 `0644`）也缺少统一清理逻辑。
3. [host_broker_client.blood](../native/server/host_broker_client.blood) 的 `host_broker_poll_events` 与 [host_api_remote.blood](../native/server/host_api_remote.blood) 的 `api_remote_poll_events` 在调用 `decode_wire_frame(..., WIRE_MAX_PAYLOAD_BYTES = 4 MiB)` 前将收件缓冲上限硬编码为 2 MiB，导致超 2 MiB 合法帧永远返回 `.Incomplete` 且不再继续读取。

## 修复

- 在 [host_util.blood](../native/server/host_util.blood) 抽象统一的 `HostChildReadStep` / `host_child_read_stdout`，将 `EINTR`（`.Interrupted`）、`TimedOut|WouldBlock`（`.Wait`）与 `.Eof`/`.Err` 清晰分离，并一次性迁移全部 7 处调用点。
- 在 [host_mcp_local_bridge.blood](../native/server/host_mcp_local_bridge.blood) 当 `run_dir` 无法容纳 `<100` 字节套接字路径时，以 `0700` 独占创建 `/tmp/ym-*` 目录（校验 `lstat`/权限/`FileId`），并在 `local_mcp_cleanup_failed_start` 中统一清理所有启动失败分支的套接字与目录。
- 将 [host_broker_client.blood](../native/server/host_broker_client.blood) 与 [host_api_remote.blood](../native/server/host_api_remote.blood) 的收件缓冲上限统一提升到 `WIRE_MAX_RETAINED_BYTES`（5 MiB + 13 B），超限未成帧时失败关闭；在 [host_base_tests.blood](../native/server/host_base_tests.blood) 与 `Audit #1163` 补齐回归测试。

## 记住什么

- 子进程管道的非阻塞读取必须通过共享原语区分 `EINTR`/`WouldBlock`/`TimedOut` 与真正的 EOF，禁止在多个模块手写简化版错误处理。
- 读缓冲上限必须与下游帧解码器的最大载荷常量（`WIRE_MAX_RETAINED_BYTES`）同源，绝不能用小于最大合法帧的硬编码上限截断读取循环。
- 凡涉及 Unix 域套接字路径的代码必须考虑 `sun_path`（约 104 字节）限制，并提供权限 `0700`、按 `FileId` 核验归属的独占回退目录与统一失败清理。
