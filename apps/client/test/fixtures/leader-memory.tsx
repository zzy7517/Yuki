import type {
  AgentView,
  MachineView,
  MemorySettings,
  MemoryChange,
} from "@yuki/client-contracts";
import { mount, View } from "nsh";
import { MemoryPage } from "../../src/pages/settings/memory";
import { createHost, Host } from "../../src/services/host";

function Fixture() {
  const host = createHost();
  let memory: MemorySettings = {
    enabled: false,
    provider: "mastra",
    agentId: null,
    hasKey: false,
    status: "idle",
    pending: 0,
  };
  function draw() {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "conversations.readMemory",
        "conversations.searchMemory",
        "conversations.listMemoryCache",
        "conversations.setMemoryCache",
        "conversations.invalidateMemoryCache",
        "conversations.testMemory",
        "conversations.setMemory",
      ],
      targets: {
        ...state.targets,
        conversations: {
          version: 1,
          revisions: {},
          sections: {
            list: [],
            memory,
            globalLeader: { conversationId: "home", agentId: "ada" },
          },
        },
        machines: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              {
                id: "remote",
                kind: "ssh",
                name: "devbox",
                status: "online",
              } as MachineView,
            ],
          },
        },
        agents: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              {
                id: "remote-agent",
                runtime: "codex",
                machineId: "remote",
                name: "Dev",
                model: "codex:test",
                thinkingLevel: "low",
              } as AgentView,
            ],
          },
        },
      },
    }));
  }
  draw();
  host.call = async <T,>(_target: string, action: string, args?: unknown) => {
    if (action === "readMemory")
      return {
        enabled: false,
        provider: "mastra",
        text: "Saved observation",
        hasMore: false,
      } as T;
    if (action === "testMemory") {
      const testArgs = args as { provider?: string; agentId?: string };
      if (testArgs.provider === "sqlite" && testArgs.agentId !== undefined) {
        return { ok: false } as T;
      }
      return { ok: true } as T;
    }
    const { apiKey, ...rest } = args as MemoryChange;
    memory = { ...memory, ...rest, hasKey: memory.hasKey || Boolean(apiKey) };
    draw();
    return { memory } as T;
  };
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <MemoryPage />
      </View>
    </Host.Provider>
  );
}
mount(() => <Fixture />);
