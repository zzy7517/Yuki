import type { MessagePart } from "./model";
import type { JSX } from "nsh";
import { RunPanel } from "../run/run-panel";
import { uiText } from "../../../i18n";
import { MemberRun } from "../run/member-run";

export function MessageRunPanel(input: MessagePart): JSX.Element {
  const model = input.model;
  const {
    process,
    props,
    accessibleReplyName,
    memberSession,
    item,
    detail,
    inserts,
  } = model;

  return (
    <If when={process()}>
      <RunPanel
        title={uiText("processOf", {
          name: accessibleReplyName(),
        })}
        phone={props.phone}
        onClose={() => {
          process.set(false);
        }}
      >
        <MemberRun
          session={memberSession()}
          agentId={item().agentId ?? ""}
          phone={props.phone}
          reply={detail.reply()}
          inserts={inserts()}
          taskContext={props.taskContext}
          onClose={() => {
            process.set(false);
          }}
        />
      </RunPanel>
    </If>
  );
}
