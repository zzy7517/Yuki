import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/git-projects.tsx";

test("creates a Git project without binding, discovers and binds a checkout on dev, and enforces machine binding in NewTask (zh-CN)", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 1000,
    locale: "zh-CN",
  });

  // 1. Open Add project menu and create a Git project
  await app.waitFor("label:添加项目");
  await app.press("label:添加项目");
  await app.waitFor("label:新建 Git 项目…");
  await app.press("label:新建 Git 项目…");
  await app.waitFor("label:仓库地址");

  // Credentialed URL shows client-side validation error
  await app.type(
    "label:仓库地址",
    "https://user:secret@github.com/org/yuki.git",
  );
  await app.press("label:创建项目");
  await app.waitFor(
    "text:请移除仓库地址中的密码或令牌，各机器使用本机 Git 凭据认证",
  );

  // Valid shorthand auto-fills name and creates unbound Git project
  await app.clear("label:仓库地址");
  await app.type("label:仓库地址", "org/yuki");
  await app.press("label:创建项目");

  // 2. ProjectDetail opens showing Git repository and 3 machines (0 ready, 3 unbound)
  await app.waitFor("text:github.com/org/yuki");
  await app.waitFor("text:已就绪 0 台，未绑定 3 台");

  // 3. Click bind on dev: discovers ~/src/yuki and binds in one click
  await app.press("label:在 dev 上准备目录");
  await app.waitFor("text:在 dev 上发现了同一仓库的已有目录，可直接复用");
  await app.waitFor("text:~/src/yuki");
  await app.press("label:使用此目录");
  await app.waitFor("text:已就绪 1 台，未绑定 2 台");

  // 4. Open NewTask: defaults to bound machine dev + Codex Dev, switching to unbound dj shows prompt
  await app.press("label:Open new task");
  await app.waitFor("label:执行机器");
  await app.press("label:执行机器");
  await app.waitFor("label:dj");
  await app.press("label:dj");
  await app.waitFor("text:dj 上还没有此 Git 项目的目录绑定");

  // Switch back to bound dev and create task with machineId "m-dev"
  await app.press("label:执行机器");
  await app.waitFor("label:dev");
  await app.press("label:dev");
  await app.type("label:标题", "修复登录重连");
  await app.press("label:创建");
  await app.wait(100);
  expect(app.texts().join("\n")).toContain('"machineId":"m-dev"');
});
