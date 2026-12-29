# 从聊天打开工作区

任务和聊天都可以在右栏浏览「更改」和「文件」。桌面端用顶栏的侧栏按钮展开和收起，拖动边缘可调宽。平板和手机从聊天顶栏的文件夹进入。多项目会话可在面板顶部切换目录。打开文件或新建终端前，先核对当前目录，尤其是两个项目里有同名文件时。

- 全局 Leader 的「文件」页签和聊天文件链接使用同一组授权目录。[目录选择器](../../apps/client/src/pages/chat/workspace-dock.tsx)列出本会话绑定的智能体目录，以及未归档项目已有聊天绑定的可用目录。只读取选中目录，使用绑定它的聊天和目录 ID，由主机核对成员、机器和目录。相对链接从选中目录打开，绝对链接先按项目目录选择，再按主机返回的根目录核对。没有绑定时需先在项目中建立聊天。
- 单聊只绑定智能体目录时，面板会显示这个目录。没有可用目录时，新建聊天并选择项目。
- 任务使用自己的工作树或指定的本地项目。工作树还没创建或已被清理时，面板会提示当前状态。
- 在「文件」中点目录可以展开和折叠。顶栏以紧凑图标在「文件」与「更改」之间切换；「文件」页签头部左侧展示简洁仓库名（悬停显示完整路径），右侧提供折叠式搜索按钮（默认隐藏输入框，点击展开，按 Esc 或再次点击收起）与刷新按钮，清空搜索框恢复之前的展开状态。普通目录也能浏览和编辑。

桌面端「文件」页签用本地打包的 [vscode-symbols 图标](../../scripts/vendor/vscode-symbols-LICENSE)标记文件类型。[图标选择](../../apps/client/src/pages/chat/workspace-icons.ts)只看名称，依次匹配完整文件名、复合扩展名和普通扩展名。目录按目录名匹配。未匹配的条目使用通用文件或目录图标。切换图标不需要读取文件内容。排版见[设计规范](../DESIGN.md#4-字体和分工)。

## 从智能体回复打开文件

单击回复里的 Markdown 文件链接、正文或行内代码中识别出的路径（如 `src/login.ts:42`、`README.md`），直接在中央打开正文。带行号的引用会定位并标出相应行，`#L42-L48` 这样的范围从第一行开始。指定行时先预览，点「编辑」可以修改。已有未保存的草稿会直接在编辑器里继续打开。代码块里的示例保持原样。

[回复中的文件引用](../../apps/client/src/pages/chat/workspace-links.ts)只在当前聊天或任务可以浏览工作区、主机提供状态和文件读取操作时启用。任务中的相对路径从第一个可用工作目录开始，聊天优先使用选中的目录。绝对路径按已绑定的根目录匹配，嵌套时选最深的目录。主机仍按任务或聊天和目录 ID 校验访问权限。目录外的绝对路径和含 `..` 的路径无法打开。网页链接仍在外部打开。

[点击和路径测试](../../apps/client/test/workspace-links.test.tsx)可用 `pnpm --filter @yuki/client test test/workspace-links.test.tsx` 运行。

## 查看和编辑文件

文件显示在 nsh 自带的[编辑器](../../apps/client/src/pages/chat/workspace-code.tsx)里：每行带行号，按文件类型着色，长行横向滚动、不折行，滚到最后一行为止。预览只读，可以选中复制。编辑器有焦点时，按键是代码编辑器的：Enter 换行，Tab 缩进，Cmd/Ctrl+S 保存，Cmd/Ctrl+Z 撤销。每个文件记住读者上次读到的位置，切回来还在那里。

[编辑器测试](../../apps/client/test/workspace-editor.test.tsx)可用 `pnpm --filter @yuki/client test test/workspace-editor.test.tsx` 运行。

## 搜索和跳转代码

在「文件」页签点放大镜，可以切换「文件名」和「全局搜索」。文件名按路径即时筛选。全局搜索在按 Enter 或点箭头后，按原样查找当前工作目录中的文本，区分大小写。点结果打开对应行，光标落在这一行的首个匹配处。

在「设置 → 此设备 → 快捷键」中点选操作右边的输入框，按下新的组合键或功能键即可保存。按 Esc 退出录入，按退格键清空绑定。每个操作可以单独恢复默认，也可以点「全部恢复默认」。如果快捷键已分配给另一项操作，先清空那一项再重新录入。如果保存的配置损坏，设置页会提示并暂停编辑。此时「全部恢复默认」会先在本机备份原配置，备份失败时保留原配置。

每项操作可自定义一个快捷键，替换该操作的全部默认按键。工具栏按钮和按住修饰键单击仍可用。设置仅保存在当前设备上。默认键位跟随 IntelliJ IDEA 的 [macOS 默认设置](https://www.jetbrains.com/help/idea/reference-keymap-mac-default.html)和 [Windows 默认设置](https://www.jetbrains.com/help/idea/reference-keymap-win-default.html)。Mac 上也可用[官方速查卡](https://resources.jetbrains.com/storage/products/intellij-idea/docs/IntelliJIDEA_ReferenceCard.pdf)中的 `⌘⌥←` 回退。

| 操作                   | macOS                   | Windows 和 Linux               |
| ---------------------- | ----------------------- | ------------------------------ |
| 在「文件」页签筛选路径 | `⌘⇧O`                   | `Ctrl+Shift+N`                 |
| 在「文件」页签全局搜索 | `⌘⇧F`                   | `Ctrl+Shift+F`                 |
| 编辑器中跳到定义       | `⌘B`、F12 或按住 ⌘ 单击 | `Ctrl+B`、F12 或按住 Ctrl 单击 |
| 查找引用               | `⌥F7`                   | `Alt+F7`                       |
| 回退到上一步           | `⌘[` 或 `⌘⌥←`           | `Ctrl+Alt+←`                   |

[代码跳转](../../apps/client/src/pages/chat/workspace-navigation.tsx)在预览和编辑时都可用，工具栏也有相应按钮。比如从 A 跳到 B，再从 B 跳到 C，按两次回退，依次回到 B 和 A 发起跳转的行、列。回退不会撤销编辑。打开全局搜索结果会记录起点，普通文件切换不占回退步骤。[中央标签](../../apps/client/src/pages/chat/center-tabs-state.ts)在同一聊天或任务内保留最近 60 个跳转起点，回退只取当前工作目录的记录。

先在当前文件查找定义，没有命中再查整个目录。只有本次查找完整且命中一处时才直接跳转。多处命中或范围不完整时，列出路径、行号和片段供选择。引用按完整名称列出，排除识别为声明的位置。[匹配规则](../../packages/client-contracts/src/workspace-search.ts)识别常见的函数、类型和变量声明，不解析导入别名或类型关系，注释和字符串也可能出现在引用中。[工作区状态](../../apps/client/src/pages/chat/workspace-state.ts)在客户端用未保存的草稿替换对应文件的磁盘结果。移动光标、切换文件、弹出对话框、关闭搜索或切换分支后，旧查询不能自动跳走。

[主机](../../apps/host/src/tasks/task-workspace.ts)按任务或聊天绑定解析目录。`taskWorkspace.search` 通过已有的 [workspaceFile](../../packages/reposcan/src/workspace-file.ts) 在检出所在机器上只读搜索。[Blood](../../native/core/search.blood) 按 UTF-16 码元查找字面量，分批返回候选行列及每种回调结果对应的下一位置。接受一处命中时跳过同一行余下候选，拒绝时继续，达到上限时停止。[检出目录搜索](../../packages/reposcan/src/workspace-search.ts)与客户端草稿共用标识符边界、声明识别和片段规则，见[一致性测试](../../packages/reposcan/test/workspace-search.test.ts)。搜索沿用文件树的目录排除规则、5000 个文件上限和编辑器预览限制。跳过符号链接和二进制文件。每次最多返回 100 行。普通文件列表仅在达到扫描上限后标记截断。搜索还会在遇到无法读取的目录或文件时提示结果不完整，并继续查找其他文件。主机未声明搜索和文件读取能力时保留路径筛选，旧 SSH 程序只回复目录探测时提示更新。

[项目文件遍历](../../packages/reposcan/src/project-files.ts)和[嵌套仓库发现](../../packages/reposcan/src/scan.ts)共用 [Blood 扫描逻辑](../../native/core/reposcan.blood)，按层排序、决定下探和收录并统计扫描上限。工作区跳过符号链接，普通项目列表按目标类型处理链接。文件正文搜索与读写权限检查不变。见[扫描测试](../../packages/reposcan/test/native-scan.test.ts)。

用 `pnpm test:client test/workspace-navigation.test.tsx test/workspace-shortcuts.test.tsx --offline` 验证[搜索、连续跳转与回退](../../apps/client/test/workspace-navigation.test.tsx)和[快捷键设置](../../apps/client/test/workspace-shortcuts.test.tsx)。默认测试引擎只派发已绑定的命令。要验证录入框接收原始按键，在有 GTK 和 Xvfb 的 Linux 环境运行 `pnpm test:client test/workspace-shortcuts.test.tsx --target linux --headless --offline`。用 `pnpm exec vitest run apps/host/test/workspace-edit.test.ts apps/host/test/ssh-remote.test.ts -t "searches only|compares a remote project"` 检查本机和 SSH。

## 查看图片

点聊天中的图片文件引用，或从「文件」打开 PNG、JPEG、静态 GIF 和 WebP，可以等比查看。点图片进入大图，再点切换到原始大小，可以滚动查看细节。即使 Git 列出了改动，「文件」也先显示当前图片。「更改」仍显示原有的二进制差异提示。

[工作区面板](../../apps/client/src/pages/chat/workspace-state.ts)只在打开这类文件时向 `taskWorkspace.file` 请求图片。[主机](../../apps/host/src/tasks/task-workspace.ts)按当前任务或会话解析目录，本机和 SSH 守护进程都通过 [workspaceFile](../../packages/reposcan/src/workspace-file.ts) 只读同一份快照。[格式检查](../../packages/reposcan/src/workspace-image.ts)要求扩展名与文件内容相符，文件最多 2 MiB，单边最多 8192 像素，面积最多 16,777,216 像素。文件树、保存和差异都不传图片。

[文件契约](../../packages/client-contracts/src/task-workspace.ts)在二进制结果里可选地携带图片，不给编辑凭证。旧主机、旧远端程序或图片未通过检查时沿用原有的文件预览。客户端只保留当前打开的图片，切换文件或任务时丢弃过期的读取结果。

用 `pnpm exec vitest run apps/remote/test/workspace-image.test.ts apps/host/test/workspace-edit.test.ts apps/host/test/ssh-remote.test.ts packages/client-contracts/test/task-workspace.test.ts` 检查格式、权限和传输。上面的点击测试覆盖预览、放大和切换任务。

[图片解析](../../native/core/image.blood) 校验完整容器、尺寸、PNG 分块 CRC 与解压预算。JPEG、GIF 和 WebP 按窗口读取，PNG 只把文件前缀与分块头复制进 Wasm。宿主按 Blood 指定的范围在原始缓冲区上计算 CRC，把通过校验的 IDAT 交给流式解压器，返回原文件的 Base64。[附件与头像](../../apps/host/src/media-header.ts) 只检查媒体签名，沿用各自的上传规则。见[容器测试](../../apps/remote/test/workspace-image.test.ts)及[签名测试](../../apps/host/test/media-header.test.ts)。

## 从输入框查看改动和创建 PR

[输入框上方](../../apps/client/src/pages/chat/composer-git-bar.tsx)跟随选中的目录。点击分支复制完整名称，点击增删数打开「更改」并清除旧筛选，点击 PR 编号打开「检查」。不支持检查页的旧主机仍可打开外部链接。普通聊天只提供查看入口。

主机支持 `tasks.update` 时，可编辑任务的[输入框工具栏](../../apps/client/src/pages/tasks/task-composer-toolbar.tsx)提供「已完成」和「晚点再看」。有分支和 PR 时，按钮放在两者之间。没有工作区、目录未使用 Git 或读取 Git 状态失败时，按钮仍然可用。两个按钮沿用[任务状态菜单的更新和失败回退](../../apps/client/src/pages/tasks/task-detail-state.ts)，只更改当前任务的状态。「已完成」会停止仍在执行的任务，不触发 PR 合并。已搁置的任务只显示「已完成」。窄屏用对勾和时钟图标，空间不足时工具栏换行。见[输入框工具栏测试](../../apps/client/test/composer-git.test.tsx)。

在任务里，点「创建 PR」旁的「审阅改动」（窄屏显示「审阅」），就能逐个文件核对改动。没有推送权限也能审阅。任务保存了 PR 且主机支持[审阅关联的 PR](#审阅关联的-pr)时，先选择范围。其余情况仍直接进入当前工作区的导览。

审阅当前工作区需要当前目录有改动，主机支持读取状态和差异，并声明了独立代码审查动作。默认先看未提交改动，工作区干净时直接看已提交改动。两者都有时，导览列出另一组的文件数，点它才会审查另一组。

[改动统计](../../packages/reposcan/src/workspace-status.ts)从比较基线与当前分支的共同祖先算到磁盘，包括未忽略的新文件。同一处改动先提交再撤销会相互抵消。没有可靠比较时标明只统计工作区。纯二进制改动、空文件或计数截断时显示文件数。新字段 `summary` 可缺省，旧主机继续使用工作区行数。见[临时仓库测试](../../packages/reposcan/test/workspace-summary.test.ts)。

在有执行者的任务工作树里，主机通过 `taskWorkspace.delivery` 返回当前可用动作。客户端还要看到 `taskWorkspace.requestDelivery` 才会显示操作按钮。没有 PR 时可创建普通或草稿 PR，也可以只推送。工作树有改动时，先在确认框核对范围或打开改动列表。已有 PR 时先处理未发布的改动。草稿不会自动转为可评审，已关闭或合入的 PR 不再接受交付。

主机接受创建 PR、创建草稿或推送请求后，任务聊天会先显示操作、仓库和分支。例如「已请求创建 PR · team/api · feature → main」。这条消息表示请求已排队，执行结果看后续回复。重新打开任务也能看到这条记录。

「自动交付」可创建 PR 并跟进，或跟进已有 PR。每个交给执行者的步骤都标明「自动交付」，等待 CI 时不会重复发送消息。CI 通过后，主机会通知当前任务的智能体在对话里汇报。修复 CI、解决冲突或合并需分别勾选。合并方式可选 Squash、Merge 或 Rebase。关闭客户端后由[任务主机继续跟进](../subsystems/tasks.md#任务-pr-交付)。只想执行一次时直接用对应的按钮。执行者用自己已有的工具和权限操作，结果回到任务对话。

本机和 SSH 执行机通过 [GitHub 查询](../../packages/reposcan/src/hosted-review-delivery.ts)核对唯一同仓 PR、推送目标、权限和远端引用。同一次核验中的工作树摘要覆盖暂存区、磁盘内容与未跟踪文件，仅将摘要送回主机。当前支持 github.com。执行机需要有可用的 `gh` 登录和写权限。旧守护进程、认证失败、多个同名候选、推送地址不一致或无法完整读取工作树时保留只读入口。验证见[客户端交互](../../apps/client/test/composer-git.test.tsx)和[交付前检查](../../packages/reposcan/test/hosted-review-delivery.test.ts)。

### 在一个任务里保留多个 PR

点击当前 PR 旁的链接图标，可以保存当前 PR，也可以粘贴其他分支或仓库的 PR/MR 链接。输入时若分支有新提交，已填的链接会保留，交付则需要重新确认。

若还有两条关联，入口显示 `+2`。展开[关联列表](../../apps/client/src/pages/chat/pull-request-links.tsx)，点一行在浏览器中打开 PR，点行尾按钮可复制链接或取消关联。已完成的任务保留只读列表。取消关联只移除[任务记录](../subsystems/tasks.md#任务关联的-pr)，仍可点击当前分支的 PR 查看检查结果。

主机声明 `tasks.linkPullRequest` 后才显示入口。展开时通过已有的 `taskWorkspace.pullRequest` 读取其余链接，每次最多并发两条。当前分支的查询和按链接的查询分别缓存。GitHub.com 和 GitLab.com 的状态由[检出所在机器](../subsystems/ssh-hosts.md)查询。其他域名、没有可用检出、旧守护进程未返回对应 PR 或查询失败时仍可打开和复制原链接。见[桌面与手机测试](../../apps/client/test/composer-git.test.tsx)。

### 审阅关联的 PR

在「审阅改动」里勾选一个或多个 PR，再点「审阅所选 PR」。可以跨仓库，也可以选其他人创建的 PR。本地没有改动时仍能审阅。已完成的任务只要保留了可用的工作区，也能只读审阅。列表只包含保存到任务的链接。要把当前分支自动识别出的 PR 放进来，先点链接图标保存它。

选中的 PR 共用一次独立审查。先显示差异，审查完成后再加入摘要、阅读顺序和行内建议。文件路径带有仓库和编号，例如 `shop/api#17/src/order.ts` 和 `shop/web#17/src/order.ts`。文件分类只看仓库内的路径。纯改名等无法定位到代码行的建议显示在文件标题下方。点顶部的仓库名和提交短号可打开原 PR。这里不会切换分支、编辑本地同名文件或发消息给执行者。

再次选择同一组 PR 会回到打开的标签页，保留已读进度。要看新提交，点标签页里的「刷新 PR」。当前工作区出现新提交会保留正在勾选的 PR，也不会自动重跑审查。若刷新暂时失败，页面会提示仍显示上次读取的版本，并保留已读进度。解除关联会关闭包含该 PR 的审阅标签页，其他标签页和进度不受影响。

目前支持 GitHub.com 和 GitLab.com。请在工作区所在的机器上登录对应的 `gh` 或 `glab`，SSH 工作区还需要[支持读取差异的远端程序](../subsystems/ssh-hosts.md)。每个 PR 最多读取 1,000 个文件，整组差异最多 2 MiB。文件被截断、包含二进制内容或审查篇幅不足时会标明部分审查，完整内容请打开原 PR。只有静态检查结果、导览缺少文件或部分建议无法解析时，点「刷新 PR」可以重新审查同一版本。

## 从改动跳到编辑

「更改」展示整个工作区的变化，包含其他人或智能体写入的内容。Git 差异比较 HEAD 和当前磁盘。即使在 Git 中设置了 `status.showUntrackedFiles=no`，列表、单文件差异和批量差异仍会显示未跟踪的新文件。部分暂存的文件可能在磁盘上已经恢复到 HEAD，列表仍会显示暂存状态。主机支持提交时，任务面板可以提交当前目录的全部改动。多仓库任务会在提交框上方标明目标仓库，仓库同名时显示实际目录。筛选不会改变提交范围。

[更改列表](../../apps/client/src/pages/chat/workspace-changes.tsx)默认列出全部文件。出现多种变更时，点「代码」「文档」或「测试」可以只看这一类。搜索按路径匹配，多仓库任务也能搜仓库名。分类数字跨仓库汇总搜索命中的条目，同一文件的已提交和未提交差异分别计数。主机只返回部分文件时，计数也只涵盖已列出的条目。没有匹配项时可点「清除筛选」恢复全部文件，分支和刷新操作始终保留。

[分类规则](../../apps/client/src/pages/chat/workspace-tree.ts)只看仓库内的相对路径，重命名按新路径归类。`tests/`、`__tests__/` 等测试目录里的文件都归入测试。其他位置先识别 README、Markdown 等文档，再识别 `*.test.ts`、`*.spec.ts`、`test_*.py`、`*_test.go` 等测试文件。其余文件在文档目录下归入文档，在其他目录下归入代码。例如 `docs/test_plan.md` 属于文档，`docs/example.test.js` 属于测试。分类无需读取正文或启用插件。

筛选后，「查看全部」变为「查看差异」。[中央差异视图](../../apps/client/src/pages/chat/center-changes-tab.tsx)沿用打开时的分类和搜索词，只统计当前分组。可以单独切换分类或移除搜索词，增删行数、文件导航、折叠全部和导读进度都会随可见文件更新。再次从右栏打开同一组时，复用标签并采用右栏这次的筛选条件。

用 `pnpm test:client test/workspace-tree.test.ts test/workspace-changes.test.tsx` 检查[路径分类](../../apps/client/test/workspace-tree.test.ts)和[筛选交互](../../apps/client/test/workspace-changes.test.tsx)。

本机和支持聚合查询的 SSH 守护进程在检出目录所在机器上读取 Git 和新文件。旧守护进程由[主机](../../apps/host/src/tasks/workspace-git.ts)分次请求 Git 命令。新文件只传回按原始路径分隔的行数，另查询遗漏路径的文件名以区分空文件和二进制文件。两条路径共用 [reposcan 的状态、分支比较和差异解析](../../packages/reposcan/src/workspace-ops.ts)，用同一组行数和行长上限截断，见[工作区兼容性测试](../../apps/host/test/task-workspace-fast.test.ts)。

点文件直接在中央查看当前比较基准下的差异，按 F7 或 Shift+F7 在改动间移动。宽面板可切换并排显示，窄面板用统一视图。长行可以横向滚动，也可以点「换行」显示全文。相邻的删除行与新增行会标出改动的词。连续六行以上未改动时，可点「折叠上下文」，再点隐藏行数展开该段。点分组上的「查看全部」或「查看差异」会在中央打开该分组的变更总览标签，按瀑布流同页展示筛选范围内各文件的差异，支持按文件折叠、顶部文件快跳、宽屏默认并排/统一视图切换以及跳转到文件编辑或单文件差异批注。未提供中央标签的布局仍沿用右栏查看，其中 2 至 12 个文件的分组可用顶部标签切换，较大的分组使用上一个和下一个文件按钮。

差异里的改动已经写入工作区。代码正文可直接拖选复制（不含行号与增删符号）；点行号栏（在支持行内批注的任务差异视图中改由工具栏文件按钮进入）可跳到文件编辑，点「差异」返回之前的改动。用「保存」或桌面的 Cmd/Ctrl+S 写入磁盘并刷新差异。

## 和远端分支比较

「更改」页签顶部的「比较分支」选一个远端分支，[主机](../../apps/host/src/tasks/workspace-comparison.ts)、[工作区比较](../../packages/reposcan/src/workspace-comparison.ts)与[远端工作区服务](../../packages/reposcan/src/workspace-ops.ts)共用由 [Blood](../../native/core/comparison.blood) 实现的远端引用解析、`selectAutomaticComparisonTarget`、`classifyComparisonDecision` 与比较范围判定（HEAD/共同祖先/拉取远端选择），[工作树基线解析](../../packages/reposcan/src/worktree-base.ts)与[忽略文件筛选](../../packages/reposcan/src/ignored-files.ts)亦共用同一模块执行多斜杠远端切分、默认/回退候选、分支祖先关系分类及忽略文件批量过滤与风险排序（见[比较规则测试](../../packages/reposcan/test/workspace-comparison-rules.test.ts)）。显式指定的 Git 基线分支优先，其次用项目配置的默认分支。即使基线名与任务前缀重合（如 `release/stable` 和 `release`），也保留显式选择。`#N` 依赖和历史 `yuki/task-N` 引用继续按项目规则选择比较目标，改前缀不会把依赖变成显式比较基线。没有该分支的远端跟踪引用时提示刷新。没有配置时按远端 `HEAD`、`main`、`master` 等候选项选择。Git 项目只在该机绑定的远端自动选择，本地项目优先使用 `origin`。用选中分支的远端跟踪快照和 HEAD 比，并返回 `ahead` / `behind` 提交计数。常态下同行右侧仅以紧凑的 `↑N ↓M` 展示领先/落后提交数，不再在下方展示本地快照 OID 或常态比较结论长句；仅在手动点「刷新远端」失败时提示「刷新失败 · 远端状态未知」（已读到的改动留着），或在存在阻断对比的异常状态（远端引用不可用、尚无 HEAD 提交、找不到共同祖先、共同祖先不止一个、无法比较分支）时在下方给出简短提示。分支比较只有手动点「刷新远端」才访问网络。

工作区面板在「文件」页签头部保留紧凑的手动刷新按钮，并继续随面板打开、切回前台（`lifecycle() === "active"`）、重连恢复、智能体运行或工具步骤结束、保存文件、提交与刷新远端自动刷新。

「更改」页签顶部展示清爽的分支行（分支名 + 右侧 PR 标识与折叠式更改筛选搜索图标按钮；多仓模式搜索图标位于面板顶部工具位，点击按需展开/收起搜索框，不再单独占行显示「所有更改」汇总行）。当主机声明 `taskWorkspace.pullRequest` 时，客户端在打开「更改」页签后通过独立无序的 `taskWorkspace.pullRequest` 异步查询当前分支关联的只读 PR/MR（本机直接执行、SSH 远端经守护进程 `workspace.pullRequest` 执行，主机按 `(machineId, path, remoteName, canonicalKey, branch)` 合并并发查询，命中缓存 60 秒，空结果缓存 15 秒，较早的查询不能覆盖刷新结果，缺失 CLI/认证失败/超时/旧远端守护进程均静默降级为 `null`，不阻塞 `taskWorkspace.status` 或 `tree`）：有 PR 时在分支行右侧展示外部链接标识，并用不同图标与状态色区分未合入（Open 为绿色 `gitPullRequest`、Draft 为中性 `gitPullRequest`）与已合入（Merged 为紫色 `gitMerge`）；无 PR 时不占位。徽章查询按检出绑定的远端指定仓库，核对返回链接与源分支并排除 fork 的同名分支；同域名仓库改名或迁移时经 `gh repo view` 确认并缓存规范仓库后再匹配，未确认或跨域名链接仍拒绝。

客户端按主机、工作区目标和当前检出分支分别保存 PR 结果。分支名更新时，上一分支的徽章与链接立即消失。新分支查询失败、当前检出没有分支名或主机未声明查询能力时隐藏徽章，改动列表仍可使用。

主机声明 `taskWorkspace.pullRequestDetails` 且所选目录有 Git 分支时，右栏在「更改」旁显示[「检查」页签](../../apps/client/src/pages/chat/workspace-checks.tsx)。打开时单独查询该目录当前分支的 PR/MR，展示合并状态、失败优先的检查列表与评论。点击编号、检查链接和评论打开托管平台，合并也在平台上确认。发现冲突或失败检查后，页签保留提示，直到切换分支或刷新后问题消失。

- [刷新](../../apps/client/src/pages/chat/workspace-checks-state.ts)只在前台显示「检查」时进行，未合入的 PR 每分钟更新一次。手动刷新直接查所选目录的 PR。主机在查询前后两次核对分支。分支变化时丢弃旧详情，只重读所选目录的状态。切换目录或离开页面后丢弃迟到的回执。没有关联 PR 与读取失败分别提示，刷新失败时保留上次的详情并标明已过期。
- [主机](../../apps/host/src/tasks/task-workspace.ts)按任务或聊天绑定解析目录。本机与 SSH 守护进程的 `workspace.pullRequestDetails` 共用 [workspacePullRequestDetails](../../packages/reposcan/src/hosted-review.ts)，复用徽章的仓库匹配规则，并在取详情时再次核对仓库、编号和源分支。检查和评论来自所在机器的 `gh` 或 `glab`。面板最多展示 100 项检查、30 条评论和评审摘要。完整日志和行内批注在托管平台查看。GitLab 显示可用的流水线摘要，缺少的详情可到平台查看。旧守护进程仍可显示原有徽章。
- [比对](../../packages/reposcan/src/hosted-review-details.ts)只使用平台返回的两端提交，不拉取分支。对于打开中的 GitHub PR，另用一次只读的 `gh api` 请求核对目标分支当前指向的提交。目标无法确认、历史不全或缺少提交时省略落后数和冲突文件。有冲突时在隔离的临时裸仓库中运行 `git merge-tree`，不调用检出的自定义合并驱动，不改原仓库。相同目录、两端提交和冲突状态复用上次成功的比对，最多展示 100 个冲突文件。
- 「解决」「修复」只在主机声明 `conversations.send` 且对应会话可编辑时出现。它们把 PR 链接和最多 10 个冲突文件或失败检查名称[追加到聊天草稿](../../apps/client/src/pages/chat/workspace-review-draft.ts)，保留已有内容和附件，等用户确认发送。

验证用 `pnpm exec vitest run packages/reposcan/test/hosted-review.test.ts packages/reposcan/test/hosted-review-details.test.ts packages/reposcan/test/workspace-shared.test.ts apps/host/test/task-workspace-fast.test.ts apps/host/test/ssh-agents-worktrees.test.ts` 和 `pnpm --filter @yuki/client test test/task-workspace.test.tsx test/workspace-checks.test.tsx test/workspace-review-draft.test.tsx`。

共同祖先不止一个时（两个分支各自合入过对方较早的提交）不比较，页面写「共同祖先不止一个 · 无法确认是否合入」：没有唯一的比较起点，随便挑一个会得出错的结论。契约里这是 `state: "error"` 加 `cause: "crossed"`，不是新的状态值：客户端遇到不认识的状态会整块画不出来，旧客户端照旧显示「无法比较分支」。git 或机器出错时也写「无法比较分支」，原因记在主机日志里。

### 检出机器上的 Git 状态与差异

[Blood](../../native/core/git.blood) 批量解析 Git 的 NUL 分隔记录，选择需要读取的新文件，按旧路径取删除行数、按新路径取增加行数，并批量统计清理前 `git status --porcelain` 的暂存/未暂存/未跟踪计数。缺少新文件计数、计数被截断或列表超限时，汇总标记为不完整。分支比较按顺序对齐 raw 和 numstat，改名占用两个路径字段。二进制文件保留 -1，汇总不加负数。[宿主](../../packages/reposcan/src/workspace-status.ts) 检查路径和文件类型并分块读取，Blood 检查前 8192 字节的 NUL，计数到 2000 行或 4 MiB，超出才标记不完整。见[边界测试](../../packages/reposcan/test/native-git.test.ts)和[真实仓库测试](../../packages/reposcan/test/workspace-summary.test.ts)。

[差异解析](../../native/core/diff.blood) 用同一套规则读取工作区和 PR 的统一差异。PR 接口可省略 Git 文件头，文件身份仍取平台字段。Blood 按截取后的 UTF-16 正文计算 JSON 转义和 UTF-8 字节数，宿主提供对象实际序列化后的大小，Blood 计入结构和分隔符成本。超过 1792 KiB 单文件预算时只保留完整行并重算增删数。工作区批量从首项开始扣除转义后的键、值和分隔符，PR 另用其契约上限。见[特殊路径与预算测试](../../packages/reposcan/test/native-diff.test.ts)及[远端帧测试](../../apps/remote/test/workspace-ops.test.ts)。

## 读不出来的时候

路径上确实没有东西（文件不在，或路径上的某一层不是目录）才说「文件已删除或不存在」。文件在、读不出来（权限不够、磁盘出错）说「无法读写文件，请检查权限和磁盘空间」，系统的原话记在主机日志里。没有整份快照能力的机器走[旧的读法](../../apps/host/src/tasks/workspace-files.ts)，两种读法在这件事上说同一句话。

## 按行批注并发给执行者

在任务工作区的差异视图（统一、并排与窄屏面板均可用）中，点行号栏或工具栏「添加批注」可选中新增、删除或上下文行，再点「多选行」可在同一改动块内扩展行范围；代码正文保留为纯文本拖选复制，需要编辑文件时点工具栏文件按钮跳到编辑器。

批注栏默认只附带选中行前后的必要上下文，在可编辑预览中列出多仓库或目录标识、相对路径、修改前后侧、行号与比较基准（未提交的 `HEAD` 到工作区，或已提交分支对比快照），不会覆盖任务聊天输入框里的未发草稿。确认「发送批注」后，客户端重新读取所选仓库的状态和文件差异，核对选区上下文、比较基准和当前执行者。即使选中行没变，未提交批注所依据的 HEAD 变更也需要重新选行。核对通过后，消息沿用任务执行会话的 `conversations.send` 投递给当前执行者（执行者忙碌时可选插话或排队）；点「取消」或按 Esc 不发送。切换任务互不串发；若底层差异或比较基准变动、任务归档、状态不可执行或没有可用执行者，界面会保留已写内容并提示原因，网络失败后重试复用同一客户端消息 ID 避免重复投递。

## 独立二视角代码审查

「审阅改动」复用「查看全部」的[变更总览标签页](../../apps/client/src/pages/chat/center-changes-tab.tsx)。只点「查看全部」可以直接读差异，点顶栏的「代码审查」也会进入同一份[原位导览](../../apps/client/src/pages/chat/workspace-review-guide.tsx)。等待审查或审查失败时仍可读代码。打开导览不会创建 PR、修改代码或发送消息。

主机在[同一次只读审查](../../apps/host/src/plugins/code-review/analyzer.ts)里生成摘要、阅读顺序、各文件的核对提示和建议。[读取导览](../../apps/host/src/plugins/code-review/guide.ts)时只接受本次差异里的路径，每份文件只出现一次。没有提示的文件保留在列表中。旧报告和静态分析结果可以直接按文件顺序读。审查不完整时会提示覆盖范围。切到「文件」即可按原顺序浏览和筛选。

点「标为已读并继续」跳到下一份未读文件，也能撤销已读。切回任务后点「继续审阅」会回到同一标签页。进度按目录和比较范围分别保存在打开的标签页里。后台刷新只重新核对差异。文件内容或比较基准变化后，导览撤下旧提示和进度，用户可以手动重试。

启用内置宿主插件 `yuki.code-review`（[code-review/index.ts](../../apps/host/src/plugins/code-review/index.ts)）后，任务「审核中」横幅（[task-chat-layout.tsx](../../apps/client/src/pages/tasks/task-chat-layout.tsx)）、「查看全部」顶栏（[center-changes-tab.tsx](../../apps/client/src/pages/chat/center-changes-tab.tsx)）、单文件 Diff 工具栏（[workspace-diff.tsx](../../apps/client/src/pages/chat/workspace-diff.tsx)）、`Cmd/Ctrl+K` 与 `/review` 均可触发独立只读审查（自动读取工作区 `AGENTS.md` / `docs/code-standards.md` / `LESSONS.md`，优先选用异构模型并在独立 `conversationId: null` 只读会话中运行，不污染主 Worker 上下文）。审查结果按 `(taskId, directoryId, baseRef, headSha)` 保存在独立的 SQLite 数据库中。

在变更总览和单文件 Diff 中，[建议卡](../../apps/client/src/plugins/review-finding-card.tsx)紧跟对应的代码行。勾选建议后，变更总览顶栏或单文件 Diff 的发送栏才会显示发送按钮。点击发送时，客户端[复检工作区 HEAD 和每个文件的实时差异](../../apps/client/src/plugins/code-review.ts)，再通过 `conversations.send` 把勾选的建议发给当前执行者。停用插件或连接旧主机时自动退回原有差异与瀑布流体验。

[审查](../../apps/host/src/plugins/diff-reports.ts)按实际差异区分工作区版本。改动行数相同也会刷新报告。工作区包含二进制或截断的差异时不复用旧报告。已提交的差异按合并基点和 HEAD 区分。单文件复审只替换该文件的结论。单文件报告、截断的审查和覆盖范围不明的旧报告都不能用于全量缓存。见[复盘 069](../../postmortem/069-incomplete-review-cache.md)。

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
- **伪终端从哪来**。[主机终端](../../apps/host/src/terminal/pty.ts) 使用随平台分发的 @lydell/node-pty 调用 forkpty 或 ConPTY。[Blood](../../native/core/pty.blood) 校验尺寸并处理关闭和退出。Windows 上[选择终端程序](../../apps/host/src/terminal/shell.ts)时依次检查 YUKI_TERMINAL_SHELL、ComSpec 和系统目录下的 cmd.exe，只传递允许的交互式环境变量。Unix 上关闭时按终端会话筛选后台任务，升级信号前复核启动时间。
- **SSH 复用已有配置**。路由、身份文件、主机密钥校验（`known_hosts`、`accept-new`）和保持连接的 control socket 都取自现有的 [`SshHosts.terminal`](../../apps/host/src/ssh/hosts.ts)；密码等提示在终端里直接回答，不经过页面的 askpass。

验证：`pnpm exec vitest run apps/host/test/terminal.test.ts apps/host/test/terminal-manager.test.ts apps/host/test/terminal-ssh.test.ts apps/host/test/terminal-wire.test.ts`。其中 `terminal-ssh.test.ts` 起一台临时回环 sshd（临时密钥、隔离目录、不碰系统服务和用户 SSH 配置）做真实 SSH 验证；缺少 `sshd`、`ssh` 或 PTY 绑定时跳过对应用例。客户端纯函数见 `pnpm --filter @yuki/client test test/terminal-session.test.ts`。

### 与 Paseo 的对照（调研自本机检出 /data/zzy/hahaha/paseo，2026-12-20）

Paseo 的终端（`packages/server/src/terminal/`）走的是另一条路线，本实现按 Setsuna 的约束取舍如下：

- **采纳**：客户端 resize 100 毫秒防抖（拖动面板边缘不洪泛连线）；会话按绑定隔离、输出带序号去重、断线重附着回放——这些与 Paseo 的做法同构。
- **SSH 终端**。本机 PTY 启动 ssh -tt，复用 SSH 配置与主机密钥校验，远端无需安装 PTY 包。此连接断开后不保证终端进程继续运行。
- **暂不采纳，记在此处**：服务端 headless xterm 生成 ANSI 快照回放（本实现用 64K 字符尾部 + `end` 偏移，更轻）；resize 的「当前尺寸所有者」校验（需要把 socket 身份穿过操作层，改动面大）；单观看者积压超限只断该观看者（连线层的背压是全目标既有缺口，不在本次范围）。

## 中央标签栏与任务自由聊天

任务默认只显示主对话。标题栏显示编号和标题，点标题可查看执行者、完整分支和任务信息，手机的归档操作也在这里。未读计数打开任务和聊天列表。「＋」留在标题栏。桌面窗口变窄时，工作区右栏让出标题栏操作所需的宽度，保留记住的宽度设置。非停靠的任务页有可用工作区时，[新建菜单](../../apps/client/src/pages/chat/center-add-menu.tsx)按当前选中的绑定和主机声明的操作展示入口：仅支持终端时直接显示单步新建终端按钮，支持任务自由聊天时在「＋」菜单中列出「终端」和「自由聊天」，并直接从 `host.conversations()` 列出该任务已关闭的自由聊天（不再额外轮询 `sessionList`）。两项都不可用时隐藏入口。打开其他内容后才显示[中央标签栏](../../apps/client/src/pages/chat/center-tab-bar.tsx)，点最左边的气泡回到任务对话。键盘聚焦标签后可用左右方向键切换，Home 回到第一个标签。关闭最后一个附加标签后收起整行。桌面点击主会话或任务自由聊天标签时，键盘交给当前可写的输入框。有待答问题或待审提案时保留卡片的按键。方向键切换时焦点留在标签栏。

- **打开文件与查看全部**。单击「更改」的一行打开单文件差异，点分组上的「查看全部」或「查看差异」在[中央变更总览标签](../../apps/client/src/pages/chat/center-changes-tab.tsx)中以瀑布流展示该分组内符合当前筛选条件的文件差异，单击「文件」树中的文件打开正文，键盘聚焦后按 Enter 也可以打开。目录只展开或收起。右栏保留列表。未提供中央标签的布局仍可在面板中查看文件。同一工作区同一路径复用一个文件标签，同一工作区的未提交/已提交分组各自复用一个变更总览标签。标签按主机和任务或聊天分别保存在[中央标签状态](../../apps/client/src/pages/chat/center-tabs-state.ts)中。
- **文件与文件更改**：[中央文件标签](../../apps/client/src/pages/chat/center-file-tab.tsx)直接复用 `createWorkspaceState`、`WorkspaceDiff` 和 `WorkspaceEditor`，与右栏共享同一份状态快照缓存、内存草稿、差异/文件读取缓存、滚动位置、外部修改冲突比对、行内批注和升级草稿保护，并可在标签内直接切「差异」/「文件」；右栏「文件」页签采用虚拟化列表渲染展开的可见行，另维护同构的有界 LRU 目录树快照与目录展开态缓存（切回首屏即画并按 SWR 静默刷新）。打开单文件或「查看全部」直接复用已缓存的工作区状态发起读取，不再阻塞等待一轮新的 `taskWorkspace.status`；主机支持 `taskWorkspace.diffBatch` 时「查看全部」按批（每批最多 16 个文件、受帧上限约束）一次性拉取差异，旧主机自动回落到并发单文件 `taskWorkspace.diff`。只读工作区操作（`status`、`diff`、`diffBatch`、`file`、`tree`）均以 `unordered` 注册，避免慢 SSH 读取在单条连接上阻塞其他操作；悬停或聚焦改动/文件行时会按需低并发预热内存缓存。
- **只读子智能体标签**：主机声明 `sessions.nativeChildDetail` 时，从左侧边栏未完成任务的 L2 子智能体项或任务页「子智能体」列表（含任务进入 `done`、`cancelled`、`archived` 只读态后的底部轻量入口 `ReadOnlySubagentsBar`）点击任意原生子智能体，可在中央标签栏按 `(sessionId, childKey)` 去重打开纯只读页签（[CenterSubagentTabView](../../apps/client/src/pages/chat/center-subagent-tab.tsx)）。同名并发项自动附加 `#1`、`#2` 序号消歧；`CenterTabBody` 以 `display: "none"` 保持滚动位置与折叠态；内部将 `NativeChildDetail` 按 `round` 与 `steps` 投影为标准只读 `MessageView[]`（复用 `data.process` / `data.activity` 折叠工具卡片、Markdown、代码复制与工作区文件链接跳转）并接入统一 `ConversationTimeline` + `Message`（`readOnly`、无输入框与停止按钮，顶部保留只读来源/截断提示条），关闭仅移除视图并退订明细流，不中断后台执行且可随时重开。仅上报摘要或不转发结束事件的运行时（如 Mistral Vibe）以及重连截断/日志缺口均在页签内显式提示。
- **关闭标签**。点标签上的 × 关闭该项。Mac 上按 ⌘W 关闭当前文件、差异、终端或只读子智能体页签，焦点在编辑器和终端里也生效。主对话和任务自由聊天不使用这个标签快捷键。关闭有未保存修改的文件或差异时，可以取消或放弃修改。最后一个附加标签关闭后回到主对话。浏览器可能会保留 ⌘W 并关闭网页，请用标签上的 ×。
- **结束终端**。关闭[中央终端标签](../../apps/client/src/pages/chat/center-terminal-tab.tsx)会直接结束其中的程序，不再确认。Ctrl+W 仍交给终端。标签栏按该标签的工作区绑定和当前 `terminalId` 调用 [`taskWorkspace.terminalClose`](../../apps/host/src/tasks/terminal.ts)，同一终端关闭期间不重复请求。主机移除该终端后无法再连接，进程退出可能稍晚。已退出的终端可直接移除，重新打开会使用新 ID。结束失败时保留标签并显示提示，可再次点 ×。

### 任务自由聊天与首发落库

[任务页](../../apps/client/src/pages/tasks/task-detail.tsx)让会话按需读取提问所属的任务 ID。新建自由聊天时，即使主机先刷新同一任务再返回草稿，[新建菜单](../../apps/client/src/pages/chat/center-add-menu.tsx)也要保留本次请求并打开标签。切换到别的任务时仍会清理迟到的草稿。见[中心标签回归](../../apps/client/test/center-tabs.test.tsx)。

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
