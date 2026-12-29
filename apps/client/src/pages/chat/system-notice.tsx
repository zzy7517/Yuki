import {
  captainProposalOf,
  type MessageView,
  systemNoticeOf,
  type SystemNotice as SystemNoticeModel,
} from "@yuki/client-contracts";
import { type JSX, signal, View } from "nsh";
import { AgentFace } from "../../components/agent-face";
import { Markdown } from "../../components";

import {
  Card,
  Disclosure,
  colors,
  Icon,
  Label,
  row,
  Screen,
  Selectable,
  avatar,
  border,
  control,
  icon,
  space,
} from "../../ui";
import { uiText } from "../../i18n";
import { processRowHeight } from "./process-segments";
import { useHost } from "../../services/host";
import { actionLabel } from "./workspace-delivery";
import {
  AgentRequestCard,
  agentRequestEvent,
  useAgentRequest,
  type AgentRequestEvent,
} from "./agent-request";

/** A row drawn as a notice: a system row, except Captain's proposals, which stay cards. */
/** How wide a notice's words run before they wrap, centred. */
const noticeWidth = 560;

export function isSystemNotice(message: MessageView): boolean {
  return message.kind === "system" && captainProposalOf(message) === undefined;
}

type WorkerUpdateNotice = Extract<SystemNoticeModel, { kind: "workerUpdate" }>;
type SwarmDeliveryNotice = Extract<
  SystemNoticeModel,
  { kind: "swarmDelivery" }
>;

const swarmDeliveryGlyph: Record<
  SwarmDeliveryNotice["deliveryKind"],
  "lines" | "clock" | "refresh" | "chat"
> = {
  intro: "lines",
  nudge: "clock",
  revive: "refresh",
  wake: "chat",
};

function swarmDeliveryHeading(notice: SwarmDeliveryNotice): string {
  if (notice.deliveryKind === "intro") {
    return uiText("swarmDeliveryIntro");
  }
  if (notice.deliveryKind === "revive") {
    return uiText("swarmDeliveryRevive");
  }
  if (notice.deliveryKind === "nudge") {
    return uiText("swarmDeliveryNudge");
  }
  if (notice.postSeqs.length > 1) {
    return uiText("swarmDeliveryWakeCount", {
      count: notice.postSeqs.length,
    });
  }
  if (notice.from !== null && notice.from !== "") {
    return uiText("swarmDeliveryWakeFrom", { from: notice.from });
  }
  return uiText("swarmDeliveryWake");
}

function SwarmDeliveryCard(props: {
  notice: () => SwarmDeliveryNotice;
  phone: boolean;
}): JSX.Element {
  const c = colors();
  const open = signal(false);
  const heading = (): string => swarmDeliveryHeading(props.notice());
  const subtitle = (): string => {
    const current = props.notice();
    const parts: string[] = [];
    if (current.swarmTitle.trim() !== "") {
      parts.push(current.swarmTitle.trim());
    }
    if (current.postSeqs.length > 0) {
      parts.push(current.postSeqs.map((seq) => `#${String(seq)}`).join(", "));
    }
    return parts.join(" · ");
  };
  const label = (): string => {
    const sub = subtitle();
    return sub !== "" ? `${heading()} · ${sub}` : heading();
  };
  const glyph = (): "lines" | "clock" | "refresh" | "chat" =>
    swarmDeliveryGlyph[props.notice().deliveryKind];
  return (
    <Card
      testID={`swarm-delivery-card-${props.notice().deliveryKind}`}
      style={{ alignSelf: "stretch" }}
    >
      <Disclosure.Root
        open={open}
        onOpenChange={(next) => {
          open.set(next);
        }}
      >
        <Disclosure.Trigger
          label={label()}
          style={{
            minHeight: props.phone ? control.touch : undefined,
            paddingHorizontal: space[12],
            paddingVertical: space[8],
            gap: space[8],
          }}
        >
          <Icon name={glyph()} size={icon.sm} tone="muted" />
          <Label
            variant="small"
            tone="muted"
            lines={1}
            style={{ flexShrink: 0 }}
          >
            {heading()}
          </Label>
          <If when={subtitle()}>
            {(sub) => (
              <Label variant="small" lines={1} style={{ flex: 1, minWidth: 0 }}>
                {sub()}
              </Label>
            )}
          </If>
        </Disclosure.Trigger>
        <Disclosure.Content>
          <View
            testID="swarm-delivery-body"
            style={{
              borderTopWidth: border.hair,
              borderColor: c().border,
              padding: space[12],
            }}
          >
            <Markdown
              value={props.notice().body}
              variant="small"
              compactHeadings
            />
          </View>
        </Disclosure.Content>
      </Disclosure.Root>
    </Card>
  );
}

function workerHeading(notice: WorkerUpdateNotice): string {
  if (notice.count > 1 || notice.updateKind === "mixed") {
    if (notice.updateKind === "question") {
      return uiText("systemWorkerQuestionsBatched", { count: notice.count });
    }
    if (notice.updateKind === "report") {
      return uiText("systemWorkerReportsBatched", { count: notice.count });
    }
    return uiText("systemWorkerUpdatesBatched", { count: notice.count });
  }
  if (notice.taskNumber !== null) {
    return uiText(
      notice.updateKind === "question"
        ? "systemWorkerQuestion"
        : "systemWorkerReport",
      { number: notice.taskNumber },
    );
  }
  return uiText(
    notice.updateKind === "question"
      ? "systemWorkerQuestionGeneric"
      : "systemWorkerReportGeneric",
  );
}

function WorkerUpdateCard(props: {
  notice: () => WorkerUpdateNotice;
  phone: boolean;
}): JSX.Element {
  const c = colors();
  const open = signal(false);
  const heading = (): string => workerHeading(props.notice());
  const subtitle = (): string => {
    const current = props.notice();
    if (current.title !== null && current.title !== "") {
      return current.title;
    }
    return current.count > 1 || current.updateKind === "mixed"
      ? current.taskNumbers.map((number) => `#${number}`).join(", ")
      : "";
  };
  const label = (): string => {
    const sub = subtitle();
    return sub !== "" ? `${heading()} · ${sub}` : heading();
  };
  return (
    <Card testID="worker-update-card" style={{ alignSelf: "stretch" }}>
      <Disclosure.Root
        open={open}
        onOpenChange={(next) => {
          open.set(next);
        }}
      >
        <Disclosure.Trigger
          label={label()}
          style={{
            minHeight: props.phone ? control.touch : undefined,
            paddingHorizontal: space[12],
            paddingVertical: space[8],
            gap: space[8],
          }}
        >
          <Icon
            name={props.notice().updateKind === "report" ? "lines" : "chat"}
            size={icon.sm}
            tone="muted"
          />
          <Label
            variant="small"
            tone="muted"
            lines={1}
            style={{ flexShrink: 0 }}
          >
            {heading()}
          </Label>
          <If when={subtitle()}>
            {(sub) => (
              <Label variant="small" lines={1} style={{ flex: 1, minWidth: 0 }}>
                {sub()}
              </Label>
            )}
          </If>
        </Disclosure.Trigger>
        <Disclosure.Content>
          <View
            testID="worker-update-body"
            style={{
              borderTopWidth: border.hair,
              borderColor: c().border,
              padding: space[12],
            }}
          >
            <Markdown
              value={props.notice().body}
              variant="small"
              compactHeadings
            />
          </View>
        </Disclosure.Content>
      </Disclosure.Root>
    </Card>
  );
}

/**
 * A system row: something that happened to the conversation, not something said in it. One
 * centred line of small muted words, with the small face of the member it is about, taking less
 * room than a message and no bubble of its own (docs/DESIGN.md §2, the conversation page); in the
 * reader's language. Agents are named by what they are called now, so a renamed agent's rows
 * follow the rename.
 */
export function SystemNotice(props: {
  item: MessageView;
  phone: boolean;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const layout = Screen();
  // A request between agents, arrived or answered: a folded card, not a line of notice.
  const event = (): AgentRequestEvent | undefined =>
    agentRequestEvent(props.item);
  const request = useAgentRequest();
  const requestId = (): string | undefined => {
    const id = props.item.data.requestId;
    return typeof id === "string" ? id : undefined;
  };
  const name = (id: string): string =>
    host.agentDisplay(id)?.name ?? uiText("taskDeletedAgent");
  const notice = (): SystemNoticeModel => systemNoticeOf(props.item);
  const workerUpdate = (): WorkerUpdateNotice | undefined => {
    const current = notice();
    return current.kind === "workerUpdate" ? current : undefined;
  };
  const swarmDelivery = (): SwarmDeliveryNotice | undefined => {
    const current = notice();
    return current.kind === "swarmDelivery" ? current : undefined;
  };
  const folded = (): boolean =>
    event() !== undefined ||
    workerUpdate() !== undefined ||
    swarmDelivery() !== undefined;
  /** The member the notice is about, when it names one. */
  const about = (): string | undefined => {
    const current = notice();
    switch (current.kind) {
      case "stewardChanged":
      case "stewardSet":
        return current.to;
      case "stewardCleared":
      case "stewardLeft":
        return current.from;
      default:
        return undefined;
    }
  };
  const text = (): string => {
    const current = notice();
    switch (current.kind) {
      case "stewardChanged":
        return uiText("systemStewardChanged", {
          to: name(current.to),
          from: name(current.from),
        });
      case "stewardSet":
        return uiText("systemStewardSet", { to: name(current.to) });
      case "stewardCleared":
        return uiText("systemStewardCleared", { from: name(current.from) });
      case "stewardLeft":
        return uiText("systemStewardLeft", { from: name(current.from) });
      case "wakeBudget":
        return uiText("systemWakeBudget", { budget: current.budget });
      case "contextCleared":
        return uiText("systemContextCleared");
      case "createdByCaptain":
        return uiText("systemCreatedByCaptain");
      case "routineReport":
        return current.title === null
          ? uiText("systemRoutineReportUntitled", { name: current.name })
          : uiText("systemRoutineReport", {
              name: current.name,
              title: current.title,
            });
      case "layerEnabled":
        return uiText("systemLayerEnabled", { machine: current.machine });
      case "layerVerifyFailed":
        return current.detail === null
          ? uiText("systemLayerVerifyFailed", { machine: current.machine })
          : uiText("systemLayerVerifyFailedDetail", {
              machine: current.machine,
              detail: current.detail,
            });
      case "interruptedTurnContinuation":
        return uiText("systemInterruptedTurnContinued");
      case "prDelivery":
        return uiText(
          current.automatic ? "systemDeliveryAuto" : "systemDeliveryRequested",
          {
            action: actionLabel({ action: current.step }, current.dirty),
            target: current.target,
          },
        );
      case "workerUpdate":
      case "swarmDelivery":
        return "";
    }
    return current.text;
  };
  return (
    <If
      when={folded()}
      else={
        <If
          when={
            notice().kind !== "contextCleared" &&
            props.item.data.nativeChildRound === undefined
          }
          else={
            <View
              testID={
                props.item.data.nativeChildRound !== undefined
                  ? `native-child-round-${String(props.item.data.nativeChildRound)}`
                  : "context-cleared-divider"
              }
              accessibilityLabel={
                props.item.data.nativeChildRound !== undefined
                  ? props.item.text
                  : uiText("systemContextCleared")
              }
              style={{
                ...row,
                alignSelf: "stretch",
                alignItems: "center",
                gap: space[12],
                minHeight: processRowHeight,
                paddingHorizontal: props.phone ? 0 : space[16],
              }}
            >
              <View
                style={{
                  flex: 1,
                  height: border.hair,
                  backgroundColor: c().border,
                }}
              />
              <Label variant="caption" tone="muted" lines={1}>
                {props.item.data.nativeChildRound !== undefined
                  ? props.item.text
                  : uiText("systemContextCleared")}
              </Label>
              <View
                style={{
                  flex: 1,
                  height: border.hair,
                  backgroundColor: c().border,
                }}
              />
            </View>
          }
        >
          <View
            testID="system-notice"
            style={{
              ...row,
              alignSelf: "stretch",
              justifyContent: "center",
              gap: space[8],
              minHeight:
                notice().kind === "interruptedTurnContinuation"
                  ? processRowHeight
                  : undefined,
              paddingVertical: space[4],
              paddingHorizontal: props.phone ? 0 : space[16],
            }}
          >
            <If when={about()}>
              {(id) => (
                <View testID="notice-face">
                  <AgentFace id={id()} size={avatar.sm} />
                </View>
              )}
            </If>
            <Selectable style={{ flexShrink: 1, maxWidth: noticeWidth }}>
              <Label
                variant="caption"
                tone="muted"
                style={{ textAlign: "center" }}
              >
                {text()}
              </Label>
            </Selectable>
          </View>
        </If>
      }
    >
      <If
        when={event()}
        else={
          <If
            when={workerUpdate()}
            else={
              <If when={swarmDelivery()}>
                {(delivery) => (
                  <SwarmDeliveryCard notice={delivery} phone={props.phone} />
                )}
              </If>
            }
          >
            {(update) => (
              <WorkerUpdateCard notice={update} phone={props.phone} />
            )}
          </If>
        }
      >
        {(one) => (
          <AgentRequestCard
            request={request(requestId())}
            event={one()}
            layout={layout()}
            cancellable
          />
        )}
      </If>
    </If>
  );
}
