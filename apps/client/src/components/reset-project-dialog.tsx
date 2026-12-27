import type { RefusalNames } from "../services/machine-refusal";
import { WireError } from "@yuki/client-contracts/wire";
import { View, type JSX } from "nsh";
import { Button, Label, Modal, row, SmoothScroll } from "./index";
import { control, space } from "./tokens";
import { formatLocale, uiText } from "../i18n";
import { refusalCode } from "../services/leader-refusal";
import { problemText } from "../services/problem-text";
import { useHost } from "../services/host";

/** How tall the list of topics a clearing would reach may be, before it scrolls. */
const topicsHeight = 160;

/**
 * Agents as one sentence names them: "Ada", "Ada and Ben", "Ada, Ben and Cyrus" (in Chinese,
 * joined with `、` and `和`). Nobody is "the agent".
 */
export function namedList(names: readonly string[]): string {
  const list = [...new Set(names.filter(Boolean))];
  if (list.length === 0) {
    return uiText("agent");
  }
  if (list.length === 1) {
    return list[0];
  }
  const chinese = formatLocale() === "zh-CN";
  const last = list.pop();
  return `${list.join(chinese ? "、" : ", ")}${chinese ? " 和 " : " and "}${last}`;
}

/**
 * Why a clearing of the context was refused, in the person's words: a reply still running, here
 * (the host's `busy` with no chat named) or in another topic of the project (`busy` with the
 * chat), else the refusal as its code says it.
 */
export function resetRefusalText(
  problem: unknown,
  names: RefusalNames = {},
): string {
  if (refusalCode(problem) !== "busy") {
    return problemText(problem, names);
  }
  const params =
    problem instanceof WireError ? problem.problem?.params : undefined;
  const chat =
    typeof params?.conversationId === "string"
      ? (names.conversation?.(params.conversationId) ?? params.conversationId)
      : undefined;
  return chat !== undefined && chat !== ""
    ? uiText("resetContextBusyElsewhere", { chat })
    : uiText("resetContextBusyToast");
}

/**
 * Asks before the context agents share across a project's topics is cleared, with its real
 * reach: every agent that took part in the chat it is asked of (the host clears each of theirs
 * across the project), and every topic it reaches (the host's list, `shared_context_confirm`).
 * "Clear all" is the one way to agree: the caller sends the clear again with the project's scope.
 * A refusal then is said in the dialog, which stays open.
 */
export function ResetProjectDialog(props: {
  /** Every agent whose context is cleared, by id: those that took part in the chat. */
  agents: string[];
  direct?: boolean;
  /** The chats the clearing reaches, the one it is asked of among them. */
  topics: string[];
  phone: boolean;
  busy: boolean;
  /** Why the host refused the clearing for the project: said in the dialog. */
  error?: string;
  onConfirm: () => void;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  /** The agents by the names the list has (an agent the list has not is named by its id). */
  const agents = (): string[] =>
    props.agents.map((id) => host.agent(id)?.name ?? id);
  const names = (): string => namedList(agents());
  const name = (id: string): string =>
    host.conversation(id)?.name ?? uiText("mainChat");
  const body = (): JSX.Element => (
    <>
      <Label variant="small" tone="muted">
        {props.direct === true
          ? uiText("resetAgentBody")
          : uiText(
              agents().length > 1 ? "resetProjectBodyMany" : "resetProjectBody",
              agents().length > 1 ? { names: names() } : { name: names() },
            )}
      </Label>
      <SmoothScroll style={{ maxHeight: topicsHeight }} scrollbar={false}>
        <View style={{ gap: space[4] }}>
          <Each of={props.topics} key={(id) => id}>
            {(id) => (
              <Label variant="small" lines={1}>
                {`· ${name(id())}`}
              </Label>
            )}
          </Each>
        </View>
      </SmoothScroll>
      <If when={props.error}>
        <Label variant="small" tone="red">
          {props.error}
        </Label>
      </If>
    </>
  );
  const actions = (size: number): JSX.Element => (
    <>
      <Button
        label={uiText("cancel")}
        exit
        size={size}
        disabled={props.busy}
        onPress={props.onClose}
      />
      <Button
        label={uiText("resetProjectConfirm")}
        tone="danger"
        size={size}
        busy={props.busy}
        onPress={props.onConfirm}
      />
    </>
  );
  return (
    <Modal
      title={uiText(
        props.direct === true ? "resetAgentTitle" : "resetProjectTitle",
        {
          name: names(),
        },
      )}
      phone={props.phone}
      sheet={props.phone}
      plainSheetHeader={props.phone}
      overPhoneNavigation
      hideHeader={props.phone}
      compact={!props.phone}
      dismissible={!props.busy}
      onClose={props.onClose}
    >
      <View style={{ paddingTop: space[8], gap: space[8] }}>
        {body()}
        <View
          style={{
            ...row,
            gap: space[8],
            justifyContent: "flex-end",
            paddingTop: space[12],
          }}
        >
          {actions(props.phone ? control.touch : control.md)}
        </View>
      </View>
    </Modal>
  );
}
