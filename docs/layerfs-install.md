# 在 Yuki 设置里安装 LayerFS

在 Git 项目概述里找到「LayerFS 工作空间」，点「配置 LayerFS」。也可以打开「设置 → 机器」，点 Worker 所用的本机或 SSH 主机名称。两处修改的都是这台机器的设置，影响该机器上所有项目新建的隔离任务。已有任务保留原工作空间。

## 根据检查结果操作

1. 看清机器名称。SSH 机器离线时先连接，后续命令要在这台远端机器上运行。
2. 如果缺少 FUSE 3 工具，点「复制命令」，请管理员在所选机器的终端核对并运行。Yuki 只在识别出受支持的发行版时提供命令，复制不会执行。已有工具但权限不正确时，请管理员检查 `fusermount3` 的所有者和权限。设备不可用时，请检查 `/dev/fuse` 是否存在、当前账号是否有读写权限。
3. 点「重新检查」。如果缺少 LayerFS 安装包，把下方的[打包说明](#为主机准备安装包)交给 Yuki 主机管理员。也可由管理员在执行机上准备完整的 LayerFS 并加入 PATH。
4. 检查通过后点「安装并启用」或「启用 LayerFS」。连接机器和查看检查结果都不会自动安装。

- 有匹配的安装包时，点「安装并启用」。已装过可直接点「启用 LayerFS」或「验证挂载」。安装器用合成文件试挂载、改写、保存和卸载。成功才切换设置，失败保留原设置。
- 点「停用 LayerFS」让新建的隔离任务使用 Git worktree。已有任务继续用原工作空间，保留程序、记录和快照。任务快照会包含任务中新写入的忽略文件，避免写入凭据。
- 支持普通用户的 Linux 和 macOS，架构为 x64 或 arm64。需要 Git 和 tar。Linux 的任务盘须为 ext4、XFS 或 Btrfs，且用户可读写 `/dev/fuse`，管理员已配置 root 所有的 setuid `fusermount3`。Yuki 不提权。补齐条件后点「重新检查」。macOS 的挂载能力以试挂载结果为准。
- 未配置时，Linux 仍自动探测 PATH 中完整的 LayerFS，macOS 默认用 Git worktree。执行机的 `YUKI_LAYERFS_BIN` 可显式指定实验用 CLI 绝对路径，跳过平台预检。空字符串会阻止访问所有 LayerFS 任务，日常回退请使用设置页的停用按钮。

## 为主机准备安装包

[LayerFS v2.0.0](https://github.com/Ephemeral-AI-Lab/layerfs/releases/tag/v2.0.0) 仅提供源码。Yuki 源码仓库不附带二进制。发布人员在对应系统和架构的可信构建机上按[上游安装文档](https://github.com/Ephemeral-AI-Lab/layerfs/blob/v2.0.0/docs/install/README.md)准备工具和资源。使用干净的 `1a8d46c24de70d217fa95e510c85beb2575ecfc6` 检出，以下命令在上游目录中运行。

macOS 只需 CLI 和 daemon。

```sh
cargo +1.85.1 build --release --locked -p layerfs-cli -p layerfs-daemon
```

Linux 还需同一版本的密封包。按上游第 3 步准备 Docker 镜像和注册构建目录，将 `R` 设为注册产生的 resources.json 绝对路径。

```sh
set -e
cargo +1.85.1 build --release --locked -p layerfs-cli -p layerfs-daemon -p layerfs-sandbox \
  --bin layerfs --bin layerfs-daemon --bin layerfs-sandbox-helper
python3 tools/worktree.py prepare --resources "$R" --platform linux
for step in daemon worker helper runtime seal sources
do
  python3 tools/linux_bundle.py "$step" --resources "$R" --profile release --timeout 300 --dest "$PWD/target"
done
```

在 Yuki 仓库执行打包，`LAYERFS` 指向上游检出目录，`OUT` 指向分发目录。脚本生成按 SHA-256 命名的压缩包和 packages.json。每个平台在对应机器上独立构建，再合并清单中的不同平台条目。分发前核对签名、依赖许可，保留包内许可证并随 Linux 版本提供上游生成的 `target/bundle/sources`。

```sh
node scripts/layerfs-package.mjs "$LAYERFS" "$OUT"
```

将分发目录放到 Yuki 主机数据目录的 `tools/layerfs/`，或用主机环境变量 `YUKI_LAYERFS_PACKAGES` 指向它。该目录是可执行代码的信任来源，仅允许可信发布者写入。不要放进项目或 Worker 目录。

- 离线方式使用默认生成的空 URL，清单和压缩包一起分发。远端安装使用 SSH 传包，不需要远端访问外网。
- 在线方式在打包命令后追加 HTTPS 目录地址，将压缩包发布到该地址，主机只需清单。执行机必须能直接下载，不接受重定向、凭据或查询串。每个压缩包上限 2 GiB，需另留解压和快照空间。

未配置该平台的包且找不到已安装程序时，页面显示缺少安装包。安装校验失败时检查分发目录和清单是否匹配。挂载验证失败时检查执行机条件，保留仍在使用的挂载及 Store。

## 验收

```sh
node --test scripts/layerfs-package.test.mjs
pnpm exec vitest run packages/reposcan/test/layerfs-install.test.ts apps/host/test/layerfs.test.ts apps/remote/test/daemon.test.ts
pnpm --filter @yuki/client test test/layerfs.test.tsx
```

以上使用合成包和模拟 CLI。发布前另用隔离测试机，在主机和 SSH 详情分别安装，确认设置只影响指定机器。重启后检查已启用状态，运行[原生挂载测试](subsystems/tasks.md#layerfs-工作空间)，再停用并检查旧任务可重开、新任务使用 Git worktree。
