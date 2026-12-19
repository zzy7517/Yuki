import type { NativeChildView } from "@eta/client-contracts";
import { signal, View } from "nsh";
import { Button, Label } from "../../components";
import { control, space } from "../../components/tokens";
import { localizedText as t } from "../../i18n";
import { useHost } from "../../services/host";

export function ChildSessions(props: { session: string }) {
  const host = useHost();
  const target = (): string => "sessions." + props.session;
  const native = (): NativeChildView[] =>
    host.section<NativeChildView[]>(target(), "nativeChildren") ?? [];
  const nativeStatus = (): {
    running: string;
    pending: string;
    paused: string;
    completed: string;
    failed: string;
    stopped: string;
  } => ({
    running: t("Running", "运行中"),
    pending: t("Waiting", "等待中"),
    paused: t("Paused", "已暂停"),
    completed: t("Completed", "已完成"),
    failed: t("Failed", "失败"),
    stopped: t("Stopped", "已停止"),
  });
  const expanded = signal("");
  const open = (): boolean => expanded() === props.session;
  const running = (): number =>
    native().filter((child) => child.status === "running").length;
  return (
    <If when={native().length > 0}>
      <View style={{ gap: space[4] }}>
        <Button
          tone="ghost"
          size={control.sm}
          style={{ alignSelf: "flex-start" }}
          label={
            t("Subagents", "子智能体") +
            " · " +
            native().length +
            (running() ? " · " + running() + t(" running", " 个运行中") : "")
          }
          onPress={() => expanded.set(open() ? "" : props.session)}
        />
        <If when={open()}>
          <Each of={native()} key={(item) => item.id}>
            {(item) => (
              <View style={{ gap: space[2] }}>
                <Label variant="small">{item().name}</Label>
                <Label variant="caption" tone="muted">
                  {[
                    nativeStatus()[item().status],
                    item().background ? t("Background", "后台") : "",
                    item().model,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Label>
                <If when={item().summary}>
                  {(summary) => <Label variant="caption">{summary()}</Label>}
                </If>
                <If when={item().output}>
                  {(output) => (
                    <View selectable>
                      <Label variant="caption">{output()}</Label>
                    </View>
                  )}
                </If>
              </View>
            )}
          </Each>
        </If>
      </View>
    </If>
  );
}
