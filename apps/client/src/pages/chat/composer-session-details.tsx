import type { EditorHandle } from "../../components/editor/plugin";
import {
  Button,
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
  colors,
  Icon,
  Label,
  row,
  SmoothScroll,
  motion,
  control,
  icon,
  radius,
  popupSurface,
  space,
  weight,
  dialogWidth,
} from "../../ui";
import type { NativeChildView, ViewCore } from "@yuki/client-contracts";
import { computed, effect, signal, View, windowSize, type JSX } from "nsh";

import { uiText } from "../../i18n";
import { followSession, useHost } from "../../services/host";
import { canHover } from "../../ui/pointer";
import { createDismissable } from "../../ui/behaviors";

import { AgentTree } from "./children";
import { effectiveNativeChildStatus } from "../../services/native-child-status";
import { AgentPlan } from "./member-steps";
import { changeGoal, goalDetail } from "./native-goal";
import type {
  SessionDetails,
  SessionDetailKind,
  SessionPillKind,
} from "./session-details";
import { TokenBreakdown, TokenMeter } from "./token-meter";

const trayMaxHeight = 200;
const usageMaxHeight = 272;
const icons = {
  steps: "tasks",
  subagents: "gitBranch",
  goal: "context",
  usage: "database",
} as const;

/** Hovering over usage must not collapse an open steps, subagents or goal tray. */
export function ComposerUsageCard(props: {
  details: SessionDetails;
  editor?: EditorHandle;
  narrow: boolean;
}): JSX.Element {
  const c = colors();
  const open = signal(false);
  const close = (): void => {
    open.set(false);
  };
  effect(() => {
    props.details.agentId();
    props.details.session();
    close();
  });

  function UsageTray(): JSX.Element {
    createDismissable({ onDismiss: close });
    return (
      <ComposerSessionTray
        details={props.details}
        kind="usage"
        floating
        archived={false}
        onClose={close}
      />
    );
  }

  const meter = (): JSX.Element => (
    <TokenMeter
      details={props.details}
      editor={props.editor}
      active={open()}
      narrow={props.narrow}
      onToggle={() => {
        open.set(!open());
      }}
    />
  );
  // Touch has no hover target to watch while closed. Remove the popup immediately
  // so a second tap or a chat switch cannot leave the previous usage tray visible.
  return (
    <If when={canHover || open()} else={meter()}>
      <HoverCard
        open={open()}
        openDelay={motion.menuIn}
        onOpenChange={(next, event) => {
          // TokenMeter handles touch and keyboard activation once.
          if (event.reason !== "triggerPress") {
            open.set(next);
          }
        }}
      >
        <HoverCardTrigger>{meter()}</HoverCardTrigger>
        <HoverCardContent
          side="top"
          sideOffset={space[4]}
          collisionPadding={space[8]}
          style={{
            padding: 0,
            width: Math.min(dialogWidth.md, windowSize().width - space[16]),
            ...popupSurface(c()),
            overflow: "hidden",
          }}
        >
          <UsageTray />
        </HoverCardContent>
      </HoverCard>
    </If>
  );
}

export function ComposerSessionPills(props: {
  details: SessionDetails;
  active: SessionPillKind | null;
  narrow: boolean;
  onToggle: (kind: SessionPillKind) => void;
}): JSX.Element {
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
            onPress={() => {
              props.onToggle(kind);
            }}
          />
        </If>
      ))}
    </>
  );
}

export function ComposerSessionTray(props: {
  details: SessionDetails;
  kind: SessionDetailKind | null;
  floating?: boolean;
  archived: boolean;
  onClose: () => void;
  onOpenSubagent?:
    | ((child: NativeChildView, sessionId: string) => void)
    | undefined;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const details = props.details;
  const goalBusy = signal(false);
  async function updateGoal(
    action: "pause" | "resume" | "clear",
  ): Promise<void> {
    const current = details.goal();
    const session = details.session();
    if (session === undefined || session === "" || !current || goalBusy()) {
      return;
    }
    goalBusy.set(true);
    try {
      await host.action(async () => {
        await changeGoal(host, session, current, action);
      });
    } finally {
      goalBusy.set(false);
    }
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
            ...(props.floating === true
              ? {}
              : {
                  borderWidth: 1,
                  borderColor: c().border,
                  borderRadius: radius.lg,
                  backgroundColor: c().surface,
                }),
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
                <AgentTree
                  nodes={details.children()}
                  onOpen={
                    props.onOpenSubagent && (details.session() ?? "") !== ""
                      ? (child): void => {
                          props.onOpenSubagent!(child, details.session()!);
                          props.onClose();
                        }
                      : undefined
                  }
                />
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
                            onPress={() => {
                              void updateGoal(
                                current().status === "paused"
                                  ? "resume"
                                  : "pause",
                              );
                            }}
                          />
                        </If>
                        <If when={host.can("sessions.clearGoal")}>
                          <Button
                            label={uiText("clearGoal")}
                            size={control.sm}
                            tone="ghost"
                            disabled={goalBusy()}
                            onPress={() => {
                              void updateGoal("clear");
                            }}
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

/**
 * Lightweight subagent history entry shown when a task is read-only (done, cancelled,
 * archived, or backlog) and its Composer is hidden. Never renders inputs or stop controls.
 */
export function ReadOnlySubagentsBar(props: {
  sessionId: () => string | undefined;
  phone: boolean;
  onOpenSubagent?:
    | ((child: NativeChildView, sessionId: string) => void)
    | undefined;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  followSession(props.sessionId);
  const open = signal(false);

  let lastSession: string | undefined;
  effect(() => {
    const id = props.sessionId();
    if (id !== lastSession) {
      open.set(false);
    }
    lastSession = id;
  });

  const children = computed(() => {
    const id = props.sessionId();
    if (id === undefined || id === "") {
      return [];
    }
    const core = host.section<ViewCore>(`sessions.${id}`, "core");
    const parentRunning = core?.running === true;
    const raw =
      host.section<NativeChildView[]>(`sessions.${id}`, "nativeChildren") ?? [];
    return raw.map((child) => {
      const status = effectiveNativeChildStatus(child, parentRunning);
      return status === child.status ? child : { ...child, status };
    });
  });

  const running = computed(
    () => children().filter((child) => child.status === "running").length,
  );

  const title = (): string =>
    running() && !props.phone
      ? uiText("composerSubagentsRunningPill", {
          count: children().length,
          running: running(),
        })
      : uiText("composerSubagentsPill", { count: children().length });

  return (
    <If when={children().length > 0}>
      <View
        testID="readonly-subagents-bar"
        style={{
          flexShrink: 0,
          gap: space[8],
          paddingHorizontal: props.phone ? space[12] : space[16],
          paddingVertical: space[8],
          borderTopWidth: 1,
          borderColor: c().border,
          backgroundColor: c().canvas,
        }}
      >
        <If when={open()}>
          <View
            testID="readonly-subagents-tray"
            style={{
              borderWidth: 1,
              borderColor: c().border,
              borderRadius: radius.lg,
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
              <Icon name="gitBranch" size={icon.md} tone="muted" />
              <Label
                variant="small"
                weight={weight.medium}
                lines={1}
                style={{ flex: 1, minWidth: 0 }}
              >
                {title()}
              </Label>
              <Button
                label={uiText("close")}
                icon="close"
                iconOnly
                tone="ghost"
                size={control.md}
                labelTone="muted"
                exit
                onPress={() => {
                  open.set(false);
                }}
              />
            </View>
            <SmoothScroll
              style={{ maxHeight: trayMaxHeight }}
              scrollbar={false}
            >
              <View
                style={{
                  paddingHorizontal: space[12],
                  paddingTop: space[4],
                  paddingBottom: space[12],
                }}
              >
                <AgentTree
                  nodes={children()}
                  onOpen={
                    props.onOpenSubagent && (props.sessionId() ?? "") !== ""
                      ? (child): void => {
                          props.onOpenSubagent!(child, props.sessionId()!);
                          open.set(false);
                        }
                      : undefined
                  }
                />
              </View>
            </SmoothScroll>
          </View>
        </If>
        <View
          testID="readonly-subagents-pill"
          style={{
            ...row,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Button
            label={title()}
            icon="gitBranch"
            iconSize={icon.sm}
            tone="ghost"
            size={props.phone ? control.touch : control.sm}
            labelVariant="caption"
            labelTone={open() ? "ink" : "muted"}
            hoverTone="ink"
            selected={open()}
            expanded={open()}
            onPress={() => {
              open.set(!open());
            }}
          />
        </View>
      </View>
    </If>
  );
}
