import type { MessagePart } from "./model";
import { type JSX, View } from "nsh";
import { space, row, Label } from "../../../ui";
import { Proposal } from "../approvals";
import { InsertedBlock } from "./inserts";
import { hiddenUntilRevealed } from "../reveal";
import { InsertTrigger } from "./trigger";

export function MessageProposal(input: MessagePart): JSX.Element {
  const model = input.model;
  const { props, operation, stored, pluginsFor, stamp, actionsShown } = model;

  return (
    <If when={operation()}>
      {(op) => (
        <View style={{ gap: space[4] }}>
          <Proposal operation={op()} />
          <InsertedBlock
            additions={props.additions}
            phone={props.phone}
            taskContext={props.taskContext}
            textOf={stored}
            pluginsFor={pluginsFor}
          />
          <If when={props.canInsert || props.inserting}>
            <View style={{ ...row, justifyContent: "flex-end", gap: space[8] }}>
              <Label variant="caption" tone="muted" lines={1}>
                {stamp()}
              </Label>
              <View style={hiddenUntilRevealed(actionsShown())}>
                <InsertTrigger
                  canInsert={props.canInsert}
                  inserting={props.inserting}
                  align="end"
                  onInsert={props.onInsert}
                  onInsertClose={props.onInsertClose}
                  insertPanel={props.insertPanel}
                />
              </View>
            </View>
          </If>
        </View>
      )}
    </If>
  );
}
