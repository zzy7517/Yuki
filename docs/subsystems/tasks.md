# 任务

启用[长期记忆](memory.md)后，任务的新一轮可以读取所在项目的约定。恢复正在运行的轮次不会再次注入。

## 职责与边界

任务由智能体在它的工作目录里执行。是 git 仓库时，每个任务在自己的 worktree 里改；不是 git 仓库时，直接改项目目录。执行者用主机的工具汇报、提问和派活。客户端只显示主机已经登记的任务操作。

不在这一页里的：项目 Leader 怎么读汇报（[任务汇报](../task-reports.md)）、目录契约（[项目目录](../project-directories.md)）、状态机的 TLA 模型（[状态机](../state-machines.md)）、会话怎么跑一轮（[会话引擎](sessions.md)）。

## 事实来源

- 任务的登记、状态和工具：`Tasks`（`apps/host/src/tasks/index.ts`）。
- 一次运行：`apps/host/src/tasks/runner.ts`。
- 本机 worktree：`apps/host/src/tasks/workspace.ts`，git 环境用 `@yuki/reposcan` 的 `gitEnv`。
- 分支名和清理事实：`packages/reposcan` 的 `worktree.ts`、`cleanup.ts`、`branches.ts`。主机侧什么时候删：`apps/host/src/tasks/cleanup.ts`。
- 看板上的一行：`apps/host/src/tasks/board.ts`。

根 [README](../../README.md) 里「任务由智能体执行」那几节是给人读的长说明。这一页只标边界和符号。

## 主要运行路径

1. 任务有了执行者，又处在能做的状态，`Tasks` 排一次运行。
2. 本机：`workspace.ts` 在数据目录的 `worktrees/` 下建 worktree，分支从 `gitEnv` 洗净的环境里问 git。SSH 主机上的活由远端程序按同一套 `@yuki/reposcan` 规则建在 `~/.yuki-remote/worktrees/`（见 [SSH 主机](ssh-hosts.md)）。
3. 执行者的会话只属于这个任务。它调用 `get_task`、`update_task`、`comment_task`、`ask_user`、`finish_task`（以及草稿和子任务那两个）。`finish_task` 把任务送进待验收。
4. 完成、取消或归档时停运行。worktree 删不删由 `cleanup.ts` 的规则决定，不在删除过程中往同一个 worktree 里开新运行。

## 约束

- 建和收 worktree 的 git 走洗净的环境，避免 `GIT_DIR` 把任务建到另一个仓库里。洗净函数有不止一处，见 [development.md](../development.md) 里的搜索记录。任务这条路径用的是 `gitEnv`。
- 依赖还没交付、或 SSH 主机没连上时，运行排队，不在错误的机器上开工。
- 失败和中断不改任务状态。没有汇报、没有等待答复、也没有最终正文时，这次运行算失败。
- worktree 是新检出。被忽略的文件不在里面。

## 现有验证命令

- `pnpm test` 里的 `apps/host/test/task-runs.test.ts`、`tasks.test.ts`、`worktree.test.ts`、`cleanup.test.ts`、`cleanup-run.test.ts`、`workspaces.test.ts`。
- 规则本身：`packages/reposcan/test/worktree.test.ts`、`packages/reposcan/test/cleanup.test.ts`。
- 状态机：`pnpm tla`。

这些命令现在就能跑。没有单独的任务端到端发布流水线。

## 任务聊天换执行者

任务聊天复用单聊输入框里的智能体菜单。已取消的任务没有输入框，可在顶部先选好执行者再恢复。旧主机没有 `conversations.switchTaskAgent` 时隐藏入口。只能选项目所在机器上的普通智能体。归档任务、汇总子任务的计划、仍有运行或待处理输入和提问的任务不允许交接。

主机核对原执行者后，在同一事务里更换任务指派和执行聊天成员。切换本身不启动任务。重试最后一条失败回复时，调度器把原请求交给新执行者，沿用任务工作目录。后续消息在新执行者自己的会话里处理，换人后的首次续聊通过 [聊天交接](../../apps/host/src/conversations/handoff.ts) 附上有限的历史。旧消息保留原作者，项目 Leader 和智能体设置不变。
