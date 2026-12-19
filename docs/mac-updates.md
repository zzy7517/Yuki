# Mac 应用和主机一起更新

使用步骤见 [README 的更新说明](../README.md#更新)。此页供制作、验证和托管发行包的人使用。仓库不提供默认更新站点或签名身份。首次启用需要给 Mac 安装一次带更新源的发行包，并让所连主机具备[双端更新能力](subsystems/client-capabilities.md#mac-双端更新)。

## 用 GitHub Actions 制作发行包

维护者在源码仓库进入 **Actions → Mac release → Run workflow**，选择 `main`，填写三段式正式版本号和递增的正整数构建号。每个正式版都要提高版本号。只改构建号不会触发更新。打包、签名和公证所需的 Apple 工具运行在 GitHub 的 macOS 构建机上，安装应用的人不用装 Xcode。

- **默认试打包**。不勾选 `publish`，用临时密钥验证通用包、两种架构和清单。不会提交 Apple 公证，产物随任务清除。
- **正式发布**。完成下方配置、确认允许公开分发后才勾选 `publish`。[工作流](../.github/workflows/mac-release.yml)仅支持手动触发，在 `main` 上构建所选运行对应的提交。合入 PR 不会自动发布。确认主机的上游也会指向这个提交。若构建期间上游已移动，双端更新会拒绝不同提交，需从匹配的版本重新发布或使用稳定分支。

### 首次配置

源码仓库保持私有。另备一个**同一所有者**下已初始化默认分支的公开仓库，只用来放 Yuki 下载文件。首次发布前确认允许任何人获取应用、内置资源和完整源码提交号。应用不会包含 GitHub 令牌。若不允许公开下载，请勿启用此流程，可使用下方的自管 HTTPS 站点。

在源码仓库创建 `mac-release` 环境，限制到受保护的 `main` 分支，按仓库可用的保护规则配置发布审批。只在该环境保存下列设置。证书准备可参照 [GitHub 的 macOS 签名说明](https://docs.github.com/en/actions/how-tos/deploy/deploy-to-third-party-platforms/sign-xcode-applications)。

| 类型     | 名称                                                     | 内容                                                                                                                                                  |
| -------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Variable | `YUKI_MAC_RELEASE_REPO`                                  | 公开下载仓库的准确全名，如 `example/yuki-downloads`                                                                                                   |
| Variable | `YUKI_MAC_IDENTITY`、`APPLE_TEAM_ID`                     | 完整的 Developer ID Application 身份和 Apple 团队 ID                                                                                                  |
| Variable | `YUKI_MAC_UPDATE_PUBLIC`                                 | 下方一次性生成的 `.pub` 内容                                                                                                                          |
| Secret   | `YUKI_MAC_UPDATE_SECRET`                                 | 配对的 `.secret` 内容                                                                                                                                 |
| Secret   | `MAC_CERTIFICATE_P12_BASE64`、`MAC_CERTIFICATE_PASSWORD` | 带私钥的签名证书 p12 的 Base64 文本和导出密码                                                                                                         |
| Secret   | `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`                | 用于公证的 Apple 账号和 App 专用密码                                                                                                                  |
| Secret   | `YUKI_MAC_RELEASE_TOKEN`                                 | 只对下载仓库授权 Contents 读写的细粒度令牌。源码仓库的 [GITHUB_TOKEN](https://docs.github.com/en/actions/concepts/security/github_token) 仅用于本仓库 |

### 发布与首次安装

[发布脚本](../scripts/mac-publish.mjs)检查下载仓库和已有版本。新建草稿的标签为 `v<版本>-<完整源码提交>`，标签在公开仓库的默认分支上创建，不推送源码。只上传以下五个文件，逐一核对 [GitHub 返回的 SHA-256](https://docs.github.com/en/rest/releases/assets)，全部通过才发布并核对 Latest。

- **首次安装**用 `Yuki-<版本>-universal.zip`。在下载仓库的 Releases → Latest 取包，核对来源、版本和签名。保存工作，退出旧应用，解压并将 Yuki.app 放到有写权限的应用目录，打开后核对「设置 → 更新」。不要从旧的 Dock 快捷方式误开另一份应用。
- **后续升级**由应用读取 `https://github.com/<所有者>/<下载仓库>/releases/latest/download/latest.json` 和同目录的 `latest.json.sig`。清单指向固定标签下的两个 `Yuki-<版本>-macos-{aarch64,x86_64}.tar.gz`。应用按芯片选包。只在维护者发布新版后才会有应用更新。

上传失败时查看 Releases 中的草稿，核对原因后清理未发布的草稿再重试。若在发布请求后中断或无法确认 Latest，先核实公开页面、标签和五个文件，避免重复发布。已发布的版本不要覆盖。保留旧归档以便恢复。

## 在本地制作并托管发行包

在可信的 Mac 构建环境中使用目标提交的干净检出。准备 Xcode 命令行工具、可用的 Developer ID Application 身份和已配置的 notarytool 钥匙串配置。执行构建会将签名后的压缩包提交给 Apple 公证，不会向更新站点发布文件。

为该发布渠道单独创建一次 nsh 清单签名密钥。保管好同名的 `.secret` 和 `.pub`，私钥放在仓库与发布目录之外，后续版本继续用同一对密钥。更换公钥需要在原有信任链上先分发过渡版本。以下是示例值，域名、密钥路径和身份需换成实际配置。

```sh
pnpm install --frozen-lockfile
# 仅首次配置时创建。父目录需存在。
pnpm exec node scripts/nsh.mjs keygen "$HOME/.keys/yuki"

export YUKI_MAC_KEY="$HOME/.keys/yuki.secret"
export YUKI_MAC_FEED="https://updates.example.org/yuki"
export YUKI_MAC_IDENTITY="Developer ID Application: Example (TEAMID)"
export YUKI_MAC_NOTARY_PROFILE="yuki-notary"
pnpm exec node scripts/mac-release.mjs 1.2.0 12
```

[构建脚本](../scripts/mac-release.mjs) 从 Git 导出客户端，在临时目录写入版本、构建号、完整提交、HTTPS 更新地址和公钥。脚本按[固定的校验值](../scripts/nsh.mjs)分别下载 Intel 和 Apple 芯片的 nsh 发行包，合成并检查通用运行时。签名、公证、装订票据和校验完成后，按两个架构名称归档相同的通用应用，再用 nsh 生成签名清单。

### 自管站点发布顺序

1. 让主机跟踪的稳定分支指向制作发行包的提交。主机仍从自己的 Git 上游取代码。若上游继续开发，建议为发行版单设稳定分支。不要将另一个提交的安装包与当前分支混用。
2. 构建输出在 `apps/client/dist-macos/v<版本>-<完整提交>/`。将这个目录**里面**的文件按原相对路径放到 `YUKI_MAC_FEED` 对应的站点。先上传 `v<版本>-<完整提交>/Yuki-<版本>-macos-{aarch64,x86_64}.tar.gz`，再一起切换根目录的 `latest.json` 和 `latest.json.sig`。旧归档留作恢复。不要覆盖旧版本的归档、上传私钥或把服务器凭据写进更新地址。
3. 首次安装时，从可信渠道取得发行包，核对来源与签名，解压到可写位置后打开。旧版、开发版和直接运行普通打包命令生成的应用都不会自行获得更新入口。发布前在独立测试主机和 Mac 上先走一次下述验收。

## 验证与恢复

- 用 `pnpm exec node --test scripts/mac-*.test.mjs` 在隔离目录里用临时密钥、占位归档和模拟的 GitHub 接口测试签名、上传和失败处理。用 `pnpm test:client test/mac-update.test.tsx --release` 验证客户端流程。两者都不会替换本机应用。
- 在测试站点依次放置两个版本。分别在 Apple 芯片和 Intel Mac 上验证旧版可更新，应用只重开一次，重开后的版本、构建号和主机提交均正确。确认之前的草稿还在，重复检查不再安装。再试只更新主机、主机已是目标提交、清单签名错误、下载中断、只读安装位置、主机回滚和有未保存文件时的行为。
- 安装包校验失败会保留两端。主机启动失败沿用监督进程的备份与回滚，主机未验证成功不会替换应用。主机已成功而应用替换失败时，保留可用的主机，核对安装目录权限后重试。不要为了回退应用恢复旧主机数据库，那会覆盖更新后写入的数据。
- nsh 在替换失败时尝试还原旧应用。若替换已完成但新版无法启动，需退出后从之前保留的可信归档重新安装可用版本，或发布版本号更高的修复包。没有跨进程的自动降级。应用下次打开时只核对上次安装结果，不会循环重装。

[nsh 0.9.0 更新约定](https://github.com/longbridge/nsh/blob/v0.9.0/website/docs/app-updates.md)说明了清单和文件校验。[原生安装流程](https://github.com/longbridge/nsh/blob/v0.9.0/docs/dev/updater.md)说明了替换和重新启动的边界。
