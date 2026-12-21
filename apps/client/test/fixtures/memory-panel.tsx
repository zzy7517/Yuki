import type {
  ConversationInfo,
  ConversationArgs,
  ConversationResults,
  MemorySettings,
} from "@yuki/client-contracts";
import { mount, signal, Storage, View } from "nsh";
import { Button, Label } from "../../src/components";
import { PhoneConversationInfo } from "../../src/pages/chat/conversation-info";
import {
  ConversationPanel,
  type PanelTab,
} from "../../src/pages/chat/conversation-panel";
import { createHost, Host } from "../../src/services/host";

function Fixture(props: { mode: string }) {
  const host = createHost();
  const mode = props.mode;
  const id = signal(mode === "phone" ? "home" : "alpha");
  const memory: MemorySettings = {
    enabled: mode !== "phone",
    provider: mode === "cloud" || mode === "noKey" ? "everos" : "mastra",
    hasKey: mode === "cloud",
    status: "idle",
    pending: 0,
    agentId: "ada",
  };
  function publish() {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: mode === "legacy" ? [] : ["conversations.readMemory"],
      targets: {
        ...state.targets,
        conversations: {
          version: 1,
          revisions: {},
          sections: {
            list: [],
            memory: { ...memory },
            globalLeader: { conversationId: "home", agentId: "ada" },
          },
        },
      },
    }));
  }
  publish();
  const info = (): ConversationInfo => ({
    id: id(),
    kind: "group",
    type: id() === "home" ? "free" : "project",
    projectId: id() + "-project",
    name: id(),
    goal: "",
    decided: "",
    archived: mode === "archived",
    isMain: id() !== "home" && mode !== "worker",
    stewardId: "ada",
    readSeq: 0,
    lastSeq: 0,
    createdAt: 0,
    updatedAt: 0,
  });
  const reads = signal(0);
  const done = signal(false);
  let release: (() => void) | undefined;
  Object.assign(host, {
    async call(
      target: string,
      action: string,
      args: ConversationArgs["readMemory"],
    ): Promise<ConversationResults["readMemory"]> {
      if (target !== "conversations" || action !== "readMemory")
        throw new Error("Unexpected action");
      const read = reads() + 1;
      reads.set(read);
      if (mode === "slow" && read === 1) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        done.set(true);
      }
      if (
        (mode === "error" && read === 1) ||
        (mode === "refreshError" && read === 2)
      )
        throw new Error("secret diagnostic");
      const page = args.page ?? 1;
      return {
        provider: memory.provider,
        enabled: memory.enabled,
        text:
          mode === "empty" ? "" : args.conversationId + " observation " + page,
        hasMore: memory.provider === "everos" && page === 1,
      };
    },
  });
  const noop = () => {};
  const tab = signal<PanelTab>("Tasks");
  const model = signal("");
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Label>{done() ? "Released" : "Reads " + reads()}</Label>
        <Button
          label="Toggle memory"
          onPress={() => {
            memory.enabled = !memory.enabled;
            publish();
          }}
        />
        <Button label="Switch project" onPress={() => id.set("beta")} />
        <Button
          label="Switch service"
          onPress={() => {
            memory.provider = "everos";
            publish();
          }}
        />
        <Button
          label="Change key"
          onPress={() => {
            memory.revision = (memory.revision ?? 0) + 1;
            publish();
          }}
        />
        <Button label="Release" onPress={() => release?.()} />
        <If
          when={mode === "phone"}
          else={
            <ConversationPanel
              id={id()}
              layout="desktop"
              drawer={false}
              tab={tab}
              model={model}
              info={info()}
              members={[]}
              group={false}
              memberSteps=""
              onToggleSteps={noop}
              onInvite={noop}
              onRemove={noop}
              onTask={noop}
              onRelatedTask={noop}
              onCloseTask={noop}
              onCloseDrawer={noop}
            />
          }
        >
          <PhoneConversationInfo
            id={id()}
            name="Leader"
            projects={[]}
            members={[]}
            info={info()}
            onClose={noop}
            onInspect={noop}
            onTask={noop}
          />
        </If>
      </View>
    </Host.Provider>
  );
}
void Storage.getItem("mode").then((mode) =>
  mount(() => <Fixture mode={mode ?? ""} />),
);
