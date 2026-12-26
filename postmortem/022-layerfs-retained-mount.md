# 022: 删除依赖后 LayerFS 工作区无法保存，重开又撞上同名挂载

2026-12-26 · 任务 #447、#455

## 发生了什么

- dev 上的 #447 合并主线后显式运行 `pnpm install --frozen-lockfile --ignore-scripts`。
  pnpm 跨设备换 Store，清理 `node_modules/.pnpm` 时报 EIO，此后根目录也读不出来。
- 北京时间 17:25:26 是调用轨迹中最后一次成功保存。
  17:27:22 写入层最后更新，17:27:28 远端日志记录保存失败。
- 17:31:39 续跑时连续两次卸载失败，再挂载返回 `Exists`。
  任务只看到通用 Git 提示。其他挂载仍能工作。

## 根因

- [LayerFS 2.0.0 的请求分派](https://github.com/Ephemeral-AI-Lab/layerfs/blob/v2.0.0/engine/crates/layerfs-fuse/src/dispatch/requests.rs)
  在保留失败请求时将该挂载设为终止态，拒绝后续请求。
  [FUSE 应答](https://github.com/Ephemeral-AI-Lab/layerfs/blob/v2.0.0/engine/crates/layerfs-fuse/src/request/state.rs)会返回 EIO。
- 同一个 daemon 从 12 月 24 日运行到事后，事故时段内核无 OOM、段错误或磁盘 I/O 错误记录。
  daemon 日志只有监听行，事后打开 81 个文件描述符，上限 102400。
  这排除了进程退出，没有证据指向 FD 耗尽。事后计数无法说明瞬时峰值。
- 登记指向写入层 81，SQLite 只读快检通过，372 条删除记录、391 个零链接 inode。
  v2.0.0 没有记录首条失败请求。不能据此认定某一次 whiteout 或具体系统调用有缺陷。
  参见[同类删除问题](https://github.com/Ephemeral-AI-Lab/layerfs/issues/1426)与[后续诊断补丁](https://github.com/Ephemeral-AI-Lab/layerfs/pull/1468)。
- 在隔离的 v2.0.0 真挂载中，单独删除合成依赖树未触发故障。
  注入一个保留请求后，递归删除和根目录读取均返回 EIO，仍可提交，普通卸载返回 `Retained / Requests`。
- 现场强卸载回执为 `abort=Written`、`detach=NotAttempted`、`Retained / Requests`，明确要求不要重发。
  Yuki 吞掉错误，懒卸载后根据空目录判定成功。LayerFS 仍持有同名工作区，后续挂载被拒。

## 修复

- [工作区生命周期](../packages/reposcan/src/layerfs/workspace.ts)先核对独立登记，再通过 daemon 保存。
  运行中不卸载。重开只在保存和普通卸载均确认后重挂，拒绝时保留写入层和记录。
- 旧版遗留空目录遇到 `Exists` 时也要核实归属，最多恢复一次。
  日志区分检查点是否已确认，任务提示检查 LayerFS 恢复信息。
- [任务说明](../apps/host/src/tasks/briefing.ts)提醒 Worker 将依赖重装移到普通文件系统。
  [回归测试](../packages/reposcan/test/layerfs-recovery.test.ts)核对最后一次保存之后的文件和失败时的调用次数。

## 记住什么

- 挂载路径、daemon 登记、检查点是三个独立事实。目录变空不能证明卸载完成。
- 保存能走独立控制通道。先保全数据，再尝试恢复访问，保留上游第一次拒绝的原因。
