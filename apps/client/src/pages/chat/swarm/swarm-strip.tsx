import type {
  SwarmMemberView,
  SwarmSnapshotView,
} from "@yuki/client-contracts";
import { type JSX, View } from "nsh";
import { SwarmMemberDot } from "../../../components/swarm-dot";
import { uiText } from "../../../i18n";
import {
  type ConversationSwarmController,
  swarmDisplayTitle,
  swarmLiveWorkers,
  swarmNeedsYouCounts,
} from "../../../services/swarms";
import {
  border,
  colors,
  control,
  focusRing,
  hoverFade,
  Icon,
  icon,
  Label,
  ProgressRing,
  radius,
  row,
  shadow,
  space,
  StatusDot,
  weight,
} from "../../../ui";
import { chatGutter } from "../../tasks/reading-column";
import { tabularStyle } from "./swarm-shared";

const MAX_STRIP_DOTS = 8;

function primaryActivityText(snapshot: SwarmSnapshotView): string {
  const me = snapshot.me;
  if (me !== null && me !== "") {
    const self = snapshot.members.find(
      (member) =>
        member.name === me &&
        member.state === "working" &&
        member.activity !== null &&
        member.activity.trim() !== "",
    );
    if (self?.activity !== undefined && self.activity !== null) {
      return self.activity.trim();
    }
  }
  const active = snapshot.members.find(
    (member) =>
      member.state === "working" &&
      member.activity !== null &&
      member.activity.trim() !== "",
  );
  return active?.activity?.trim() ?? "";
}

function stripSummaryText(snapshot: SwarmSnapshotView, phone: boolean): string {
  if (snapshot.swarm.done !== null) {
    return uiText("swarmStateDone");
  }
  if (swarmLiveWorkers(snapshot.members).length === 0) {
    if (snapshot.swarm.counts.working > 0) {
      const activity = !phone ? primaryActivityText(snapshot) : "";
      return activity || uiText("swarmStateWorking");
    }
    return uiText("swarmReadyNoWorkers");
  }
  const parts: string[] = [];
  if (snapshot.swarm.counts.working > 0) {
    parts.push(
      uiText("swarmWorkingCount", { count: snapshot.swarm.counts.working }),
    );
  }
  if (snapshot.swarm.counts.waiting > 0) {
    parts.push(
      uiText("swarmWaitingCount", { count: snapshot.swarm.counts.waiting }),
    );
  }
  if (!phone) {
    const activity = primaryActivityText(snapshot);
    if (activity !== "") {
      parts.push(activity);
    }
  }
  return parts.join(" · ");
}

export interface SwarmStripProps {
  swarm: ConversationSwarmController;
  phone: boolean;
}

/**
 * Compact full-width swarm status strip rendered directly above the composer when the open
 * conversation participates in a swarm on a swarm-capable host.
 */
export function SwarmStrip(props: SwarmStripProps): JSX.Element {
  const c = colors();
  const visible = (): SwarmSnapshotView | undefined => {
    if (!props.swarm.enabled()) {
      return undefined;
    }
    return props.swarm.snapshot() ?? undefined;
  };

  return (
    <If when={visible()}>
      {(snapshot) => {
        const liveMembers = (): SwarmMemberView[] =>
          snapshot().members.filter((member) => member.state !== "killed");
        const shownDots = (): SwarmMemberView[] =>
          liveMembers().slice(0, MAX_STRIP_DOTS);
        const overflowCount = (): number =>
          Math.max(0, liveMembers().length - MAX_STRIP_DOTS);
        const workers = (): SwarmMemberView[] =>
          swarmLiveWorkers(snapshot().members);
        const doneWorkers = (): number =>
          workers().filter((worker) => worker.done).length;
        const needsYou = (): { asks: number; blocked: number; total: number } =>
          swarmNeedsYouCounts(snapshot());
        const showNeedsYou = (): boolean =>
          snapshot().swarm.done === null && needsYou().total > 0;
        const summary = (): string => stripSummaryText(snapshot(), props.phone);

        return (
          <View
            style={{
              paddingHorizontal: props.phone ? space[12] : chatGutter,
              paddingBottom: space[8],
              flexShrink: 0,
            }}
          >
            <View
              testID="swarm-strip"
              role="button"
              accessibilityLabel={uiText("swarmOpenPanel")}
              onPress={() => {
                props.swarm.openPanel();
              }}
              focusVisibleStyle={focusRing(c())}
              hoverStyle={{ backgroundColor: c().selectedSoft }}
              style={{
                ...row,
                ...hoverFade(),
                minHeight: props.phone ? control.touch : control.lg,
                paddingHorizontal: space[12],
                paddingVertical: space[4],
                gap: space[8],
                borderWidth: border.hair,
                borderColor: showNeedsYou() ? c().warningLine : c().border,
                borderRadius: radius.lg,
                backgroundColor: c().surface,
                boxShadow: shadow().control,
                cursor: "pointer",
                flexShrink: 0,
              }}
            >
              <View
                testID="swarm-strip-dots"
                style={{ ...row, gap: space[2], flexShrink: 0 }}
              >
                <Each of={shownDots()} key={(member) => member.name}>
                  {(member, index) => (
                    <SwarmMemberDot
                      state={member().state}
                      done={member().done}
                      phaseIndex={index()}
                    />
                  )}
                </Each>
                <If when={overflowCount() > 0}>
                  <Label variant="caption" tone="muted" style={tabularStyle}>
                    {uiText("swarmOverflowMembers", { count: overflowCount() })}
                  </Label>
                </If>
              </View>

              <Label
                variant="small"
                weight={weight.strong}
                tone="ink"
                lines={1}
                style={{ flexShrink: 1, minWidth: 0 }}
              >
                {swarmDisplayTitle(snapshot())}
              </Label>

              <If when={summary() !== ""}>
                <View
                  testID="swarm-strip-activity"
                  style={{ flex: 1, minWidth: 0 }}
                >
                  <Label
                    variant="caption"
                    tone={snapshot().swarm.done !== null ? "green" : "muted"}
                    lines={1}
                  >
                    {summary()}
                  </Label>
                </View>
              </If>

              <If when={summary() === ""}>
                <View style={{ flex: 1, minWidth: 0 }} />
              </If>

              <If when={showNeedsYou()}>
                <View
                  testID="swarm-strip-needs-you"
                  style={{ ...row, gap: space[4], flexShrink: 0 }}
                >
                  <StatusDot color={c().warning} />
                  <Label
                    variant="caption"
                    weight={weight.medium}
                    tone="warningInk"
                    lines={1}
                  >
                    {needsYou().total > 1
                      ? uiText("swarmNeedsYouCount", {
                          count: needsYou().total,
                        })
                      : uiText("swarmNeedsYou")}
                  </Label>
                </View>
              </If>

              <If when={workers().length > 0}>
                <View
                  testID="swarm-strip-progress"
                  style={{ ...row, gap: space[4], flexShrink: 0 }}
                >
                  <ProgressRing
                    size="xs"
                    value={doneWorkers()}
                    max={workers().length}
                    tone={
                      doneWorkers() === workers().length ? "success" : "neutral"
                    }
                  />
                  <Label
                    variant="caption"
                    weight={weight.medium}
                    tone="mutedInk"
                    style={tabularStyle}
                  >
                    {`${String(doneWorkers())}/${String(workers().length)}`}
                  </Label>
                </View>
              </If>

              <Icon name="right" size={icon.sm} tone="muted" />
            </View>
          </View>
        );
      }}
    </If>
  );
}
