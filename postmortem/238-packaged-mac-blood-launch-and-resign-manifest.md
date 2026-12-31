# 238: 打包版 Yuki.app 找不到内置 yuki-server 与资产，且重签破坏 darwin 远端清单

2026-12-31 · #461

## 发生了什么

在打包版 macOS `Yuki.app` 中，`yuki-bootstrap` 启动 `desktop-launch.mjs` -> `supervisor.mjs` -> `src/main.ts` 后，无法找到已打入 `Contents/Resources/host/bin/yuki-server` 的原生服务端，也无法定位 `Contents/Resources/host/assets/` 中的离线产物库、模板和价格表；同时，若包内包含 `host/remote-bins/darwin-*/yuki-server`，`mac-release.mjs` 的 `resignBundle` 会在 `remote-bins/manifest.json` 写出后再对这些 Mach-O 载荷执行 `codesign`，导致字节大小和 SHA-256 漂移，运行时 `ssh_bin_try_packaged()` 拒绝分发。

## 根因

1. **相对路径按源码树层数写死**：`apps/host/src/blood-server.ts` 默认只查找 `../../../native/server/dist/yuki-server`，打包树中运行时位于 `Contents/Resources/host/runtime/src/`，未探测同级 `../../bin/yuki-server` 与 `../bin/yuki-server`；`blood-host-launcher.ts` 与 `desktop-launch.mjs` 也未按同级 `host/assets/` 补齐 `YUKI_ARTIFACTS_LIBS_DIR`、`YUKI_ARTIFACTS_TEMPLATES_DIR` 与 `YUKI_BUNDLED_PRICES_PATH`。
2. **打包验收停在 `--version`**：`scripts/mac-desktop-host.mjs` 的 `checkHostEntry` 只运行 `src/main.ts --version`，早于 `resolveBloodServerBinary()`，未能暴露打包路径错位。
3. **重签与清单生成顺序倒置**：`embedRemoteBloodBinaries` 先写 `manifest.json`，`resignBundle` 随后扫描 `Contents/Resources` 并签名 `host/remote-bins/darwin-*/yuki-server`，改写了磁盘字节却未在封签外层 `Yuki.app` 前重算清单。

## 修复

- `apps/host/src/blood-server.ts`：未指定显式路径或 `YUKI_BLOOD_SERVER_BIN` 时，依次探测 `../../bin/yuki-server`、`../bin/yuki-server` 与源码检出 `../../../native/server/dist/yuki-server`（显式路径仍失败关闭）。
- `apps/host/src/blood-host-launcher.ts` 与 `apps/host/desktop-launch.mjs`：新增 `resolvePackagedHostEnv`，在不覆盖已有环境变量的前提下自动补齐 `host/assets/`（`YUKI_ARTIFACTS_LIBS_DIR`、`YUKI_ARTIFACTS_TEMPLATES_DIR`、`YUKI_BUNDLED_PRICES_PATH`）与已随包打入 `host/adapters/` 时的 `YUKI_DESKTOP_RESOURCES_DIR`。
- `scripts/mac-desktop-host.mjs` 与 `scripts/mac-release.mjs`：强化 `checkHostEntry` 在存在 `host/bin/yuki-server`（或 `expectBloodServer`）时实测 `resolveBloodServerBinary()` 与 `resolvePackagedHostEnv()`；新增 `refreshRemoteBinsManifest`，在 `resignBundle` 签完内层 Mach-O 后、封签外层 `Yuki.app` 前重算并核验 `remote-bins/manifest.json`，并在 `resignBundle` 后再次执行 `assertEmbeddedRemoteBins`；新增 `embedAdapters` / `assertEmbeddedAdapters` 支持随包暂存校验过的 Lody Adapter。
- 回归测试：`scripts/mac-desktop-host.test.mjs`、`scripts/mac-release.test.mjs` 与 `apps/host/test/blood-host-launcher-n7.test.ts` 覆盖只读搬迁目录解析、缺失二进制 fail-closed、以及模拟 `codesign` 改写 `darwin-arm64` 载荷后清单在外层封签前刷新并通过校验。

## 记住什么

1. 打包版 `Yuki.app` 的目录层数与源码检出不同，且 App Translocation 下只读；`checkHostEntry` 必须实测真实启动解析路径而非仅跑 `--version`。
2. 凡在 `codesign` 之前生成的 Mach-O 文件哈希清单，必须在签完内层二进制后、封签外层 `.app`（生成 `CodeResources`）之前重算并校验，才能同时满足 Apple 签名完整性与运行时哈希校验。
3. 补齐默认资产或资源环境变量时始终检查非空后再写入，绝不覆盖调用方或用户显式设置的值。
