# 从聊天打开工作区

任务和聊天都可以在右栏浏览「更改」和「文件」。桌面端用顶栏的侧栏按钮展开和收起，拖动边缘可调宽。平板和手机从聊天顶栏的文件夹进入。多项目会话可在面板顶部切换目录。打开文件或新建终端前，先核对当前目录，尤其是两个项目里有同名文件时。

- 全局 Leader 的「文件」页签和聊天文件链接使用同一组授权目录。[目录选择器](../../apps/client/src/pages/chat/workspace-dock.tsx)列出本会话绑定的智能体目录，以及未归档项目已有聊天绑定的可用目录。只读取选中目录，使用绑定它的聊天和目录 ID，由主机核对成员、机器和目录。相对链接从选中目录打开，绝对链接先按项目目录选择，再按主机返回的根目录核对。没有绑定时需先在项目中建立聊天。
- 单聊只绑定智能体目录时，面板会显示这个目录。没有可用目录时，新建聊天并选择项目。
- 任务使用自己的工作树或指定的本地项目。工作树还没创建或已被清理时，面板会提示当前状态。
- 在「文件」中点目录可以展开和折叠。顶栏以紧凑图标在「文件」与「更改」之间切换；「文件」页签头部左侧展示简洁仓库名（悬停显示完整路径），右侧提供折叠式搜索按钮（默认隐藏输入框，点击展开，按 Esc 或再次点击收起）与刷新按钮，清空搜索框恢复之前的展开状态。普通目录也能浏览和编辑。

## 从智能体回复打开文件

单击回复里的 Markdown 文件链接、正文或行内代码中识别出的路径（如 `src/login.ts:42`、`README.md`），直接在中央打开正文。带行号的引用会定位并标出相应行，`#L42-L48` 这样的范围从第一行开始。指定行时先预览，点「编辑」可以修改。已有未保存的草稿会直接在编辑器里继续打开。代码块里的示例保持原样。

[回复中的文件引用](../../apps/client/src/pages/chat/workspace-links.ts)只在当前聊天或任务可以浏览工作区、主机提供状态和文件读取操作时启用。任务中的相对路径从第一个可用工作目录开始，聊天优先使用选中的目录。绝对路径按已绑定的根目录匹配，嵌套时选最深的目录。主机仍按任务或聊天和目录 ID 校验访问权限。目录外的绝对路径和含 `..` 的路径无法打开。网页链接仍在外部打开。

[点击和路径测试](../../apps/client/test/workspace-links.test.tsx)可用 `pnpm --filter @yuki/client test test/workspace-links.test.tsx` 运行。

## 查看和编辑文件

文件显示在 nsh 自带的[编辑器](../../apps/client/src/pages/chat/workspace-code.tsx)里：每行带行号，按文件类型着色，长行横向滚动、不折行，滚到最后一行为止。预览只读，可以选中复制。编辑器有焦点时，按键是代码编辑器的：Enter 换行，Tab 缩进，Cmd/Ctrl+S 保存，Cmd/Ctrl+Z 撤销。每个文件记住读者上次读到的位置，切回来还在那里。

[编辑器测试](../../apps/client/test/workspace-editor.test.tsx)可用 `pnpm --filter @yuki/client test test/workspace-editor.test.tsx` 运行。

## 查看图片

点聊天中的图片文件引用，或从「文件」打开 PNG、JPEG、静态 GIF 和 WebP，可以等比查看。点图片进入大图，再点切换到原始大小，可以滚动查看细节。即使 Git 列出了改动，「文件」也先显示当前图片。「更改」仍显示原有的二进制差异提示。

[工作区面板](../../apps/client/src/pages/chat/workspace-state.ts)只在打开这类文件时向 `taskWorkspace.file` 请求图片。[主机](../../apps/host/src/tasks/task-workspace.ts)按当前任务或会话解析目录，本机和 SSH 守护进程都通过 [workspaceFile](../../apps/remote/src/workspace-file.ts) 只读同一份快照。[格式检查](../../apps/remote/src/workspace-image.ts)要求扩展名与文件内容相符，文件最多 2 MiB，单边最多 8192 像素，面积最多 16,777,216 像素。文件树、保存和差异都不传图片。

[文件契约](../../packages/client-contracts/src/task-workspace.ts)在二进制结果里可选地携带图片，不给编辑凭证。旧主机、旧远端程序或图片未通过检查时沿用原有的文件预览。客户端只保留当前打开的图片，切换文件或任务时丢弃过期的读取结果。

用 `pnpm exec vitest run apps/remote/test/workspace-image.test.ts apps/host/test/workspace-edit.test.ts apps/host/test/ssh-remote.test.ts packages/client-contracts/test/task-workspace.test.ts` 检查格式、权限和传输。上面的点击测试覆盖预览、放大和切换任务。

## 从改动跳到编辑

「更改」展示整个工作区的变化，包含其他人或智能体写入的内容。Git 差异比较 HEAD 和当前磁盘，也显示未跟踪的新文件。部分暂存的文件可能在磁盘上已经恢复到 HEAD，列表仍会显示暂存状态。只有任务面板提供整个工作区的提交操作。

点文件直接在中央查看当前比较基准下的差异，按 F7 或 Shift+F7 在改动间移动。宽面板可切换并排显示，窄面板用统一视图。长行可以横向滚动，也可以点「换行」显示全文。相邻的删除行与新增行会标出改动的词。连续六行以上未改动时，可点「折叠上下文」，再点隐藏行数展开该段。点分组上的「查看全部」会在中央打开该分组的变更总览标签，按瀑布流同页展示全部修改文件与源文件的对比，支持按文件折叠、顶部文件快跳、宽屏默认并排/统一视图切换以及跳转到文件编辑或单文件差异批注；未提供中央标签的布局仍沿用右栏查看，其中 2 至 12 个文件的分组可用顶部标签切换，较大的分组使用上一个和下一个文件按钮。

差异里的改动已经写入工作区。代码正文可直接拖选复制（不含行号与增删符号）；点行号栏（在支持行内批注的任务差异视图中改由工具栏文件按钮进入）可跳到文件编辑，点「差异」返回之前的改动。用「保存」或桌面的 Cmd/Ctrl+S 写入磁盘并刷新差异。

## 和远端分支比较与同步

「更改」页签顶部的「比较分支」选一个远端分支，[主机](../../apps/host/src/tasks/workspace-comparison.ts)与[远端工作区服务](../../apps/remote/src/workspace-ops.ts)共用 `selectAutomaticComparisonTarget` 决定自动比较基准。显式指定的非任务基线分支优先，其次用项目配置的默认分支。没有该分支的远端跟踪引用时提示刷新。没有配置时按远端 `HEAD`、`main`、`master` 等候选项选择。Git 项目只在该机绑定的远端自动选择，本地项目优先使用 `origin`。用选中分支的远端跟踪快照和 HEAD 比，并返回 `ahead` / `behind` 提交计数。常态下同行右侧仅以紧凑的 `↑N ↓M` 展示领先/落后提交数，不再在下方展示本地快照 OID 或常态比较结论长句；仅在手动点「刷新远端」失败时提示「刷新失败 · 远端状态未知」（已读到的改动留着），或在存在阻断对比的异常状态（远端引用不可用、尚无 HEAD 提交、找不到共同祖先、共同祖先不止一个、无法比较分支）时在下方给出简短提示。分支比较只有手动点「刷新远端」才访问网络。

工作区面板在「文件」页签头部保留紧凑的手动刷新按钮，并继续随面板打开、切回前台（`lifecycle() === "active"`）、重连恢复、智能体运行或工具步骤结束、保存文件、提交、刷新远端与分支同步自动刷新。

「更改」页签顶部展示清爽的分支行（分支名 + 右侧 PR 标识与折叠式更改筛选搜索图标按钮；多仓模式搜索图标位于面板顶部工具位，点击按需展开/收起搜索框，不再单独占行显示「所有更改」汇总行）。当主机声明 `taskWorkspace.pullRequest` 时，客户端在打开「更改」页签后通过独立无序的 `taskWorkspace.pullRequest` 异步查询当前分支关联的 PR/MR（本机直接执行、SSH 远端经守护进程 `workspace.pullRequest` 执行，主机按 `(machineId, path, remoteName, branch)` 合并并发查询，命中缓存 60 秒，空结果缓存 15 秒，较早的查询不能覆盖刷新或建单结果，缺失 CLI/认证失败/超时/旧远端守护进程均静默降级为 `null`，不阻塞 `taskWorkspace.status` 或 `tree`）：有 PR 时在分支行右侧展示外部链接标识，并用不同图标与状态色区分未合入（Open 为绿色 `gitPullRequest`、Draft 为中性 `gitPullRequest`）与已合入（Merged 为紫色 `gitMerge`）。GitHub 任务分支没有关联的 PR 时，可在同一位置发起创建。GitLab 沿用只读 MR 徽章，查询返回 `canCreate: false`，隐藏创建入口。

[创建 PR](../../apps/client/src/pages/chat/workspace-create-review.tsx) 只在任务工作区开放，按目录分别操作。主机支持 `taskWorkspace.queuePullRequest` 和进度查询时，主按钮「让智能体创建 PR」把请求送到任务执行会话。干净分支点一次即可排队。有未提交更改时，先用 `previewPullRequest(scopeOnly: true)` 显示范围，可选择草稿。用户确认后才允许提交全部更改，包括未跟踪且未被忽略的文件。旁边的编辑入口可直接预览、修改标题与正文、选择草稿并交给主机创建。仅支持直接创建和预览的旧主机保留「创建 PR」按钮。排队失败时不自动切换为直接创建。

[排队请求](../../apps/host/src/tasks/workspace-pr-queue.ts) 复用任务对话的 `queue` 消息，执行者忙时不插话。主机在消息上记录批准的仓库快照、目录、分支、执行者、草稿和提交选项。聊天里只显示请求和目标，工具参数随[当轮输入](../../apps/host/src/tasks/conversation.ts)交给执行者。执行者用 `create_pull_request` 读取脱敏材料，结合任务会话写标题和正文，再用同一工具提交这两个字段。主机只接受当前任务执行者正在处理的真实请求，拒绝其他轮次、已完成的消息或同分支重复排队。普通聊天文字无法授予这项工具权限。每条请求只能发起一次写入，回执丢失时也不能重用。排队期间若快照改变，需重新发起请求。执行者不可用或工具失败时，查看任务对话中的结果。

本地缺少目标提交时，预览提示先刷新远端。预览显示仓库、源分支、目标分支、文件总数和前几个路径。确认时复核机器、目录、远端仓库、两端提交、Git 状态和待提交的文件树。即使文件名和状态没变，内容变了也要重新预览。普通聊天、旧主机、游离 HEAD、已知冲突和已有 PR 不显示创建入口。

[TaskWorkspace](../../apps/host/src/tasks/task-workspace.ts) 在主机上把同一份检出的提交、同步、推送和建单串行保护。关掉页面不会取消已经开始的操作。`pullRequestProgress` 只读取阶段，重新打开面板可继续观察。[WorkspaceReview](../../apps/host/src/tasks/workspace-pr.ts) 拒绝默认分支、游离 HEAD、冲突和进行中的 Git 操作。本地项目优先使用 `origin`，没有 `origin` 时使用唯一的远端。无法确定远端时停止推送和建单。Git 项目使用该机检出绑定的远端，拉取或推送地址指向其他仓库时停止。徽章查询也会核对绑定的仓库。目标分支依次取调用方指定的 `base`、任务明确指定的基线分支、[项目默认分支](../project-directories.md)、远端 HEAD。清空项目设置后跟随远端 HEAD，不沿用绑定目录时缓存的分支。指定分支在远端不存在时停止。独立的 `push` 和建单都要求推送目标唯一且与拉取仓库一致，只将当前分支推到远端同名分支并设置上游，不递归推送子模块。非快进时返回 `needs_force_push`，用户需自行核对并同步或在终端明确强推。后续步骤失败会保留已经完成的提交和推送。

自动提交前，执行机用[临时索引和对象目录](../../packages/reposcan/src/hosted-review.ts)计算待提交的 Git 树，保留原有暂存状态。远端已分叉时在暂存前停止。实际暂存后再次核对文件树，提交后核对树和父提交。如果钩子改变了内容，保留本地提交并停止推送。生成描述后再确认远端源分支仍指向本次推送的提交，若已变化则停止建单。

[GitHub 徽章和建单查重](../../packages/reposcan/src/hosted-review.ts) 共用执行机的 `gh` 查询。两者都按检出配置的远端指定仓库，核对返回链接和源分支，排除 fork 的同名分支；同域名仓库改名或迁移时经 `gh repo view` 确认并缓存规范仓库后再匹配，未确认或跨域名链接仍拒绝。徽章优先显示最新的开放请求，其次是已合入请求。建单前绕过缓存，只查开放请求。只有明确查到零条才创建，恰好一条就直接关联，结果不完整、存在多条或查询失败时停止。SSH 通过 [workspace.hostedReview](../../apps/remote/src/daemon/daemon.ts) 执行，旧守护进程需重连升级。创建超时、重复或回执不明时，只反查一次，不重放写入。绑定后直接更新徽章并丢弃过期查询。

描述生成读取 HEAD 树中的常用 GitHub PR 模板，只按普通文件的 Git 对象 ID 读内容，不会经过工作区的软链。任务执行者直接写描述时，不调用第二个模型。直接创建或编辑预览时，若配置了 [simple 档](../subsystems/tasks.md) 时，主机在工作区所在机器上发起一次受限会话，提供任务说明、最近汇报、[代码评审插件](../../apps/host/src/plugins/code-review/index.ts)已存的同任务同目录评审摘要、提交列表和截断后的差异。自动生成只接受模型返回的有效标题和正文。直接建单缺少标题或正文且未配置模型时，会在提交、推送前停止。推送后遇到模型超时、调用失败或输出无效，保留已推送的分支，停止建单。预览无法生成时留空标题和正文，用户可以手动填写并确认，也可以重新打开预览再试。手动提供标题和正文时跳过生成，正文可明确留空。`gh pr create --body-file -` 从标准输入读取正文。

验证用 `pnpm exec vitest run apps/host/test/task-runs.test.ts -t "workspace PR"`、`pnpm exec vitest run apps/host/test/workspace-pr.test.ts packages/reposcan/test/hosted-review.test.ts apps/remote/test/workspace-ops.test.ts apps/host/test/ssh-agents-worktrees.test.ts` 和 `pnpm test:client test/task-workspace.test.tsx`。

当主机声明 `taskWorkspace.syncBranch` 且当前分支落后于目标或与目标分叉（含 PR squash merge 后旧提交仍留在「已提交」列表）时，比较分支下方提供安全的同步操作（[`workspace-sync.ts`](../../apps/host/src/tasks/workspace-sync.ts)）：仅落后时提供「快进同步」，分叉或文件树相同时提供「变基更新」（`rebase`）与「合并更新」（`merge`）。执行前强制检查工作区完全干净（含未跟踪文件，不自动 stash、不丢弃任何未提交改动）且无游离 HEAD 或进行中的 Git 操作；同步前先单分支拉取目标远端引用；遇到冲突立即执行 `rebase --abort` / `merge --abort` 完整回滚到原 HEAD 并提示冲突文件列表。LayerFS 工作区同步成功后会立即记录检查点。

共同祖先不止一个时（两个分支各自合入过对方较早的提交）不比较，页面写「共同祖先不止一个 · 无法确认是否合入」：没有唯一的比较起点，随便挑一个会得出错的结论。契约里这是 `state: "error"` 加 `cause: "crossed"`，不是新的状态值：客户端遇到不认识的状态会整块画不出来，旧客户端照旧显示「无法比较分支」。git 或机器出错时也写「无法比较分支」，原因记在主机日志里。

## 读不出来的时候

路径上确实没有东西（文件不在，或路径上的某一层不是目录）才说「文件已删除或不存在」。文件在、读不出来（权限不够、磁盘出错）说「无法读写文件，请检查权限和磁盘空间」，系统的原话记在主机日志里。没有整份快照能力的机器走[旧的读法](../../apps/host/src/tasks/workspace-files.ts)，两种读法在这件事上说同一句话。

## 按行批注并发给执行者

在任务工作区的差异视图（统一、并排与窄屏面板均可用）中，点行号栏或工具栏「添加批注」可选中新增、删除或上下文行，再点「多选行」可在同一改动块内扩展行范围；代码正文保留为纯文本拖选复制，需要编辑文件时点工具栏文件按钮跳到编辑器。

批注栏默认只附带选中行前后的必要上下文，在可编辑预览中列出多仓库或目录标识、相对路径、修改前后侧、行号与比较基准（未提交的 `HEAD` 到工作区，或已提交分支对比快照），不会覆盖任务聊天输入框里的未发草稿。确认「发送批注」后，客户端重新读取所选仓库的状态和文件差异，核对选区上下文、比较基准和当前执行者。即使选中行没变，未提交批注所依据的 HEAD 变更也需要重新选行。核对通过后，消息沿用任务执行会话的 `conversations.send` 投递给当前执行者（执行者忙碌时可选插话或排队）；点「取消」或按 Esc 不发送。切换任务互不串发；若底层差异或比较基准变动、任务归档、状态不可执行或没有可用执行者，界面会保留已写内容并提示原因，网络失败后重试复用同一客户端消息 ID 避免重复投递。

## 独立二视角代码审查、分层导读与收尾动作

启用内置宿主插件 `yuki.code-review`（[code-review/index.ts](../../apps/host/src/plugins/code-review/index.ts)）后，任务「待验收」横幅（[task-chat-layout.tsx](../../apps/client/src/pages/tasks/task-chat-layout.tsx)）、「查看全部」顶栏（[center-changes-tab.tsx](../../apps/client/src/pages/chat/center-changes-tab.tsx)）、单文件 Diff 工具栏（[workspace-diff.tsx](../../apps/client/src/pages/chat/workspace-diff.tsx)）、`Cmd/Ctrl+K` 与 `/review` 均可触发独立只读审查（自动读取工作区 `AGENTS.md` / `docs/code-standards.md` / `LESSONS.md`，优先选用异构模型并在独立 `conversationId: null` 只读会话中运行，不污染主 Worker 上下文）。审查结果按 `(taskId, directoryId, baseRef, headSha)` 持久化在独立 SQLite，并在单文件 Diff 行间渲染可勾选/可忽略的建议卡（[review-finding-card.tsx](../../apps/client/src/plugins/review-finding-card.tsx)）；勾选后通过 [code-review.ts](../../apps/client/src/plugins/code-review.ts) 复检工作区 HEAD 与逐文件实时 Diff Hunk，并复用 `conversations.send` 投递给当前 Worker。「查看全部」顶栏另提供折叠式「收尾动作」（Finishing Touches：修复已勾选审查建议 / 补充单元测试 / 同步基准并解冲突 / 按项目规范精简），全部以受控消息交由 Worker 执行，绝不私自改盘或自动合并。

启用内置宿主插件 `yuki.diff-explain`（[diff-explain/index.ts](../../apps/host/src/plugins/diff-explain/index.ts)）后，「查看全部」支持在「按文件平铺」与「按逻辑层导读」间切换，按 `(taskId, directoryId, baseRef, headSha)` 缓存逻辑层摘要与文件级已阅进度；选行批注栏（[workspace-annotation-box.tsx](../../apps/client/src/pages/chat/workspace-annotation-box.tsx)）支持触发局部只读解释而不影响批注草稿。停用任一插件或连接旧主机时自动退回原有差异与瀑布流体验。

## 遇到外部修改

未保存的草稿按主机、会话或任务、项目、目录和文件分别保留。切换文件或收起面板后，可从列表顶部继续编辑。草稿只留在客户端内存中，刷新页面或退出应用前请保存。

批注里写下的反馈和手动修改的预览也保存在内存中。切换文件后，打开原来的差异可以继续写。每台主机只保留最近操作过的 24 个空选区，写有内容的批注不受此限制。只选行或只填空白不会阻止升级。

网页版升级完成后，若还有未保存文件或未发送的批注，页面会等到全部处理后再自动刷新。Mac 上一起更新应用和主机时，即使收起面板，这些草稿也会阻止应用重启。保存或放弃文件修改、发送或取消批注后，可以再次发起更新。

[草稿保护测试](../../apps/client/test/workspace-drafts.test.tsx)可用 `pnpm --filter @yuki/client test test/workspace-drafts.test.tsx` 运行。

保存时若磁盘版本已改变，先对照磁盘内容并复制需要保留的修改。确认重新加载会用磁盘内容替换草稿。断线、文件消失或写入失败时，草稿仍保留。

可编辑文件需是完整、可写且换行一致的 UTF-8 文本。保留 BOM 和原有 LF 或 CRLF，文件末尾是否换行由编辑器中的文本决定。超过 512 KiB、8,000 行或单行 2,000 个 UTF-16 代码单元的内容仅提供预览。二进制文件、链接和无法安全还原的编码不能写回。

## 在工作区里开终端

从标题栏新建终端（仅提供终端操作时直接点终端图标，同时提供任务自由聊天时从「＋」菜单中选择）。终端只在中央标签显示。只有[主机声明了终端操作](../../apps/host/src/tasks/index.ts)时才提供终端选项。右栏的页签选择只保存在当前页面内存中，重新打开时从「文件」开始。

- **开什么**。本机绑定的目录里起用户的登录 shell（`$SHELL`、账户登录 shell，取不到退回 zsh/bash/`/bin/sh`）；SSH 主机绑定的目录里起一条交互式 `ssh -tt`，远端命令先 `cd` 到绑定目录（逐字引号，带空格的路径也对）再 exec 那边的登录 shell。SSH 一侧失败就拒绝，**绝不退回本机 shell**。
- **连线不传路径**。六个操作（`terminalOpen`、`terminalList`、`terminalAttach`、`terminalInput`、`terminalResize`、`terminalClose`）都像面板其他操作一样只带任务或会话与目录 ID，机器和目录由[主机按绑定解析](../../apps/host/src/tasks/task-workspace.ts)；终端归属按绑定的 scope 键隔离，别的任务报同样的 terminalId 也被拒（`no_terminal`）。
- **属于谁**。终端属于绑定，不属于客户端：切换标签、隐藏页面或客户端断线不会结束进程。已有标签恢复连接时按原 ID 调用 `terminalAttach`，主机回放最后 64K 字符和 `end` 偏移，客户端按 `end` 去重，不重画。新建菜单不再列出历史终端，主机保留 `terminalList` 接口，不批量清理旧会话。集合自己清理掉的已结束终端，主机在 `open`/`list` 时对账注销它的 wire 目标，不靠有人碰巧来列表才清。SSH 终端是它自己的会话：连接或远端 shell 结束就在中央标签中显示「已退出」并可重新打开，不保证断线后常驻。
- **输出与清理**。输出合批：攒够 16K 字符立即发出；孤立的一小段（一次回显）在静默窗口过后**立即**发出（前沿），不必等定时器；突发里的小段按 16 毫秒定时器合并。保留尾巴存成整块列表加运行长度，只有 `attach` 时才拼成字符串——每次 flush 不再重拷 64K 字符。终端的 `data` 事件**不进** wire 的事件环（`attach` 的回放已经回答追赶，环里囤输出只会按目标囤兆字节、并重发给每个订阅者）；`exit` 事件仍保留。resize 按值去重：两端都不重发没变的尺寸。输入同样合批：同一轮里收到的按键攒成一段，下一个事件循环拍（`setImmediate`）一次写进 PTY，不再一次按键一次写；`resize` 先把攒下的按键写完再改尺寸，尺寸变化不会越过按键；`close` 和主机停止直接丢弃还没写进 PTY 的按键——关闭是结束程序，不替它执行没送到的输入。单次输入上限 1 MiB；同时开着的终端最多 16 个。关闭先挂断（SIGHUP），1 秒后还活着强杀进程组；主机停止时全部结束。重放期间终端模拟器自动回答的查询（设备属性、光标报告）在 500 毫秒内不当按键发回程序。
- **伪终端从哪来**。[`apps/host/src/terminal/pty.ts`](../../apps/host/src/terminal/pty.ts) 先尝试加载 `node-pty`（macOS/Windows 有预编译包）；加载不到时用 `python3 -c` 跑一段内嵌助手（`pty.fork` 出真实控制终端，字节经管道转发，fd 3 传 resize/close 控制消息），这是没有 C 编译器的 Linux 机器上的路线。fd 3 在 fork 前置成 close-on-exec，程序继承不到控制管道；关闭消息在 `killed` 标志置位**之前**发出（标志之后 `send` 是空操作）。Resize 时助手设置窗口大小，内核向前台进程组发 SIGWINCH——`ssh -tt` 正是靠这个把尺寸变化转发到远端的。
- **SSH 复用已有配置**。路由、身份文件、主机密钥校验（`known_hosts`、`accept-new`）和保持连接的 control socket 都取自现有的 [`SshHosts.terminal`](../../apps/host/src/ssh/hosts.ts)；密码等提示在终端里直接回答，不经过页面的 askpass。

验证：`pnpm exec vitest run apps/host/test/terminal.test.ts apps/host/test/terminal-manager.test.ts apps/host/test/terminal-ssh.test.ts apps/host/test/terminal-wire.test.ts`。其中 `terminal-ssh.test.ts` 起一台临时回环 sshd（临时密钥、隔离目录、不碰系统服务和用户 SSH 配置）做真实 SSH 验证；没有 `sshd`/`ssh`/`python3` 的机器上对应用例跳过并说明原因。客户端纯函数见 `pnpm --filter @yuki/client test test/terminal-session.test.ts`。

### 与 Paseo 的对照（调研自本机检出 /data/zzy/hahaha/paseo，2026-12-20）

Paseo 的终端（`packages/server/src/terminal/`）走的是另一条路线，本实现按 Setsuna 的约束取舍如下：

- **采纳**：客户端 resize 100 毫秒防抖（拖动面板边缘不洪泛连线）；会话按绑定隔离、输出带序号去重、断线重附着回放——这些与 Paseo 的做法同构。
- **路线不同，各有原因**：Paseo 的 SSH 终端是 `ssh -W` 字节隧道接到远端**已常驻**的 daemon，由远端持有 PTY；本实现用本机 PTY 跑 `ssh -tt`，不要求远端安装任何东西，复用现有的 SSH 配置与主机密钥校验，代价是不保证断线后常驻（任务明确不强求）。Paseo 直接依赖 `node-pty`；本实现在没有编译器的 Linux 机器上退到 python3 助手，`node-pty` 可加载时优先用它。
- **暂不采纳，记在此处**：服务端 headless xterm 生成 ANSI 快照回放（本实现用 64K 字符尾部 + `end` 偏移，更轻）；resize 的「当前尺寸所有者」校验（需要把 socket 身份穿过操作层，改动面大）；单观看者积压超限只断该观看者（连线层的背压是全目标既有缺口，不在本次范围）。

## 中央标签栏与任务自由聊天

任务默认只显示主对话。标题栏显示编号和标题，点标题可查看执行者、完整分支和任务信息，手机的归档操作也在这里。未读计数打开任务和聊天列表。「＋」留在标题栏。桌面窗口变窄时，工作区右栏让出标题栏操作所需的宽度，保留记住的宽度设置。非停靠的任务页有可用工作区时，[新建菜单](../../apps/client/src/pages/chat/center-add-menu.tsx)按当前选中的绑定和主机声明的操作展示入口：仅支持终端时直接显示单步新建终端按钮，支持任务自由聊天时在「＋」菜单中列出「终端」和「自由聊天」，并直接从 `host.conversations()` 列出该任务已关闭的自由聊天（不再额外轮询 `sessionList`）。两项都不可用时隐藏入口。打开其他内容后才显示[中央标签栏](../../apps/client/src/pages/chat/center-tab-bar.tsx)，点最左边的气泡回到任务对话。键盘聚焦标签后可用左右方向键切换，Home 回到第一个标签。关闭最后一个附加标签后收起整行。桌面点击主会话或任务自由聊天标签时，键盘交给当前可写的输入框。有待答问题或待审提案时保留卡片的按键。方向键切换时焦点留在标签栏。

- **打开文件与查看全部**。单击「更改」的一行打开单文件差异，点分组上的「查看全部」在[中央变更总览标签](../../apps/client/src/pages/chat/center-changes-tab.tsx)中以瀑布流展示该分组全部文件的差异对比，单击「文件」树中的文件打开正文，键盘聚焦后按 Enter 也可以打开。目录只展开或收起。右栏保留列表。未提供中央标签的布局仍可在面板中查看文件。同一工作区同一路径复用一个文件标签，同一工作区的未提交/已提交分组各自复用一个变更总览标签。标签按主机和任务或聊天分别保存在[中央标签状态](../../apps/client/src/pages/chat/center-tabs-state.ts)中。
- **文件与文件更改**：[中央文件标签](../../apps/client/src/pages/chat/center-file-tab.tsx)直接复用 `createWorkspaceState`、`WorkspaceDiff` 和 `WorkspaceEditor`，与右栏共享同一份状态快照缓存、内存草稿、差异/文件读取缓存、滚动位置、外部修改冲突比对、行内批注和升级草稿保护，并可在标签内直接切「差异」/「文件」；右栏「文件」页签采用虚拟化列表渲染展开的可见行，另维护同构的有界 LRU 目录树快照与目录展开态缓存（切回首屏即画并按 SWR 静默刷新）。打开单文件或「查看全部」直接复用已缓存的工作区状态发起读取，不再阻塞等待一轮新的 `taskWorkspace.status`；主机支持 `taskWorkspace.diffBatch` 时「查看全部」按批（每批最多 16 个文件、受帧上限约束）一次性拉取差异，旧主机自动回落到并发单文件 `taskWorkspace.diff`。只读工作区操作（`status`、`diff`、`diffBatch`、`file`、`tree`）均以 `unordered` 注册，避免慢 SSH 读取在单条连接上阻塞其他操作；悬停或聚焦改动/文件行时会按需低并发预热内存缓存。
- **只读子智能体标签**：主机声明 `sessions.nativeChildDetail` 时，从左侧边栏未完成任务的 L2 子智能体项或任务页「子智能体」列表（含任务进入 `done`、`cancelled`、`archived` 只读态后的底部轻量入口 `ReadOnlySubagentsBar`）点击任意原生子智能体，可在中央标签栏按 `(sessionId, childKey)` 去重打开纯只读页签（[CenterSubagentTabView](../../apps/client/src/pages/chat/center-subagent-tab.tsx)）。同名并发项自动附加 `#1`、`#2` 序号消歧；`CenterTabBody` 以 `display: "none"` 保持滚动位置与折叠态；内部将 `NativeChildDetail` 按 `round` 与 `steps` 投影为标准只读 `MessageView[]`（复用 `data.process` / `data.activity` 折叠工具卡片、Markdown、代码复制与工作区文件链接跳转）并接入统一 `ConversationTimeline` + `Message`（`readOnly`、无输入框与停止按钮，顶部保留只读来源/截断提示条），关闭仅移除视图并退订明细流，不中断后台执行且可随时重开。仅上报摘要或不转发结束事件的运行时（如 Mistral Vibe）以及重连截断/日志缺口均在页签内显式提示。
- **关闭标签**。点标签上的 × 关闭该项。Mac 上按 ⌘W 关闭当前文件、差异、终端或只读子智能体页签，焦点在编辑器和终端里也生效。主对话和任务自由聊天不使用这个标签快捷键。关闭有未保存修改的文件或差异时，可以取消或放弃修改。最后一个附加标签关闭后回到主对话。浏览器可能会保留 ⌘W 并关闭网页，请用标签上的 ×。
- **结束终端**。关闭[中央终端标签](../../apps/client/src/pages/chat/center-terminal-tab.tsx)会直接结束其中的程序，不再确认。Ctrl+W 仍交给终端。标签栏按该标签的工作区绑定和当前 `terminalId` 调用 [`taskWorkspace.terminalClose`](../../apps/host/src/tasks/terminal.ts)，同一终端关闭期间不重复请求。主机移除该终端后无法再连接，进程退出可能稍晚。已退出的终端可直接移除，重新打开会使用新 ID。结束失败时保留标签并显示提示，可再次点 ×。

### 任务自由聊天与首发落库

点任务标题栏「＋」里的「自由聊天」（以及顶栏「＋」、项目行「＋」和自由聊天回复上的分叉入口）后，主机返回带 `draft: true` 的内存草稿（`conversations.create` / `conversations.openProjectChat` / `sessions.fork`）。未发出首条消息前不落库、不进会话列表，输入内容只留在[客户端内存](../../apps/client/src/pages/chat/composer-draft.ts)。草稿与已保存的自由聊天都可在输入框中通过 `<RuntimeButton purpose="switch" />` 双向切换自定义智能体与运行方式。切换中央标签保留草稿；关闭标签或离开对话时，客户端通过 `conversations.discardDraft` 释放未发送草稿。直接退出应用也没有会话记录，主机定期释放超过一天且无人订阅的草稿。

[会话引擎](../../apps/host/src/conversations/engine.ts)在接受首条用户消息的事务里写入会话、成员、附件归属、消息和待回复记录。只有附件也可以发送。拒收时一起回滚，留在标签里可以重试，重试沿用消息 ID。在途关闭不撤销投递，也不因迟到的回执重开标签。主机重启后，仍打开的任务自由聊天草稿可按原 ID 和绑定重新校验，未发送的附件可能需要重新添加。

保存后的任务自由聊天带 `workspaceTask` 元数据并进入统一 `conversations.list`：未完成任务卡片在左侧边栏 L2 展示该任务的自由聊天与 Subagent（任务完成/取消/归档后随任务退出左侧栏），所有未归档自由聊天均可在顶栏双气泡「自由聊天」面板与命令面板（`Cmd+K`）按会话名、项目名、`#N` 或任务标题检索并一键回到原任务对应标签；已归档自由聊天统一归入「设置 → 已归档」。关闭标签只关闭视图，不删除消息或中断运行。

每轮回复的工作目录由主机按任务绑定解析，支持真实 worktree、本机目录与 SSH。目录被清理、无权限或机器离线时拒绝，不接受客户端指定路径，也不回落到项目根目录或其他机器。任务自由聊天独立运行，不挂载任务或 Leader MCP 工具，不读取或整理长期记忆，不接收项目共享汇报，不向主任务插话或改变其状态。

验证：

- 主机端到端与 SSH/权限/隔离：`pnpm exec vitest run apps/host/test/unified-free-chats.test.ts apps/host/test/task-temp-sessions.test.ts apps/host/test/leader-memory.test.ts apps/host/test/shared-reports.test.ts`
- 契约检查：`pnpm exec vitest run packages/client-contracts/test/operations.test.ts`
- 客户端状态与交互：`pnpm --filter @yuki/client test test/center-tabs-state.test.ts`、`pnpm --filter @yuki/client test test/center-tabs.test.tsx`、`pnpm --filter @yuki/client test test/center-subagent-tabs.test.tsx`、`pnpm --filter @yuki/client test test/leader-workspace.test.tsx`、`pnpm --filter @yuki/client test test/unified-free-chats-client.test.tsx`
- 在 Mac 上用隔离的 AppKit 测试实例验证快捷键，窗口保持隐藏，主机使用测试数据。运行 `pnpm --filter @yuki/client test test/center-tabs.test.tsx --filter Command --target macos --headless --release`。将目标改为 `web` 可用无头 Chromium 检查网页收到按键后的行为。

## 界面示例

[任务页同尺寸前后对照](task-179/README.md)涵盖默认对话、切换标签、文件、差异、终端和不同宽度下的工作区。

以下为早期版本的中央标签截图，入口位置以新对照为准。

[中央文件编辑](center-file.png) · [中央文件差异](center-diff.png) · [中央终端](center-terminal.png) · [＋ 新建菜单](center-add-menu.png) · [中央临时会话](center-temp-session.png)

以下是工作区测试页的历史截图。平板和桌面示例中的旧主题已移除。

[手机文件树（默认）](files-phone.png) · [平板并排差异](split-tablet.png) · [桌面编辑器](editor-desktop.png)
