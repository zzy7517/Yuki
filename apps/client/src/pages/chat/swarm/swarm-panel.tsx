import { type JSX, View, windowSize } from "nsh";
import { uiText } from "../../../i18n";
import {
  type ConversationSwarmController,
  swarmDisplayTitle,
  swarmLiveWorkers,
  type SwarmPanelTab,
} from "../../../services/swarms";
import { clock } from "../../../services/time-format";
import {
  CloseButton,
  colors,
  Label,
  Modal,
  row,
  space,
  Tabs,
  weight,
} from "../../../ui";
import { SwarmBoardTab } from "./swarm-board-tab";
import { SwarmGraphTab } from "./swarm-graph-tab";
import { SwarmMembersTab } from "./swarm-members-tab";
import {
  formatSwarmUsageCompact,
  SwarmOverviewTab,
} from "./swarm-overview-tab";
import { tabularStyle } from "./swarm-shared";

const swarmPanelWidth = 880;
const swarmPanelMaxHeight = 680;
const widePanelBreakpoint = 680;
const PANEL_HEIGHT_RATIO = 0.86;
type SwarmSnapshot = NonNullable<
  ReturnType<ConversationSwarmController["snapshot"]>
>;

function desktopPanelWidth(viewportWidth: number): number {
  return Math.min(swarmPanelWidth, Math.max(0, viewportWidth - space[32]));
}

function desktopPanelHeight(viewportHeight: number): number {
  return Math.min(
    swarmPanelMaxHeight,
    Math.floor(viewportHeight * PANEL_HEIGHT_RATIO),
  );
}

function phonePanelHeight(viewportHeight: number): number {
  return Math.max(0, viewportHeight - space[48]);
}

function panelMetaLine(snapshot: SwarmSnapshot): string {
  const workerCount = swarmLiveWorkers(snapshot.members).length;
  const parts: string[] = [
    workerCount === 1
      ? uiText("swarmWorkerOne")
      : uiText("swarmWorkersCount", { count: workerCount }),
    snapshot.total === 1
      ? uiText("swarmPostOne")
      : uiText("swarmPostsCount", { count: snapshot.total }),
    uiText("swarmSince", { time: clock(snapshot.swarm.createdAt) }),
  ];
  const usageSummary = formatSwarmUsageCompact(snapshot.swarm.usage);
  if (usageSummary !== "") {
    parts.push(usageSummary);
  }
  return parts.join(" · ");
}

export interface SwarmPanelProps {
  swarm: ConversationSwarmController;
  phone: boolean;
  onOpenConversation: (id: string) => void;
}

/**
 * 4-tab Swarm Panel (`Overview`, `Board`, `Members`, `Graph`) rendered inside a centered Modal on
 * desktop/tablet or a bottom sheet on phone. All four tabs read one shared `snapshot()` signal.
 */
export function SwarmPanel(props: SwarmPanelProps): JSX.Element {
  const c = colors();

  const openSnapshot = (): SwarmSnapshot | undefined => {
    if (!props.swarm.enabled() || !props.swarm.panelOpen()) {
      return undefined;
    }
    return props.swarm.snapshot() ?? undefined;
  };

  function openMemberChat(conversationId: string): void {
    if (conversationId === "") {
      return;
    }
    props.swarm.closePanel();
    props.onOpenConversation(conversationId);
  }

  return (
    <If when={openSnapshot()}>
      {(snapshot) => {
        const panelWidth = (): number => desktopPanelWidth(windowSize().width);
        const wide = (): boolean =>
          !props.phone && panelWidth() >= widePanelBreakpoint;
        const liveWorkersCount = (): number =>
          swarmLiveWorkers(snapshot().members).length;
        const openAsksCount = (): number => snapshot().swarm.asks.length;

        const tabOptions = (): readonly {
          value: SwarmPanelTab;
          label: string;
          count?: number;
        }[] => [
          { value: "overview", label: uiText("swarmTabOverview") },
          {
            value: "board",
            label: uiText("swarmTabBoard"),
            ...(openAsksCount() > 0 ? { count: openAsksCount() } : {}),
          },
          {
            value: "members",
            label: uiText("swarmTabMembers"),
            count: liveWorkersCount(),
          },
          { value: "graph", label: uiText("swarmTabGraph") },
        ];

        return (
          <Modal
            title={swarmDisplayTitle(snapshot())}
            hideHeader
            phone={props.phone}
            sheet={props.phone}
            overPhoneNavigation
            width={props.phone ? undefined : panelWidth()}
            height={
              props.phone
                ? phonePanelHeight(windowSize().height)
                : desktopPanelHeight(windowSize().height)
            }
            onClose={props.swarm.closePanel}
            panelStyle={{
              padding: 0,
              overflow: "hidden",
              backgroundColor: c().canvas,
            }}
          >
            <View testID="swarm-panel" style={{ flex: 1, minHeight: 0 }}>
              <View
                style={{
                  ...row,
                  alignItems: "center",
                  paddingLeft: props.phone ? space[16] : space[20],
                  paddingRight: space[12],
                  paddingTop: space[16],
                  paddingBottom: space[8],
                  gap: space[12],
                  flexShrink: 0,
                }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                  <Label
                    variant="subtitle"
                    weight={weight.strong}
                    tone="ink"
                    lines={1}
                  >
                    {swarmDisplayTitle(snapshot())}
                  </Label>
                  <Label
                    variant="caption"
                    tone="muted"
                    lines={1}
                    style={tabularStyle}
                  >
                    {panelMetaLine(snapshot())}
                  </Label>
                </View>
                <CloseButton onPress={props.swarm.closePanel} />
              </View>

              <Tabs
                options={tabOptions()}
                value={props.swarm.tab()}
                stretch={props.phone}
                onChange={(next) => {
                  props.swarm.setTab(next);
                }}
              />

              <View style={{ flex: 1, minHeight: 0 }}>
                <If when={props.swarm.tab() === "overview"}>
                  <SwarmOverviewTab
                    snapshot={snapshot}
                    swarm={props.swarm}
                    phone={props.phone}
                    wide={wide()}
                    onOpenConversation={openMemberChat}
                  />
                </If>
                <If when={props.swarm.tab() === "board"}>
                  <SwarmBoardTab
                    snapshot={snapshot}
                    swarm={props.swarm}
                    phone={props.phone}
                    onOpenConversation={openMemberChat}
                  />
                </If>
                <If when={props.swarm.tab() === "members"}>
                  <SwarmMembersTab
                    snapshot={snapshot}
                    swarm={props.swarm}
                    phone={props.phone}
                    wide={wide()}
                    onOpenConversation={openMemberChat}
                  />
                </If>
                <If when={props.swarm.tab() === "graph"}>
                  <SwarmGraphTab
                    snapshot={snapshot}
                    arrivedSeqs={props.swarm.arrivedSeqs}
                    phone={props.phone}
                    onOpenConversation={openMemberChat}
                  />
                </If>
              </View>
            </View>
          </Modal>
        );
      }}
    </If>
  );
}
