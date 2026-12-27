import { expect, open, test } from "nsh/test";
const fixture = "./fixtures/layerfs.tsx";
test("installs only on the selected machine and leaves offline SSH hosts alone", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1024,
    height: 850,
    locale: "en-US",
  });
  await app.waitFor("label:Install and enable");
  await app.waitFor("label:Enable LayerFS");
  await app.waitFor("text:Connect this machine to manage LayerFS");
  await app.waitFor(
    "text:Ask an administrator to install FUSE 3 and allow access to /dev/fuse",
  );
  await app.press("label:Install and enable");
  await app.waitFor("label:Disable LayerFS");
  expect(app.texts().join(" ")).toContain("layerfs.install local");
  await app.press("label:Disable LayerFS");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("layerfs.disable local"),
  );
  await app.press("label:Enable LayerFS >> nth=1");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("layerfs.install dev"),
  );
  expect(app.texts().join(" ")).not.toContain("unreachable");
});
test("shows Chinese controls on a phone", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 890,
    locale: "zh-CN",
  });
  await app.waitFor("label:安装并启用");
  await app.press("label:安装并启用");
  await app.waitFor("label:停用 LayerFS");
});

test("guides a phone through a missing helper, device access and package setup before install", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 890,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/guide",
  });
  await app.waitFor("label:查看命令");
  expect(app.shows("text:Ubuntu 24.04")).toBe(false);
  await app.press("label:查看命令");
  await app.waitFor("text:Ubuntu 24.04");
  await app.waitFor("text:共享基线与快照");
  await app.waitFor("text:1.0 MB");
  await app.waitFor("text:写入层（3 个）");
  await app.waitFor("text:512.0 KB");
  await app.waitFor("text:数据库占用合计");
  await app.waitFor("text:1.5 MB");
  await app.waitFor("text:sudo apt install fuse3");
  await app.press("label:复制命令");
  await app.waitFor("label:已复制");
  await app.press("label:重新检查");
  await app.waitFor("text:请管理员允许当前账号读写 /dev/fuse");
  expect(app.shows("label:复制命令")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("数据库占用合计");
  await app.press("label:重新检查");
  await app.waitFor("text:暂无适用的安装包，请联系 Yuki 管理员提供离线包");
  await app.waitFor("label:查看安装说明");
  expect(app.shows("label:安装并启用")).toBe(false);
  await app.press("label:重新检查");
  await app.waitFor("label:安装并启用");
  expect(app.texts().join(" ")).not.toContain("layerfs.install ");
  await app.press("label:安装并启用");
  await app.waitFor("label:停用 LayerFS");
  expect(app.texts().join(" ")).toContain("layerfs.install dev");
});

test("keeps setup failures visible after inspection and retries on the same machine", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1024,
    height: 920,
    locale: "en-US",
    urlScheme: "yuki://fixture/retry",
  });
  await app.waitFor("label:Install and enable");
  await app.press("label:Install and enable");
  for (const reason of [
    "Could not get or unpack LayerFS. Check the connection and disk space",
    "Package verification failed. Ask the Yuki administrator to check the package",
    "Mount check failed. Settings are unchanged. Ask an administrator to check mount permissions",
  ]) {
    await app.waitFor("text:" + reason);
    expect(app.shows("label:Disable LayerFS")).toBe(false);
    await app.press("label:Retry setup");
  }
  await app.waitFor("label:Disable LayerFS");
  expect(app.texts().join(" ")).not.toContain("layerfs.install dev");
});

test("opens the returned installation task without interrupting a chat", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1024,
    height: 850,
    locale: "en-US",
    urlScheme: "yuki://fixture/ask",
  });
  await app.waitFor("label:Ask the agent to install");
  expect(app.shows("label:Ask the agent to install >> nth=1")).toBe(false);
  await app.press("label:Ask the agent to install");
  await app.waitFor("text:opened:task-37");
  const texts = app.texts().join(" ");
  expect(texts).toContain("layerfs.installTask local");
  expect(texts).not.toContain("conversations.");
  expect(texts).toContain(
    "https://github.com/Ephemeral-AI-Lab/layerfs/blob/v2.0.1/docs/install/README.md",
  );
  for (const term of [
    "at tag v2.0.1",
    "Linux bundle",
    "sudo",
    "system package",
    "image pull",
    "Stop on refusal",
    "/dev/fuse",
    "fusermount3",
    "PATH",
    "layerfs --version",
    "verify the mount",
  ])
    expect(texts).toContain(term);
  expect(texts).not.toContain("layerfs.install local");
  await app.press("id:layerfs-local >> label:Check again");
  await app.waitFor("label:Verify mount");
  await app.press("label:Verify mount");
  await app.waitFor("label:Disable LayerFS");
  expect(app.texts().join(" ")).toContain("layerfs.install local");
});

test("keeps the project on a phone and recovers after a failed request", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 890,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/ask-project-fail",
  });
  await app.waitFor("label:让智能体来安装");
  await app.press("label:让智能体来安装");
  await app.waitFor("text:没能打开安装任务，请检查连接");
  await app.press("label:让智能体来安装");
  await app.waitFor("text:opened:task-37");
  const texts = app.texts().join(" ");
  expect(texts).toContain("layerfs.installTask local");
  expect(texts).toContain("site 安装 LayerFS");
  expect(texts).toContain("使用 v2.0.1 标签");
  expect(texts).not.toContain("conversations.");
});

for (const action of ["switch", "leave"]) {
  test(
    "ignores repeated clicks and late installation replies after " + action,
    async () => {
      const app = await open(fixture, {
        platform: "macos",
        width: 1024,
        height: 900,
        locale: "en-US",
        urlScheme: "yuki://fixture/ask-slow",
      });
      const button = "label:Ask the agent to install";
      await app.waitFor(button);
      await app.press(button);
      expect(app.accessibility(button)?.disabled).toBe(true);
      await app.press("id:" + action);
      await app.press("id:release");
      await app.waitUntil(() => app.texts().join(" ").includes("Linux bundle"));
      expect(app.texts().join(" ")).not.toContain("opened:");
      expect(
        app
          .texts()
          .join(" ")
          .match(/layerfs\.installTask/g),
      ).toHaveLength(1);
    },
  );
}

test("an older host keeps the package instructions without a chat fallback", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 890,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/ask-old",
  });
  await app.waitFor("text:暂无适用的安装包，请联系 Yuki 管理员提供离线包");
  expect(app.shows("label:让智能体来安装")).toBe(false);
});
test("offers the host's project choices before asking for a local Worker", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 890,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/ask-choose-worker",
  });
  await app.waitFor("label:让智能体来安装");
  await app.press("label:让智能体来安装");
  await app.waitFor("label:Website");
  await app.press("label:Website");
  await app.waitFor("text:请选择本机可用的执行者，或在设置里配置运行方式");
  expect(app.texts().join(" ")).not.toContain("opened:");
});

for (const width of [1440, 390]) {
  test(
    "opens the installation task over settings and returns with the original draft at " +
      width,
    async () => {
      const phone = width === 390;
      const app = await open("./fixtures/inbox-navigation.tsx", {
        platform: phone ? "ios" : "macos",
        width,
        height: 900,
        locale: "en-US",
        storage: { messages: "layer" },
      });
      await app.waitFor("text:Core team");
      if (phone) await app.press("text:Core team");
      await app.waitFor("id:editor");
      await app.type("id:editor", "keep this draft");
      if (phone) {
        await app.press("label:Back");
        await app.press("label:More");
      }
      await app.press("label:Settings");
      await app.waitFor("label:Beta");
      await app.press("label:Beta");
      await app.waitFor("label:Ask the agent to install");
      await app.press("label:Ask the agent to install");
      await app.waitFor("id:task-chat");
      expect(app.texts().join(" ")).toContain("#37 Install LayerFS");
      expect(app.shows("id:settings-page")).toBe(false);
      expect(app.storage().ensured).toBe(undefined);
      expect(app.storage().sent).toBe(undefined);
      await app.waitUntil(() => !app.shows("id:toast"));
      await app.press("label:Back");
      if (phone) {
        await app.waitFor("label:Settings");
        await app.press("label:Chat");
        await app.press("text:Core team");
      }
      await app.waitUntil(() => app.value("id:editor") === "keep this draft");
    },
  );
}

for (const width of [1440, 390]) {
  test(
    "installation from project overview returns to the project at " + width,
    async () => {
      const app = await open("./fixtures/inbox-navigation.tsx", {
        platform: width === 390 ? "ios" : "macos",
        width,
        height: 900,
        locale: "en-US",
        storage: { messages: "layer" },
      });
      await app.waitFor("label:Projects");
      await app.press("label:Projects");
      await app.waitFor("text:Website");
      await app.press("text:Website");
      await app.waitFor("label:Ask the agent to install");
      await app.press("label:Ask the agent to install");
      await app.waitFor("id:task-chat");
      expect(app.texts().join(" ")).toContain("#37 Install LayerFS");
      expect(JSON.parse(app.storage().install ?? "{}").projectId).toBe("site");
      await app.press("id:task-chat >> label:Back");
      await app.waitFor("label:Ask the agent to install");
    },
  );
}

test("returns to the open project when settings covered its overview", async () => {
  const app = await open("./fixtures/inbox-navigation.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    locale: "en-US",
    storage: { messages: "layer" },
  });
  await app.waitFor("label:Projects");
  await app.press("label:Projects");
  await app.press("text:Website");
  await app.waitFor("label:Ask the agent to install");
  await app.press("label:Settings");
  await app.press("label:Beta");
  await app.waitFor("label:Ask the agent to install");
  await app.press("label:Ask the agent to install");
  await app.waitFor("id:task-chat");
  await app.press("id:task-chat >> label:Back");
  await app.waitFor("label:Ask the agent to install");
});

test("opens a temporary install chat directly on local, SSH, and needsFuse machines without project selection", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1024,
    height: 900,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/ask-chat",
  });
  await app.waitFor("id:layerfs-local >> label:让智能体来安装");
  await app.waitFor("id:layerfs-dev >> label:让智能体来安装");
  await app.waitFor("id:layerfs-blocked >> label:让智能体来安装");
  await app.waitFor(
    "text:这台机器还需配置 FUSE 3。可直接打开自由聊天让智能体在确认后处理，或手动复制命令",
  );
  await app.press("id:layerfs-local >> label:让智能体来安装");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("opened-chat:chat-local"),
  );
  expect(app.texts().join(" ")).toContain("layerfs.installChat local");
  expect(app.texts().join(" ")).not.toContain("layerfs.installTask");
  await app.press("id:layerfs-dev >> label:让智能体来安装");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("opened-chat:chat-dev"),
  );
  expect(app.texts().join(" ")).toContain("layerfs.installChat dev");
  await app.press("id:layerfs-blocked >> label:让智能体来安装");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("opened-chat:chat-blocked"),
  );
  expect(app.texts().join(" ")).toContain("layerfs.installChat blocked");
});

test("asks only for an agent on the machine when installChat reports no eligible agent", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 890,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/ask-chat-need-agent",
  });
  await app.waitFor("id:layerfs-local >> label:让智能体来安装");
  await app.press("id:layerfs-local >> label:让智能体来安装");
  await app.waitFor("text:请选择这台机器上可用的智能体或运行方式");
  expect(app.texts().join(" ")).not.toContain("opened-chat:");
});

test("displays LayerFS mount slots, validates 1-256 limits, updates when idle, and explains inUse", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1024,
    height: 900,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/slots",
  });
  await app.waitFor("id:layerfs-slots-dev");
  await app.waitFor("text:0 / 16");
  // Preset 32 enables saving and updates limit.
  await app.press("label:32");
  await app.press("label:保存上限");
  await app.waitFor("text:0 / 32");
  expect(app.texts().join(" ")).toContain("layerfs.setLimit dev 32");
  // Out-of-range value is rejected inline without sending a request.
  await app.type("label:挂载上限", "300");
  await app.press("label:保存上限");
  await app.waitFor("text:请输入 1 到 256 之间的整数");
  expect(app.texts().join(" ")).not.toContain("layerfs.setLimit dev 300");
  app.dispose();

  const busy = await open(fixture, {
    platform: "macos",
    width: 1024,
    height: 900,
    locale: "zh-CN",
    urlScheme: "yuki://fixture/slots-inuse",
  });
  await busy.waitFor("text:4 / 16");
  await busy.press("label:64");
  await busy.press("label:保存上限");
  await busy.waitFor(
    "text:当前仍有 4 个工作区挂载中。请先在「设置 → 工作区」卸载挂载并等待守护进程空闲退出",
  );
  busy.dispose();
});
