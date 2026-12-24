export const connectionMessages = {
  connectCannotReach: ["Can't reach this address", "无法连接此地址"],
  connectCheckAddress: [
    "Check the address, that the host is running, and that this computer can reach it.",
    "请检查地址是否正确、主机是否在运行，以及本机能否连接到主机。",
  ],
  connectWrongHost: ["That isn't a Yuki host", "这不是 Yuki 主机"],
  connectCheckPort: ["Check the address and the port.", "请检查地址和端口。"],
  connectStartFailed: ["Yuki couldn't start the host", "Yuki 无法启动主机"],
  connectFixOrSwitch: [
    "Fix it and retry, or connect to an existing host.",
    "修复后重试，或连接已有主机。",
  ],
  connectLocalRetryHint: ["Fix the issue and retry.", "修复问题后重试。"],
  connectDownloadOffline: [
    "Can't reach the download server",
    "无法连接下载服务器",
  ],
  connectRetryNetwork: [
    "Check the network and retry, or connect to an existing host.",
    "检查网络后重试，或连接已有主机。",
  ],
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
  connectScannerUnavailable: [
    "This device can't scan. Paste the connect link or fill in the form.",
    "此设备无法扫码。请粘贴连接链接，或填写表单。",
  ],
  connectScannerUnavailableLink: [
    "This device can't scan. Paste the pairing link from your computer.",
    "此设备无法扫码，请粘贴电脑上的配对链接。",
  ],
  connectScannerPathHint: ["Settings → Remote access", "设置 → 手机远程连接"],
  connectPastePairingLink: ["Paste pairing link", "粘贴配对链接"],
  connectPairingLink: ["Pairing link", "配对链接"],
  connectPairingLinkPlaceholder: ["yuki://pair?v=2...", "yuki://pair?v=2..."],
  connectScanAnotherHost: ["Scan another host", "重新扫码配对"],
  connectStartingLocalHost: [
    "Starting Yuki on this computer",
    "正在本机启动 Yuki 服务",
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
  connectCouldNotOpenAddress: [
    "The host address could not be opened.",
    "无法打开该主机地址。",
  ],
  cantReachThisHost: ["Can't reach this host", "无法连接此主机"],
  changeConnection: ["Change connection", "更改连接"],
  connecting: ["Connecting", "正在连接…"],
  connectToAnExistingHost: ["Connect to an existing host", "连接现有主机"],
  connectToOneHostReachEvery: [
    "Connect to one host, reach every machine",
    "连接一台主机，即可访问所有机器",
  ],
  downloadingTheHost: ["Downloading the host", "正在下载主机"],
  findingARelease: ["Finding a release…", "正在查找版本…"],
  flatpakLocalHostFooter: [
    "Running inside Flatpak. Start the Yuki host on your host OS so agents can reach your projects and tools.",
    "当前运行于 Flatpak 沙箱。请在宿主机启动 Yuki 主机，以便智能体访问你的项目和本地工具。",
  ],
  flatpakLocalHostUnavailable: [
    "Unavailable inside Flatpak. Start the Yuki host on your system and connect to it below (e.g. http://127.0.0.1:8788).",
    "Flatpak 沙箱内无法启动本机主机。请在宿主机启动 Yuki 主机并在下方连接（如 http://127.0.0.1:8788）。",
  ],
  getANewLinkFromThe: [
    "Get a new link from the host: Settings → Remote access",
    "从主机获取新链接：设置 → 手机远程连接",
  ],
  hostAddressOrLink: ["Host address or Yuki link", "主机地址或 Yuki 链接"],
  hostToken: ["Host token", "主机令牌"],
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
    "Start the Yuki host on your system and connect to it instead of starting a host inside Flatpak.",
    "请在系统上启动 Yuki 主机并连接它，不要在 Flatpak 里启动主机。",
  ],
  localHostInstallFirst: [
    "Couldn't start the Yuki host on this computer.",
    "没能在这台电脑上启动 Yuki 主机。",
  ],
  localHostStartTimeout: [
    "The host didn't start in time.",
    "主机未在时限内启动。",
  ],
  localHostTokenFile: [
    "Enter the local host's token under Change connection.",
    "请在「更改连接」里填写本机主机的令牌。",
  ],
  onlyTheFirstTimeAfterThis: [
    "Only the first time. After this the host updates on its own from Settings",
    "仅首次需要下载。之后可在设置中更新主机",
  ],
  runOnThisComputer: ["Run on this computer", "在本机运行"],
  theHostAndItsDataStay: [
    "The host and its data stay on this computer",
    "主机和数据保留在这台电脑上",
  ],
  thePhoneIsOnlyAScreen: [
    "The phone is only a screen. Agents, memory and conversations stay on your machines",
    "手机仅用于访问。智能体、记忆和对话数据仍保存在你的机器上",
  ],
  theTwoKeepSeparateDataSwitching: [
    "The two keep separate data. Switching doesn't move anything",
    "两台主机的数据各自保存，切换时不会迁移数据",
  ],
  thisComputerIsOnlyAScreen: [
    "This computer is only a screen. Data stays on that host",
    "此电脑仅用于访问，数据保留在主机上",
  ],
  updatingTheHost: ["Updating the host", "正在更新主机"],
  useAnotherHost: ["Use another host", "使用其他主机"],
  whereShouldHostRun: ["Where should the host run?", "主机在哪里运行？"],
  yourMachinesInYourPocket: [
    "Your machines, in your pocket",
    "随身访问你的机器",
  ],
} as const;
