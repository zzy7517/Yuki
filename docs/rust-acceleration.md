# Rust 跨 Worktree 构建加速（huacnlee/cargo）

> 架构决策与硬约束见 [ADR-0007](adr/0007-rust-worktree-build-acceleration.md)。

Yuki（原 Setsuna）支持按主机可选开启基于 [`huacnlee/cargo`](https://github.com/huacnlee/cargo) 的 Rust 跨 Git Worktree 构建加速，用于减少多个 Worker 在同一 Rust 仓库不同 worktree 下重复编译依赖与本地 crate 的耗时和磁盘占用。

## 设计原则与隔离边界

- **默认关闭，按主机隔离**：本地主机与每台 SSH 主机各自维护独立的开关（默认关闭）和私有工具目录，互不影响。
- **私有目录托管，不修改全局工具链**：
  - 本地主机：`<dataDir>/tools/cargo-fork/versions/<version>/cargo`（默认 `~/.yuki/tools/cargo-fork/`）。
  - SSH 主机：`~/.yuki-remote/tools/cargo-fork/versions/<version>/cargo`。
  - 绝不运行 `install.sh`，不覆盖 `~/.cargo/bin/cargo`，不修改 `rustup` 配置，也不安装 launchd / systemd 守护服务。
- **校验与回退**：每次安装或更新都会下载对应平台的 `SHA256SUMS`，在临时目录校验 SHA-256、检查 tar 路径安全并执行 `cargo -V` 冒烟验证（确认包含 `huacnlee/cargo`）。任意步骤失败都会保留旧版本不变。
- **会话级环境变量注入**：不修改宿主进程全局 `process.env`，仅在打开或恢复启用了加速的项目会话时通过 OAR `SessionOptions.env` 注入：
  - `PATH`：在执行机原有 `PATH` 前置私有 `<activeBinDir>`（SSH 会话在远端执行机本地解析，绝不使用控制端本地 `PATH`）。
  - `CARGO`：指向私有 `huacnlee/cargo` 绝对路径。
  - `CARGO_FORK_AUTO_UPDATE=0`：禁用 fork 后台自更新。
  - `CARGO_DEV_CRANELIFT=0`：禁用 nightly 默认 Cranelift 后端，保持 LLVM。
- **普通终端与其他项目不受影响**：仅对解析为启用的项目会话生效；项目设为「禁用」、主机关闭或卸载后，会话恢复使用官方 Cargo / rustup 工具链。

## 使用说明

### 1. 主机配置（本地与 SSH）

- **本地主机**：打开 **设置 › 机器（Machines）**（页面下方或本机详情弹窗）中的「Rust 构建加速（huacnlee/cargo）」面板。
- **SSH 主机**：打开 **设置 › SSH 主机（SSH hosts）› 详情（Details）** 中的「Rust 构建加速（huacnlee/cargo）」面板（需先连接 SSH 主机）。

面板支持以下操作：

1. **检测**：探测当前主机平台兼容性（支持 macOS arm64/x64、Linux glibc x64/arm64；Linux musl 会明确提示不支持）、官方 `cargo` / `rustc` / `rustup`、托管版本、上游最新版本、`~/.cargo/targets` 共享缓存占用，以及登录 shell `PATH` 重排风险。
2. **安装**：下载并校验最新 `huacnlee/cargo` 到私有目录。
3. **启用 / 关闭**：安装完成后可切换主机级默认开关；未安装时无法启用，避免界面误报。
4. **更新与回退**：更新至新版本后自动保留上一版本记录，可一键回退到上一版本；更新校验失败时自动保持旧版本。
5. **卸载**：删除 Yuki 私有目录下的托管二进制并自动关闭该主机开关，保留官方 `~/.cargo/bin`、`rustup` 及用户缓存。

### 2. 项目级覆盖

在任意项目详情页的 **Rust 构建加速** 分栏中，可选择：

- **跟随主机（inherit，默认）**：按所属主机的开关决定。
- **启用（enabled）**：强制对该项目启用（若所属主机未安装 `huacnlee/cargo`，页面会诚实提示「未生效：所属主机尚未安装」，会话自动回退官方工具链）。
- **禁用（disabled）**：强制对该项目使用官方 Cargo，即使主机已开启加速。

修改主机开关、项目模式、更新、回退或卸载后，下一次新建或恢复会话会自动切换为对应工具链（已打开的空闲会话也会在下一轮自动重开并恢复上下文）。

## 已知限制与注意事项

1. **`--target-dir` / `CARGO_TARGET_DIR` 被忽略**：`huacnlee/cargo` 固定将共享编译产物存放在 `$CARGO_HOME/targets`、最终产物输出到 `./target`，传入 `--target-dir`、`CARGO_TARGET_DIR` 或 `build.target-dir` 会打印 warning 并被忽略。依赖自定义 `target-dir` 的项目建议将项目模式设为「禁用」。
2. **官方 `./target` 产物可能被 GC 清理**：`huacnlee/cargo` 的内置 GC 会在闲置超过 1 小时后清理 `./target` 下由官方 Cargo 生成的 `deps/`、`incremental/`、`build/`、`.fingerprint/` 目录。
3. **登录 shell 重排 `PATH`（如 Codex）**：部分运行时通过登录 shell（如 `bash -lc` / `zsh -lc`）执行命令，若用户 shell 配置（`~/.bash_profile`、`~/.bashrc`、`~/.zprofile` 等）在 `PATH` 前部追加了 `~/.cargo/bin`，裸 `cargo` 可能仍解析到官方 Cargo。Yuki 会在主机检测中探测并提示此风险，同时在会话环境中注入不受 `PATH` 重排影响的 `$CARGO` 并在系统提示中引导 Worker 优先使用 `"$CARGO"`。
4. **不支持 `SessionOptions.env` 的运行时**：若某个运行时声明拒绝 `env`（或打开会话时抛出 `UnsupportedOptionError("env")`），Yuki 会自动降级以无 `env` 模式打开会话并记录实际状态，不会导致会话失败或误报加速已生效。
5. **冷缓存多 worktree 同刻并发风险（上游 `huacnlee/cargo v0.103.0-3`）**：实测发现，当共享缓存完全为空且 5 个完全相同提交的 worktree 在同一时刻并发执行 `cargo build` 时，若 workspace 中存在无依赖边的并行单元（如 lib 与 `build.rs`），`v0.103.0-3` 的细粒度 `.lock` 存在 AB-BA 锁等待死锁或部分进程退出码 101 的上游并发缺陷；先由任一 worktree 预热一次或错峰构建后，其余 4 个 worktree 并发构建可稳定 100% 通过并达到接近 0 重编的高复用。
