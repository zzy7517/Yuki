import type {
  MachineView,
  ProjectView,
  PromptShortcutView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-contracts/wire";
import type { Layout } from "../../src/components";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { Screen } from "../../src/components";
import { NotificationHost } from "../../src/components/notifications";
import { Settings } from "../../src/pages/settings/settings";
import { createHost, Host } from "../../src/services/host";

const noop = () => {};
const machine = (
  id: string,
  name: string,
  kind: MachineView["kind"],
  status: MachineView["status"],
): MachineView => ({ id, name, kind, status }) as unknown as MachineView;
const project = (
  id: string,
  name: string,
  archived: boolean,
  machineId: string,
): ProjectView =>
  ({
    id,
    name,
    kind: "project",
    archived,
    machineId,
    directories: [],
  }) as unknown as ProjectView;

function Fixture() {
  const url = UrlScheme.url() ?? "yuki://fixture/default";
  const legacy = url.includes("legacy");
  const host = createHost();
  host.everConnected.set(true);
  const calls = signal<string[]>([]);
  const list = signal<PromptShortcutView[]>([
    {
      id: "prm-1",
      name: "Code Review",
      slug: "code-review",
      description: "Review diffs for regressions",
      prompt: "Review this change carefully.",
      projectId: null,
      machineId: null,
      runtime: null,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "prm-2",
      name: "发布检查",
      slug: "deploy",
      description: "Verify release checklist",
      prompt: "Run deploy verification.",
      projectId: "proj-legacy",
      machineId: "m-box",
      runtime: "codex",
      createdAt: 2,
      updatedAt: 2,
    },
  ]);

  const ops = legacy
    ? ["conversations.setSettings"]
    : [
        "conversations.setSettings",
        "prompts.create",
        "prompts.update",
        "prompts.delete",
      ];

  const sync = () => {
    host.state.update((prev) => ({
      ...prev,
      status: "open",
      ops,
      targets: {
        ...prev.targets,
        machines: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              machine("m-local", "MacBook", "primary", "online"),
              machine("m-dev", "dev", "ssh", "online"),
              machine("m-box", "box", "ssh", "offline"),
            ],
          },
        },
        projects: {
          version: 1,
          revisions: {},
          sections: {
            singleLeader: true,
            list: [
              project("proj-setsuna", "Setsuna", false, "m-local"),
              project("proj-legacy", "Legacy", true, "m-box"),
            ],
            deleted: [],
          },
        },
        ...(legacy
          ? {}
          : {
              prompts: {
                version: 1,
                revisions: {},
                sections: { list: list() },
              },
            }),
      },
    }));
  };
  sync();

  let seq = 10;
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    calls.update((all) => [
      ...all,
      `${target}.${action} ${JSON.stringify(args ?? {})}`,
    ]);
    const data = (args ?? {}) as Record<string, unknown>;
    if (target === "prompts" && action === "create") {
      const slug = String(data.slug ?? "");
      if (list().some((item) => item.slug === slug)) {
        throw new WireError("server", `Conflict /${slug}`, {
          code: "prompt_slug_conflict",
          params: { slug },
        });
      }
      const created: PromptShortcutView = {
        id: `prm-${++seq}`,
        name: String(data.name ?? ""),
        slug,
        description: (data.description as string | null | undefined) ?? null,
        prompt: String(data.prompt ?? ""),
        projectId: (data.projectId as string | null | undefined) ?? null,
        machineId: (data.machineId as string | null | undefined) ?? null,
        runtime: (data.runtime as string | null | undefined) ?? null,
        createdAt: seq,
        updatedAt: seq,
      };
      list.update((all) => [...all, created]);
      sync();
      return { prompt: created } as T;
    }
    if (target === "prompts" && action === "update") {
      const id = String(data.id ?? "");
      const slug = String(data.slug ?? "");
      if (list().some((item) => item.slug === slug && item.id !== id)) {
        throw new WireError("server", `Conflict /${slug}`, {
          code: "prompt_slug_conflict",
          params: { slug },
        });
      }
      let updated: PromptShortcutView | undefined;
      list.update((all) =>
        all.map((item) => {
          if (item.id !== id) return item;
          updated = {
            ...item,
            ...(data as Partial<PromptShortcutView>),
            updatedAt: ++seq,
          };
          return updated;
        }),
      );
      sync();
      return { prompt: updated } as T;
    }
    if (target === "prompts" && action === "delete") {
      list.update((all) =>
        all.filter((item) => item.id !== String(data.id ?? "")),
      );
      sync();
      return { deleted: true } as T;
    }
    return undefined as T;
  };

  const width = windowSize().width;
  const layout = (): Layout =>
    width < 600 ? "phone" : width < 1200 ? "tablet" : "desktop";

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View style={{ flex: 1 }}>
          <Settings
            initial={legacy ? "Chats" : "Prompts"}
            layout={layout()}
            theme="light"
            chatWidth="standard"
            chatRail
            paletteId="default"
            onTheme={noop}
            onPalette={noop}
            onChatWidth={noop}
            onChatRail={noop}
            onFonts={noop}
            onTask={noop}
            onClose={noop}
          />
          <Text>{`Calls: ${calls().join(" | ")}`}</Text>
        </View>
        <NotificationHost />
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
