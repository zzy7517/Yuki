# Mac 应用和主机一起更新

使用步骤见 [README 的更新说明](../README.md#更新)。此页供制作、验证和托管发行包的人使用。仓库不提供默认更新站点或签名身份。首次启用需要给 Mac 安装一次带更新源的发行包，并让所连主机具备[双端更新能力](subsystems/client-capabilities.md#mac-双端更新)。

正式包在 `Yuki.app/Contents/Resources` 里带着 Node 24.22.3 和一份可运行的 Yuki 主机。客户端启动 `nsh/yuki-bootstrap`，由它复用或拉起本机 `127.0.0.1:8788` 上的主机。打包步骤在 `scripts/mac-desktop-host.mjs`，由 `scripts/mac-release.mjs` 在应用包打包后写入并由内到外重签。

[部署脚本](../scripts/mac-desktop-host.mjs)用生产依赖构建独立目录，并同步通过 `buildEmbeddedRemote` 将预构建的 SSH 远端程序（`yuki-remote.cjs`、`yuki-remote-relay.cjs`、`yuki-remote.meta.json`）打入 `Contents/Resources/host/apps/remote/dist/`，由 `assertEmbedded` 在打包期逐文件校验路径与 SHA-256；运行时只读挂载下直接读取随包产物，不触发 `scripts/remote.mjs build`。本机 [SessionBroker](subsystems/sessions.md#本机独立-sessionbroker-与重启无缝接回) 通过 `@yuki/remote/daemon` 加载守护进程。MCP 桥、技能和迁移 SQL 跟随各自的[工作区包](development.md#主机和远端的模块边界)部署，移动应用后按包的公开入口解析。[重签后](../scripts/mac-release.mjs)用构建机架构的内置 Node 执行 `checkHostEntry`，加载主机入口并读取版本。加载失败就停止打包。这一步不会监听端口，也不验证另一架构的执行。

## 电脑操作助手

应用包里多了一个嵌套的 app 包：`Yuki.app/Contents/Resources/computer-use/Yuki Computer Use.app`，是[电脑操作](subsystems/computer-use.md)的 helper，有自己的 bundle id `dev.yuki.computer-use`，辅助功能和屏幕录制两项系统权限只记在它名下。

- **打包**。[embedDesktopHost](../scripts/mac-desktop-host.mjs) 的 `embedComputerUseHelper` 调 [mac-computer-use.mjs](../scripts/mac-computer-use.mjs) 的 `buildComputerUseHelper`：用 `swiftc` 把 `native/computer-use` 的核心和 `app/` 分 arm64、x64 各编一次，`lipo` 合成一个通用二进制，连同 `Info.plist` 装进 app 包。中间文件留在缓存目录，检出里不长出构建目录。`assertEmbedded` 用 `assertComputerUseApp` 核对包在、二进制不空、`Info.plist` 写着自己的 bundle id。
- **签名**。[resignBundle](../scripts/mac-release.mjs) 由内到外三层：先签 `Resources` 下每个 Mach-O（含 helper 的二进制；Node 的带 entitlement，helper 的不带），再用 `findNestedBundles` 把嵌套的 app 包当包封好，最后签外层的 Yuki.app。Developer ID 签名时三层都带 `--options runtime`；嵌套包不带 entitlement。只签里面的二进制不封包，包的封印就旧了，深度校验会拒掉整个应用。
- **更新**。helper 随应用更新，不随主机自更新：主机自更新之后，包里的 helper 还是原来那一份。两边靠协议号对上，对不上时主机当 `mismatch`（[电脑操作](subsystems/computer-use.md#helper-的启动和停止)）：helper 是第一次用到才拉起来的，所以这是拉起来之后才发现的，之后这一趟主机不再拉它、不服务任何会话，调到 helper 的操作被拒；同一个号以内两边都把缺键当作 `null`，加可选字段不用升号。要换 helper 就发新的应用版本。
- **权限要重授**。macOS 按签名身份记这两项权限。临时签名的包没有稳定的身份，每次重编都算另一个 App，两项权限要重新允许；Developer ID 签名的包同一个身份，覆盖安装不用重授。另外 macOS 15 起屏幕录制大约每月要重新确认一次，设置页会出一条横幅。
- **验证**。[Mac 发布工作流](../.github/workflows/mac-release.yml)在构建机上先 `swift test`，再编 helper、冒烟（起它、握手、停它）。打包脚本的规则用 `node --test scripts/mac-*.test.mjs` 在任何平台上验。
- **在真的 App 上走一遍**。冒烟之后，[探针](../scripts/mac-computer-use-probe.mjs)经 `open -g -n -a` 拉起编好的包，让它读 TextEdit 的窗口和截图、把文档写一遍再读回、按一个菜单项，有工具栏按钮时也按一下，能翻页时先写进一页多的文字再翻一页：先让滚动区按自己的翻页动作；TextEdit 列着这个动作却回「不支持」，就改按滚动条上的翻页按钮。翻完截图得变。每一步的结果写进运行的摘要，截图和控件清单作为 `computer-use-probe-*` 产物上传。它还没有卡住打包：在构建机上跑稳之前只报警。两项权限是怎么提示的，它证明不了。经 `open` 起的 app 包在自己的身份下，要有人在系统设置里授权；构建机上没有人授权，它起来时没有辅助功能权限。这时探针先看它读的三种请求是不是都回 `permission_missing`，停掉它，后面的步骤换一个直接起可执行文件的助手来做（构建进程的子进程，有构建进程已有的权限），摘要里写明这一点。

## 临时签名的通用试用包

在 **Actions → Mac release → Run workflow** 选择分支，填入版本号（默认 `0.0.1`）。完成后从该次运行的 Artifacts 下载 `Yuki-macOS-adhoc`，解开外层归档即可取得通用 ZIP。此操作不发布 Release。要运行原有的清单签名测试，选 `main` 并清空版本号。

自动发布试用包需要在源码仓库的 Actions **Repository variables** 设置 `MAC_RELEASE_MODE=adhoc`，再向已包含此流程的 `main` 历史提交推送新的正式版本标签。工作流会使用内置令牌在源码仓库创建预发布版，沿用仓库可见性。仅发布任务需要 Contents 写权限。删除该变量即可恢复下方的公证发布流程。两种模式不要复用标签。

临时签名无需 Apple 会员或发布密钥。包支持 Apple Silicon 和 Intel，未经 Apple 公证，可能被 macOS 拦截。没有内置应用更新源，升级需手动下载。GitHub 托管构建机的用量按仓库套餐计费。

## 用 GitHub Actions 制作公证发行包

完成首次配置后，向**源码仓库**推送一个新的正式版本标签，[工作流](../.github/workflows/mac-release.yml)就会在 GitHub 的 macOS 构建机上打包、签名、公证，自动发布到独立的下载仓库。用户无需安装 Xcode。

### 发布新版

每次选用比已发布版本更高的 `v主版本.次版本.修订号`，一次只推送一个标签。以下以 `v1.2.0` 为例，最后一条命令会触发公开发布。先核对目标提交和主机的上游分支。

```sh
git fetch origin main
git log -1 --oneline origin/main
git tag -a v1.2.0 origin/main -m "Yuki 1.2.0"
git push origin refs/tags/v1.2.0
```

- 应用版本自动取标签中的 `1.2.0`，构建号取 [GitHub Actions 运行序号](https://docs.github.com/en/actions/reference/workflows-and-actions/variables)。重跑同一次工作流保留构建号。多个发布按[工作流队列](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#example-queueing-multiple-pending-runs)串行处理，发布时仍拒绝重发或降级。
- [标签检查](../scripts/mac-release-source.mjs)支持轻量标签和附注标签，只接受已进入 `main` 历史的提交。普通分支推送、合入 PR、预发布标签、移动或删除标签都不会发布。构建固定在推送时的提交。主机仍从自己的上游取代码，若上游已前进到其他提交，双端更新会拒绝不匹配的版本。可让主机跟踪与发行版同步的稳定分支。
- 只想试打包时，在 **Actions → Mac release → Run workflow** 选择 `main` 并清空版本号。此时运行固定使用 `0.0.0` 和临时密钥，验证通用包与清单后清除产物，不提交 Apple 公证，也不发布。

### 首次配置

源码仓库保持私有。另备一个**同一所有者**下已初始化默认分支的公开仓库，只用来放 Yuki 下载文件。首次发布前确认允许任何人获取应用、内置资源和完整源码提交号。应用不会包含 GitHub 令牌。若不允许公开下载，请勿启用发布。

首次配置时，在可信环境里生成一对 nsh 清单签名密钥。密钥目录应在仓库外，安全保管同名的 `.secret` 和 `.pub`。后续发布沿用这对密钥，更换公钥前需用旧密钥签发过渡版本。

```sh
pnpm install --frozen-lockfile
mkdir -p "$HOME/.keys"
pnpm exec node scripts/nsh.mjs keygen "$HOME/.keys/yuki"
```

在源码仓库保护 `main` 和 `v*` 标签，仅允许可信维护者创建版本标签，禁止改写或删除。标签触发的工作流来自被标记的提交，必须同时保护标签创建权限。

在 `mac-release` 环境的[部署分支和标签规则](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments#deployment-branches-and-tags)里分别允许分支 `main`（手动试打包）和标签 `v*.*.*`（自动发布）。原先只允许 `main` 的配置会拦住标签。启用了人工审批的环境仍会等待审批。只在该环境保存下列设置。证书准备可参照 [GitHub 的 macOS 签名说明](https://docs.github.com/en/actions/how-tos/deploy/deploy-to-third-party-platforms/sign-xcode-applications)。

| 类型     | 名称                                                     | 内容                                                                                                                                                  |
| -------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Variable | `YUKI_MAC_RELEASE_REPO`                                  | 公开下载仓库的准确全名，如 `example/yuki-downloads`                                                                                                   |
| Variable | `YUKI_MAC_IDENTITY`、`APPLE_TEAM_ID`                     | 完整的 Developer ID Application 身份和 Apple 团队 ID                                                                                                  |
| Variable | `YUKI_MAC_UPDATE_PUBLIC`                                 | 首次生成的 `.pub` 内容                                                                                                                                |
| Secret   | `YUKI_MAC_UPDATE_SECRET`                                 | 配对的 `.secret` 内容                                                                                                                                 |
| Secret   | `MAC_CERTIFICATE_P12_BASE64`、`MAC_CERTIFICATE_PASSWORD` | 带私钥的签名证书 p12 的 Base64 文本和导出密码                                                                                                         |
| Secret   | `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`                | 用于公证的 Apple 账号和 App 专用密码                                                                                                                  |
| Secret   | `YUKI_MAC_RELEASE_TOKEN`                                 | 只对下载仓库授权 Contents 读写的细粒度令牌。源码仓库的 [GITHUB_TOKEN](https://docs.github.com/en/actions/concepts/security/github_token) 仅用于本仓库 |

### 发布与首次安装

[构建脚本](../scripts/mac-release.mjs) 从 Git 导出客户端，写入版本、构建号、源码提交、下载仓库和公钥。脚本[校验两个架构的 nsh 运行时](../scripts/nsh.mjs)，打通用包，签名、公证并装订票据，再生成两份更新归档和签名清单。

[发布脚本](../scripts/mac-publish.mjs)检查下载仓库和已有版本。下载仓库的草稿使用带提交号的标签 `v<版本>-<完整源码提交>`，标签在公开仓库的默认分支上创建，不推送源码。只上传以下五个文件，逐一核对 [GitHub 返回的 SHA-256](https://docs.github.com/en/rest/releases/assets)，全部通过才发布并核对 Latest。

- **首次安装**用 `Yuki-<版本>-universal.zip`。在下载仓库的 Releases → Latest 取包，核对来源、版本和签名。保存工作，退出旧应用，解压并将 Yuki.app 放到有写权限的应用目录，打开后核对「设置 → 更新」。不要从旧的 Dock 快捷方式误开另一份应用。
- **后续升级**由应用读取 `https://github.com/<所有者>/<下载仓库>/releases/latest/download/latest.json` 和同目录的 `latest.json.sig`。清单指向固定标签下的两个 `Yuki-<版本>-macos-{aarch64,x86_64}.tar.gz`。应用按芯片选包。只在维护者发布新版后才会有应用更新。

上传失败时查看 Releases 中的草稿，核对原因后清理未发布的草稿再重试。若在发布请求后中断或无法确认 Latest，先核实公开页面、标签和五个文件，避免重复发布。已发布的版本不要覆盖。保留旧归档以便恢复。

## 验证与恢复

- 用 `pnpm exec node --test scripts/mac-*.test.mjs` 在隔离目录里用临时密钥、占位归档和模拟的 GitHub 接口测试签名、上传和失败处理。用 `pnpm test:client test/mac-update.test.tsx --release` 验证客户端流程。两者都不会替换本机应用。
- 在独立的测试下载仓库依次发布两个允许公开的测试版本，主机连接测试分支。分别在 Apple 芯片和 Intel Mac 上验证旧版可更新，应用只重开一次，重开后的版本、构建号和主机提交均正确。确认之前的草稿还在，重复检查不再安装。再试只更新主机、主机已是目标提交、清单签名错误、下载中断、只读安装位置、主机回滚和有未保存文件时的行为。
- 安装包校验失败会保留两端。主机启动失败沿用监督进程的备份与回滚，主机未验证成功不会替换应用。主机已成功而应用替换失败时，保留可用的主机，核对安装目录权限后重试。不要为了回退应用恢复旧主机数据库，那会覆盖更新后写入的数据。
- nsh 在替换失败时尝试还原旧应用。若替换已完成但新版无法启动，需退出后从之前保留的可信归档重新安装可用版本，或发布版本号更高的修复包。没有跨进程的自动降级。应用下次打开时只核对上次安装结果，不会循环重装。

[nsh 0.9.0 更新约定](https://github.com/longbridge/nsh/blob/v0.9.0/website/docs/app-updates.md)说明了清单和文件校验。[原生安装流程](https://github.com/longbridge/nsh/blob/v0.9.0/docs/dev/updater.md)说明了替换和重新启动的边界。
