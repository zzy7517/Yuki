import { Compact, Palette, Screen } from "../../src/ui";
import type {
  WorkspaceFileView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import {
  colorScheme,
  keymap,
  mount,
  signal,
  Storage,
  Text,
  View,
  windowSize,
} from "nsh";
import { palette } from "../../src/components";
import { workspaceNavigation } from "../../src/pages/chat/workspace-links";
import { WorkspacePanel } from "../../src/pages/chat/workspace-panel";
import { createHost, Host } from "../../src/services/host";

/*
 * The workspace panel alone, over a host with a few files on its disk, for the editor a file is
 * shown in (`workspace-editor.test.tsx`).
 *
 * - `src/app.ts`        240 lines of code, writable, ended by a line break
 * - `src/notes.md`      four lines, writable, with no line break at its end
 * - `src/empty.txt`     nothing, writable
 * - `src/locked.txt`    two lines the host will not let be written
 * - `src/huge.txt`      8000 lines, more than the host sends: read-only, and said to be cut
 * - `src/big.ts`        8000 lines of code, as many as the host sends whole: writable
 * - `src/big.txt`       8000 lines of plain words: writable
 * - `src/wide.txt`      three lines, the middle one 600 characters: writable
 *
 * A save is refused with `file_changed` where the file's version is not the one on disk, as the
 * host refuses it. What was asked of the host is on the "Sent:" line. The buttons above the panel
 * name a line of a file, as a link in a chat would; change a file on disk; and close and reopen
 * the panel. Storage `pane` gives the panel that many points at the right of the window, as it is
 * beside a chat on a desktop; without it the panel is the whole window.
 *
 * The Enter a card standing in for the composer takes (`when: "notEditing"`) is bound here too,
 * and said on the "Sent:" line when it runs: it must not run while the file's editor has the
 * focus.
 */

/** A line of `src/app.ts`, as the host has it. */
export const appLine = (at: number) =>
  `export const value${at} = ${at} * 2; // line ${at}`;

/** As many lines as the host previews a file at (`apps/host/src/tasks/workspace-files.ts`). */
export const hugeLines = 8000;

const status: WorkspaceStatusView = {
  isGit: true,
  branch: "main",
  path: "/repo",
  changes: [],
  plus: 0,
  minus: 0,
  truncated: false,
};

/** The files on the host's disk, by path: what `taskWorkspace.file` answers. */
const disk = new Map<string, WorkspaceFileView>();
let version = 0;

/** Writes a file to the disk as the host would have it: a new version, writable unless said. */
function put(
  path: string,
  lines: string[],
  options: {
    writable?: boolean;
    truncated?: boolean;
    finalNewline?: boolean;
  } = {},
) {
  version += 1;
  const file: WorkspaceFileView = {
    path,
    kind: "text",
    lines,
    truncated: options.truncated === true,
    ...(options.writable === false
      ? {}
      : {
          edit: {
            version: `v${version}`,
            finalNewline: options.finalNewline ?? true,
          },
        }),
  };
  disk.set(path, file);
  return file;
}

/** The text of a file as the panel edits it: its lines joined, and a line break at the end iff it has one. */
export function words(file: WorkspaceFileView) {
  return file.lines.join("\n") + (file.edit?.finalNewline === true ? "\n" : "");
}

put(
  "src/app.ts",
  Array.from({ length: 240 }, (_, at) => appLine(at)),
);
put("src/notes.md", ["# Notes", "", "- first", "- second"], {
  finalNewline: false,
});
put("src/empty.txt", [], { finalNewline: false });
put("src/locked.txt", ["sealed line one", "sealed line two"], {
  writable: false,
});
put(
  "src/huge.txt",
  Array.from({ length: hugeLines }, (_, at) => `huge line ${at}`),
  { writable: false, truncated: true },
);
put(
  "src/big.ts",
  Array.from({ length: hugeLines }, (_, at) => appLine(at)),
);
put(
  "src/big.txt",
  Array.from({ length: hugeLines }, (_, at) => `plain line ${at}`),
);
put("src/wide.txt", [
  "before the long line",
  Array.from({ length: 100 }, () => "wide words go on").join(" "),
  "after the long line",
]);

const host = createHost();
host.address.set({ origin: "http://example.invalid" });
host.state.update((state) => ({
  ...state,
  status: "open",
  targets: {
    ...state.targets,
    agents: {
      version: 1,
      revisions: {},
      sections: { list: [{ id: "ada", name: "Ada" }] },
    },
    "tasks.t1": {
      version: 1,
      revisions: {},
      sections: {
        task: {
          id: "t1",
          status: "in_review",
          assigneeAgentId: "ada",
          executionConversationId: "exec",
        },
      },
    },
  },
}));

const sent = signal<string[]>([]);
const say = (what: string) => {
  sent.update((all) => [...all, what]);
};

host.call = (async (
  _target: string,
  action: string,
  args: { path: string; version?: string; text?: string },
) => {
  if (action === "status") {
    return status;
  }
  if (action === "tree") {
    return { files: [...disk.keys()], truncated: false };
  }
  if (action === "file") {
    const file = disk.get(args.path);
    say(`file ${args.path}`);
    if (!file) {
      throw new Error("no such file");
    }
    return file;
  }
  if (action === "save") {
    // The host writes only over the version it last sent, and says so where the file changed.
    const current = disk.get(args.path);
    if (!current?.edit || current.edit.version !== args.version) {
      say(`refused ${args.path}`);
      throw new WireError("server", "file_changed", { code: "file_changed" });
    }
    const text = args.text ?? "";
    put(
      args.path,
      (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n"),
      { finalNewline: text.endsWith("\n") },
    );
    say(`saved ${args.path} ${JSON.stringify(text)}`);
    return disk.get(args.path);
  }
  if (action === "diff") {
    return {
      path: args.path,
      from: null,
      change: "modified",
      binary: false,
      truncated: false,
      plus: 0,
      minus: 0,
      hunks: [],
    };
  }
  return undefined;
}) as typeof host.call;

function Fixture(props: { pane: number }) {
  const navigation = workspaceNavigation();
  const open = signal(true);
  const layout = () =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  keymap.bind(
    "enter",
    () => {
      say("enter taken");
    },
    { when: "notEditing" },
  );
  function workspace() {
    return (
      <WorkspacePanel
        target={{ taskId: "t1" }}
        navigation={navigation}
        select={() => {}}
      />
    );
  }
  function action(label: string, onPress: () => void) {
    return (
      <View
        role="button"
        accessibilityLabel={label}
        onPress={onPress}
        style={{ padding: 4 }}
      >
        <Text>{label}</Text>
      </View>
    );
  }
  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <Palette.Provider value={() => palette(colorScheme())}>
          <Compact>
            <View style={{ flexDirection: "row", height: 40, padding: 4 }}>
              {action("Cite app.ts:200", () => {
                navigation.pending.set({ path: "src/app.ts", line: 200 });
              })}
              {action("Cite app.ts:1", () => {
                navigation.pending.set({ path: "src/app.ts", line: 1 });
              })}
              {action("Change notes.md on disk", () => {
                put("src/notes.md", ["# Notes", "", "- changed by the agent"], {
                  finalNewline: false,
                });
              })}
              {action("Toggle panel", () => {
                open.set(!open());
              })}
              <Text testID="sent">{`Sent: ${sent().join(", ")}`}</Text>
            </View>
            <If when={open()}>
              <If
                when={props.pane > 0}
                else={<View style={{ flex: 1 }}>{workspace()}</View>}
              >
                <View style={{ flexDirection: "row", flex: 1 }}>
                  <View style={{ flex: 1 }} />
                  <View style={{ width: props.pane }}>{workspace()}</View>
                </View>
              </If>
            </If>
          </Compact>
        </Palette.Provider>
      </Screen.Provider>
    </Host.Provider>
  );
}

void Storage.getItem("pane").then((pane) =>
  mount(() => <Fixture pane={Number(pane) || 0} />),
);
