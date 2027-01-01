import type { OperationResults } from "@yuki/client-contracts";
import { scriptedCall } from "./scripted-call";
import { Palette, Screen } from "../../src/ui";
import {
  colorScheme,
  mount,
  signal,
  Text,
  UrlScheme,
  View,
  windowSize,
} from "nsh";
import { palette } from "../../src/components";
import { AgentEditor } from "../../src/pages/settings/agents/editor";
import { createHost, Host } from "../../src/services/host";

const studio = {
  id: "studio",
  name: "Studio",
  kind: "primary",
  status: "online",
};
const lab = { id: "lab", name: "Lab", kind: "ssh", status: "online" };
const claude = {
  id: "claude",
  label: "Claude Code",
  status: "available",
  models: [{ id: "opus", name: "Opus", default: true, efforts: [] }],
};

function Fixture() {
  const variant = UrlScheme.url() ?? "";
  const phone = windowSize().width < 600;
  const remoteRequests = signal<string[]>([]);
  const saved = signal("");
  const host = createHost();
  const list = (list: unknown[]) => ({
    version: 1,
    revisions: {},
    sections: { list },
  });
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: [
      "sshHosts.connect",
      ...(variant.includes("idle") ? [] : ["agents.runtimes"]),
    ],
    targets: {
      machines: list([studio, lab]),
      agents: list([
        { id: "saved", name: "Saved", runtime: "claude", machineId: "studio" },
      ]),
    },
  }));
  const codex = {
    id: "codex",
    label: "Codex",
    status: "available",
    models: [{ id: "gpt", name: "GPT", default: true, efforts: [] }],
  };
  async function replyToHost(
    target: string,
    action: string,
    args?: unknown,
  ): Promise<unknown> {
    if (action === "create") {
      saved.set(JSON.stringify(args));
      return {};
    }
    const { machineId, fresh, runtime, ids } = (args ?? {}) as {
      machineId?: string;
      fresh?: boolean;
      runtime?: string;
      ids?: boolean;
    };
    if (machineId === "lab") {
      remoteRequests.update((calls) => [
        ...calls,
        runtime ?? (ids === true ? "ids" : "batch"),
      ]);
    }
    // Names only: the form asks each runtime on its own after this.
    if (ids === true) {
      return {
        runtimes: [],
        ids: ["claude", "codex"],
      } satisfies OperationResults["agents"]["runtimes"];
    }
    const pack = () => {
      if (machineId === "lab" || variant.includes("empty")) {
        return [{ ...claude, models: [] }];
      }
      if (variant.includes("retry") && fresh !== true) {
        return [{ ...claude, status: "error" }];
      }
      return [...(variant.includes("codex-only") ? [] : [claude]), codex];
    };
    const oneOf = (list: { id: string }[]) => {
      if (runtime === undefined || runtime === "") {
        return { runtimes: list };
      }
      const one = list.find((item) => item.id === runtime);
      return {
        runtimes: [
          one ?? {
            id: runtime,
            label: runtime,
            status: "missing",
            models: [],
          },
        ],
      };
    };
    // Codex's models stay out until long after Claude's, unless the caller
    // still asks for the whole machine at once (that call waits for both).
    if (variant.includes("partial")) {
      if (runtime === "codex") {
        await new Promise((resolve) => {
          setTimeout(resolve, 10_000);
        });
        return { runtimes: [codex] };
      }
      await new Promise((resolve) => {
        setTimeout(
          resolve,
          runtime !== undefined && runtime !== "" ? 200 : 10_000,
        );
      });
      return oneOf([claude, codex]);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, machineId === "lab" ? 1000 : 3000);
    });
    if (variant.includes("fail") && machineId !== "lab") {
      throw new Error("Probe failed");
    }
    return oneOf(pack());
  }
  host.call = scriptedCall(replyToHost);
  return (
    <Host.Provider value={host}>
      <Screen.Provider value={() => (phone ? "phone" : "desktop")}>
        <Palette.Provider value={() => palette(colorScheme())}>
          <View style={{ flex: 1 }}>
            <Text>{saved()}</Text>
            <Text>{remoteRequests().join(",")}</Text>
            <AgentEditor
              id={variant.includes("edit") ? "saved" : undefined}
              phone={phone}
              onClose={() => {}}
            />
          </View>
        </Palette.Provider>
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
