import type {
  WorkspaceDeliveryRequest,
  WorkspaceDeliveryStep,
  WorkspaceDeliveryTarget,
  WorkspaceDeliveryView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import { cleanup, computed, effect, lifecycle, signal } from "nsh";
import { showToast } from "../../components/toast";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import type { WorkspaceState } from "./workspace-state";

const pollMs = 30_000;
const cooldownMs = 10_000;
const debounceMs = 150;
const timeoutMs = 35_000;

export function actionLabel(
  { action }: { action: DeliveryCommand["action"] | WorkspaceDeliveryStep },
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
    merge: "deliveryMergePr",
    notify: "deliveryNotify",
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
  const { phase, attempt, reason } = view;
  return [
    phase && uiText(phases[phase]),
    attempt !== undefined && uiText("deliveryAttempt", { count: attempt }),
    reason && uiText(reasons[reason]),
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
  actions: () => DeliveryCommand[];
  valid: (command: DeliveryCommand) => boolean;
  busy: () => boolean;
  request: (command?: DeliveryCommand) => Promise<void>;
}

/** One instance per host, checkout, branch and HEAD, keyed by ComposerGitBar. */
export function createDelivery(
  target: WorkspaceDeliveryTarget,
  workspace: WorkspaceState,
): Delivery {
  const host = useHost();
  // A pause can supersede a poll. Only the currently pending request owns the reply.
  const pending = signal<{ writing: boolean }>();
  cleanup(() => {
    pending.set(undefined);
  });
  const last = signal<{
    status: WorkspaceStatusView | undefined;
    view: WorkspaceDeliveryView | null;
    at: number;
  }>();
  const view = computed(() => last()?.view);
  const busy = computed(() => pending()?.writing === true);
  const actions = computed(() => {
    const current = view();
    if (
      !current ||
      current.token === undefined ||
      !host.can("taskWorkspace.requestDelivery") ||
      host.status() !== "open"
    ) {
      return [];
    }
    const { token } = current;
    return current.actions.map((action) => ({ action, token }));
  });
  const valid = ({ action, token }: DeliveryCommand): boolean =>
    actions().some((item) => token === item.token && action === item.action);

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
    if (command && !valid(command)) {
      return;
    }
    const call = { writing: command !== undefined };
    const status = workspace.status();
    pending.set(call);
    const reply = command
      ? host.call(
          "taskWorkspace",
          "requestDelivery",
          { ...target, ...command },
          { timeoutMs },
        )
      : host.call("taskWorkspace", "delivery", target, { timeoutMs });
    const result = await reply.catch((error: unknown) => ({ error }));
    if (pending() !== call) {
      return;
    }
    pending.set(undefined);
    if ("error" in result) {
      last.set({ view: null, status, at: 0 });
      if (command) {
        showToast({
          title: uiText("deliveryFailed"),
          body: problemText(result.error),
          tone: "red",
        });
        void workspace.read();
      }
      return;
    }
    if (result.pr || result.token !== undefined) {
      workspace.rememberPullRequest(target.branch, result.pr ?? null);
    }
    if (command?.action === "pause") {
      // A pause receipt has no authorization. Inspect again before offering actions.
      last.set({ view: result, status: undefined, at: 0 });
      showToast({
        title: uiText("deliveryPaused"),
        body: uiText("deliveryPauseScope"),
      });
    } else {
      last.set({ view: result, status, at: Date.now() });
    }
  }
  return { view, actions, valid, busy, request };
}
