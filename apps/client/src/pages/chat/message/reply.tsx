import type { MessagePart } from "./model";
import type { JSX } from "nsh";
import { MessageProcess } from "./headers";
import { MessageAnswer } from "./answer";
import { MessageActions } from "./actions";
import { Label } from "../../../ui";
import { uiText } from "../../../i18n";
import { MessageOutputs } from "./outputs";
import { MessageQuestions } from "./questions";
import { InsertedBlock } from "./inserts";

export function MessageReply(input: MessagePart): JSX.Element {
  const model = input.model;
  const { props, item, review, stored, pluginsFor } = model;

  return (
    <>
      <MessageProcess model={model} />
      <MessageAnswer model={model} />
      <MessageActions model={model} />{" "}
      <If when={item().status === "stopped"}>
        <Label variant="small" tone="muted">
          {uiText("replyStopped")}
        </Label>
      </If>
      <MessageOutputs model={model} />
      <MessageQuestions model={model} />{" "}
      <If when={!review()}>
        <InsertedBlock
          additions={props.additions}
          phone={props.phone}
          taskContext={props.taskContext}
          textOf={stored}
          pluginsFor={pluginsFor}
        />
      </If>
    </>
  );
}
