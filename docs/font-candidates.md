# 界面字体候选调研

> **决定（2026-12-01）：界面文字改用 Geist，JetBrains Mono 只留给机器给出的文字。** 人读的文字（消息、标题、标签）用 Geist，带 Regular、Medium、SemiBold 三个面，共 138 KB；代码、路径、分支、哈希、快捷键用 JetBrains Mono。原因有两个：整站等宽时，中文的每一句都是两种字体拼起来的（拉丁等宽、汉字是系统黑体），行里的节奏不齐；等宽只带了 Regular 和 Bold 两个字重，页面分不出层次。两个字体都是 SIL OFL 1.1，许可见 [README 的「许可与致谢」](../README.md#许可与致谢)，字体栈在 `apps/client/src/components/theme.ts`（`systemFont` 和 `monospaceFont` 各一处）。下面 11-29 的决定和 11-28 的调研是在「界面用哪个等宽字体」的前提下做的，候选都是等宽字体。
>
> **决定（2026-11-29）：选定 JetBrains Mono，只带 Regular 和 Bold，中文交给系统字体。** 已照下文「选定之后怎么换」换上：v2.304 发行包里的两个 woff2 和许可全文在 `apps/client/assets/`，字体许可见 [README 的「许可与致谢」](../README.md#许可与致谢)。实测首屏从 2.93 MB 到 3.12 MB（多 187 KB），拉丁文字和 600 字重都落在 JetBrains Mono 上，中文仍是系统字体。
>
> 下面是 2026-11-28 的调研记录，原样保留。其中「客户端现在不带字体文件」「换字体排在第二期之后」说的是当时的情况。

2026-11-28 的调研记录。客户端现在不带字体文件，界面用系统字体（见 README 的「界面字体」）。本文记下换字体之前要知道的事：有哪些候选、各自多大、许可能不能带、nsh 怎么处理字体栈，以及选定之后怎么换。**换字体排在第二期之后**，届时在这里选一个照着做。

## 结论

- **首选：JetBrains Mono，只带 Regular 和 Bold，中文交给系统字体。** 两个字重共 187 KB，8 Mbps 下首屏多 0.19 秒；SIL OFL 1.1，没有保留名；nsh 在各端都会把缺的字形回落到系统字体。
- **备选：更纱黑体等宽（Sarasa Mono SC），裁到常用字。** 想要中英文是同一个家族、各端长得一样时它最省：两个字重 1.18 MB，首屏多 1.2 秒。
- **不想要 `=>`、`!=` 被连成一个字形**：选 Geist Mono（102 KB，没有连字）。

## 候选范围

| 类别                       | 候选                                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 只带拉丁，中文交给系统字体 | Cascadia Code（2407.24，微软）、JetBrains Mono（2.304）、Geist Mono（1.9.2，Vercel）                                                  |
| 中英文一体的单一家族       | Maple Mono CN（7.900）、Noto Sans Mono CJK SC（2.004）、更纱黑体等宽 Sarasa Mono SC（1.0.44）、霞鹜文楷等宽 LXGW WenKai Mono（1.530） |
| 排除                       | 阿里巴巴普惠体、MiSans、HarmonyOS Sans、OPPO Sans 等厂商字体：不是 OFL，许可不允许随应用再分发                                        |

客户端只用两个字重：Regular 400，以及 600（用 Bold 画），见 `apps/client/src/components/tokens.ts` 的 `weight`。所以每个候选只看 Regular 和 Bold。

## 体积

woff2，去掉 hinting。首屏基数是不带字体时的 2.92 MB；nsh 的打包产物里字体是单独下发的 woff2，不再压缩，所以增量就是字节数。8 Mbps 下每 1 MB 约 1 秒。

**只带拉丁**（发行包里的 woff2，原样）：

| 候选           | Regular | Bold   | 合计   | 首屏增量 | 8 Mbps 下多等 |
| -------------- | ------- | ------ | ------ | -------- | ------------- |
| Cascadia Code  | 152 KB  | 155 KB | 307 KB | +10.5%   | 0.31 秒       |
| JetBrains Mono | 92 KB   | 95 KB  | 187 KB | +6.4%    | 0.19 秒       |
| Geist Mono     | 50 KB   | 52 KB  | 102 KB | +3.5%    | 0.10 秒       |

**中英文一体**（Regular + Bold；霞鹜文楷没有 Bold，用 Regular + Medium）：

| 候选                        | 裁到常用字 | 裁到国标 | 整文件转 woff2（对照） |
| --------------------------- | ---------- | -------- | ---------------------- |
| 更纱黑体等宽 Sarasa Mono SC | 1.18 MB    | 2.04 MB  | 5.36 / 5.51 MB         |
| 霞鹜文楷等宽                | 1.90 MB    | 3.29 MB  | 8.02 / 9.09 MB         |
| Maple Mono CN               | 1.94 MB    | 3.44 MB  | 5.36 / 5.47 MB         |
| Noto Sans Mono CJK SC       | 2.26 MB    | 4.03 MB  | 8.86 / 9.21 MB         |

- **常用字**：界面符号加 GB2312 一级字 3755 个，共 5706 个码位。**国标**：再加二级字 3008 个，共 8714 个。常用字以外的字回落到系统字体，同一句话里可能混两种字形。
- 去掉 hinting 几乎不减体积：Maple 和更纱的发行包本来就是 Unhinted，Noto 是不带 hint 的 CFF。
- 丢掉应用用不上的样式特性，或对 Noto 做 desubroutinize，只省 0.04%–5%。
- 可变字体（只在网页端有效）：Cascadia Code 一个文件覆盖 200–700，219 KB；Geist Mono 一个文件覆盖 100–900，71 KB。

## 许可

全部从许可文本本身读出，七个都是 SIL OFL 1.1。按 OFL 的说明，去掉任何字形都算修改（Modified Version）；字体有保留名时，修改后的版本不能再叫这个名字。随每份拷贝都要带上版权声明和许可全文。

| 候选                  | 保留名                            | 原样分发 | 裁子集或转码后                                             | 许可全文在哪                                        |
| --------------------- | --------------------------------- | -------- | ---------------------------------------------------------- | --------------------------------------------------- |
| JetBrains Mono        | 无                                | 可沿用名 | 可沿用原名                                                 | 发行包根目录的 `OFL.txt`                            |
| Geist Mono            | 无                                | 可沿用名 | 可沿用原名                                                 | 发行包里的 `geist-font/OFL.txt`                     |
| Maple Mono CN         | 无                                | 可沿用名 | 可沿用原名                                                 | 发行包根目录的 `LICENSE.txt`                        |
| Noto Sans Mono CJK SC | 无                                | 可沿用名 | 可沿用原名                                                 | 仓库 notofonts/noto-cjk 的 `LICENSE`（Sans 2.004）  |
| 更纱黑体等宽          | 只在 Adobe 那一部分：`Source`     | 可沿用名 | 名字里没有 Source，可沿用                                  | 仓库 be5invis/Sarasa-Gothic 的 `LICENSE`（v1.0.44） |
| Cascadia Code         | 有：`Cascadia Code`               | 可沿用名 | **必须改名**                                               | 仓库 microsoft/cascadia-code 的 `LICENSE`           |
| 霞鹜文楷等宽          | 有：霞鹜、霞鶩、落霞孤鹜、LXGW 等 | 可沿用名 | 附加许可只覆盖网页字体交付；打进原生安装包要改名或另取许可 | 仓库 lxgw/LxgwWenKai 的 `OFL.txt`（v1.530）         |

「霞鹜文楷的附加许可是否覆盖原生安装包」是解读，不是法律意见。字体留在 OFL 下，不影响应用自己的 Apache-2.0 许可。

## 字体本身

| 候选                  | nsh 登记用的家族名       | 发行的字重               | 连字（calt）       | 拉丁步进 | 中文字宽 |
| --------------------- | ------------------------ | ------------------------ | ------------------ | -------- | -------- |
| Cascadia Code         | Cascadia Code            | 200–700 静态，加斜体     | 有                 | 0.586 em | —        |
| JetBrains Mono        | JetBrains Mono           | 100–800，加斜体          | 有                 | 0.6 em   | —        |
| Geist Mono            | Geist Mono               | 100–900，加斜体          | 没有               | 0.6 em   | —        |
| Maple Mono CN         | Maple Mono CN            | 250–800，加斜体          | 有                 | 0.6 em   | 1.2 em   |
| Noto Sans Mono CJK SC | Noto Sans Mono CJK SC    | 只读了 400 和 700        | 特性在，符号对不连 | 0.5 em   | 1.0 em   |
| 更纱黑体等宽          | Sarasa Mono SC           | 300、400、700 等         | 有                 | 0.5 em   | 1.0 em   |
| 霞鹜文楷等宽          | **霞鶩文楷等寬**（繁体） | 300、400、500，没有 Bold | 不是代码连字       | 0.5 em   | 1.0 em   |

- nsh 取字体文件里的**第一条**家族名记录，所以霞鹜文楷登记成繁体名。
- 连字在裁剪后仍在：Maple、更纱的常用字子集里 `=>`、`!=` 照样连。
- 界面的 600 落在哪个面：带 Bold 的候选都是 Bold，没有合成加粗；霞鹜文楷是 Medium 加合成加粗。只带拉丁时中文由系统字体按 600 取，例如苹果平台取苹方的 Semibold，和拉丁的 Bold 粗细略有差别。

## nsh 的行为（0.9.0）

以下出自 longbridge/nsh 在该版本的源码和文档 https://nsh.dev/docs/fonts。原生端的结论来自读源码，没有实机验证。

- **逗号分隔的字体栈各端都生效。** 文字用列表里平台有的第一个家族，该家族缺的字用下一个有它的家族。
  - 总说明：`crates/nsh-core/src/style.rs`；网页：`crates/nsh-platform-web/src/text/css.rs`，会原样转成 CSS 列表并在后面追加 nsh 自己的系统字体栈（含 PingFang SC、Noto Sans SC、Microsoft YaHei）；iOS 与 macOS：`nsh-platform-ios`、`nsh-platform-macos` 的 `text.rs`；Windows、Linux 同样是主字体加回落链。
  - Android 只取第一个有的家族：`nsh-platform-android` 的 `TextLayouts.java`。
- **缺的字形逐个回落到系统字体**，所以「只带拉丁加系统中文字体」可以跨端用。Android 上只有应用自己登记的字体才会成为自定义回落，中文来自系统通用回落，且要 Android 10 及以上。
- **连字能关了（0.9 起）。** `fontFeatureSettings` 收 CSS 的 OpenType 特性（`"calt"`、`"liga 0"` 之类），`fontVariant` 仍是 small caps 和数字样式。0.7.1 时没有它，只能选没有连字的字体，或裁剪时去掉 calt（算修改）。
- **可变字体只有网页端有效。** 网页按 wght 轴区间登记；原生端没有读变化轴的代码，按源码推断只用默认实例。
- **没有内置的切片办法。** 登记 font 时不带 unicode range；所有 `import` 的字体在任何文字被量之前全部读完，所以把字体切片不会推迟任何字节。
- **可行但没搭过原型的绕法**：首屏只 `import` 拉丁文件，首帧之后用 `registerFont("asset:/…")` 把中文字体登记成第二个家族，放进字体栈第二位（文档的「Registering a font while the app runs」）。代价是字体到达时文字会重排一次。
- 鸿蒙不在 longbridge/nsh 里，而是外部平台包 huacnlee/nsh-platform-harmonyos（`apps/client/harmonyos.nsh.lock` 锁定的提交）；它上面的逐字形回落没有验证。

## 选定之后怎么换

1. **只带拉丁的候选**：把发行包里的 `<家族>-Regular.woff2`、`<家族>-Bold.woff2` 和它的许可全文放进 `apps/client/assets/`。原样分发，不用改名。
2. **中英文一体的候选**：用 fontTools 裁到常用字或国标，转成 woff2，放进 `apps/client/assets/`，随附上游的许可全文。有保留名的要改名（见上面的许可一节）。
3. 在 `apps/client/src/components/theme.ts` 里 `import` 这两个文件。nsh 按文件里的家族名和字重登记；把该家族排到 `systemFont` 最前面。
4. 在 `scripts/vendor/` 里记下来源、版本和许可，更新 README「界面字体」那一段，重测一次首屏体积。

## 没解决的问题

- 原生端全部没有实测：本机没有 Xcode、Android SDK、鸿蒙工具链。
- 可变字体在原生端只用默认实例，是按源码推断。
- 常用字以外的字回落之后的混排观感，没有在真实聊天内容上量化。
- 「首帧之后用 `registerFont` 补中文字体」没有搭过原型。

## 测法

- 工具：fontTools 4.65.0（`pyftsubset` 的库接口）转 woff2，HarfBuzz 看连字，Chromium 逐像素比对这个字重落在哪个面。
- 字符集：界面符号 1951 个码位（ASCII、Latin-1、通用标点、箭头、数学、制表符、几何图形、CJK 标点、全角形式）；常用字和国标见上文。
- 体积是裁剪产物和发行包里 woff2 的实际字节数。
