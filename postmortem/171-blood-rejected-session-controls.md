# 171 取消被拒后无法插话，目标命令被误发给模型

2026-12-29 · N3 原生服务审查

## 发生了什么

OAR 拒绝停止一轮对话后，Blood 主机仍报告取消成功，清掉待答审批，后续插话也被拒绝。
运行时拒绝设置目标时，主机仍把目标文字交给模型执行。`/goal pause` 会把「pause」当成新任务，查询目标时也可能看到过期状态。

## 根因

[Broker](../native/server/broker_rpc.blood) 先把轮次标为正在停止，再丢弃驱动回执。
[目标命令](../apps/host/src/sessions/blood-engine.ts) 忽略设置失败，缺少普通会话已有的子命令解析。
[OAR 适配器](../apps/remote/src/daemon/oar-adapter.ts) 没有读取 `goal_changed`，Broker 只能回显上次提交的参数。

## 修复

取消时传递轮次号，驱动确认后再更新会话。目标命令共用[普通会话的处理逻辑](../apps/host/src/sessions/commands.ts)，只在成功设置新目标后发起回复，读取和修改都采用本次运行时报告的快照。
[主机回归测试](../apps/host/test/blood-n3-parity.test.ts) 覆盖拒绝后继续插话、不支持或拒绝目标、状态变化、暂停、恢复和预算校验。

## 记住什么

除了核对控制请求送达，还要让驱动明确拒绝，验证原轮次仍可用、没有启动新轮次，并让运行时返回与请求不同的状态。
