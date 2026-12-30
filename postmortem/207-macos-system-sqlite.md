# 207 Mac 启动器误拒绝系统 SQLite

2026-12-30 · Wave 11A Mac arm64 复验

## 发生了什么

默认加载 Homebrew SQLite 3.50.3 时六组测试全部通过。显式指定系统 SQLite 3.51.0 后，三项协议测试在启动前失败，冒烟脚本也判定库不存在。直接启动二进制却能正常读取库版本并完成握手。

## 根因与修复

系统 SQLite 可以只存在于 dyld 共享缓存中。[启动器](../apps/host/src/blood-host-launcher.ts)和[冒烟脚本](../scripts/blood-macos-smoke.mjs)只在 macOS 将 `/usr/lib/libsqlite3.dylib` 交给原生加载器判定。其他显式路径仍须存在，显式加载失败仍报错。

## 回归

[启动器测试](../apps/host/test/blood-host-launcher-n7.test.ts)同时覆盖系统路径和错误路径。[脚本测试](../scripts/blood-macos-smoke.test.mjs)模拟文件不可见。Mac 真机验收要显式指定系统库并核对实际加载版本，避免默认选择 Homebrew 掩盖问题。
