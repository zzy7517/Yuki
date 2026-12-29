# 141: PTY 清理和探针在分块边界或等待期后可能向非归属进程发信号

2026-12-29 · Wave 2/3 N5-A 静态审查（`e9818559`）

## 发生了什么

`native/server/pty_monitor.blood` 在读取 PTY 子进程输出的 `GC:<pid>` 标记时，只要缓冲区出现 `"GC:"` 前缀就停止读取并立即截取后面的数字；如果读取分块恰好落在数字中间（例如 `"GC:123"` 与 `"45\n"` 分两次到达），PID 会被截断为 `123`，随后的补杀路径可能向无关系统进程发信号。同时，`PtySession.cancel_and_close` 在 250ms 优雅等待期后仍沿用等待前快照决定发送 `kill_group(..., SIGKILL)`，而 `c/pty_shim.c` 的 `yuki_pty_kill_group` 在 `kill(-pid, sig)` 返回 `ESRCH` 时会回退到单 PID `kill(pid, sig)`，在 PID 复用窗口内存在误杀风险。

## 根因

1. **未按完整行定界解析 PID**：`read_pty_until_contains(tree_pty, mut tbuf, "GC:", ...)` 未等待终止换行符 `\n`，直接从不完整分块里扫数字，且失败兜底路径直接调用未校身份的 `std.sys.Process.kill(gc_pid, 9)`。
2. **进程组信号存在不安全单 PID 回退**：`native/server/c/pty_shim.c` 中 `yuki_pty_kill_group` 在 `kill(-pid, sig)` 报 `ESRCH` 时回退执行 `kill(pid, sig)`，当原进程组已消散且该 PID 被新进程复用时，会误击无关进程。
3. **等待期后复用过期归属快照**：`PtySession.cancel_and_close` 在 250ms 等待后直接依据等待前的 `leader_recycled`/`members` 发起 `SIGKILL`，未重新读取 `/proc` 核验主进程与成员的 `(pgid/sid, starttime_ticks)`。

## 修复

- 在 `native/server/pty_monitor.blood` 新增完整行定界解析器 `PtyLinePidParser` 与 `pty_read_marker_pid`，仅在收到完整 `\n` 结尾行且前缀后全为合法数字（`> 1`）时产出 PID，拒绝截断或畸形行。
- 删除 `native/server/c/pty_shim.c` 中 `yuki_pty_kill_group` 的单 PID 回退，`kill(-pid, sig)` 失败直接返回 `-errno`。
- 引入纯函数 `pty_plan_verified_signals` 与实时执行器 `execute_verified_signal_round`，在**每一轮发信号前**（包括 250ms 等待期后 `SIGKILL` 之前）都重新读取 `/proc`，同时核验领导者身份未复用、`pgid == leader || sid == leader` 归属以及成员 `starttime_ticks` 一致；任何身份不明或复用目标均拒绝发信号。
- 在 `native/server/ssh_pty_tests.blood` 新增逐字节切分回归测试、替身信号记录测试（覆盖领导者/成员 PID 复用、脱离会话、未知 `starttime`）以及 `yuki_pty_kill_group` 遇 `ESRCH` 不回退单 PID 的隔离回归测试。

## 记住什么

- 从流式字节中解析 PID 等高危标识，必须使用带显式行尾定界符的完整帧解析，绝不能在任意分块前缀命中时截断数字。
- `kill(-pgid, sig)` 报 `ESRCH` 表示目标进程组已不存在，绝不允许静默回退到单 PID `kill(pid, sig)`。
- 跨过任何睡眠或等待窗口后，所有进程归属与 `starttime_ticks` 必须重新从 `/proc` 核对，任何不可验证的目标一律拒绝发信号；高危信号逻辑必须先用不发真实信号的替身完成边界验证。
