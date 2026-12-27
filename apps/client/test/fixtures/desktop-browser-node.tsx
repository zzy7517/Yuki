/**
 * Scripted fixture testing `DesktopBrowserNodeCard` + `createBrowserHostBridge` end-to-end:
 * explicit user opt-in (default OFF), companion spawn, `browserHost.register`, reverse command
 * tunneling, `browserHost.reply`, attach loopback port validation, and clean shutdown on toggle-off.
 */
import type { ChildProcess, ExitResult } from "process";
import {
  BROWSER_HOST_COMMAND_EVENT_NAME,
  BROWSER_MAX_FRAME_BYTES,
  browserHostCommandTarget,
  type BrowserHostCommandEvent,
} from "@yuki/client-contracts";
import { initialWireState } from "@yuki/client-transport";
import { colorScheme, mount, signal, Text, View } from "nsh";
import { palette } from "../../src/components";
import { DesktopBrowserNodeCard } from "../../src/pages/settings/machines/desktop-browser-node";
import {
  BrowserHostBridge,
  createBrowserHostBridge,
} from "../../src/services/browser-host-bridge";
import { createHost, Host } from "../../src/services/host";
import { Button, colors, grow, Palette, Screen } from "../../src/ui";

function Fixture() {
  const host = createHost();
  const log = signal<string[]>([]);
  const record = (entry: string) => {
    log.update((list) => [...list, entry]);
  };

  const listeners = new Map<
    string,
    Set<(event: { name: string; data: unknown }) => void>
  >();
  host.onEvent = (target, fn) => {
    let set = listeners.get(target);
    if (!set) {
      set = new Set();
      listeners.set(target, set);
    }
    set.add(fn as (event: { name: string; data: unknown }) => void);
    return () => {
      set?.delete(fn as (event: { name: string; data: unknown }) => void);
    };
  };

  let registeredNodeId = "";
  const fakeWire = {
    subscribe: (target: string) => {
      record(`wire.subscribe:${target}`);
      return () => {
        record(`wire.unsubscribe:${target}`);
      };
    },
  };
  (host as { subscriptionWire: () => unknown }).subscriptionWire = () =>
    fakeWire;

  host.state.set({
    ...initialWireState(),
    status: "open",
    ops: [
      "browserHost.register",
      "browserHost.unregister",
      "browserHost.reply",
    ],
    targets: {} as never,
  });

  host.call = (async (
    target: string,
    action: string,
    args: Record<string, unknown> = {},
  ) => {
    if (target === "browserHost" && action === "register") {
      registeredNodeId = "client-mac-test";
      record(
        `browserHost.register:${String(args.defaultMode)}:${String(args.label)}`,
      );
      return {
        nodeId: registeredNodeId,
        commandTarget: browserHostCommandTarget(registeredNodeId),
        maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
        ackWindow: 1,
      };
    }
    if (target === "browserHost" && action === "unregister") {
      record(`browserHost.unregister:${String(args.nodeId)}`);
      return { unregistered: true };
    }
    if (target === "browserHost" && action === "reply") {
      record(
        `browserHost.reply:${String(args.kind)}:${String(args.commandId ?? "")}`,
      );
      return { accepted: true };
    }
    return { ok: true };
  }) as typeof host.call;

  let spawnCount = 0;
  const fakeSpawn = (command: string, args: string[]): ChildProcess => {
    spawnCount += 1;
    const id = spawnCount;
    record(`spawn#${id}:${command} ${args.join(" ")}`);
    const stdoutHandlers: ((line: string) => void)[] = [];
    const exitHandlers: ((res: ExitResult) => void)[] = [];
    let exited = false;
    const emitOut = (obj: unknown) => {
      const line = JSON.stringify(obj);
      for (const fn of stdoutHandlers) {
        fn(line);
      }
    };
    setTimeout(() => {
      if (exited) {
        return;
      }
      const modeArg = args[args.indexOf("--mode") + 1] ?? "managed";
      const labelArg =
        args.indexOf("--label") >= 0
          ? args[args.indexOf("--label") + 1]
          : "MacBook-NAT";
      emitOut({
        type: "ready",
        registration: {
          label: labelArg,
          platform: "darwin",
          arch: "arm64",
          defaultMode: modeArg === "attach" ? "attach" : "managed",
          supportedModes: ["managed", "attach"],
          browserVersion: "Chrome 136",
          capabilities: {
            managed: true,
            attach: true,
            headless: true,
            persistentProfiles: true,
            maxTabs: 16,
            maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
          },
        },
      });
    }, 5);

    const proc = {
      pid: 9000 + id,
      on(event: string, handler: (...a: unknown[]) => void) {
        if (event === "stdout") {
          stdoutHandlers.push(handler as (line: string) => void);
        }
        if (event === "exit") {
          exitHandlers.push(handler as (res: ExitResult) => void);
        }
        return proc;
      },
      write(text: string) {
        const parsed = JSON.parse(text.trim()) as {
          type: string;
          commandId?: string;
        };
        record(`stdin#${id}:${parsed.type}:${parsed.commandId ?? ""}`);
        if (
          parsed.type === "command" &&
          parsed.commandId !== undefined &&
          parsed.commandId !== ""
        ) {
          emitOut({
            type: "result",
            commandId: parsed.commandId,
            ok: true,
            result: { kind: "close", closed: true },
          });
        }
      },
      end() {
        record(`end#${id}`);
      },
      kill() {
        if (exited) {
          return;
        }
        exited = true;
        record(`kill#${id}`);
        for (const fn of exitHandlers) {
          fn({ code: 0, signal: null });
        }
      },
      dispose() {},
    };
    return proc as unknown as ChildProcess;
  };

  let storedValue: string | null = null;
  const bridge = createBrowserHostBridge(host, {
    canRun: true,
    command: () => ({
      command: "env",
      args: ["yuki-bootstrap", "--browser-agent"],
    }),
    spawnProcess: fakeSpawn,
    loadStored: async () => storedValue,
    saveStored: async (raw) => {
      storedValue = raw;
    },
  });

  function mutateHostState() {
    const prev = host.state();
    host.state.set({
      ...prev,
      targets: { ...prev.targets, ping: { at: Date.now() } } as never,
    });
    record("host.state.mutated");
  }

  function sendReverseCommand() {
    if (!registeredNodeId) {
      return;
    }
    const target = browserHostCommandTarget(registeredNodeId);
    const payload: BrowserHostCommandEvent = {
      nodeId: registeredNodeId,
      commandId: "cmd-reverse-1",
      command: { kind: "close", browserId: "br-1" },
      issuedAt: Date.now(),
    };
    for (const fn of listeners.get(target) ?? []) {
      fn({ name: BROWSER_HOST_COMMAND_EVENT_NAME, data: payload });
    }
  }

  return (
    <Host.Provider value={host}>
      <BrowserHostBridge.Provider value={bridge}>
        <Palette.Provider
          value={() =>
            palette(colorScheme() === "dark" ? "dark" : "light", "default")
          }
        >
          <Screen.Provider value={() => "desktop"}>
            <View
              style={{
                ...grow,
                backgroundColor: colors()().canvas,
                padding: 12,
                gap: 8,
              }}
            >
              <Button label="Send reverse cmd" onPress={sendReverseCommand} />
              <Button label="Mutate host state" onPress={mutateHostState} />
              <Text testID="bridge-log">{`Log: ${log().join(" | ")}`}</Text>
              <DesktopBrowserNodeCard phone={false} />
            </View>
          </Screen.Provider>
        </Palette.Provider>
      </BrowserHostBridge.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
