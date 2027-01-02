# 272: 切换主机后运行时列表与 LayerFS/Rust 加速面板沿用旧主机状态并残留过期账号缓存

2027-01-02 · 本地排查

## 发生了什么

在设置页的运行方式列表以及 Beta 面板（LayerFS、Rust 加速）中，切换连接的服务端主机后，只要目标机器 ID 依然是 `"local"` 且在线状态同为 `true`，面板便不会清空旧主机的运行方式、挂载槽位、容量上限或加速状态，也不向新主机发起探测；此外运行方式列表中慢速后台探测会覆盖较新的显式刷新、阻止用户手动刷新，且 `configureRuntime()` 后自定义 profile 的账号状态缓存仍残留旧值；LayerFS 保存挂载上限期间还允许并发点击「停用 LayerFS」。

## 根因

1. [listing.ts](../apps/client/src/pages/settings/runtimes/listing.ts) 的 `ask()`/`refreshRuntime()` 缺少按机器单调递增的 `machineGen`、宿主身份与销毁栅栏，`bumpMachine()` 未清理在途 `probingRuntime`；`refreshRuntime()` 只判是否有任意探测在途而丢弃显式 `fresh: true` 刷新；`configureRuntime()` 仅失效默认账号键，漏掉 `${machineId}\n${runtime}\n*` 自定义 profile 键。
2. [layerfs-panel.tsx](../apps/client/src/pages/settings/layerfs-panel.tsx) 与 [rust-acceleration-panel.tsx](../apps/client/src/pages/settings/rust-acceleration-panel.tsx) 的生命周期 `effect()` 只依赖 `machineId`/`online` 而未订阅 `hostIdentity(host.address())`；`LayerPanel` 的操作按钮、`run()`、`askChat()` 和 `request()` 也未对 `savingLimit()` 做互斥，且重入 `request()` 前未清理旧的 `installing` 轮询定时器。

## 修复

- 在 [listing.ts](../apps/client/src/pages/settings/runtimes/listing.ts) 引入按机器 `machineGen`、`clearMachineProbes()`、主机会话与组件销毁栅栏、`{ token, fresh }` 探测抢占，以及按 `(machineId, runtime)` 前缀批量失效自定义 profile 账号缓存。
- 在 [layerfs-panel.tsx](../apps/client/src/pages/settings/layerfs-panel.tsx) 与 [rust-acceleration-panel.tsx](../apps/client/src/pages/settings/rust-acceleration-panel.tsx) 统一订阅 `hostIdentity(host.address())`，切主机时清空状态、递增代际并重新探测；为 LayerFS 补齐 `savingLimit()` 互斥保护与轮询定时器清理。
- 在 [runtime-listing-races.test.tsx](../apps/client/test/runtime-listing-races.test.tsx)、[layerfs-panel-races.test.tsx](../apps/client/test/layerfs-panel-races.test.tsx) 与 [rust-acceleration-host-switch.test.tsx](../apps/client/test/rust-acceleration-host-switch.test.tsx) 新增切主机、探测抢占与并发按钮回归测试。

## 记住什么

- 客户端跨主机复用的 per-machine 面板与 store，其 `effect` 依赖与异步栅栏必须同时包含 `(hostIdentity, machineId)`，绝不能假设 `"local"` 全局唯一。
- 后台低优先级探测与用户显式 `fresh` 刷新必须区分优先级并受代际栅栏约束；涉及磁盘/配置保存的操作（如 `savingLimit`）必须与破坏性切换按钮互斥。
