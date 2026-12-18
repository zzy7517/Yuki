# Yuki 中英文排版对照

同一份登录检查样例，左侧看收件箱、项目和会话标题，中间看英文单词、数字、全角标点与行内路径，右侧看 diff 从两位数到三位数的对齐。以下为 Linux Chromium 中运行的客户端 Web 组件，数据由 `inbox-sidebar`、`task-workspace` 和 `conversation-layout` 测试样例组合提供。改前基于 Setsuna `aed8c5b`。

**桌面改前** · 1440 × 800

![界面和代码都用 JetBrains Mono](desktop-before.png)

**桌面改后** · 1440 × 800

![界面和正文改用 Geist，代码和 diff 保持等宽](desktop-after.png)

| 375 × 812 改前                                  | 375 × 812 改后                                   |
| ----------------------------------------------- | ------------------------------------------------ |
| ![窄屏原有换行和省略的分支名](phone-before.png) | ![窄屏新换行和完整的示例分支名](phone-after.png) |

| 其他桌面外观 | 改前                     | 改后                    |
| ------------ | ------------------------ | ----------------------- |
| 黑白深色     | [原图](dark-before.png)  | [原图](dark-after.png)  |
| Windows XP   | [原图](xp-before.png)    | [原图](xp-after.png)    |
| Windows 98   | [原图](win98-before.png) | [原图](win98-after.png) |

## 为什么这样选

主线把 `systemFont` 直接指向 `monospaceFont`。英文在整句中占固定宽度，单词之间的空格偏宽，500 字重也没有对应的字体文件。分开后，侧栏「Design review 设计评审」在同一字号下由约 164 px 缩到 139 px。聊天仍用 Yuki 的正文行高，桌面 14/24、手机 15/26，给汉字和标点留出空间。界面和聊天共用 Geist，和外观页已有的两项设置一致。字体文件已在仓库中，这次重新加载三个静态字重，Web 包增加 138,052 字节字体资源。

[完整字体顺序见设计规范第 4 节](../../DESIGN.md#4-字体和分工)。`apps/client/src/components/theme.ts` 统一定义字体栈，`ui/text.tsx`、`components/text.tsx`、`components/eta-editor/look.ts` 和 `components/eta-editor/plugins/rich-text.ts` 分别供标签、Markdown、富文本编辑和显示使用。代码块桌面 13/22、手机 14/24。Yuki 没有 Orca 的独立终端，命令输入输出走 `pages/chat/run/tool-code.tsx`。工作区文件编辑和 diff 各自使用等宽栈。变更列表的文件名、目录和任务栏的分支名也明确选用等宽，手机任务栏间距由 8 px 收到 4 px。

## Orca 源码对照

只读核对本机 Orca `0c6ca164818`。下列路径以 Orca 的 `src/` 为根，渲染端以 `renderer/src/` 为根。

- **界面**。渲染端 `assets/main.css` 注册 Geist 可变字体（100–900，swap），另将 Nerd Font 符号限制在私用区。`app-shell/appearance/use-document-appearance.ts` 和 `app-font-family.ts` 把用户选择写进 CSS 变量，后接 Geist、Apple 系统字体、Segoe UI、sans-serif。侧栏的 `components/sidebar/SidebarSectionHeader.tsx` 用 text-xs 和 semibold。
- **聊天**。`shared/native-chat/settings/native-chat-appearance-settings.ts` 与渲染端 `components/native-chat/appearance/native-chat-appearance-style.ts`、同目录 CSS 分配正文和代码字体。默认界面下，聊天正文先选系统无衬线，默认 13/20，代码 12 px。可单独指定聊天字体、字号和正文行高，换过界面字体时也可继承。代码通常跟编辑器，Windows 在 monospace 前加入微软雅黑等东亚字体。匹配终端模式下正文和代码都跟终端。
- **编辑器与 diff**。`shared/editor/editor-typography.ts` 和 `editor-font-zoom.ts` 优先用编辑器设置，字体和基础字号未填时跟随终端。常规字重默认 normal，行高默认自动，diff 在缩放前减 0.5 px。Monaco 自补后备字体，DOM 片段用显式字体栈。
- **终端**。`shared/settings/default-global-settings.ts`、`shared/terminal/appearance/terminal-platform-defaults.ts` 和 `terminal-fonts.ts` 定义默认值。macOS 用 SF Mono，Windows 用 Cascadia Mono，Linux 用 DejaVu Sans Mono。字号 14，行高系数 1，常规字重 500（Windows 400），粗体 700。渲染端 `components/terminal-pane/appearance/terminal-appearance.ts` 把偏好和面板字号应用到 xterm。`shared/styles/monospace-font-family.ts` 追加跨平台等宽字体、符号字体和 monospace。

## 验证与边界

- 在 1440 × 800 和 375 × 812 下检查浅色、深色、XP、98，另在 820 × 920 检查平板布局。三种宽度都检查了中、英文界面。样例中 `1001` 与 `8888` 起点相同，宽度均为 32 px，diff 新行号 99 与 101 右边缘一致。窄屏能完整显示 `yuki/task-114`，更长的名称仍按单行省略规则处理。
- Chromium 实际绘制了 Geist 的三个字重，路径和代码使用 JetBrains Mono，中文使用测试环境的 Noto Sans SC，✅ 使用 Noto Color Emoji。后两项依赖系统。汉字字宽由后备字体决定，不能假设一个汉字刚好占两个拉丁字符。
- 用 DejaVu Sans 和 Noto Sans Mono 验证两项自定义偏好，工作区编辑器也随等宽设置切换。实测 Web 端的 nsh 还会在编辑框字体栈末尾补上系统后备字体。两项都填不存在的字体名时，桌面截图与默认设置逐字节相同。加载后清除网页字体，样例回退到 Noto Sans SC 和 Noto Sans Mono。若直接阻断打包的 woff2 请求，nsh 启动会失败，字体栈无法处理资源下载错误。
- 此 Linux 环境未安装 Tahoma 或 MS Sans Serif，经典皮肤截图展示缺少首选字体时的效果。未在 Windows、macOS、原生移动端或自定义皮肤上实测。
