import { Palette, Screen, type Layout } from "../../src/ui";
import type { GenerativeUiDiffRefResult } from "@yuki/client-contracts";
import {
  colorScheme,
  mount,
  Scroll,
  signal,
  Text,
  View,
  windowSize,
} from "nsh";
import { palette } from "../../src/components";
import { NotificationHost } from "../../src/components/notifications";
import { TimelineRowVisibility } from "../../src/pages/chat/timeline-visibility";
import { Widget } from "../../src/pages/chat/widgets/widget";
import { OpenUiView } from "../../src/plugins";
import { createHost, Host } from "../../src/services/host";

const SAMPLE_CODE = [
  "$showExtra = false",
  'root = Walkthrough("Fix concurrent publish race", "Serialized per-artifact writes and guarded reconnect.", [sec1, sec2, checks, actions, stats], "Low Risk", "success")',
  'stats = Section("Review totals", [Metric("Files changed", 2, "+1", "success"), Table(["Name", "Lines"], [["store.ts", 7], ["index.ts", 0]], "Changes per file")])',
  'sec1 = Section("1. Store write lock", [h1], "Prevents concurrent temp file overwrites.")',
  String.raw`h1 = DiffHunk("apps/host/src/artifacts/store.ts", "@@ -142,3 +142,5 @@\n const tmp = stagingPath(id);\n-await rename(tmp, dest);\n+await withLock(id, async () => {\n+  await rename(tmp, dest);\n+});", [a1], 142, "Serialized rename")`,
  'a1 = Annotation(143, "Why changed", "Parallel publishes for the same artifactId previously raced on rename.", "warning")',
  'sec2 = Section("2. Live workspace hunk", [h2], "Fetched directly from host workspace.")',
  'h2 = DiffRef("apps/client/src/services/artifacts.ts", [a2], 0, "Reconnect version guard")',
  'a2 = Annotation(88, "Invariant", "Ignore deleted check until active subscription version > 0.", "info")',
  'checks = Checklist(["Add concurrency unit test", "Verify SSH relay export"], "Follow-ups", "Send follow-ups")',
  'actions = ActionBar([Button($showExtra ? "Hide extra note" : "Show extra note", @Toggle($showExtra), "ghost"), Button("Open store.ts", @OpenDiff("apps/host/src/artifacts/store.ts", 143), "default"), Button("Draft test request", @ToAssistant("Please add a concurrency test for store.ts"), "primary")])',
].join("\n");

const OFFSCREEN_CODE = [
  'root = Walkthrough("Offscreen Walkthrough", null, [h1])',
  'h1 = DiffRef("apps/client/src/services/offscreen.ts", [], 0, "Deferred hunk")',
].join("\n");

function FixtureApp() {
  const events = signal<string[]>([]);
  const log = (entry: string) => {
    events.update((prev) => [...prev, entry]);
  };
  const c = () => palette(colorScheme());
  const mountRev = signal(0);
  const offscreenNear = signal(false);

  const diffReply: GenerativeUiDiffRefResult = {
    file: "apps/client/src/services/artifacts.ts",
    branch: "yuki/task-380",
    baseRef: "main",
    headSha: "abc1234",
    binary: false,
    truncated: false,
    plus: 2,
    minus: 1,
    hunks: [
      {
        oldStart: 87,
        oldLines: 2,
        newStart: 87,
        newLines: 3,
        heading: "export function isArtifactDeleted()",
        lines: [
          {
            kind: "context",
            text: "export function isArtifactDeleted(v: number) {",
          },
          { kind: "del", text: "  return !list.has(id);" },
          { kind: "add", text: "  if (v === 0) return false;" },
          { kind: "add", text: "  return !list.has(id);" },
        ],
      },
    ],
  };

  const host = createHost();
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: ["generativeUi.resolveDiff", "artifacts.create"],
  }));
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    log(`call:${target}.${action}:${JSON.stringify(args ?? {})}`);
    if (target === "generativeUi" && action === "resolveDiff") {
      const file = (args as { file?: string } | undefined)?.file;
      if (file === "apps/client/src/services/offscreen.ts") {
        return {
          ...diffReply,
          file,
          hunks: [
            {
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 2,
              heading: "deferred()",
              lines: [
                { kind: "add", text: "export const deferredLoaded = 1;" },
              ],
            },
          ],
        } as T;
      }
      return diffReply as T;
    }
    if (target === "artifacts" && action === "create") {
      return {
        artifact: { id: "art-1", title: "Fix concurrent publish race" },
        version: { version: 1 },
      } as T;
    }
    return {} as T;
  };

  const layout = (): Layout =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";

  return (
    <Host.Provider value={host}>
      <Palette.Provider value={c}>
        <Screen.Provider value={layout}>
          <Scroll
            style={{
              flex: 1,
              backgroundColor: c().canvas,
            }}
          >
            <View style={{ padding: 12, gap: 8 }}>
              <View
                role="button"
                accessibilityLabel="Remount OpenUi"
                onPress={() => {
                  mountRev.update((n) => n + 1);
                }}
              >
                <Text>Remount OpenUi</Text>
              </View>
              <View
                role="button"
                accessibilityLabel="Reveal offscreen row"
                onPress={() => {
                  offscreenNear.set(true);
                }}
              >
                <Text>Reveal offscreen row</Text>
              </View>
              <Each of={[mountRev()]} key={(n) => String(n)}>
                {() => (
                  <OpenUiView
                    value={{
                      id: "block-openui-1",
                      title: "Fix concurrent publish race",
                      code: SAMPLE_CODE,
                      streaming: false,
                    }}
                    conversationId="conv-1"
                    messageId="msg-1"
                    onDraft={(text) => {
                      log(`draft:${text}`);
                    }}
                    onOpenFile={(ref) => {
                      log(`openFile:${ref.path}:${String(ref.line ?? 0)}`);
                    }}
                  />
                )}
              </Each>
              <TimelineRowVisibility.Provider
                value={{
                  isNearViewport: (id) =>
                    id === "msg-offscreen" ? offscreenNear() : true,
                }}
              >
                <OpenUiView
                  value={{
                    id: "block-openui-offscreen",
                    title: "Offscreen Walkthrough",
                    code: OFFSCREEN_CODE,
                    streaming: false,
                  }}
                  conversationId="conv-1"
                  messageId="msg-offscreen"
                  nearViewport={() => offscreenNear()}
                />
                <Widget
                  value={{
                    id: "widget-offscreen",
                    title: "Deferred Chart",
                    code: "<div>Deferred</div>",
                    streaming: false,
                  }}
                  conversationId="conv-1"
                  messageId="msg-offscreen"
                />
              </TimelineRowVisibility.Provider>
              <Text testID="fixture-events">{events().join("\n")}</Text>
              <NotificationHost />
            </View>
          </Scroll>
        </Screen.Provider>
      </Palette.Provider>
    </Host.Provider>
  );
}

mount(() => <FixtureApp />);
