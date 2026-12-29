export const connectionMessages = {
  devboxPairPhone: ["Pair phone", "配对手机"],
  devboxPairFailed: [
    "Check that Yuki Host is running on this machine and connected to its relay.",
    "请确认这台机器上的 Yuki Host 已启动并连上中继。",
  ],
  devboxPairExpired: ["This code has expired.", "二维码已过期。"],
  devboxConnect: [
    "Open independent host (SSH first)",
    "打开独立主机（SSH 优先）",
  ],
  devboxSshOnly: ["Open independent host (SSH only)", "打开独立主机（仅 SSH）"],
  devboxForget: ["Forget pairing", "忘记配对"],
  devboxForgetHint: [
    "This removes the saved keys from this device. Pair again to reconnect. Revoke access on the host separately.",
    "这会从此设备移除保存的密钥。下次连接需要重新配对。如需撤销权限，请在主机上操作。",
  ],
  devboxHosts: ["Paired hosts", "已配对主机"],
  devboxSite: ["Back to this site", "返回当前站点"],
  devboxAccess: ["Device access was denied", "设备访问被拒绝"],
  devboxAccessHint: [
    "Check access on the host and pair again if needed.",
    "请检查主机上的设备授权，必要时重新配对。",
  ],
  devboxIdentity: ["Could not verify the host", "无法验证主机身份"],
  devboxIdentityHint: [
    "Verify the host identity before pairing again.",
    "请核对主机身份后再重新配对。",
  ],
  devboxSshError: ["Could not connect over SSH", "SSH 连接失败"],
  devboxSshHint: [
    "Check SSH access, the host key and the Devbox service.",
    "请检查 SSH 登录权限、主机指纹和 Devbox 服务。",
  ],
  devboxLocal: ["Back to this computer", "返回本机"],
  devboxRelay: ["Use relay", "通过中继连接"],
  devboxConnected: ["Current host", "当前主机"],
  devboxOpen: ["Switch host", "切换主机"],
  devboxStorageError: ["Could not read paired hosts", "无法读取已配对主机"],

  connectIncompatible: ["Incompatible protocol versions", "通信协议版本不一致"],
  connectUpdateBoth: [
    "Update Yuki and the host, then retry.",
    "请更新 Yuki 和主机后重试。",
  ],
  connectCannotReach: ["Can't reach this address", "无法连接此地址"],
  connectCheckAddress: [
    "Check the address, that the host is running, and that this computer can reach it.",
    "请检查地址是否正确、主机是否在运行，以及本机能否连接到主机。",
  ],
  connectWrongHost: ["That isn't a Yuki host", "这不是 Yuki 主机"],
  connectCheckPort: ["Check the address and the port.", "请检查地址和端口。"],
  connectStartFailed: ["Yuki couldn't start the host", "Yuki 无法启动主机"],
  connectLocalRetryHint: ["Fix the issue and retry.", "修复问题后重试。"],
  connectDownloadOffline: [
    "Can't reach the download server",
    "无法连接下载服务器",
  ],
  connectRetryNetwork: ["Check the network and retry.", "检查网络后重试。"],
  connectChecksumFailure: ["The download didn't check out", "下载校验失败"],
  connectChecksumDetails: [
    "It doesn't match the release's SHA256SUMS, so it was deleted without running. Retry downloads it again.",
    "下载内容与该版本的 SHA256SUMS 不匹配。文件已删除，未运行。重试会重新下载。",
  ],
  connectLostTitle: ["Lost the connection to the host", "主机连接已断开"],
  connectAgentsContinue: [
    "Agents keep running on the host. This window goes back by itself once it answers.",
    "智能体仍在主机上运行。主机恢复响应后，此窗口会自动返回。",
  ],
  connectScannerUnavailableLink: [
    "This device can't scan. Paste the pairing link from your computer.",
    "此设备无法扫码，请粘贴电脑上的配对链接。",
  ],
  connectScannerPathHint: [
    "This computer · Settings → Remote access\nDevbox · Settings → Machines → ⋯ → Pair phone",
    "本机 · 设置 → 手机远程连接\nDevbox · 设置 → 机器 → ⋯ → 配对手机",
  ],
  connectPastePairingLink: ["Paste pairing link", "粘贴配对链接"],
  connectPairingLink: ["Pairing link", "配对链接"],
  connectPairingLinkPlaceholder: ["yuki://pair?v=2...", "yuki://pair?v=2..."],
  connectScanAnotherHost: ["Scan another host", "重新扫码配对"],
  connectStartingLocalHost: [
    "Starting Yuki on this computer",
    "正在本机启动 Yuki 服务",
  ],
  connectWebUnauthorized: [
    "This site requires authorization",
    "此站点需要授权",
  ],
  connectWebAuthorize: [
    "Open the link shown when the host started, then retry.",
    "请打开主机启动时显示的链接，再重试。",
  ],
  connectTokenWrongSentence: ["The token is wrong.", "令牌不正确。"],
  connectTokenWrong: ["The token is wrong", "令牌不正确"],
  connectAddressNotYuki: [
    "That address does not belong to a Yuki host.",
    "该地址不是 Yuki 主机。",
  ],
  connectNetworkFailed: ["The network connection failed.", "网络连接失败。"],
  connectInvalidCode: [
    "That isn't a Yuki connect code.",
    "这不是有效的 Yuki 连接码。",
  ],
  connectPairingExpired: [
    "Pairing expired. Generate a new code on your computer",
    "配对已过期，请在电脑上生成新的二维码",
  ],
  connectScanComputerCode: [
    "Scan the code on your computer",
    "扫描电脑上的二维码",
  ],
  connectEnterHttpAddress: [
    "Enter an HTTP or HTTPS host address.",
    "请输入 HTTP 或 HTTPS 主机地址。",
  ],
  connectNoPagePath: [
    "Use the host address without a page path.",
    "请填写不带页面路径的主机地址。",
  ],
  connectHostFirst: ["Connect to a host first.", "请先连接主机。"],
  cantReachThisHost: ["Can't reach this host", "无法连接此主机"],
  connecting: ["Connecting", "正在连接…"],
  connectToOneHostReachEvery: [
    "Connect to one host, reach every machine",
    "连接一台主机，即可访问所有机器",
  ],
  hostUpdateInProgress: ["Host update in progress", "主机正在更新"],
  lastOnline: [
    " · Last online {{toLocaleTimeString}}",
    " · 上次在线 {{toLocaleTimeString}}",
  ],
  loadingYuki: ["Loading Yuki", "正在加载 Yuki"],
  localHostCheckFailed: [
    "Couldn't check the local Yuki host.",
    "无法检查本机 Yuki 主机。",
  ],
  localHostCouldNotStart: ["The host couldn't start.", "主机无法启动。"],
  localHostMissingModule: [
    "The bundled host couldn't find a required module.",
    "内置主机找不到启动所需的模块。",
  ],
  localHostExitedEarly: [
    "The host exited before it was ready.",
    "主机在就绪前就退出了。",
  ],
  localHostFlatpak: [
    "Yuki does not support running the host inside Flatpak.",
    "Yuki 暂不支持在 Flatpak 内启动主机。",
  ],
  localHostInstallFirst: [
    "Couldn't start the Yuki host on this computer.",
    "没能在这台电脑上启动 Yuki 主机。",
  ],
  localHostStartTimeout: [
    "The host didn't start in time.",
    "主机未在时限内启动。",
  ],
  thePhoneIsOnlyAScreen: [
    "The phone is only a screen. Agents, memory and conversations stay on your machines",
    "手机仅用于访问。智能体、记忆和对话数据仍保存在你的机器上",
  ],
  updatingTheHost: ["Updating the host", "正在更新主机"],
  yourMachinesInYourPocket: [
    "Your machines, in your pocket",
    "随身访问你的机器",
  ],
} as const;
