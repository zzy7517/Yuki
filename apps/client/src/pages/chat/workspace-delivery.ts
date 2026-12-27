import type {
  WorkspaceDeliveryAction,
  WorkspaceDeliveryRequest,
  WorkspaceDeliveryTarget,
  WorkspaceDeliveryView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import { cleanup, computed, effect, lifecycle, signal } from "nsh";
import { showToast } from "../../components/toast";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import { requestSequence } from "./workspace-requests";
import type { WorkspaceState } from "./workspace-state";

const pollMs = 30_000;
const cooldownMs = 10_000;
const debounceMs = 150;
const timeoutMs = 35_000;

export function actionLabel(
  action: WorkspaceDeliveryAction,
  dirty: boolean,
): string {
  const labels = {
    create: "deliveryCreate",
    draft: "deliveryDraft",
    push: dirty ? "deliveryCommitPush" : "deliveryPush",
    start: "deliverySetup",
    pause: "deliveryPause",
    fix: "deliveryFix",
    resolve: "deliveryResolve",
  } as const;
  return uiText(labels[action]);
}

const phases = {
  checking: "deliveryChecking",
  notifying: "deliveryNotifying",
  creating: "deliveryCreating",
  pushing: "deliveryPushing",
  fixing: "deliveryFixing",
  resolving: "deliveryResolving",
  merging: "deliveryMerging",
  ready: "deliveryReady",
  paused: "deliveryPaused",
  merged: "workspacePrMerged",
  closed: "workspacePrClosed",
} as const;

const reasons = {
  changed: "deliveryChanged",
  failed: "deliveryFailed",
  limit: "deliveryLimit",
  approval: "deliveryApproval",
  noProgress: "deliveryNoProgress",
  dirty: "deliveryDirty",
  unavailable: "workspacePrUnavailable",
  conflict: "workspacePrConflicting",
  ci: "deliveryCi",
  draft: "workspacePrDraft",
} as const;

export function deliveryStatus(
  view: WorkspaceDeliveryView | null | undefined,
): string {
  if (!view) {
    return "";
  }
  const phase = view.phase && phases[view.phase];
  const reason = view.reason && reasons[view.reason];
  return [
    phase ? uiText(phase) : undefined,
    view.attempt !== undefined
      ? uiText("deliveryAttempt", { count: view.attempt })
      : undefined,
    reason ? uiText(reason) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

export type DeliveryCommand = Omit<
  WorkspaceDeliveryRequest,
  keyof WorkspaceDeliveryTarget
>;

export interface Delivery {
  /** Undefined until inspected, null on a failed lookup. */
  view: () => WorkspaceDeliveryView | null | undefined;
  actions: () => WorkspaceDeliveryAction[];
  busy: () => boolean;
  request: (command?: DeliveryCommand) => Promise<void>;
}

/** One instance per host, checkout, branch and HEAD, keyed by ComposerGitBar. */
export function createDelivery(
  target: WorkspaceDeliveryTarget,
  workspace: WorkspaceState,
): Delivery {
  const host = useHost();
  const requests = requestSequence();
  cleanup(requests.invalidate);
  const pending = signal<"read" | "write">();
  const last = signal<{
    status: WorkspaceStatusView | undefined;
    view: WorkspaceDeliveryView | null;
    at: number;
  }>();
  const view = computed(() => last()?.view);
  const busy = computed(() => pending() === "write");
  const actions = computed(() => {
    const current = view();
    return current?.token !== undefined &&
      host.can("taskWorkspace.requestDelivery") &&
      host.status() === "open"
      ? current.actions
      : [];
  });

  // Workspace status already refreshes after edits, tool steps and reconnects.
  // An unchanged checkout needs a timer only while the host is delivering.
  effect(() => {
    if (lifecycle() !== "active" || pending() !== undefined) {
      return;
    }
    const previous = last();
    const current =
      previous !== undefined && previous.status === workspace.status();
    if (current && previous.view?.actions.includes("pause") !== true) {
      return;
    }
    const delay = current
      ? pollMs
      : Math.max(debounceMs, (previous?.at ?? 0) + cooldownMs - Date.now());
    const timer = setTimeout(() => void request(), delay);
    cleanup(() => {
      clearTimeout(timer);
    });
  });

  async function request(command?: DeliveryCommand): Promise<void> {
    if (busy() || host.status() !== "open" || lifecycle() !== "active") {
      return;
    }
    if (
      command &&
      (command.token !== view()?.token || !actions().includes(command.action))
    ) {
      return;
    }
    const id = requests.begin();
    const status = workspace.status();
    pending.set(command ? "write" : "read");
    try {
      const result = command
        ? await host.call(
            "taskWorkspace",
            "requestDelivery",
            { ...target, ...command },
            { timeoutMs },
          )
        : await host.call("taskWorkspace", "delivery", target, { timeoutMs });
      if (!requests.isCurrent(id)) {
        return;
      }
      if (result.pr || result.token !== undefined) {
        workspace.rememberPullRequest(target.branch, result.pr ?? null);
      }
      const paused = command?.action === "pause";
      // A pause receipt has no new authorization. Inspect again before offering actions.
      last.set({
        view: result,
        status: paused ? undefined : status,
        at: paused ? 0 : Date.now(),
      });
      if (paused) {
        showToast({
          title: uiText("deliveryPaused"),
          body: uiText("deliveryPauseScope"),
        });
      }
    } catch (error) {
      if (!requests.isCurrent(id)) {
        return;
      }
      last.set({ view: null, status, at: 0 });
      if (command) {
        showToast({
          title: uiText("deliveryFailed"),
          body: problemText(error),
          tone: "red",
        });
        void workspace.read();
      }
    } finally {
      if (requests.isCurrent(id)) {
        pending.set(undefined);
      }
    }
  }
  return { view, actions, busy, request };
}
