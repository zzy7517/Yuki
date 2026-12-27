# 101 打开应用时更改外观会被旧的存储值覆盖

2026-12-28 · 本地排查

## 发生了什么

用户启动后立即切换到浅色。设备返回上次保存的深色选择后，界面又切回深色。调色板和字体也有同样的风险。

## 根因

[外观设置](../apps/client/src/app/appearance-preferences.ts)只在更新聊天宽度与侧栏时记录用户操作，其他偏好直接应用较晚返回的初始值。

## 修复

各项偏好都使用[设备偏好存储](../apps/client/src/services/stored.ts)。用户选择后，仍在执行的读取不再覆盖这个值。[回归测试](../apps/client/test/appearance.test.tsx)在首次读取完成前连续选择主题、调色板和字体。

## 记住什么

启动期间写入单值偏好时以最新选择为准。集合偏好还要先保留未修改的条目，参见[复盘 060](060-preferences-hydration-write-race.md)。
