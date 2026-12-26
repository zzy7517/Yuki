import type {
  TaskWorkspacePullRequestDetailsResult,
  WorkspacePullRequestDetails,
  WorkspaceTarget,
} from "@yuki/client-contracts";
import { cleanup, computed, effect, lifecycle, signal, untracked } from "nsh";
import { useHost } from "../../services/host";
import type { WorkspaceState } from "./workspace-state";

const POLL_MS = 60_000;

export function activeReview(pr: WorkspacePullRequestDetails) {
  return pr.state === "open" || pr.state === "draft";
}

/** The dock keys each panel by host and target. Never reuse a snapshot across checkouts. */
export function createWorkspaceChecks(
  target: WorkspaceTarget,
  state: WorkspaceState,
  visible: () => boolean,
) {
  const host = useHost();
  const branch = () => state.status()?.branch ?? "";
  const scope = computed(() =>
    JSON.stringify([state.status()?.path, branch()]),
  );
  const snapshot = signal<WorkspacePullRequestDetails | null | undefined>(
    undefined,
  );
  const busy = signal(false);
  const unavailable = signal(false);
  const failed = computed(
    () => snapshot()?.checks?.filter((one) => one.state === "failed") ?? [],
  );
  const blocked = computed(() => {
    const pr = snapshot();
    return (
      !!pr &&
      activeReview(pr) &&
      (pr.mergeState === "conflicting" || failed().length > 0)
    );
  });
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ready = computed(
    () =>
      visible() && lifecycle() === "active" && host.state().status === "open",
  );
  function stop() {
    ++generation;
    clearTimeout(timer);
    busy.set(false);
  }

  async function read() {
    if (!ready() || busy()) return;
    clearTimeout(timer);
    const id = ++generation;
    busy.set(true);
    const result: TaskWorkspacePullRequestDetailsResult = await host
      .call(
        "taskWorkspace",
        "pullRequestDetails",
        { ...target, branch: branch() },
        { timeoutMs: 30_000 },
      )
      .catch(() => ({ details: null, error: "unavailable" }) as const);
    if (id !== generation) return;
    busy.set(false);
    unavailable.set(!!result.error);
    if (result.error === "branch_changed") {
      snapshot.set(undefined);
      // Only a different branch needs a new status. The scope effect starts its lookup.
      await state.read({ target });
      return;
    }
    if (!result.error) snapshot.set(result.details);
    const pr = snapshot();
    if (pr && activeReview(pr)) timer = setTimeout(() => void read(), POLL_MS);
  }

  let previous: string | undefined;
  effect(() => {
    const key = scope();
    if (key !== previous) {
      previous = key;
      snapshot.set(undefined);
      unavailable.set(false);
    }
    stop();
    if (ready()) untracked(() => void read());
  });
  cleanup(stop);
  return {
    branch,
    snapshot,
    busy,
    unavailable,
    blocked,
    failed,
    offline: () => host.state().status !== "open",
    refresh: () => void read(),
  };
}
