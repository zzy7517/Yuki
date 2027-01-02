import type {
  WorkspaceChangeView,
  WorkspaceDiffView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import { mount, signal, View } from "nsh";
import { expect, test } from "nsh/test";
import {
  createCenterTabsController,
  type WorkspaceChangesTab,
} from "../src/pages/chat/center-tabs-state";
import {
  type ChangeList,
  watchWorkspaceChanges,
} from "../src/pages/chat/workspace-change-loader";
import type { ChangesReview } from "../src/pages/chat/workspace-review-guide";
import { setWorkspaceStatusSnapshot } from "../src/pages/chat/workspace-state";
import { createHost, Host } from "../src/services/host";
import { hostIdentity } from "../src/services/host-storage-key";

function makeChange(path: string, plus = 1, minus = 0): WorkspaceChangeView {
  return {
    path,
    from: null,
    change: "modified",
    staged: false,
    plus,
    minus,
  };
}

function makeStatus(
  overrides: Partial<WorkspaceStatusView> = {},
): WorkspaceStatusView {
  return {
    isGit: true,
    branch: "main",
    headSha: "1111111",
    path: "/work/repo",
    changes: [makeChange("src/a.ts", 2, 1)],
    plus: 2,
    minus: 1,
    truncated: false,
    ...overrides,
  };
}

async function runRevalidationScenario(
  scope: string,
  cachedStatus: WorkspaceStatusView,
  freshStatus: WorkspaceStatusView,
  initialReview: ChangesReview,
): Promise<{ reviewPhase: ChangesReview["phase"]; listing?: ChangeList }> {
  const origin = `http://${scope}.invalid`;
  const target = { taskId: `task-${scope}` };
  const listing = signal<ChangeList | undefined>();
  const diffs = signal<Map<string, WorkspaceDiffView>>(new Map());
  const expandedFolds = signal<Set<string>>(new Set());
  const review = signal<ChangesReview>(initialReview);
  const tab: WorkspaceChangesTab = {
    id: `changes:${scope}`,
    kind: "changes",
    target,
    refreshSeq: 0,
    review,
  };

  const dispose = mount(() => {
    const host = createHost();
    host.address.set({ origin });
    host.state.update((s) => ({
      ...s,
      status: "open",
      ops: ["taskWorkspace.status", "taskWorkspace.diff"],
    }));
    Reflect.set(
      host,
      "call",
      async (_target: string, action: string): Promise<unknown> => {
        await Promise.resolve();
        if (action === "status") {
          return freshStatus;
        }
        return {
          path: "src/a.ts",
          from: null,
          change: "modified",
          plus: 1,
          minus: 0,
          binary: false,
          truncated: false,
          hunks: [],
        } satisfies WorkspaceDiffView;
      },
    );
    setWorkspaceStatusSnapshot(
      host,
      hostIdentity(host.address()),
      target,
      cachedStatus,
    );
    const controller = createCenterTabsController(host, scope);

    function Harness() {
      const loader = watchWorkspaceChanges(
        {
          tab,
          controller,
          active: () => true,
        },
        {
          listing,
          diffs,
          items: () => listing()?.items ?? [],
          collapsed: () => new Set<string>(),
          expandedFolds,
          review: () => review,
          resetFilter: () => {},
        },
      );
      void loader.loadAll(false);
      return <View />;
    }

    return (
      <Host.Provider value={host}>
        <Harness />
      </Host.Provider>
    );
  });

  try {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 35);
    });
    return {
      reviewPhase: review().phase,
      listing: listing(),
    };
  } finally {
    dispose();
  }
}

test("background revalidateStatus marks active review stale when files change", async () => {
  const cached = makeStatus({
    changes: [makeChange("src/a.ts", 2, 1)],
  });
  const fresh = makeStatus({
    changes: [makeChange("src/a.ts", 2, 1), makeChange("src/b.ts", 5, 0)],
    plus: 7,
  });

  const result = await runRevalidationScenario("reval-files", cached, fresh, {
    phase: "running",
    source: { status: cached, diffs: new Map() },
  });

  expect(result.listing?.items.map((item) => item.path)).toEqual([
    "src/a.ts",
    "src/b.ts",
  ]);
  expect(result.reviewPhase).toBe("stale");
});

test("background revalidateStatus marks active review stale when headSha or branch changes with identical file list", async () => {
  const cached = makeStatus({
    branch: "main",
    headSha: "1111111",
    changes: [makeChange("src/a.ts", 2, 1)],
  });
  const fresh = makeStatus({
    branch: "feature/new-head",
    headSha: "2222222",
    changes: [makeChange("src/a.ts", 2, 1)],
  });

  const result = await runRevalidationScenario("reval-head", cached, fresh, {
    phase: "running",
    source: { status: cached, diffs: new Map() },
  });

  expect(result.listing?.status?.headSha).toBe("2222222");
  expect(result.listing?.status?.branch).toBe("feature/new-head");
  expect(result.reviewPhase).toBe("stale");
});
