export const updatesMessages = {
  // ---- Settings › Update: where the checkout stands
  updateBehindCount: ["{{count}} new commits", "{{count}} 个新提交"],
  updateBehindOne: ["1 new commit", "1 个新提交"],
  updateCheckAgain: ["Check again", "再检查一次"],
  updateCheckFailed: ["Couldn't check for updates", "无法检查更新"],
  updateCannotHere: [
    "This checkout can't be updated from here",
    "这份检出不能在这里更新",
  ],
  updateCannotForNow: ["Can't update for now", "暂时不能更新"],
  updateNeverChecked: ["Not checked yet", "还没有检查过"],
  updateRunningNow: ["An update is under way", "更新正在进行"],
  updateCheckedAt: ["Checked {{time}}", "{{time}} 检查过"],
  updateUpToDate: ["No new commits", "没有新提交"],
  updateMainHost: ["Main host", "主服务"],
  updateHostRunning: ["Host running {{commit}}", "主机正在运行 {{commit}}"],
  updateHostUnknown: ["Host commit unknown", "无法确认主机正在运行的提交"],
  updateHostCheckout: ["Host checkout", "主机检出"],
  updateCheckout: ["Checkout · {{name}}", "主机检出 · {{name}}"],
  updateApp: ["App {{version}}", "应用版本 {{version}}"],
  updateAppUnknown: ["App version unknown", "应用版本未知"],
  updateBuild: ["Build {{build}}", "构建号 {{build}}"],
  macTitle: ["Update app and host", "更新应用和主机"],
  macLegacy: [
    "Check the host first. Older hosts need a separate update before both can update together.",
    "请先检查主机。旧版主机需先单独更新一次，之后才能一起更新。",
  ],
  macHostOnly: [
    "Update both to the latest signed release. Updating just the host leaves this app unchanged.",
    "可一起更新到最新的签名版本。只更新主机会保留当前应用。",
  ],
  macConfirm: [
    "Save your work first. Yuki will verify the download, wait for host work to finish and restart the host if needed. The app will then close and reopen if it needs an update.",
    "请先保存工作。Yuki 会校验下载，等待任务结束，按需重启主机。应用有新版时会自动退出并重新打开。",
  ],
  macProceed: ["Update both", "一起更新"],
  macChecking: ["Checking the signed release…", "正在检查签名版本…"],
  macDownloading: [
    "Downloading and verifying {{version}}…",
    "正在下载并校验 {{version}}…",
  ],
  macVerifying: [
    "Waiting for the host to confirm its running version…",
    "正在等待主机确认运行版本…",
  ],
  macInstalling: [
    "Reopening Yuki {{version}}…",
    "正在重新打开 Yuki {{version}}…",
  ],
  macStop: ["Keep this app open", "保留当前应用"],
  macCurrent: [
    "App {{version}} and host are both running {{commit}}.",
    "应用 {{version}} 和主机都在运行 {{commit}}。",
  ],
  macUnsaved: [
    "Save workspace files, send or cancel annotations, and finish pending messages and uploads first.",
    "请先保存工作区文件，发送或取消批注，并处理未完成的消息和上传。",
  ],
  macReadOnly: [
    "Install a writable copy of Yuki and try again.",
    "请把 Yuki 安装到可写目录后重试。",
  ],
  macReleaseMismatch: [
    "Check the release and the host branch. The release must match the latest upstream commit.",
    "请核对发布版本与主机分支，发布版本应与上游最新提交一致。",
  ],
  macCheckFailed: ["Could not check for updates.", "无法检查更新。"],
  macDownloadFailed: [
    "Download or verification failed. Neither app nor host changed.",
    "下载或校验失败，应用和主机均未更改。",
  ],
  macHostUnverified: [
    "Host version unconfirmed. The app stayed open. Check the last host result.",
    "未确认主机版本，应用已保持打开。请查看上次主机更新结果。",
  ],
  macInstallFailed: [
    "Host ready. App installation failed. Check the installed version and try again.",
    "主机已就绪，应用安装失败。请核对安装版本后重试。",
  ],
  macLaunchFailed: [
    "Could not confirm both versions after reopening. Check the app version and the running host commit.",
    "重新打开后未能确认两端版本。请核对应用版本和主机运行提交。",
  ],
  updateNative: [
    "This app stays open. To update it, save your work and install a new build separately.",
    "应用会保持打开。要更新应用，请保存工作后单独安装新版。",
  ],
  updateDevelopment: [
    "This development app stays open. To update it, save your work and run it again from updated source.",
    "开发版应用会保持打开。要更新应用，请保存工作后用新源码重新启动。",
  ],
  updateVerifyHost: [
    "Check the running host commit in Settings before trying again.",
    "请先在设置中核对主机正在运行的提交，再决定是否重试。",
  ],
  updateUnconfirmed: ["Host update unconfirmed", "主机更新结果未确认"],
  updateFrom: ["From {{commit}}", "原提交 {{commit}}"],
  updateLast: ["Last update · {{result}}", "上次更新 · {{result}}"],
  updateAvailable: ["Host update available", "主机有可用更新"],
  updateChecking: ["Checking…", "正在检查…"],
  checkForUpdates: ["Check for updates", "检查更新"],
  whatsNew: ["What's new", "更新内容"],
  updateMoreCommits: ["and {{count}} more", "还有 {{count}} 个"],
  updateAndRestart: ["Update and restart host", "更新并重启主机"],
  updateRestartTo: ["Restart to finish", "重启以完成更新"],
  // ---- The remote program on the SSH hosts
  updateRemotePrograms: ["Remote program on SSH hosts", "SSH 主机上的远端程序"],
  updateRemoteCurrent: ["Up to date", "已是最新"],
  updateRemotePending: [
    "Update waiting for its sessions to end",
    "有更新等着，会话结束后换",
  ],
  updateRemoteOlder: [
    "Another build; changed at the next connection",
    "是另一个构建，下次连接时换",
  ],
  updateRemoteOffline: ["Not connected", "没连着"],
  updateWebOwn: [
    "The web client is served from {{dir}}, which is yours: update it won't touch it, so build it again by hand",
    "网页客户端来自你给的 {{dir}}，更新不会动它，更新后要自己重新打包",
  ],
  // ---- Why it can't be updated from here
  updateBlockNoGit: [
    "This host doesn't run from a git working tree, so it can't update itself. Update its files by hand and start it again.",
    "这个主机不是从 git 检出里跑的，更新不了自己。手动更新它的文件后再启动。",
  ],
  updateBlockDetached: [
    "The checkout isn't on a branch. Run “git switch main” in it (or the branch you run from), then start the host again.",
    "检出不在分支上。在里面运行 “git switch main”（或你运行的那个分支），再重新启动主机。",
  ],
  updateBlockNoUpstream: [
    "The branch has no upstream. Set one, for example with “git branch --set-upstream-to=origin/main”, then check again.",
    "这个分支没有上游。先设一个，例如 “git branch --set-upstream-to=origin/main”，再检查一次。",
  ],
  updateBlockDirty: [
    "The checkout has changes not committed. Commit or stash them, then check again:",
    "检出里有没提交的改动。先提交或暂存，再检查一次：",
  ],
  updateBlockAhead: [
    "{{count}} commits here aren't pushed. Push them first: an update only moves the branch forward.",
    "这里有 {{count}} 个提交没推送。先推送：更新只把分支往前移。",
  ],
  updateBlockDev: [
    "The host runs under pnpm dev, which restarts it on every change. Updates can be checked here, not started.",
    "主机跑在 pnpm dev 下，每次改动都会重启它。这里只能检查更新，不能开始。",
  ],
  updateBlockNoSupervisor: [
    "The host wasn't started by “pnpm start”, so nothing would restart it. Start it that way to update from here.",
    "主机不是由 “pnpm start” 启动的，更新后没人重启它。用 “pnpm start” 启动后才能在这里更新。",
  ],
  updateBlockStatusUnreadable: [
    "The host can't read its update status file (upgrade-status.json in its data directory), so it won't start another update. If none is going on, take that file away and check again.",
    "主机读不出自己的更新状态文件（数据目录里的 upgrade-status.json），所以不会再开始新的更新。如果没有更新在进行，把这个文件拿走再检查一次。",
  ],
  // ---- Asking before the restart
  updateConfirmTitle: [
    "Update the host to {{commit}} and restart it?",
    "将主机更新到 {{commit}} 并重启？",
  ],
  theRestartWouldStop: ["The restart would stop:", "重启会中断这些工作："],
  updateBusyCount: [
    "On the connected host: {{tasks}} running tasks, {{replies}} replies being written",
    "所连主机上：{{tasks}} 个任务在跑，{{replies}} 条回复写到一半",
  ],
  updateRemoteKeepsOn: [
    "Runs on SSH hosts keep going and are read again after the restart. The remote program is updated with the host.",
    "SSH 主机上的运行不受影响，重连后接着读。远端程序会跟着主机一起换。",
  ],
  updateHostAway: [
    "The host is away for a few seconds while it restarts.",
    "重启期间主机会断开几秒。",
  ],
  updateNothingLost: [
    "The data is backed up first; if the new version doesn't hold, Yuki goes back to this commit and to its data.",
    "更新前会先备份数据；新版本起不来的话，Yuki 会退回这个提交和它的数据。",
  ],
  updateWhenTheyFinish: ["Wait for them, then restart", "等它们做完再重启"],
  restartNow: ["Restart now", "现在重启"],
  cancelUpdate: ["Cancel update", "取消更新"],
  // ---- The update under way: the steps, in order
  updateStepWait: ["Wait for work", "等在跑的活"],
  updateStepFetch: ["Fetch", "拉取"],
  updateStepInstall: ["Install dependencies", "装依赖"],
  updateStepBuild: ["Build", "打包"],
  updateStepRestart: ["Restart", "重启"],
  updateStepCheck: ["Check", "检查"],
  updateScreenTitle: ["Updating the host", "正在更新主机"],
  updateScreenSub: [
    "The host goes on serving until the restart, then is away for a few seconds",
    "重启之前主机照常服务，重启时断开几秒",
  ],
  updateWaitingFor: ["Waiting for: {{names}}", "正在等待：{{names}}"],
  updateScreenRollingBack: [
    "The new version didn't hold. Putting {{commit}} back.",
    "新版本没能正常运行，正在换回 {{commit}}。",
  ],
  updateScreenFoot: [
    "This window reconnects by itself when the host is back. {{elapsed}}",
    "主机恢复后，这个窗口会自动重新连接。{{elapsed}}",
  ],
  updateScreenSlowSub: [
    "The host hasn't answered for 5 minutes. Still reconnecting. Check the host terminal for the update result.",
    "主机已超过 5 分钟没有响应，仍在尝试重连。请查看启动主机的终端，确认更新结果。",
  ],
  updateStillTrying: [
    "Still trying to reconnect · {{elapsed}}",
    "仍在尝试重新连接 · {{elapsed}}",
  ],
  // ---- How it ended
  updateDoneTitle: ["Host updated to {{commit}}", "主机已更新到 {{commit}}"],
  updateDoneBody: ["Reloading this page.", "正在重新加载页面。"],
  updateManualReload: [
    "The host updated, but this page hasn't switched. Choose Reload or refresh this tab in your browser.",
    "主机已更新，当前页面未能自动切换。请点「重新加载」，或用浏览器刷新当前标签页。",
  ],
  updateReload: ["Reload", "重新加载"],
  updateFailedStatus: ["Update failed", "更新失败"],
  updateFailedBody: [
    "Check the error below before trying the update again.",
    "请先根据下方错误排查原因，再尝试更新。",
  ],
  updateRolledBackStatus: ["Went back to {{commit}}", "已退回 {{commit}}"],
  updateRolledBackScreenTitle: [
    "The update to {{commit}} didn't hold",
    "没能更新到 {{commit}}",
  ],
  updateRolledBackScreenBody: [
    "Yuki went back to {{from}}. Check the error below before trying again.",
    "Yuki 已退回 {{from}}。请先根据下方错误排查原因，再尝试更新。",
  ],
  updateCancelledStatus: ["Update cancelled", "更新已取消"],
  updateCancelledBody: [
    "Nothing changed. The host stayed on {{commit}}.",
    "主机没有任何改动，仍是 {{commit}}。",
  ],
  updateLostStatus: ["Update interrupted", "更新被中断"],
  updateLostTitle: ["The update stopped partway", "更新中途停止了"],
  updateLostBody: [
    "The update process stopped. Check the current version before trying again.",
    "更新进程已退出。请先检查主机当前版本，再决定是否重试。",
  ],
  updateBrokenStatus: ["Needs a hand", "需要人工处理"],
  updateBrokenTitle: ["The host needs a hand", "主机需要人工处理"],
  updateBrokenBody: [
    "The update to {{to}} failed, and putting {{from}} back failed too.",
    "更新到 {{to}} 失败，退回 {{from}} 也失败了。",
  ],
  updateWhatToDo: ["What to do", "怎么办"],
  updateBrokenNext: [
    "Check the host terminal for recovery instructions. Confirm that a backup exists before restoring any data.",
    "请查看启动主机的终端中的恢复说明。在恢复数据前，先确认备份是否存在。",
  ],
  backToYuki: ["Back to Yuki", "回到 Yuki"],
  busyTaskUpdate: ["Task #{{number}} {{name}}", "任务 #{{number}} {{name}}"],
  busyReplyUpdate: ["Reply {{name}}", "回复 {{name}}"],
} as const;
