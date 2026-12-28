import type { InteractionView, ProjectView } from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { Screen, sizes } from "../../src/ui";
import { NotificationHost } from "../../src/components/notifications";
import {
  ConversationPanel,
  type PanelTab,
} from "../../src/pages/chat/conversation-panel";
import { NeedsYouDrawer } from "../../src/pages/chat/needs-you-drawer";
import { createHost, Host } from "../../src/services/host";
import {
  answers,
  windowLayout,
  noop,
  question,
  signed,
  start,
  summary,
} from "./computer-use-ask-shared";

/*
 * One approval to operate an app in the global Leader's places, as the host puts it
 * (`InteractionView.computerUse`, its options the contract's three answers). The opening URL says
 * which (yuki://fixture/<name>):
 *   leader    the Leader's 「待我处理」: the approval as the card at the top of the list, and the
 *             drawer its button opens, with the card and its code (a sheet on a phone)
 *   drawer    the reading drawer alone (a sheet on a phone)
 * The card where a chat, a task's page or nothing else draws it is `computer-use-ask.tsx`.
 */

/** The project of the chat the request was asked in: a need is listed only for a chat in one. */
const project: ProjectView = {
  id: "project",
  machineId: "m-local",
  path: "/workspace/project",
  display: "~/workspace/project",
  name: "Release",
  kind: "project",
  ownerAgentId: null,
  archived: false,
  leaderAgentId: "Ada",
  createdAt: 0,
  updatedAt: 0,
};

function Fixture() {
  const host = createHost();
  const surface = UrlScheme.url()?.replace("yuki://fixture/", "") ?? "leader";
  const asked = signal<InteractionView[]>([question(null, signed, answers)]);
  const sent = signal("Nothing sent");
  const resolved = signal("");
  const phoneLayout = windowSize().width < 600;
  const tab = signal<PanelTab>("NeedsYou");
  const model = signal("");

  const seed = (): void => {
    host.state.update((s) => ({
      ...s,
      status: "open",
      ops: ["inbox.answer", "inbox.review"],
      targets: {
        ...s.targets,
        agents: {
          version: 1,
          revisions: {},
          sections: { list: [{ id: "Ada", name: "Ada" }] },
        },
        projects: {
          version: 1,
          revisions: {},
          sections: { list: [project] },
        },
        inbox: {
          version: 1,
          revisions: {},
          sections: { list: asked(), items: [], reviews: [] },
        },
        conversations: {
          version: 1,
          revisions: {},
          sections: { list: [summary] },
        },
      },
    }));
  };
  seed();
  host.address.set({ origin: "http://example.invalid" });
  Object.assign(host, {
    call: async (target: string, op: string, input?: unknown) => {
      if (target === "inbox" && op === "answer") {
        sent.set(JSON.stringify(input));
        // Answered, the request leaves the list, as it does when the host publishes the new one.
        asked.set([]);
        seed();
        return { answered: true };
      }
      return undefined;
    },
  });

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={windowLayout}>
        <View style={{ flex: 1 }}>
          <Text>{sent()}</Text>
          <Text>{resolved() ? "Drawer: resolved" : "Drawer: open"}</Text>
          <If when={surface === "leader"}>
            <View
              style={
                windowLayout() === "phone"
                  ? { flex: 1 }
                  : { flex: 1, width: sizes.panel, alignSelf: "flex-end" }
              }
            >
              <ConversationPanel
                id="group"
                layout={windowLayout()}
                drawer={false}
                tab={tab}
                global
                model={model}
                members={[]}
                group={false}
                memberSteps=""
                onToggleSteps={noop}
                onInvite={noop}
                onRemove={noop}
                onTask={noop}
                onOpenOverview={noop}
                onRelatedTask={noop}
                onCloseTask={noop}
                onCloseDrawer={noop}
                onOpenArtifact={noop}
              />
            </View>
          </If>
          <If when={surface === "drawer"}>
            <NeedsYouDrawer
              item={() => ({
                kind: "decision",
                id: "q-cu",
                at: start,
                question: question(null, signed, answers),
                origin: "Release · Release",
                conversationId: "group",
              })}
              index={() => 0}
              total={() => 1}
              now={() => Date.now()}
              phone={() => phoneLayout}
              canOpenSource={() => false}
              feedbackFor={() => ""}
              returningFor={() => false}
              onFeedbackChange={noop}
              onReturningChange={noop}
              onPrev={noop}
              onNext={noop}
              onOpenSource={noop}
              onResolved={() => {
                resolved.set("yes");
              }}
              onClose={noop}
            />
          </If>
        </View>
        <NotificationHost />
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
