# 客户端只画主机提供的能力

## 职责与边界

客户端是一套 nsh 应用。它不决定主机能做什么。连上时主机在 `hello` 里给出可调用的操作；客户端没有的就不画。项目页、SSH 主机、收件箱、更新，都服从这份名单。

客户端不执行任务，不起 git，也不伪造一份操作名单来打开主机没有的界面。

## 事实来源

- 操作名单的唯一写入：`Wire.hello`（`packages/client-contracts/src/wire.ts`）把帧里的 `frame.ops` 收成 `state.ops`。还没打招呼时 `initialWireState` 的 `ops` 是空数组。
- 客户端问「能不能调用」：`createHost` 返回的 `can`（`apps/client/src/services/host.ts`），实现是 `state().ops.includes(op)`。
- 导航和设置里哪些区块出现：`useFeatures`（`apps/client/src/services/features.ts`），只看 `can` 和 `state.targets`。

测试夹具（`apps/client/test/fixtures/`）可以写一份假的 `ops`，因为那是在冒充一台主机。`apps/client/src` 里不能写。守卫是 `apps/host/test/architecture-boundaries.test.ts`。

## 主要运行路径

1. 套接字连上，第一帧是 hello。`Wire.hello` 记下 `ops` 和当时的 state。
2. `useFeatures` 和各页的 `host.can("…")` 决定导航、按钮和设置节在不在。
3. 用户的操作经 `host.call` 发给主机。主机没登记的操作，客户端不应画出入口。

## 约束

- 生产代码里的能力来自 hello，不来自客户端常量。
- 还没连上过时，个别入口可以先占着位置（`everConnected` 为假）。一旦连上，以主机这份名单为准。
- 文案和设计值不在这一页。它们对齐 [docs/DESIGN.md](../DESIGN.md)，由 `pnpm lint:client` 扫。

## 现有验证命令

- `pnpm test` 中的 `apps/host/test/architecture-boundaries.test.ts`（客户端源码不得出现自己写的 `ops` 数组）。
- `pnpm test:client`（nsh）和 `pnpm lint:client`。
- 契约：`packages/client-contracts/test/wire.test.ts`。
