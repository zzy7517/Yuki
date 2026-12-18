# ADR-0007 Rust 跨 Worktree 构建加速：私有目录托管 `huacnlee/cargo` 与会话级注入

- 状态：Accepted
- 日期：2026-12-19
- 相关：任务 #118；PR #132；[使用说明与实测记录](../rust-acceleration.md)；[ADR-0004 项目 Leader 与会话角色](0004-project-leader-shared-context.md)

## 背景

Yuki（原 Setsuna）为每个任务在独立 Git worktree 中运行 Worker。对于 Rust 仓库，官方 Cargo 默认将编译产物写入各 worktree 下的 `./target`，导致多任务并发或删除重建 worktree 时反复全量编译依赖，耗时与磁盘占用成倍增长。

[`huacnlee/cargo`](https://github.com/huacnlee/cargo) 通过将中间产物共享到 `$CARGO_HOME/targets`、仅在当前 worktree `./target` 保留最终产物来解决跨 worktree 复用问题；但其上游默认安装方式（`install.sh`）会直接覆盖用户 `~/.cargo/bin/cargo`、修改 `rustup` 并安装后台守护服务，且内置后台自更新与 nightly Cranelift 切换。这与 Yuki「不改动用户全局开发环境、按主机和项目可控、失败可无损回退」的边界冲突。

另外，Yuki 自身不维护多语言通用编译缓存或自定义 GC；本决策只约束 Rust 工具链在 Worker 会话中的可选接入方式。

## 决定

**主机按需在 Yuki 私有目录托管经校验的 `huacnlee/cargo` 二进制，默认关闭，仅通过会话级环境变量按执行机注入，绝不改动用户全局 Cargo、`rustup` 或进程全局环境。**

以下为硬约束，修改相关实现前先对照本篇；要改变任一边界，先更新本 ADR 再改代码。

### 1. 范围与开关层次

- **仅面向 Rust 仓库的 Worker 构建，不自建缓存或 GC**：复用 `huacnlee/cargo` 原生 `$CARGO_HOME/targets` 共享机制，不在 Yuki 内扩展其他语言或重写缓存清理逻辑。
- **主机级默认关闭，本地与 SSH 主机严格隔离**：
  - 本地主机与每台 SSH 主机各自维护独立的启用状态（默认 `false`）、私有版本目录和探测结果，互不影响。
  - 主机离线、平台不支持或尚未完成私有安装时，主机拒绝开启（`rustAcceleration.setEnabled(true)` 返回拒绝），界面不得显示已启用。
- **项目级三态覆盖（`project.rust_acceleration`）**：
  - `inherit`（默认）：跟随所属主机的开关。
  - `enabled`：强制对该项目启用；若所属主机未安装或离线，界面必须诚实提示未生效，会话不崩溃并回退官方工具链。
  - `disabled`：强制对该项目关闭，始终使用官方 Cargo，即使主机已开启。
- **自由聊天、命名会话与普通终端不受影响**：`kind !== "project"` 的目录与 `purpose === "naming"` 会话不注入加速环境；宿主与远端 daemon 进程自身的 `process.env` 绝不修改。

### 2. 私有目录托管与校验回退

- **固定私有目录，禁止全局安装**：
  - 本地主机：`<dataDir>/tools/cargo-fork/versions/<version>/cargo`（默认 `~/.yuki/tools/cargo-fork/`）。
  - SSH 主机：`~/.yuki-remote/tools/cargo-fork/versions/<version>/cargo`。
  - **禁止**运行上游 `install.sh`、替换 `~/.cargo/bin/cargo`、修改 `rustup` 工具链配置或注册 systemd / launchd 守护进程。
- **平台准入**：仅允许上游发布的兼容平台（macOS arm64/x64、Linux glibc x64/arm64）；Linux musl 必须明确拒绝并说明原因。
- **暂存安装、双校验与原子切换**：
  - 安装与更新必须先在临时目录下载并核对对应发布版本的 `SHA256SUMS`，检查 tar 条目防止路径穿越，并执行 `cargo -V` 冒烟验证（输出须包含 `huacnlee/cargo`）。
  - 任一步校验失败必须清理暂存并**完整保留当前已激活旧版本**，不得破坏现有可用状态。
- **回退与卸载**：
  - 更新成功时保留上一版本记录，支持一键回退。
  - 卸载删除 Yuki 私有版本目录并自动将该主机开关置为 `false`，不得删除用户官方 `~/.cargo/bin` 或 `rustup`；是否清理共享缓存须显式指定，默认保留。

### 3. 按执行机注入与会话生命周期

- **始终在执行机本地解析路径与环境**：
  - 本地会话由 Host 本地解析；SSH 会话由远端 `yuki-remote` daemon 在远端机器上本地解析远端 `PATH`、远端私有目录与远端二进制，**禁止**将控制端本地 `PATH` 或二进制路径透传给 SSH 主机。
- **会话级环境变量（通过 OAR `SessionOptions.env` 传入）**：
  - `PATH`：在执行机原 `PATH` 前置 `<activeBinDir>`。
  - `CARGO`：指向当前激活的私有 `huacnlee/cargo` 绝对路径。
  - `CARGO_FORK_AUTO_UPDATE=0`：固定禁用 fork 后台自更新。
  - `CARGO_DEV_CRANELIFT=0`：固定禁用 nightly 默认 Cranelift 后端。
- **新建与恢复会话一致，配置变更自动切换**：
  - 每个存活会话记录打开时的 `rustSignature`（包含主机代际、激活版本与路径，或 `off`）。
  - 主机开关、项目模式、版本更新、回退或卸载导致 `rustSignature` 变化时，下一轮自动释放旧进程并基于原会话上下文重开恢复，使新工具链立即生效；禁用或卸载后即恢复官方工具链。

### 4. 安全边界、运行时降级与诚实提示

- **不得覆盖或削弱 Leader 强制安全环境变量（与 [ADR-0004](0004-project-leader-shared-context.md) 兼容）**：
  - 合并环境变量时，Leader 启动策略写入的强制变量（如 Codex 的 `OAR_CODEX_SANDBOX=read-only`）优先级必须高于 Rust 加速变量。
  - 当会话携带强制 Leader 环境变量时，即使运行时拒绝 `env` 也**严禁**丢弃 `env` 重试，必须按 Leader 策略直接失败。
- **不支持 `SessionOptions.env` 的运行时平滑降级**：
  - 对于非 Leader 会话，若运行时在能力声明中拒绝 `env`（`refusedSessionOptions.env`）或在打开时抛出 `UnsupportedOptionError("env")`，本地 Host 与远端 daemon 均自动降级为无 `env` 启动，记录真实状态 `runtime_unsupported`，不阻断任务执行、界面不误报已加速。
- **登录 shell `PATH` 重排处理**：
  - 部分运行时（如 Codex 的 `bash -lc` / `zsh -lc`）会执行登录 shell 初始化脚本，若用户配置在 `PATH` 前置了 `~/.cargo/bin`，裸 `cargo` 会被遮蔽回官方版本。
  - 主机探测必须主动检查登录 shell 下 `command -v cargo` 是否被遮蔽并在界面明示；同时依赖不受 `PATH` 重排影响的 `$CARGO`，并为受影响运行时（含 Codex）在系统提示中附加简短引导，提示优先使用 `"$CARGO"`。

## 取舍与已知风险

1. **`CARGO_TARGET_DIR` / `--target-dir` 被忽略与 `./target` GC 行为**：`huacnlee/cargo` 会忽略自定义 `target-dir` 并打印告警，且可能在其 GC 周期内清理 `./target` 下由官方 Cargo 生成的中间目录。因此必须坚持默认关闭、提供项目级「禁用」逃生口，并在主机设置面板明示注意事项。
2. **上游冷缓存同构高并发锁问题**：隔离实测确认 `huacnlee/cargo v0.103.0-3` 在共享缓存完全为空且 5 个完全一致的 worktree 同刻并发 `cargo build` 时，可能触发单元 `.lock` 文件 AB-BA `flock` 死锁或部分进程退出码 `101`（首个 worktree 预热后其余并发可稳定复用）。Yuki 不在外部自造锁封装，而是通过文档明示并在上游修复后允许用户通过主机面板更新或回退版本。
3. **跨平台验证边界**：当前端到端真机实测覆盖 `linux-x86_64`（glibc）上的独立基准与真实 Claude Code / Codex Worker；macOS、Linux arm64、Windows 与 musl 拒绝逻辑通过单测覆盖，后续若扩展平台支持需同步补充真机验证。

## 验证

- **核心管理与远端守护进程**：[`apps/remote/test/rust-acceleration.test.ts`](../../apps/remote/test/rust-acceleration.test.ts) 覆盖平台/musl 拒绝、SHA-256 与 tar 路径穿越校验、校验失败保留旧版、回退、卸载、缓存统计、远端 RPC 及 `process.env` 不可变性。
- **主机策略、任务恢复与 SSH 隔离**：[`apps/host/test/rust-acceleration.test.ts`](../../apps/host/test/rust-acceleration.test.ts) 覆盖默认关闭、项目三态覆盖、真实 git worktree 新建/恢复任务、版本变更重开、Codex 提示注入、`cursor`/`pi` 拒绝 `env` 降级与 SSH 实验室主机隔离；[`apps/host/test/session-resume.test.ts`](../../apps/host/test/session-resume.test.ts) 覆盖 Leader 强制 `env` 永不丢弃。
- **客户端界面与文案**：[`apps/client/test/rust-acceleration.test.tsx`](../../apps/client/test/rust-acceleration.test.tsx) 与 [`apps/client/test/i18n-messages.test.ts`](../../apps/client/test/i18n-messages.test.ts) 覆盖主机面板状态诚实展示、操作确认、PATH 遮蔽告警、SSH 离线态及双语词条一致性。
- **隔离基准与真实 Worker 实测**：详见 [`docs/rust-acceleration.md`](../rust-acceleration.md) 与 PR #132 记录。
