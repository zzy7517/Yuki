# 输入框附近的分支、改动、创建 PR 与自动交付

实现与边界见[工作区](workspace/README.md#从输入框查看改动和创建-pr)和[任务 PR 交付](subsystems/tasks.md#任务-pr-交付)。

2026-12-27 调研。对照两张用户截图、[Lody 公开源码](https://github.com/LodyAI/Lody/tree/0a810b43caba62d314ad6999f1943613da4f609b)、官方文档、本机 Lody CLI 0.124.0 的 MCP 帮助与 Setsuna `4b10c5a3`。截图用于核对外观，调研未操作真实 PR。

## Lody 实际做了什么

### 分支和改动

点击分支复制，点击增删数打开「全部更改」。这组数字覆盖当前工作区，和每轮回复下的文件卡分别统计。能确认有改动却没有可显示的增删行数时，例如空文件、权限或纯二进制变动，显示文件数。详见[信息栏规则](https://github.com/LodyAI/Lody/blob/0a810b43caba62d314ad6999f1943613da4f609b/.agents/docs/sessions-info-bar.md#L45-L53)和[点击与计数渲染](https://github.com/LodyAI/Lody/blob/0a810b43caba62d314ad6999f1943613da4f609b/packages/components/src/components/sessions/session-info-chips.tsx#L1697-L1823)。

按分支比较时，[扫描器](https://github.com/LodyAI/Lody/blob/0a810b43caba62d314ad6999f1943613da4f609b/apps/cli/src/lib/code-collab/file-index-scan-core.ts#L194-L320)从[基线与 HEAD 的共同祖先](https://github.com/LodyAI/Lody/blob/0a810b43caba62d314ad6999f1943613da4f609b/apps/cli/src/lib/code-collab/file-index-scan-core.ts#L359-L384)比较到当前磁盘，再补上未忽略的新文件。找不到基线时可回退到 HEAD。[GitHub 的 PR 差异](https://docs.github.com/en/pull-requests/reference/branches)只算到已推送的源分支提交。所以本地提交后数字可以保留，推送前的数字也可能和 GitHub 不同。

### 点击创建 PR 后谁在工作

[动作排序](https://github.com/LodyAI/Lody/blob/0a810b43caba62d314ad6999f1943613da4f609b/packages/components/src/components/sessions/session-info-action-state.ts#L79-L148)取决于分支和 PR 状态。没有 PR 时，已提交的差异也能触发创建入口。有 PR 后，未提交或未推送的工作优先于解冲突、修 CI 和合并。两种状态必须分开判断，提交成功、推送失败时工作区已经干净。

「创建 PR」「创建草稿 PR」「提交并推送」都由[聊天界面派发请求](https://github.com/LodyAI/Lody/blob/0a810b43caba62d314ad6999f1943613da4f609b/packages/components/src/components/sessions/session-chat-interface.tsx#L6276-L6345)，由当前智能体执行。前两项还会[指示智能体在本会话后续每轮结束时提交并推送](https://github.com/LodyAI/Lody/blob/0a810b43caba62d314ad6999f1943613da4f609b/packages/shared/src/pr-prompts.ts#L36-L49)。这是持续指令，不能保证每次推送成功。创建 PR 本身不会打开自动交付。

会话和 PR 的关联要等平台确认。本机 `lody_help` 的 `lody_session_manage.pr_link` 和 `pr_list` 说明，托管凭据下的 `gh pr create` 可以自动关联，其他渠道可显式提交链接。[官方 GitHub 指南](https://lody.ai/zh/docs/github/)也说明了已有分支的 PR 识别。

### 自动交付能做什么

[GitHub 自动合并](https://docs.github.com/zh/pull-requests/how-tos/merge-and-close-pull-requests/automatically-merging-a-pull-request)等待必需的检查与评审通过。[Lody 自动交付](https://lody.ai/zh/docs/automations/)还能请智能体补救失败。运行在会话所属机器上的守护进程观察状态，等会话空闲再发请求，智能体使用自己的权限执行。等待 CI 期间无需让模型持续运行。

| 时机                         | Lody 的处理                                                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 打开设置                     | 会话默认关闭。开启时修 CI、解冲突、合并三项默认勾选。合并方式可选默认、Squash、Merge、Rebase。                                       |
| 未关联 PR                    | 有改动可仅创建或创建并启动。没有改动时提示先产生改动或关联 PR。多个选中的 PR 依次处理。                                              |
| 草稿                         | 每次开启对每个目标最多请求一次转为可评审。仅关闭「合并」仍可能转正。                                                                 |
| 冲突或 CI 失败               | 先看冲突，再看 CI。每次开启对每个目标两类修复各限三次。同类修复后没有新提交就停。                                                    |
| 没有检查上报                 | 对当前提交先等五分钟，再次确认仍无检查才按没有 CI 处理。检查进行中或可合并性未知继续等。                                             |
| 等待评审、分支落后或请求失败 | 显示阻塞原因。平台状态改变后可重新判断，执行失败或取消后需用户重新开启。                                                             |
| 可合并                       | 关闭合并时停在就绪。允许合并时每个源提交最多发一次合并请求。进入合并队列后等待结果，队列检查失败会重新进入处理。全部目标合入后关闭。 |

依据包括[设置弹窗](https://github.com/LodyAI/Lody/blob/0a810b43caba62d314ad6999f1943613da4f609b/packages/components/src/components/sessions/session-auto-delivery.tsx#L312-L399)、[交付决策](https://github.com/LodyAI/Lody/blob/0a810b43caba62d314ad6999f1943613da4f609b/apps/cli/src/automations/policies/delivery.ts#L381-L515)、[请求发出前的复核](https://github.com/LodyAI/Lody/blob/0a810b43caba62d314ad6999f1943613da4f609b/apps/cli/src/automations/policies/delivery.ts#L1034-L1076)及[自动化帮助](https://github.com/LodyAI/Lody/blob/0a810b43caba62d314ad6999f1943613da4f609b/apps/cli/src/mcp/skills/lody-automations/references/settings.md)。停止会话会暂停交付。关闭设置阻止后续派发，已接收的工作需单独检查或取消。合并后归档由另一项设置控制。

## Yuki 的取舍

[旧版工作区](https://github.com/zzy7517/Yuki/blob/8f5881477c5e9909b831bc7eba3b8b897f442773/docs/workspace/README.md#L50-L62)曾支持直接创建 GitHub PR、让任务执行者排队创建和选择草稿。[#377](https://github.com/zzy7517/Yuki/pull/377) 明确移除了内置写入流程和专用工具，保留智能体自行用命令行创建 PR 的方式。此后 [#386](https://github.com/zzy7517/Yuki/pull/386) 增加了只读检查，[#422](https://github.com/zzy7517/Yuki/pull/422) 又移除了分支同步。[契约测试](../packages/client-contracts/test/operations.test.ts)和[客户端测试](../apps/client/test/task-workspace.test.tsx)仍检查这些边界。

**让工作区提供数据。** [输入框](../apps/client/src/pages/chat/composer-git-bar.tsx)和右栏共用选中的目录和工作区状态，只展示分支、改动与 PR。主机通过 `hello.ops` 声明能力，旧主机仍能查看已有信息。切换目录、分支或源提交会使打开的确认失效。

**只算一次净改动。** 在临时仓库里先提交 10 行，再从磁盘删除这 10 行，两段 diff 会分别显示 `+10` 和 `−10`。从基线直接比较到磁盘才是零。[工作区扫描](../packages/reposcan/src/workspace-status.ts)优先复用已有比较，两个区间都有改动时直接计算净差异，并计入未跟踪文件。详见[计数测试](../packages/reposcan/test/workspace-summary.test.ts)。

**把操作限制在一次授权内。** 当前执行者负责提交、推送和创建 PR。单次动作不影响后续用户消息。主机复用任务时钟和执行队列，检查期间不唤醒模型。冲突、CI 和合并需要分别授权。检查缺失、状态不全或评审未通过时不发起合并。具体条件由[交付规则](../apps/host/src/tasks/delivery-policy.ts)和[执行机上的只读查询](../packages/reposcan/src/hosted-review-delivery.ts)定义。执行者仍使用会话已有的工具权限，提示词本身无法限制命令能写入的范围。
