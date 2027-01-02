# Postmortem 事故档案

本目录记录 Setsuna 线上与主线上的重要事故。**排查问题、修复 bug 或改动已有模块前，先搜索本目录相关报告，避免重复踩坑。**

## 何时必须写

修复以下任一类问题时，在**同一个 fix commit** 里新增一篇报告（不拖到事后补写）：

- P0 / P1 级故障（数据丢失、静默丢消息、崩溃、越权或核心链路不可用）
- 跨模块/跨进程/异步竞态导致的隐蔽 bug
- 历史上已经修过、但换一条路径再次复发的问题
- 排查耗时明显超出预期、包含反直觉根因的缺陷

单点拼写错误或无复发风险的琐碎修复不必写。

## 命名与篇幅

- 文件名：`postmortem/NNN-<english-kebab-slug>.md`（从 `001` 递增编号，slug 用 3–6 个英文词直白描述现象，如 `001-stale-snapshot-dropped-live-reply.md`）。
- 篇幅和写法参考 [001](001-chat-send-scroll-follow-regression.md) 和 [002](002-renamed-repo-pr-badge-dropped.md)，通常约 20–30 行。写清故障、原因和防线即可，不限字数，不必凑行数。
- 写完同步把该篇补进文末索引表，并在提交说明中注明报告编号（如 `Postmortem 001`）。

## 固定 4 段结构（模板）

```markdown
# NNN: <一句话说清用户看到的现象>

YYYY-MM-DD · #<Issue 或 PR 编号>

## 发生了什么

用一小段写清触发条件、用户或调用方看到的现象和影响范围。

## 根因

列出 2–4 条，指出关键文件或函数，说明哪个判断、状态变化或执行顺序导致了故障。

## 修复

简述改动如何消除故障，注明回归测试或静态守卫验证了什么。

## 记住什么

提炼 2–3 条可复用的经验，写明下次设计、审阅或测试同类代码时要检查什么。
```

## 与 `LESSONS.md` 的衔接

- `postmortem/` 保存单次事故的精炼现场与根因（同提交落盘）。
- [LESSONS.md](../LESSONS.md) 追踪同类问题在不同天的复发次数；同一类根因出现 3 次后，升进 [docs/code-standards.md](../docs/code-standards.md) 成为正式规范或自动化守卫。
- 防复发按「类型与状态机约束 > 自动化测试与静态守卫 > 文档规则」顺序前移，前两层能兜住就不往规范文档加字。

## 索引

| 编号 | 日期       | 标题                                                                                                                                                       | 相关提交 / PR     |
| ---- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| 001  | 2026-12-26 | [聊天页发送消息后不自动下滑、反而弹出「回到最新」按钮](001-chat-send-scroll-follow-regression.md)                                                          | #433              |
| 002  | 2026-12-26 | [改名/迁移仓库的右侧工作区边栏不再显示 PR 状态标识](002-renamed-repo-pr-badge-dropped.md)                                                                  | #444              |
| 003  | 2026-12-26 | [打包版 Yuki.app 内置主机缺少远端产物导致所有 SSH 连接部署失败](003-packaged-mac-host-missing-remote-dist.md)                                              | #451              |
| 004  | 2026-12-26 | [Antigravity 恢复会话后无法派单](004-leader-mcp-preload-lost.md)                                                                                           | #450              |
| 005  | 2026-12-26 | [更换产物模板时重新启用了已撤销的文档库权限](005-artifact-template-restored-grants.md)                                                                     | #383              |
| 006  | 2026-12-26 | [修改产物存储后，预览仍可把旧内容写回](006-artifact-viewer-stale-data.md)                                                                                  | #383              |
| 007  | 2026-12-26 | [完整 Chrome 无法读取沙盒子进程的验收结果](007-artifact-preview-frame-process.md)                                                                          | #383              |
| 008  | 2026-12-26 | [历史页面仍可改写新版产物的键值数据](008-artifact-stale-page-kv.md)                                                                                        | #383              |
| 009  | 2026-12-26 | [运行过早期产物版本的主机升级时重复添加数据库列](009-artifact-preview-migration-repeated.md)                                                               | #383              |
| 010  | 2026-12-26 | [上游取消后，下游丢掉已收的指令或跳过依赖开工](010-cancelled-dependency-lost-input.md)                                                                     | #384              |
| 011  | 2026-12-26 | [停止后旧插话再开一轮，启动期间选的「晚点再看」被覆盖](011-late-task-callbacks.md)                                                                         | #384              |
| 012  | 2026-12-26 | [编辑历史消息会清掉未发送的草稿和附件](012-history-edit-lost-draft.md)                                                                                     | #384              |
| 013  | 2026-12-26 | [草稿读取或迁移失败时会丢失草稿和待发消息](013-draft-storage-read-failure.md)                                                                              | #384              |
| 014  | 2026-12-26 | [工作区切换分支后仍显示上一分支的 PR 链接](014-stale-branch-pr-badge.md)                                                                                   | #384              |
| 015  | 2026-12-26 | [编辑重跑后历史日志漏掉新问答](015-memory-rewind-missed-revisions.md)                                                                                      | #384              |
| 016  | 2026-12-26 | [发布新版本时已确认的产物改名被撤销](016-artifact-rename-lost-on-publish.md)                                                                               | #384              |
| 017  | 2026-12-26 | [定时任务暂停后仍向执行者发送提示词](017-paused-schedule-still-started.md)                                                                                 | #384              |
| 018  | 2026-12-26 | [旧回执关闭了已经修改的计划，并把新提示词写入旧会话](018-stale-schedule-overwrote-edits.md)                                                                | #384              |
| 019  | 2026-12-26 | [新任务首轮执行漏掉了描述里的附件](019-task-started-before-attachments.md)                                                                                 | #384              |
| 020  | 2026-12-26 | [在查询 PR 期间切换分支会留下旧分支的检查结果](020-stale-review-after-branch-switch.md)                                                                    | #386              |
| 021  | 2026-12-26 | [主线前进后，检查面板漏报冲突文件](021-stale-pr-base-hid-conflicts.md)                                                                                     | #386              |
| 022  | 2026-12-26 | [删除依赖后 LayerFS 工作区无法保存，重开又撞上同名挂载](022-layerfs-retained-mount.md)                                                                     | #455              |
| 023  | 2026-12-26 | [Worker 收到成功回执，重启后 Leader 没收到请示和汇报](023-leader-outbox-restart.md)                                                                        | `8e7a8b0e`        |
| 024  | 2026-12-26 | [同一 SSH 账号下空库主机清空另一台主机的定时计划](024-ssh-schedule-ownership.md)                                                                           | `8e7a8b0e`        |
| 025  | 2026-12-26 | [删除任务后，历史索引漏掉其他任务的工具输出和失败记录](025-reused-log-tail.md)                                                                             | `8e7a8b0e`        |
| 026  | 2026-12-26 | [主机重启后，尚未发出的插话显示已加入](026-steer-delivery-restart.md)                                                                                      | `8e7a8b0e`        |
| 027  | 2026-12-26 | [切换插件后，当前连接的差异卡片仍沿用旧能力](027-plugin-capabilities-stale.md)                                                                             | `8e7a8b0e`        |
| 028  | 2026-12-26 | [主机启动中断后，已启动的服务没有全部退出](028-partial-host-startup.md)                                                                                    | `8e7a8b0e`        |
| 029  | 2026-12-26 | [关闭会话后，尚在启动的进程仍能回到会话列表](029-session-open-outlived-close.md)                                                                           | `8e7a8b0e`        |
| 030  | 2026-12-26 | [只修改共享代码时，SSH 仍发送旧的远端程序](030-remote-build-inputs.md)                                                                                     | `8e7a8b0e`        |
| 031  | 2026-12-26 | [手动模拟的 MCP 连接被测试进程抢占](031-duplicate-test-mcp-shim.md)                                                                                        | #393              |
| 032  | 2026-12-26 | [MCP 桥接测试清理目录时模拟 CLI 仍在退出](032-mcp-fixture-teardown.md)                                                                                     | #393              |
| 033  | 2026-12-26 | [远端错误缺少字段时，主机仍按会话丢失处理](033-malformed-runtime-errors.md)                                                                                | `e66f0444`        |
| 034  | 2026-12-26 | [迟到的推送让 Leader 右栏重新显示过期报价](034-delayed-market-tick.md)                                                                                     | #395              |
| 035  | 2026-12-26 | [任务中断测试在运行时收到任务说明前就检查输入次数](035-task-brief-test-race.md)                                                                            | #397              |
| 036  | 2026-12-26 | [手机重连时，旧连接的关闭通知可能清掉待确认凭据](036-stale-relay-credential.md)                                                                            | #397              |
| 037  | 2026-12-26 | [点击左侧收件箱草稿或旧对话条目时误跳到无关的临时聊天](037-inbox-archived-chat-redirect.md)                                                                | #457              |
| 038  | 2026-12-26 | [项目归档或删除后，远端仍保留启用的定时计划](038-remote-schedule-after-archive.md)                                                                         | `c3622aa8`        |
| 039  | 2026-12-26 | [隐藏未跟踪文件后，清理工作树会误删新文件](039-hidden-untracked-files-lost.md)                                                                             | 本地排查          |
| 040  | 2026-12-26 | [定时任务创建工作树失败时会删除同名目录中的文件](040-schedule-worktree-collision.md)                                                                       | `a79114fa`        |
| 041  | 2026-12-26 | [计划 ID 被复用时，已完成的运行结果可能发给另一台主机](041-schedule-notification-owner.md)                                                                 | `a79114fa`        |
| 042  | 2026-12-26 | [定时任务停止后，SSH 连接变化会重新挂上监听](042-schedule-watch-after-stop.md)                                                                             | `a79114fa`        |
| 043  | 2026-12-26 | [创建或迁移计划时，刚归档的项目或已删除的智能体仍能被绑定](043-schedule-binding-changed.md)                                                                | `a79114fa`        |
| 044  | 2026-12-26 | [两个智能体同时创建计划可以绕过重复检查和数量限制](044-schedule-agent-quota-race.md)                                                                       | `a79114fa`        |
| 045  | 2026-12-27 | [残缺的定时回执会打断整批同步](045-malformed-schedule-receipts.md)                                                                                         | #409              |
| 046  | 2026-12-26 | [搁置任务选择「不回答」后没有继续](046-parked-question-skip-stalled.md)                                                                                    | 本地排查          |
| 047  | 2026-12-26 | [旧消息误消了刚发出的追问](047-previous-message-canceled-question.md)                                                                                      | 本地排查          |
| 048  | 2026-12-26 | [侧栏和弹层把多题请求合成了一道题](048-native-question-flattened-in-panel.md)                                                                              | 本地排查          |
| 049  | 2026-12-27 | [提问弹层收到失效回执仍按成功关闭](049-stale-question-acknowledgement.md)                                                                                  | 本地排查          |
| 050  | 2026-12-27 | [部分原生题号导致界面空白或漏答](050-literal-question-ids.md)                                                                                              | 本地排查          |
| 051  | 2026-12-26 | [两台主机的同号任务可能进入同一份工作树](051-shared-worktree-task-number.md)                                                                               | #408              |
| 052  | 2026-12-27 | [任务重跑接管了用户后来创建的同名分支](052-deleted-task-branch-reused.md)                                                                                  | #408              |
| 053  | 2026-12-27 | [同号任务可能打开其他任务的 LayerFS 快照](053-shared-layer-workspace-collision.md)                                                                         | #408              |
| 054  | 2026-12-27 | [同名标签让清理误判任务分支已合入](054-tag-shadowed-task-branch.md)                                                                                        | #408              |
| 055  | 2026-12-27 | [推送时回到原值，窗口仍停在中间状态](055-reentrant-state-delivery.md)                                                                                      | `d7101b53`        |
| 056  | 2026-12-27 | [回复启动失败后会话仍显示忙碌](056-reply-start-retained-lane.md)                                                                                           | `d7101b53`        |
| 057  | 2026-12-27 | [任务里新建自由聊天后，草稿立即被丢弃](057-task-chat-draft-discarded.md)                                                                                   | `cc3f45bd`        |
| 058  | 2026-12-27 | [非字符串订阅过滤器导致同目标其他客户端漏收事件](058-non-string-subscribe-filter-broke-events.md)                                                          | PR #410 (V1)      |
| 059  | 2026-12-27 | [首次滚动前内容增高误脱离贴底，以及视口扩大后上滑无法脱离贴底](059-stick-to-bottom-pre-scroll-and-viewport-expand.md)                                      | PR #410 (V3/V20)  |
| 060  | 2026-12-27 | [卡片折叠偏好与浏览器配置名在首次读取完成前写入覆盖旧记录](060-preferences-hydration-write-race.md)                                                        | PR #410 (V18/V19) |
| 061  | 2026-12-27 | [Worker 向 Leader 请示与汇报的系统消息在聊天流中退化为居中裸摊纯文本](061-worker-leader-system-notice-raw-dump.md)                                         | Task #464         |
| 062  | 2026-12-27 | [聊天页底部提问卡正文超长时撑满并溢出视口导致选项与输入框被裁切](062-question-strip-overflow-clipping.md)                                                  | Task #466         |
| 063  | 2026-12-27 | [其他窗口改了负责人或任务状态，本窗口仍显示旧值](063-optimistic-state-masked-updates.md)                                                                   | 本地排查          |
| 064  | 2026-12-27 | [页签回收误关了仍在使用的页面](064-browser-tab-lifecycle-races.md)                                                                                         | #354              |
| 065  | 2026-12-27 | [接管失败后页签仍显示忙碌，SSH 改名会丢页签](065-browser-host-state-races.md)                                                                              | #354              |
| 066  | 2026-12-27 | [删除检查漏掉了正在执行的远端计划](066-ssh-schedule-work-visibility.md)                                                                                    | 本地排查          |
| 067  | 2026-12-27 | [执行中改绑智能体后可误删原账号](067-schedule-account-rebound.md)                                                                                          | 本地排查          |
| 068  | 2026-12-27 | [暂停 SSH 计划后主机仍显示执行者忙碌](068-ssh-schedule-discard.md)                                                                                         | 本地排查          |
| 069  | 2026-12-27 | [全量审查误用旧报告或单文件报告](069-incomplete-review-cache.md)                                                                                           | 本地排查          |
| 070  | 2026-12-27 | [远端产物传输不完整仍会成功](070-incomplete-remote-artifact.md)                                                                                            | 本地排查          |
| 071  | 2026-12-27 | [项目检出不可用时误判工作树已合入](071-worktree-compared-to-itself.md)                                                                                     | 本地排查          |
| 072  | 2026-12-27 | [同一会话在重连时重复同步](072-duplicate-session-resync.md)                                                                                                | 本地排查          |
| 073  | 2026-12-27 | [回退到调用处后，后台刷新把光标移回旧位置](073-refresh-reset-code-position.md)                                                                             | 开发验证          |
| 074  | 2026-12-27 | [点击结果遗漏了页面同步输出的控制台错误](074-click-missed-console-error.md)                                                                                | PR #425           |
| 075  | 2026-12-27 | [切换配置目录后 MCP 误认同名条目](075-mcp-config-ownership.md)                                                                                             | 本地排查          |
| 076  | 2026-12-27 | [工作区差异转义后超出远端帧上限](076-workspace-diff-frame.md)                                                                                              | 本地排查          |
| 077  | 2026-12-27 | [任务汇报回滚后客户端仍收到审核通知](077-task-report-before-commit.md)                                                                                     | 本地排查          |
| 078  | 2026-12-27 | [工作区检查结束后，已结束的 Worker 还能委派任务](078-delegation-after-probe.md)                                                                            | 本地排查          |
| 079  | 2026-12-27 | [先发的附件被后发的文字越过](079-steer-order-and-receipts.md)                                                                                              | 本地排查          |
| 080  | 2026-12-27 | [插件停用后旧回调仍能访问资源](080-plugin-lifetime.md)                                                                                                     | 本地排查          |
| 081  | 2026-12-27 | [断线后误把远端计划当作空闲](081-ssh-schedule-offline-deletion.md)                                                                                         | 本地排查          |
| 082  | 2026-12-27 | [并发部署会清掉另一条 SSH 连接的临时文件](082-ssh-deployment-temp-collision.md)                                                                            | 本地排查          |
| 083  | 2026-12-27 | [重连前的回放请求会抹掉新连接的会话](083-stale-ssh-session-replay.md)                                                                                      | 本地排查          |
| 084  | 2026-12-27 | [旧安装会话验证完成后覆盖新会话](084-layerfs-install-chat.md)                                                                                              | 本地排查          |
| 085  | 2026-12-27 | [工作树错误在 SSH 和任务消息之间丢了来源](085-worktree-failure-source.md)                                                                                  | 本地排查          |
| 086  | 2026-12-27 | [技能预览沿父目录软链接越界](086-skill-preview-directory-link.md)                                                                                          | 本地排查          |
| 087  | 2026-12-27 | [Cursor 清理临时目录误删同名前缀的数据](087-cursor-home-ownership.md)                                                                                      | 本地排查          |
| 088  | 2026-12-27 | [Cursor 模型旧探测覆盖新结果](088-cursor-model-refresh.md)                                                                                                 | 本地排查          |
| 089  | 2026-12-27 | [客户端把不完整的下载当作成功](089-incomplete-client-download.md)                                                                                          | 本地排查          |
| 090  | 2026-12-27 | [从安装会话返回时丢失来源页](090-install-chat-return.md)                                                                                                   | 本地排查          |
| 091  | 2026-12-27 | [MCP 连接池漏掉初始化中的服务](091-mcp-backend-lifetime.md)                                                                                                | 本地排查          |
| 092  | 2026-12-27 | [MCP 按块读取时误拒绝长度合规的消息](092-mcp-crlf-boundary.md)                                                                                             | 本地排查          |
| 093  | 2026-12-27 | [历史日志补扫漏读保存的会话范围](093-memory-log-conversation-scope.md)                                                                                     | 本地排查          |
| 094  | 2026-12-27 | [第二个守护进程启动时删除了在用日志](094-daemon-startup-ownership.md)                                                                                      | 本地排查          |
| 095  | 2026-12-27 | [守护进程发布会话失败后遗留运行时进程](095-daemon-session-publication.md)                                                                                  | 本地排查          |
| 096  | 2026-12-27 | [升级核验期间新写的草稿未能阻止重启](096-draft-during-upgrade-verification.md)                                                                             | 本地排查          |
| 097  | 2026-12-27 | [远端包把 dirname 改成了未定义的变量](097-remote-import-meta.md)                                                                                           | PR #424           |
| 098  | 2026-12-27 | [损坏的收件人列表仍使待发消息进入可写草稿](098-malformed-outbox-recipients.md)                                                                             | PR #424           |
| 099  | 2026-12-27 | [本地会话代理在主机停止后重新接入，旧代断线时误删目录](099-local-daemon-lifetime.md)                                                                       | PR #424           |
| 100  | 2026-12-27 | [本地中继重连时重复监听，停止早于端口释放](100-local-relay-stop.md)                                                                                        | PR #424           |
| 101  | 2026-12-28 | [打开应用时更改外观会被旧的存储值覆盖](101-appearance-restore-race.md)                                                                                     | PR #424           |
| 102  | 2026-12-28 | [插入消息弹窗读取失败后覆盖了原草稿](102-insert-draft-overwrite.md)                                                                                        | PR #424           |
| 103  | 2026-12-27 | [技能复制回退误写用户目录](103-skill-copy-conflict.md)                                                                                                     | PR #424           |
| 104  | 2026-12-28 | [手机首次打开文件时重复读取工作区状态](104-duplicate-workspace-status.md)                                                                                  | 本地 Commit gate  |
| 107  | 2026-12-28 | [无项目的历史任务导致客户端收不到项目列表](107-project-list-null-task.md)                                                                                  | PR #426           |
| 108  | 2026-12-28 | [主机启动失败后残留部分项目 Git 操作](108-project-registration-rollback.md)                                                                                | PR #426           |
| 109  | 2026-12-28 | [LayerFS 幽灵槽与孤儿重复槽占满 16/16 槽位导致新建工作区失败，且 UI 漏算并因单个 Busy 槽放弃腾槽](109-layerfs-ghost-orphan-slots.md)                       | #491              |
| 110  | 2026-12-28 | [手机「更多」页的未读提示挡住设置入口](110-unread-covered-phone-settings.md)                                                                               | PR #438           |
| 111  | 2026-12-28 | [联合审阅缺了导览仍复用旧报告](111-incomplete-linked-review-cache.md)                                                                                      | PR #436           |
| 112  | 2026-12-28 | [勾选较多 PR 时客户端先于主机结束等待](112-linked-pr-read-timeout.md)                                                                                      | PR #436           |
| 113  | 2026-12-28 | [切换主机后关联 PR 审阅无法重试](113-linked-review-host-switch.md)                                                                                         | PR #436           |
| 114  | 2026-12-28 | [点「创建 PR」后，聊天里只看到执行者的回复](114-missing-pr-delivery-message.md)                                                                            | PR #436           |
| 115  | 2026-12-28 | [交付中断后，下一条用户消息被记成了本轮输入](115-delivery-recovery-queued-message.md)                                                                      | PR #436           |
| 116  | 2026-12-28 | [联合审阅丢了后一个 PR 的建议，仍显示完整](116-linked-review-missing-findings.md)                                                                          | PR #436           |
| 117  | 2026-12-28 | [刷新关联 PR 时丢失上一次的阅读进度](117-linked-review-refresh-progress.md)                                                                                | PR #436           |
| 118  | 2026-12-28 | [工作区出现新提交时丢失关联 PR 的选择](118-pr-picker-head-change.md)                                                                                       | PR #436           |
| 119  | 2026-12-28 | [读到任务进度后，最终回复被提前标为已读](119-task-progress-skipped-reply.md)                                                                               | 任务侧栏          |
| 120  | 2026-12-28 | [无头 Chromium 冷启动时浏览器 MCP 测试超时](120-chromium-mcp-cold-start.md)                                                                                | 主线 Commit gate  |
| 121  | 2026-12-28 | [Windows 进程采样用例在第一轮查询时失败](121-windows-cim-first-sample.md)                                                                                  | PR #449           |
| 122  | 2026-12-29 | [撤销设备后，待接入的连接仍在等待主机](122-relay-pending-revoke.md)                                                                                        | 本次修复          |
| 123  | 2026-12-29 | [Devbox 独占锁挡住了普通 Host 的重启恢复](123-devbox-host-lease.md)                                                                                        | PR #453           |
| 124  | 2026-12-29 | [桌面端重试时切回了本机](124-paired-host-retry.md)                                                                                                         | PR #453           |
| 125  | 2026-12-29 | [SSH 回退许可到达前，客户端已取消连接](125-devbox-handoff.md)                                                                                              | PR #453           |
| 126  | 2026-12-29 | [同一条 SSH 记录换了机器，配对弹窗仍显示旧二维码](126-devbox-pairing-target.md)                                                                            | PR #454           |
| 127  | 2026-12-29 | [SSH 控制主进程静默卡死时，建连超时不会触发](127-ssh-ready-clock-stopped-on-poll.md)                                                                       | `ccd6d854`        |
| 128  | 2026-12-29 | [配对签名异步校验后，认领 pairNonce 漏查直连与中继通道一致](128-relay-pair-nonce-transport-recheck.md)                                                     | `aac529bb`        |
| 129  | 2026-12-29 | [中继转发高水位为 0 时，零积压快路径绕过队列背压规则](129-relay-splice-zero-highwater-bypass.md)                                                           | `aac529bb`        |
| 130  | 2026-12-29 | [会话重接在 `reconcile` 期间忽略身份变更，且提交失败会丢弃待提交数据并推进持久化游标](130-session-rejoin-reconcile-and-commit-rows.md)                     | PR #458           |
| 131  | 2026-12-29 | [并发工作区清理可提前释放他人持有的锁，LayerFS 幽灵槽复用过期归属快照](131-cleanup-lock-and-layerfs-ghost-recheck.md)                                      | PR #458           |
| 132  | 2026-12-29 | [任务蜂群全停后又被唤醒，旧工作者回到项目主目录](132-task-swarm-ownership.md)                                                                              | 本次修复          |
| 133  | 2026-12-29 | [旧监听器退出时会删除同一路径上的新文件](133-native-socket-owner.md)                                                                                       | N0 审查           |
| 134  | 2026-12-29 | [N0 基准使用外部 Git 配置，还可能把完成时间计成首条消息时间](134-n0-benchmark-isolation.md)                                                                | N0 审查           |
| 135  | 2026-12-29 | [Broker 启动错误可能使宿主退出](135-broker-spawn-error.md)                                                                                                 | 原生服务审查      |
| 136  | 2026-12-29 | [会话重连后旧释放、审批和用量仍可能生效](136-session-replay.md)                                                                                            | 原生服务审查      |
| 137  | 2026-12-29 | [迟到的驱动控制请求会影响后续轮次和重开的会话](137-driver-turn-ownership.md)                                                                               | 原生服务审查      |
| 138  | 2026-12-29 | [Broker 启动和退出时误删套接字路径上的普通文件](138-broker-socket-owner.md)                                                                                | 原生服务审查      |
| 139  | 2026-12-29 | [CP1 生产会话切换中的丢账、跨连接接管、审批默认放行与启动竞态](139-cp1-session-billing-and-ownership.md)                                                   | Wave 2 CP1 审查   |
| 140  | 2026-12-29 | [原生蜂群投递偏离真实迁移列、漏检解绑，计划守卫漏检缺失代次与落盘](140-n4-swarm-schema-and-schedule-guard.md)                                              | Wave 2/3 N4 审查  |
| 141  | 2026-12-29 | [PTY 清理和探针在分块边界或等待期后可能向非归属进程发信号](141-n5-pty-signal-target-identity.md)                                                           | N5-A 审查         |
| 142  | 2026-12-29 | [原生 Blood 记忆引擎入库未脱敏、漏查任务单独归档且全局 Leader 与蜂群授权范围漂移](142-n5-memory-redaction-and-auth-scope.md)                               | Wave 2/3 审查     |
| 143  | 2026-12-29 | [清理工作树在 Git 检查期间被替换或重认领时仍会发起删除，非超时管道读错被当成正常 EOF](143-t05-worktree-predelete-recheck.md)                               | Wave 3 T05 审查   |
| 144  | 2026-12-29 | [草稿首发丢回执无法幂等重试、中继重开误判主机在线、插件卸载重装复活旧代次令牌](144-t10-t11-t13-idempotency-liveness-gen.md)                                | 原生服务审查      |
| 145  | 2026-12-29 | [重启后聊天无法继续，回滚后下一轮可能覆盖旧账](145-broker-restart-and-final-commit.md)                                                                     | CP1 复审          |
| 146  | 2026-12-29 | [PTY 组长退出后仍可能向未知成员发信号](146-pty-reap-identity.md)                                                                                           | 原生服务复审      |
| 147  | 2026-12-29 | [补扫忽略文件期间撤销丢弃授权，工作树仍会被强制删除](147-worktree-final-policy.md)                                                                         | 原生服务复审      |
| 148  | 2026-12-29 | [原生蜂群工作者回复无法恢复，计划删除漏查晚到回执](148-swarm-reply-schedule-receipt.md)                                                                    | 原生服务审查      |
| 149  | 2026-12-29 | [中继接管与插件升级后旧凭据仍然有效](149-relay-plugin-generation.md)                                                                                       | N5/N6 复审        |
| 150  | 2026-12-29 | [记忆日志换行后漏脱敏，长文本仅保存了前缀](150-memory-event-text.md)                                                                                       | N5 复审           |
| 151  | 2026-12-29 | [Blood 会话换号后沿用旧进程，受限请求和图片在驱动边界丢失](151-blood-driver-launch-identity.md)                                                            | Wave 2/3 复查 F6  |
| 153  | 2026-12-29 | [追加伴生文件改写已发布版本，正文更新又丢失清单](153-artifact-snapshots.md)                                                                                | T13 迁移审查      |
| 154  | 2026-12-29 | [远端计划预留期间仍能被迟到的更新覆盖](154-schedule-write-during-reservation.md)                                                                           | 原生服务联调      |
| 155  | 2026-12-29 | [Blood Broker 声明支持资源查询却只返回空会话](155-broker-resources.md)                                                                                     | T07 原生服务接入  |
| 157  | 2026-12-29 | [记忆日志在全角空格后漏掉密码脱敏](157-memory-unicode-whitespace.md)                                                                                       | 原生服务复审      |
| 158  | 2026-12-29 | [等待审批时重启 Host，原聊天卡片消失](158-chat-approval-host-restart.md)                                                                                   | CP1 复审          |
| 159  | 2026-12-29 | [已被接管的连接还能授权设备](159-relay-stale-writes.md)                                                                                                    | N5 复审           |
| 160  | 2026-12-29 | [蜂群唤醒消息被客户端当作普通文本](160-swarm-delivery-notice.md)                                                                                           | N4 集成复审       |
| 161  | 2026-12-29 | [升级验证期间确认的写入在自动回滚后消失](161-upgrade-rollback-lost-writes.md)                                                                              | N7 SQLite 验收    |
| 162  | 2026-12-29 | [等待审批时重启 Host，Blood 任务无法接回并丢弃待答审批](162-blood-task-restart-recovery.md)                                                                | Wave 4 N3/N6 联调 |
| 163  | 2026-12-29 | [优先发送或驱动拒收后，后续排队消息一直等不到执行](163-blood-held-queue.md)                                                                                | N3 原生服务审查   |
| 164  | 2026-12-29 | [原生主机交接时误报就绪并允许未鉴权写入](164-blood-host-handover.md)                                                                                       | N7 原生服务审查   |
| 165  | 2026-12-29 | [N6 误删技能暂存目录、覆盖未知 MCP 条目并保留失效插件令牌](165-n6-library-plugin-ownership.md)                                                             | N6 原生服务审查   |
| 166  | 2026-12-29 | [任务归档后，原生记忆服务仍能读到旧正文](166-memory-read-visibility.md)                                                                                    | N5 原生服务审查   |
| 167  | 2026-12-29 | [子会话重接时损坏的步骤覆盖了完整历史](167-blood-child-snapshot.md)                                                                                        | N3 原生服务审查   |
| 168  | 2026-12-29 | [进度通知让 ACP 会话打开一直等下去](168-acp-open-deadline.md)                                                                                              | N2 原生服务审查   |
| 169  | 2026-12-29 | [Linux 终端启动失败或后台持续输出时迟迟不退出](169-pty-session-exit.md)                                                                                    | N5 原生服务审查   |
| 170  | 2026-12-29 | [原生记忆插件停用后，读取缓存会创建旧版日志表](170-memory-backend-after-disable.md)                                                                        | N5 原生服务审查   |
| 171  | 2026-12-29 | [取消被拒后无法插话，目标命令被误发给模型](171-blood-rejected-session-controls.md)                                                                         | N3 原生服务审查   |
| 172  | 2026-12-29 | [升级前快照被截断，检查仍允许降级](172-blood-downgrade-snapshot.md)                                                                                        | N7 原生服务审查   |
| 173  | 2026-12-30 | [ACP 无文字轮重复入账，近期用量漏查并丢失模型报价](173-acp-usage-ledger.md)                                                                                | Blood 会话审查    |
| 174  | 2026-12-30 | [插话被拒后消息丢失，停止子代理也误报成功](174-acp-control-receipts.md)                                                                                    | Blood 会话审查    |
| 175  | 2026-12-30 | [Blood 本机 OAR 任务用错模型，运行完成却没有汇报](175-blood-task-launch.md)                                                                                | Blood 会话审查    |
| 176  | 2026-12-30 | [ACP 复用请求号时旧答案关闭新表单，多选项可能漏交](176-acp-form-identity.md)                                                                               | Blood 会话审查    |
| 177  | 2026-12-30 | [ACP 事件带出表单上下文和工具凭据，超长摘要丢失子代理终态](177-acp-public-events.md)                                                                       | Blood 会话审查    |
| 178  | 2026-12-30 | [ACP 把目标预算参数当成正文](178-acp-goal-budget.md)                                                                                                       | Blood 会话审查    |
| 179  | 2026-12-29 | [Blood 模式下定时任务绕过 Sessions/Blood 直调 OAR，导致所有 ACP 计划失败](179-host-schedules-blood-acp-routing.md)                                         | Wave 5 T12 联调   |
| 180  | 2026-12-30 | [错用工具审批答复 ACP 表单，导致接回时丢失待答请求](180-acp-form-approval-mismatch.md)                                                                     | Blood 会话拆分    |
| 181  | 2026-12-30 | [独立主机串用会话、回滚后漏账且重启丢失上下文](181-standalone-session-continuity.md)                                                                       | Wave 5 复审       |
| 182  | 2026-12-30 | [工作区清理误用过期归属，超时后残留锁](182-workspace-cleanup-stale-ownership.md)                                                                           | Wave 5 复审       |
| 183  | 2026-12-30 | [两个进程可同时写入同一个机器资源库](183-library-writer-lifecycle.md)                                                                                      | Wave 5 复审       |
| 184  | 2026-12-30 | [定时任务超时后会话尚未释放就允许再次运行](184-schedule-timeout-release.md)                                                                                | Wave 5 复审       |
| 185  | 2026-12-30 | [SSH 并发部署失败后覆盖已生效的新版本](185-ssh-deployment-ownership.md)                                                                                    | Wave 6 验收       |
| 186  | 2026-12-30 | [独立主机在依赖未完成或清理时启动任务](186-standalone-task-start.md)                                                                                       | Wave 6 验收       |
| 187  | 2026-12-30 | [独立主机静默丢弃授权与工具列表中的无效项](187-standalone-string-arrays.md)                                                                                | Wave 6 验收       |
| 188  | 2026-12-30 | [独立主机遗漏自动调度且可能串用计划结果](188-standalone-schedule-ownership.md)                                                                             | Wave 6 验收       |
| 189  | 2026-12-30 | [仅设置自定义 ACP 命令时计划与聊天选择了不同驱动](189-schedule-runtime-selection.md)                                                                       | Wave 6 验收       |
| 190  | 2026-12-30 | [原生 ACP 任务未收到所属会话的 Yuki 工具](190-acp-task-tool-bridge.md)                                                                                     | Wave 6 验收       |
| 191  | 2026-12-30 | [自动选路让 Codex Leader 的首条回复无法启动](191-codex-leader-launch.md)                                                                                   | Wave 6 验收       |
| 192  | 2026-12-30 | [Host 启动忽略后端选择，清理时可能删除调用方文件](192-standalone-host-entry.md)                                                                            | Wave 7 复审       |
| 193  | 2026-12-30 | [远端错误编解码意外加载旧运行时注册表](193-remote-error-registry-import.md)                                                                                | Wave 7 复审       |
| 194  | 2026-12-30 | [Cursor 技能清单误报完整](194-cursor-skill-inventory.md)                                                                                                   | Wave 7 复审       |
| 195  | 2026-12-30 | [Cursor 会话误报共享进程，镜像与本机会话投递不一致](195-session-delivery-order.md)                                                                         | Wave 7 复审       |
| 196  | 2026-12-30 | [移除旧运行时后，Leader 首条消息找不到驱动](196-leader-driver-retired.md)                                                                                  | Wave 9 复审       |
| 197  | 2026-12-30 | [两文件 SSH 部署没有可用的 Claude 会话驱动](197-ssh-cli-session.md)                                                                                        | Wave 9 复审       |
| 198  | 2026-12-30 | [客户端取消任务后，执行者仍在运行并把任务改回已完成](198-cancelled-task-kept-running.md)                                                                   | Wave 10 复审      |
| 199  | 2026-12-30 | [独立主机归档项目后仍能启动计划，删除时漏检在途工作](199-archived-project-schedules.md)                                                                    | Wave 10 复审      |
| 200  | 2026-12-30 | [独立 Blood 主机漏算供应商费用，免费请求也可能被计费](200-blood-usage-provider-cost.md)                                                                    | Wave 10 复审      |
| 201  | 2026-12-30 | [独立主机首屏列表为空，任务多时重连失败](201-host-handshake-board-size.md)                                                                                 | Wave 10 复审      |
| 202  | 2026-12-30 | [通用设置接口暴露主机交接和配对记录](202-host-internal-settings.md)                                                                                        | Wave 11A 复审     |
| 203  | 2026-12-30 | [独立桥接服务先建表会阻断主机启动，旧设备库备份遗漏 WAL](203-device-store-bootstrap-and-archive.md)                                                        | Wave 11A 复审     |
| 204  | 2026-12-30 | [订阅后列表停在首帧，发送队列满时还会漏掉更新](204-wire-subscription-baseline.md)                                                                          | Wave 11A 复审     |
| 205  | 2026-12-30 | [SQLite 只读检查释放其他连接的锁并改写主库](205-sqlite-reader-locks-and-wal.md)                                                                            | Wave 11A 复审     |
| 206  | 2026-12-30 | [只读设备从 HTTP 看到无权调用的操作](206-http-capability-scope.md)                                                                                         | Wave 11A 复审     |
| 207  | 2026-12-30 | [Mac 启动器误拒绝系统 SQLite](207-macos-system-sqlite.md)                                                                                                  | Wave 11A 复审     |
| 208  | 2026-12-30 | [本机启停误中断远端任务](208-host-restart-remote-runs.md)                                                                                                  | Wave 12 复核      |
| 209  | 2026-12-30 | [独立 Blood 主机重建插件进程，定向事件可能发给其他订阅者](209-blood-plugin-runtime.md)                                                                     | Wave 12 复核      |
| 210  | 2026-12-30 | [刷新订阅额度后本机没有读数，在线 SSH 主机显示离线](210-subscription-quota-probe.md)                                                                       | Wave 12 复核      |
| 211  | 2026-12-30 | [创建任务后缺少工作目录和执行会话](211-blood-task-create-workspace.md)                                                                                     | Wave 12 复核      |
| 212  | 2026-12-30 | [聊天、任务重跑和手动计划提交后没有启动](212-host-turn-dispatch.md)                                                                                        | Wave 12 复核      |
| 213  | 2026-12-30 | [丢失派发记录后误判为可以重发](213-dispatch-history-loss.md)                                                                                               | Wave 13 复核      |
| 214  | 2026-12-30 | [未指定 Agent 的定时计划首次执行失败](214-first-scheduled-agent.md)                                                                                        | Wave 13 复核      |
| 215  | 2026-12-30 | [SSH 握手失败时覆盖了并发部署](215-ssh-concurrent-publish.md)                                                                                              | Wave 13 复核      |
| 216  | 2026-12-30 | [已安装的 Adapter 未用于真实会话](216-managed-adapter-launch.md)                                                                                           | Wave 13 复核      |
| 217  | 2026-12-30 | [资源同步可能覆盖手改配置或移走链接外文件](217-library-ownership-check.md)                                                                                 | Wave 13 复核      |
| 218  | 2026-12-30 | [暂停索引后记忆仍归原项目](218-paused-memory-visibility.md)                                                                                                | Wave 13 复核      |
| 219  | 2026-12-30 | [工作区清理误删新文件或误报卸载](219-workspace-cleanup-evidence.md)                                                                                        | #460              |
| 220  | 2026-12-30 | [设置页展示的 Devbox 二维码无法兑换](220-devbox-unregistered-pairing.md)                                                                                   | #460              |
| 221  | 2026-12-30 | [蜂群协调者收不到消息，停止后还有待执行工作](221-swarm-wake-stop.md)                                                                                       | #460              |
| 222  | 2026-12-30 | [暂停的计划点立即运行后没有结果](222-paused-schedule-manual-run.md)                                                                                        | #460              |
| 223  | 2026-12-30 | [客户端刷新可以改写会话执行结果](223-session-resync-trust.md)                                                                                              | #460              |
| 224  | 2026-12-30 | [聊天中显示的输入没有送达 Agent](224-chat-acp-delivery.md)                                                                                                 | #460              |
| 225  | 2026-12-30 | [本机已安装 Claude Code，运行配置仍只能手填模型](225-runtime-model-discovery.md)                                                                           | #460              |
| 226  | 2026-12-30 | [独立 Host 启动 Leader 时到数据目录查找自身程序](226-leader-host-self-path.md)                                                                             | #460              |
| 227  | 2026-12-30 | [浏览目录时权限错误显示为原始 WireError](227-places-directory-permission.md)                                                                               | #460              |
| 228  | 2026-12-30 | [底栏无法读取随包 Codex 和 Claude 的订阅额度](228-subscription-bundled-adapter.md)                                                                         | #460              |
| 229  | 2026-12-30 | [Codex 断网重试时 Leader 一直显示工作中](229-leader-codex-network-retry.md)                                                                                | #460              |
| 230  | 2026-12-30 | [Codex Leader 进程退出后原聊天无法继续](230-leader-resume-thread.md)                                                                                       | #460              |
| 231  | 2026-12-30 | [聊天发送后短暂显示重复气泡](231-chat-outbox-duplicate.md)                                                                                                 | #460              |
| 232  | 2026-12-30 | [手动 SSH 连接失败后一直显示重连](232-ssh-manual-connect.md)                                                                                               | #460              |
| 233  | 2026-12-30 | [切换 Codex 目录后 Leader 无法恢复原线程](233-leader-missing-thread.md)                                                                                    | #460              |
| 234  | 2026-12-30 | [Codex Leader 新会话建立后迟迟没有回复](234-leader-proxy-env.md)                                                                                           | #460              |
| 235  | 2026-12-30 | [SSH 已连接但项目目录显示离线](235-ssh-connected-places.md)                                                                                                | #460              |
| 236  | 2026-12-30 | [独立主机未读取本机 Magpie 额度](236-blood-magpie-quota.md)                                                                                                | #460              |
| 237  | 2026-12-30 | [独立主机远端 SSH 建连阻塞、缺远端额度链路且拒绝远端执行](237-blood-remote-ssh-progress-quota-chat.md)                                                     | #460              |
| 238  | 2026-12-31 | [打包版 Yuki.app 找不到内置 yuki-server 与资产，且重签破坏 darwin 远端清单](238-packaged-mac-blood-launch-and-resign-manifest.md)                          | #461              |
| 239  | 2026-12-31 | [独立 Blood 主机与远端守护无法拉取 Mistral Vibe、Antigravity 与远端 Cursor 订阅额度](239-blood-vibe-antigravity-cursor-quota.md)                           | 本地排查          |
| 240  | 2026-12-31 | [设置页远端 SSH 主机运行方式始终显示不可达且返回原始 Inventory 结构](240-remote-ssh-runtimes-unreachable-and-inventory-shape.md)                           | 本地排查          |
| 241  | 2026-12-31 | [运行方式探测与实际启动不一致](241-runtime-discovery-and-launch.md)                                                                                        | PR #463           |
| 242  | 2026-12-31 | [并发恢复 SSH 守护进程可能移除活动套接字](242-ssh-socket-startup-race.md)                                                                                  | PR #463           |
| 243  | 2026-12-31 | [远端运行方式保存后无法读取或丢失条目](243-remote-runtime-config-loss.md)                                                                                  | PR #463           |
| 244  | 2026-12-31 | [慢探测可能覆盖其他机器的结果或丢失登录终态](244-runtime-probe-reply-scope.md)                                                                             | PR #463           |
| 246  | 2026-12-31 | [远端数据目录链接到数据盘时聊天启动失败](246-remote-session-linked-root.md)                                                                                | 本地排查          |
| 247  | 2026-12-31 | [远端 SSH 启动 Codex/Claude 会话找不到 acp-extension](247-remote-ssh-managed-adapter-launch.md)                                                            | 本地排查          |
| 248  | 2026-12-31 | [远端任务工作区读取持续失败](248-remote-task-workspace-read-failure.md)                                                                                    | 本地排查          |
| 249  | 2026-12-31 | [远端已安装的 CLI 被误报为缺失](249-runtime-cli-symlinks.md)                                                                                               | 本地排查          |
| 250  | 2026-12-31 | [独立 Blood 主机与远端守护进程缺失 LayerFS v2.0.1 全链路能力与协议对齐](250-blood-layerfs-v2-parity-gaps.md)                                               | 本地排查          |
| 251  | 2027-01-01 | [运行方式设置显示无法执行的操作和错误的登录状态](251-runtime-setup-capabilities.md)                                                                        | #474 合入后验证   |
| 252  | 2027-01-01 | [多种智能体的聊天正文等到结束才出现](252-blood-chat-streaming.md)                                                                                          | 用户反馈          |
| 253  | 2027-01-01 | [两个窗口添加同名 ACP 会覆盖配置](253-custom-acp-overwrite.md)                                                                                             | #474 合入后验证   |
| 254  | 2027-01-01 | [手机配对显示 ws://null，开启后拿不到二维码](254-local-relay-start.md)                                                                                     | 用户反馈          |
| 255  | 2027-01-01 | [远端机器和代理网络下的 MCP 与技能搜索失败](255-library-search.md)                                                                                         | 用户反馈          |
| 256  | 2027-01-01 | [SSH 探测期间删除智能体提示连不上主机](256-settings-heartbeat.md)                                                                                          | 用户反馈          |
| 257  | 2027-01-01 | [独立 Blood 主机蜂群 P0 链路存在 MCP 占位、状态失配与生命周期断联](257-blood-swarm-p0-wiring.md)                                                           | 本地排查          |
| 258  | 2027-01-02 | [远端智能体长时间思考时，插话变成排队回复](258-steer-record-window.md)                                                                                     | 用户反馈          |
| 259  | 2027-01-02 | [SSH 会话重接时反复回送心跳，小批记录也可能卡住](259-ssh-keepalive-echo.md)                                                                                | 复盘 258 后续     |
| 260  | 2027-01-02 | [运行时未确认的插话要等到主机重启才显示送达未知](260-missing-steer-receipts.md)                                                                            | 复盘 258 后续     |
| 261  | 2027-01-02 | [Claude Code 完成回复后用量仍是零](261-claude-usage-delta.md)                                                                                              | 用户反馈          |
| 262  | 2027-01-02 | [主机重启或适配器重开后，回复正常但用量归零](262-usage-after-reconnect.md)                                                                                 | 复盘 261 后续     |
| 263  | 2027-01-02 | [Antigravity 的整轮用量漏记，分项上报少算推理](263-acp-prompt-usage.md)                                                                                    | 用户反馈          |
| 264  | 2027-01-02 | [Leader 重复统计逐步读数和整轮汇总](264-leader-usage-recount.md)                                                                                           | 用量复查          |
| 265  | 2027-01-02 | [独立 Blood 主机 MCP/插件、SQL 漂移、软链与分块、ACP 及热路径缺陷与卡顿](265-blood-server-parity-perf-hardening.md)                                        | 本地排查          |
| 266  | 2027-01-02 | [Wasm Git/Diff 解析遇到非 ASCII 八进制路径乱码、混引号头丢 hunk 及 C 复制记录错位](266-wasm-git-octal-and-copy-desync.md)                                  | 本地排查          |
| 267  | 2027-01-02 | [Wasm 复用缓冲未校验边界导致残留字节泄漏，非有限浮点绕过限流与 CPU 守卫](267-wasm-scratch-leak-and-nonfinite-guards.md)                                    | 本地排查          |
| 268  | 2027-01-02 | [浏览器引擎下载与响应体异步竞态绕过密钥污点隔离，导航期间快照绑定过期元素引用](268-browser-engine-taint-and-navigation-races.md)                           | 本地排查          |
| 269  | 2027-01-02 | [插件停用后在途主机回调仍返回敏感结果，忽略文件读取失败被误判为可安全清理](269-plugin-host-generation-and-ignored-files-failopen.md)                       | 本地排查          |
| 270  | 2027-01-02 | [客户端复合偏好在水合完成前写入被旧快照覆盖，并发保存乱序落盘](270-client-stored-hydration-clobber.md)                                                     | 本地排查          |
| 271  | 2027-01-02 | [排队消息编辑期间卸载丢失原草稿并泄漏服务端锁，切换主机后发件箱继续退避重试](271-composer-queued-edit-lease-and-outbox-races.md)                           | 本地排查          |
| 272  | 2027-01-02 | [切换主机后运行时列表与 LayerFS/Rust 加速面板沿用旧主机状态并残留过期账号缓存](272-client-host-switch-stale-machine-panels.md)                             | 本地排查          |
| 273  | 2027-01-02 | [原生子进程读错把 EINTR 当 EOF、长路径触发 MCP 套接字超限及超 2 MiB 帧死锁](273-native-child-eintr-mcp-sunpath-and-frame-deadlock.md)                      | 本地排查          |
| 274  | 2027-01-02 | [原生 HTTP 辅助路由缺少作用域校验、软链绕过双库隔离及分块流/WS 升级帧解析异常](274-native-http-scope-symlink-and-chunked-framing.md)                       | 本地排查          |
| 275  | 2027-01-02 | [Broker 丢失 WAL 分段静默跳帧或挂死、删除会话嵌套事务卡住派发且定时器槽位单调泄漏](275-broker-wal-gap-nested-tx-and-timer-slot-leak.md)                    | 本地排查          |
| 276  | 2027-01-02 | [原生域解析器按原始字节下标切片导致多字节 UTF-8 输入触发服务端崩溃](276-native-domain-utf8-slice-traps.md)                                                 | 本地排查          |
| 277  | 2027-01-02 | [产物预览服务存在 HTTP 请求走私、随机数失败降级全零 CSP nonce 与文件读取软链 TOCTOU](277-artifact-preview-smuggling-csp-and-toctou.md)                     | 本地排查          |
| 278  | 2027-01-02 | [Blood Fs.stat 沿用 lstat 导致 17 个域文件软链失效，且 LayerFS 吞错清空活跃槽位缓存](278-domain-lstat-symlinks-and-layerfs-sql-reclaim.md)                 | 本地排查          |
| 279  | 2027-01-02 | [远端 Rust 回滚存在路径穿越执行任意程序，归档解包软链及 CLI/TOML 参数未隔离注入](279-remote-rust-rollback-traversal-and-cli-injection.md)                  | 本地排查          |
| 280  | 2027-01-02 | [SSH 空白 Port 触发切片越界崩溃，含空格路径破坏配置且 askpass 缺少对端 UID 与 0700 校验](280-ssh-port-trap-space-paths-and-askpass-auth.md)                | 本地排查          |
| 281  | 2027-01-02 | [LayerFS 截断超 512 KiB 挂载表误判幽灵槽，PR 重定向核验失败放行且交付轮询存在并发覆写](281-layerfs-mounts-truncation-pr-redirect-and-delivery-cas.md)      | 本地排查          |
| 282  | 2027-01-02 | [远端与登录探测管道满缓冲死锁、超 4 MiB 帧静默丢失、终态任务复活及频道水位吞错漏扫](282-remote-pipe-deadlocks-task-resurrection-and-channels-watermark.md) | 本地排查          |
