# 121 Windows 进程采样用例在第一轮查询时失败

2026-12-28 · [Blood 平台测试](https://github.com/zzy7517/Yuki/actions/runs/52323690475/job/161824598765)

## 发生了什么

同一条真实进程表测试在 Windows 上有时 2.74 秒通过，有时约 5.2 秒失败。改为逐文件串行运行后仍有一次在 5.12 秒失败。Mac 与 Linux 的进程采样通过。

## 根因

[用例](../apps/remote/test/native-sysmon.test.ts)用一次查询同时验证新机器上首次调用 PowerShell CIM 和日常采样。[进程表探针](../apps/remote/src/monitor/process-table.ts)在 Windows 上只等 5 秒，为主机 8 秒请求内的其他探针保留时间。日志里的耗时符合这个上限，无法单凭这些记录把耗时归给 PowerShell 启动或 CIM 查询中的某一段。

## 修复

在 Windows 上先通过已有的 runProbe 接口执行一次真实查询，给首次启动 12 秒，核对父进程、启动时间、CPU 和工作集。随后照常执行原有的真实系统测试，仍使用生产路径和 5 秒限制。两次都必须成功。恢复工作流的文件并行。

## 记住什么

分别记录首次调用和常规采样的结果。首次调用放在独立用例里，失败时可以直接区分。运行中进程表不可用时的警告与资源降级由[监控测试](../apps/remote/test/monitor.test.ts)单独覆盖。类似案例见[浏览器冷启动复盘](120-chromium-mcp-cold-start.md)。
