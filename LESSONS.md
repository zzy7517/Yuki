<!-- reviewed-through: 24fc842 (2026-12-19 00:34 +0800) -->

# 从已合入的工作里记下的教训

Setsuna 的代码由 agent 写、审、合。每条教训是一条规则，然后是为什么，然后是证据。读代码之前先读这一页。「见过」按天算：同一次审阅里反复出现只算一天。同一类问题在不同的天出现 3 次，就升进 [docs/code-standards.md](docs/code-standards.md)，这里改成指向那一条。

## 已经写进规范、还没在 Setsuna 里见过

下面这些已经写进 [docs/code-standards.md](docs/code-standards.md)。它们还不是 Setsuna 自己的事故。以后只有 Setsuna 自己的事故才记在下一节。

- 一次改动里有什么：只做目标要求的事；修复覆盖它声称要覆盖的情况；整条路径都成立；同类写法一次改完；改了依据就要重算所有派生；读失败、解析失败、哈希失败表示未知；别的程序的值从那个程序自己的数据来；会堵住的事不要拿着读者需要的锁；默认值不覆盖用户已经设过的值；体积预算靠挪走代码来满足；热路径按它的频率计成本；改了缓存键所依赖的文件要在提交说明里写出代价；检查覆盖改动碰到的边界。
- 测试：撤回后会失败；不上网；用真实输入；断言行为；main 上的红测试现在就是 bug；红的 issue 读到最后一条评论；检查「值已经消失」时先去掉占位符；不碰 `~/.yuki`；拉起的进程或计时器在结束时停掉；路径或规则因系统而异时每个系统都要测；新增的客户端检查要跑扫全部客户端文件的守卫；一台机器同时只跑一份全量套件；记录写的是已经跑完的结果；计数不要拿进程全局的字节数当一次调用的成本；计数测试的时钟要钉住它读的每一个时钟；不要换掉进程级的时钟；时序测试两边都留余量。
- 验收、审 PR、提交，以及分层验证、红测试不能靠放宽断言过关、快照只允许本地更新、失败要自带诊断信息、用断言不要 `if` 加 `throw`。

## Setsuna 自己的事故

单次重要或复发事故按[复盘模板](postmortem/README.md)写入 `postmortem/NNN-<slug>.md`，与修复一同提交。本节按「见过天数」登记同类问题的复发台账。同一类问题在不同天出现 3 次，升进 [docs/code-standards.md](docs/code-standards.md) 并在本节改为指向那一条。防复发按「类型与状态机约束 > 自动化测试与静态守卫 > 文档规则」顺序前移，能靠前两层兜住就不往规范文档加字。

- **Git 的显示设置可能隐藏未跟踪文件**（见过 1 天，2026-12-26，[复盘 039](postmortem/039-hidden-untracked-files-lost.md)）。清理和打包前，显式要求 Git 报告未跟踪文件。删除时的最终复查也要覆盖这些文件。
- **聚合查询要处理可空的分组键**（见过 1 天，2026-12-28，[107](postmortem/107-project-list-null-task.md)）。收紧读取器前检查旧数据中的空值，用新连接验证完整列表及各项统计。

- **仅释放本次操作持有的资源**（见过 3 天，2026-12-27 至 2026-12-29，[103](postmortem/103-skill-copy-conflict.md)、[082](postmortem/082-ssh-deployment-temp-collision.md)、[087](postmortem/087-cursor-home-ownership.md)、[094](postmortem/094-daemon-startup-ownership.md)、[099](postmortem/099-local-daemon-lifetime.md)、[100](postmortem/100-local-relay-stop.md)、[108](postmortem/108-project-registration-rollback.md)、[132](postmortem/132-task-swarm-ownership.md)）。已升入[代码规范](docs/code-standards.md#一次改动里有什么)。
- **异步等待后重新核实操作前提**（见过 2 天，2026-12-27、2026-12-29，[132](postmortem/132-task-swarm-ownership.md)、[078](postmortem/078-delegation-after-probe.md)、[081](postmortem/081-ssh-schedule-offline-deletion.md)、[083](postmortem/083-stale-ssh-session-replay.md)、[096](postmortem/096-draft-during-upgrade-verification.md)）。不能把上一次连接的空闲状态或等待前的草稿检查当作当前状态。
- **每个接收端都核对传输是否完整**（见过 1 天，2026-12-27，[070](postmortem/070-incomplete-remote-artifact.md)、[089](postmortem/089-incomplete-client-download.md)、[092](postmortem/092-mcp-crlf-boundary.md)）。覆盖跨块边界、空块、结束位置和取消。
- **构建后运行会加载依赖的入口**（见过 1 天，2026-12-27，[097](postmortem/097-remote-import-meta.md)）。只检查文件、版本或许可证会遗漏在守护进程启动时才执行的模块。
- **首次读取与用户操作并发**（见过 2 天，2026-12-27、2026-12-28，[060](postmortem/060-preferences-hydration-write-race.md)、[101](postmortem/101-appearance-restore-race.md)、[104](postmortem/104-duplicate-workspace-status.md)）。较晚返回的初始值不能覆盖新选择，写入集合前要合并旧条目。多个视图同时打开同一工作区时共享首次查询。
- **每个草稿入口都要等到读取成功才允许编辑**（见过 3 天，2026-12-26、2026-12-27、2026-12-28，[013](postmortem/013-draft-storage-read-failure.md)、[098](postmortem/098-malformed-outbox-recipients.md)、[102](postmortem/102-insert-draft-overwrite.md)）。已写入[代码规范](docs/code-standards.md#一次改动里有什么)。
- **刷新中断后要能继续阅读**（见过 1 天，2026-12-28，[113](postmortem/113-linked-review-host-switch.md)、[117](postmortem/117-linked-review-refresh-progress.md)）。逐阶段模拟换机和超时，验证原标签页结束等待，保留上次成功的版本并能重试。
- **同一行操作的有效期可能不同**（见过 2 天，2026-12-28、2026-12-29，[118](postmortem/118-pr-picker-head-change.md)、[126](postmortem/126-devbox-pairing-target.md)）。本地 HEAD 改变应撤销交付确认，任务关联的选择跟随工作区目标。SSH 条目指向的机器可能改变，配对码要随条目版本失效。
- **完整审查要核对输入和输出**（见过 2 天，2026-12-27、2026-12-28，[069](postmortem/069-incomplete-review-cache.md)、[111](postmortem/111-incomplete-linked-review-cache.md)、[116](postmortem/116-linked-review-missing-findings.md)）。用跨越单批上限的多来源样本，分别检查最后一个来源的导览和建议能否写入、重读、显示，缺失时能否重试。
- **外层时限要覆盖所有串行批次**（见过 1 天，2026-12-28，[112](postmortem/112-linked-pr-read-timeout.md)）。用允许的最大请求量检查客户端等待时间，单独核对下一阶段的时限。
- **系统投递也要验证用户看到的消息**（见过 2 天，2026-12-27、2026-12-28，[061](postmortem/061-worker-leader-system-notice-raw-dump.md)、[114](postmortem/114-missing-pr-delivery-message.md)、[115](postmortem/115-delivery-recovery-queued-message.md)）。在执行者回复前检查聊天订阅和历史，内部提示词只交给执行者。中断后核对回复目标和实际消费的输入。
