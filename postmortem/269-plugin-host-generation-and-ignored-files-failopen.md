# 269: 插件停用后在途主机回调仍返回敏感结果，忽略文件读取失败被误判为可安全清理

2027-01-02 · 本地排查

## 发生了什么

两处安全与防丢边界在异步或错误路径上出现失败放行：一是宿主插件在执行耗时主机回调（最长 120 秒）期间被用户停用或重载后，共享工作进程中的旧代际插件仍收到已完成的敏感响应；二是工作区清理前扫描被 `.gitignore` 忽略的文件（如 `.env`）时，遇到无权限读取或超时，扫描器仍返回 `complete: true`，同时超时后的未捕获异步拒绝可能击穿进程，Windows 反斜杠路径下还可能绕过仓内归属检查。

## 根因

1. [blood-plugin-host.ts](../apps/host/src/plugins/blood-plugin-host.ts) 的 `#handleReverseRequest` 仅在 `await #onHostCall` 之前调用 `verifyToken({ pluginId, generation })`，回调返回后直接向旧代际写出 JSON-RPC 结果（同时其标准输出行解析按字符切片重算 UTF-8 字节长度，存在 O(N²) 退化）。
2. [ignored-files.ts](../packages/reposcan/src/ignored-files.ts) 的 `fileVerdict()` 将读超时或 I/O 失败返回的 `null` 归为普通未保存条目并保持 `complete: true`；`within()` 直接竞态原始 `readFile()` 未中止且未吞掉迟到拒绝；目录包含判断写死 `${budget.real}/` 前缀，在 Windows 下失效。

## 修复

- 在 [blood-plugin-host.ts](../apps/host/src/plugins/blood-plugin-host.ts) 于 `await #onHostCall` 的 `try`/`catch` 两条路径结束后再次执行 `verifyToken()`，代际失效时返回 `stale_generation` 而非结果；并将标准输出分帧重写为 O(N) 原始 `Buffer.indexOf(10)` 实现。
- 在 [ignored-files.ts](../packages/reposcan/src/ignored-files.ts) 中将读取失败或超时统一返回 `unknown`（`complete: false`），改用带 `AbortController` 与 `try/catch` 的 `readWithin()`，并以跨平台 `path.relative()` 替代写死 `/` 前缀判断。
- 在 [blood-n7-plugins-s4.test.ts](../apps/host/test/blood-n7-plugins-s4.test.ts) 与 [cleanup.test.ts](../packages/reposcan/test/cleanup.test.ts) 增加停用后阻断敏感结果与不可读 `.env` 失败关闭回归测试。

## 记住什么

- 跨异步 `await` 的权限与代际令牌校验必须「进门校验、出门复核」，停用/重载后的旧代际绝不能继续接收主机回调返回值。
- 决定是否可删除用户数据的文件扫描遵循「读失败即未知（fail-closed）」原则，超时必须取消底层读取并处理迟到异常，路径包含校验必须跨平台使用 `path.relative`。
