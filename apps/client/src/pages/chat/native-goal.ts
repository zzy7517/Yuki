import { localizedText as t, uiText } from "../../i18n";
import type { useHost } from "../../services/host";

type Host = ReturnType<typeof useHost>;
export interface Goal {
  objective: string;
  status: string;
  tokenBudget?: number | null;
}

export function goalDetail(goal: Goal): string {
  const statuses: Record<string, string> = {
    active: t("Active", "进行中"),
    paused: uiText("paused"),
    blocked: t("Blocked", "受阻"),
    usageLimited: t("Usage limited", "用量受限"),
    budgetLimited: t("Budget reached", "预算耗尽"),
    complete: t("Complete", "已完成"),
  };
  return [
    statuses[goal.status] ?? goal.status,
    goal.tokenBudget !== undefined &&
    goal.tokenBudget !== null &&
    Boolean(goal.tokenBudget)
      ? uiText("goalBudgetLine", { count: goal.tokenBudget })
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Both the sidebar controls and /goal can change a live goal during a turn. */
export async function changeGoal(
  host: Host,
  session: string,
  current: Goal,
  action: "pause" | "resume" | "clear",
): Promise<string> {
  if (action === "clear") {
    const result = await host.call("sessions", "clearGoal", { session });
    if (result.cleared) {
      return t("Goal cleared", "目标已清除");
    }
  } else {
    const result = await host.call("sessions", "setGoal", {
      session,
      objective: current.objective,
      status: action === "pause" ? "paused" : "active",
      ...(current.tokenBudget !== undefined &&
      current.tokenBudget !== null &&
      Boolean(current.tokenBudget)
        ? { tokenBudget: current.tokenBudget }
        : {}),
    });
    if (result.set) {
      return action === "pause"
        ? t("Goal paused", "目标已暂停")
        : t("Goal resumed", "目标已恢复");
    }
  }
  throw new Error(t("Could not update goal", "未能更新目标"));
}
