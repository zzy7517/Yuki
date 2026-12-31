import { bloubSeed } from "../src/components/bloub/catalog";
import { icon, sizes, weight } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import {
  type AccessibilityNode,
  type App,
  type LayoutTreeNode,
  expect,
  open,
  test,
} from "nsh/test";

import { palette } from "../src/components/theme";

// The workspace on the new version's host (`fixtures/leader-workspace.tsx`): a project's name in
// the sidebar is a title (the arrow folds it, "+" makes a chat of it, "…" its settings), and its
// chats are rows under it — the historical main chat among them, named by the agent that answered
// it; a chat with an agent of a project is one per project and agent, reused (`directOf`); a
// project's settings change its runtime, which touches no chat. The layout is the one the
// window's width picks, as the app does. Opened on `?conversation=<id>` (or `project:<id>`, an
// old entry address that resolves to the project's historical main chat).

const fixture = "./fixtures/leader-workspace.tsx";
/** The sidebar's own rows, apart from whatever the chat beside it names the same. */
const side = "id:desktop-sidebar >> ";
const input = "id:editor";

async function workspace(
  options: {
    width?: number;
    height?: number;
    conversation?: string;
    address?: string;
    locale?: string;
    colorScheme?: "light" | "dark";
  } = {},
) {
  const conversation =
    options.conversation !== undefined && options.conversation !== ""
      ? `?conversation=${encodeURIComponent(options.conversation)}`
      : "";
  const app = await open(fixture, {
    platform: "web",
    width: options.width ?? 1440,
    height: options.height ?? 900,
    locale: options.locale ?? "en-US",
    ...(options.colorScheme ? { colorScheme: options.colorScheme } : {}),
    urlScheme: `yuki://fixture/leader${options.address ?? ""}/${conversation}`,
  });
  await app.waitFor(`${side}label:site`);
  return app;
}
/** What the host was asked, in order. */
const calls = (app: App) =>
  app
    .texts()
    .flatMap((text) => (text?.startsWith("call:") ? text.split("\n") : []));
const called = (app: App, start: string) =>
  calls(app).some((call) => call.startsWith(start));
/** Every name the chat's page is announced by (the sidebar's rows left out). */
function spoken(app: App): string[] {
  const out: string[] = [];
  const walk = (node: AccessibilityNode, inSidebar: boolean) => {
    const { label } = node;
    if (typeof label === "string" && label !== "" && !inSidebar) {
      out.push(label);
    }
    for (const child of node.children) {
      walk(child, inSidebar);
    }
  };
  const root = app.accessibility();
  for (const node of root?.children ?? []) {
    const sidebar = node.label === "Chats and tasks";
    walk(node, sidebar);
  }
  return out;
}
/** The project's historical main chat: the row under the project named by who answered it. */
async function mainChat(app: App) {
  await app.press(`${side}label:Ada`);
  await app.waitFor("text:Looking at it now.");
}
const selected = (app: App, selector: string) =>
  app.accessibility(selector)?.selected;

test("a project's heading is a title: its chats are rows under it, the historical main chat among them named by who answered it", async () => {
  const app = await workspace({ conversation: "main-site" });
  await app.waitFor("text:Looking at it now.");
  // The open chat's own row is selected, and the heading over it is not a chat of its own.
  expect(selected(app, `${side}label:Ada`)).toBe(true);
  expect(app.shows("id:project-chat-site")).toBe(false);
  // The folder's unread is the heading's pill; the main chat is not a row of its own under the
  // project, and no dedicated entry names it.
  expect(app.shows(`${side}label:site >> text:3`)).toBe(true);
  expect(app.shows(`${side}label:site main`)).toBe(false);
  expect(app.shows("id:project-chat-site")).toBe(false);
  // Keep the sidebar badge, but never cover this chat with its own notification.
  expect(app.shows("id:island-capsule")).toBe(false);
  // The topic is a row under it.
  expect(app.shows(`${side}label:Pricing page`)).toBe(true);
  expect(app.accessibility(`${side}label:Fold site`)?.expanded).toBe(true);

  // A topic open: its own row is selected, and the main chat's is not.
  await app.press(`${side}label:Pricing page`);
  await app.waitFor("text:Working on it.");
  expect(selected(app, `${side}label:Pricing page`)).toBe(true);
  expect(selected(app, `${side}label:Ada`)).toBe(false);

  expect(app.shows("id:island-capsule >> text:site main")).toBe(true);
  // The main chat is a row to open like any other, pressed for nothing else.
  await app.press(`${side}label:Ada`);
  await app.waitFor("text:Looking at it now.");
  expect(selected(app, `${side}label:Ada`)).toBe(true);
  expect(selected(app, `${side}label:Pricing page`)).toBe(false);
});

test("the project's name is a title, pressed and keyed for nothing: no navigation, no fold, no chat made", async () => {
  const app = await workspace({ conversation: "main-site" });
  await app.waitFor("text:Looking at it now.");
  const before = app.texts().find((text) => text?.startsWith("at:"));
  const hadCalls = calls(app).length;
  // The name is not a control any more: no role to press, no expanded state of its own.
  expect(app.accessibility(`${side}label:site`)?.role).not.toBe("button");
  expect(app.accessibility(`${side}label:site`)?.expanded).toBeUndefined();
  expect(app.shows(`${side}label:Fold site`)).toBe(true);
  expect(app.shows("id:project-chat-site")).toBe(false);
  // A mouse click on it cannot even land: the name hears no press, so nothing opens, folds or is
  // asked of the host. (The arrow beside it is the fold's only way.)
  await app.press(`${side}label:site`).then(
    () => {
      throw new Error("the project's name is pressable");
    },
    (error) => {
      expect(String((error as Error)?.message ?? error)).toContain(
        "no pressable view",
      );
    },
  );
  expect(app.shows(`${side}label:Fold site`)).toBe(true);
  expect(selected(app, `${side}label:Ada`)).toBe(true);
  expect(app.texts().find((text) => text?.startsWith("at:"))).toBe(before);
  expect(calls(app).length).toBe(hadCalls);
  // The keys are the same on it: Enter and Space open nothing either.
  await app.keyboard.press("enter");
  await app.keyboard.press("space");
  expect(app.shows("text:Looking at it now.")).toBe(true);
  expect(app.shows(`${side}label:Fold site`)).toBe(true);
  expect(app.texts().find((text) => text?.startsWith("at:"))).toBe(before);
  expect(calls(app).length).toBe(hadCalls);
  expect(called(app, "call:conversations.create")).toBe(false);
  expect(called(app, "call:conversations.openProjectChat")).toBe(false);
});

test("the fold's arrow, '+' and '…' are each their own target on a project's row", async () => {
  const app = await workspace({ conversation: "topic-site" });
  await app.waitFor("text:Working on it.");
  // The arrow folds the topics and leaves the open chat alone.
  await app.press(`${side}label:Fold site`);
  expect(app.shows(`${side}label:Pricing page`)).toBe(false);
  expect(app.shows("text:Working on it.")).toBe(true);
  expect(app.accessibility(`${side}label:Expand site`)?.expanded).toBe(false);
  // Folded, the row counts what is unread and at work under it.
  expect(app.shows(`${side}label:site >> text:3`)).toBe(true);
  expect(app.shows(`${side}label:site >> text:1 running`)).toBe(true);
  await app.press(`${side}label:Expand site`);
  expect(app.shows(`${side}label:Pricing page`)).toBe(true);

  // "+" makes a topic at once: one call, nothing to pick, and it opens.
  const before = calls(app).length;
  await app.press(`${side}label:New topic in site`);
  await app.waitFor("text:New topic");
  expect(calls(app).slice(before)).toEqual([
    'call:conversations.create {"projectId":"site","directoryIds":["dir-site"]}',
  ]);
  expect(app.shows(`${side}label:New topic`)).toBe(true);
  expect(selected(app, `${side}label:New topic`)).toBe(true);
  expect(app.accessibility(`${side}label:Fold site`)?.expanded).toBe(true);

  // "…" is the project's: a new chat, or its settings.
  await app.press(`${side}label:Project actions >> nth=0`);
  await app.waitFor("label:Project settings…");
  expect(app.shows("label:New topic in site")).toBe(true);
  expect(app.shows("label:Archive")).toBe(false);
  await app.press("label:Project settings…");
  await app.waitFor("text:~/workspace/site");
  // No way back to a main chat from the settings any more: none is kept.
  expect(app.shows("label:Open main chat")).toBe(false);
});

test("a request being answered is taken back from the project's page, and one that has ended is not offered", async () => {
  const app = await workspace({ address: "request-working" });
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:Project actions >> nth=0`);
  await app.waitFor("label:Project settings…");
  await app.press("label:Project settings…");
  await app.waitFor("text:~/workspace/site");
  // No way back to a main chat from the settings any more: none is kept.
  expect(app.shows("label:Open main chat")).toBe(false);
  // The one under way, then the one answered. A request waits for nobody, so a turn is what
  // there is to take back; the answered one has nothing to undo. Each is opened to be read.
  await app.press("label:Ada asked Ben · site");
  await app.waitFor("label:Cancel request");
  expect(app.count("label:Cancel request")).toBe(1);
  await app.press("label:Cancel request");
  await app.waitUntil(() =>
    called(app, 'call:collaboration.cancel {"requestId":"r2"}'),
  );
  await app.waitUntil(() => app.count("label:Cancel request") === 0);
  // The card folds once it is taken; opened again it says who took it back.
  expect(app.shows("text:Cancelled")).toBe(true);
  await app.press("label:Ada asked Ben · site");
  await app.waitFor("text:cancelled from the project's page");
  await app.press("label:Ben asked Ada · site");
  await app.waitFor("text:It goes from muted to ink, with no fill.");
  expect(app.count("label:Cancel request")).toBe(0);
  expect(
    calls(app).filter((call) => call.startsWith("call:collaboration.cancel"))
      .length,
  ).toBe(1);
});

test("the address project:<id> resolves to the project's historical main chat when it has one, and to nothing when it has none", async () => {
  // The project's old main chat is there to open; nothing is made for the address.
  const isOpen = await workspace({ conversation: "project:site" });
  await isOpen.waitFor("text:Looking at it now.");
  expect(selected(isOpen, `${side}label:Ada`)).toBe(true);
  expect(
    calls(isOpen).some((call) => call.startsWith("call:conversations.send")),
  ).toBe(false);
  expect(
    calls(isOpen).some((call) => call.startsWith("call:conversations.create")),
  ).toBe(false);
  isOpen.dispose();

  // A project that never had a main chat leaves the chat column empty: no page waits for it.
  const empty = await workspace({ conversation: "project:api" });
  await empty.waitFor(`${side}label:site`);
  await empty.wait(500);
  expect(empty.shows("text:Looking at it now.")).toBe(false);
  expect(empty.shows("text:Working on it.")).toBe(false);
  expect(called(empty, "call:conversations.send")).toBe(false);
  expect(called(empty, "call:conversations.create")).toBe(false);
  expect(called(empty, "call:conversations.openProjectChat")).toBe(false);
  empty.dispose();

  // A plain chat's address is what it always was.
  const topic = await workspace({ conversation: "topic-site" });
  await topic.waitFor("text:Working on it.");
  expect(selected(topic, `${side}label:Pricing page`)).toBe(true);
});

test("a topic nobody answers is read-only, and a chat in a project with no folder says so, where the folder is linked", async () => {
  const app = await workspace();
  await app.waitFor("text:Looking at it now.");
  // The old topic without its agent: history, read as history, with no way to write in it.
  await app.press(`${side}label:Expand legacy`);
  await app.press(`${side}label:Legacy topic`);
  await app.waitFor("text:Who answers here?");
  expect(app.shows(input)).toBe(false);
  expect(
    app.shows(
      "text:This conversation is read-only. Open the project or choose an agent to continue.",
    ),
  ).toBe(true);
  expect(called(app, "call:conversations.send")).toBe(false);

  // A chat of a project that works in no folder: it says so, and the folder is linked there.
  await app.press(`${side}label:Expand loose`);
  await app.press(`${side}label:Loose thread`);
  await app.waitFor("text:Nothing to file it under.");
  expect(app.shows("text:This project has no folder yet")).toBe(true);
  expect(app.shows("id:project-notice-folder")).toBe(true);
  await app.type(input, "draft without a directory");
  expect(app.enabled("label:Send")).toBe(false);
  await app.keyboard.press("enter");
  expect(called(app, "call:conversations.send")).toBe(false);
  await app.press("label:Link folder…");
  await app.waitFor("text:Properties");
  expect(app.shows("id:project-notice-folder")).toBe(false);
});

test("a chat of a project names its agent at its head: no steward to pick, nobody to invite or remove, and the seat opens project settings", async () => {
  const app = await workspace();
  await mainChat(app);
  // The historical main chat is a chat with its agent: no seat of a default recipient, no
  // steward to pick, no switch.
  expect(app.texts()).not.toContain("Agent");
  expect(app.shows("label:Steward")).toBe(false);
  expect(app.shows("label:Switch")).toBe(false);
  expect(app.shows("id:global-leader-row")).toBe(false);
  // A chat of a project that names its agent and offers no switch says who answers at its head.
  await app.press(`${side}label:Expand loose`);
  await app.press(`${side}label:Loose thread`);
  await app.waitFor("text:Nothing to file it under.");
  expect(app.texts()).toContain("Agent");
  expect(app.shows("label:Steward")).toBe(false);
  expect(app.shows("label:Switch")).toBe(false);
  // The seat is a button (it opens the project's settings), and the free chats' rows are not
  // shown here, not even for a moment before the chat's own facts arrive.
  expect(app.accessibility("role:button[Agent: Zed]")?.role).toBe("button");
  expect(app.shows("id:global-leader-row")).toBe(false);
  // No edit-and-rerun: what is shared across the topics cannot be rewritten from here.
  expect(app.shows("label:Edit")).toBe(false);
  // Nothing in the chat's page invites, removes, seats or unseats anybody.
  expect(
    spoken(app).filter(
      (label) =>
        label !== "Mention a member or file" &&
        /invite|remove|steward|make leader|member/iu.test(label),
    ),
  ).toEqual([]);
  await app.press("role:button[Agent: Zed]");
  await app.waitFor("text:Description");
  expect(app.shows("label:Open main chat")).toBe(false);
});

test("the chat panel does not list tasks; those stay on the task list", async () => {
  const app = await workspace();
  await mainChat(app);
  expect(app.texts()).not.toContain("Project tasks 2");
  expect(app.shows("label:Ship the header")).toBe(false);
  expect(app.shows("label:Price the page")).toBe(false);
  await app.press(`${side}label:Pricing page`);
  await app.waitFor("text:Working on it.");
  expect(app.texts()).not.toContain("Tasks of this chat 1");
  expect(app.shows("label:Price the page")).toBe(false);
});

test("a request between agents is a folded card in the timeline, opened in place", async () => {
  const app = await workspace();
  await mainChat(app);
  // Folded: who asked whom, and how it stands; not what was asked.
  expect(app.accessibility("label:Ben asked Ada · site")?.expanded).toBe(false);
  expect(app.texts()).toContain("Answered");
  expect(app.texts()).not.toContain("What does the header chip do on hover?");
  await app.press("label:Ben asked Ada · site");
  expect(app.accessibility("label:Ben asked Ada · site")?.expanded).toBe(true);
  expect(app.texts()).toContain("What does the header chip do on hover?");
  expect(app.texts()).toContain("It goes from muted to ink, with no fill.");
  // It is a notice, not a message: nothing to copy or edit as one.
  expect(called(app, "call:collaboration")).toBe(false);
});

test("clearing a chat's context asks first, naming every topic it reaches, and goes out for the project", async () => {
  const app = await workspace();
  await mainChat(app);
  await app.press("label:New session");
  await app.waitFor("role:dialog");
  // The agent whose context is cleared is the chat's own, and every topic it reaches is named.
  expect(app.accessibility("role:dialog")?.label).toBe(
    "Clear Ada’s project context?",
  );
  expect(app.texts()).toContain(
    "This clears the agent’s context for the conversations below. Messages stay in place.",
  );
  expect(app.texts()).toContain("· site main");
  expect(app.texts()).toContain("· Pricing page");
  expect(app.texts()).not.toContain("· Ada");
  expect(
    calls(app).some((call) =>
      call.startsWith(
        'call:conversations.resetContext {"conversationId":"main-site"}',
      ),
    ),
  ).toBe(true);
  // Cancelled, nothing more is asked.
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.shows("label:Clear all"));
  expect(calls(app).some((call) => call.includes('"scope":"project"'))).toBe(
    false,
  );
  // Agreed to, the clear is for the project.
  await app.press("label:New session");
  await app.waitFor("label:Clear all");
  await app.press("label:Clear all");
  await app.waitUntil(() =>
    calls(app).some((call) =>
      call.startsWith(
        'call:conversations.resetContext {"conversationId":"main-site","scope":"project"}',
      ),
    ),
  );
  await app.waitUntil(() => !app.shows("label:Clear all"));
});

test("/clear in a main chat asks the same question: cancelled the command stays in the box, agreed to the box is empty", async () => {
  const app = await workspace();
  await mainChat(app);
  await app.type(input, "/clear");
  await app.press("label:Send");
  await app.waitFor("label:Clear all");
  await app.press("label:Cancel");
  await app.waitUntil(() => !app.shows("label:Clear all"));
  // Nothing was cleared, and the command is still there to be taken back.
  expect(app.value(input)).toBe("/clear");
  expect(calls(app).some((call) => call.includes('"scope":"project"'))).toBe(
    false,
  );
  // Sent again, and agreed to: the box is emptied of the command.
  await app.press("label:Send");
  await app.waitFor("label:Clear all");
  await app.press("label:Clear all");
  await app.waitUntil(() =>
    calls(app).some((call) => call.includes('"scope":"project"')),
  );
  await app.waitUntil(() => !app.shows("label:Clear all"));
  expect(app.value(input)).toBe("");
});

test("a free chat keeps its agent switch, offers nobody to `@`, and never exposes a Set-as-Leader button or Context tab", async () => {
  const app = await workspace();
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:Free chats`);
  await app.waitFor("id:free-chats-popover >> label:Ada free");
  expect(app.shows("role:tab[Temporary sessions]")).toBe(false);
  await app.press("id:free-chats-popover >> label:Ada free");
  await app.waitFor("text:Hi.");
  await app.waitUntil(() => !app.shows("id:free-chats-popover"));
  expect(selected(app, `${side}label:Free chats`)).toBe(true);
  expect(app.shows("label:Switch")).toBe(true);
  // Its message can be edited and run again.
  expect(app.shows("label:Edit")).toBe(true);
  await app.type(input, "@");
  expect(app.shows("label:Mention Ada")).toBe(false);
  expect(app.shows("label:Mention Ben")).toBe(false);
  await app.clear(input);

  // Neither a "Use this chat for Leader" entry nor a Context tab is shown on free chats.
  expect(app.shows("label:Use this chat for Leader")).toBe(false);
  expect(app.shows("label:Unset Leader chat")).toBe(false);
  expect(app.shows("label:Context")).toBe(false);
  expect(app.shows("text:Hi.")).toBe(true);
});

test("project settings keep report sharing and omit the legacy ADHD switch", async () => {
  const app = await workspace();
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:Projects`);
  await app.waitFor("text:~/workspace/site");
  // A project's row is its settings now; no main chat opens from it.
  await app.press("label:site >> nth=1");
  await app.waitFor("text:~/workspace/site");
  expect(app.shows("text:Looking at it now.")).toBe(false);
  expect(app.shows("label:Open main chat")).toBe(false);
  // No Leader to change here: no picker, no per-project Leader at all.
  expect(app.shows("role:combobox")).toBe(false);
  expect(app.texts()).not.toContain("Choose an agent on this machine");

  // The page's own row menu (the sidebar's project rows have theirs before it; the page's
  // first row is site): site's settings. The page is left first, so the list is what opens.
  await app.press(`${side}label:Ada`);
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:Projects`);
  await app.waitFor("text:~/workspace/site");
  const before = app.count(`${side}label:Project actions`);
  await app.press(`label:Project actions >> nth=${before}`);
  await app.waitFor("label:Project settings…");
  await app.press("label:Project settings…");
  await app.waitFor("text:~/workspace/site");
  // Reports are shared with the project's agents by a switch.
  expect(app.accessibility("label:Share recent task reports")?.checked).toBe(
    "false",
  );
  await app.press("label:Share recent task reports");
  await app.waitUntil(() =>
    called(
      app,
      'call:projects.update {"projectId":"site","shareReports":true}',
    ),
  );
  expect(app.accessibility("label:Share recent task reports")?.checked).toBe(
    "true",
  );
  expect(app.shows("label:ADHD mode")).toBe(false);
  expect(app.shows("text:Reply style")).toBe(false);
  // The requests between agents of the project.
  expect(app.shows("label:Ben asked Ada · site")).toBe(true);
});

test("on a phone the projects are folders with their chats under them; a chat made from a project's row is sent to by its id", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "yuki://fixture/leadersingle-leader-runtime-mode/",
  });
  await app.waitFor("label:site");
  // The project is a folder on a phone too, folded by the arrow beside its name.
  expect(app.shows("label:Pricing page")).toBe(false);
  expect(app.accessibility("label:Expand site")?.expanded).toBe(false);
  await app.press("label:Expand site");
  await app.waitFor("label:Pricing page");
  // The historical main chat is a row like any other, titled by its own name as a free chat is.
  expect(app.shows("label:site main")).toBe(true);
  expect(app.shows("label:New topic in site")).toBe(true);
  // No Leader caption under the project's name; a project with no chat (or only one put away)
  // is a row of its own in the tree, on a phone as on the desktop.
  expect(app.shows("label:site >> text:model")).toBe(false);
  expect(app.shows("id:project-leader-runtime-site")).toBe(false);
  expect(app.shows("label:site >> text:Leader · Ada")).toBe(false);
  expect(app.shows("label:Pricing page >> text:site")).toBe(false);
  expect(app.shows("label:api")).toBe(true);
  expect(app.shows("label:bare")).toBe(true);
  expect(app.shows("label:gone")).toBe(true);
  expect(called(app, "call:conversations.send")).toBe(false);
  // The project's "+" names who answers; the chat made opens, and a message in it goes to the
  // chat by its id.
  await app.press("label:New topic in site");
  await app.waitFor("label:Choose runtime and model");
  await app.press("role:radio[Ben]");
  await app.waitFor("text:Private chat with ben");
  await app.type(input, "from the phone");
  await app.press("label:Send");
  await app.waitUntil(() =>
    calls(app).some((call) => call.startsWith("call:conversations.send")),
  );
  expect(
    calls(app).find((call) => call.startsWith("call:conversations.send")),
  ).toContain('"conversationId":"worker-site-ben"');
  expect(
    calls(app).find((call) => call.startsWith("call:conversations.send")),
  ).not.toContain('"main"');
});

test("Reset context from a chat's row asks with the real scope, who and every topic, and only the agreed form goes out for the project", async () => {
  const app = await workspace();
  await app.waitFor("text:Looking at it now.");
  await app.rightClick(`${side}label:Ada`);
  await app.press("label:Clear context…");
  // The first question: this chat's context alone.
  await app.waitFor("role:dialog");
  expect(app.accessibility("role:dialog")?.label).toBe(
    "Clear the context of “site main”?",
  );
  await app.press("label:Clear context");
  // The host names what the clearing reaches; nothing is cleared yet, and the refusal that asks
  // for agreement is a question in the dialog, not a failure in the error bar.
  await app.waitFor("role:dialog");
  expect(app.accessibility("role:dialog")?.label).toBe(
    "Clear Ada’s project context?",
  );
  expect(app.texts()).toContain("· site main");
  expect(app.texts()).toContain("· Pricing page");
  expect(
    app.texts().some((text) => text?.includes("every topic of the agent?")),
  ).toBe(false);
  expect(app.shows("label:Clear all")).toBe(true);
  // Agreed to: the clear is for the project, and the dialog closes on the answer.
  await app.press("label:Clear all");
  await app.waitUntil(() =>
    calls(app).some((call) =>
      call.startsWith(
        'call:conversations.resetContext {"conversationId":"main-site","scope":"project"}',
      ),
    ),
  );
  await app.waitUntil(() => !app.shows("label:Clear all"));
});

test("a clearing refused once its scope is shown is said in the dialog, which stays open", async () => {
  const app = await workspace({ address: "reset-busy" });
  await app.waitFor("text:Looking at it now.");
  await app.rightClick(`${side}label:Ada`);
  await app.press("label:Clear context…");
  await app.press("label:Clear context");
  await app.waitFor("label:Clear all");
  await app.press("label:Clear all");
  // The host refuses: an agent of the chat is at work in another topic. Said where the person
  // can read it and try again; the dialog does not close as if it were done.
  await app.waitFor(
    "text:An agent is working in “site main”. Stop it there before clearing the context.",
  );
  expect(app.shows("label:Clear all")).toBe(true);
  expect(app.shows("text:Context cleared")).toBe(false);
  expect(
    calls(app).some((call) =>
      call.startsWith(
        'call:conversations.resetContext {"conversationId":"main-site","scope":"project"}',
      ),
    ),
  ).toBe(true);
});

test("the folded rail opens the working chat and expanding restores its project and menu", async () => {
  const app = await workspace({ conversation: "main-site" });
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:Collapse sidebar`);
  await app.waitFor("label:Expand sidebar");
  for (const title of [
    "site main",
    "Pricing page",
    "On B only",
    "Ada free",
    "api",
    "bare",
  ]) {
    expect(app.shows(side + "label:" + title)).toBe(false);
  }
  expect(app.shows(`${side}label:Free chats`)).toBe(true);
  await app.press(`${side}label:Ben · site · Pricing page`);
  await app.waitFor("text:Working on it.");
  expect(called(app, "call:conversations.create")).toBe(false);
  await app.press("label:Expand sidebar");
  const topic = `${side}label:Pricing page`;
  await app.waitUntil(() => app.accessibility(topic)?.selected === true);
  expect(app.shows(`${side}label:bare`)).toBe(true);
  await app.rightClick(`${side}label:Ada`);
  await app.waitFor("label:Clear context…");
  expect(app.shows("label:Project settings…")).toBe(false);
  expect(app.shows("role:menu >> label:New topic in site")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("label:Clear context…"));
});

test("a topic of a project with several folders is asked which it works in, the primary first; the order ticked is the order kept", async () => {
  const app = await workspace({ address: "legacy-host" });
  await app.waitFor("text:Looking at it now.");
  // The primary folder alone is the default: created as it is.
  await app.press(`${side}label:New topic in duo`);
  await app.waitFor("label:Create topic");
  expect(called(app, "call:conversations.create")).toBe(false);
  await app.press("label:Create topic");
  await app.waitFor("text:New topic");
  expect(
    calls(app).some((call) =>
      call.startsWith(
        'call:conversations.create {"projectId":"duo","directoryIds":["dir-a"]}',
      ),
    ),
  ).toBe(true);
  // B alone (§7 scenario 4: 乙只选 B).
  await app.press(`${side}label:New topic in duo`);
  await app.waitFor("label:Create topic");
  await app.press("label:Working directories");
  await app.waitFor("label:~/duo/a");
  await app.press("label:~/duo/a");
  expect(app.shows("text:Select at least one directory")).toBe(true);
  await app.press("label:~/duo/b");
  await app.keyboard.press("escape");
  await app.press("label:Create topic");
  await app.waitUntil(
    () =>
      calls(app).filter((call) => call.startsWith("call:conversations.create"))
        .length === 2,
  );
  expect(
    calls(app).some((call) =>
      call.startsWith(
        'call:conversations.create {"projectId":"duo","directoryIds":["dir-b"]}',
      ),
    ),
  ).toBe(true);
  // A then B: the order ticked.
  await app.press(`${side}label:New topic in duo`);
  await app.waitFor("label:Create topic");
  await app.press("label:Working directories");
  await app.waitFor("label:~/duo/b");
  await app.press("label:~/duo/b");
  await app.keyboard.press("escape");
  await app.press("label:Create topic");
  await app.waitUntil(
    () =>
      calls(app).filter((call) => call.startsWith("call:conversations.create"))
        .length === 3,
  );
  expect(
    calls(app).some((call) =>
      call.startsWith(
        'call:conversations.create {"projectId":"duo","directoryIds":["dir-a","dir-b"]}',
      ),
    ),
  ).toBe(true);
});

test("an existing topic's folders are changed from its row's menu, in their order", async () => {
  const app = await workspace({ address: "legacy-host" });
  await app.waitFor("text:Looking at it now.");
  await app.rightClick(`${side}label:On B only`);
  await app.press("label:Working directories…");
  await app.waitFor("text:Working directories of “On B only”");
  await app.press("label:Working directories");
  await app.waitFor("label:~/duo/b");
  // A comes after B, as it is ticked.
  await app.press("label:~/duo/a");
  await app.keyboard.press("escape");
  await app.press("label:Save");
  await app.waitUntil(() =>
    called(
      app,
      'call:conversations.update {"conversationId":"topic-duo","directoryIds":["dir-b","dir-a"]}',
    ),
  );
  await app.waitUntil(() => !app.shows("label:Save"));
  // A free chat's menu inside the Free chats popover has no such row.
  await app.press(`${side}label:Free chats`);
  await app.waitFor("id:free-chats-popover >> label:Ada free");
  await app.rightClick("id:free-chats-popover >> label:Ada free");
  await app.waitFor("label:Clear context…");
  expect(app.shows("label:Working directories…")).toBe(false);
});

test("a host that does not take a topic's folders says so in the dialog, which stays open, rather than the change shown as done", async () => {
  const app = await workspace({ address: "legacy-host-keep-folders" });
  await app.waitFor("text:Looking at it now.");
  await app.rightClick(`${side}label:On B only`);
  await app.press("label:Working directories…");
  await app.waitFor("text:Working directories of “On B only”");
  await app.press("label:Working directories");
  await app.waitFor("label:~/duo/b");
  await app.press("label:~/duo/a");
  await app.keyboard.press("escape");
  await app.press("label:Save");
  await app.waitFor(
    "text:The host did not take the change. Update the host to change a topic's folders.",
  );
  expect(app.shows("label:Save")).toBe(true);
});

test("a topic the host would not make, for one of its folders, says why in the dialog in the interface's words; nothing is made", async () => {
  for (const [locale, said, add, create] of [
    [
      "en-US",
      "Directories changed. Check your selection.",
      "New topic in duo",
      "Create topic",
    ],
    ["zh-CN", "工作目录已变更，请重新选择", "在「duo」新建话题", "新建话题"],
  ] as const) {
    const app = await workspace({
      address: "legacy-host-refuse-topic",
      locale,
    });
    await app.waitFor("text:Looking at it now.");
    await app.press(`${side}label:${add}`);
    await app.waitFor(`label:${create}`);
    await app.press(`label:${create}`);
    await app.waitFor(`text:${said}`);
    // The host's own English sentence is not what is read, and the dialog stays to be fixed.
    expect(
      app
        .texts()
        .some((text) => text?.includes("not a folder of this project")),
    ).toBe(false);
    expect(app.shows(`label:${create}`)).toBe(true);
    expect(app.shows(`${side}label:New topic`)).toBe(false);
    await app.dispose();
  }
});

test("the global Leader's door is marked in the list, and opens from the command palette", async () => {
  const app = await workspace({ address: "leader-bound" });
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:Free chats`);
  await app.waitFor("id:free-chats-popover >> label:Ada free >> text:Leader");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:free-chats-popover"));
  // The way to it from anywhere.
  await app.press(`${side}label:Pricing page`);
  await app.waitFor("text:Working on it.");
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.type("label:Search or run a command", "leader");
  await app.press("text:Leader chat · Ada free");
  await app.waitFor("text:Hi.");
});

test("a topic nobody answered in hides the empty right panel and empty composer metrics", async () => {
  const app = await workspace();
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:Expand duo`);
  await app.press(`${side}label:On B only`);
  await app.waitFor("text:Only B here.");
  expect(app.shows("id:panel-header-toggle")).toBe(false);
  expect(app.shows("label:Context")).toBe(false);
  expect(app.shows("id:composer-status-bar")).toBe(false);
  expect(app.texts()).not.toContain("No members yet");
});

test("an address that names a main chat of a project the host has not is nothing: the workspace shows a chat", async () => {
  const app = await workspace({ conversation: "project:nope" });
  await app.waitFor("text:Looking at it now.");
  expect(app.shows("text:Chat with Ada")).toBe(false);
});

test("on a phone the main chat is a chat's row of its own: its info panel has no Leader row and lists no tasks", async () => {
  const chat = await open(fixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
  });
  await chat.waitFor("label:site");
  await chat.press("label:Expand site");
  await chat.press("label:Ada");
  await chat.waitFor("text:Looking at it now.");
  expect(chat.shows("id:island-capsule")).toBe(false);
  await chat.press("label:Conversation info");
  await chat.waitFor("text:Nothing is waiting for you");
  expect(chat.shows("id:info-leader-row")).toBe(false);
  expect(chat.shows("text:#481 Price the page")).toBe(false);
  expect(chat.shows("text:#480 Ship the header")).toBe(false);
});

test("a main chat opens its archived history even before the archive list is subscribed", async () => {
  const app = await workspace({
    address: "cold-archive",
    conversation: "project:gone",
  });
  await app.waitFor("label:Unarchive");
  expect(app.shows("text:This conversation is archived")).toBe(true);
  // The historical main chat's page is titled as any chat with its own name is.
  expect(app.shows("text:gone main")).toBe(true);
  expect(app.shows("id:project-main-outgoing")).toBe(false);
  expect(called(app, "call:conversations.send")).toBe(false);
});

test("blocked sends link to the occupied topic and leave the draft in the original chat", async () => {
  const app = await workspace({ address: "busy-ben" });
  // The chat with Ben (his row, named for him) is not the topic he is at work in.
  await app.press(`${side}label:Ben >> nth=0`);
  await app.waitFor("text:Quiet in here.");
  await app.type(input, "@Ben check");
  expect(app.enabled("label:Send")).toBe(false);
  await app.press("label:Open topic");
  await app.waitUntil(
    () => selected(app, `${side}label:Pricing page`) === true,
  );
  await app.press(`${side}label:Ben >> nth=0`);
  await app.waitUntil(() => app.value(input) === "@Ben check");
  expect(called(app, "call:conversations.send")).toBe(false);
});

test("a chat whose agent has no session cannot clear an earlier participant's goal", async () => {
  const app = await workspace({ address: "new-leader" });
  await app.press(`${side}label:Expand loose`);
  await app.press(`${side}label:Loose thread`);
  await app.waitFor("text:Nothing to file it under.");
  await app.type(input, "/goal clear");
  expect(app.enabled("label:Send")).toBe(false);
  await app.keyboard.press("enter");
  expect(called(app, "call:sessions.clearGoal")).toBe(false);
  expect(called(app, "call:conversations.send")).toBe(false);
  expect(app.value(input)).toBe("/goal clear");
});

test("desktop with a global Leader has no Chat or Tasks nav", async () => {
  const app = await workspace({ address: "global-home-bound-sidebar" });
  await app.waitFor("text:Hi.");
  expect(app.shows("id:sidebar-nav-icon-chat")).toBe(false);
  expect(app.shows("id:sidebar-nav-icon-tasks")).toBe(false);
  await app.press("label:Collapse sidebar");
  await app.waitFor("label:Expand sidebar");
  expect(app.shows(`${side}label:Chat`)).toBe(false);
  expect(app.shows(`${side}label:Tasks`)).toBe(false);
});

test("home opens the existing Leader with its history, pinned once and protected from archive", async () => {
  const app = await workspace({ address: "global-home-bound" });
  await app.waitFor("text:Hi.");
  expect(called(app, "call:conversations.ensureGlobalLeader")).toBe(false);
  expect(selected(app, `${side}label:Leader`)).toBe(true);
  expect(app.count(`${side}label:Leader`)).toBe(1);
  expect(app.shows(`${side}label:Ada`)).toBe(false);
  await app.rightClick(`${side}label:Leader`);
  await app.waitFor("label:Clear context…");
  expect(app.shows("label:Archive")).toBe(false);
});

test("desktop pins the Leader above the list toolbar on short and tall windows", async () => {
  for (const height of [600, 800, 1080]) {
    const app = await workspace({
      address: "global-home-bound-sidebar",
      height,
    });
    const entry = `${side}label:Leader`;
    await app.waitFor(`${entry} >> text:Ready for review.`);
    expect(app.count(entry)).toBe(1);
    expect(app.shows(`${side}label:Inbox`)).toBe(false);
    const row = expectPresent(app.layout(entry));
    const avatar = expectPresent(app.layout("id:global-leader-avatar"));
    expect(row.height).toBe(64);
    expect(row.width).toBeGreaterThanOrEqual(270);
    expect(avatar.width).toBe(52);
    expect(avatar.clipped).toBe(false);
    // The row is pinned under navigation, so its center is not a fixed fraction of a
    // taller window. It stays below the sidebar header and in the upper half.
    expect(row.y).toBeGreaterThan(sizes.header);
    const center = (row.y + row.height / 2) / height;
    expect(center).toBeLessThan(0.48);
    const tools = expectPresent(app.layout("id:chat-list-head"));
    expect(tools.y).toBeGreaterThanOrEqual(row.y + row.height);
    expect(tools.y - row.y - row.height).toBeLessThanOrEqual(8);
    if (height === 600) {
      for (const name of ["site", "duo", "legacy", "loose"]) {
        await app.press(side + "label:Expand " + name);
      }
      await app.scroll(`${side}label:Pricing page`, 500);
      expect(expectPresent(app.layout(entry)).y).toBe(row.y);
      expect(app.shows(`${side}label:Settings`)).toBe(false);
      expect(
        expectPresent(app.layout("id:subscription-bar >> label:Settings"))
          .clipped,
      ).toBe(false);
    }
  }
});

test("narrow and collapsed Leader keep the unread count and open the same chat", async () => {
  const app = await workspace({
    address: "global-home-bound-sidebar",
    conversation: "topic-site",
  });
  const entry = `${side}label:Leader`;
  await app.waitFor("text:Working on it.");
  expect(selected(app, entry)).toBe(false);
  expect(app.shows(`${entry} >> text:Ada`)).toBe(true);
  await app.drag("label:Resize sidebar", { x: -40 });
  expect(expectPresent(app.layout("id:global-leader-avatar")).width).toBe(48);
  expect(app.shows(`${entry} >> text:Ada`)).toBe(false);
  expect(app.shows(`${entry} >> text:Ready for review.`)).toBe(true);
  await app.press("label:Collapse sidebar");
  await app.waitFor("label:Expand sidebar");
  expect(app.count(entry)).toBe(1);
  expect(expectPresent(app.layout("id:global-leader-avatar")).width).toBe(36);
  expect(expectPresent(app.layout(entry)).height).toBe(52);
  expect(app.shows(`${entry} >> id:unread-free-ada`)).toBe(true);
  await app.press(entry);
  await app.waitFor("text:Hi.");
  expect(selected(app, entry)).toBe(true);
  expect(called(app, "call:conversations.ensureGlobalLeader")).toBe(false);
});

test("switching the Leader from the composer preserves the draft and history across machines", async () => {
  const app = await workspace({ address: "global-home-bound" });
  await app.waitFor("text:Hi.");
  const picker = "id:conversation-composer >> label:Switch Leader agent";
  await app.waitFor(picker);
  expect(app.shows("id:composer-agent-picker >> text:Ada")).toBe(true);
  expect(app.shows("label:Switch")).toBe(false);
  await app.type(input, "Carry on");
  await app.press(picker);
  await app.waitFor("label:Zed");
  expect(app.shows("text:lab")).toBe(true);
  expect(app.shows("label:Captain")).toBe(false);
  await app.press("label:Zed");
  await app.waitFor("id:composer-agent-picker >> text:Zed");
  expect(
    called(
      app,
      'call:conversations.switchGlobalLeader {"conversationId":"free-ada","previousAgentId":"ada","agentId":"zed"}',
    ),
  ).toBe(true);
  expect(called(app, "call:conversations.setSteward")).toBe(false);
  expect(app.value(input)).toBe("Carry on");
  expect(app.shows("text:Hi.")).toBe(true);
  expect(app.shows(`${side}label:Leader >> text:Zed`)).toBe(true);
});

test("a new Leader keeps the agent's other chats separate and reopens without creating another", async () => {
  const app = await workspace({ address: "global-home" });
  await app.waitFor("text:Across all projects.");
  await app.press(`${side}label:Free chats`);
  await app.waitFor("id:free-chats-popover >> label:Ada free");
  await app.press("id:free-chats-popover >> label:Ada free");
  await app.waitFor("text:Hi.");
  await app.press(`${side}label:Leader`);
  await app.waitFor("text:Across all projects.");
  expect(
    calls(app).filter((c) =>
      c.startsWith("call:conversations.ensureGlobalLeader"),
    ),
  ).toEqual(["call:conversations.ensureGlobalLeader {}"]);
});

test("home asks who should coordinate across projects when the host cannot decide", async () => {
  const app = await workspace({ address: "global-home-pick" });
  await app.waitFor("label:Choose a Leader");
  await app.press("label:Choose a Leader");
  await app.waitFor("label:Search agents");
  await app.press("role:menuitemradio[Ada]");
  await app.waitFor("text:Across all projects.");
  expect(
    called(app, 'call:conversations.ensureGlobalLeader {"agentId":"ada"}'),
  ).toBe(true);
});

test("opening a topic link skips setup, and a late home response leaves the chat the user opened in place", async () => {
  const app = await workspace({
    address: "global-home-wait",
    conversation: "topic-site",
  });
  await app.waitFor("text:Working on it.");
  expect(called(app, "call:conversations.ensureGlobalLeader")).toBe(false);
  expect(expectPresent(app.layout("id:global-leader-row")).height).toBe(64);
  await app.press(`${side}label:Leader`);
  await app.waitFor("text:Opening Leader…");
  await app.press(`${side}label:Free chats`);
  await app.waitFor("id:free-chats-popover >> label:Ada free");
  await app.press("id:free-chats-popover >> label:Ada free");
  await app.waitFor("text:Hello.");
  await app.press("label:Finish global chat");
  await app.waitFor(`${side}label:Leader >> text:Ada`);
  expect(app.shows("text:Hello.")).toBe(true);
  expect(app.shows("text:Across all projects.")).toBe(false);
});

test("on a phone home opens once, then Back reveals the pinned chat and the project list", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "yuki://fixture/global-home-bound/",
  });
  await app.waitFor("text:Hi.");
  await app.waitFor("label:Switch Leader agent");
  const button = expectPresent(app.layout("label:Switch Leader agent"));
  expect(button.height).toBeGreaterThanOrEqual(44);
  expect(button.x + button.width).toBeLessThanOrEqual(390);
  await app.press("label:Switch Leader agent");
  await app.waitFor("label:Ben");
  await app.press("label:Ben");
  await app.waitFor("id:composer-agent-picker >> text:Ben");
  await app.press("label:Back");
  await app.waitFor("label:site");
  await app.press("label:Leader");
  await app.waitFor("text:Hi.");
});

test("an empty Leader chat explains its scope without sending a prompt", async () => {
  const app = await workspace({ address: "global-home-empty" });
  await app.waitFor(
    "text:Ask about progress across projects or what needs your attention.",
  );
  expect(app.shows(input)).toBe(true);
  expect(called(app, "call:conversations.send")).toBe(false);
  await app.press(`${side}label:Expand site`);
  await app.press(`${side}label:Ada`);
  await app.waitFor("text:Looking at it now.");
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.type("label:Search or run a command", "leader");
  await app.press("id:command-palette >> text:Leader");
  await app.waitFor(
    "text:Ask about progress across projects or what needs your attention.",
  );
});

test("Leader opens on empty tasks and keeps its chat without an unset action", async () => {
  const app = await workspace({ address: "global-home-bound" });
  await app.waitFor("text:Hi.");
  expect(app.shows("label:Unset Leader chat")).toBe(false);
  expect(
    app.shows("text:Ada is the Leader and coordinates work across projects."),
  ).toBe(false);
  await app.waitFor("text:No tasks in this chat yet");
  expect(app.shows("label:BTW")).toBe(false);
  await app.press("label:Files");
  await app.press("label:Tasks");
  expect(app.shows("text:Hi.")).toBe(true);
  expect(app.shows(`${side}label:Leader`)).toBe(true);
  expect(called(app, "call:conversations.ensureGlobalLeader")).toBe(false);
});

test("tablet home stays reachable after switching to a project", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1024,
    height: 768,
    locale: "en-US",
    urlScheme: "yuki://fixture/global-home-bound/",
  });
  await app.waitFor("text:Hi.");
  await app.press("label:Expand site");
  await app.press("label:Ada");
  await app.waitFor("text:Looking at it now.");
  await app.press("label:Leader");
  await app.waitFor("text:Hi.");
});

const pendingPicker =
  "direct-project-switchable-single-leader-global-home-bound-first-picker";

test("project agent switch keeps the draft, history and chat address", async () => {
  const app = await workspace({
    address: "direct-project-switchable",
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  await app.type(input, "Continue this work");
  await app.press("id:conversation-composer >> label:Switch");
  await app.waitFor("label:Ben");
  await app.press("label:Ben >> nth=1");
  await app.waitFor("id:composer-agent-picker >> text:Ben");
  expect(
    called(
      app,
      'call:conversations.switchProjectAgent {"conversationId":"main-site","previousAgentId":"ada","agentId":"ben"}',
    ),
  ).toBe(true);
  expect(app.value(input)).toBe("Continue this work");
  expect(app.shows("text:Looking at it now.")).toBe(true);
  await app.press("label:Send");
  await app.waitUntil(() =>
    called(
      app,
      'call:conversations.send {"conversationId":"main-site","expectedAgentId":"ben"',
    ),
  );
  expect(called(app, "call:projects.setLeader")).toBe(false);
});

test("a project with no conversations is a row of its own, and its settings offer a chat with an agent of it, which openProjectChat makes", async () => {
  const app = await workspace({
    address: "direct-project",
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  // "bare" has no chat: it is a row of its own. Its agents can still be written to, so the
  // folder folds: the arrow unfolds its two contacts, and pressing one opens their chat.
  expect(app.shows(`${side}label:bare`)).toBe(true);
  expect(app.shows(`${side}label:Expand bare`)).toBe(true);
  await app.press(`${side}label:Expand bare`);
  await app.waitUntil(() => app.count(`${side}label:Ada`) === 2);
  expect(app.count(`${side}label:Ben`)).toBe(2);
  await app.press(`${side}label:Ada >> nth=1`);
  await app.waitUntil(() =>
    called(
      app,
      'call:conversations.openProjectChat {"projectId":"bare","agentId":"ada"}',
    ),
  );
  await app.press(`${side}label:Projects`);
  await app.waitFor("text:~/workspace/bare");
  await app.press("label:bare");
  await app.waitFor("label:Chats");
  await app.press("label:Chats");
  await app.waitFor("label:Chat with Ben");
  await app.press("label:Chat with Ben");
  await app.waitFor("text:Private chat with ben");
  expect(
    called(
      app,
      'call:conversations.openProjectChat {"projectId":"bare","agentId":"ben"}',
    ),
  ).toBe(true);
  expect(called(app, "call:conversations.create")).toBe(false);
  // The chat made is the project's row now, named by who answers it.
  expect(app.shows(`${side}label:bare`)).toBe(true);
  expect(app.shows(`${side}label:Ben >> nth=0`)).toBe(true);
});

test("a direct project's chat does not list tasks in the side panel", async () => {
  const app = await workspace({
    address: "direct-project",
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  expect(app.shows("label:Check the release")).toBe(false);
  expect(app.shows("label:Ship the header")).toBe(false);
  expect(app.shows("label:Price the page")).toBe(false);
  expect(app.shows("label:Write the API")).toBe(false);
  await app.press(`${side}label:Ben >> nth=0`);
  await app.waitFor("text:Private chat with ben");
  expect(app.shows("label:Check the release")).toBe(false);
  expect(app.shows("label:Write the API")).toBe(false);
  expect(app.shows("label:Price the page")).toBe(false);
  expect(called(app, "call:conversations.send")).toBe(false);
});

test("direct projects reuse one Worker chat, keep it separate from Leader and do not mention other agents", async () => {
  const app = await workspace({
    address: "direct-project",
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  // The contacts are rows under the project: Ada's row is her historical main chat; Ben's makes his.
  const ben = `${side}label:Ben >> nth=0`;
  await app.press(ben);
  await app.waitFor("text:Private chat with ben");
  expect(app.shows("text:Automatic title")).toBe(true);
  expect(app.shows("label:Leader: Ben")).toBe(false);
  expect(app.shows("label:Leader: Ada")).toBe(false);
  expect(app.shows("id:conversation-composer >> label:Ada")).toBe(false);
  await app.press(`${side}label:Ada`);
  await app.waitFor("text:Looking at it now.");
  // The same project and agent is the same chat: the second press opens it, and nothing new is made.
  await app.press(ben);
  await app.waitFor("text:Private chat with ben");
  expect(
    calls(app).filter((c) =>
      c.startsWith("call:conversations.openProjectChat"),
    ),
  ).toEqual([
    'call:conversations.openProjectChat {"projectId":"site","agentId":"ben"}',
  ]);
  expect(called(app, "call:conversations.create")).toBe(false);
});

test("direct projects keep old transcripts readable without sending", async () => {
  const app = await workspace({
    address: "direct-project",
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  expect(app.shows(`${side}label:Chat history`)).toBe(false);
  await app.press(`${side}label:Pricing page`);
  await app.waitFor("text:Working on it.");
  expect(app.shows(input)).toBe(false);
  expect(app.shows("label:Leader: Ada")).toBe(false);
  expect(
    app.shows(
      "text:This conversation is read-only. Open the project or choose an agent to continue.",
    ),
  ).toBe(true);
  expect(called(app, "call:conversations.send")).toBe(false);
});

test("direct projects on a phone expose Workers under each project and retain Back navigation", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "yuki://fixture/direct-project/",
  });
  await app.waitFor("label:site");
  await app.press("label:Expand site");
  await app.press("label:Ben >> nth=0");
  await app.waitFor("text:Private chat with ben");
  await app.press("label:Back");
  await app.waitFor("label:site");
  await app.press("label:Ada");
  await app.waitFor("text:Looking at it now.");
});

test("direct projects clear only the selected agent’s context and identify affected history", async () => {
  const app = await workspace({
    address: "direct-project",
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  await app.press("label:New session");
  await app.waitFor("text:Clear Ada’s project context?");
  expect(app.shows("text:· Pricing page")).toBe(true);
  await app.press("label:Cancel");
  expect(calls(app).some((call) => call.includes('"scope":"project"'))).toBe(
    false,
  );
});

test("single Leader on desktop lists tasks and old chats directly under the project", async () => {
  const app = await workspace({
    address: "direct-project-single-leader-global-home-bound",
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  // The open chat's folder is unfolded on its own; its chats are rows, the main chat among them,
  // and what needs the person is marked on the heading (a blocked task), not counted as running.
  expect(app.shows("id:project-alert-site")).toBe(true);
  expect(app.shows("id:project-running-site")).toBe(false);
  await app.waitFor(`${side}label:#480 Ship the header`);
  expect(selected(app, `${side}label:site main`)).toBe(true);
  expect(app.shows(`${side}label:Ben`)).toBe(false);
  expect(app.shows(`${side}label:Chat history`)).toBe(false);
  expect(app.shows(`${side}label:Pricing page`)).toBe(true);
  expect(app.shows(`${side}label:#482 Write the API`)).toBe(false);
  expect(app.shows(`${side}label:#410 Backlog 0`)).toBe(false);
  await app.press(`${side}label:Fold site`);
  expect(app.shows(`${side}label:Pricing page`)).toBe(false);
});

test("desktop project arrows preserve the draft; the name opens nothing, the chat's row does", async () => {
  const app = await workspace({
    address:
      "direct-project-single-leader-global-home-bound-sidebar-two-running",
  });
  await app.waitFor("text:Hi.");
  const running = "id:project-running-site";
  await app.type(input, "Keep this draft");
  expect(app.shows(`${running} >> text:2`)).toBe(true);
  await app.press(`${side}label:Expand site`);
  // No separate task fold toggle anymore; the tasks show under the project.
  expect(app.shows(`${side}label:Fold tasks in site >> text:2`)).toBe(false);
  expect(app.shows(running)).toBe(false);
  expect(app.shows("id:project-task-task-main")).toBe(true);
  expect(app.shows("id:project-task-task-topic")).toBe(true);
  await app.press(`${side}label:Fold site`);
  expect(app.shows("id:project-task-task-main")).toBe(false);
  expect(app.shows(`${running} >> text:2`)).toBe(true);
  expect(selected(app, `${side}label:Leader`)).toBe(true);
  expect(app.value(input)).toBe("Keep this draft");
  expect(
    called(app, 'call:conversations.read {"conversationId":"main-site"'),
  ).toBe(false);
  // The name is a title: it hears no press, so nothing opens or folds from it.
  await app.press(`${side}label:site`).then(
    () => {
      throw new Error("the project's name is pressable");
    },
    (error) => {
      expect(String((error as Error)?.message ?? error)).toContain(
        "no pressable view",
      );
    },
  );
  expect(app.shows("text:Hi.")).toBe(true);
  expect(selected(app, `${side}label:Leader`)).toBe(true);
  expect(app.value(input)).toBe("Keep this draft");
  // The chat's own row opens the project's historical main chat.
  await app.press(`${side}label:Expand site`);
  await app.press(`${side}label:site main`);
  await app.waitFor("text:Looking at it now.");
  expect(selected(app, `${side}label:site main`)).toBe(true);
  expect(app.shows(`${side}text:LEAD`)).toBe(false);
  expect(called(app, "call:conversations.create")).toBe(false);
});

test("desktop combines project and Leader above the tasks while preserving the pinned global chat", async () => {
  const app = await workspace({
    address: "direct-project-single-leader-global-home-bound-sidebar-work-tree",
  });
  await app.waitFor("text:Hi.");
  const home = `${side}label:Leader`;
  const task = `${side}label:#480 Ship the header`;
  const before = expectPresent(app.layout(home));
  expect(before.height).toBe(64);
  expect(app.shows("id:project-running-site >> text:1")).toBe(true);
  expect(app.shows("id:project-alert-site")).toBe(true);
  await app.press(`${side}label:Expand site`);
  await app.waitFor(task);
  expect(app.shows("id:project-running-site")).toBe(false);
  expect(app.shows("id:project-alert-site")).toBe(true);
  expect(app.shows(`${side}label:site >> text:3`)).toBe(true);
  expect(app.shows(`${side}text:LEAD`)).toBe(false);
  // No Leader caption under the project's name, and no separate task fold toggle.
  expect(app.shows(`${side}label:Fold tasks in site >> text:5`)).toBe(false);
  expect(app.shows(`${side}label:site >> text:model`)).toBe(false);
  expect(app.shows("id:project-leader-runtime-site")).toBe(false);
  expect(app.shows(`${side}label:site >> text:Leader · Ada`)).toBe(false);
  expect(app.shows(`${side}label:#481 Price the page >> text:Failed`)).toBe(
    true,
  );
  const projectName = expectPresent(app.layout(`${side}text:site`));
  const title = expectPresent(app.layout(`${task} >> text:Ship the header`));
  expect(title.x).toBeGreaterThan(projectName.x);
  expect(app.shows("id:task-alert-board")).toBe(true);
  expect(app.shows("id:task-alert-task-topic")).toBe(true);
  expect(app.shows("id:task-alert-task-main")).toBe(false);
  expect(app.shows("id:project-task-layout")).toBe(false);
  expect(app.shows("id:project-running-site")).toBe(false);
  expect(app.shows("id:project-alert-site")).toBe(true);
  expect(app.shows(`${side}label:Pricing page`)).toBe(true);
  expect(selected(app, home)).toBe(true);
  await app.drag("label:Resize sidebar", { x: -40 });
  expect(expectPresent(app.layout("id:project-alert-site")).clipped).toBe(
    false,
  );
  expect(expectPresent(app.layout("id:task-alert-board")).clipped).toBe(false);
  expect(expectPresent(app.layout(home)).y).toBe(before.y);
  await app.press(task);
  await app.waitUntil(() => selected(app, task) === true);
  await app.press(`${side}label:Fold site`);
  expect(app.shows(task)).toBe(false);
  await app.press(`${side}label:Expand site`);
  expect(selected(app, task)).toBe(true);
  await app.press(`${side}label:site main`);
  await app.waitFor("text:Looking at it now.");
  expect(selected(app, task)).toBe(false);
  expect(selected(app, `${side}label:site main`)).toBe(true);
  expect(app.shows(task)).toBe(true);
  expect(called(app, "call:conversations.openProjectChat")).toBe(false);
  expect(called(app, "call:conversations.create")).toBe(false);
  await app.press(home);
  await app.waitFor("text:Hi.");
  expect(app.count(home)).toBe(1);
});

test("a project without a chat or active tasks is a row with no arrow and no empty task toggle", async () => {
  const app = await workspace({
    address: "direct-project-single-leader-global-home-bound",
  });
  await app.waitFor(`${side}label:site`);
  // "bare" has no chat of its own: it is a row of its own, with nothing to fold or count.
  expect(app.shows(`${side}label:bare`)).toBe(true);
  expect(app.shows(`${side}label:Expand bare`)).toBe(false);
  expect(app.shows("id:project-lead-bare")).toBe(false);
  // No Leader caption under the project's name anymore.
  expect(app.shows(`${side}text:No Leader yet`)).toBe(false);
  expect(app.shows(`${side}label:Fold tasks in bare`)).toBe(false);
  expect(app.shows("id:project-alert-bare")).toBe(false);
  expect(app.shows("id:project-running-bare")).toBe(false);
});

test("the '+' on a project's folder names an agent for its chat: openProjectChat makes it, and the same agent is the same chat", async () => {
  const app = await workspace({ address: "single-leader-runtime-mode" });
  await app.press(`${side}label:New topic in site`);
  await app.waitFor("label:Choose runtime and model");
  await app.press("role:radio[Ben]");
  await app.waitFor("text:Private chat with ben");
  expect(
    called(
      app,
      'call:conversations.openProjectChat {"projectId":"site","agentId":"ben"}',
    ),
  ).toBe(true);
  expect(called(app, "call:conversations.create")).toBe(false);
  expect(app.shows(`${side}label:Automatic title`)).toBe(true);
  // Away and back: the same project and agent is the same chat, as the host's `directOf` keeps it.
  await app.press(`${side}label:site main`);
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:New topic in site`);
  await app.waitFor("label:Choose runtime and model");
  await app.press("role:radio[Ben]");
  await app.waitFor("text:Private chat with ben");
  expect(
    calls(app).filter((call) =>
      call.startsWith("call:conversations.openProjectChat"),
    ),
  ).toEqual([
    'call:conversations.openProjectChat {"projectId":"site","agentId":"ben"}',
    'call:conversations.openProjectChat {"projectId":"site","agentId":"ben"}',
  ]);
  expect(app.count(`${side}label:Automatic title`)).toBe(1);
  expect(called(app, "call:conversations.create")).toBe(false);
});

test("a project with no conversations makes its first chat from its own row: the '+' names an agent, and openProjectChat makes their chat", async () => {
  const app = await workspace({ address: "single-leader-runtime-mode" });
  // The empty project is a row of its own: a static name, no arrow, and a "+" of its own.
  expect(app.shows(`${side}label:bare`)).toBe(true);
  expect(app.shows(`${side}label:Expand bare`)).toBe(false);
  await app.press(`${side}label:New topic in bare`);
  await app.waitFor("label:Choose runtime and model");
  await app.press("role:radio[Ben]");
  await app.waitFor("text:Private chat with ben");
  expect(
    called(
      app,
      'call:conversations.openProjectChat {"projectId":"bare","agentId":"ben"}',
    ),
  ).toBe(true);
  expect(called(app, "call:conversations.create")).toBe(false);
});

test("single Leader on a phone opens the project chat and exposes active tasks", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "yuki://fixture/direct-project-single-leader/",
  });
  await app.waitFor("label:Expand site");
  await app.press("label:Expand site");
  await app.waitFor("label:#480 Ship the header");
  expect(app.shows("label:Ben")).toBe(false);
  expect(app.shows("label:Chat history")).toBe(false);
  expect(app.shows("label:Pricing page")).toBe(true);
  await app.press("label:site main");
  await app.waitFor("text:Looking at it now.");
});

test("a send carries the chat's id alone: no project, no main flag, no expected Leader, no model override", async () => {
  const app = await workspace({
    address: "direct-project-single-leader-global-home-bound",
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  await app.type(input, "Existing chat message");
  await app.press("label:Send");
  await app.waitUntil(() =>
    calls(app).some((call) =>
      call.startsWith('call:conversations.send {"conversationId":"main-site"'),
    ),
  );
  const sent = expectPresent(
    calls(app).find((call) => call.startsWith("call:conversations.send")),
  );
  expect(sent).toContain('"conversationId":"main-site"');
  expect(sent).toContain('"text":"Existing chat message"');
  expect(sent).not.toContain('"projectId"');
  expect(sent).not.toContain('"main"');
  expect(sent).not.toContain('"expectedLeaderId"');
  expect(sent).not.toContain('"modelOverride"');
});

test("direct chat follows host isMain even when directAgentId matches project leaderAgentId", async () => {
  const app = await workspace({
    address: "direct-project-non-main-direct",
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  expect(app.shows("text:site main")).toBe(true);
  expect(app.shows("label:Leader: Ada")).toBe(false);
  expect(app.shows("label:Check the release")).toBe(false);
});

test("recent projects put a new task from the global Leader above an old project chat", async () => {
  const app = await workspace({
    address: "direct-project-single-leader-global-home-bound-recent-projects",
  });
  // Every project is a folder; "api" has no chat, but the global Leader's new task in it
  // keeps it first, and "bare" (nothing at all) sorts with the untouched by name.
  const order = () =>
    app.texts().filter((name) => ["api", "site", "duo", "bare"].includes(name));
  expect(order()).toEqual(["api", "site", "duo", "bare"]);
  await app.press("label:Progress on B");
  expect(order()).toEqual(["duo", "api", "site", "bare"]);
  await app.press("label:Refresh metadata");
  expect(order()).toEqual(["duo", "api", "site", "bare"]);
  expect(expectPresent(app.layout(`${side}label:Leader`)).y).toBeLessThan(
    expectPresent(app.layout(`${side}label:duo`)).y,
  );
});

test("free chat history opens in a top-bar popover, leaves full sidebar room to projects, and keeps the draft", async () => {
  const app = await workspace({
    address: "direct-project-single-leader-global-home-bound-sidebar-long-list",
    height: 600,
  });
  await app.waitFor("text:Hi.");
  const trigger = `${side}label:Free chats`;
  const popover = "id:free-chats-popover";
  const first = `${popover} >> label:Morning ideas`;
  const create = `${popover} >> label:New free chat`;
  const project = `${side}label:site`;
  const leader = `${side}label:Leader`;
  const collapse = `${side}label:Collapse sidebar`;
  const top = (selector: string) => expectPresent(app.layout(selector)).y;
  expect(app.count(trigger)).toBe(1);
  expect(app.count(leader)).toBe(1);
  // The single trigger sits in the sidebar top bar beside Collapse sidebar, above Leader and Projects.
  expect(Math.abs(top(trigger) - top(collapse))).toBeLessThanOrEqual(2);
  expect(expectPresent(app.layout(trigger)).x).toBeLessThan(
    expectPresent(app.layout(collapse)).x,
  );
  expect(top(trigger)).toBeLessThan(top(leader));
  expect(top(leader)).toBeLessThan(top(project));
  expect(app.shows(`${side}label:Morning ideas`)).toBe(false);
  expect(app.shows("id:free-chats-unread >> text:5")).toBe(true);
  expect(expectPresent(app.layout(project)).clipped).toBe(false);

  const projectStart = top(project);
  await app.drag("label:Resize sidebar", { x: -50 });
  await app.scroll(project, 800);
  expect(top(project)).toBeLessThan(projectStart);

  const before = calls(app);
  await app.press(trigger);
  await app.waitFor(popover);
  expect(app.accessibility(trigger)?.expanded).toBe(true);
  expect(app.shows(first)).toBe(true);
  expect(app.shows(create)).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows(popover));
  expect(app.accessibility(trigger)?.expanded).toBe(false);
  expect(selected(app, leader)).toBe(true);
  expect(calls(app)).toEqual(before);

  await app.press(trigger);
  await app.waitFor(first);
  await app.press(first);
  await app.waitFor("text:Saved reply.");
  await app.waitUntil(() => !app.shows(popover));
  expect(selected(app, trigger)).toBe(true);
  await app.type(input, "Continue later");
  await app.press(leader);
  await app.waitFor("text:Hi.");
  expect(selected(app, trigger)).toBe(false);

  await app.press(trigger);
  await app.waitFor(first);
  await app.press(first);
  await app.waitFor("text:Earlier thought.");
  await app.waitUntil(() => app.value(input) === "Continue later");

  await app.press(trigger);
  await app.waitFor(create);
  await app.press(create);
  await app.waitFor("text:Chat with Ada");
  await app.waitUntil(() => !app.shows(popover));
  expect(
    calls(app).filter((call) => call.startsWith("call:conversations.create")),
  ).toEqual([
    'call:conversations.create {"agentIds":["ada"],"stewardId":"ada"}',
  ]);
});

test("single Leader desktop creates independent free chats from the popover without overwriting Leader or projects", async () => {
  const app = await workspace({
    address: "direct-project-single-leader-global-home-bound-sidebar",
  });
  await app.waitFor("text:Hi.");
  // ADR-0006 navigation invariants remain intact, and no inline Free chats group appears in the list.
  expect(app.shows("id:sidebar-nav-icon-chat")).toBe(false);
  expect(app.shows("id:sidebar-nav-icon-tasks")).toBe(false);
  expect(selected(app, `${side}label:Leader`)).toBe(true);
  expect(app.count(`${side}label:Free chats`)).toBe(1);
  expect(app.shows(`${side}label:New free chat`)).toBe(false);

  // Opening the popover lists existing unarchived chats and creates a new free chat cleanly.
  await app.press(`${side}label:Free chats`);
  await app.waitFor("id:free-chats-popover");
  await app.press("id:free-chats-new");
  await app.waitFor("text:Chat with Ada");
  await app.waitUntil(() => !app.shows("id:free-chats-popover"));
  expect(
    called(
      app,
      'call:conversations.create {"agentIds":["ada"],"stewardId":"ada"}',
    ),
  ).toBe(true);
  expect(called(app, "call:conversations.ensureGlobalLeader")).toBe(false);
  expect(selected(app, `${side}label:Leader`)).toBe(false);
  expect(selected(app, `${side}label:Free chats`)).toBe(true);

  // Sending a message persists in this free chat without creating projects or tasks.
  await app.type(input, "Brainstorm release notes");
  await app.press("label:Send");
  await app.waitFor("text:Reply: Brainstorm release notes");
  expect(
    calls(app).some((call) =>
      call.startsWith(
        'call:conversations.send {"conversationId":"free-chat-1"',
      ),
    ),
  ).toBe(true);
  expect(called(app, "call:projects.create")).toBe(false);
  expect(called(app, "call:tasks.create")).toBe(false);
  expect(app.shows(`${side}label:Brainstorm release notes`)).toBe(false);

  // Switching away to Leader and to a project preserves both histories, and returning via popover continues the free chat.
  await app.press(`${side}label:Leader`);
  await app.waitFor("text:Hi.");
  expect(selected(app, `${side}label:Leader`)).toBe(true);
  expect(selected(app, `${side}label:Free chats`)).toBe(false);
  await app.press(`${side}label:Expand site`);
  await app.press(`${side}label:site main`);
  await app.waitFor("text:Looking at it now.");
  expect(selected(app, `${side}label:site main`)).toBe(true);
  await app.press(`${side}label:Free chats`);
  await app.waitFor("id:free-chats-popover >> label:Brainstorm release notes");
  await app.press("id:free-chats-popover >> label:Brainstorm release notes");
  await app.waitFor("text:Reply: Brainstorm release notes");
  expect(selected(app, `${side}label:Free chats`)).toBe(true);

  const createdCount = () =>
    calls(app).filter((call) => call.startsWith("call:conversations.create"))
      .length;

  // Repeated creation from the popover and command palette each make distinct chats.
  await app.press(`${side}label:Free chats`);
  await app.waitFor("id:free-chats-popover >> label:New free chat");
  await app.press("id:free-chats-popover >> label:New free chat");
  await app.waitFor("text:Chat with Ada");
  expect(createdCount()).toBe(2);
  await app.type(input, "Second standalone note");
  await app.press("label:Send");
  await app.waitFor("text:Reply: Second standalone note");
  expect(
    calls(app).some((call) =>
      call.startsWith(
        'call:conversations.send {"conversationId":"free-chat-2"',
      ),
    ),
  ).toBe(true);
  await app.press(`${side}label:Free chats`);
  await app.waitFor("id:free-chats-popover >> label:Brainstorm release notes");
  expect(
    app.shows("id:free-chats-popover >> label:Second standalone note"),
  ).toBe(true);
  await app.press("id:free-chats-popover >> label:New free chat");
  await app.waitFor("text:Chat with Ada");
  expect(createdCount()).toBe(3);

  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.type("label:Search or run a command", "free");
  await app.press("id:command-palette >> text:New free chat");
  await app.waitFor("text:Chat with Ada");
  expect(createdCount()).toBe(4);

  // Collapsed sidebar rail replaces the rail "+" with the same single Free chats popover button.
  await app.press("label:Collapse sidebar");
  await app.waitFor("label:Expand sidebar");
  expect(app.shows(`${side}label:Chat`)).toBe(false);
  expect(app.shows(`${side}label:Tasks`)).toBe(false);
  expect(app.count(`${side}label:Free chats`)).toBe(1);
  await app.press(`${side}label:Free chats`);
  await app.waitFor("id:free-chats-popover >> label:New free chat");
  await app.press("id:free-chats-popover >> label:New free chat");
  await app.waitUntil(() => createdCount() === 5);
});

test("free chats work with no project context and survive refresh to continue the conversation", async () => {
  const fresh = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme:
      "yuki://fixture/leader-direct-project-single-leader-global-home-bound-no-projects/",
  });
  await fresh.waitFor("text:Hi.");
  expect(fresh.shows(`${side}label:site`)).toBe(false);
  expect(fresh.count(`${side}label:Free chats`)).toBe(1);
  await fresh.press(`${side}label:Free chats`);
  await fresh.waitFor("id:free-chats-new");
  await fresh.press("id:free-chats-new");
  await fresh.waitFor("text:Chat with Ada");
  await fresh.type(input, "No project needed");
  await fresh.press("label:Send");
  await fresh.waitFor("text:Reply: No project needed");
  await fresh.press(`${side}label:Leader`);
  await fresh.waitFor("text:Hi.");
  await fresh.press(`${side}label:Free chats`);
  await fresh.waitFor("id:free-chats-popover >> label:No project needed");
  await fresh.press("id:free-chats-popover >> label:No project needed");
  await fresh.waitFor("text:Reply: No project needed");
  expect(called(fresh, "call:projects.")).toBe(false);
  expect(called(fresh, "call:tasks.")).toBe(false);
  fresh.dispose();

  // Simulating a refresh on the saved free chat URL reopens the same chat with history and marks the Free chats button selected.
  const reloaded = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme:
      "yuki://fixture/leader-direct-project-single-leader-global-home-bound-no-projects-saved-free/?conversation=saved-free",
  });
  await reloaded.waitFor("text:Saved reply.");
  expect(selected(reloaded, `${side}label:Free chats`)).toBe(true);
  expect(selected(reloaded, `${side}label:Leader`)).toBe(false);
  await reloaded.type(input, "Follow up after reload");
  await reloaded.press("label:Send");
  await reloaded.waitFor("text:Reply: Follow up after reload");
  expect(reloaded.shows("text:Earlier thought.")).toBe(true);
  expect(reloaded.shows("text:Saved reply.")).toBe(true);
  reloaded.dispose();
});

test("single Leader tablet and phone expose a single Free chats header button", async () => {
  const tablet = await open(fixture, {
    platform: "web",
    width: 1024,
    height: 768,
    locale: "en-US",
    urlScheme: "yuki://fixture/direct-project-single-leader-global-home-bound/",
  });
  await tablet.waitFor("text:Hi.");
  expect(tablet.count("label:Free chats")).toBe(1);
  expect(tablet.shows("label:New free chat")).toBe(false);
  await tablet.press("label:Free chats");
  await tablet.waitFor("id:free-chats-new");
  await tablet.press("id:free-chats-new");
  await tablet.waitFor("text:Chat with Ada");
  expect(
    called(
      tablet,
      'call:conversations.create {"agentIds":["ada"],"stewardId":"ada"}',
    ),
  ).toBe(true);
  tablet.dispose();

  const phone = await open(fixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "yuki://fixture/direct-project-single-leader-global-home-bound/",
  });
  await phone.waitFor("text:Hi.");
  await phone.press("label:Back");
  await phone.waitFor("label:Free chats");
  expect(phone.count("label:Free chats")).toBe(1);
  expect(phone.shows("label:New free chat")).toBe(false);
  await phone.press("label:Free chats");
  await phone.waitFor("id:free-chats-sheet");
  await phone.press("id:free-chats-new");
  await phone.waitFor("text:Chat with Ada");
  phone.dispose();
});

test("phone keeps free chats in the header sheet and still finds them via search without a second Leader", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme:
      "yuki://fixture/direct-project-single-leader-global-home-bound-long-list/",
  });
  await app.waitFor("text:Hi.");
  await app.press("label:Back");
  await app.waitFor("label:Free chats");
  expect(app.shows("label:Morning ideas")).toBe(false);
  expect(app.shows("id:free-chats-unread >> text:5")).toBe(true);
  await app.press("label:Free chats");
  await app.waitFor("id:free-chats-sheet >> label:Morning ideas");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:free-chats-sheet"));
  await app.press("label:Search conversations");
  await app.type("label:Search conversations", "morning");
  expect(app.count("label:Morning ideas")).toBe(1);
  expect(app.count("label:Leader")).toBe(1);
  await app.press("label:Morning ideas");
  await app.waitFor("text:Saved reply.");
});

test("the first Leader needs no custom agents", async () => {
  const app = await workspace({
    address: "global-home-runtime-mode-no-custom",
  });
  await app.press("id:runtime-picker");
  await app.waitFor("text:No agents yet");
  expect(app.shows("text:Auto only")).toBe(false);
  await app.type("label:Search agents and runtimes", "codex");
  await app.press("label:Codex");
  await app.press("label:Apply");
  await app.waitUntil(() =>
    called(app, 'call:conversations.ensureGlobalLeader {"agentId":"internal"}'),
  );
  expect(called(app, "call:agents.resolveRuntime ")).toBe(true);
  expect(called(app, "call:agents.create ")).toBe(false);
});

test("a named Leader can switch in chat and in settings", async () => {
  const app = await workspace({ address: "global-home-bound-runtime-mode" });
  await app.waitFor("text:Hi.");
  await app.waitFor("id:runtime-picker");
  expect(app.shows("id:composer-agent-name")).toBe(false);
  await app.press("id:subscription-bar >> label:Settings");
  await app.press("id:settings-page >> id:runtime-picker");
  expect(app.shows("label:Model for this chat")).toBe(false);
  await app.press("label:Ben");
  await app.waitUntil(() =>
    called(
      app,
      'call:conversations.switchGlobalLeader {"conversationId":"free-ada","previousAgentId":"ada","agentId":"ben"}',
    ),
  );
});

test("an ordinary Leader chat switches between custom agents and runtimes and keeps the draft", async () => {
  const app = await workspace({
    address: "global-home-bound-runtime-mode-runtime-ada",
  });
  await app.waitFor("text:Hi.");
  await app.type(input, "Carry on");
  await app.press("id:runtime-picker");
  await app.waitFor("label:Ben");
  await app.press("label:Choose runtime and model");
  await app.waitFor("text:Runtime configuration");
  expect(app.shows("text:Name")).toBe(false);
  expect(app.shows("text:From a template")).toBe(false);
  await app.type("label:Model", "fast");
  await app.press("label:Apply");
  expect(app.value(input)).toBe("Carry on");
  expect(called(app, "call:agents.resolveRuntime ")).toBe(true);
  expect(called(app, "call:agents.create ")).toBe(false);
  expect(
    called(
      app,
      'call:conversations.switchGlobalLeader {"conversationId":"free-ada","previousAgentId":"ada","agentId":"fast"}',
    ),
  ).toBe(true);
});

test("new free chats offer both choices before creation and keep switching available afterwards", async () => {
  const app = await workspace({ address: `${pendingPicker}-runtime-mode` });
  await app.press(`${side}label:Free chats`);
  await app.waitFor("id:free-chats-new");
  await app.press("id:free-chats-new");
  await app.waitFor("label:Choose runtime and model");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("label:Choose runtime and model"));
  expect(called(app, "call:conversations.create ")).toBe(false);
  expect(selected(app, `${side}label:Leader`)).toBe(true);
  // Escape restores the originating popover, ready to try a different location.
  await app.waitFor("id:free-chats-popover");
  await app.waitFor("id:free-chats-new");
  await app.press("id:free-chats-new");
  await app.waitFor("label:Choose runtime and model");
  await app.press("label:Ben");
  await app.waitFor("text:Chat with Ben");
  await app.waitFor("id:runtime-picker");
  expect(app.shows("id:composer-agent-name")).toBe(false);
  expect(
    called(
      app,
      'call:conversations.create {"agentIds":["ben"],"stewardId":"ben"}',
    ),
  ).toBe(true);
});

test("a free chat started without an agent keeps unified agent and runtime switching", async () => {
  const app = await workspace({ address: `${pendingPicker}-runtime-mode` });
  await app.press(`${side}label:Free chats`);
  await app.waitFor("id:free-chats-new");
  await app.press("id:free-chats-new");
  await app.type("label:Search agents and runtimes", "codex");
  await app.press("label:Codex");
  await app.press("label:Apply");
  await app.waitUntil(() =>
    called(
      app,
      'call:conversations.create {"agentIds":["internal"],"stewardId":"internal"}',
    ),
  );
  await app.type(input, "First draft");
  await app.press("label:Send");
  await app.waitFor("text:Reply: First draft");
  await app.type(input, "Continue here");
  await app.press("id:runtime-picker");
  await app.waitFor("label:Ben");
  await app.press("label:Choose runtime and model");
  await app.waitFor("text:Runtime configuration");
  await app.type("label:Model", "fast");
  await app.press("label:Apply");
  await app.waitUntil(() =>
    called(
      app,
      'call:conversations.setSteward {"conversationId":"free-chat-1","agentId":"fast"}',
    ),
  );
  expect(app.shows("text:Reply: First draft")).toBe(true);
  expect(app.value(input)).toBe("Continue here");
  expect(called(app, "call:conversations.switchGlobalLeader ")).toBe(false);
});

test("the runtime picker on a historical main chat that can switch changes its agent, and touches no runtime", async () => {
  const app = await workspace({
    address: `${pendingPicker}-runtime-mode-runtime-ada`,
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  await app.type(input, "Continue the review");
  await app.press("id:runtime-picker");
  await app.waitFor("label:Ben");
  await app.press("label:Choose runtime and model");
  await app.waitFor("text:Runtime configuration");
  await app.type("label:Model", "fast");
  await app.press("label:Apply");
  await app.waitUntil(() =>
    called(
      app,
      'call:conversations.switchProjectAgent {"conversationId":"main-site","previousAgentId":"ada","agentId":"fast"}',
    ),
  );
  // The chat's agent changed; the project's configured runtime did not.
  expect(called(app, "call:projects.setRuntime ")).toBe(false);
  expect(app.value(input)).toBe("Continue the review");
  expect(app.shows("text:Looking at it now.")).toBe(true);
});

test("project settings do not show a project default runtime picker", async () => {
  const app = await workspace({
    address: `${pendingPicker}-runtime-mode`,
    conversation: "main-site",
  });
  await app.waitFor("id:runtime-picker");
  await app.press(`${side}label:Project actions >> nth=0`);
  await app.press("label:Project settings…");
  await app.waitFor("id:project-share-reports");
  expect(app.shows("id:runtime-picker")).toBe(false);
  expect(app.shows("text:Following Leader")).toBe(false);
  expect(app.shows("text:Project override")).toBe(false);
});

test("Leader settings offer a runtime and instructions in place of the roster", async () => {
  const app = await workspace({ address: "global-home-bound-runtime-mode" });
  await app.waitFor("text:Hi.");
  await app.press("id:subscription-bar >> label:Settings");
  await app.waitFor("id:settings-page >> text:Default Leader");
  expect(app.shows("id:settings-page >> text:Instructions")).toBe(true);
  expect(app.shows("id:settings-page >> label:Display name")).toBe(false);
  expect(app.shows("id:settings-page >> text:Ben")).toBe(false);
  expect(app.shows("id:settings-page >> text:Agents")).toBe(false);
  expect(app.shows("id:settings-page >> label:Custom agents")).toBe(true);
  await app.type("id:settings-page >> label:Instructions", "Use short reports");
  await app.press("id:settings-page >> label:Save");
  await app.waitUntil(() =>
    called(
      app,
      'call:conversations.setLeaderInstructions {"instructions":"Use short reports"}',
    ),
  );
});

function profileUpdates(app: App): unknown[] {
  const prefix = "call:conversations.setLeaderProfile ";
  return calls(app)
    .filter((line) => line.startsWith(prefix))
    .map((line): unknown => JSON.parse(line.slice(prefix.length)));
}

test("Leader profile warns when stored data is unreadable", async () => {
  const app = await workspace({
    address: "global-home-bound-runtime-mode-broken-profile",
  });
  await app.press("id:subscription-bar >> label:Settings");
  await app.waitFor(
    "text:Could not read the Leader profile. Editing is disabled.",
  );
  expect(app.shows("id:settings-page >> label:Display name")).toBe(false);
  expect(profileUpdates(app)).toEqual([]);
});

test("Leader profile updates the sidebar and replies independently of the agent", async () => {
  const app = await workspace({
    address: "global-home-bound-runtime-mode-profile",
  });
  await app.waitFor("text:Hi.");
  await app.press("id:subscription-bar >> label:Settings");
  const name = "id:settings-page >> label:Display name";
  await app.waitFor(name);
  await app.type(name, "Luna");
  const data =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  app.onPick(() => [
    {
      name: "portrait.png",
      type: "image/png",
      data: Uint8Array.from(atob(data), (ch) => ch.codePointAt(0) ?? 0),
    },
  ]);
  await app.press("label:Choose picture");
  await app.waitFor("label:Change picture");
  expect(app.value(name)).toBe("Luna");
  await app.press("label:Save name");
  await app.waitUntil(() => profileUpdates(app).length === 2);
  expect(profileUpdates(app)).toEqual([
    { avatarSeed: `image:data:image/png;base64,${data}` },
    { name: "Luna" },
  ]);
  await app.keyboard.press("escape");
  await app.waitFor("id:global-leader-row >> text:Luna");
  await app.waitFor("id:reply-meta >> text:Luna");
  await app.press("id:subscription-bar >> label:Settings");
  await app.waitFor("label:Change picture");
  expect(app.value(name)).toBe("Luna");
  await app.press("label:Restore default");
  await app.waitFor("label:Choose picture");
  await app.clear(name);
  await app.press("label:Save name");
  await app.waitUntil(() => profileUpdates(app).length === 4);
  expect(profileUpdates(app).slice(2)).toEqual([
    { avatarSeed: "" },
    { name: "" },
  ]);
  await app.keyboard.press("escape");
  await app.waitFor("id:global-leader-row >> text:Leader");
  await app.waitFor("id:reply-meta >> text:Ada");
  expect(called(app, "call:agents.update ")).toBe(false);
});

test("Leader profile controls fit a narrow phone", async () => {
  const app = await workspace({
    address: "global-home-bound-runtime-mode-profile",
  });
  await app.press("id:subscription-bar >> label:Settings");
  await app.waitFor("label:Save name");
  await app.setViewport(320, 844);
  await app.press("role:dialog >> label:Leader");
  await app.waitFor("label:Save name");
  for (const control of [
    "Choose picture",
    "Restore default",
    "Display name",
    "Save name",
  ]) {
    const bounds = expectPresent(app.layout(`label:${control}`));
    expect(bounds.clipped).toBe(false);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(320);
  }
});

test("custom agents stay separate from launch configurations in Settings", async () => {
  const app = await workspace({ address: "global-home-bound-runtime-mode" });
  await app.press("id:subscription-bar >> label:Settings");
  await app.press("label:Custom agents");
  await app.waitFor("id:settings-page >> text:Ben");
  expect(app.shows("id:settings-page >> text:Auto only")).toBe(false);
  await app.press("label:New");
  await app.type("label:Name", "Reviewer");
  await app.press("label:Next");
  await app.type("label:Instructions", "Read twice");
  await app.press("label:Create");
  await app.waitUntil(() => called(app, "call:agents.create "));
  expect(
    calls(app).find((line) => line.startsWith("call:agents.create ")),
  ).toContain('"instructions":"Read twice"');
  expect(called(app, "call:agents.resolveRuntime ")).toBe(false);
});

test("deleting a custom agent requires confirmation", async () => {
  const app = await workspace({ address: "global-home-bound-runtime-mode" });
  await app.press("id:subscription-bar >> label:Settings");
  await app.press("label:Custom agents");
  await app.press("label:Edit agent · Ben");
  await app.press("label:Edit");
  await app.press("label:Delete");
  await app.press("label:Cancel >> nth=0");
  expect(called(app, "call:agents.delete ")).toBe(false);
  await app.press("label:Delete");
  await app.press("label:Delete agent");
  await app.waitUntil(() =>
    called(app, 'call:agents.delete {"agentId":"ben"}'),
  );
});

test("a deleted agent stays readable in historical messages without appearing in custom agents", async () => {
  const app = await workspace({
    address: "global-home-bound-runtime-mode-deleted-agent",
    conversation: "topic-site",
  });
  await app.waitFor("text:Archived insight from Former.");
  expect(app.shows("text:Former")).toBe(true);
  await app.press("id:subscription-bar >> label:Settings");
  await app.press("label:Custom agents");
  await app.waitFor("id:settings-page >> text:Ben");
  expect(app.shows("id:settings-page >> text:Former")).toBe(false);
});

test("a new agent made in a project's chat picker opens its own chat; the project's runtime is untouched", async () => {
  const app = await workspace({ address: "single-leader-runtime-mode" });
  await app.press(`${side}label:New topic in site`);
  await app.waitFor("label:Choose runtime and model");
  await app.press("label:New agent");
  await app.type("label:Name", "Tester");
  await app.press("label:Next");
  await app.type("label:Instructions", "Run all tests");
  await app.press("label:Create");
  await app.waitFor("text:Private chat with new-agent");
  expect(
    called(
      app,
      'call:conversations.openProjectChat {"projectId":"site","agentId":"new-agent"}',
    ),
  ).toBe(true);
  expect(called(app, "call:projects.setRuntime ")).toBe(false);
  expect(called(app, "call:agents.update ")).toBe(false);
  expect(called(app, "call:conversations.create ")).toBe(false);
});

test("runtime picker reflects conversation modelOverride and project conversations omit legacy member counts", async () => {
  const app = await workspace({
    address: `${pendingPicker}-runtime-mode-runtime-ada-override-fast`,
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  expect(app.shows("id:runtime-picker >> text:fast · This computer")).toBe(
    true,
  );
  await app.press(`${side}label:New topic in site`);
  await app.waitFor("label:Choose runtime and model");
  await app.press("label:Ben");
  await app.waitFor("text:Automatic title");
  await app.press(`${side}label:Project actions >> nth=0`);
  await app.press("label:Project settings…");
  await app.press("text:Chats");
  await app.waitFor("text:Chat history");
  expect(app.shows("text:1 agent")).toBe(false);
  expect(app.shows("text:0 agents")).toBe(false);
});

for (const leader of [false, true]) {
  test(`the selected ${leader ? "Leader" : "free chat"} takes the first keys without clicking the composer`, async () => {
    const app = await workspace(leader ? { address: "global-home-bound" } : {});
    await app.waitFor(leader ? "text:Hi." : "text:Looking at it now.");
    if (leader) await app.press(side + "label:Leader");
    else {
      await app.press(side + "label:Free chats");
      await app.press("id:free-chats-popover >> label:Ada free");
    }
    for (const key of "abc") await app.keyboard.press(key);
    expect(app.texts()).toContain("abc");
    await app.keyboard.press("enter");
    await app.keyboard.press("x");
    const sends = calls(app).filter((line) =>
      line.startsWith("call:conversations.send "),
    );
    expect(sends).toHaveLength(1);
    expect(
      JSON.parse((sends[0] ?? "").slice("call:conversations.send ".length)),
    ).toMatchObject({
      conversationId: "free-ada",
      text: "abc",
    });
    expect(app.texts()).toContain("x");
  });
}

test("the global chat button opens an archived task's free chat after worktree cleanup across layouts", async () => {
  for (const width of [1440, 940, 390]) {
    const app = await open(fixture, {
      platform: "web",
      width,
      height: 844,
      locale: "en-US",
      urlScheme: "yuki://fixture/leader-panel-task-history/",
    });
    await app.waitFor("id:free-chats-trigger");
    await app.press("id:free-chats-trigger");
    await app.waitFor("id:free-chat-saved");
    expect(app.shows("id:free-chat-saved >> text:#411 Past release")).toBe(
      true,
    );
    expect(app.shows("id:free-chat-saved >> text:Archived")).toBe(true);
    await app.press("id:free-chat-saved");
    await app.waitFor("text:Keep the original build logs.");
    expect(app.shows("role:tab[Build notes]")).toBe(true);
    expect(app.shows("id:center-tab-add")).toBe(false);
    expect(called(app, "call:tasks.unarchive")).toBe(false);
    expect(called(app, "call:taskWorkspace.sessionCreate")).toBe(false);
    app.dispose();
  }
});

for (const mode of ["light", "dark"] as const) {
  test(`desktop sidebar project rows keep consistent resting and highlight states (${mode})`, async () => {
    const c = palette(mode);
    const app = await workspace({
      address:
        "direct-project-single-leader-global-home-bound-sidebar-work-tree",
      colorScheme: mode,
    });
    await app.waitFor("text:Hi.");

    const title = (id: string) =>
      app.spanStyle(`${side}label:${id} >> text:${id}`);
    const rowBg = (id: string) =>
      app.viewStyle(`${side}id:project-heading-${id}`)?.backgroundColor;
    const isTransparent = (bg: string | null | undefined) =>
      bg == null || bg === "#00000000";

    // Resting folded projects with no unread (with active task, with chats only, empty)
    // share the exact same resting typography and transparent background.
    for (const id of ["api", "duo", "bare"]) {
      expect(title(id).fontSize).toBe(13);
      expect(
        expectPresent(app.layout(`${side}id:project-heading-${id}`)).height,
      ).toBe(28);
      expect(title(id).fontWeight).toBe(weight.medium);
      expect(title(id).color).toBe(`${c.mutedInk}ff`);
      expect(isTransparent(rowBg(id))).toBe(true);
    }

    // Folded project with unread chats highlights text weight and tone without selected background.
    expect(title("site").fontWeight).toBe(weight.strong);
    expect(title("site").color).toBe(`${c.ink}ff`);
    expect(isTransparent(rowBg("site"))).toBe(true);

    // Expanding an unselected project does not highlight its heading.
    await app.press(`${side}label:Expand duo`);
    await app.waitFor(`${side}label:duo main`);
    expect(title("duo").fontWeight).toBe(weight.medium);
    expect(title("duo").color).toBe(`${c.mutedInk}ff`);
    expect(isTransparent(rowBg("duo"))).toBe(true);

    // Selecting a child chat highlights the child row, not the expanded project heading;
    // folding the project transfers the selected highlight to the folded project heading.
    await app.press(`${side}label:duo main`);
    await app.waitFor("text:On it.");
    expect(selected(app, `${side}label:duo main`)).toBe(true);
    expect(title("duo").fontWeight).toBe(weight.medium);
    expect(title("duo").color).toBe(`${c.mutedInk}ff`);
    expect(isTransparent(rowBg("duo"))).toBe(true);

    await app.press(`${side}label:Fold duo`);
    expect(app.shows(`${side}label:duo main`)).toBe(false);
    expect(title("duo").fontWeight).toBe(weight.medium);
    expect(title("duo").color).toBe(`${c.ink}ff`);
    expect(rowBg("duo")).toBe(`${c.selected}ff`);

    await app.press(`${side}label:Expand duo`);
    expect(selected(app, `${side}label:duo main`)).toBe(true);
    expect(title("duo").fontWeight).toBe(weight.medium);
    expect(title("duo").color).toBe(`${c.mutedInk}ff`);
    expect(isTransparent(rowBg("duo"))).toBe(true);

    // Selecting a child task follows the exact same expanded/folded highlight rule as a chat.
    await app.press(`${side}label:Expand api`);
    await app.waitFor(`${side}id:project-task-task-api`);
    expect(title("api").fontWeight).toBe(weight.medium);
    expect(title("api").color).toBe(`${c.mutedInk}ff`);
    expect(isTransparent(rowBg("api"))).toBe(true);

    await app.press(`${side}id:project-task-task-api`);
    await app.waitUntil(
      () => selected(app, `${side}id:project-task-task-api`) === true,
    );
    expect(title("api").fontWeight).toBe(weight.medium);
    expect(title("api").color).toBe(`${c.mutedInk}ff`);
    expect(isTransparent(rowBg("api"))).toBe(true);

    await app.press(`${side}label:Fold api`);
    expect(app.shows(`${side}id:project-task-task-api`)).toBe(false);
    expect(title("api").fontWeight).toBe(weight.medium);
    expect(title("api").color).toBe(`${c.ink}ff`);
    expect(rowBg("api")).toBe(`${c.selected}ff`);

    // Returning to Leader clears the folded project's selected highlight.
    await app.press(`${side}label:Leader`);
    await app.waitFor("text:Hi.");
    expect(title("api").fontWeight).toBe(weight.medium);
    expect(title("api").color).toBe(`${c.mutedInk}ff`);
    expect(isTransparent(rowBg("api"))).toBe(true);

    app.dispose();
  });
}

test("legacy host project headings follow the same expanded, folded and unread highlight rules", async () => {
  const c = palette("light");
  const app = await workspace({
    address: "legacy-host",
    conversation: "main-site",
    colorScheme: "light",
  });
  await app.waitFor("text:Looking at it now.");

  const title = (id: string) =>
    app.spanStyle(`${side}label:${id} >> text:${id}`);
  const rowBg = (id: string) =>
    app.viewStyle(`${side}id:project-heading-${id}`)?.backgroundColor;
  const isTransparent = (bg: string | null | undefined) =>
    bg == null || bg === "#00000000";

  // Expanded project with selected chat and unread uses unread title emphasis without selected background.
  expect(title("site").fontWeight).toBe(weight.strong);
  expect(title("site").color).toBe(`${c.ink}ff`);
  expect(isTransparent(rowBg("site"))).toBe(true);

  // Unselected folded project stays in resting state.
  expect(title("duo").fontWeight).toBe(weight.regular);
  expect(title("duo").color).toBe(`${c.mutedInk}ff`);
  expect(isTransparent(rowBg("duo"))).toBe(true);

  // Opening a chat in duo highlights the child when expanded and the heading when folded.
  await app.press(`${side}label:On B only`);
  await app.waitFor("text:Only B here.");
  expect(selected(app, `${side}label:On B only`)).toBe(true);
  expect(title("duo").fontWeight).toBe(weight.regular);
  expect(title("duo").color).toBe(`${c.mutedInk}ff`);
  expect(isTransparent(rowBg("duo"))).toBe(true);

  await app.press(`${side}label:Fold duo`);
  expect(app.shows(`${side}label:On B only`)).toBe(false);
  expect(title("duo").fontWeight).toBe(weight.medium);
  expect(title("duo").color).toBe(`${c.ink}ff`);
  expect(rowBg("duo")).toBe(`${c.selected}ff`);

  app.dispose();
});

test("Leader dot opens the same pending list from another chat and clears only after reading the scheduled run", async () => {
  const app = await workspace({
    address: "global-home-bound-sidebar-leader-panel-attention",
    conversation: "topic-site",
  });
  await app.waitFor("text:Working on it.");
  const dot = "id:global-leader-needs";
  await app.waitFor(dot);
  expect(app.shows(`${side}label:Inbox`)).toBe(false);
  expect(app.shows("id:sidebar-inbox-section")).toBe(false);
  await app.press("label:Collapse sidebar");
  await app.waitFor("label:Expand sidebar");
  expect(app.shows(`${side}label:Inbox`)).toBe(false);
  expect(app.shows("id:unread-free-ada")).toBe(true);
  await app.press(dot);
  await app.waitFor("id:needs-result-row-schedule:run");
  expect(app.shows(dot)).toBe(true);
  await app.press("id:leader-panel-tabs >> label:Tasks");
  await app.press("label:Hide panel");
  await app.waitFor("label:Show panel");
  await app.press(dot);
  await app.waitFor("id:needs-result-row-schedule:run");
  await app.press("id:needs-result-row-schedule:run");
  await app.waitFor("text:Working on it.");
  expect(
    called(app, 'call:inbox.markRead {"ids":["schedule:run"],"unread":false}'),
  ).toBe(true);
  expect(app.shows(dot)).toBe(false);
  await app.press(`${side}label:Leader`);
  await app.waitFor("id:leader-panel-tabs >> label:Tasks");
  expect(selected(app, `${side}label:Leader`)).toBe(true);
  expect(app.shows("id:leader-panel-tabs >> label:Needs you")).toBe(false);
});

for (const width of [390, 900]) {
  test(`Leader opens scheduled results in the compact panel without a separate Inbox (${width}px)`, async () => {
    const app = await open(fixture, {
      platform: "web",
      width,
      height: 900,
      locale: "en-US",
      urlScheme:
        "yuki://fixture/leader-global-home-bound-sidebar-leader-panel-attention/",
    });
    if (width === 390) {
      await app.waitFor("label:Back");
      await app.press("label:Back");
    }
    await app.waitFor("id:global-leader-needs");
    expect(app.shows("label:Inbox")).toBe(false);
    await app.press("id:global-leader-needs");
    await app.waitFor("id:needs-result-row-schedule:run");
    await app.press("id:needs-result-row-schedule:run");
    await app.waitFor("text:Working on it.");
    expect(app.shows("id:global-leader-needs")).toBe(false);
    expect(
      called(
        app,
        'call:inbox.markRead {"ids":["schedule:run"],"unread":false}',
      ),
    ).toBe(true);
  });
}

test("Bloub updates only the Leader picture and can be reset", async () => {
  const app = await workspace({
    address: "global-home-bound-runtime-mode-profile",
  });
  await app.waitFor("text:Hi.");
  await app.press("id:subscription-bar >> label:Settings");
  await app.press("label:Bloub avatar");
  await app.press("label:Matrix");
  await app.press("label:Bloub ghost");
  await app.press("label:Use avatar");
  await app.waitFor("id:settings-page >> id:bloub-idle");
  await app.press("label:Restore default");
  await app.waitFor("label:Choose picture");
  expect(profileUpdates(app)).toEqual([
    {
      avatarSeed: bloubSeed({
        material: "matrix",
        shape: "ghost",
        color: "purple",
        expression: "natural",
      }),
    },
    { avatarSeed: "" },
  ]);
  expect(called(app, "call:agents.update ")).toBe(false);
});

test("desktop sidebar project actions menu trigger renders its more icon beside the new-topic button", async () => {
  const app = await workspace({ conversation: "main-site" });
  await app.waitFor("text:Looking at it now.");
  await app.hover(`${side}id:project-heading-site`);

  const triggerFrame = expectPresent(
    app.layout(`${side}id:project-heading-site >> label:Project actions`),
  );
  const findTrigger = (nodes: LayoutTreeNode[]): LayoutTreeNode | undefined => {
    for (const node of nodes) {
      const inside = findTrigger(node.children);
      if (inside !== undefined) {
        return inside;
      }
      if (
        Math.abs(node.frame.x - triggerFrame.x) <= 0.5 &&
        Math.abs(node.frame.y - triggerFrame.y) <= 0.5 &&
        Math.abs(node.frame.width - triggerFrame.width) <= 0.5 &&
        Math.abs(node.frame.height - triggerFrame.height) <= 0.5
      ) {
        return node;
      }
    }
    return undefined;
  };
  const triggerNode = expectPresent(findTrigger(app.layoutTree()));
  expect(triggerNode.children.length).toBeGreaterThan(0);
  const iconBox = expectPresent(triggerNode.children[0]);
  expect(iconBox.frame.width).toBe(icon.sm);
  expect(iconBox.frame.height).toBe(icon.sm);
  // The SVG image is now the icon itself, with no native glyph wrapper.
  expect(iconBox.type).toBe("image");
  expect(iconBox.hidden).toBe(false);
});
