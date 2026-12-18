export const rustAccelerationMessages = {
  rustAccelTitle: [
    "Rust build acceleration (huacnlee/cargo)",
    "Rust 构建加速（huacnlee/cargo）",
  ],
  rustAccelSubtitle: [
    "Shares Cargo build output across Git worktrees in a private Yuki binary directory without modifying official ~/.cargo/bin or rustup.",
    "通过 Yuki 私有目录管理 huacnlee/cargo，在不同 Git worktree 间共享编译产物，不修改官方 ~/.cargo/bin 与 rustup。",
  ],
  rustAccelEnable: ["Enable on this host", "在此主机启用"],
  rustAccelEnableHint: [
    "Off by default. Projects set to follow host will use this host's huacnlee/cargo.",
    "默认关闭。设为「跟随主机」的项目会按此开关使用该主机的 huacnlee/cargo。",
  ],
  rustAccelStatusActive: ["Active", "已启用"],
  rustAccelStatusDisabled: ["Installed · Off", "已安装 · 未启用"],
  rustAccelStatusNotInstalled: ["Not installed", "未安装"],
  rustAccelStatusOffline: ["Host offline", "主机离线"],
  rustAccelStatusUnsupported: ["Unsupported", "不支持"],
  rustAccelManagedVersion: ["Managed binary", "托管版本"],
  rustAccelOfficialToolchain: ["Official Rust", "官方工具链"],
  rustAccelOfficialMissing: ["Not detected", "未检测到"],
  rustAccelCacheUsage: ["Shared cache", "共享缓存占用"],
  rustAccelCacheEmpty: ["0 B (not created)", "0 B（尚未生成）"],
  rustAccelCacheBreakdown: [
    "{{total}} (shared deps {{shared}} · {{count}} projects {{projects}})",
    "{{total}}（共享依赖 {{shared}} · {{count}} 个项目 {{projects}}）",
  ],
  rustAccelUpdateAvailable: [
    "Update available: v{{version}}",
    "有新版本可更新：v{{version}}",
  ],
  rustAccelUpToDate: ["Up to date", "已是最新版本"],
  rustAccelPreviousVersion: [
    "Previous: v{{version}}",
    "可回退版本：v{{version}}",
  ],
  rustAccelDetect: ["Detect", "检测"],
  rustAccelChecking: ["Checking…", "检测中…"],
  rustAccelInstall: ["Install", "安装"],
  rustAccelInstalling: ["Installing…", "安装中…"],
  rustAccelUpdate: ["Update", "更新"],
  rustAccelUpdating: ["Updating…", "更新中…"],
  rustAccelRollback: ["Roll back to v{{version}}", "回退到 v{{version}}"],
  rustAccelRollingBack: ["Rolling back…", "回退中…"],
  rustAccelUninstall: ["Uninstall", "卸载"],
  rustAccelUninstalling: ["Uninstalling…", "卸载中…"],
  rustAccelUninstallTitle: [
    "Uninstall huacnlee/cargo from {{name}}?",
    "从 {{name}} 卸载 huacnlee/cargo？",
  ],
  rustAccelUninstallDesc: [
    "Removes Yuki's private huacnlee/cargo binaries and turns off Rust acceleration on this host. Official ~/.cargo/bin, rustup, and ~/.cargo/targets stay untouched.",
    "将移除 Yuki 私有目录下的 huacnlee/cargo 二进制并关闭此主机的 Rust 加速。官方 ~/.cargo/bin、rustup 和 ~/.cargo/targets 不会被修改。",
  ],
  rustAccelOfflineHint: [
    "Connect this SSH host first to detect, install, or manage huacnlee/cargo.",
    "请先连接该 SSH 主机，再检测、安装或管理 huacnlee/cargo。",
  ],
  rustAccelPathShadowTitle: [
    "Login shell reorders PATH",
    "登录 shell 会重排 PATH",
  ],
  rustAccelPathShadowDesc: [
    "Your login shell resolves bare `cargo` to {{path}} ahead of injected PATH (affecting login-shell runtimes such as Codex). Yuki injects $CARGO and instructs Workers to use it when shadowed.",
    "当前主机的登录 shell 会将 `cargo` 优先解析到 {{path}}（影响 Codex 等使用登录 shell 的运行时）。Yuki 会注入 $CARGO 并提示 Worker 在 PATH 被覆盖时直接调用 $CARGO。",
  ],
  rustAccelCaveatNote: [
    "Background auto-update and default nightly Cranelift are disabled. Note: huacnlee/cargo ignores --target-dir / CARGO_TARGET_DIR and its GC may clean idle stock artifacts under ./target after 1 hour.",
    "已禁用 fork 后台自更新与默认 nightly Cranelift。注意：huacnlee/cargo 会忽略 --target-dir / CARGO_TARGET_DIR，且其 GC 可能在闲置 1 小时后清理 ./target 下的官方构建产物。",
  ],
  rustAccelActionFailed: [
    "Rust acceleration action failed",
    "Rust 加速操作失败",
  ],
  rustAccelInstalledToast: [
    "Installed huacnlee/cargo v{{version}}",
    "已安装 huacnlee/cargo v{{version}}",
  ],
  rustAccelUpdatedToast: [
    "Updated huacnlee/cargo to v{{version}}",
    "已更新 huacnlee/cargo 到 v{{version}}",
  ],
  rustAccelAlreadyLatestToast: [
    "huacnlee/cargo is already up to date",
    "huacnlee/cargo 已是最新版本",
  ],
  rustAccelRolledBackToast: [
    "Rolled back to huacnlee/cargo v{{version}}",
    "已回退到 huacnlee/cargo v{{version}}",
  ],
  rustAccelUninstalledToast: [
    "Uninstalled huacnlee/cargo",
    "已卸载 huacnlee/cargo",
  ],

  /* Project-level override */
  projectRustAccelSection: ["Rust build acceleration", "Rust 构建加速"],
  projectRustAccelMode: ["Mode", "策略"],
  projectRustAccelInherit: ["Follow host", "跟随主机"],
  projectRustAccelEnabled: ["Enabled", "启用"],
  projectRustAccelDisabled: ["Disabled", "禁用"],
  projectRustAccelEffectiveActive: [
    "Active for Worker sessions (huacnlee/cargo v{{version}})",
    "将对 Worker 会话生效（huacnlee/cargo v{{version}}）",
  ],
  projectRustAccelEffectiveDisabledByProject: [
    "Disabled for this project (uses official Cargo)",
    "此项目已禁用（使用官方 Cargo）",
  ],
  projectRustAccelEffectiveDisabledByHost: [
    "Inactive (host acceleration is off)",
    "未生效（所属主机默认关闭）",
  ],
  projectRustAccelEffectiveNotInstalled: [
    "Not active: huacnlee/cargo is not installed on this host yet.",
    "未生效：所属主机尚未安装 huacnlee/cargo。",
  ],
  projectRustAccelEffectiveOffline: [
    "SSH host is offline; will resolve on the host once connected.",
    "SSH 主机当前离线，连接后将按主机状态解析。",
  ],
  projectRustAccelEffectiveUnsupported: [
    "Unavailable on this host.",
    "所属主机不支持此功能。",
  ],
  projectRustAccelEffectiveLoading: [
    "Checking host status…",
    "正在检测主机状态…",
  ],
} as const;
