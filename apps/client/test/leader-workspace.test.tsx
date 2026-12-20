import type { App } from "nsh/test";
import { expect, open, test } from "nsh/test";
import { sizes } from "../src/components/tokens";

// The workspace on the Leader version's host (`fixtures/leader-workspace.tsx`): a project's row
// in the sidebar is its main chat, with the other topics of the project under it; a project with
// no chat yet opens on its Leader and makes the chat with its first message; a project's chat
// names the Leader and keeps who took part as history, with no one to invite or remove; the main
// chat's panel lists the project's tasks; clearing its context asks first, naming every topic it
// reaches; a request between agents is a folded card; a free chat keeps its agent switch and says
// whether it is the global Leader's door; and the project's page shows and changes the Leader.

const fixture = "./fixtures/leader-workspace.tsx";
/** The sidebar's own rows, apart from whatever the chat beside it names the same. */
const side = "id:desktop-sidebar >> ";
const input = "id:eta-editor";

async function workspace(
  options: {
    width?: number;
    height?: number;
    conversation?: string;
    address?: string;
    locale?: string;
  } = {},
) {
  const conversation = options.conversation
    ? `?conversation=${encodeURIComponent(options.conversation)}`
    : "";
  const app = await open(fixture, {
    platform: "web",
    width: options.width ?? 1440,
    height: options.height ?? 900,
    locale: options.locale ?? "en-US",
    urlScheme: `eta://fixture/leader${options.address ?? ""}/${conversation}`,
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
  const walk = (node: any, inSidebar: boolean) => {
    const label: string | undefined = node?.label;
    if (label && !inSidebar) out.push(label);
    for (const child of node?.children ?? []) walk(child, inSidebar);
  };
  const root = app.accessibility() as any;
  for (const node of root?.children ?? []) {
    const sidebar = node.label === "Chats and tasks";
    walk(node, sidebar);
  }
  return out;
}
/** The project's chat open, with its page read. */
async function mainChat(app: App) {
  await app.press(`${side}label:site`);
  await app.waitFor("text:Looking at it now.");
}
const selected = (app: App, selector: string) =>
  app.accessibility(selector)?.selected;

test("a project's row is its main chat: selected and counted unread while that chat is open, with the other topics under it", async () => {
  const app = await workspace({ conversation: "main-site" });
  await app.waitFor("text:Looking at it now.");
  expect(selected(app, `${side}label:site`)).toBe(true);
  // The main chat's unread is the row's pill; it is not a row of its own under the project.
  expect(app.shows(`${side}label:site >> text:3`)).toBe(true);
  expect(app.shows(`${side}label:site main`)).toBe(false);
  expect(app.count("text:site main")).toBeGreaterThan(0);
  // Keep the sidebar badge, but never cover this chat with its own notification.
  expect(app.shows("id:island-capsule")).toBe(false);
  // The topic is the row under it.
  expect(app.shows(`${side}label:Pricing page`)).toBe(true);
  expect(app.accessibility(`${side}label:Fold site`)?.expanded).toBe(true);

  // A topic open: its own row is selected, and the project's is not.
  await app.press(`${side}label:Pricing page`);
  await app.waitFor("text:Working on it.");
  expect(selected(app, `${side}label:Pricing page`)).toBe(true);
  expect(selected(app, `${side}label:site`)).toBe(false);

  expect(app.shows("id:island-capsule >> text:site main")).toBe(true);
  // The project's name is the way back to its main chat.
  await app.press(`${side}label:site`);
  await app.waitFor("text:Looking at it now.");
  expect(selected(app, `${side}label:site`)).toBe(true);
  expect(selected(app, `${side}label:Pricing page`)).toBe(false);
});

test("the fold's arrow, the name, '+' and '…' are each their own target on a project's row", async () => {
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

  // "…" is the project's: a new topic, or its settings.
  await app.press(`${side}label:Project actions >> nth=0`);
  await app.waitFor("label:Project settings…");
  expect(app.shows("label:New topic in site")).toBe(true);
  expect(app.shows("label:Archive")).toBe(false);
  await app.press("label:Project settings…");
  await app.waitFor("label:Open main chat");
  expect(app.texts()).toContain("~/workspace/site");
});

test("a request being answered is taken back from the project's page, and one that has ended is not offered", async () => {
  const app = await workspace({ address: "request-working" });
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:Project actions >> nth=0`);
  await app.waitFor("label:Project settings…");
  await app.press("label:Project settings…");
  await app.waitFor("label:Open main chat");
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

test("a project with no chat yet keeps a row; the name opens the chat on its Leader, and nothing is made until the first message", async () => {
  const app = await workspace();
  await app.waitFor("text:Looking at it now.");
  expect(app.shows(`${side}label:Fold api`)).toBe(false);
  expect(app.shows(`${side}label:Expand api`)).toBe(false);
  // The projects without a chat are rows too, after the ones that have one.
  expect(app.texts().indexOf("site")).toBeLessThan(app.texts().indexOf("api"));
  expect(app.texts().indexOf("api")).toBeLessThan(app.texts().indexOf("bare"));
  expect(called(app, "call:conversations.create")).toBe(false);
  expect(called(app, "call:conversations.send")).toBe(false);

  await app.press(`${side}label:api`);
  await app.waitFor("text:Chat with Ada");
  expect(app.texts()).toContain("~/workspace/api");
  expect(selected(app, `${side}label:api`)).toBe(true);
  expect(selected(app, `${side}label:site`)).toBe(false);
  expect(app.shows(input)).toBe(true);
  expect(
    app.accessibility("id:conversation-composer >> label:Ada")?.selected,
  ).toBe(true);
  // No chat was made by opening it.
  expect(app.texts()).not.toContain("Project tasks 1");
  expect(called(app, "call:conversations.create")).toBe(false);
  expect(called(app, "call:conversations.send")).toBe(false);

  // The first message goes to the project, and the chat it makes opens.
  await app.type(input, "first words");
  await app.press("label:Send");
  await app.waitFor("text:api main");
  expect(
    calls(app).some((call) =>
      call.startsWith(
        'call:conversations.send {"projectId":"api","main":true,',
      ),
    ),
  ).toBe(true);
  // It is the chat's page now: its title, its panel, the project's row still selected.
  expect(app.accessibility("role:region[api main]")?.role).toBe("region");
  expect(app.texts()).not.toContain("Project tasks 1");
  expect(selected(app, `${side}label:api`)).toBe(true);
  expect(called(app, "call:conversations.create")).toBe(false);
});

test("a first message the host would not take stays above the box with Retry, and the retry opens the chat it makes", async () => {
  const app = await workspace({ address: "fail-first" });
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:api`);
  await app.waitFor("text:Chat with Ada");
  await app.type(input, "first words");
  await app.press("label:Send");
  await app.waitFor("label:Retry");
  expect(app.shows("id:project-main-outgoing")).toBe(true);
  expect(app.texts()).toContain("first words");
  expect(app.shows("text:Chat with Ada")).toBe(true);
  expect(app.shows("label:Edit")).toBe(true);
  expect(app.shows("label:Discard")).toBe(true);
  await app.press("label:Retry");
  await app.waitFor("text:api main");
  expect(
    calls(app).filter((call) => call.startsWith("call:conversations.send"))
      .length,
  ).toBe(2);
  expect(app.shows("id:project-main-outgoing")).toBe(false);
});

test("the address names a main chat before it has a chat, and a chat once it has one", async () => {
  const pending = await workspace({ conversation: "project:api" });
  await pending.waitFor("text:Chat with Ada");
  expect(selected(pending, `${side}label:api`)).toBe(true);
  expect(called(pending, "call:conversations.send")).toBe(false);
  pending.dispose();
  const open = await workspace({ conversation: "topic-site" });
  await open.waitFor("text:Working on it.");
  expect(selected(open, `${side}label:Pricing page`)).toBe(true);
});

test("a project with no Leader says so in its chat, where one is chosen; one with no folder offers to link it", async () => {
  const app = await workspace();
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:bare`);
  await app.waitFor("text:This project has no Leader yet");
  expect(app.shows("id:project-notice-leader")).toBe(true);
  expect(app.accessibility("label:Choose Leader")).not.toBeNull();
  await app.type(input, "a draft");
  expect(app.enabled("label:Send")).toBe(false);
  await app.keyboard.press("enter");
  expect(called(app, "call:conversations.send")).toBe(false);
  await app.clear(input);
  await app.type(input, "@Ben review");
  expect(app.enabled("label:Send")).toBe(true);
  await app.clear(input);
  await app.press("label:Choose Leader");
  await app.waitFor("label:Ada");
  // The agents that run on the project's machine, and not Captain.
  expect(app.shows("label:Ben")).toBe(true);
  expect(app.shows("label:Zed")).toBe(false);
  expect(app.shows("label:Captain")).toBe(false);
  await app.press("role:option[Ben]");
  await app.waitFor("text:Chat with Ben");
  expect(
    called(app, 'call:projects.setLeader {"projectId":"bare","agentId":"ben"}'),
  ).toBe(true);
  expect(app.shows("id:project-notice-leader")).toBe(false);
  expect(selected(app, `${side}label:bare`)).toBe(true);

  await app.press(`${side}label:loose`);
  await app.waitFor("text:This project has no folder yet");
  expect(app.shows("id:project-notice-folder")).toBe(true);
  await app.type(input, "draft without a directory");
  expect(app.enabled("label:Send")).toBe(false);
  await app.keyboard.press("enter");
  expect(called(app, "call:conversations.send")).toBe(false);
  await app.press("label:Link folder…");
  await app.waitFor("label:Open main chat");
  expect(app.accessibility("role:combobox")?.role).toBe("combobox");
  // A project with no folder is on no machine: nobody can be its Leader until one is linked.
  await app.press("role:combobox");
  await app.waitFor("text:This project has no folder yet");
  expect(app.shows("role:option[Ada]")).toBe(false);
});

test("a project's chat names its Leader in the header: no steward to pick, nobody to invite or remove, and the header opens project settings", async () => {
  const app = await workspace();
  await mainChat(app);
  expect(app.texts()).toContain("Leader");
  expect(app.shows("label:Steward")).toBe(false);
  expect(app.shows("label:Switch")).toBe(false);
  // The seat is a button (it opens the project's settings), and the free chats' rows are not
  // shown here, not even for a moment before the chat's own facts arrive.
  expect(app.accessibility("role:button[Leader: Ada]")?.role).toBe("button");
  expect(app.shows("id:global-leader-row")).toBe(false);
  // No edit-and-rerun: what is shared across the topics cannot be rewritten from here.
  expect(app.shows("label:Edit")).toBe(false);
  // Nothing in the chat's page invites, removes, seats or unseats anybody.
  expect(
    spoken(app).filter(
      (label) =>
        label !== "Mention a member or file" &&
        /invite|remove|steward|make leader|member/i.test(label),
    ),
  ).toEqual([]);
  await app.press("role:button[Leader: Ada]");
  await app.waitFor("label:Open main chat");
  expect(app.texts()).toContain("~/workspace/site");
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

test("clearing a main chat's context asks first, naming every topic it reaches, and goes out for the project", async () => {
  const app = await workspace();
  await mainChat(app);
  await app.press("label:New session");
  await app.waitFor("text:Clear the context of every topic of Ada and Ben?");
  // Every agent that took part is named: the host clears each of theirs across the project.
  expect(app.accessibility("role:dialog")?.label).toBe(
    "Clear the context of every topic of Ada and Ben?",
  );
  expect(app.texts()).toContain(
    "Ada and Ben share what they learn across the topics of this project. Clearing their context here clears it in each of these too; the messages stay, and each topic gets a divider.",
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

test("a free chat keeps its agent switch, offers nobody to `@`, and says whether it is the global Leader's door", async () => {
  const app = await workspace();
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:Ada`);
  await app.waitFor("text:Hi.");
  expect(app.shows("label:Switch")).toBe(true);
  // Its message can be edited and run again.
  expect(app.shows("label:Edit")).toBe(true);
  await app.type(input, "@");
  expect(app.shows("label:Mention Ada")).toBe(false);
  expect(app.shows("label:Mention Ben")).toBe(false);
  await app.clear(input);

  // Not the door: a way to make it one.
  expect(app.texts()).not.toContain(
    "“Ada” is the Leader chat for coordinating projects.",
  );
  await app.press("label:Use this chat for Leader");
  await app.waitUntil(() => !app.shows("label:Use this chat for Leader"));
  expect(
    called(
      app,
      'call:conversations.setGlobalLeader {"conversationId":"free-ada"}',
    ),
  ).toBe(true);
  expect(app.shows("label:Unset Leader chat")).toBe(false);
  expect(app.shows("text:Hi.")).toBe(true);
});

test("the projects page opens a project on its main chat; its row's menu opens the settings, which show and change the Leader", async () => {
  const app = await workspace();
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:Projects`);
  await app.waitFor("text:~/workspace/site");
  // A project's row opens its main chat (a project with none, the chat on its Leader).
  await app.press("label:site >> nth=1");
  await app.waitFor("text:Looking at it now.");
  expect(selected(app, `${side}label:site`)).toBe(true);

  // The page's own row menu (the sidebar's project rows have theirs before it; the page's
  // first row is site): site's settings.
  await app.press(`${side}label:Projects`);
  await app.waitFor("text:~/workspace/site");
  const before = app.count(`${side}label:Project actions`);
  await app.press(`label:Project actions >> nth=${before}`);
  await app.waitFor("label:Project settings…");
  await app.press("label:Project settings…");
  await app.waitFor("text:~/workspace/site");
  await app.waitFor("role:combobox");
  expect(
    app
      .texts()
      .some((text) =>
        text?.startsWith(
          "Choose an agent on this machine to receive messages by default.",
        ),
      ),
  ).toBe(true);
  // The Leader, changed here: the agents of the project's machine alone.
  await app.press("role:combobox");
  await app.waitFor("role:option[Ben]");
  expect(app.shows("role:option[Zed]")).toBe(false);
  expect(app.shows("role:option[Captain]")).toBe(false);
  await app.press("role:option[Ben]");
  await app.waitUntil(() =>
    called(app, 'call:projects.setLeader {"projectId":"site","agentId":"ben"}'),
  );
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
  // The requests between agents of the project, and the way to the main chat.
  expect(app.shows("label:Ben asked Ada · site")).toBe(true);
  await app.press("label:Open main chat");
  await app.waitFor("text:Looking at it now.");
  expect(selected(app, `${side}label:site`)).toBe(true);
});

test("on a phone the list is one run of rows: a project's main chat under the project's name, and a project with no chat yet as a row of its own", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
  });
  await app.waitFor("label:site");
  // The project's main chat is the project's row: there is no folder to fold on a phone.
  expect(app.shows("label:Pricing page")).toBe(true);
  expect(app.shows("label:Fold site")).toBe(false);
  expect(app.shows("label:New topic in site")).toBe(false);
  expect(app.shows("label:api")).toBe(true);
  // No Leader caption under the project's name.
  expect(app.shows("label:api >> text:model")).toBe(false);
  expect(app.shows("id:project-leader-runtime-api")).toBe(false);
  expect(app.shows("label:api >> text:Leader · Ada")).toBe(false);
  expect(app.shows("label:Pricing page >> text:site")).toBe(true);
  // A project whose main chat is put away is not a page before the first message: its first
  // message would go into the chat that is put away. The chat comes back from Archived.
  expect(app.shows("label:gone")).toBe(false);
  expect(called(app, "call:conversations.send")).toBe(false);
  await app.press("label:api");
  await app.waitFor("text:Chat with Ada");
  expect(app.shows("label:Attach files")).toBe(false);
  await app.type(input, "from the phone");
  await app.press("label:Send");
  await app.waitFor("text:api main");
  await app.waitUntil(() =>
    called(app, 'call:conversations.send {"projectId":"api","main":true,'),
  );
});

test("Reset context from a topic's row asks with the real scope, who and every topic, and only the agreed form goes out for the project", async () => {
  const app = await workspace({ conversation: "topic-legacy" });
  await app.waitFor("text:Who answers here?");
  await app.rightClick(`${side}label:Legacy topic`);
  await app.press("label:Clear context…");
  await app.waitFor(
    "text:What Ben learns here is one context with the project's other topics: clearing it here clears it there too. Every topic it reaches is shown before it is done.",
  );
  await app.press("label:Clear context");
  // The host names what the clearing reaches; nothing is cleared yet, and the refusal that asks
  // for agreement is a question in the dialog, not a failure in the error bar.
  await app.waitFor("text:Clear the context of every topic of Ben?");
  expect(app.accessibility("role:dialog")?.label).toBe(
    "Clear the context of every topic of Ben?",
  );
  expect(app.texts()).toContain("· Legacy topic");
  expect(
    calls(app).some((call) =>
      call.startsWith(
        'call:conversations.resetContext {"conversationId":"topic-legacy"}',
      ),
    ),
  ).toBe(true);
  expect(
    app.texts().some((text) => text?.includes("every topic of the agent?")),
  ).toBe(false);
  expect(app.shows("label:Clear all")).toBe(true);
  // Agreed to: the clear is for the project, and the dialog closes on the answer.
  await app.press("label:Clear all");
  await app.waitUntil(() =>
    calls(app).some((call) =>
      call.startsWith(
        'call:conversations.resetContext {"conversationId":"topic-legacy","scope":"project"}',
      ),
    ),
  );
  await app.waitUntil(() => !app.shows("label:Clear all"));
});

test("a clearing refused once its scope is shown is said in the dialog, which stays open", async () => {
  const app = await workspace({ address: "reset-busy" });
  await app.waitFor("text:Looking at it now.");
  await app.rightClick(`${side}label:Legacy topic`);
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
        'call:conversations.resetContext {"conversationId":"topic-legacy","scope":"project"}',
      ),
    ),
  ).toBe(true);
});

test("a Leader chosen in the banner of an existing topic reaches that open chat at once: the seat, the recipients and the panel", async () => {
  const app = await workspace();
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:Legacy topic`);
  await app.waitFor("text:Who answers here?");
  expect(app.accessibility("role:button[Leader: No Leader yet]")?.role).toBe(
    "button",
  );
  expect(app.texts()).toContain("Choose who should reply");
  await app.press("label:Choose Leader");
  await app.waitFor("role:option[Ben]");
  await app.press("role:option[Ben]");
  await app.waitUntil(() =>
    called(
      app,
      'call:projects.setLeader {"projectId":"legacy","agentId":"ben"}',
    ),
  );
  // Only the project's row moved (the chat's own facts still say no Leader): the open chat
  // reads the Leader off the project's row.
  await app.waitUntil(
    () => app.accessibility("role:button[Leader: Ben]") !== null,
  );
  expect(app.texts()).not.toContain("Ben replies now");
  expect(app.accessibility("label:Ben")?.selected).toBe(true);
  expect(app.shows("id:project-notice-leader")).toBe(false);
  expect(app.shows("id:leader-row")).toBe(false);
});

test("with the sidebar folded to its rail a project is a row still: its main chat under the project's name, or the page before the first message, with the project's menu", async () => {
  const app = await workspace({ conversation: "main-site" });
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:Collapse sidebar`);
  await app.waitUntil(
    () => app.accessibility(`${side}label:site`)?.selected === true,
  );
  // The project's row is its main chat, selected while that chat is open; it is not listed
  // again under the chat's own title; the topics are rows under it; a project with no chat yet
  // is a row too.
  expect(app.shows(`${side}label:site main`)).toBe(false);
  expect(app.shows(`${side}label:Pricing page`)).toBe(true);
  expect(app.shows(`${side}label:On B only`)).toBe(true);
  expect(app.shows(`${side}label:api`)).toBe(true);
  expect(app.shows(`${side}label:bare`)).toBe(true);
  // The project's own choices are first in its row's menu, then the chat's.
  await app.rightClick(`${side}label:site`);
  await app.waitFor("label:Project settings…");
  expect(app.shows("label:New topic in site")).toBe(true);
  expect(app.shows("label:Working directories…")).toBe(true);
  expect(app.shows("label:Clear context…")).toBe(true);
  expect(app.shows("label:Archive")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("label:Project settings…"));
  // A project with no chat yet opens its page from the rail, and is selected while it is open.
  await app.press(`${side}label:api`);
  await app.waitFor("text:Chat with Ada");
  expect(app.texts()).toContain("~/workspace/api");
  expect(selected(app, `${side}label:api`)).toBe(true);
  expect(selected(app, `${side}label:site`)).toBe(false);
  // A topic of a project is made from the rail too, from the project's row.
  await app.rightClick(`${side}label:site`);
  await app.press("label:New topic in site");
  await app.waitFor("text:New topic");
  expect(
    calls(app).some((call) =>
      call.startsWith(
        'call:conversations.create {"projectId":"site","directoryIds":["dir-site"]}',
      ),
    ),
  ).toBe(true);
});

test("a main chat made elsewhere moves nothing that is on screen: another page stays, and the chat is there when the person comes back", async () => {
  const app = await workspace();
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:api`);
  await app.waitFor("text:Chat with Ada");
  // The tasks page meanwhile. The desktop sidebar has no Tasks row; the palette does.
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.press("id:command-palette >> text:Tasks");
  await app.waitFor("label:Ship the header");
  const before = app.texts().find((text) => text?.startsWith("at:"));
  // Another window sends the project's first message.
  await app.press("label:Elsewhere: api main");
  await app.wait(400);
  expect(app.shows("label:Ship the header")).toBe(true);
  expect(app.shows("text:api main")).toBe(false);
  expect(app.shows("text:Chat with Ada")).toBe(false);
  expect(app.texts().find((text) => text?.startsWith("at:"))).toBe(before);
  // Back to the chat column via the command palette: it is the project's main chat now, not the page that waited for it.
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.press("id:command-palette >> text:Chat");
  await app.waitFor("text:api main");
  expect(selected(app, `${side}label:api`)).toBe(true);
});

test("a first message still on its way does not pull the person back once they opened another chat", async () => {
  const app = await workspace({ address: "slow-first" });
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:api`);
  await app.waitFor("text:Chat with Ada");
  await app.type(input, "first words");
  await app.press("label:Send");
  // Another chat meanwhile.
  await app.press(`${side}label:site`);
  await app.waitFor("text:Looking at it now.");
  await app.press("label:Finish first message");
  await app.waitUntil(() =>
    calls(app).some((call) =>
      call.startsWith(
        'call:conversations.send {"projectId":"api","main":true,',
      ),
    ),
  );
  await app.wait(400);
  expect(app.shows("text:Looking at it now.")).toBe(true);
  expect(app.shows("text:api main")).toBe(false);
  // The chat was made all the same, and is a row to open.
  expect(selected(app, `${side}label:site`)).toBe(true);
});

test("words typed while the first message is on its way are in the chat's own box once the chat is made", async () => {
  const app = await workspace({ address: "slow-first" });
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:api`);
  await app.waitFor("text:Chat with Ada");
  await app.type(input, "first words");
  await app.press("label:Send");
  await app.type(input, "and more");
  expect(app.value(input)).toBe("and more");
  await app.press("label:Finish first message");
  await app.waitFor("text:api main");
  // It is the chat's own box now: the words typed while the first message was on its way.
  await app.waitUntil(() => app.value(input) === "and more");
});

test("a topic of a project with several folders is asked which it works in, the primary first; the order ticked is the order kept", async () => {
  const app = await workspace();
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
  const app = await workspace();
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
  // A free chat's menu has no such row.
  await app.rightClick(`${side}label:Ada`);
  await app.waitFor("label:Clear context…");
  expect(app.shows("label:Working directories…")).toBe(false);
});

test("a host that does not take a topic's folders says so in the dialog, which stays open, rather than the change shown as done", async () => {
  const app = await workspace({ address: "keep-folders" });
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
    const app = await workspace({ address: "refuse-topic", locale });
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
  const app = await workspace();
  await app.waitFor("text:Looking at it now.");
  expect(app.shows(`${side}label:Ada >> text:Leader`)).toBe(false);
  await app.press(`${side}label:Ada`);
  await app.waitFor("text:Hi.");
  await app.press("label:Use this chat for Leader");
  await app.waitUntil(() => app.shows(`${side}label:Ada >> text:Leader`));
  // The way to it from anywhere.
  await app.press(`${side}label:site`);
  await app.waitFor("text:Looking at it now.");
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.type("label:Search or run a command", "leader");
  await app.press("text:Leader chat · Ada");
  await app.waitFor("text:Hi.");
});

test("a topic nobody answered in shows the quiet panel empty state and hides empty composer metrics", async () => {
  const app = await workspace();
  await app.waitFor("text:Looking at it now.");
  await app.press(`${side}label:On B only`);
  await app.waitFor("text:Only B here.");
  expect(app.texts()).toContain("Nothing is waiting for you");
  expect(app.shows("id:composer-status-bar")).toBe(false);
  expect(app.texts()).not.toContain("No members yet");
});

test("an address that names a main chat of a project the host has not is nothing: the workspace shows a chat", async () => {
  const app = await workspace({ conversation: "project:nope" });
  await app.waitFor("text:Looking at it now.");
  expect(app.shows("text:Chat with Ada")).toBe(false);
});

test("an unread chat leaves the Leader picker and its instructions visible on a small phone", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 360,
    height: 760,
    locale: "en-US",
  });
  await app.waitFor("label:bare");
  await app.press("label:bare");
  await app.waitFor("id:project-notice-leader");
  const island = app.layout("id:island-capsule")!;
  const notice = app.layout("id:project-notice-leader")!;
  expect(island.y + island.height).toBeLessThanOrEqual(notice.y);
  await app.press("id:island-capsule");
  await app.waitFor("id:island-card");
});

test("on a phone the main chat includes project work from other topics and the first-send page already offers tasks", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
  });
  await app.waitFor("label:api");
  await app.press("label:api");
  await app.waitFor("text:Chat with Ada");
  expect(app.shows("label:Project tasks")).toBe(false);
  expect(called(app, "call:conversations.send")).toBe(false);

  const chat = await open(fixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
  });
  await chat.waitFor("label:site");
  await chat.press("label:site");
  await chat.waitFor("label:Conversation info");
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
  await app.waitFor("text:gone main");
  await app.waitFor("label:Unarchive");
  expect(app.shows("id:project-main-outgoing")).toBe(false);
  expect(called(app, "call:conversations.send")).toBe(false);
});

test("two projects without a main chat keep separate drafts and send to the visible project", async () => {
  const app = await workspace({ address: "two-empty" });
  await app.press(`${side}label:api`);
  await app.waitFor(input);
  await app.type(input, "for api");
  await app.press(`${side}label:bare`);
  await app.waitFor(input);
  expect(app.value(input)).toBe("");
  await app.type(input, "for bare");
  await app.press("label:Send");
  await app.waitUntil(() => called(app, "call:conversations.send"));
  expect(
    called(app, 'call:conversations.send {"projectId":"bare","main":true,'),
  ).toBe(true);
  await app.waitFor("text:bare main");
  await app.press(`${side}label:api`);
  await app.waitUntil(() => app.value(input) === "for api");
});

test("a first send completing after switching pending projects leaves the new draft in place", async () => {
  const app = await workspace({ address: "two-empty-slow-first" });
  await app.press(`${side}label:api`);
  await app.waitFor(input);
  await app.type(input, "first");
  await app.press("label:Send");
  await app.waitUntil(() => called(app, "call:conversations.send"));
  await app.press(`${side}label:bare`);
  await app.waitFor(input);
  await app.type(input, "still for bare");
  await app.press("label:Finish first message");
  await app.waitFor("text:created:api");
  expect(app.value(input)).toBe("still for bare");
  expect(selected(app, `${side}label:bare`)).toBe(true);
});

test("a late first send failure can be recovered in the main chat another window created", async () => {
  const app = await workspace({ address: "slow-first-late-failure" });
  await app.press(`${side}label:api`);
  await app.waitFor(input);
  await app.type(input, "not delivered");
  await app.press("label:Send");
  await app.waitUntil(() => called(app, "call:conversations.send"));
  await app.press("label:Elsewhere: api main");
  await app.waitFor("text:api main");
  await app.press("label:Finish first message");
  await app.waitFor("label:Retry");
  expect(app.texts()).toContain("not delivered");
  expect(
    calls(app).filter((line) => line.startsWith("call:conversations.send"))
      .length,
  ).toBe(1);
  await app.press("label:Edit");
  await app.waitUntil(() => app.value(input) === "not delivered");
});

test("blocked sends link to the occupied topic and leave the draft in the original chat", async () => {
  const app = await workspace({ address: "busy-ben" });
  await app.waitFor("text:Looking at it now.");
  await app.type(input, "@Ben check");
  expect(app.enabled("label:Send")).toBe(false);
  await app.press("label:Open topic");
  await app.waitUntil(
    () => selected(app, `${side}label:Pricing page`) === true,
  );
  await app.press(`${side}label:site`);
  await app.waitUntil(() => app.value(input) === "@Ben check");
  expect(called(app, "call:conversations.send")).toBe(false);
});

test("a Leader with no session cannot clear an earlier participant's goal", async () => {
  const app = await workspace({ address: "new-leader" });
  await app.waitFor("text:Looking at it now.");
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
  expect(app.shows(side + "label:Chat")).toBe(false);
  expect(app.shows(side + "label:Tasks")).toBe(false);
});

test("home opens the existing Leader with its history, pinned once and protected from archive", async () => {
  const app = await workspace({ address: "global-home-bound" });
  await app.waitFor("text:Hi.");
  expect(called(app, "call:conversations.ensureGlobalLeader")).toBe(false);
  expect(selected(app, side + "label:Leader")).toBe(true);
  expect(app.count(side + "label:Leader")).toBe(1);
  expect(app.shows(side + "label:Ada")).toBe(false);
  await app.rightClick(side + "label:Leader");
  await app.waitFor("label:Clear context…");
  expect(app.shows("label:Archive")).toBe(false);
});

test("desktop keeps the double-height Leader above the scrolling projects on short and tall windows", async () => {
  for (const height of [600, 800, 1080]) {
    const app = await workspace({
      address: "global-home-bound-sidebar",
      height,
    });
    const entry = side + "label:Leader";
    await app.waitFor(entry + " >> text:Ready for review.");
    expect(app.count(entry)).toBe(1);
    expect(app.shows(side + "label:Inbox")).toBe(true);
    const row = app.layout(entry)!;
    const avatar = app.layout("id:global-leader-avatar")!;
    expect(row.height).toBe(76);
    expect(row.width).toBeGreaterThanOrEqual(270);
    expect(avatar.width).toBe(52);
    expect(avatar.clipped).toBe(false);
    // The row is pinned under the inbox, so its center is not a fixed fraction of a
    // taller window. It stays below the sidebar header and in the upper half.
    expect(row.y).toBeGreaterThan(sizes.header);
    const center = (row.y + row.height / 2) / height;
    expect(center).toBeLessThan(0.48);
    const tools = app.layout("id:chat-list-head")!;
    expect(row.y - tools.y - tools.height).toBeLessThanOrEqual(12);
    if (height === 600) {
      await app.scroll(side + "label:site", 500);
      expect(app.layout(entry)!.y).toBe(row.y);
      expect(app.layout(side + "label:Settings")!.clipped).toBe(false);
    }
  }
});

test("narrow and collapsed Leader keep the unread count and open the same chat", async () => {
  const app = await workspace({
    address: "global-home-bound-sidebar",
    conversation: "topic-site",
  });
  const entry = side + "label:Leader";
  await app.waitFor("text:Working on it.");
  expect(selected(app, entry)).toBe(false);
  expect(app.shows(entry + " >> text:Ada")).toBe(true);
  await app.drag("label:Resize sidebar", { x: -40 });
  expect(app.layout("id:global-leader-avatar")!.width).toBe(48);
  expect(app.shows(entry + " >> text:Ada")).toBe(false);
  expect(app.shows(entry + " >> text:Ready for review.")).toBe(true);
  await app.press("label:Collapse sidebar");
  await app.waitFor("label:Expand sidebar");
  expect(app.count(entry)).toBe(1);
  expect(app.layout("id:global-leader-avatar")!.width).toBe(36);
  expect(app.layout(entry)!.height).toBe(52);
  expect(app.shows(entry + " >> id:unread-free-ada")).toBe(true);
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
  expect(app.shows(side + "label:Leader >> text:Zed")).toBe(true);
});

test("a new Leader keeps the agent's other chats separate and reopens without creating another", async () => {
  const app = await workspace({ address: "global-home" });
  await app.waitFor("text:Across all projects.");
  await app.press(side + "label:Ada");
  await app.waitFor("text:Hi.");
  await app.press(side + "label:Leader");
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
  await app.press("role:option[Ada]");
  await app.waitFor("text:Across all projects.");
  expect(
    called(app, 'call:conversations.ensureGlobalLeader {"agentId":"ada"}'),
  ).toBe(true);
});

test("opening a topic link skips setup, and a late home response leaves the project the user opened in place", async () => {
  const app = await workspace({
    address: "global-home-wait",
    conversation: "topic-site",
  });
  await app.waitFor("text:Working on it.");
  expect(called(app, "call:conversations.ensureGlobalLeader")).toBe(false);
  expect(app.layout("id:global-leader-row")!.height).toBe(76);
  await app.press(side + "label:Leader");
  await app.waitFor("text:Opening Leader…");
  await app.press(side + "label:api");
  await app.waitFor("text:Chat with Ada");
  await app.press("label:Finish global chat");
  await app.waitFor(side + "label:Leader >> text:Ada");
  expect(app.shows("text:Chat with Ada")).toBe(true);
});

test("on a phone home opens once, then Back reveals the pinned chat and the project list", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "eta://fixture/global-home-bound/",
  });
  await app.waitFor("text:Hi.");
  await app.waitFor("label:Switch Leader agent");
  const button = app.layout("label:Switch Leader agent")!;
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
  await app.press(side + "label:site");
  await app.waitFor("text:Looking at it now.");
  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.type("label:Search or run a command", "leader");
  await app.press("id:command-palette >> text:Leader");
  await app.waitFor("text:Chat with Ada");
});

test("Leader opens on empty tasks and keeps its chat without an unset action", async () => {
  const app = await workspace({ address: "global-home-bound" });
  await app.waitFor("text:Hi.");
  expect(app.shows("label:Unset Leader chat")).toBe(false);
  expect(
    app.shows("text:Ada is the Leader and coordinates work across projects."),
  ).toBe(false);
  await app.waitFor("text:No tasks in this chat yet");
  await app.press("label:BTW");
  await app.waitFor("text:Session unavailable");
  await app.press("label:Tasks");
  expect(app.shows("text:Hi.")).toBe(true);
  expect(app.shows(side + "label:Leader")).toBe(true);
  expect(called(app, "call:conversations.ensureGlobalLeader")).toBe(false);
});

test("tablet home stays reachable after switching to a project", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 1024,
    height: 768,
    locale: "en-US",
    urlScheme: "eta://fixture/global-home-bound/",
  });
  await app.waitFor("text:Hi.");
  await app.press("label:site");
  await app.waitFor("text:Looking at it now.");
  await app.press("label:Leader");
  await app.waitFor("text:Hi.");
});

const pendingPicker =
  "direct-project-switchable-single-leader-global-home-bound-first-picker";

async function chooseFirst(app: App, name: string) {
  await app.press("id:composer-agent-picker");
  await app.waitFor("label:" + name);
  expect(app.shows("label:Zed")).toBe(false);
  expect(app.shows("label:Captain")).toBe(false);
  await app.press("label:" + name);
  await app.waitFor("text:Chat with " + name);
  await app.waitFor("id:composer-agent-picker >> text:" + name);
}

test("pending project picker sends to the Leader by default", async () => {
  const app = await workspace({
    address: pendingPicker,
    conversation: "project:api",
  });
  await app.waitFor("id:composer-agent-picker >> text:Ada");
  await app.type(input, "For the Leader");
  await app.press("label:Send");
  await app.waitUntil(() => !app.shows("id:project-main-outgoing"));
  await app.waitFor("id:composer-agent-picker >> text:Ada");
  const sent = calls(app).filter((line) =>
    line.startsWith("call:conversations.send"),
  );
  expect(sent.length).toBe(1);
  expect(sent[0]).toContain(
    'conversations.send {"projectId":"api","main":true,',
  );
  expect(sent[0]).toContain('"expectedLeaderId":"ada"');
});

test("pending project picker keeps the draft and can return to the default Leader without creating a chat", async () => {
  const app = await workspace({
    address: pendingPicker,
    conversation: "project:api",
  });
  await app.waitFor("text:Chat with Ada");
  expect(app.shows("id:composer-agent-picker >> text:Ada")).toBe(true);
  await app.type(input, "Only once");
  await chooseFirst(app, "Ben");
  await chooseFirst(app, "Ada");
  expect(app.value(input)).toBe("Only once");
  for (const op of [
    "conversations.create",
    "conversations.openProjectChat",
    "conversations.switchProjectAgent",
    "conversations.send",
    "projects.setLeader",
  ])
    expect(called(app, "call:" + op)).toBe(false);
  await app.press("label:Send");
  await app.waitUntil(() =>
    called(app, 'call:conversations.send {"projectId":"api","main":true,'),
  );
  expect(
    calls(app).find((line) => line.startsWith("call:conversations.send ")),
  ).toContain('"expectedLeaderId":"ada"');
  await app.waitFor("id:composer-agent-picker >> text:Ada");
});

test("pending project picker sends directly from a project and switches normally once the chat exists", async () => {
  const app = await workspace({
    address: pendingPicker,
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  await app.press(side + "label:api");
  await app.waitFor("text:Chat with Ada");
  await chooseFirst(app, "Ben");
  await app.type(input, "Start with Ben");
  await app.press("label:Send");
  await app.waitUntil(() => !app.shows("id:project-main-outgoing"));
  await app.waitFor("id:composer-agent-picker >> text:Ben");
  expect(
    calls(app).filter((line) => line.startsWith("call:conversations.send"))
      .length,
  ).toBe(1);
  expect(called(app, "call:conversations.switchProjectAgent")).toBe(false);
  await app.press("id:composer-agent-picker");
  await app.press("label:Ada");
  await app.waitUntil(() =>
    called(
      app,
      'call:conversations.switchProjectAgent {"conversationId":"new-main","previousAgentId":"ben","agentId":"ada"}',
    ),
  );
});

test("pending project picker retries the same first message with a separate entry and recipient", async () => {
  const app = await workspace({
    address: pendingPicker + "-fail-first",
    conversation: "project:api",
  });
  await app.waitFor("text:Chat with Ada");
  await chooseFirst(app, "Ben");
  await app.type(input, "Ben only");
  await app.press("label:Send");
  await app.waitFor("label:Retry");
  expect(app.texts()).toContain("Ben only");
  expect(app.enabled("id:composer-agent-picker")).toBe(false);
  await app.press("label:Retry");
  await app.waitUntil(() => !app.shows("id:project-main-outgoing"));
  await app.waitFor("id:composer-agent-picker >> text:Ben");
  const sent = calls(app).filter((line) =>
    line.startsWith("call:conversations.send"),
  );
  expect(sent.length).toBe(2);
  expect(sent[0]).toBe(sent[1]);
  expect(sent[0]).toContain(
    'conversations.sendProjectMain {"projectId":"api","main":true,',
  );
  expect(sent[0]).toContain('"expectedLeaderId":"ada"');
  expect(sent[0]).toContain('"expectedAgentId":"ben"');
  expect(sent[0]).toContain('"clientId":"');
  expect(called(app, "call:projects.setLeader")).toBe(false);
});

test("pending project picker keeps the original recipient when a different main chat wins the race", async () => {
  const app = await workspace({
    address: pendingPicker + "-slow-first-late-failure",
    conversation: "project:api",
  });
  await app.waitFor("text:Chat with Ada");
  await chooseFirst(app, "Ben");
  await app.type(input, "Private draft for Ben");
  await app.press("label:Send");
  await app.waitUntil(() => called(app, "call:conversations.sendProjectMain"));
  await app.press("label:Elsewhere: api main");
  await app.waitFor("id:composer-agent-picker >> text:Ada");
  await app.press("label:Finish first message");
  await app.waitFor("label:Retry");
  await app.press("label:Retry");
  await app.waitUntil(() =>
    called(
      app,
      'call:conversations.send {"conversationId":"new-main","expectedAgentId":"ben"',
    ),
  );
  await app.waitFor("label:Edit");
  expect(
    app.texts().some((line) => line.includes("check who will reply")),
  ).toBe(true);
  await app.press("label:Edit");
  await app.waitUntil(() => app.value(input) === "Private draft for Ben");
  expect(called(app, "call:conversations.switchProjectAgent")).toBe(false);
});

test("pending project picker stays hidden on hosts that can only switch existing chats", async () => {
  const app = await workspace({
    address: "direct-project-switchable-single-leader-global-home-bound",
    conversation: "project:api",
  });
  await app.waitFor("text:Chat with Ada");
  expect(app.shows("id:composer-agent-picker")).toBe(false);
  await app.type(input, "For Ada");
  await app.press("label:Send");
  await app.waitUntil(() =>
    called(
      app,
      'call:conversations.send {"projectId":"api","main":true,"expectedLeaderId":"ada"',
    ),
  );
});

test("project agent switch keeps the draft, history and chat address", async () => {
  const app = await workspace({
    address: "direct-project-switchable",
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  await app.type(input, "Continue this work");
  await app.press("id:conversation-composer >> label:Switch");
  await app.waitFor("label:Ben");
  await app.press("label:Ben");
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

test("direct projects open the Leader without a recipient picker; the row offers its own new chat", async () => {
  const app = await workspace({
    address: "direct-project",
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  // The project row offers a new chat of its own (the + and the menu item).
  expect(app.shows(side + "label:New topic in site")).toBe(true);
  expect(app.shows(side + "label:Pricing page")).toBe(false);
  expect(app.shows(side + "label:Zed")).toBe(false);
  expect(app.shows(side + "label:Captain")).toBe(false);
  expect(app.shows("id:conversation-composer >> label:Ada")).toBe(false);
  expect(app.shows("id:shared-context-note")).toBe(false);
  await app.press(side + "label:Project actions >> nth=0");
  await app.waitFor("label:Project settings…");
  expect(app.shows("label:New topic in site")).toBe(true);
  await app.keyboard.press("escape");
  await app.press(side + "label:api");
  await app.waitFor("text:Chat with Ada");
  expect(app.shows("text:Project workspace · 2 directories")).toBe(true);
  expect(app.shows("id:conversation-composer >> label:Ben")).toBe(false);
  expect(called(app, "call:conversations.openProjectChat")).toBe(false);
  await app.type(input, "@Ben is just text");
  await app.press("label:Send");
  await app.waitUntil(() =>
    called(app, 'call:conversations.send {"projectId":"api","main":true'),
  );
  expect(
    calls(app).find((c) => c.startsWith("call:conversations.send")),
  ).not.toContain('"mentions":["ben"]');
  expect(called(app, "call:conversations.create")).toBe(false);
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
  await app.press(side + "label:Expand site");
  await app.press(side + "label:Ben >> nth=0");
  await app.waitFor("text:Private chat with ben");
  expect(app.shows("label:Check the release")).toBe(false);
  await app.press(side + "label:api");
  await app.waitFor("text:Chat with Ada");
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
  expect(app.shows(side + "label:Ben")).toBe(false);
  await app.press(side + "label:Expand site");
  const ben = side + "label:Ben >> nth=0";
  await app.press(ben);
  await app.waitFor("text:Private chat with ben");
  expect(app.shows("text:site · Ben")).toBe(true);
  expect(app.shows("label:Leader: Ben")).toBe(false);
  expect(app.shows("label:Leader: Ada")).toBe(false);
  expect(app.shows("id:conversation-composer >> label:Ada")).toBe(false);
  await app.press(side + "label:site");
  await app.waitFor("text:Looking at it now.");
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

test("direct projects keep old transcripts readable without sending, and projects without Leaders require a choice", async () => {
  const app = await workspace({
    address: "direct-project",
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  await app.press(side + "label:Expand site");
  expect(app.shows(side + "label:Chat history")).toBe(false);
  await app.press(side + "label:Pricing page");
  await app.waitFor("text:Working on it.");
  expect(app.shows(input)).toBe(false);
  expect(app.shows("label:Leader: Ada")).toBe(false);
  expect(
    app.shows(
      "text:This conversation is read-only. Open the project or choose an agent to continue.",
    ),
  ).toBe(true);
  await app.press(side + "label:bare");
  await app.waitFor("label:Choose Leader");
  await app.type(input, "@Ben please help");
  expect(app.enabled("label:Send")).toBe(false);
  expect(called(app, "call:conversations.send")).toBe(false);
});

test("direct projects on a phone expose Workers under each project and retain Back navigation", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "eta://fixture/direct-project/",
  });
  await app.waitFor("label:site");
  await app.press("label:Expand site");
  await app.press("label:Ben >> nth=0");
  await app.waitFor("text:Private chat with ben");
  await app.press("label:Back");
  await app.waitFor("label:site");
  await app.press("label:site");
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
  expect(app.shows("id:project-running-site >> text:1")).toBe(true);
  await app.press(side + "label:Expand site");
  await app.waitFor(side + "label:#480 Ship the header");
  expect(app.shows("id:project-running-site")).toBe(false);
  expect(selected(app, "id:project-chat-site")).toBe(true);
  expect(app.shows(side + "label:Ben")).toBe(false);
  expect(app.shows(side + "label:Chat history")).toBe(false);
  expect(app.shows(side + "label:Pricing page")).toBe(true);
  expect(app.shows(side + "label:#482 Write the API")).toBe(false);
  expect(app.shows(side + "label:#410 Backlog 0")).toBe(false);
  await app.press(side + "label:Fold site");
  expect(app.shows(side + "label:Pricing page")).toBe(false);
});

test("desktop project arrows preserve the draft and the name opens the Leader chat while folded", async () => {
  const app = await workspace({
    address:
      "direct-project-single-leader-global-home-bound-sidebar-two-running",
  });
  await app.waitFor("text:Hi.");
  const project = side + "label:site";
  const running = "id:project-running-site";
  await app.type(input, "Keep this draft");
  expect(app.shows(running + " >> text:2")).toBe(true);
  await app.press(side + "label:Expand site");
  // No separate task fold toggle anymore; the tasks show under the project.
  expect(app.shows(side + "label:Fold tasks in site >> text:2")).toBe(false);
  expect(app.shows(running)).toBe(false);
  expect(app.shows("id:project-task-task-main")).toBe(true);
  expect(app.shows("id:project-task-task-topic")).toBe(true);
  await app.press(side + "label:Fold site");
  expect(app.shows("id:project-task-task-main")).toBe(false);
  expect(app.shows(running + " >> text:2")).toBe(true);
  expect(selected(app, side + "label:Leader")).toBe(true);
  expect(app.value(input)).toBe("Keep this draft");
  expect(
    called(app, 'call:conversations.read {"conversationId":"main-site"'),
  ).toBe(false);
  await app.press(project);
  await app.waitFor("text:Looking at it now.");
  expect(selected(app, project)).toBe(true);
  expect(app.shows(side + "text:LEAD")).toBe(false);
  expect(called(app, "call:conversations.create")).toBe(false);
});

test("desktop combines project and Leader above the tasks while preserving the pinned global chat", async () => {
  const app = await workspace({
    address: "direct-project-single-leader-global-home-bound-sidebar-work-tree",
  });
  await app.waitFor("text:Hi.");
  const home = side + "label:Leader";
  const task = side + "label:#480 Ship the header";
  const before = app.layout(home)!;
  expect(before.height).toBe(76);
  expect(app.shows("id:project-running-site >> text:1")).toBe(true);
  expect(app.shows("id:project-alert-site")).toBe(true);
  await app.press(side + "label:Expand site");
  await app.waitFor(task);
  expect(app.shows("id:project-running-site")).toBe(false);
  expect(app.shows("id:project-alert-site")).toBe(true);
  expect(app.shows(side + "label:site >> text:3")).toBe(true);
  expect(app.shows(side + "text:LEAD")).toBe(false);
  // No Leader caption under the project's name, and no separate task fold toggle.
  expect(app.shows(side + "label:Fold tasks in site >> text:5")).toBe(false);
  expect(app.shows(side + "label:site >> text:model")).toBe(false);
  expect(app.shows("id:project-leader-runtime-site")).toBe(false);
  expect(app.shows(side + "label:site >> text:Leader · Ada")).toBe(false);
  expect(app.shows(side + "label:#481 Price the page >> text:Failed")).toBe(
    true,
  );
  const projectName = app.layout(side + "text:site")!;
  const title = app.layout(task + " >> text:Ship the header")!;
  expect(title.x).toBeGreaterThan(projectName.x);
  expect(app.shows("id:task-alert-board")).toBe(true);
  expect(app.shows("id:task-alert-task-topic")).toBe(true);
  expect(app.shows("id:task-alert-task-main")).toBe(false);
  expect(app.shows("id:project-task-layout")).toBe(false);
  expect(app.shows("id:project-running-site")).toBe(false);
  expect(app.shows("id:project-alert-site")).toBe(true);
  expect(app.shows(side + "label:Pricing page")).toBe(true);
  expect(selected(app, home)).toBe(true);
  await app.drag("label:Resize sidebar", { x: -40 });
  expect(app.layout("id:project-alert-site")!.clipped).toBe(false);
  expect(app.layout("id:task-alert-board")!.clipped).toBe(false);
  expect(app.layout(home)!.y).toBe(before.y);
  await app.press(task);
  await app.waitUntil(() => selected(app, task) === true);
  await app.press(side + "label:Fold site");
  expect(app.shows(task)).toBe(false);
  await app.press(side + "label:Expand site");
  expect(selected(app, task)).toBe(true);
  await app.press(side + "label:site");
  await app.waitFor("text:Looking at it now.");
  expect(selected(app, task)).toBe(false);
  expect(selected(app, "id:project-chat-site")).toBe(true);
  expect(selected(app, side + "label:site")).toBe(true);
  expect(app.shows(task)).toBe(true);
  expect(called(app, "call:conversations.openProjectChat")).toBe(false);
  expect(called(app, "call:conversations.create")).toBe(false);
  await app.press(home);
  await app.waitFor("text:Hi.");
  expect(app.count(home)).toBe(1);
});

test("a project without a Leader or active tasks has no empty task toggle", async () => {
  const app = await workspace({
    address: "direct-project-single-leader-global-home-bound",
  });
  await app.waitFor(side + "label:bare");
  expect(app.shows(side + "label:Expand bare")).toBe(false);
  expect(app.shows("id:project-lead-bare")).toBe(false);
  // No Leader caption under the project's name anymore.
  expect(app.shows(side + "text:No Leader yet")).toBe(false);
  expect(app.shows(side + "label:Fold tasks in bare")).toBe(false);
  expect(app.shows("id:project-alert-bare")).toBe(false);
  expect(app.shows("id:project-running-bare")).toBe(false);
});

test("desktop project name opens a project without tasks and reuses its main chat after the first send", async () => {
  const app = await workspace({
    address: "direct-project-single-leader-global-home-bound-two-empty",
  });
  const chat = side + "label:bare";
  await app.press(chat);
  await app.waitFor("text:Chat with Ada");
  expect(selected(app, chat)).toBe(true);
  expect(app.shows(side + "label:Fold tasks in bare")).toBe(false);
  await app.type(input, "Only once");
  await app.press(side + "label:bare");
  await app.press(side + "label:bare");
  expect(app.value(input)).toBe("Only once");
  expect(called(app, "call:conversations.send")).toBe(false);
  await app.press("label:Send");
  await app.waitFor("text:created:bare");
  await app.press(side + "label:Leader");
  await app.waitFor("text:Hi.");
  await app.press(chat);
  await app.waitFor("text:~/workspace/bare");
  expect(selected(app, chat)).toBe(true);
  await app.type(input, "Follow up");
  await app.press("label:Send");
  await app.waitUntil(() =>
    called(app, 'call:conversations.send {"conversationId":"new-main"'),
  );
  expect(
    calls(app).filter((call) =>
      call.startsWith(
        'call:conversations.send {"projectId":"bare","main":true',
      ),
    ),
  ).toHaveLength(1);
  expect(called(app, "call:conversations.create")).toBe(false);
  expect(called(app, "call:conversations.openProjectChat")).toBe(false);
});

test("single Leader on a phone opens the project chat and exposes active tasks", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme: "eta://fixture/direct-project-single-leader/",
  });
  await app.waitFor("label:Expand site");
  await app.press("label:Expand site");
  await app.waitFor("label:#480 Ship the header");
  expect(app.shows("label:Ben")).toBe(false);
  expect(app.shows("label:Chat history")).toBe(false);
  expect(app.shows("label:Pricing page")).toBe(true);
  await app.press("label:site");
  await app.waitFor("text:Looking at it now.");
});

test("single Leader only attaches expectedLeaderId on pending main sends, not existing chats", async () => {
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
  const existingSend = calls(app).find((call) =>
    call.startsWith('call:conversations.send {"conversationId":"main-site"'),
  );
  expect(existingSend).not.toContain('"expectedLeaderId"');

  await app.press(side + "label:api");
  await app.waitFor("text:Chat with Ada");
  await app.type(input, "Pending main message");
  await app.press("label:Send");
  await app.waitUntil(() =>
    calls(app).some((call) =>
      call.startsWith('call:conversations.send {"projectId":"api","main":true'),
    ),
  );
  const pendingSend = calls(app).find((call) =>
    call.startsWith('call:conversations.send {"projectId":"api","main":true'),
  );
  expect(pendingSend).toContain('"expectedLeaderId":"ada"');
});

test("direct chat follows host isMain even when directAgentId matches project leaderAgentId", async () => {
  const app = await workspace({
    address: "direct-project-non-main-direct",
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  expect(app.shows("text:site · Ada")).toBe(true);
  expect(app.shows("label:Leader: Ada")).toBe(false);
  expect(app.shows("label:Check the release")).toBe(false);
});

test("recent projects put a new task from the global Leader above an old project chat", async () => {
  const app = await workspace({
    address: "direct-project-single-leader-global-home-bound-recent-projects",
  });
  const order = () =>
    app.texts().filter((name) => ["api", "site", "duo", "bare"].includes(name));
  expect(order()).toEqual(["api", "site", "duo", "bare"]);
  await app.press("label:Progress on B");
  expect(order()).toEqual(["duo", "api", "site", "bare"]);
  await app.press("label:Refresh metadata");
  expect(order()).toEqual(["duo", "api", "site", "bare"]);
  expect(app.layout(side + "label:Leader")!.y).toBeLessThan(
    app.layout(side + "label:duo")!.y,
  );
});

test("free chat history stays above scrolled projects, scrolls independently and keeps the draft", async () => {
  const app = await workspace({
    address: "direct-project-single-leader-global-home-bound-sidebar-long-list",
    height: 600,
  });
  await app.waitFor("text:Hi.");
  const heading = side + "label:Free chats";
  const first = side + "label:Morning ideas";
  const create = side + "label:New free chat";
  const project = side + "label:site";
  const leader = side + "label:Leader";
  const top = (selector: string) => app.layout(selector)!.y;
  expect(app.count(heading)).toBe(1);
  expect(app.count(leader)).toBe(1);
  expect(top(heading)).toBeGreaterThan(top(leader));
  expect(top(heading)).toBeLessThan(top(project));
  expect(app.layout(first)!.clipped).toBe(false);
  expect(app.layout(project)!.clipped).toBe(false);
  expect(app.shows(heading + " >> text:2")).toBe(true);
  const y = top(heading);
  await app.drag("label:Resize sidebar", { x: -50 });
  await app.scroll(project, 800);
  expect(top(project)).toBeLessThan(y);
  expect(top(heading)).toBe(y);
  expect(app.layout(create)!.clipped).toBe(false);
  expect(top(create)).toBeGreaterThanOrEqual(y);
  expect(top(create)).toBeLessThan(y + app.layout(heading)!.height);
  await app.scroll(first, 400);
  expect(top(first)).toBeLessThan(y);
  const before = calls(app);
  await app.press(heading);
  expect(app.shows(first)).toBe(false);
  expect(app.accessibility(heading)?.expanded).toBe(false);
  expect(app.shows(heading + " >> text:2")).toBe(true);
  await app.press(heading);
  expect(app.layout(first)!.clipped).toBe(false);
  expect(selected(app, leader)).toBe(true);
  expect(calls(app)).toEqual(before);
  await app.press(first);
  await app.waitFor("text:Saved reply.");
  expect(selected(app, first)).toBe(true);
  await app.type(input, "Continue later");
  await app.press(leader);
  await app.waitFor("text:Hi.");
  await app.press(first);
  await app.waitFor("text:Earlier thought.");
  await app.waitUntil(() => app.value(input) === "Continue later");
  await app.press(create);
  await app.waitFor("text:Chat with Ada");
  expect(
    calls(app).filter((call) => call.startsWith("call:conversations.create")),
  ).toEqual([
    'call:conversations.create {"agentIds":["ada"],"stewardId":"ada"}',
  ]);
});

test("single Leader desktop creates independent free chats without overwriting Leader or projects", async () => {
  const app = await workspace({
    address: "direct-project-single-leader-global-home-bound-sidebar",
  });
  await app.waitFor("text:Hi.");
  // ADR-0006 navigation invariants remain intact.
  expect(app.shows("id:sidebar-nav-icon-chat")).toBe(false);
  expect(app.shows("id:sidebar-nav-icon-tasks")).toBe(false);
  expect(selected(app, side + "label:Leader")).toBe(true);
  expect(app.count(side + "label:Free chats")).toBe(1);
  expect(app.count(side + "label:New free chat")).toBe(1);
  // Creating a free chat from the sidebar "+" opens a separate chat under Free chats.
  await app.press(side + "label:New free chat");
  await app.waitFor("text:Chat with Ada");
  expect(
    called(
      app,
      'call:conversations.create {"agentIds":["ada"],"stewardId":"ada"}',
    ),
  ).toBe(true);
  expect(called(app, "call:conversations.ensureGlobalLeader")).toBe(false);
  expect(app.shows(side + "label:Free chats")).toBe(true);
  expect(selected(app, side + "label:Leader")).toBe(false);
  expect(selected(app, side + "label:Ada")).toBe(true);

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

  // Switching away to Leader and to a project preserves both histories, and returning continues the free chat.
  await app.press(side + "label:Leader");
  await app.waitFor("text:Hi.");
  expect(selected(app, side + "label:Leader")).toBe(true);
  await app.press(side + "label:site");
  await app.waitFor("text:Looking at it now.");
  expect(selected(app, "id:project-chat-site")).toBe(true);
  await app.press(side + "label:Brainstorm release notes");
  await app.waitFor("text:Reply: Brainstorm release notes");
  expect(selected(app, side + "label:Brainstorm release notes")).toBe(true);

  const createdCount = () =>
    calls(app).filter((call) => call.startsWith("call:conversations.create"))
      .length;

  // Repeated creation from the sidebar and command palette each make distinct chats.
  await app.press(side + "label:New free chat");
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
  expect(app.shows(side + "label:Brainstorm release notes")).toBe(true);
  expect(app.shows(side + "label:Second standalone note")).toBe(true);

  await app.press(side + "label:Free chats");
  await app.press(side + "label:New free chat");
  await app.waitFor("text:Chat with Ada");
  expect(createdCount()).toBe(3);

  await app.keyboard.press("mod+k");
  await app.waitFor("id:command-palette");
  await app.type("label:Search or run a command", "free");
  await app.press("id:command-palette >> text:New free chat");
  await app.waitFor("text:Chat with Ada");
  expect(createdCount()).toBe(4);

  // Collapsed sidebar rail also exposes New free chat and still keeps Chat/Tasks nav absent.
  await app.press("label:Collapse sidebar");
  await app.waitFor("label:Expand sidebar");
  expect(app.shows(side + "label:Chat")).toBe(false);
  expect(app.shows(side + "label:Tasks")).toBe(false);
  expect(app.shows(side + "label:New free chat")).toBe(true);
  await app.press(side + "label:New free chat");
  await app.waitUntil(() => createdCount() === 5);
});

test("free chats work with no project context and survive refresh to continue the conversation", async () => {
  const fresh = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme:
      "eta://fixture/leader-direct-project-single-leader-global-home-bound-no-projects/",
  });
  await fresh.waitFor("text:Hi.");
  expect(fresh.shows(side + "label:site")).toBe(false);
  expect(fresh.shows(side + "label:New free chat")).toBe(true);
  await fresh.press(side + "label:New free chat");
  await fresh.waitFor("text:Chat with Ada");
  await fresh.type(input, "No project needed");
  await fresh.press("label:Send");
  await fresh.waitFor("text:Reply: No project needed");
  await fresh.press(side + "label:Leader");
  await fresh.waitFor("text:Hi.");
  await fresh.press(side + "label:No project needed");
  await fresh.waitFor("text:Reply: No project needed");
  expect(called(fresh, "call:projects.")).toBe(false);
  expect(called(fresh, "call:tasks.")).toBe(false);
  fresh.dispose();

  // Simulating a refresh on the saved free chat URL reopens the same chat with history and lets the user continue.
  const reloaded = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme:
      "eta://fixture/leader-direct-project-single-leader-global-home-bound-no-projects-saved-free/?conversation=saved-free",
  });
  await reloaded.waitFor("text:Saved reply.");
  expect(selected(reloaded, side + "label:Morning ideas")).toBe(true);
  expect(selected(reloaded, side + "label:Leader")).toBe(false);
  await reloaded.type(input, "Follow up after reload");
  await reloaded.press("label:Send");
  await reloaded.waitFor("text:Reply: Follow up after reload");
  expect(reloaded.shows("text:Earlier thought.")).toBe(true);
  expect(reloaded.shows("text:Saved reply.")).toBe(true);
  reloaded.dispose();
});

test("single Leader tablet and phone expose a single New free chat action", async () => {
  const tablet = await open(fixture, {
    platform: "web",
    width: 1024,
    height: 768,
    locale: "en-US",
    urlScheme: "eta://fixture/direct-project-single-leader-global-home-bound/",
  });
  await tablet.waitFor("text:Hi.");
  expect(tablet.count("label:New free chat")).toBe(1);
  await tablet.press("label:New free chat");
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
    urlScheme: "eta://fixture/direct-project-single-leader-global-home-bound/",
  });
  await phone.waitFor("text:Hi.");
  await phone.press("label:Back");
  await phone.waitFor("label:New free chat");
  expect(phone.count("label:New free chat")).toBe(1);
  await phone.press("label:New free chat");
  await phone.waitFor("text:Chat with Ada");
  phone.dispose();
});

test("phone search shows a folded free chat once without a second Leader", async () => {
  const app = await open(fixture, {
    platform: "web",
    width: 390,
    height: 844,
    locale: "en-US",
    urlScheme:
      "eta://fixture/direct-project-single-leader-global-home-bound-long-list/",
  });
  await app.waitFor("text:Hi.");
  await app.press("label:Back");
  await app.waitFor("label:Free chats");
  await app.press("label:Free chats");
  expect(app.shows("label:Morning ideas")).toBe(false);
  await app.press("label:Search conversations");
  await app.type("label:Search conversations", "morning");
  expect(app.count("label:Morning ideas")).toBe(1);
  expect(app.count("label:Leader")).toBe(1);
  expect(app.count("label:New free chat")).toBe(1);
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

test("a named Leader is read-only in chat and can be changed in settings", async () => {
  const app = await workspace({ address: "global-home-bound-runtime-mode" });
  await app.waitFor("text:Hi.");
  await app.waitFor("id:composer-agent-name >> text:Ada");
  expect(app.shows("id:runtime-picker")).toBe(false);
  await app.press(side + "label:Settings");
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

test("an ordinary Leader chat opens runtime settings directly and keeps the draft", async () => {
  const app = await workspace({
    address: "global-home-bound-runtime-mode-runtime-ada",
  });
  await app.waitFor("text:Hi.");
  await app.type(input, "Carry on");
  await app.press("id:runtime-picker");
  expect(app.shows("label:Ben")).toBe(false);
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

test("new free chats offer both choices before creation and keep a named agent afterwards", async () => {
  const app = await workspace({ address: pendingPicker + "-runtime-mode" });
  await app.press(side + "label:New free chat");
  await app.waitFor("label:Choose runtime and model");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("label:Choose runtime and model"));
  expect(called(app, "call:conversations.create ")).toBe(false);
  expect(selected(app, side + "label:Leader")).toBe(true);
  await app.press(side + "label:New free chat");
  await app.waitFor("label:Choose runtime and model");
  await app.press("label:Ben");
  await app.waitFor("text:Chat with Ben");
  await app.waitFor("id:composer-agent-name >> text:Ben");
  expect(app.shows("id:runtime-picker")).toBe(false);
  expect(
    called(
      app,
      'call:conversations.create {"agentIds":["ben"],"stewardId":"ben"}',
    ),
  ).toBe(true);
});

test("a free chat started without an agent keeps direct runtime selection", async () => {
  const app = await workspace({ address: pendingPicker + "-runtime-mode" });
  await app.press(side + "label:New free chat");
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
  await app.waitFor("text:Runtime configuration");
  expect(app.shows("label:Ben")).toBe(false);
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

test("project runtime selection updates an ordinary main Leader and retains history", async () => {
  const app = await workspace({
    address: pendingPicker + "-runtime-mode-runtime-ada",
    conversation: "main-site",
  });
  await app.waitFor("text:Looking at it now.");
  await app.type(input, "Continue the review");
  await app.press("id:runtime-picker");
  await app.waitFor("text:Runtime configuration");
  expect(app.shows("label:Ben")).toBe(false);
  await app.type("label:Model", "fast");
  await app.press("label:Apply");
  await app.waitUntil(() =>
    called(
      app,
      'call:projects.setRuntime {"projectId":"site","previousAgentId":"ada","agentId":"fast"}',
    ),
  );
  expect(called(app, "call:conversations.switchProjectAgent ")).toBe(false);
  expect(app.value(input)).toBe("Continue the review");
  expect(app.shows("text:Looking at it now.")).toBe(true);
});

test("project runtime selection in settings can choose a named Leader and restore inheritance", async () => {
  const app = await workspace({
    address: pendingPicker + "-runtime-mode",
    conversation: "main-site",
  });
  await app.waitFor("id:composer-agent-name >> text:Ada");
  await app.press(side + "label:Project actions >> nth=0");
  await app.press("label:Project settings…");
  await app.press("id:runtime-picker");
  expect(app.shows("label:Zed")).toBe(false);
  await app.press("label:Ben");
  await app.waitUntil(() =>
    called(
      app,
      'call:projects.setRuntime {"projectId":"site","previousAgentId":"ada","agentId":"ben"}',
    ),
  );
  await app.press("id:runtime-picker");
  await app.press("label:Follow Leader");
  await app.waitUntil(() =>
    called(
      app,
      'call:projects.setRuntime {"projectId":"site","previousAgentId":"ben","agentId":null}',
    ),
  );
  await app.waitFor("text:Following Leader");
});

test("a project draft can start with a runtime without replacing its Leader", async () => {
  const app = await workspace({
    address: pendingPicker + "-runtime-mode",
    conversation: "project:api",
  });
  await app.type(input, "Keep this draft");
  await app.press("id:runtime-picker");
  expect(app.shows("label:Switch responder only")).toBe(false);
  await app.press("label:Choose runtime and model");
  await app.waitFor("label:Apply");
  expect(app.shows("text:This computer")).toBe(true);
  await app.press("label:Apply");
  expect(calls(app).find((one) => one.includes("resolveRuntime "))).toContain(
    '"machineId":"m-local"',
  );
  expect(app.value(input)).toBe("Keep this draft");
  await app.press("label:Send");
  await app.waitUntil(() => called(app, "call:conversations.sendProjectMain "));
  expect(calls(app).find((one) => one.includes("sendProjectMain "))).toContain(
    '"expectedAgentId":"internal"',
  );
  expect(called(app, "call:projects.setRuntime ")).toBe(false);
});

test("Leader settings offer a runtime and instructions in place of the roster", async () => {
  const app = await workspace({ address: "global-home-bound-runtime-mode" });
  await app.waitFor("text:Hi.");
  await app.press(side + "label:Settings");
  await app.waitFor("id:settings-page >> text:Default Leader");
  expect(app.shows("id:settings-page >> text:Instructions")).toBe(true);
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

test("custom agents stay separate from launch configurations in Settings", async () => {
  const app = await workspace({ address: "global-home-bound-runtime-mode" });
  await app.press(side + "label:Settings");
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
  await app.press(side + "label:Settings");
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

test("custom agents can be made in a project draft without changing its Leader", async () => {
  const app = await workspace({
    address: pendingPicker + "-runtime-mode",
    conversation: "project:api",
  });
  await app.type(input, "Keep my words");
  await app.press("id:runtime-picker");
  expect(app.shows("label:Switch responder only")).toBe(false);
  expect(app.shows("label:Zed")).toBe(false);
  expect(app.shows("label:Auto only")).toBe(false);
  await app.type("label:Search agents and runtimes", "Ben");
  expect(app.shows("label:Ben")).toBe(true);
  await app.press("label:New agent");
  await app.type("label:Name", "Tester");
  await app.press("label:Next");
  await app.type("label:Instructions", "Run all tests");
  await app.press("label:Create");
  await app.waitFor("text:Chat with Tester");
  expect(app.value(input)).toBe("Keep my words");
  await app.press("id:runtime-picker");
  expect(app.shows("label:Model for this chat")).toBe(false);
  await app.keyboard.press("Escape");
  await app.press("label:Send");
  await app.waitUntil(() => called(app, "call:conversations.sendProjectMain "));
  const sent = calls(app).find((line) =>
    line.startsWith("call:conversations.sendProjectMain "),
  );
  expect(sent).toContain('"expectedAgentId":"new-agent"');
  expect(sent).not.toContain("modelOverride");
  await app.waitFor("id:composer-agent-name >> text:Tester");
  expect(app.shows("id:runtime-picker")).toBe(false);
  expect(called(app, "call:projects.setRuntime ")).toBe(false);
  expect(called(app, "call:agents.update ")).toBe(false);
});
