# 全局任务总览的工位与动态反馈（#202）

[观看 8 秒录屏](dispatch.mp4) · [改前](before.png) · [改后](dark.png) · [选中 #182](dark-selected.png) · [浅色](light.png)

深色对照取自 macOS 原生无头窗口，视口为 1440 × 900，保留桌面侧栏。改前为 `b023cf3d`。两次均从全局 Leader 打开总览，使用同一组[隔离数据](../../../apps/client/test/fixtures/task-dispatch-data.tsx)。原生基线中底盘未显示，图中保留实际渲染结果。另见长中文标题的[平板](760.png)和[手机](390.png)布局。

![#191 从执行到等待、恢复和待验收](station.gif)

工位采用 Blender 建模并预渲染的[机械臂与底座](../../../apps/client/assets/workstations)。运行时探针贴近芯片，工作点和前沿灯带持续发光。等待时机械臂折起，故障或阻塞时退开，待验收时抬起，未分配的工位留空。状态文字始终可见，开启减少动态效果后保留静态姿态。

录屏来自 Mac 上的无头 Chromium，直接打开任务页，裁掉夹具按钮。看左上角的 #191 和右侧 Mira 连线。工位先运行，再离线排队，恢复时光点从任务移向执行者。工具结果和本轮完成分别触发一次反向光点，完成后进入待验收。最后选中 #182，虚线指示父子关系，实线指示前置依赖。录屏中的变化由夹具更新任务和会话记录触发。

[回归测试](../../../apps/client/test/task-dispatch-overview.test.tsx)可在仓库根目录执行。

```sh
pnpm --filter @yuki/client test test/task-dispatch-overview.test.tsx
```
