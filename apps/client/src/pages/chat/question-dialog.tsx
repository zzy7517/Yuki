import { type JSX, View } from "nsh";
import type { InteractionView } from "@yuki/client-contracts";
import { AgentFace } from "../../components/agent-face";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import {
  Label,
  Modal,
  row,
  CloseButton,
  avatar,
  control,
  icon,
  space,
  weight,
} from "../../ui";
import { Question } from "./approvals";

const questionDialogHeight = 476;

export function QuestionDialog(props: {
  item: InteractionView;
  phone: boolean;
  onClose: () => void;
  onConversation?: () => void;
  onSource?: () => void;
}): JSX.Element {
  const host = useHost();
  const name = (): string =>
    host.agentDisplay(props.item.agentId)?.name ?? uiText("agent");
  return (
    <Modal
      title={uiText("questionFromWithCount", { value1: name() })}
      height={questionDialogHeight}
      phone={props.phone}
      sheet={props.phone}
      hideHeader
      overPhoneNavigation
      onClose={props.onClose}
    >
      <View
        style={{
          ...row,
          height: control.touch,
          paddingLeft: space[16],
          paddingRight: space[8],
          gap: space[8],
          flexShrink: 0,
        }}
      >
        <AgentFace id={props.item.agentId} size={avatar.md} />
        <Label weight={weight.strong} style={{ flex: 1 }}>
          {uiText("questionFromWithCount", { value1: name() })}
        </Label>
        <CloseButton
          size={control.lg}
          iconSize={icon.md}
          onPress={props.onClose}
        />
      </View>
      <Question
        item={props.item}
        sheet
        onDone={props.onClose}
        onConversation={props.onConversation}
        onSource={props.onSource}
      />
    </Modal>
  );
}
