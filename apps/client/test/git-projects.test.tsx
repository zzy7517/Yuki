import { expect, open, test } from "nsh/test";
import { filterRemoteBranches } from "../src/pages/projects/git-branch-dialog";
import { cloneFailureText } from "../src/pages/projects/place-errors";
import { uiText } from "../src/i18n";

const fixture = "./fixtures/git-projects.tsx";

test("clone errors distinguish SSH trust from key authentication and show raw Git detail once", () => {
  const detail = "git@example.org: Permission denied (publickey).";
  expect(cloneFailureText({ code: "auth", detail })).toBe(
    `${uiText("apCloneKeyPassphrase")}\n${detail}`,
  );
  expect(
    cloneFailureText({ code: "auth", detail: "Host key verification failed." }),
  ).toBe(uiText("apCloneHostKey"));
  expect(cloneFailureText({ code: "exists", detail: "/repo" })).toBe(
    uiText("apCloneExists", { path: "/repo" }),
  );
  expect(cloneFailureText({ code: "other", detail })).toBe(detail);
});

test("filterRemoteBranches ranks exact, prefix, and substring matches with remote default first", () => {
  const list = [
    "main",
    "develop",
    "feat/main-layout",
    "maintenance",
    "release/main",
  ];
  expect(filterRemoteBranches(list, "", "main")).toEqual(list);
  expect(filterRemoteBranches(list, "main", "main")).toEqual([
    "main",
    "maintenance",
    "feat/main-layout",
    "release/main",
  ]);
  expect(filterRemoteBranches(list, "DEV", "main")).toEqual(["develop"]);
  expect(filterRemoteBranches(list, "unknown", "main")).toEqual([]);
});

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
  await app.type("label:分支名", "fix-login");
  expect(app.texts()).toContain("feature/");
  await app.press("label:创建");
  await app.wait(100);
  expect(app.texts().join("\n")).toContain('"machineId":"m-dev"');
  expect(app.texts().join("\n")).toContain('"branchSlug":"fix-login"');
});

test("fetches, filters, selects, and clears remote branches in default branch dialog (zh-CN)", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 1000,
    locale: "zh-CN",
  });

  // Create Git project
  await app.waitFor("label:添加项目");
  await app.press("label:添加项目");
  await app.waitFor("label:新建 Git 项目…");
  await app.press("label:新建 Git 项目…");
  await app.waitFor("label:仓库地址");
  await app.type("label:仓库地址", "org/yuki");
  await app.press("label:创建项目");
  await app.waitFor("text:github.com/org/yuki");

  // Open "配置默认分支" dialog -> auto-fetches remote branches
  await app.press("label:管理 yuki");
  await app.waitFor("label:配置默认分支");
  await app.press("label:配置默认分支");
  await app.waitFor("text:feat/branch-picker");
  await app.waitFor("text:远端默认");
  await app.waitFor("text:来自 dev");

  // Real-time filtering hides non-matching branches
  await app.type("label:默认分支", "feat");
  await app.waitFor("text:feat/branch-picker");
  expect(app.texts()).not.toContain("release/2.0");

  // Unmatched query shows empty match state while keeping manual save available
  await app.clear("label:默认分支");
  await app.type("label:默认分支", "unmatched-branch");
  await app.waitFor("text:没有匹配的远端分支");

  // Clear button restores full list, then filter & click to select release/2.0
  await app.press("label:清除分支");
  await app.waitFor("text:release/2.0");
  await app.type("label:默认分支", "rel");
  await app.press("label:release/2.0");
  await app.press("label:保存分支");
  await app.waitFor("text:默认分支：release/2.0");

  // Re-open with existing branch: full list is visible immediately, clearing restores follow-default
  await app.press("label:管理 yuki");
  await app.waitFor("label:配置默认分支");
  await app.press("label:配置默认分支");
  await app.waitFor("text:feat/branch-picker");
  await app.press("label:清除分支");
  await app.press("label:保存分支");
  await app.waitFor("text:跟随远端默认分支");
});

test("shows clear error on remote branch fetch failure, supports retry and manual branch save (zh-CN)", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 1000,
    locale: "zh-CN",
  });

  await app.waitFor("label:添加项目");
  await app.press("label:添加项目");
  await app.waitFor("label:新建 Git 项目…");
  await app.press("label:新建 Git 项目…");
  await app.waitFor("label:仓库地址");
  await app.type("label:仓库地址", "org/yuki");
  await app.press("label:创建项目");
  await app.waitFor("text:github.com/org/yuki");

  // 1. Offline bound machine failure still permits manual branch entry and save
  await app.press("label:Mock branches offline");
  await app.press("label:管理 yuki");
  await app.waitFor("label:配置默认分支");
  await app.press("label:配置默认分支");
  await app.waitFor("text:未能拉取远端分支");
  await app.waitFor(
    "text:已绑定该仓库的机器（dev）当前离线，且可用机器无法访问远端。请连接后重试，或直接手动输入分支名",
  );
  await app.type("label:默认分支", "hotfix/manual");
  await app.press("label:保存分支");
  await app.waitFor("text:默认分支：hotfix/manual");

  // 2. Timeout once then retry recovers remote branches list
  await app.press("label:Mock branches timeout once");
  await app.press("label:管理 yuki");
  await app.waitFor("label:配置默认分支");
  await app.press("label:配置默认分支");
  await app.waitFor("text:拉取远端分支超时，可重试或直接手动输入分支名");
  await app.press("label:重试");
  await app.waitFor("text:develop");
  await app.press("label:develop");
  await app.press("label:保存分支");
  await app.waitFor("text:默认分支：develop");
});

test("supports default branch search and selection on phone layout (en-US)", async () => {
  const app = await open(fixture, {
    width: 390,
    height: 844,
    locale: "en-US",
  });

  await app.waitFor("label:Add project");
  await app.press("label:Add project");
  await app.waitFor("label:New Git project…");
  await app.press("label:New Git project…");
  await app.waitFor("label:Repository URL");
  await app.type("label:Repository URL", "org/yuki");
  await app.press("label:Create project");
  await app.waitFor("text:github.com/org/yuki");

  await app.press("label:Manage yuki");
  await app.waitFor("label:Set default branch");
  await app.press("label:Set default branch");
  await app.waitFor("text:feat/branch-picker");
  await app.waitFor("text:Remote default");
  await app.type("label:Default branch", "dev");
  await app.press("label:develop");
  await app.press("label:Save branch");
  await app.waitFor("text:Default branch: develop");
});

test("supports keyboard selection, Escape cancel, and empty remote state in dark theme (zh-CN)", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 1000,
    locale: "zh-CN",
    colorScheme: "dark",
  });

  await app.waitFor("label:添加项目");
  await app.press("label:添加项目");
  await app.waitFor("label:新建 Git 项目…");
  await app.press("label:新建 Git 项目…");
  await app.waitFor("label:仓库地址");
  await app.type("label:仓库地址", "org/yuki");
  await app.press("label:创建项目");
  await app.waitFor("text:github.com/org/yuki");

  // Open dialog -> ArrowDown twice selects `develop` -> Enter picks -> Enter saves
  await app.press("label:管理 yuki");
  await app.waitFor("label:配置默认分支");
  await app.press("label:配置默认分支");
  await app.waitFor("id:git-remote-branches-list");
  await app.wait(80);
  await app.keyboard.press("down");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.keyboard.press("enter");
  await app.waitFor("text:默认分支：develop");

  // Empty remote repository state & Escape closes without saving
  await app.press("label:Mock branches empty");
  await app.press("label:管理 yuki");
  await app.waitFor("label:配置默认分支");
  await app.press("label:配置默认分支");
  await app.waitFor("text:远端仓库暂无分支");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("text:远端仓库暂无分支"));
  await app.waitFor("text:默认分支：develop");
});
