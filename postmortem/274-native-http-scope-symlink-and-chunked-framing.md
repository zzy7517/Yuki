# 274: 原生 HTTP 辅助路由缺少作用域校验、软链绕过双库隔离及分块流/WS 升级帧解析异常

2027-01-02 · 本地排查

## 发生了什么

独立 Blood 主机在 HTTP 鉴权、路径软链和帧边界三处暴露越权与协议异常：持有窄作用域令牌（如仅 `usage.read`）的配对设备可以直接调用 `/api/n7/*` 写库接口、下载任意 `/attachments/*` 或查询 `/upgrade/*`；将 `memory.sqlite` 设为指向 `yuki.sqlite` 的软链接会绕过双库隔离守卫，同时合法的软链 `--checkout`/`--worktrees-dir` 反被拒绝；HTTP chunked 解码遇到坏 CRLF 陷入死循环、终结块提前判定 EOF 并吞掉后续流水线字节，而携带超 64 KiB 流水线 WS 帧的合法升级请求被误拒为 `413`。

## 根因

1. [host_boot_http.blood](../native/server/host_boot_http.blood) 的 `host_dispatch_http` 对 `/api/n7/*`、`/attachments/<id>` 与 `/upgrade/{status,verification}` 直接放行，未像 `/artifacts/*` 一样校验 `CallerContext`。
2. Blood 0.0.28 的 `std.sys.Fs.stat` 实际为 `lstat`（复盘 249）：[memory_serve.blood](../native/server/memory_serve.blood) 直接比较 `Fs.stat` 导致软链 `inode` 不同而绕过同库检测，[host_boot.blood](../native/server/host_boot.blood) 因 `.Symlink != .Dir` 误拒合法软链目录。
3. [host_wire.blood](../native/server/host_wire.blood) 的 `host_wire_decode_chunked_stream` 在块尾非 CRLF 时 `break` 返回 `.Ok((pos, false))` 导致死循环，0-chunk 未完整扫描 RFC 9112 trailer 即吃掉剩余字节；[host_boot_ws.blood](../native/server/host_boot_ws.blood) 与 [host_devbox_http.blood](../native/server/host_devbox_http.blood) 在查找 `\r\n\r\n` 之前先拿整段 `conn.inbox.len()` 对齐 64 KiB 限制，误杀带流水线帧的 WebSocket 升级请求。

## 修复

- 在 [host_boot_http.blood](../native/server/host_boot_http.blood) 强制要求 `/api/n7/*` 具备 `caller_is_owner`、`/attachments/*` 具备 `attachments.read | conversations.read | tasks.read`、`/upgrade/*` 具备 `upgrade.status`，不符一律返回 `403 insufficient_scope`。
- 在 [host_util.blood](../native/server/host_util.blood) 抽出唯一权威的 `host_stat_follow(path)`（由 `host_is_exec_file` 复用），并修复 [memory_serve.blood](../native/server/memory_serve.blood) 的双库别名检查与 [host_boot.blood](../native/server/host_boot.blood) 的目录校验。
- 在 [host_wire.blood](../native/server/host_wire.blood) 对非法块终止符返回 `.Err` 并严格按 RFC 9112 §7.1 扫描 trailer 终止空行；在 [host_boot_ws.blood](../native/server/host_boot_ws.blood) 与 [host_devbox_http.blood](../native/server/host_devbox_http.blood) 改为仅限制 `\r\n\r\n` 前请求头长度，仅对非升级 HTTP 请求施加 64 KiB 正文上限。
- 在 [host_tests.blood](../native/server/host_tests.blood) 与 [memory_engine_tests.blood](../native/server/memory_engine_tests.blood) 新增越权、软链别名、chunked 坏终止符与流水线 WS 升级回归测试。

## 记住什么

- 新增任何 HTTP 路由都必须在分发入口显式声明所需 `CallerContext` 作用域（默认拒绝），避免内部或二进制下载路由绕过鉴权。
- 涉及文件同一性或目标类型判定的路径统一调用 `host_stat_follow`（仅在防穿越/归属校验时显式使用 `lstat`）。
- 协议升级连接（HTTP -> WebSocket）绝不能把请求头后的流水线帧计入 HTTP 请求体长度上限；chunked 解码器遇到格式错误必须立即返回 `.Err` 而非停滞等待。
