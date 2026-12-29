import type {
  SwarmEdgeView,
  SwarmMemberState,
  SwarmPostView,
  SwarmSnapshotView,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  createMotion,
  effect,
  Image,
  type JSX,
  reduceMotion,
  signal,
  untracked,
  View,
  type ViewStyle,
} from "nsh";
import { uiText } from "../../../i18n";
import {
  border,
  Button,
  colors,
  control,
  focusRing,
  hoverFade,
  Label,
  opacity,
  radius,
  row,
  space,
  weight,
} from "../../../ui";
import {
  buildSwarmGraphSvg,
  computeEdgesUpTo,
  curveForEdge,
  type GraphCurve,
  type GraphNode,
  layoutSwarmGraph,
  sampleBezierFlight,
  SWARM_GRAPH_DEFAULT_HEIGHT,
  SWARM_GRAPH_DEFAULT_WIDTH,
  type SwarmGraphLayout,
} from "./swarm-graph-layout";
import { SwarmAvatarWithDot, swarmAuthorLabel } from "./swarm-shared";

const flightDotSize = 8;
const flightHaloSize = 16;
const flightHaloHalf = 8;
const flightDurationMs = 900;
const flightCleanupBufferMs = 60;
const replayStepMs = 260;
const graphMinHeight = 320;
const MAX_ACTIVE_FLIGHTS = 12;

interface ActiveFlight {
  id: string;
  curve: GraphCurve;
  toYou: boolean;
}

function nodeDiameter(node: GraphNode): number {
  return node.r + node.r;
}

function SwarmFlightDot(props: { flight: ActiveFlight }): JSX.Element {
  const c = colors();
  const motionDriver = createMotion();
  const color = (): string => (props.flight.toYou ? c().warning : c().blue);

  effect(() => {
    if (reduceMotion()) {
      return;
    }
    const frames = sampleBezierFlight(props.flight.curve);
    const shiftedX = frames.translateX.map((x) => x - flightHaloHalf);
    const shiftedY = frames.translateY.map((y) => y - flightHaloHalf);
    void motionDriver.play({
      keyframes: {
        translateX: shiftedX,
        translateY: shiftedY,
        opacity: frames.opacity,
      },
      duration: flightDurationMs,
      easing: "linear",
    });
    cleanup(() => {
      motionDriver.stop();
    });
  });

  return (
    <If when={!reduceMotion()}>
      <View
        testID={`swarm-flight-${props.flight.id}`}
        accessibilityElementsHidden
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: flightHaloSize,
          height: flightHaloSize,
          alignItems: "center",
          justifyContent: "center",
          pointerEvents: "none",
          ...motionDriver.style,
        }}
      >
        <View
          style={{
            position: "absolute",
            width: flightHaloSize,
            height: flightHaloSize,
            borderRadius: radius.pill,
            backgroundColor: color(),
            opacity: opacity.disabled,
          }}
        />
        <View
          style={{
            width: flightDotSize,
            height: flightDotSize,
            borderRadius: radius.pill,
            backgroundColor: color(),
          }}
        />
      </View>
    </If>
  );
}

function GraphMemberNode(props: {
  node: () => GraphNode;
  phaseIndex: () => number;
  onOpenConversation: (id: string) => void;
}): JSX.Element {
  const c = colors();
  const clickable = (): boolean =>
    props.node().role !== "you" && props.node().conversationId !== "";
  const memberState = (): SwarmMemberState | undefined => {
    const state = props.node().state;
    return state === "you" ? undefined : state;
  };
  const size = (): number => nodeDiameter(props.node());
  const avatar = (): JSX.Element => (
    <SwarmAvatarWithDot
      name={props.node().name}
      role={props.node().role}
      size={size()}
      state={memberState()}
      done={props.node().done}
      phaseIndex={props.phaseIndex()}
      showDot={props.node().role !== "you"}
    />
  );
  const frame = (): ViewStyle => ({
    position: "absolute",
    left: props.node().x - props.node().r,
    top: props.node().y - props.node().r,
    width: size(),
    height: size(),
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center",
  });

  return (
    <If
      when={clickable()}
      else={
        <View testID={`swarm-graph-node-${props.node().name}`} style={frame()}>
          {avatar()}
        </View>
      }
    >
      <View
        testID={`swarm-graph-node-${props.node().name}`}
        role="button"
        accessibilityLabel={uiText("swarmGraphNodeOpen", {
          name: props.node().name,
        })}
        onPress={() => {
          props.onOpenConversation(props.node().conversationId);
        }}
        focusVisibleStyle={focusRing(c())}
        hoverStyle={{ opacity: opacity.muted }}
        style={{
          ...hoverFade(),
          ...frame(),
          cursor: "pointer",
        }}
      >
        {avatar()}
      </View>
    </If>
  );
}

export interface SwarmGraphTabProps {
  snapshot: () => SwarmSnapshotView;
  arrivedSeqs: () => ReadonlyMap<number, number>;
  phone: boolean;
  onOpenConversation: (id: string) => void;
}

/**
 * Swarm Panel Graph tab: radial member graph with vector SVG frequency/recency edges,
 * clickable native member nodes, `createMotion()` Bézier flowing mention dots, and Replay.
 */
export function SwarmGraphTab(props: SwarmGraphTabProps): JSX.Element {
  const c = colors();
  const canvasWidth = signal(SWARM_GRAPH_DEFAULT_WIDTH);
  const canvasHeight = signal(SWARM_GRAPH_DEFAULT_HEIGHT);
  const replayIndex = signal<number | null>(null);
  const flights = signal<ActiveFlight[]>([]);

  let flightCounter = 0;
  let replayTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  let seenSwarmId = "";
  const seenArrivals = new Set<number>();
  const flightTimers = new Set<ReturnType<typeof setTimeout>>();

  function stopReplay(): void {
    if (replayTimer !== undefined) {
      clearTimeout(replayTimer);
      replayTimer = undefined;
    }
    replayIndex.set(null);
  }

  cleanup(() => {
    stopReplay();
    for (const timer of flightTimers) {
      clearTimeout(timer);
    }
    flightTimers.clear();
  });

  const graphLayout = computed(
    (): SwarmGraphLayout =>
      layoutSwarmGraph(props.snapshot(), canvasWidth(), canvasHeight()),
  );

  const replaying = (): boolean => replayIndex() !== null;

  const visibleEdges = computed((): SwarmEdgeView[] => {
    const idx = replayIndex();
    if (idx !== null) {
      return computeEdgesUpTo(props.snapshot().posts, idx);
    }
    return props.snapshot().edges;
  });

  const replayPost = computed((): SwarmPostView | undefined => {
    const idx = replayIndex();
    if (idx === null) {
      return undefined;
    }
    return props.snapshot().posts[idx];
  });

  const topSeq = computed((): number => {
    const active = replayPost();
    if (active !== undefined) {
      return active.seq;
    }
    return props.snapshot().posts.at(-1)?.seq ?? 0;
  });

  const svgUri = computed((): string => {
    const svg = buildSwarmGraphSvg(graphLayout(), visibleEdges(), topSeq(), {
      ink: c().ink,
      warning: c().warning,
    });
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  });

  function launchFlightsForPost(post: SwarmPostView): void {
    if (reduceMotion()) {
      return;
    }
    const currentLayout = untracked(graphLayout);
    const fromNode = currentLayout.nodeByName.get(post.agent);
    if (fromNode === undefined) {
      return;
    }
    const added: ActiveFlight[] = [];
    for (const targetName of post.to) {
      if (targetName === "" || targetName === post.agent) {
        continue;
      }
      const toNode = currentLayout.nodeByName.get(targetName);
      if (toNode === undefined) {
        continue;
      }
      flightCounter += 1;
      added.push({
        id: `${String(post.seq)}-${String(flightCounter)}`,
        curve: curveForEdge(fromNode, toNode),
        toYou: targetName === "you",
      });
    }
    if (added.length === 0) {
      return;
    }
    const addedIds = new Set(added.map((item) => item.id));
    flights.update((previous) =>
      [...previous, ...added].slice(-MAX_ACTIVE_FLIGHTS),
    );
    const timer = setTimeout(() => {
      flightTimers.delete(timer);
      flights.update((previous) =>
        previous.filter((item) => !addedIds.has(item.id)),
      );
    }, flightDurationMs + flightCleanupBufferMs);
    flightTimers.add(timer);
  }

  // Launch flowing dots automatically for newly arrived posts while live; reset on swarm switch.
  effect(() => {
    const current = props.snapshot();
    if (current.swarm.id !== seenSwarmId) {
      seenSwarmId = current.swarm.id;
      seenArrivals.clear();
    }
    const arrived = props.arrivedSeqs();
    if (untracked(replaying)) {
      return;
    }
    for (const seq of arrived.keys()) {
      if (seenArrivals.has(seq)) {
        continue;
      }
      seenArrivals.add(seq);
      const match = current.posts.find((entry) => entry.seq === seq);
      if (match !== undefined) {
        launchFlightsForPost(match);
      }
    }
  });

  function stepReplay(nextIndex: number): void {
    const posts = untracked(props.snapshot).posts;
    if (nextIndex >= posts.length) {
      stopReplay();
      return;
    }
    replayIndex.set(nextIndex);
    const current = posts.at(nextIndex);
    if (current !== undefined) {
      launchFlightsForPost(current);
    }
    replayTimer = setTimeout(() => {
      replayTimer = undefined;
      stepReplay(nextIndex + 1);
    }, replayStepMs);
  }

  function toggleReplay(): void {
    if (replaying()) {
      stopReplay();
      return;
    }
    if (untracked(props.snapshot).posts.length === 0) {
      return;
    }
    stopReplay();
    stepReplay(0);
  }

  const isEmpty = (): boolean =>
    graphLayout().nodes.length <= 1 ||
    (visibleEdges().length === 0 && !replaying());

  return (
    <View
      testID="swarm-tab-graph"
      style={{
        flex: 1,
        minHeight: graphMinHeight,
        padding: props.phone ? space[12] : space[16],
        gap: space[8],
      }}
    >
      <View
        style={{
          ...row,
          justifyContent: "flex-end",
          flexShrink: 0,
        }}
      >
        <Button
          testID="swarm-graph-replay"
          icon={replaying() ? "stop" : "play"}
          label={uiText(replaying() ? "swarmReplayStop" : "swarmReplay")}
          tone="plain"
          size={props.phone ? control.touch : control.sm}
          disabled={props.snapshot().posts.length === 0}
          onPress={toggleReplay}
        />
      </View>

      <View
        testID="swarm-graph-canvas"
        accessibilityLabel={uiText("swarmGraphCanvasLabel")}
        onLayout={(event) => {
          const w = Math.floor(event.bounds.size.width);
          const h = Math.floor(event.bounds.size.height);
          if (w > 0 && w !== untracked(canvasWidth)) {
            canvasWidth.set(w);
          }
          if (h > 0 && h !== untracked(canvasHeight)) {
            canvasHeight.set(h);
          }
        }}
        style={{
          flex: 1,
          minHeight: graphMinHeight,
          position: "relative",
          overflow: "hidden",
          borderWidth: border.hair,
          borderColor: c().border,
          borderRadius: radius.lg,
          backgroundColor: c().canvas,
        }}
      >
        <Image
          testID="swarm-graph-svg"
          src={svgUri()}
          fadeDuration={0}
          accessibilityElementsHidden
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: graphLayout().width,
            height: graphLayout().height,
          }}
        />

        <Each of={flights()} key={(flight) => flight.id}>
          {(flight) => <SwarmFlightDot flight={flight()} />}
        </Each>

        <Each of={graphLayout().nodes} key={(node) => node.name}>
          {(node, index) => (
            <GraphMemberNode
              node={node}
              phaseIndex={index}
              onOpenConversation={props.onOpenConversation}
            />
          )}
        </Each>

        <Each of={graphLayout().labels} key={(label) => label.name}>
          {(label) => {
            const node = (): GraphNode | undefined =>
              graphLayout().nodeByName.get(label().name);
            const role = (): GraphNode["role"] => node()?.role ?? "worker";
            return (
              <View
                accessibilityElementsHidden
                style={{
                  position: "absolute",
                  left: label().x,
                  top: label().y,
                  width: label().width,
                  height: label().height,
                  justifyContent: "center",
                  paddingHorizontal: space[2],
                  borderRadius: radius.sm,
                  backgroundColor: label().crossed ? c().canvas : "transparent",
                  pointerEvents: "none",
                }}
              >
                <Label
                  variant="caption"
                  weight={
                    role() === "coordinator" ? weight.strong : weight.medium
                  }
                  tone={role() === "you" ? "warningInk" : "ink"}
                  lines={1}
                  style={{ textAlign: label().align }}
                >
                  {role() === "you" ? uiText("swarmAuthorYou") : label().name}
                </Label>
              </View>
            );
          }}
        </Each>

        <If when={isEmpty()}>
          <View
            testID="swarm-graph-empty"
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: space[16],
              alignItems: "center",
              pointerEvents: "none",
            }}
          >
            <Label variant="small" tone="muted">
              {uiText("swarmGraphEmpty")}
            </Label>
          </View>
        </If>
      </View>

      <If when={replayPost()}>
        {(post) => (
          <View
            testID="swarm-graph-replay-caption"
            style={{
              ...row,
              gap: space[8],
              paddingHorizontal: space[8],
              flexShrink: 0,
            }}
          >
            <Label variant="caption" mono tone="muted">
              {`#${String(post().seq)}`}
            </Label>
            <Label variant="caption" weight={weight.strong} tone="ink">
              {swarmAuthorLabel(post().agent)}
            </Label>
            <Label
              variant="caption"
              tone="mutedInk"
              lines={1}
              style={{ flex: 1, minWidth: 0 }}
            >
              {post().text}
            </Label>
          </View>
        )}
      </If>
    </View>
  );
}
