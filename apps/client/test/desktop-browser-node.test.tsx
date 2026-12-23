import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/desktop-browser-node.tsx";

const logLine = (app: Awaited<ReturnType<typeof open>>) =>
  (app.texts().find((one) => one.startsWith("Log:")) ?? "Log:").trim();

test("desktop browser node starts OFF by default, registers when toggled ON, tunnels reverse commands, validates attach port, and cleans up when toggled OFF", async () => {
  const app = await open(fixture, {
    width: 960,
    height: 760,
    locale: "zh-CN",
    platform: "macos",
  });

  await app.waitFor("id:desktop-browser-node-group");
  // Default OFF: never spawns companion or registers without explicit opt-in.
  expect(app.texts().join(" ")).toContain("未启用");
  expect(logLine(app)).not.toContain("spawn#1");
  expect(logLine(app)).not.toContain("browserHost.register");

  // Explicitly toggle ON -> spawns companion -> registers -> subscribes to commandTarget.
  await app.press("id:desktop-browser-toggle");
  await app.waitUntil(() => app.texts().join(" ").includes("已注册"));
  expect(logLine(app)).toContain(
    "spawn#1:env yuki-bootstrap --browser-agent --mode managed",
  );
  expect(logLine(app)).not.toContain("--label");
  expect(logLine(app)).toContain("browserHost.register:managed:MacBook-NAT");
  expect(logLine(app)).toContain(
    "wire.subscribe:browserHost.commands.client-mac-test",
  );
  expect(app.texts().join(" ")).toContain("Chrome 136");

  // Unrelated host.state() mutations must NOT respawn the companion or re-register (P0-1 regression).
  await app.press("label:Mutate host state");
  await app.press("label:Mutate host state");
  await app.waitUntil(() => logLine(app).includes("host.state.mutated"));
  expect(logLine(app)).not.toContain("spawn#2");
  expect(app.texts().join(" ")).toContain("已注册");

  // Reverse command pushed from remote host tunnels into companion stdin and replies via browserHost.reply.
  await app.press("label:Send reverse cmd");
  await app.waitUntil(() =>
    logLine(app).includes("browserHost.reply:result:cmd-reverse-1"),
  );
  expect(logLine(app)).toContain("stdin#1:command:cmd-reverse-1");

  // Switch to Attach mode, verify invalid port is rejected, then valid loopback port restarts companion.
  await app.press("text:连接本机 Chrome");
  await app.waitFor("id:desktop-browser-attach-port");
  await app.clear("label:Chrome 调试端口");
  await app.type("label:Chrome 调试端口", "99999");
  await app.keyboard.press("enter");
  await app.waitFor("text:请输入 1 到 65535 之间的端口号");

  await app.clear("label:Chrome 调试端口");
  await app.type("label:Chrome 调试端口", "9333");
  await app.keyboard.press("enter");
  await app.waitUntil(() =>
    logLine(app).includes("--mode attach --attach-port 9333"),
  );

  // Toggle OFF -> unregisters from host and shuts down companion cleanly.
  await app.press("id:desktop-browser-toggle");
  await app.waitUntil(() => app.texts().join(" ").includes("未启用"));
  expect(logLine(app)).toContain("browserHost.unregister:client-mac-test");
  expect(logLine(app)).toContain(":shutdown:");
});
