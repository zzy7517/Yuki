import type { MessageView } from "@yuki/client-contracts";
import { captainProposalOf, systemNoticeOf } from "@yuki/client-contracts";
import { View } from "nsh";
import { AgentFace } from "../../components/agent-face";
import { colors, Label, row, Screen, Selectable } from "../../components";
import { avatar, border, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { processRowHeight } from "./process-segments";
import { useHost } from "../../services/host";
import {
  AgentRequestCard,
  agentRequestEvent,
  useAgentRequest,
} from "./agent-request";

/** A row drawn as a notice: a system row, except Captain's proposals, which stay cards. */
/** How wide a notice's words run before they wrap, centred. */
const noticeWidth = 560;

export function isSystemNotice(message: MessageView): boolean {
  return message.kind === "system" && captainProposalOf(message) === undefined;
}

/**
 * A system row: something that happened to the conversation, not something said in it. One
 * centred line of small muted words, with the small face of the member it is about, taking less
 * room than a message and no bubble of its own (docs/DESIGN.md §2, the conversation page); in the
 * reader's language. Agents are named by what they are called now, so a renamed agent's rows
 * follow the rename.
 */
export function SystemNotice(props: { item: MessageView; phone: boolean }) {
  const host = useHost();
  const c = colors();
  const layout = Screen();
  // A request between agents, arrived or answered: a folded card, not a line of notice.
  const event = () => agentRequestEvent(props.item);
  const request = useAgentRequest();
  const requestId = () => {
    const id = props.item.data.requestId;
    return typeof id === "string" ? id : undefined;
  };
  const name = (id: string) =>
    host.agentDisplay(id)?.name ?? uiText("taskDeletedAgent");
  const notice = () => systemNoticeOf(props.item);
  /** The member the notice is about, when it names one. */
  const about = () => {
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
  const text = () => {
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
      case "text":
        return current.text;
    }
  };
  return (
    <If
      when={event()}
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
      {(one) => (
        <AgentRequestCard
          request={request(requestId())}
          event={one()}
          layout={layout()}
          cancellable
        />
      )}
    </If>
  );
}
