import { mount, signal, Text, View } from "nsh";
import {
  createWorkspaceState,
  hasWorkspaceDrafts,
} from "../../src/pages/chat/workspace-state";
import { createHost, Host } from "../../src/services/host";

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
let onDiff: (() => void) | undefined;
let finishSave: (() => void) | undefined;
let failStatus = false;
const sent = signal(0);
host.call = (async (
  _target: string,
  action: string,
  args: { path: string; text?: string },
) => {
  if (action === "status") {
    if (failStatus) {
      throw new Error("offline");
    }
    return { path: "/repo", isGit: true, changes: [] };
  }
  if (action === "send") {
    sent.update((n) => n + 1);
    return {};
  }
  if (action === "diff") {
    onDiff?.();
  }
  if (action === "file") {
    if (args.path === "note.md") {
      return {
        path: "note.md",
        lines: ["original"],
        truncated: false,
        binary: false,
        edit: { version: "v1", finalNewline: false },
      };
    }
    throw new Error("offline");
  }
  if (action === "save") {
    await new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    return {
      path: args.path,
      lines: [args.text ?? ""],
      truncated: false,
      binary: false,
      edit: { version: "v2", finalNewline: false },
    };
  }
  return {
    path: args.path,
    from: null,
    change: "modified",
    binary: false,
    truncated: false,
    plus: 1,
    minus: 0,
    hunks: [
      {
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: 1,
        heading: "",
        lines: [{ kind: "add", text: "added" }],
      },
    ],
  };
}) as typeof host.call;

function Drafts() {
  const state = createWorkspaceState({ taskId: "t1" });
  const result = signal("ready");
  async function select(index: number) {
    await state.showDiff(String(index), null);
    state.pickDiffLine({ hunk: 0, row: 0, side: "auto" });
  }
  async function fill() {
    await select(1);
    state.setAnnotationFeedback("feedback");
    await select(2);
    state.setAnnotationPreview("custom");
    for (let index = 3; index <= 27; index++) {
      await select(index);
    }
    await state.showDiff("1", null);
    const feedback = state.annotation()?.feedback;
    await state.showDiff("2", null);
    result.set(`retained:${feedback}:${state.annotation()?.customPreview}`);
  }
  async function race() {
    onDiff = () => {
      onDiff = undefined;
      void state.read();
    };
    await state.sendAnnotation();
    result.set("checked");
  }
  async function saveAfterBack() {
    await state.read();
    await state.edit("note.md");
    state.update("changed");
    const saving = state.save();
    await Promise.resolve();
    state.back();
    failStatus = true;
    finishSave?.();
    await saving;
    failStatus = false;
    result.set("saved-after-back");
  }
  function action(label: string, onPress: () => void) {
    return (
      <View role="button" accessibilityLabel={label} onPress={onPress}>
        <Text>{label}</Text>
      </View>
    );
  }
  return (
    <View>
      <Text>{() => (hasWorkspaceDrafts(host) ? "blocked" : "clear")}</Text>
      <Text>{() => `drafts:${state.drafts().join(",")}`}</Text>
      <Text>{result}</Text>
      <Text>{() => (state.annotation() ? "selected" : "none")}</Text>
      <Text>{() => `sent:${sent()}`}</Text>
      {action("Select", () => void select(1))}
      {action("Feedback", () => {
        state.setAnnotationFeedback("feedback");
      })}
      {action("Clear", () => {
        state.setAnnotationFeedback(" ");
      })}
      {action("Preview", () => {
        state.setAnnotationPreview("custom");
      })}
      {action("Reset", state.resetAnnotationPreview)}
      {action("Cancel", state.cancelAnnotation)}
      {action("Fill", () => void fill())}
      {action(
        "File",
        () =>
          void state.edit("1").then(() => {
            result.set("failed");
          }),
      )}
      {action("Race", () => void race())}
      {action("Send", () => void state.sendAnnotation())}
      {action("SaveBack", () => void saveAfterBack())}
    </View>
  );
}
mount(() => (
  <Host.Provider value={host}>
    <Drafts />
  </Host.Provider>
));
