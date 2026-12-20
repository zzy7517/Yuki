# 任务输入框首字回归（#135，#157）

`inbox-navigation.test.tsx` 用未指定目标的按键检查焦点。`nsh test` 的 `compose` 会先聚焦，并且空串表示取消。下面用 Chromium 的输入法协议检查真正的预编辑和提交。只打开本地假主机夹具，使用全新浏览器上下文。

从仓库根目录执行。入口放在 `nsh.json` 旁，保证加载生产用的 `web-host.js`。直接运行子目录里的夹具会跳过它。若 Linux 的 Docker 只读挂载了尚未安装 Web 组件的共享工具链，可先设置 `export YUKI_NSH_CACHE_DIR="$PWD/.tools/nsh-web"`，让脚本在工作树里安装。

```sh
(
  entry=$(mktemp apps/client/ImeXXXXXX.tsx) || exit 1
  trap 'rm -f "$entry"' EXIT
  echo 'import "./test/fixtures/inbox-navigation";' > "$entry"
  node scripts/nsh.mjs run "${entry##*/}" --target web --release --port 3137
)
```

在另一个终端用已有的 Playwright Core 和 Chromium 执行。Node 需能解析 `playwright-core`，浏览器路径由 `CHROMIUM` 指定，或使用 Playwright 默认的 Chromium。

```sh
node --input-type=commonjs <<'JS'
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const cdp = await page.context().newCDPSession(page);
    await page.goto("http://127.0.0.1:3137/");
    const editor = page.getByTestId("eta-editor");
    const open = async name => {
      await page.getByRole("button", { name, exact: true }).click();
      await editor.waitFor();
    };
    const compose = text => cdp.send("Input.imeSetComposition", {
      text, selectionStart: text.length, selectionEnd: text.length,
    });
    const commit = text => cdp.send("Input.insertText", { text });
    const check = async text => assert.equal(await editor.innerText(), text);
    await open("#481 Row A");
    await compose("ni");
    await commit("你");
    await check("你");
    await page.keyboard.press("Backspace");
    await compose("你h");
    await commit("你好");
    await check("你好");
    await compose("shi");
    await commit("世");
    await check("你好世");
    await open("#482 Row B");
    await compose("ta");
    await commit("他");
    await check("他");
    await open("#481 Row A");
    await compose("jie");
    await commit("界");
    await check("你好世界");
    await page.keyboard.press("ArrowLeft");
    await compose("zhong");
    await cdp.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown", key: "Enter", windowsVirtualKeyCode: 229,
    });
    await commit("中");
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp", key: "Enter", windowsVirtualKeyCode: 13,
    });
    await check("你好世中界");
    await page.keyboard.press("Enter");
    // This fixture has no send endpoint. The outbox keeps the attempted send.
    await page.waitForFunction(() => Object.entries(localStorage).some(
      ([key, value]) => key.includes("eta.composer.v2.") && key.includes("chat-task-a")
        && JSON.parse(value).outgoing.length === 1
        && JSON.parse(value).outgoing[0].text === "你好世中界",
    ));
  } finally {
    await browser.close();
  }
})();
JS
```

修复前，打开任务后焦点在页面上，第一处检查只看到占位文字。在第一次 `open` 后加一行 `await editor.click();` 可单测第二处。预编辑从已转换的「你」开始时，浏览器提交「你好」，编辑器与草稿只剩「好」。改成从纯拼音 `nihao` 开始则能通过这一处。这个对照区分了旧前缀被扣除与一般的拼音输入。

## 再按当前任务的行（#157）

#135 的自动聚焦只在输入框挂载时触发。Web 主机在 `mousedown` 落到非输入区域时让当前字段失焦；再按侧栏里当前任务的行不换任务，`<Each>` 的键不变，输入框不重新挂载，自动聚焦不重触发，下一键就丢在页面上。`inbox-navigation.test.tsx` 的「desktop task input keeps the keyboard when its own row is pressed again」用 `nsh test` 的 press 复现这一步（press 走同样的焦点路径）；修复在 `workspace.tsx` 的 `changeTask` 里，任务未变时把键盘交还给输入框。用上面的浏览器脚本验证：`open("#481 Row A")` 后再 `open("#481 Row A")`（同行），不点输入框直接 `page.keyboard.press("a")`，编辑器应显示「a」；修复前此键丢失。
