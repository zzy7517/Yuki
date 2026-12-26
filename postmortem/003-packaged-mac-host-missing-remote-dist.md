# 003: 打包版 Yuki.app 内置主机缺少远端产物导致所有 SSH 连接部署失败

2026-12-26 · #451

## 发生了什么

打开 macOS 打包版 `Yuki.app`（`mac-release` 正式包或 adhoc 试用包，使用内置主机），连接任意 SSH 远端机器时始终报：
`Yuki's remote program is not built on this computer and could not be built. Look at what is kept of the attempt in Settings › Logs, then connect again.`
远端守护进程无法部署，所有依赖远端程序的功能（智能体、工作区、任务）在打包版中不可用；仅从源码检出通过 `pnpm start` 启动主机时正常。

## 根因

1. **打包漏打预构建产物且无门禁校验**：`scripts/mac-desktop-host.mjs` 的 `embedDesktopHost` 只打入 `host/node/<arch>` 与 `pnpm deploy` 出的 `host/runtime`（`@yuki/host`），未构建并随包放入 `apps/remote/dist/`（`yuki-remote.cjs`、`yuki-remote-relay.cjs`、`yuki-remote.meta.json`），`assertEmbedded` 也未校验远端产物存在性与哈希。
2. **打包目录与源码检出路径层数不一致**：源码检出中 `apps/host/src/ssh/hosts.ts` 向上 4 级落到仓库根；打包版中主机运行时位于 `Yuki.app/Contents/Resources/host/runtime/src/ssh/hosts.ts`，向上 4 级落到 `Contents/Resources/` 而非 `Contents/Resources/host/`。`apps/host/src/host.ts` 中 `Upgrader.remoteBuild()` 存在同样错位。
3. **只读打包树不能运行时构建**：`bundleOf(root)` 找不到产物时会调用 `scripts/remote.mjs build`，而打包树既不含 `scripts/` 与源码，在 macOS App Translocation 只读挂载下也无法写盘。

## 修复

- `scripts/mac-desktop-host.mjs`：在 `hostLayout` 增加 `remoteDist`（`Contents/Resources/host/apps/remote/dist`）；新增 `buildEmbeddedRemote`，在 `embedDesktopHost` 中通过 `node scripts/remote.mjs build --out <dest> --as apps/remote/dist` 直接向应用包产出最新远端产物（不修改源码检出）；新增 `assertEmbeddedRemote` 并接入 `assertEmbedded`，在打包期强制校验元信息、相对路径、非空文件与 SHA-256。
- `apps/host/src/ssh/deploy.ts`、`apps/host/src/ssh/hosts.ts`、`apps/host/src/host.ts`：新增 `remoteBundleRootOf(hostDir)` 优先命中打包兄弟布局 `../apps/remote/dist/yuki-remote.meta.json` 并回退源码检出根 `../..`；同时强化 `bundleOf` 的只读元数据与文件存在性检查，确保打包版零写盘直读、源码检出自动构建零回归。
- 回归测试：`apps/host/test/ssh-remote-bundle.test.ts` 与 `scripts/mac-desktop-host.test.mjs` 覆盖只读模拟挂载（App Translocation）下搬迁主机直读随包产物、源码检出自动构建与 `assertEmbedded` 各类损坏场景 fail-fast。

## 记住什么

1. 打包后 `@yuki/host` 落在 `Contents/Resources/host/runtime/`，与源码 `apps/host/` 相对父目录层数不同；任何相对路径解析都必须显式兼顾打包布局并用搬迁目录测试验证。
2. macOS 应用包在 App Translocation 下只读，且不含构建脚本与源码：凡是运行时依赖的构建产物都必须随包预构建，并在 `assertEmbedded` 中做完整性与哈希校验。
3. 核查同类相对路径调用方（如 `hosts.ts` 与 `host.ts` 的 `Upgrader.remoteBuild()`），一次修齐避免遗留半条路径。
