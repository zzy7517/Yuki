import type { NativeChildView } from "@yuki/client-contracts";
import { View } from "nsh";
import { colors, Label, row } from "../../components";
import { touchScreen } from "../../components/menu";
import { StatusDot } from "../../components/status-dot";
import { border, control, space, weight } from "../../components/tokens";
import { localizedText as t, uiText } from "../../i18n";
import { CopyButton } from "../../ui/copy-button";
import { Disclosure } from "../../ui/disclosure";

function childMeta(child: NativeChildView) {
  const status = {
    running: t("Running", "运行中"),
    pending: t("Waiting", "等待中"),
    paused: t("Paused", "已暂停"),
    completed: t("Completed", "已完成"),
    failed: t("Failed", "失败"),
    stopped: t("Stopped", "已停止"),
  };
  return [
    status[child.status],
    child.background ? t("Background", "后台") : "",
    child.model,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The host gives us the session's children, with no parent links between them. */
export function AgentTree(props: { nodes: NativeChildView[] }) {
  const c = colors();
  return (
    <Each of={props.nodes} key={(node) => node.id}>
      {(node, index) => {
        const failed = () => node().status === "failed";
        const running = () => node().status === "running";
        const last = () => index() === props.nodes.length - 1;
        return (
          <View style={{ ...row, alignItems: "stretch", gap: space[8] }}>
            <View
              accessibilityElementsHidden
              style={{
                alignItems: "center",
                paddingTop: space[8],
                gap: space[4],
              }}
            >
              <StatusDot
                running={running()}
                failed={failed()}
                color={
                  failed()
                    ? c().red
                    : running()
                      ? c().blue
                      : node().status === "completed"
                        ? c().green
                        : c().muted
                }
              />
              <If when={!last()}>
                <View
                  style={{
                    width: border.hair,
                    flex: 1,
                    backgroundColor: c().border,
                  }}
                />
              </If>
            </View>
            <View
              style={{
                flex: 1,
                minWidth: 0,
                gap: space[2],
                paddingBottom: last() ? 0 : space[12],
              }}
            >
              <View style={{ ...row, flexWrap: "wrap", columnGap: space[8] }}>
                <Label variant="small" weight={weight.medium}>
                  {node().name}
                </Label>
                <Label variant="caption" tone={failed() ? "red" : "muted"}>
                  {childMeta(node())}
                </Label>
              </View>
              <If when={node().summary}>
                {(summary) => (
                  <View selectable>
                    <Label variant="small" tone="muted">
                      {summary()}
                    </Label>
                  </View>
                )}
              </If>
              <If when={node().output}>
                {(output) => (
                  <Disclosure.Root
                    defaultOpen={props.nodes.length === 1 || failed()}
                  >
                    <View style={{ ...row, gap: space[8] }}>
                      <Disclosure.Trigger
                        label={uiText("runOutput")}
                        accessibilityLabel={
                          node().name + " · " + uiText("runOutput")
                        }
                        style={{
                          flex: 1,
                          minHeight: touchScreen ? control.touch : control.sm,
                        }}
                      />
                      <CopyButton
                        value={output}
                        label={uiText("copyBlock", { name: node().name })}
                        iconOnly
                        size={control.sm}
                        tone="ghost"
                        labelTone="muted"
                      />
                    </View>
                    <Disclosure.Content>
                      <View selectable>
                        <Label variant="small">{output()}</Label>
                      </View>
                    </Disclosure.Content>
                  </Disclosure.Root>
                )}
              </If>
            </View>
          </View>
        );
      }}
    </Each>
  );
}
