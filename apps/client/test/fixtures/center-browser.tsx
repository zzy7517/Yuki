/**
 * Scripted host fixture for `CenterBrowserTabView`, `CenterAddMenu` default entry,
 * `CenterTabBar`, and `CenterTabBody` stream attach/detach/ack/reconnect tests.
 */
import { expectPresent } from "../../../../test/expect-present";
import {
  browserEventTarget,
  resolveBrowserProfile,
  type BrowserControlAction,
  type BrowserInputEvent,
  type BrowserNavigateAction,
  type BrowserNodeView,
  type BrowserProfileSpec,
  type BrowserTabState,
  type WorkspaceBrowserEvent,
  type WorkspaceBrowserInfo,
  type WorkspaceTarget,
} from "@yuki/client-contracts";
import { initialWireState, WireError } from "@yuki/client-transport";
import {
  colorScheme,
  mount,
  signal,
  Storage,
  Text,
  View,
  windowSize,
} from "nsh";
import { palette } from "../../src/components";
import { CenterAddMenu } from "../../src/pages/chat/center-add-menu";
import {
  BrowserPlayerDriverContext,
  type BrowserPlayerDriver,
} from "../../src/pages/chat/center-browser-tab";
import { CenterTabBar } from "../../src/pages/chat/center-tab-bar";
import { CenterTabBody } from "../../src/pages/chat/center-tab-body";
import {
  createCenterTabsController,
  MAIN_TAB_ID,
} from "../../src/pages/chat/center-tabs-state";
import { AttachmentFiles } from "../../src/services/attachment-files";
import { createHost, Host } from "../../src/services/host";
import {
  Button,
  colors,
  grow,
  Palette,
  row,
  Screen,
  type Layout,
} from "../../src/ui";

/** Valid minimal 1x1 JPEG image (base64, >= 16 raw bytes, starts with `/9j/`). */
export const SAMPLE_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

type BrowserScenario = "legacy" | "singleNode" | "multiNode" | "startupTimeout";

const target: WorkspaceTarget = { taskId: "t2", directoryId: "d1" };

function nodesFor(scenario: BrowserScenario): readonly BrowserNodeView[] {
  return scenario === "singleNode"
    ? [
        {
          nodeId: "host:dev",
          kind: "host",
          label: "dev",
          machineId: "m1",
          platform: "linux",
          arch: "x64",
          status: "ready",
          isWorkspaceDefault: true,
          defaultMode: "managed",
          supportedModes: ["managed"],
          activeTabs: 0,
          capabilities: {
            managed: true,
            attach: false,
            headless: true,
            persistentProfiles: true,
            maxTabs: 16,
            maxFrameBytes: 256 * 1024,
          },
        },
      ]
    : [
        {
          nodeId: "host:dev",
          kind: "host",
          label: "dev",
          machineId: "m1",
          platform: "linux",
          arch: "x64",
          status: "ready",
          isWorkspaceDefault: true,
          defaultMode: "managed",
          supportedModes: ["managed"],
          activeTabs: 0,
          capabilities: {
            managed: true,
            attach: false,
            headless: true,
            persistentProfiles: true,
            maxTabs: 16,
            maxFrameBytes: 256 * 1024,
          },
        },
        {
          nodeId: "client:mac-96",
          kind: "client",
          label: "MacBook-Pro-96",
          platform: "darwin",
          arch: "arm64",
          status: "ready",
          isWorkspaceDefault: false,
          defaultMode: "attach",
          supportedModes: ["managed", "attach"],
          activeTabs: 0,
          capabilities: {
            managed: true,
            attach: true,
            headless: false,
            persistentProfiles: true,
            maxTabs: 8,
            maxFrameBytes: 256 * 1024,
          },
        },
        {
          nodeId: "ssh:offline-box",
          kind: "ssh",
          label: "offline-box",
          machineId: "m3",
          platform: "linux",
          arch: "x64",
          status: "offline",
          isWorkspaceDefault: false,
          defaultMode: "managed",
          supportedModes: ["managed"],
          activeTabs: 0,
          capabilities: {
            managed: true,
            attach: false,
            headless: true,
            persistentProfiles: true,
            maxTabs: 8,
            maxFrameBytes: 256 * 1024,
          },
        },
      ];
}

function Fixture(props: { scenario: BrowserScenario }) {
  const scenario = props.scenario;
  const NODES = nodesFor(scenario);
  const host = createHost();
  const sent = signal<string[]>([]);
  const record = (entry: string) => {
    sent.update((list) => [...list, entry]);
  };

  const listeners = new Map<
    string,
    Set<(event: { name: string; data: unknown }) => void>
  >();
  host.onEvent = (eventTarget, fn) => {
    let set = listeners.get(eventTarget);
    if (!set) {
      set = new Set();
      listeners.set(eventTarget, set);
    }
    set.add(fn as (event: { name: string; data: unknown }) => void);
    return () => {
      set?.delete(fn as (event: { name: string; data: unknown }) => void);
    };
  };

  const emitBrowserEvent = (
    browserId: string,
    event: WorkspaceBrowserEvent,
  ) => {
    const set = listeners.get(browserEventTarget(browserId));
    if (!set) {
      return;
    }
    for (const fn of set) {
      fn({ name: event.kind, data: event });
    }
  };

  const ops = [
    "taskWorkspace.terminalOpen",
    "taskWorkspace.terminalAttach",
    "taskWorkspace.terminalClose",
    ...(scenario === "legacy"
      ? []
      : [
          "taskWorkspace.sessionCreate",
          "taskWorkspace.browserNodes",
          "taskWorkspace.browserList",
          "taskWorkspace.browserOpen",
          "taskWorkspace.browserClose",
          "taskWorkspace.browserAttach",
          "taskWorkspace.browserDetach",
          "taskWorkspace.browserFrameAck",
          "taskWorkspace.browserNavigate",
          "taskWorkspace.browserInput",
          "taskWorkspace.browserControl",
          "taskWorkspace.browserConsole",
        ]),
  ];

  let hostStatus: "open" | "reconnecting" = "open";
  const pushHostState = (status: "open" | "reconnecting" = hostStatus) => {
    hostStatus = status;
    host.state.set({
      ...initialWireState(),
      status,
      ops,
      targets: {} as never,
    });
  };
  host.address.set({ origin: "http://127.0.0.1:8788", token: "t" });
  pushHostState("open");

  let browserSeq = 0;
  let frameSeq = 0;
  let lastBrowserId = "";
  let activeViewerId = "";
  const browsers = new Map<string, WorkspaceBrowserInfo>();

  const updateTab = (
    browserId: string,
    patch: Partial<BrowserTabState>,
  ): WorkspaceBrowserInfo => {
    const existing = browsers.get(browserId);
    if (!existing) {
      throw new WireError("server", "Unknown browser", {
        code: "unknown_browser",
      });
    }
    const next = {
      ...existing,
      ...patch,
      updatedAt: Date.now(),
    } as WorkspaceBrowserInfo;
    browsers.set(browserId, next);
    return next;
  };

  host.call = (async (
    callTarget: string,
    action: string,
    args: Record<string, unknown> = {},
  ) => {
    if (callTarget !== "taskWorkspace") {
      return { ok: true };
    }

    if (action === "browserNodes") {
      record("taskWorkspace.browserNodes");
      return { nodes: NODES, defaultNodeId: "host:dev" };
    }
    if (action === "browserList") {
      record("taskWorkspace.browserList");
      return { browsers: [...browsers.values()] };
    }
    if (action === "browserOpen") {
      browserSeq += 1;
      const browserId = `br-${browserSeq}`;
      const requestedNode =
        typeof args.node === "string" ? args.node : "host:dev";
      const node =
        NODES.find((one) => one.nodeId === requestedNode) ??
        expectPresent(NODES[0]);
      const initialUrl =
        typeof args.url === "string" ? args.url : "about:blank";
      const profile = resolveBrowserProfile(
        args.profile as BrowserProfileSpec | undefined,
      ) ?? { kind: "named", name: "default" };
      const info: WorkspaceBrowserInfo = {
        browserId,
        nodeId: node.nodeId,
        nodeKind: node.kind,
        nodeLabel: node.label,
        ...(node.machineId !== undefined && node.machineId !== ""
          ? { machineId: node.machineId }
          : {}),
        mode:
          args.mode === "managed" || args.mode === "attach"
            ? args.mode
            : node.defaultMode,
        profile,
        open: true,
        startedAt: Date.now(),
        url: initialUrl,
        title: initialUrl === "about:blank" ? "" : "Loaded Page",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        consoleErrorCount: 0,
        viewport: { width: 1280, height: 800, dpr: 1 },
        viewerCount: 0,
        updatedAt: Date.now(),
        control: "idle",
        secretTaint: false,
      };
      browsers.set(browserId, info);
      lastBrowserId = browserId;
      const profileTag =
        profile.kind === "incognito" ? "incognito" : `named:${profile.name}`;
      record(
        `taskWorkspace.browserOpen:${node.nodeId}:${profileTag}:${info.mode}:${args.taskId}:${args.directoryId}:${initialUrl}`,
      );
      return { browser: info };
    }
    if (action === "browserAttach") {
      const browserId = String(args.browserId);
      const viewerId = String(args.viewerId);
      const vp = args.viewport as {
        width: number;
        height: number;
        dpr: number;
      };
      activeViewerId = viewerId;
      lastBrowserId = browserId;
      const updated = updateTab(browserId, { viewport: vp, viewerCount: 1 });
      record(
        `taskWorkspace.browserAttach:${browserId}:${vp.width}x${vp.height}`,
      );
      return {
        browser: updated,
        lastSeq: frameSeq,
        maxFrameBytes: 256 * 1024,
        ackWindow: 1,
      };
    }
    if (action === "browserDetach") {
      const browserId = String(args.browserId);
      if (browsers.has(browserId)) {
        updateTab(browserId, { viewerCount: 0 });
      }
      record(`taskWorkspace.browserDetach:${browserId}`);
      return { detached: true };
    }
    if (action === "browserFrameAck") {
      const browserId = String(args.browserId);
      const seq = Number(args.seq);
      record(`taskWorkspace.browserFrameAck:${browserId}:${seq}`);
      return { ok: true };
    }
    if (action === "browserNavigate") {
      const browserId = String(args.browserId);
      const nav = args.action as BrowserNavigateAction;
      record(
        nav.kind === "url"
          ? `taskWorkspace.browserNavigate:url:${nav.url}`
          : `taskWorkspace.browserNavigate:${nav.kind}`,
      );
      if (nav.kind === "url") {
        if (nav.url === "http://localhost:3000/fail") {
          throw new WireError("server", "Navigation failed");
        }
        const next = updateTab(browserId, {
          url: nav.url,
          title: "App Preview",
          canGoBack: true,
        });
        return { state: next };
      }
      const next = updateTab(browserId, {
        canGoForward: nav.kind === "back",
      });
      return { state: next };
    }
    if (action === "browserConsole") {
      return {
        entries: [
          {
            level: "error",
            text: "Permissions policy violation",
            url: "https://static.test/page.js",
            timestamp: 1,
          },
        ],
      };
    }
    if (action === "browserControl") {
      const browserId = String(args.browserId);
      const ctrl = args.action as BrowserControlAction;
      record(
        ctrl.kind === "secretTaint"
          ? `taskWorkspace.browserControl:secretTaint:${String(ctrl.enabled)}`
          : `taskWorkspace.browserControl:${ctrl.kind}`,
      );
      let next: WorkspaceBrowserInfo;
      if (ctrl.kind === "takeover") {
        next = updateTab(browserId, { control: "human", secretTaint: false });
      } else if (ctrl.kind === "release") {
        next = updateTab(browserId, { control: "idle", secretTaint: false });
      } else {
        next = updateTab(
          browserId,
          ctrl.enabled
            ? { control: "secretTaint", secretTaint: true }
            : { control: "human", secretTaint: false },
        );
      }
      return { state: next };
    }
    if (action === "browserInput") {
      const browserId = String(args.browserId);
      const ev = args.event as BrowserInputEvent;
      const extra =
        ev.kind === "selectPopupResponse"
          ? `:${ev.selectedIndices === null ? "null" : ev.selectedIndices.join(",")}`
          : "";
      record(`taskWorkspace.browserInput:${browserId}:${ev.kind}${extra}`);
      return { ok: true };
    }
    if (action === "browserClose") {
      const browserId = String(args.browserId);
      browsers.delete(browserId);
      record(`taskWorkspace.browserClose:${browserId}`);
      return { closed: true };
    }
    return { ok: true };
  }) as typeof host.call;

  const controller = createCenterTabsController(host, "task:t2");
  const layout = (): Layout => (windowSize().width < 600 ? "phone" : "desktop");

  function pushFrame() {
    if (!lastBrowserId || !activeViewerId) {
      return;
    }
    frameSeq += 1;
    emitBrowserEvent(lastBrowserId, {
      kind: "frame",
      browserId: lastBrowserId,
      viewerId: activeViewerId,
      seq: frameSeq,
      jpegBase64: SAMPLE_JPEG_BASE64,
      width: 1280,
      height: 800,
      cursor: "pointer",
      timestamp: Date.now(),
    });
  }

  function pushAgentState() {
    if (!lastBrowserId) {
      return;
    }
    const next = updateTab(lastBrowserId, {
      url: "https://github.com/zzy7517/Yuki",
      title: "Yuki Repo",
      control: "agent",
      secretTaint: false,
      activeAgentLabel: "Worker",
      consoleErrorCount: 3,
      canGoBack: true,
    });
    emitBrowserEvent(lastBrowserId, { kind: "state", state: next });
  }

  function pushDialog() {
    if (!lastBrowserId) {
      return;
    }
    emitBrowserEvent(lastBrowserId, {
      kind: "dialog",
      browserId: lastBrowserId,
      dialogId: "dlg-1",
      dialogType: "confirm",
      message: "Confirm deployment?",
    });
  }

  function pushSelectPopup(multiple = false) {
    if (!lastBrowserId) {
      return;
    }
    emitBrowserEvent(lastBrowserId, {
      kind: "selectPopup",
      browserId: lastBrowserId,
      popupId: "sel-1",
      bounds: { x: 80, y: 120, width: 180, height: 32 },
      multiple,
      options: [
        { index: 0, label: "Staging", selected: true },
        { index: 1, label: "Production" },
        { index: 2, label: "Locked", disabled: true },
      ],
    });
  }

  function pushDownload() {
    if (!lastBrowserId) {
      return;
    }
    emitBrowserEvent(lastBrowserId, {
      kind: "download",
      browserId: lastBrowserId,
      downloadId: "dl-1",
      filename: "report.csv",
      state: "completed",
      receivedBytes: 2048,
      totalBytes: 2048,
      attachment: {
        id: "att-dl-1",
        name: "report.csv",
        contentType: "application/octet-stream",
        size: 2048,
      },
    });
  }

  function pushClosed() {
    if (!lastBrowserId) {
      return;
    }
    emitBrowserEvent(lastBrowserId, {
      kind: "closed",
      browserId: lastBrowserId,
      reason: "idle_timeout",
    });
  }

  const mockAttachments = {
    save: async (file: { id: string; name: string }) => {
      record(`attachmentFiles.save:${file.id}:${file.name}`);
    },
    busy: () => undefined,
    writer: () => null,
  };

  const playerDriver: BrowserPlayerDriver = {
    mount({ token, onMessage }) {
      let alive = true;
      const readyTimer =
        scenario === "startupTimeout"
          ? undefined
          : setTimeout(() => {
              if (!alive) {
                return;
              }
              onMessage(
                JSON.stringify({
                  token,
                  kind: "ready",
                  width: 1280,
                  height: 800,
                  dpr: 1,
                }),
              );
            }, 0);
      return {
        postMessage(raw) {
          if (!alive) {
            return;
          }
          try {
            const parsed = JSON.parse(raw) as {
              message?: { kind?: string; seq?: number };
            };
            if (parsed.message?.kind === "focus") {
              record("player:focus");
            }
            if (
              parsed.message?.kind === "frame" &&
              typeof parsed.message.seq === "number"
            ) {
              const seq = parsed.message.seq;
              queueMicrotask(() => {
                if (!alive) {
                  return;
                }
                onMessage(
                  JSON.stringify({
                    token,
                    kind: "ack",
                    seq,
                  }),
                );
              });
            }
          } catch {}
        },
        dispose() {
          alive = false;
          if (readyTimer !== undefined) {
            clearTimeout(readyTimer);
          }
        },
      };
    },
  };

  return (
    <Host.Provider value={host}>
      <AttachmentFiles.Provider value={mockAttachments}>
        <BrowserPlayerDriverContext.Provider value={playerDriver}>
          <Palette.Provider
            value={() =>
              palette(colorScheme() === "dark" ? "dark" : "light", "default")
            }
          >
            <Screen.Provider value={layout}>
              <FixtureShell
                controller={controller}
                sent={sent}
                pushFrame={pushFrame}
                pushAgentState={pushAgentState}
                pushDialog={pushDialog}
                pushSelectPopup={pushSelectPopup}
                pushDownload={pushDownload}
                pushClosed={pushClosed}
                disconnect={() => {
                  pushHostState("reconnecting");
                }}
                reconnect={() => {
                  pushHostState("open");
                }}
              />
            </Screen.Provider>
          </Palette.Provider>
        </BrowserPlayerDriverContext.Provider>
      </AttachmentFiles.Provider>
    </Host.Provider>
  );
}

function FixtureShell(props: {
  controller: ReturnType<typeof createCenterTabsController>;
  sent: () => string[];
  pushFrame: () => void;
  pushAgentState: () => void;
  pushDialog: () => void;
  pushSelectPopup: (multiple?: boolean) => void;
  pushDownload: () => void;
  pushClosed: () => void;
  disconnect: () => void;
  reconnect: () => void;
}) {
  const c = colors();
  return (
    <View style={{ ...grow, minHeight: 0, backgroundColor: c().canvas }}>
      <View
        style={{
          ...row,
          alignItems: "center",
          gap: 8,
          padding: 8,
          borderBottomWidth: 1,
          borderColor: c().border,
        }}
      >
        <CenterAddMenu
          controller={props.controller}
          target={() => target}
          rootPath={() => "/w/task-2"}
        />
        <Button label="Push frame" onPress={props.pushFrame} />
        <Button label="Push agent state" onPress={props.pushAgentState} />
        <Button label="Push dialog" onPress={props.pushDialog} />
        <Button
          label="Push select"
          onPress={() => {
            props.pushSelectPopup();
          }}
        />
        <Button
          label="Push multi"
          onPress={() => {
            props.pushSelectPopup(true);
          }}
        />
        <Button label="Push download" onPress={props.pushDownload} />
        <Button label="Push closed" onPress={props.pushClosed} />
        <Button label="Drop host" onPress={props.disconnect} />
        <Button label="Reconnect host" onPress={props.reconnect} />
      </View>
      <Text testID="sent-log">{`Sent: ${props.sent().join(" | ")}`}</Text>
      <CenterTabBar
        controller={props.controller}
        mainLabel="Main task"
        phone={false}
      />
      <View style={{ ...grow, minHeight: 0 }}>
        <View
          testID="main-session-pane"
          style={{
            ...grow,
            display:
              props.controller.activeId() === MAIN_TAB_ID ? undefined : "none",
          }}
        >
          <Text>Main session body</Text>
        </View>
        <CenterTabBody controller={props.controller} />
      </View>
    </View>
  );
}

async function startFixture() {
  const raw = (await Storage.getItem("scenario")) ?? "multiNode";
  const scenario: BrowserScenario =
    raw === "legacy" || raw === "singleNode" || raw === "startupTimeout"
      ? raw
      : "multiNode";
  mount(() => <Fixture scenario={scenario} />);
}
void startFixture();
