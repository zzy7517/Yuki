import type {
  ConversationUsage,
  NativeChildView,
  StoredTask,
  ViewCore,
} from "@yuki/client-contracts";
import { computed } from "nsh";
import { useContextUsage } from "../../components/context-ring";
import { uiText } from "../../i18n";
import { followSession, useHost } from "../../services/host";
import { effectiveNativeChildStatus } from "../../services/native-child-status";
import type { Goal } from "./native-goal";

export type SessionPillKind = "steps" | "subagents" | "goal";
export type SessionDetailKind = "usage" | SessionPillKind;
export type SessionDetails = ReturnType<typeof useSessionDetails>;

/** The strip and its open tray read the same snapshot and share one session subscription. */
export function useSessionDetails(
  conversationId: string,
  agentId: () => string | undefined,
  session: () => string | undefined,
  showContext: () => boolean = (): true => true,
) {
  const host = useHost();
  const reading = useContextUsage(() =>
    showContext() ? session() : undefined,
  );
  // Keep steps, subagents, and goals subscribed when context display is suppressed.
  followSession(() => (showContext() ? undefined : session()));
  const context = computed(() => {
    if (!showContext()) {
      return undefined;
    }
    const current = reading();
    return current && current.shortLabel !== "N/A" ? current : undefined;
  });
  const usage = computed(() => {
    const current = host.section<ConversationUsage | null>(
      `conversations.${conversationId}`,
      "usage",
    );
    if (!current) {
      return undefined;
    }
    const id = agentId();
    // Older hosts only report totals for the conversation.
    const scoped =
      id !== undefined &&
      id !== "" &&
      current.members?.length !== undefined &&
      Boolean(current.members?.length)
        ? current.members.find((member) => member.agentId === id)
        : current;
    return scoped && (scoped.total > 0 || scoped.requests > 0)
      ? scoped
      : undefined;
  });
  const target = (): string =>
    (session() ?? "") !== "" ? `sessions.${session()}` : "";
  const steps = computed(() =>
    target() ? host.list<StoredTask>(target(), "tasks") : [],
  );
  const completed = computed(
    () => steps().filter((step) => step.status === "completed").length,
  );
  const core = computed(() =>
    target() ? host.section<ViewCore>(target(), "core") : undefined,
  );
  const rawChildren = computed(() =>
    target()
      ? (host.section<NativeChildView[]>(target(), "nativeChildren") ?? [])
      : [],
  );
  const children = computed(() => {
    const parentRunning = core()?.running;
    return rawChildren().map((child) => {
      const status = effectiveNativeChildStatus(child, parentRunning);
      return status === child.status ? child : { ...child, status };
    });
  });
  const running = computed(
    () => children().filter((child) => child.status === "running").length,
  );
  const goal = (): Goal | null | undefined =>
    target() ? host.section<Goal | null>(target(), "nativeGoal") : undefined;
  const title = (kind: SessionDetailKind, narrow = false): string => {
    switch (kind) {
      case "usage":
        return uiText("usageTitle");
      case "steps":
        return uiText("stepCount", {
          completed: completed(),
          total: steps().length,
        });
      case "subagents":
        return running() && !narrow
          ? uiText("composerSubagentsRunningPill", {
              count: children().length,
              running: running(),
            })
          : uiText("composerSubagentsPill", { count: children().length });
      case "goal":
        return uiText("composerGoalPill");
    }
  };
  const available = (kind: SessionDetailKind): boolean => {
    switch (kind) {
      case "usage":
        return Boolean(usage() || context());
      case "steps":
        return steps().length > 0;
      case "subagents":
        return children().length > 0;
      case "goal":
        return Boolean(goal());
    }
  };
  return {
    agentId,
    session,
    showContext,
    context,
    usage,
    steps,
    completed,
    children,
    goal,
    title,
    available,
  };
}
