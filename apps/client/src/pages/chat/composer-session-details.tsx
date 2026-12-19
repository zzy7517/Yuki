import { signal, View } from "nsh";
import {
  Button,
  colors,
  Icon,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { control, icon, space, weight } from "../../components/tokens";
import { corner, Skin } from "../../components/window-style";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { AgentTree } from "./children";
import { AgentPlan } from "./member-steps";
import { changeGoal, goalDetail } from "./native-goal";
import type { SessionDetails, SessionDetailKind } from "./session-details";
import { TokenBreakdown } from "./token-meter";

const trayMaxHeight = 200;
const usageMaxHeight = 272;
const icons = {
  steps: "tasks",
  subagents: "gitBranch",
  goal: "context",
  usage: "database",
} as const;

export function ComposerSessionPills(props: {
  details: SessionDetails;
  active: SessionDetailKind | null;
  narrow: boolean;
  onToggle: (kind: SessionDetailKind) => void;
}) {
  const kinds = ["steps", "subagents", "goal"] as const;
  return (
    <>
      {kinds.map((kind) => (
        <If when={props.details.available(kind)}>
          <Button
            label={props.details.title(kind, props.narrow)}
            icon={icons[kind]}
            iconSize={icon.sm}
            tone="ghost"
            size={control.sm}
            labelVariant="caption"
            labelTone={props.active === kind ? "ink" : "muted"}
            hoverTone="ink"
            selected={props.active === kind}
            expanded={props.active === kind}
            tooltip={
              kind === "goal"
                ? uiText("nativeGoal", {
                    objective: props.details.goal()?.objective ?? "",
                  })
                : undefined
            }
            onPress={() => props.onToggle(kind)}
          />
        </If>
      ))}
    </>
  );
}

export function ComposerSessionTray(props: {
  details: SessionDetails;
  kind: SessionDetailKind | null;
  archived: boolean;
  onClose: () => void;
}) {
  const host = useHost();
  const c = colors();
  const skin = Skin();
  const details = props.details;
  const goalBusy = signal(false);
  function updateGoal(action: "pause" | "resume" | "clear") {
    const current = details.goal();
    const session = details.session();
    if (!session || !current || goalBusy()) return;
    goalBusy.set(true);
    void host
      .action(() => changeGoal(host, session, current, action))
      .finally(() => goalBusy.set(false));
  }

  return (
    <If
      when={
        props.kind && details.available(props.kind) ? props.kind : undefined
      }
    >
      {(kind) => (
        <View
          testID={`composer-tray-${kind()}`}
          style={{
            borderWidth: 1,
            borderColor: c().border,
            borderRadius: corner(skin(), "lg"),
            backgroundColor: c().surface,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              ...row,
              paddingLeft: space[12],
              paddingRight: space[4],
              gap: space[8],
              minHeight: control.lg,
            }}
          >
            <Icon name={icons[kind()]} size={icon.md} tone="muted" />
            <Label
              variant="small"
              weight={weight.medium}
              lines={1}
              style={{ flex: 1, minWidth: 0 }}
            >
              {details.title(kind())}
            </Label>
            <Button
              label={uiText("close")}
              icon="close"
              iconOnly
              tone="ghost"
              size={control.md}
              labelTone="muted"
              exit
              onPress={props.onClose}
            />
          </View>
          <SmoothScroll
            style={{
              maxHeight: kind() === "usage" ? usageMaxHeight : trayMaxHeight,
            }}
            scrollbar={false}
          >
            <View
              style={{
                paddingHorizontal: space[12],
                paddingTop: space[4],
                paddingBottom: space[12],
              }}
            >
              <If when={kind() === "usage"}>
                <TokenBreakdown details={details} />
              </If>
              <If when={kind() === "steps" ? details.session() : undefined}>
                {(session) => (
                  <AgentPlan
                    session={session()}
                    steps={details.steps()}
                    completed={details.completed()}
                    archived={props.archived}
                  />
                )}
              </If>
              <If when={kind() === "subagents"}>
                <AgentTree nodes={details.children()} />
              </If>
              <If when={props.kind === "goal" ? details.goal() : undefined}>
                {(current) => (
                  <View style={{ gap: space[4] }}>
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
                              current().status === "paused"
                                ? "resume"
                                : "pause",
                            )}
                            size={control.sm}
                            tone="ghost"
                            disabled={goalBusy()}
                            onPress={() =>
                              updateGoal(
                                current().status === "paused"
                                  ? "resume"
                                  : "pause",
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
          </SmoothScroll>
        </View>
      )}
    </If>
  );
}
