# 项目页向 multica 借的这一轮：做了什么

取材自 multica（`packages/views/projects/*`、`packages/views/layout/collection-*`、
`packages/core/projects/config.ts`、`packages/ui/styles/tokens.css` 与 `docs/theming.md`）的
**设计**，不是代码：它是 Multica License，一行都没取。这里记的是 Yuki 自己的实现落在哪里，
以及哪些地方故意和它不一样。项目致谢见 [README 的「许可与致谢」](../README.md#许可与致谢)。

## 视觉层（`components/tokens.ts`、`components/theme.ts`）

| 改动     | 值                                                                                                                                                                                                                                                                                                                                           |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 顶栏高度 | `sizes.header` 40 → 48；`sectionHeader` 36 → 40                                                                                                                                                                                                                                                                                              |
| 中性色   | 由纯灰改为带一点冷调（`#f4f4f5` 一族）：`surface #f3f3f4`（外壳/安静的面）、`selected #ebebee`、`border #e4e4e7`、`strong #d4d4d8`、`muted #71717a`、`faint #a1a1aa`，暗色 `canvas #111113` / `surface #0c0c0e` / `border #ffffff0f`，于是「外壳最沉、页面最亮、卡片浮在上面」这一层关系成立（以前卡片 `#fafafa` 反而比页面 `#ffffff` 更灰） |
| 字号     | `caption 10 → 11`、`small 12 → 13`、`subtitle` 行高 22 → 24、`title 20 → 18`（手机前三档各 +1，和以前一样）                                                                                                                                                                                                                                  |
| 圆角     | 新增 `radius {sm 4, md 6, lg 8, xl 12, pill 999}`：**只给浮起来的东西**——卡片、看板列与卡、菜单、胶囊；行、按钮、输入仍是直角                                                                                                                                                                                                                |
| 阴影     | 新增 `shadow.card`（`0 1px 2px #0f172a0a`），白色卡片在白色页面上有一条边                                                                                                                                                                                                                                                                    |

## 列表页（`pages/projects/projects.tsx`）

- **范围就是标题**：`Header` 新增 `titleSlot`，标题位置放一个 `ActionMenu`，菜单里三档带计数。
- **一条 48px 的顶栏**：标题菜单 · 筛选（有筛选时染成 `blueFill`）· 搜索（有边框的输入组）·
  右侧 显示 / 排序 / 添加，都是图标按钮。
- **行 40px（tablet 48、手机不变 64）**：`[勾选] 名称(+机器胶囊、已归档) 路径 类型 任务 活动 [⋯]`，
  一列一个含义；路径在 tablet 折回名字下面；进度是 4px 的条 + `3/8`。
- **排序** 名称 / 最近活动 + 方向，点表头也能切；**分组** 不分组 / 类型 / 机器 / 进度，
  分组是一条 40px、`radius.lg`、`surface` 底的通栏带，带计数。
- **看板**：一列 264px、`radius.xl`、`surface` 底；卡是 `canvas` + 1px 边 + `shadow.card`，
  内容是名称、4px 进度条、类型 · 时间 · 机器，卡底一行是勾选与 `⋯`。看板没有「不分组」：
  那三样里挑一样，默认按机器。
- **勾选与批量条**：行首一个勾选框（`CheckControl`，与行的按压各是各的目标），选中的项目在
  页面底部浮出一条：`已选 N 个` · 清除 · 移除/恢复（`projects.update` 一次一个）；当主机声明
  `projects.delete` 且所选均为已归档项目时，同时提供「删除项目」入口并弹出 `ConfirmDialog`。
- **空态**照旧（图 + 一句 + 按钮），无匹配时按钮换成清除搜索 / 清除筛选 / 显示全部项目。

## 项目页（`pages/projects/project-detail.tsx`）

含 Git 目录的未归档项目在右栏或手机概述中显示[LayerFS 工作空间](layerfs-install.md)。直接显示执行机、状态和安装或停用操作，影响该机所有项目的新隔离任务，已有任务不变。技术检查默认折叠。入口由[主机能力](subsystems/client-capabilities.md)控制，见[项目页测试](../apps/client/test/project-detail.test.tsx)。

- **标题即菜单**：项目名 + 计数不再是标题文字，而是打开 重命名 / 移除（或恢复）的菜单；顶栏
  只剩它和返回。对已归档项目且主机支持 `projects.delete` 时，行菜单、详情页标题菜单和批量条
  额外提供「删除项目」入口，经确认框（明确说明仅在 Yuki 中逻辑隐藏、不删除本地目录或 Git
  文件且不可从列表恢复，默认聚焦取消）调用 `projects.delete`，删除后刷新列表并退回列表页。
- **宽屏是「任务 + 右栏」**（`railWidth = 320`）：页签只剩 任务 / 群组，右栏自上下是
  进度（6px 条 + `1/2` + 各状态的方块）、描述（给智能体看的那段，带保存/取消）、属性
  （类型 / 机器 / 最近活动，64 + 值，行高 32）、资源（`~/notes` 与绝对路径）。四块都能折起来，
  标题左边一个 chevron 转。
- **手机上没有右栏**：那四块就是「概述」页签，和以前一样占满宽度。
- 电话打开的页签是「概述」，宽屏直接开在「任务」。

## 故意不一样的地方

- multica 的项目有 status / priority / lead，用来分列、筛选、出徽章；Yuki 的项目是**机器上的
  一个目录**，没有这些字段，而后端这一轮不动。所以看板的三组是 机器 / 任务进度 / 类型，
  筛选是 类型 + 机器，行里没有状态胶囊（只有「已归档」）。
- 没有 pin、订阅、访问权限、开始/截止日期、行内改标题、拖拽改分组、五视图（表/泳道/甘特）、
  项目 emoji 图标：都要新字段或新的一层交互，等它们有用途再说。
- 进度是条不是环（环要多一个自绘图标，得到的信息一样）。
- 批量选择只在桌面与平板上：手机的行没有勾选，归档要从项目页里做。
- 数值 token（圆角阶梯 4/6/8/12、11/13 的字号、卡片阴影 `#0f172a0a`）取自 multica 的
  `packages/ui/styles/tokens.css`；那是设计值，不是代码，但记在这里，免得以后以为是自己定的。

## 可跨机器的 Git 项目界面

- **添加菜单（`pages/projects/add/add-project-menu.tsx`）**：主机声明 `projects.createGit` 时，首项为「新建 Git 项目…」（`git-project-dialog.tsx`，默认只填仓库地址与名称，默认分支与多仓放进折叠区），其余项保留为本地项目路径；浏览本地目录时提供可选勾选「保存 Git 仓库信息，允许在其他机器使用」。
- 本地项目的 [Git 目录菜单](../apps/client/src/pages/projects/directories.tsx)在主机声明 `projects.setDirectoryDefaultBranch` 时提供「配置默认分支」。复用[分支弹窗](../apps/client/src/pages/projects/git-branch-dialog.tsx)，手动输入分支名，清空并保存可恢复自动选择。普通文件夹、归档项目及旧主机隐藏入口。见[项目详情测试](../apps/client/test/project-detail.test.tsx)。
- **项目详情与机器管理（`pages/projects/git-project-sections.tsx`）**：Git 项目在右栏/手机概述展示「Git 仓库」与「机器与目录」，按机器查看在线状态、绑定路径、默认执行者与 LayerFS / Rust 加速设置；点击仓库菜单的「配置默认分支」打开 `git-branch-dialog.tsx`，主机声明 `projects.listRemoteBranches` 时自动拉取远端分支并支持实时检索、键盘上下选择、刷新重试与失败时手动输入/清空恢复默认；首次在未绑定机器使用时由 `git-checkout-dialog.tsx` 引导一键复用已有同源目录或经确认浅克隆。本地 Git 项目在属性区提供「转为 Git 项目」。
- **新建任务（`pages/tasks/new-task.tsx`）**：选中 Git 项目时展示「执行机器」与「执行者」联动选择；若所选机器未绑定目录，内联提示并打开目录准备弹窗。
