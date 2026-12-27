import { colors, grow, Header, control, icon, space } from "../../ui";
import { type ViewRef, View, type JSX } from "nsh";

import { EmptyState } from "../../components/empty-state";

import { uiText, useText } from "../../i18n";
import { RailButton } from "../../navigation/rail-controls";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";

/**
 * The chat pane with no conversation in it: none chosen yet, or Captain's while it opens, when it
 * could not open, or on a host that has no Captain to talk to.
 */
export function ConversationEmpty(props: {
  captain: boolean;
  captainProblem?: unknown;
  onRetryCaptain?: () => void;
  onCreate: () => void;
  /** A tablet's group list is folded away: the pane has no header of its own, so this gives it
   * one, with the button that brings the list back. */
  onExpandList?: () => void;
  attachExpandList?: (node: ViewRef | null) => void;
}): JSX.Element {
  const host = useHost();
  const text = useText();
  const c = colors();
  const noCaptain = (): boolean =>
    host.state().ops.length > 0 && !host.can("captain.direct");
  const page = (): JSX.Element => (
    <EmptyState
      size="page"
      width="wide"
      status={
        !props.captain
          ? "empty"
          : noCaptain() || props.captainProblem !== undefined
            ? "error"
            : "loading"
      }
      loading={uiText("openingCaptain")}
      error={
        noCaptain()
          ? {
              title: uiText("captainUnavailable"),
              description: uiText("loadFailedUnsupported"),
            }
          : {
              title: uiText("captainDidNotOpen"),
              description: problemText(props.captainProblem),
              problem: props.captainProblem,
              retry: props.onRetryCaptain,
            }
      }
      empty={{
        title: uiText("noConversationSelected"),
        description: uiText("noConversationSelectedHint"),
        actions: [
          {
            label: uiText("newConversation"),
            icon: "plus",
            onPress: props.onCreate,
          },
        ],
      }}
    />
  );
  return (
    <If
      when={props.onExpandList}
      else={
        <View style={{ ...grow, backgroundColor: c().canvas }}>{page()}</View>
      }
    >
      <View style={{ ...grow, backgroundColor: c().canvas }}>
        <Header
          title={text("chat")}
          layout="tablet"
          inset={space[12]}
          leading={
            <RailButton
              label={text("expandSidebar")}
              icon="sidebar"
              size={control.md}
              iconSize={icon.md}
              expanded={false}
              attach={props.attachExpandList}
              onPress={() => props.onExpandList?.()}
            />
          }
        />
        {page()}
      </View>
    </If>
  );
}
