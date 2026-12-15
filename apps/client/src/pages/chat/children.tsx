import type {
  ChildView,
  NativeChildView,
  SessionArgs,
  AgentResults,
} from "@eta/client-contracts";
import { signal, View, effect } from "nsh";
import { Button, Field, Label, row } from "../../components";
import { control, space } from "../../components/tokens";
import { localizedText as t } from "../../i18n";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import { runtimeName } from "../../services/machine-refusal";

export function ChildSessions(props: { session: string; agentId: string }) {
  const host = useHost();
  const target = () => "sessions." + props.session;
  const children = () => host.section<ChildView[]>(target(), "subagents") ?? [];
  const native = () =>
    host.section<NativeChildView[]>(target(), "nativeChildren") ?? [];
  const attribution = () =>
    host.section<{ attribution?: string }>(target(), "liveFacts")?.attribution;
  const nativeStatus = () => ({
    running: t("Running", "运行中"),
    pending: t("Waiting", "等待中"),
    paused: t("Paused", "已暂停"),
    completed: t("Completed", "已完成"),
    failed: t("Failed", "失败"),
    stopped: t("Stopped", "已停止"),
  });
  const open = signal(false);
  const selected = signal("");
  const task = signal("");
  const busy = signal(false);
  const error = signal("");
  const ids = signal<string[]>([]);
  const agent = () => host.agent(props.agentId);
  let generation = 0;
  effect(() => {
    const id = props.session;
    generation++;
    open.set(false);
    selected.set("");
    task.set("");
    ids.set([]);
    busy.set(false);
    error.set("");
    return () => {
      if (id) generation++;
    };
  });
  async function pick() {
    if (ids().length) {
      ids.set([]);
      return;
    }
    const token = generation;
    try {
      const result = await host.call<AgentResults["runtimes"]>(
        "agents",
        "runtimes",
        { machineId: agent()?.machineId, ids: true },
      );
      if (token === generation) ids.set(result.ids ?? []);
    } catch (e) {
      if (token === generation) error.set(problemText(e));
    }
  }
  async function run(request: Omit<SessionArgs["subagent"], "session">) {
    const token = generation;
    busy.set(true);
    error.set("");
    try {
      await host.call(
        "sessions",
        "subagent",
        { session: props.session, ...request },
        { timeoutMs: 240000 },
      );
      if (token === generation && request.text === task()) task.set("");
    } catch (e) {
      if (token === generation) error.set(problemText(e));
    } finally {
      if (token === generation) busy.set(false);
    }
  }
  const names = () => ({
    opening: t("Opening", "正在启动"),
    running: t("Running", "运行中"),
    idle: t("Idle", "空闲"),
    closed: t("Closed", "已关闭"),
  });
  return (
    <If
      when={
        host.can("sessions.subagent") && !!host.section(target(), "liveFacts")
      }
    >
      <View style={{ gap: space[4] }}>
        <Button
          tone="ghost"
          size={control.sm}
          label={
            t("Subagents", "子智能体") +
            " · " +
            (native().length + children().length)
          }
          onPress={() => open.set(!open())}
        />
        <If when={open()}>
          <If when={native().length > 0}>
            <Label variant="small">
              {t("Recent runtime tasks", "最近的原生子任务")}
            </Label>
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
          <If when={attribution() === "opaque"}>
            <Label variant="caption" tone="muted">
              {t(
                "This runtime only identifies the parent in its event stream.",
                "该运行时的事件流仅标识主智能体。",
              )}
            </Label>
          </If>
          <Label variant="small">
            {t("Manually started", "手动派发") +
              " · " +
              children().length +
              "/2"}
          </Label>
          <Label variant="caption" tone="muted">
            {t(
              "Children work independently in the same folder. Only shared reports enter this chat. Closing the session releases its children.",
              "子智能体在同一目录独立工作。主动分享才会把回报发送到聊天，关闭会话会释放子智能体。",
            )}
          </Label>
          <Field
            multiline
            label={t("Task or follow-up", "任务或追问")}
            maxLength={64000}
            value={task()}
            onChange={task.set}
          />
          <View style={{ ...row, flexWrap: "wrap", gap: space[4] }}>
            <Button
              size={control.sm}
              tone="ghost"
              disabled={busy()}
              label={runtimeName(selected() || agent()?.runtime || "")}
              onPress={() => void pick()}
            />
            <Button
              size={control.sm}
              tone="plain"
              disabled={busy() || children().length >= 2 || !task().trim()}
              label={t("Start subagent", "启动子智能体")}
              onPress={() =>
                void run({
                  action: "spawn",
                  text: task(),
                  ...(selected() ? { runtime: selected() } : {}),
                })
              }
            />
          </View>
          <View style={{ ...row, flexWrap: "wrap" }}>
            <Each of={ids()}>
              {(id) => (
                <Button
                  tone="ghost"
                  size={control.sm}
                  label={runtimeName(id())}
                  onPress={() => {
                    selected.set(id());
                    ids.set([]);
                  }}
                />
              )}
            </Each>
          </View>
          <If when={error()}>
            {(msg) => (
              <Label variant="small" tone="warning">
                {msg()}
              </Label>
            )}
          </If>
          <Each of={children()} key={(child) => child.id}>
            {(child) => (
              <View style={{ gap: space[4] }}>
                <Label variant="small">
                  {runtimeName(child().runtime) +
                    " · " +
                    names()[child().state]}
                </Label>
                <Label variant="caption" lines={2}>
                  {child().task}
                </Label>
                <If when={child().report}>
                  {(report) => (
                    <View style={{ gap: space[2] }}>
                      <Label variant="caption" tone="muted">
                        {"#" + report().turn + " · " + report().outcome}
                      </Label>
                      <Label variant="small">{report().text}</Label>
                      <Button
                        tone="ghost"
                        size={control.sm}
                        label={
                          report().shared
                            ? t("Shared", "已分享")
                            : t("Send report to chat", "发送回报到聊天")
                        }
                        disabled={busy() || report().shared}
                        onPress={() =>
                          void run({
                            action: "share",
                            id: child().id,
                            turn: report().turn,
                          })
                        }
                      />
                    </View>
                  )}
                </If>
                <View style={{ ...row, flexWrap: "wrap" }}>
                  <If
                    when={
                      child().state === "running" || child().state === "idle"
                    }
                  >
                    <Button
                      tone="ghost"
                      size={control.sm}
                      label={t("Follow up", "追问")}
                      disabled={busy() || !task().trim()}
                      onPress={() =>
                        void run({
                          action: "send",
                          id: child().id,
                          text: task(),
                        })
                      }
                    />
                  </If>
                  <If when={child().state === "running"}>
                    <Button
                      tone="ghost"
                      size={control.sm}
                      label={t("Stop", "停止")}
                      disabled={busy()}
                      onPress={() =>
                        void run({ action: "stop", id: child().id })
                      }
                    />
                  </If>
                  <Button
                    tone="ghost"
                    size={control.sm}
                    label={t("Close child", "关闭子智能体")}
                    disabled={busy() || child().state === "opening"}
                    onPress={() =>
                      void run({ action: "close", id: child().id })
                    }
                  />
                </View>
              </View>
            )}
          </Each>
        </If>
      </View>
    </If>
  );
}
