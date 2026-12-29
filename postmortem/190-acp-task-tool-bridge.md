# 190 原生 ACP 任务未收到所属会话的 Yuki 工具

2026-12-30 · Wave 6 验收，基线 `d326a21b`

## 发生了什么

切换到原生 ACP 后，任务可以启动却无法在所属蜂群发帖或汇报完成。该路径漏掉了复盘 175 约束的工具接入。

## 根因

Host 只给旧驱动建立工具桥，Broker 拒绝 ACP 携带桥地址，创建会话时发送空工具列表。

## 修复

[驱动](../apps/host/src/sessions/blood/drivers.ts)协商 `session.acpTaskMcpV1` 后，只传本会话的私有端点。Broker 在启动时注入 `yuki`，接回时核对身份后更新链接。回归从生产入口调用 `swarm_post` 和 `finish_task`，检查释放后清理。

## 记住什么

只有在工具的目标记录中看到预期结果，才能证明任务链路可用。
