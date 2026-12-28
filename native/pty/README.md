# yuki-pty

Linux x64，Blood 0.0.25，Clang 16+，glibc 和 libutil。在本目录离线执行 `blood test` 和 `blood build -o "$PWD/../dist/linux-x64/yuki-pty"`，先创建产物目录。回到仓库根目录运行 `YUKI_NATIVE=1 YUKI_TEST_NATIVE=1 pnpm exec vitest run apps/host/test/native-pty.test.ts apps/host/test/terminal.test.ts`。

沿用 Python 辅助进程的参数和环境。Blood 负责转发、分行解析 fd 3、控制尺寸和退出策略。每个方向最多暂存 16 KiB，控制行超过 4096 字节则丢弃到下一个 LF。Linux C 接口处理 forkpty 与 exec、系统调用错误、信号和 wait 状态。关闭时挂断终端并向会话发 HUP，最多等一秒后对剩余成员发 KILL。回收前保留会话首进程的 PID，支持 pidfd 时通过它发送单进程信号。不会追杀已用 setsid 脱离终端的任务。
