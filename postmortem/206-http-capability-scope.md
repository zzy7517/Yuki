# 206 只读设备从 HTTP 看到无权调用的操作

2026-12-30 · Wave 11A 复审，基线 `379d2f43`

## 发生了什么

同一只读设备的 WebSocket 握手列出 25 项操作，`GET /api/v1/ops` 却列出全部 83 项。调用时主机仍执行权限检查。依赖 HTTP 目录的界面会显示无法使用的功能。

## 根因与修复

[HTTP 入口](../native/server/host_api.blood)提前返回静态目录，自行序列化操作。现在它和 WebSocket 使用相同的调用者上下文、操作目录与编码函数。

## 回归

[协议测试](../apps/host/test/blood-contract-catalog.test.ts)用同一设备分别读取两个目录，逐项对比并检查实际调用权限。测试不固定操作总数。
