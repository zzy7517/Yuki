# yuki-sysmon

Linux x64，Blood 0.0.25，Clang 16+，glibc。先创建产物目录。在本目录离线运行 `blood test` 和 `blood build -o "$PWD/../dist/linux-x64/yuki-sysmon"`。回到仓库根目录运行 `YUKI_NATIVE=1 YUKI_TEST_NATIVE=1 pnpm exec vitest run apps/remote/test/native-sysmon.test.ts apps/remote/test/monitor.test.ts`。

- `machine` 读取各逻辑核在 `/proc/stat` 的累计毫秒数（与 Node 的 user、nice、sys、idle、irq 对齐），以及 `/proc/meminfo` 中总内存和可用内存的字节数。
- `sessions <daemonPid> <queries>` 接收 JSON 数组，每项只含数字数组 `roots` 和数字 `shim`、`parent`。按输入顺序返回推断的根 PID（使用显式根或无法推断时为 0）、进程数、累计微秒和 RSS 字节数。先找根 PID，再看进程组，最后追溯父进程。多个会话共享同一根时归给首个。父进程启动晚于子进程时停止。进程名可含右括号或非 UTF-8 字节。仅通过 libc 的 sysconf 取得时钟频率和页大小。
- 探针只读，标准输出仅含 JSON。任一进程的 stat 在读取前消失会跳过该进程。读取到无法解析的记录或系统计数不完整时整次探针失败。主机侧设 1500 毫秒超时和 1 MiB 输出上限。参数超过系统限制也会走原有回退路径。cgroup v2 精确计数、内存压力、跨帧 CPU 差值、OAR 降级与展示排序由 TypeScript 处理。
