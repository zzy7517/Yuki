import { Button } from "../../src/ui";
import type {
  AgentView,
  MachineView,
  MemorySettings,
  MemoryChange,
} from "@yuki/client-contracts";
import { mount, signal, Text, View } from "nsh";

import { MemoryPage } from "../../src/pages/settings/memory";
import { createHost, Host } from "../../src/services/host";

function Fixture() {
  const host = createHost();
  const calls = signal<string[]>([]);
  let memory: MemorySettings = {
    enabled: false,
    provider: "mastra",
    agentId: null,
    hasKey: false,
    status: "idle",
    pending: 0,
    logIndex: {
      enabled: false,
      status: "idle",
    },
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
            memory: {
              ...memory,
              ...(memory.logIndex ? { logIndex: { ...memory.logIndex } } : {}),
            },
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
    calls.update((prev) => [
      ...prev,
      `${action} ${JSON.stringify(args ?? {})}`,
    ]);
    if (action === "readMemory") {
      return {
        enabled: false,
        provider: "mastra",
        text: "Saved observation",
        hasMore: false,
      } as T;
    }
    if (action === "testMemory") {
      return { ok: true } as T;
    }
    const { apiKey, logIndexEnabled, ...rest } = args as MemoryChange;
    memory = {
      ...memory,
      ...rest,
      hasKey: apiKey !== undefined ? Boolean(apiKey.trim()) : memory.hasKey,
      logIndex: {
        enabled: logIndexEnabled ?? memory.logIndex?.enabled ?? false,
        status:
          logIndexEnabled !== undefined
            ? "idle"
            : (memory.logIndex?.status ?? "idle"),
      },
    };
    draw();
    return { memory } as T;
  };
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <MemoryPage />
        <Button
          label="Simulate log index failure"
          onPress={() => {
            memory = {
              ...memory,
              logIndex: {
                enabled: memory.logIndex?.enabled ?? true,
                status: "failed",
              },
            };
            draw();
          }}
        />
        <Text>{calls().join("\n")}</Text>
      </View>
    </Host.Provider>
  );
}
mount(() => <Fixture />);
