import type { NativeChildView, StoredTask } from "@eta/client-contracts";
import { signal, View } from "nsh";
import {
  Button,
  colors,
  focusRing,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { hint } from "../../components/controls";
import { canHover } from "../../components/menu";
import { control, space, weight } from "../../components/tokens";
import { corner, Skin } from "../../components/window-style";
import { localizedText as t, uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { MemberStepsLedger } from "./member-steps";
import { changeGoal, goalDetail, type Goal } from "./native-goal";

export type SessionDetailKind = "steps" | "subagents" | "goal";

const trayMaxHeight = 200;

function DetailPill(props: {
  label: string;
  accessibilityLabel?: string;
  tooltip?: string;
  active: boolean;
  onPress: () => void;
}) {
  const c = colors();
  const skin = Skin();
  return (
    <View
      role="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ expanded: props.active }}
      tooltip={props.tooltip ? hint(props.tooltip, c) : undefined}
      onPress={props.onPress}
      hoverStyle={canHover ? { backgroundColor: c().selected } : undefined}
      focusVisibleStyle={focusRing(c())}
      style={{
        ...row,
        height: space[20],
        paddingHorizontal: space[8],
        borderRadius: corner(skin(), "sm"),
        borderWidth: props.active ? 1 : 0,
        borderColor: props.active ? c().strong : "transparent",
        backgroundColor: props.active ? c().selected : "transparent",
        flexShrink: 0,
        cursor: "pointer",
      }}
    >
      <Label
        variant="caption"
        tone={props.active ? "ink" : "muted"}
        weight={props.active ? weight.medium : weight.regular}
        lines={1}
      >
        {props.label}
      </Label>
    </View>
  );
}

/**
 * Compact active-session pills (steps, subagents, native goal) rendered inside the
 * composer status bar only when the active session actually has those details.
 */
export function ComposerSessionPills(props: {
  sessionId: string | undefined;
  active: SessionDetailKind | null;
  narrow: boolean;
  onToggle: (kind: SessionDetailKind) => void;
}) {
  const host = useHost();
  const target = () =>
    props.sessionId ? `sessions.${props.sessionId}` : undefined;
  follow(target);
  const steps = () =>
    target() ? host.list<StoredTask>(target()!, "tasks") : [];
  const completedSteps = () =>
    steps().filter((step) => step.status === "completed").length;
  const children = () =>
    target()
      ? (host.section<NativeChildView[]>(target()!, "nativeChildren") ?? [])
      : [];
  const runningChildren = () =>
    children().filter((child) => child.status === "running").length;
  const goal = () =>
    target() ? host.section<Goal | null>(target()!, "nativeGoal") : undefined;

  const subagentsLabel = () =>
    runningChildren() > 0 && !props.narrow
      ? uiText("composerSubagentsRunningPill", {
          count: children().length,
          running: runningChildren(),
        })
      : uiText("composerSubagentsPill", { count: children().length });

  return (
    <>
      <If when={steps().length > 0}>
        <DetailPill
          label={uiText("stepCount", {
            completed: completedSteps(),
            total: steps().length,
          })}
          active={props.active === "steps"}
          onPress={() => props.onToggle("steps")}
        />
      </If>
      <If when={children().length > 0}>
        <DetailPill
          label={subagentsLabel()}
          active={props.active === "subagents"}
          onPress={() => props.onToggle("subagents")}
        />
      </If>
      <If when={goal()}>
        {(current) => (
          <DetailPill
            label={uiText("composerGoalPill")}
            tooltip={uiText("nativeGoal", { objective: current().objective })}
            active={props.active === "goal"}
            onPress={() => props.onToggle("goal")}
          />
        )}
      </If>
    </>
  );
}

/**
 * Expandable tray sitting directly above the composer card when the user inspects
 * the active session's steps ledger, spawned subagents, or native goal controls.
 */
export function ComposerSessionTray(props: {
  sessionId: string | undefined;
  kind: SessionDetailKind | null;
  archived: boolean;
  onClose: () => void;
}) {
  const host = useHost();
  const c = colors();
  const skin = Skin();
  const target = () =>
    props.sessionId ? `sessions.${props.sessionId}` : undefined;
  const steps = () =>
    target() ? host.list<StoredTask>(target()!, "tasks") : [];
  const children = () =>
    target()
      ? (host.section<NativeChildView[]>(target()!, "nativeChildren") ?? [])
      : [];
  const goal = () =>
    target() ? host.section<Goal | null>(target()!, "nativeGoal") : undefined;

  const visible = () => {
    if (!props.sessionId || !props.kind) return false;
    if (props.kind === "steps") return steps().length > 0;
    if (props.kind === "subagents") return children().length > 0;
    if (props.kind === "goal") return !!goal();
    return false;
  };

  const nativeStatus = () => ({
    running: t("Running", "运行中"),
    pending: t("Waiting", "等待中"),
    paused: t("Paused", "已暂停"),
    completed: t("Completed", "已完成"),
    failed: t("Failed", "失败"),
    stopped: t("Stopped", "已停止"),
  });

  const goalBusy = signal(false);
  function updateGoal(action: "pause" | "resume" | "clear") {
    const current = goal();
    if (!props.sessionId || !current || goalBusy()) return;
    goalBusy.set(true);
    void host
      .action(() => changeGoal(host, props.sessionId!, current, action))
      .finally(() => goalBusy.set(false));
  }

  return (
    <If when={visible()}>
      <View
        testID={`composer-tray-${props.kind}`}
        style={{
          borderWidth: 1,
          borderColor: c().border,
          borderRadius: corner(skin(), "lg"),
          backgroundColor: c().surface,
          overflow: "hidden",
        }}
      >
        <If when={props.kind === "steps" ? props.sessionId : undefined}>
          {(session) => (
            <SmoothScroll
              style={{ maxHeight: trayMaxHeight }}
              scrollbar={false}
            >
              <MemberStepsLedger session={session()} />
            </SmoothScroll>
          )}
        </If>
        <If when={props.kind === "subagents"}>
          <SmoothScroll style={{ maxHeight: trayMaxHeight }} scrollbar={false}>
            <View style={{ padding: space[12], gap: space[8] }}>
              <Each of={children()} key={(item) => item.id}>
                {(item) => (
                  <View style={{ gap: space[2] }}>
                    <Label variant="small" weight={weight.medium}>
                      {item().name}
                    </Label>
                    <Label variant="caption" tone="muted">
                      {[
                        nativeStatus()[item().status],
                        item().background ? t("Background", "后台") : "",
                        item().model,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </Label>
                    <If when={item().summary}>
                      {(summary) => (
                        <Label variant="caption">{summary()}</Label>
                      )}
                    </If>
                    <If when={item().output}>
                      {(output) => (
                        <View selectable>
                          <Label variant="caption">{output()}</Label>
                        </View>
                      )}
                    </If>
                  </View>
                )}
              </Each>
            </View>
          </SmoothScroll>
        </If>
        <If when={props.kind === "goal" ? goal() : undefined}>
          {(current) => (
            <View style={{ padding: space[12], gap: space[4] }}>
              <Label variant="small" weight={weight.medium}>
                {uiText("nativeGoal", { objective: current().objective })}
              </Label>
              <Label variant="caption" tone="muted">
                {goalDetail(current())}
              </Label>
              <If when={!props.archived}>
                <View style={{ ...row, gap: space[4], flexWrap: "wrap" }}>
                  <If
                    when={
                      host.can("sessions.setGoal") &&
                      ["paused", "active"].includes(current().status)
                    }
                  >
                    <Button
                      label={uiText(
                        current().status === "paused" ? "resume" : "pause",
                      )}
                      size={control.sm}
                      tone="ghost"
                      disabled={goalBusy()}
                      onPress={() =>
                        updateGoal(
                          current().status === "paused" ? "resume" : "pause",
                        )
                      }
                    />
                  </If>
                  <If when={host.can("sessions.clearGoal")}>
                    <Button
                      label={uiText("clearGoal")}
                      size={control.sm}
                      tone="ghost"
                      disabled={goalBusy()}
                      onPress={() => updateGoal("clear")}
                    />
                  </If>
                </View>
              </If>
            </View>
          )}
        </If>
      </View>
    </If>
  );
}
