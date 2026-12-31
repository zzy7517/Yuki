# LayerFS 构建与分发

面向 Yuki 发布人员与管理员。普通用户见[安装入口](layerfs-install.md)。

## 目前能分发什么

[上游 v2.0.1](https://github.com/Ephemeral-AI-Lab/layerfs/releases/tag/v2.0.1) 为 Linux 和 macOS 的 x64、arm64 提供预编译包。上游将主机程序与 Linux bundle 分开发行，下载地址还需要重定向，不能直接填入 Yuki 的单包清单。[主机内置清单](../native/server/layerfs_cli.blood)当前为空。原生 Windows 没有受支持的主机挂载方式。WSL2 内运行的执行机按 Linux 实测。

[Yuki 主机](../native/server/domain_layerfs.blood)先向执行机查询可用程序和限制。已有程序无需清单。需要包时，主机读取数据目录下的 `tools/layerfs/packages.json`，或管理员设置的 `YUKI_LAYERFS_PACKAGES` 目录。明确指定的目录或已有清单（包括空对象）独占来源，缺条目不补网包，解析失败不改用其他来源。仅在默认清单不存在时使用内置清单。目录须只允许可信发布者写入，不能在项目或任务目录内。

每个目标只取一项，优先用同目录的 `<sha256>.tar.gz`。离线部署直接放入清单与包，SSH 通过连接传包。否则执行机从指定 HTTPS 地址下载，拒绝重定向、凭据、查询串和片段。两种方式均在执行机校验 SHA-256 后解包，上限 2 GiB。Linux 需可读写的 /dev/fuse 和可执行、root 所有且带 setuid 的 fusermount3。不要放宽设备权限。执行机的 `YUKI_LAYERFS_BIN` 绝对路径仍为管理员实验覆盖，跳过系统预检，空值禁止使用（包括已有任务）。日常停用请用界面。

## 在独立的原生构建机暂存

1. 按[上游构建条件](https://github.com/Ephemeral-AI-Lab/layerfs/blob/v2.0.1/docs/install/README.md)准备 Git、Rust 1.85.1、原生编译器和依赖，另需 Node 24 和 Python 3.11+。使用干净的临时构建用户和检出，清除交叉编译及 target 目录覆盖。每个平台独立输出，记录工具链、目标系统及兼容的最低系统版本。
2. Linux 另需 Docker。预先导入经审查、与本机同架构的构建和沙箱镜像。上游以 rust:1.85.1-bookworm 和 node:24-bookworm 为例。将经核验的本地镜像 ID（sha256 加 64 位十六进制摘要）分别保存为 BUILD_ID、SANDBOX_ID，记录镜像来源和摘要。脚本不按可变标签拉取镜像。
3. 在 Yuki 目录运行下列命令。LAYERFS 是新的上游目录，OUT 是检出外独立空目录。BASE 是发布方实际控制、可直连的 HTTPS 目录，离线构建设为空字符串。脚本不会上传。

```sh
git clone --branch v2.0.1 --depth 1 https://github.com/Ephemeral-AI-Lab/layerfs.git "$LAYERFS"
# macOS
node scripts/layerfs-release.mjs build "$LAYERFS" "$OUT" "$BASE"
# Linux
node scripts/layerfs-release.mjs build "$LAYERFS" "$OUT" "$BASE" "$BUILD_ID" "$SANDBOX_ID"
```

[构建脚本](../scripts/layerfs-release.mjs)按[版本清单](../packages/reposcan/src/layerfs/release.json)校验上游提交 `55f2f59f06e53a1b86b1828aaf352ad904d6f15e`，使用 Cargo.lock 构建启用 TLS 的 release CLI 与配套 daemon。Linux 直接将镜像 ID 传给 `tools/linux_bundle.py`，依次执行 `fetch`、`daemon`、`worker`、`helper`、`runtime`、`seal` 和 `sources`。每步有 300 秒上限，超时可在同一检出重跑以复用缓存。完成后按上游流程回收构建用的 Docker 卷。

[打包脚本](../scripts/layerfs-package.mjs)也可单独接收已构建的检出、输出目录和 BASE。它保留 LICENSE，核对 Linux 密封清单和文件摘要，归一化压缩包顺序、权限、时间和所有者。同样的输入文件可重复打包。上游密封时间、运行时下载内容和原生工具链可能变化，不能假定重新构建一定得到相同的二进制或摘要。

## 发布前仍需完成

- 发布负责人核对上游 [MIT 许可](https://github.com/Ephemeral-AI-Lab/layerfs/blob/v2.0.1/LICENSE)、依赖及沙箱镜像的再分发权与声明。Linux 保留 [licenses/SOURCES 和版权文件](https://github.com/Ephemeral-AI-Lab/layerfs/blob/v2.0.1/tools/linux_bundle.py)，核对并随包提供 `OUT/sources/<arch>` 对应源码。另行处理镜像内其他软件的许可和源码要求，核实 Yuki 分发方自身的源码提供义务。未完成审查不得分发。
- 为每个发布目标完成签名及平台所需的公证、兼容性和原生验收。签名改变包内文件时，须在密封、计算分发摘要前完成。用隔离机器在本机和 SSH 两处安装、重启、停用、重开旧任务，运行[真挂载测试](subsystems/tasks.md#layerfs-工作空间)。
- 由发布方准备 HTTPS 存储和离线镜像，核对已上传的每个文件可无重定向下载且摘要一致。用实际暂存目录生成候选清单，经审阅替换主机内置清单后随 Yuki 发版。只纳入已验收的平台，勿用未审核的网络清单。没有内置条目的平台仍可使用管理员清单。

```sh
node scripts/layerfs-release.mjs catalog "$OUT" > candidate.json
node --test scripts/layerfs-package.test.mjs
pnpm exec vitest run packages/reposcan/test/layerfs-install.test.ts
(cd native/server && blood test --offline layerfs_cli.blood layerfs_v2_tests.blood w3c2_workspace_tests.blood w3b1a_remote_ws_tests.blood)
pnpm --filter @yuki/client test test/layerfs.test.tsx
```

自动化验收使用合成包、替身 CLI 和临时数据目录。它不能证明系统允许真实挂载。

本机与远端守护进程的离线端到端回归（含离线传包、SHA-256 校验、完整 bundle 检验、模拟挂载与远端设置回读）由 [layerfs_v2_tests.blood](../native/server/layerfs_v2_tests.blood) 与 [w3b1a_remote_ws_tests.blood](../native/server/w3b1a_remote_ws_tests.blood) 覆盖；真实内核挂载仍需在隔离 Linux 主机按[真挂载验收](subsystems/tasks.md#现有验证命令)单独执行。
