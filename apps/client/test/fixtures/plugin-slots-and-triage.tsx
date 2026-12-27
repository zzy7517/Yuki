import { Palette, Screen, space } from "../../src/ui";
import type {
  CodeReviewFinding,
  CodeReviewReport,
  PluginActionResult,
  PluginActionView,
} from "@yuki/client-contracts";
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
import { NotificationHost } from "../../src/components/notifications";
import {
  PluginActionSlot,
  PluginReportModal,
  ReviewFindingCard,
} from "../../src/plugins";

import { TaskTriageBadges } from "../../src/pages/tasks/priority-badge";
import { createHost, Host } from "../../src/services/host";

function parseMode(): string {
  const raw = UrlScheme.url() ?? "yuki://fixture/enabled";
  return raw.replace(/^yuki:\/\/fixture\//u, "").split("?")[0] || "enabled";
}

function sampleActions(): PluginActionView[] {
  return [
    {
      id: "yuki.code-review:run",
      pluginId: "yuki.code-review",
      label: "Code Review",
      labelKey: "pluginActionCodeReview",
      icon: "search",
      slots: ["task.review_banner", "changes.toolbar", "diff.toolbar"],
      slash: "review",
      palette: true,
      compact: true,
    },
    {
      id: "yuki.diff-explain:run",
      pluginId: "yuki.diff-explain",
      label: "Explain Diff",
      icon: "book",
      slots: ["changes.toolbar"],
      slash: "explain",
      palette: true,
      compact: true,
    },
    {
      id: "yuki.triage:run",
      pluginId: "yuki.triage",
      label: "Triage",
      icon: "funnel",
      slots: ["inbox.toolbar", "tasks.toolbar"],
      slash: "triage",
      palette: true,
      compact: true,
    },
  ];
}

function Fixture() {
  const mode = parseMode();
  const host = createHost();
  const calls = signal<string[]>([]);
  const findingSelected = signal(false);
  const findingDismissed = signal(false);
  const c = () => palette(colorScheme());

  const isLegacy = mode === "legacy";
  const isDisabled = mode === "disabled";

  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: isLegacy
      ? ["tasks.list", "inbox.markRead"]
      : [
          "plugins.list",
          "plugins.setEnabled",
          "plugins.invokeAction",
          "plugins.runSlash",
        ],
    targets: {
      ...state.targets,
      ...(isLegacy
        ? {}
        : {
            plugins: {
              version: 1,
              revisions: {},
              sections: {
                list: [],
                actions: isDisabled ? [] : sampleActions(),
              },
            },
          }),
    },
  }));

  host.call = (async (target: string, action: string, args: unknown) => {
    calls.update((list) => [
      ...list,
      `${target}.${action} ${JSON.stringify(args)}`,
    ]);
    if (target === "plugins" && action === "invokeAction") {
      const report: CodeReviewReport = {
        id: "cr-1",
        taskId: "t-1",
        directoryId: "dir-1",
        baseRef: "origin/main",
        headSha: "abc123456789",
        reviewerLabel: "Reviewer",
        reviewerModel: "codex",
        summary: "Found 1 standard violation in src/index.ts.",
        standardsUsed: ["docs/code-standards.md"],
        findings: [
          {
            id: "f-1",
            reportId: "cr-1",
            filePath: "src/index.ts",
            lineStart: 12,
            lineEnd: 14,
            side: "new",
            severity: "high",
            category: "standards",
            title: "Avoid explicit any",
            body: "Use strict type instead of any.",
            suggestion: "Replace with `unknown`.",
            ruleRef: "docs/code-standards.md",
            status: "open",
            createdAt: Date.now(),
          },
        ],
        cached: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const result: PluginActionResult = {
        ok: true,
        kind: "diff_annotations",
        title: "Code Review · #1",
        summary: report.summary,
        data: report,
        uiHint: "show_review",
      };
      return result as never;
    }
    return {} as never;
  }) as typeof host.call;

  const sampleFinding: CodeReviewFinding = {
    id: "f-1",
    reportId: "r-1",
    filePath: "src/index.ts",
    lineStart: 12,
    lineEnd: 14,
    side: "new",
    severity: "high",
    category: "standards",
    title: "Avoid explicit any",
    body: "Use strict type instead of any.",
    suggestion: "Replace with `unknown`.",
    ruleRef: "docs/code-standards.md",
    status: "open",
    createdAt: Date.now(),
  };

  const layout = () => {
    const w = windowSize().width;
    return w < 600 ? "phone" : w < 1000 ? "tablet" : "desktop";
  };

  return (
    <Host.Provider value={host}>
      <Palette.Provider value={c}>
        <Screen.Provider value={layout}>
          <View
            style={{
              flex: 1,
              padding: space[16],
              gap: space[12],
              backgroundColor: c().canvas,
            }}
          >
            <PluginActionSlot
              slot="task.review_banner"
              compact={layout() === "phone"}
              context={() => ({ taskId: "t-1" })}
            />
            <PluginActionSlot
              slot="inbox.toolbar"
              compact={layout() === "phone"}
              context={() => ({})}
            />
            <TaskTriageBadges
              pinned
              downstreamBlockCount={2}
              nextAction="review"
            />
            <If when={!findingDismissed()}>
              <ReviewFindingCard
                finding={sampleFinding}
                selected={findingSelected()}
                onToggle={() => {
                  findingSelected.set(!findingSelected());
                }}
                onDismiss={() => {
                  findingDismissed.set(true);
                }}
              />
            </If>
            <PluginReportModal phone={layout() === "phone"} />
            <Text testID="calls-log">{calls().join("\n")}</Text>
            <NotificationHost />
          </View>
        </Screen.Provider>
      </Palette.Provider>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
