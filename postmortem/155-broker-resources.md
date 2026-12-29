# 155 · Blood Broker 声明支持资源查询却只返回空会话

2026-12-29 · T07 原生服务接入

## 发生了什么

在 Host 启动 Linux Blood Broker 并请求 `machine.resources`，回复只有时间戳和空数组，连机器快照也缺失。Host 把任何非空回复都视为成功，跳过本机采样。即使 ACP 子进程正在运行，详情页也拿不到资源数据。

## 根因与修复

[Broker](../native/server/broker_rpc.blood) 注册了能力，却没有把已有的 Linux 采样器接进 RPC。现在只有 Linux 声明这项能力。[采样器](../native/server/broker_resources.blood) 按启动时的 PID 与启动时间定位 ACP 进程树，按相邻快照计算 CPU。共享 OAR 进程没有独立会话计数，明确标注不可用。Host 对升级期间旧进程的不完整快照沿用原有降级路径。

## 回归

[Host 集成测试](../apps/host/test/blood-resources.test.ts) 经真实套接字校验首帧、ACP 启动、连续采样、会话标签和销毁，再模拟旧回复。撤回修复后首帧缺少 machine，校验失败。[原生测试](../native/server/broker_tests.blood) 覆盖会话排序和截断、共享进程与 cgroup 内存上限。
