# Mac 应用和主机一起更新

使用步骤见 [README 的更新说明](../README.md#更新)。此页供制作、验证和托管发行包的人使用。仓库不提供默认更新站点或签名身份。首次启用需要给 Mac 安装一次带更新源的发行包，并让所连主机具备[双端更新能力](subsystems/client-capabilities.md#mac-双端更新)。

## 准备发行包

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

每次发布都递增三段式版本号和正整数构建号。仅增加构建号不会触发 nsh 整包更新。[构建脚本](../scripts/mac-release.mjs) 从 Git 导出客户端，在临时目录写入版本、构建号、完整提交、HTTPS 更新地址和公钥。脚本按[固定的校验值](../scripts/nsh.mjs)分别下载 Intel 和 Apple 芯片的 nsh 发行包，合成并检查通用运行时。签名、公证、装订票据和校验完成后，按两个架构名称归档相同的通用应用，再用 nsh 生成签名清单。

## 发布顺序

1. 让主机跟踪的稳定分支指向制作发行包的提交。主机仍从自己的 Git 上游取代码。若上游继续开发，建议为发行版单设稳定分支。不要将另一个提交的安装包与当前分支混用。
2. 构建输出在 `apps/client/dist-macos/v<版本>-<完整提交>/`。将这个目录**里面**的文件按原相对路径放到 `YUKI_MAC_FEED` 对应的站点。先上传 `v<版本>-<完整提交>/Yuki-<版本>-macos-{aarch64,x86_64}.tar.gz`，再一起切换根目录的 `latest.json` 和 `latest.json.sig`。旧归档留作恢复。不要覆盖旧版本的归档、上传私钥或把服务器凭据写进更新地址。
3. 首次安装时，从可信渠道取得发行包，核对来源与签名，解压到可写位置后打开。旧版、开发版和直接运行普通打包命令生成的应用都不会自行获得更新入口。发布前在独立测试主机和 Mac 上先走一次下述验收。

## 验证与恢复

- 用 `pnpm exec node --test scripts/mac-release.test.mjs` 在隔离目录里用临时密钥和占位归档测试签名。用 `pnpm test:client test/mac-update.test.tsx --release` 验证客户端流程。两者都不会替换本机应用。
- 在测试站点依次放置两个版本。分别在 Apple 芯片和 Intel Mac 上验证旧版可更新，应用只重开一次，重开后的版本、构建号和主机提交均正确。确认之前的草稿还在，重复检查不再安装。再试只更新主机、主机已是目标提交、清单签名错误、下载中断、只读安装位置、主机回滚和有未保存文件时的行为。
- 安装包校验失败会保留两端。主机启动失败沿用监督进程的备份与回滚，主机未验证成功不会替换应用。主机已成功而应用替换失败时，保留可用的主机，核对安装目录权限后重试。不要为了回退应用恢复旧主机数据库，那会覆盖更新后写入的数据。
- nsh 在替换失败时尝试还原旧应用。若替换已完成但新版无法启动，需退出后从之前保留的可信归档重新安装可用版本，或发布版本号更高的修复包。没有跨进程的自动降级。应用下次打开时只核对上次安装结果，不会循环重装。

[nsh 0.9.0 更新约定](https://github.com/longbridge/nsh/blob/v0.9.0/website/docs/app-updates.md)说明了清单和文件校验。[原生安装流程](https://github.com/longbridge/nsh/blob/v0.9.0/docs/dev/updater.md)说明了替换和重新启动的边界。
