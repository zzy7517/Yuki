# 架构决策记录（ADR）

这里记的是产品与主机行为上的硬约束：改代码前先读对应条目；要改约束，先改 ADR，再动实现。

客户端观感、组件与文案的决定仍写在 [`docs/DESIGN.md`](../DESIGN.md) §17。两边交叉时，在 §17 的那一行链到这里的编号。

| 编号                                                  | 标题                                                                                  | 状态                                              |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------- |
| [0001](0001-default-steer-while-running.md)           | 群聊与任务聊天：运行中默认 steering                                                   | Accepted                                          |
| [0002](0002-task-conversations.md)                    | 任务与普通单聊共用会话执行流程                                                        | Accepted                                          |
| [0003](0003-project-directories.md)                   | 群聊和任务归属一个项目，工作目录可以有多个                                            | Accepted；其中「群聊 / 单聊」的分法被 0004 取代   |
| [0004](0004-project-leader-shared-context.md)         | 项目只有一位 Leader，聊天是话题，智能体在一个项目里共用一份上下文                     | Accepted。单聊规则见 0005                         |
| [0005](0005-project-agent-chats.md)                   | 项目内每位智能体一条单聊，使用项目的全部目录。输入框选择见 0009                       | Accepted                                          |
| [0006](0006-desktop-sidebar-tasks.md)                 | 桌面侧栏以全局 Leader 代替「聊天」并集中展示待办                                      | Accepted                                          |
| [0007](0007-rust-worktree-build-acceleration.md)      | Rust 跨 Worktree 构建加速：私有目录托管 `huacnlee/cargo` 与会话级注入                 | Accepted                                          |
| [0008](0008-leader-memory.md)                         | Leader 记忆与执行配置分离                                                             | 已确认方向，分阶段实施                            |
| [0009](0009-agent-and-runtime-selection.md)           | 创建时选择执行者，已有普通聊天和任务保留运行方式切换                                  | Accepted                                          |
| [0010](0010-memory-log-plugin.md)                     | 以宿主插件方式落地 SQLite 原始日志与三层记忆                                          | Accepted                                          |
| [0011](0011-host-plugin-platform-and-review-suite.md) | 顶层宿主插件底座、统一声明式触发器与只读代码审查插件边界                              | Accepted                                          |
| [0012](0012-client-protocol.md)                       | 客户端与主机按通信协议版本握手                                                        | Accepted                                          |
| [0013](0013-remote-schedule-changes.md)               | 关联远端计划的变更须先核实                                                            | Accepted                                          |
| [0014](0014-computer-use.md)                          | 电脑操作：有自己身份的 helper、不挡住工具调用的审批、先做控件动作、放开的操作要人证明 | Accepted。方案 2026-12-27 定稿，这一期交付第 1 层 |
