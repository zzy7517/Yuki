import type { QuickMessageView } from "@yuki/client-contracts";
import { WireError } from "@yuki/client-contracts/wire";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import type { Layout } from "../../src/components";
import { Palette, palette, Screen } from "../../src/components";
import { QuickMessagesSettings } from "../../src/pages/settings/quick-messages";
import { createHost, Host } from "../../src/services/host";

const INITIAL: QuickMessageView[] = [
  {
    id: "qm-1",
    title: "Code review",
    content: "Please review this diff for edge cases and missing tests.",
    position: 0,
    createdAt: 1000,
    updatedAt: 1000,
  },
  {
    id: "qm-2",
    title: "Summarize status",
    content: "Summarize progress, risks, and next steps in 3 bullets.",
    position: 1,
    createdAt: 2000,
    updatedAt: 2000,
  },
];

function Fixture() {
  const mode = UrlScheme.url()?.split("/").at(-1) ?? "populated";
  const host = createHost();
  const calls = signal<string[]>([]);
  const items = signal<QuickMessageView[]>(
    mode === "empty" || mode === "old" ? [] : [...INITIAL],
  );
  let seq = 3;

  const draw = () => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops:
        mode === "old"
          ? ["conversations.update"]
          : [
              "quickMessages.list",
              "quickMessages.create",
              "quickMessages.update",
              "quickMessages.delete",
              "quickMessages.reorder",
            ],
      targets: {
        ...state.targets,
        quickMessages: {
          version: 1,
          revisions: {},
          sections: { list: items() },
        },
      },
    }));
  };
  draw();

  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    calls.update((log) => [
      ...log,
      `${target}.${action} ${JSON.stringify(args)}`,
    ]);
    if (target === "quickMessages") {
      if (action === "create") {
        const input = args as { title: string; content: string };
        const next: QuickMessageView = {
          id: `qm-${String(seq++)}`,
          title: input.title,
          content: input.content,
          position: items().length,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        items.update((list) => [...list, next]);
        draw();
        return { item: next } as T;
      }
      if (action === "update") {
        const input = args as { id: string; title?: string; content?: string };
        let updated: QuickMessageView | undefined;
        items.update((list) =>
          list.map((entry) => {
            if (entry.id !== input.id) return entry;
            updated = {
              ...entry,
              title: input.title ?? entry.title,
              content: input.content ?? entry.content,
              updatedAt: Date.now(),
            };
            return updated;
          }),
        );
        draw();
        return { item: updated } as T;
      }
      if (action === "delete") {
        if (mode === "delete-fail") {
          throw new WireError("server", "Quick message not found.", {
            code: "not_found",
          });
        }
        const input = args as { id: string };
        items.update((list) =>
          list
            .filter((entry) => entry.id !== input.id)
            .map((entry, position) => ({ ...entry, position })),
        );
        draw();
        return { deleted: true } as T;
      }
      if (action === "reorder") {
        const input = args as { ids: string[] };
        const byId = new Map(items().map((entry) => [entry.id, entry]));
        const next = input.ids
          .map((id, position) => {
            const found = byId.get(id);
            return found ? { ...found, position } : undefined;
          })
          .filter((entry): entry is QuickMessageView => entry !== undefined);
        items.set(next);
        draw();
        return { items: next } as T;
      }
    }
    return {} as T;
  };

  const layout = (): Layout => {
    const width = windowSize().width;
    return width < 600 ? "phone" : width < 1200 ? "tablet" : "desktop";
  };

  return (
    <Palette.Provider value={() => palette("light", "default")}>
      <Screen.Provider value={layout}>
        <Host.Provider value={host}>
          <View style={{ flex: 1 }}>
            <Text testID="calls-log">{`Calls: ${calls().join(" | ")}`}</Text>
            <QuickMessagesSettings layout={layout()} />
          </View>
        </Host.Provider>
      </Screen.Provider>
    </Palette.Provider>
  );
}

mount(Fixture);
