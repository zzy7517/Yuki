import { expect, open, test } from "nsh/test";

const show = (mode: string) =>
  open("./fixtures/memory-panel.tsx", {
    width: 360,
    height: 760,
    platform: mode === "phone" ? "ios" : "macos",
    locale: mode === "phone" ? "zh-CN" : "en-US",
    storage: { mode },
  });

test("the project panel only reads on demand and clears on collapse or service switch", async () => {
  const app = await show("local");
  await app.waitFor("text:Reads 0");
  expect(app.shows("label:Project memory")).toBe(true);
  await app.press("label:Project memory");
  await app.waitFor("text:alpha observation 1");
  await app.press("label:Refresh memory");
  await app.waitFor("text:Reads 2");
  await app.press("label:Project memory");
  expect(app.shows("text:alpha observation 1")).toBe(false);
  await app.press("label:Project memory");
  await app.waitFor("text:Reads 3");
  await app.press("label:Switch service");
  expect(app.shows("text:alpha observation 1")).toBe(false);
});

test("personal memory disappears immediately when disabled, without another read", async () => {
  const app = await show("phone");
  await app.waitFor("text:Reads 0");
  expect(app.shows("label:个人记忆")).toBe(false);
  await app.press("label:Toggle memory");
  await app.waitFor("label:个人记忆");
  await app.press("label:个人记忆");
  await app.waitFor("text:home observation 1");
  expect(app.shows("label:项目记忆")).toBe(false);
  await app.press("label:Toggle memory");
  expect(app.shows("label:个人记忆")).toBe(false);
  expect(app.shows("text:home observation 1")).toBe(false);
  expect(app.shows("text:Reads 1")).toBe(true);
});

test("a late reply from another project never replaces this project's memory", async () => {
  const app = await show("slow");
  await app.waitFor("label:Project memory");
  await app.press("label:Project memory");
  await app.waitFor("text:Loading memory…");
  await app.press("label:Switch project");
  await app.press("label:Project memory");
  await app.waitFor("text:beta observation 1");
  await app.press("label:Release");
  await app.waitFor("text:Released");
  expect(app.shows("text:alpha observation 1")).toBe(false);
  expect(app.shows("text:beta observation 1")).toBe(true);
});

test("EverOS pages can be read in both directions and refreshed in place", async () => {
  const app = await show("cloud");
  await app.waitFor("label:Project memory");
  await app.press("label:Project memory");
  await app.waitFor("text:alpha observation 1");
  expect(app.enabled("label:Previous page")).toBe(false);
  await app.press("label:Next page");
  await app.waitFor("text:alpha observation 2");
  expect(app.shows("text:Page 2")).toBe(true);
  expect(app.enabled("label:Next page")).toBe(false);
  await app.press("label:Refresh memory");
  await app.waitFor("text:Reads 3");
  expect(app.shows("text:alpha observation 2")).toBe(true);
  await app.press("label:Previous page");
  await app.waitFor("text:alpha observation 1");
});

test("without a cloud key the panel points to settings and makes no request", async () => {
  const app = await show("noKey");
  await app.waitFor("label:Project memory");
  await app.press("label:Project memory");
  await app.waitFor(
    "text:Add an EverOS Cloud key in Settings › Memory to view saved memories",
  );
  expect(app.shows("text:Reads 0")).toBe(true);
});

test("an empty page differs from a failed request, and a failed request can be retried", async () => {
  const app = await show("error");
  await app.waitFor("label:Project memory");
  await app.press("label:Project memory");
  await app.waitFor("text:Could not load memory");
  expect(app.shows("text:No memories saved yet")).toBe(false);
  expect(app.shows("text:secret diagnostic")).toBe(false);
  await app.press("label:Refresh memory");
  await app.waitFor("text:alpha observation 1");
  expect(app.shows("text:Could not load memory")).toBe(false);
});

test("an empty scope has no fake memories or page controls", async () => {
  const app = await show("empty");
  await app.waitFor("label:Project memory");
  await app.press("label:Project memory");
  await app.waitFor("text:No memories saved yet");
  expect(app.shows("label:Next page")).toBe(false);
});

for (const mode of ["legacy", "worker", "archived"]) {
  test(mode + " conversations do not offer memory", async () => {
    const app = await show(mode);
    await app.waitFor("text:Nothing is waiting for you");
    expect(app.shows("label:Project memory")).toBe(false);
    expect(app.shows("label:Personal memory")).toBe(false);
    expect(app.shows("text:Reads 0")).toBe(true);
  });
}

test("a refresh failure keeps the last read page", async () => {
  const app = await show("refreshError");
  await app.waitFor("label:Project memory");
  await app.press("label:Project memory");
  await app.waitFor("text:alpha observation 1");
  await app.press("label:Refresh memory");
  await app.waitFor("text:Could not load memory");
  expect(app.shows("text:alpha observation 1")).toBe(true);
});

test("a new key in another window hides the previous account's observations", async () => {
  const app = await show("cloud");
  await app.waitFor("label:Project memory");
  await app.press("label:Project memory");
  await app.waitFor("text:alpha observation 1");
  await app.press("label:Change key");
  expect(app.shows("text:alpha observation 1")).toBe(false);
  expect(app.shows("text:Reads 1")).toBe(true);
});

const workspace = (width: number) =>
  open("./fixtures/leader-workspace.tsx", {
    width,
    height: 844,
    platform: "web",
    locale: "en-US",
    urlScheme:
      "yuki://fixture/direct-project-single-leader-global-home-bound-memory/",
  });

test("the real desktop workspace reaches both Leader scopes, and a chat made from an empty project's row is a chat like any other", async () => {
  const app = await workspace(1440);
  await app.waitFor("text:Hi.");
  await app.press("label:Personal memory");
  await app.waitFor("text:Memory of free-ada");
  // The project's historical main chat is a row under the project, titled by its own name.
  await app.press("id:desktop-sidebar >> label:Expand site");
  await app.waitFor("id:desktop-sidebar >> label:site main");
  await app.press("id:desktop-sidebar >> label:site main");
  await app.waitFor("label:Project memory");
  expect(app.shows("text:Memory of free-ada")).toBe(false);
  await app.press("label:Project memory");
  await app.waitFor("text:Memory of main-site");
  // An empty project is a row of its own: its "+" opens a chat with its default agent. The
  // chat it makes is a chat like any other — not the project's historical main chat, so the
  // project's memory stays where it was, on the main chat alone: this page offers none.
  await app.press("id:desktop-sidebar >> label:New topic in api");
  await app.waitFor("text:Private chat with ada");
  expect(app.shows("label:Project memory")).toBe(false);
  expect(app.shows("text:Memory of main-site")).toBe(false);
});

test("on phones the Leader memory opens from Conversation info", async () => {
  const app = await workspace(390);
  await app.waitFor("text:Hi.");
  await app.press("label:Conversation info");
  await app.waitFor("label:Personal memory");
  await app.press("label:Personal memory");
  await app.waitFor("text:Memory of free-ada");
});

test("SQLite raw log index shows project memory on direct chats, lists L0 cache without duplicating page-1 L0 text, invalidates entries, distinguishes search errors, and searches L2 logs", async () => {
  const app = await show("sqlite");
  await app.waitFor("label:Project memory");
  await app.press("label:Project memory");
  await app.waitFor("text:SQLite · Raw log index");
  await app.waitFor(
    "text:L1 Session Directory (L2 Raw Log Index)\n• conv:alpha [seq 1..7, 7 events]: Alpha summary",
  );
  await app.waitFor("text:merge_policy: Use squash merge");
  // Inline L0 section from page 1 must be stripped so L0 is never rendered twice
  expect(
    app.shows("text:L0 Hot Cache\n• merge_policy: Use squash merge [events 1]"),
  ).toBe(false);
  // Inspect L0 source evidence via a single capped batch (max 5 IDs), handle failure/retry, and clear stale cache on refresh
  await app.press("label:Fail next evidence");
  await app.press("label:Evidence");
  await app.waitFor("text:Could not load memory");
  await app.press("label:Hide evidence");
  await app.press("label:Evidence");
  await app.waitFor(
    "text:[conv:alpha#1] Always use squash merge on main. (batch=5, calls=2)",
  );
  await app.press("label:Archive evidence");
  await app.press("label:Refresh memory");
  // Refresh clears cached evidence; expanding again re-fetches and reflects archived source log
  await app.press("label:Evidence");
  await app.waitFor("text:Source log unavailable");
  await app.press("label:Hide evidence");
  expect(app.shows("text:Source log unavailable")).toBe(false);
  await app.press("label:Invalidate");
  expect(app.shows("text:merge_policy: Use squash merge")).toBe(false);
  // Failed search must display an error state rather than pretending there were no matches
  await app.type("label:Search", "boom");
  await app.press("label:Search");
  await app.waitFor("text:Could not load memory");
  expect(app.shows("text:No matching log entries")).toBe(false);
  // Subsequent valid search clears the error and renders results
  await app.type("label:Search", "repro");
  await app.press("label:Search");
  await app.waitFor(
    "text:[conv:alpha#7] cargo test --release --test leak_repro",
  );
  expect(app.shows("text:Could not load memory")).toBe(false);
});

test("SQLite panel hides L0 evidence and restore controls on older hosts without new capabilities", async () => {
  const app = await show("sqliteLegacy");
  await app.waitFor("label:Project memory");
  await app.press("label:Project memory");
  await app.waitFor("text:merge_policy: Use squash merge");
  expect(app.shows("label:Evidence")).toBe(false);
  expect(app.shows("label:Inactive (1)")).toBe(false);
  expect(app.shows("label:Restore")).toBe(false);
});

test("SQLite panel folds invalidated and superseded L0 entries and restores them in one click", async () => {
  const app = await show("sqlite");
  await app.waitFor("label:Project memory");
  await app.press("label:Project memory");
  await app.waitFor("text:merge_policy: Use squash merge");
  await app.waitFor("text:2026-12-20");
  expect(app.shows("text:merge_policy: Use merge commit")).toBe(false);
  expect(app.shows("text:stale_ttl_note: Expired TTL cache entry")).toBe(false);
  await app.waitFor("label:Inactive (1)");

  // Invalidating active entry moves it into Inactive (2)
  await app.press("label:Invalidate");
  expect(app.shows("text:merge_policy: Use squash merge")).toBe(false);
  await app.waitFor("label:Inactive (2)");

  // Expand inactive entries and inspect both Invalidated and Superseded rows
  await app.press("label:Inactive (2)");
  await app.waitFor("text:merge_policy: Use squash merge");
  await app.waitFor("text:Invalidated");
  await app.waitFor("text:merge_policy: Use merge commit");
  await app.waitFor("text:Superseded");

  // Restore the first inactive entry (`Use squash merge`) back to active
  await app.press("label:Restore >> nth=0");
  await app.waitFor("label:Inactive (1)");
  expect(app.shows("text:merge_policy: Use squash merge")).toBe(true);
  expect(app.shows("text:Invalidated")).toBe(false);
  expect(app.shows("text:Superseded")).toBe(true);

  // Restoring the remaining superseded entry (`Use merge commit`) supersedes `Use squash merge`
  await app.press("label:Restore");
  await app.press("label:Inactive (1)");
  await app.waitFor("text:merge_policy: Use merge commit");
  expect(app.shows("label:Inactive (1)")).toBe(true);
  expect(app.shows("text:merge_policy: Use squash merge")).toBe(false);
  expect(app.shows("text:Superseded")).toBe(false);
});

test("dual-enabled Global Leader memory panel switches cleanly between long-term memory and SQLite raw logs", async () => {
  const app = await show("dual");
  await app.waitFor("label:Personal memory");
  await app.press("label:Personal memory");
  await app.waitFor("text:home observation 1");
  await app.waitFor("label:Long-term");
  await app.waitFor("label:Raw logs");
  await app.press("label:Raw logs");
  await app.waitFor("text:SQLite · Raw log index");
  await app.waitFor("text:merge_policy: Use squash merge");
  await app.press("label:Long-term");
  await app.waitFor("text:home observation 1");
});
