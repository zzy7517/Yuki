import type { MessageView } from "@yuki/client-contracts";
import {
  type TaskRoleContext,
  resolveTaskMessageRole,
  senderWithRole,
} from "../task-role";
import { chatText } from "../../../components/editor";
import type { MessagePlugins } from "./content";
import { type JSX, View } from "nsh";
import { useHost, clock } from "../../../services/host";
import { colors, space, Label, radius } from "../../../ui";
import { uiText } from "../../../i18n";

export function InsertedRows(props: {
  additions: MessageView[];
  leadingDivider: boolean;
  taskContext?: TaskRoleContext;
  textOf: (message: MessageView) => Parameters<typeof chatText.View>[0]["text"];
  pluginsFor: MessagePlugins;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  return (
    <Each of={props.additions} key={(addition) => addition.id}>
      {(addition, index) => {
        const sender = (): string | undefined => {
          if (addition().author === "user") {
            return undefined;
          }
          const base =
            host.agentDisplay(addition().agentId)?.name ??
            (addition().author === "captain" ? "Captain" : uiText("agent"));
          const role = resolveTaskMessageRole(addition(), props.taskContext, {
            steered: true,
          });
          return senderWithRole(base, role);
        };
        return (
          <View
            style={{
              gap: space[2],
              ...(props.leadingDivider || index() > 0
                ? {
                    marginTop: space[8],
                    paddingTop: space[8],
                    borderTopWidth: 1,
                    borderColor: c().border,
                  }
                : {}),
            }}
          >
            <Label variant="caption" tone="muted">
              {(sender() ?? "") !== ""
                ? `${sender()} · ${uiText("inserted", { clock: clock(addition().createdAt) })}`
                : uiText("inserted", {
                    clock: clock(addition().createdAt),
                  })}
            </Label>
            <chatText.View
              text={props.textOf(addition())}
              plugins={props.pluginsFor(addition())}
              label={uiText("insertedMessage")}
            />
          </View>
        );
      }}
    </Each>
  );
}

export function InsertedBlock(props: {
  additions: MessageView[];
  phone: boolean;
  taskContext?: TaskRoleContext;
  textOf: (message: MessageView) => Parameters<typeof chatText.View>[0]["text"];
  pluginsFor: MessagePlugins;
}): JSX.Element {
  const c = colors();
  return (
    <If when={props.additions.length > 0}>
      <View
        style={{
          borderWidth: 1,
          borderColor: c().border,
          borderRadius: radius.lg,
          overflow: "hidden",
          backgroundColor: props.phone ? c().selected : c().surface,
          paddingVertical: space[8],
          paddingHorizontal: space[12],
        }}
      >
        <InsertedRows
          additions={props.additions}
          leadingDivider={false}
          taskContext={props.taskContext}
          textOf={props.textOf}
          pluginsFor={props.pluginsFor}
        />
      </View>
    </If>
  );
}
