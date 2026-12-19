import type {
  AgentRuntimeAccount,
  MachineView,
  RuntimeAdminRequest,
  RuntimeAdminResult,
  RuntimeAction,
} from "@eta/client-contracts";
import { cleanup, openUrl, signal, View } from "nsh";
import { Button, Field, Label, row } from "../../../components";
import { space, control } from "../../../components/tokens";
import { localizedText as tr, uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import type { RuntimeListing } from "./listing";

type Login = Extract<RuntimeAdminResult, { kind: "pending" }>;
type Providers = Extract<RuntimeAdminResult, { kind: "providers" }>;
type Confirmation = {
  request: RuntimeAdminRequest;
  label: string;
  details?: string[];
};

/** One row owns one sign-in attempt. No answers go in the settings store. */
export function RuntimeAdminPanel(props: {
  listing: RuntimeListing;
  machine: MachineView;
  runtime: string;
  account: AgentRuntimeAccount;
}) {
  const host = useHost();
  const busy = signal(false);
  const pending = signal<Login>();
  const confirm = signal<Confirmation>();
  const choices = signal<Providers>();
  const filter = signal("");
  const notice = signal("");
  const error = signal("");
  const answer = signal("");
  const actions = (): RuntimeAction[] => props.account.actions ?? [];
  const has = (action: RuntimeAction): boolean => actions().includes(action);
  const supported = (): boolean =>
    host.can("agents.runtimeAdmin") && actions().length > 0;
  const visible = () =>
    choices()?.providers.filter((p) =>
      (p.id + " " + p.name)
        .toLowerCase()
        .includes(filter().trim().toLowerCase()),
    ) ?? [];
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const runtime = props.runtime;
  const machine = props.machine;
  const send = (request: RuntimeAdminRequest): Promise<RuntimeAdminResult> =>
    host.call<RuntimeAdminResult>(
      "agents",
      "runtimeAdmin",
      {
        runtime,
        ...(machine.kind === "primary" ? {} : { machineId: machine.id }),
        request,
      },
      {
        timeoutMs:
          request.action === "install" || request.action === "upgrade"
            ? 690_000
            : 70_000,
      },
    );
  const cancel = (ticket: string): undefined =>
    void send({ action: "cancel", ticket }).catch(() => {});
  cleanup(() => {
    disposed = true;
    clearTimeout(timer);
    const login = pending();
    if (login) {
      cancel(login.ticket);
    }
    answer.set("");
  });
  const refresh = (): void => props.listing.loadAccount(machine, runtime, true);
  const failed = (reason: string): void => {
    error.set(uiText("failed") + " · " + reason);
    const login = pending();
    if (login) {
      cancel(login.ticket);
    }
    pending.set(undefined);
  };
  async function run(request: RuntimeAdminRequest): Promise<void> {
    if (busy() || disposed) {
      return;
    }
    busy.set(true);
    clearTimeout(timer);
    confirm.set(undefined);
    answer.set("");
    choices.set(undefined);
    notice.set("");
    error.set("");
    try {
      const value = await send(request);
      if (disposed) {
        if (value.kind === "pending") {
          cancel(value.ticket);
        }
        return;
      }
      if (value.kind === "failed") {
        failed(value.reason);
        return;
      }
      pending.set(value.kind === "pending" ? value : undefined);
      switch (value.kind) {
        case "plan":
          confirm.set({
            label: tr("Install", "安装"),
            request: { action: "install", line: value.line },
            details: [value.source, ...value.steps],
          });
          break;
        case "update":
          if (value.available && has("upgrade")) {
            confirm.set({
              label: tr("Upgrade", "升级"),
              request: { action: "upgrade" },
              details: [value.installed + " → " + value.latest],
            });
          } else {
            notice.set(
              value.available
                ? value.installed + " → " + value.latest
                : tr("Up to date", "已是最新版") + " · " + value.installed,
            );
          }
          break;
        case "providers":
          filter.set("");
          choices.set(value);
          break;
        case "pending":
          if (!value.prompt) {
            timer = setTimeout(
              () => void run({ action: "poll", ticket: value.ticket }),
              1100,
            );
          }
          break;
        case "done":
          notice.set(
            value.status === "cancelled"
              ? uiText("taskCancelled")
              : uiText("completed") + " · " + value.status,
          );
          if (value.status !== "cancelled") {
            refresh();
            void props.listing.refresh(machine);
          }
          break;
      }
    } catch {
      if (!disposed) {
        failed(tr("Could not reach the runtime", "无法连接运行时"));
      }
    } finally {
      busy.set(false);
    }
  }
  function propose(label: string, request: RuntimeAdminRequest): void {
    error.set("");
    notice.set("");
    confirm.set({ label, request });
  }
  const respond = (text: string): void => {
    const login = pending();
    if (!text.trim() || !login?.prompt) {
      return;
    }
    void run({
      action: "answer",
      ticket: login.ticket,
      promptId: login.prompt.id,
      answer: text,
    });
  };
  const buttons = { ...row, flexWrap: "wrap" as const, gap: space[4] };
  const button = (label: string, onPress: () => void) => (
    <Button
      label={label}
      tone="ghost"
      size={control.sm}
      disabled={busy()}
      onPress={onPress}
    />
  );
  const signIn = (): string => tr("Sign in", "登录");
  const signOut = (): string => tr("Sign out", "退出登录");
  return (
    <If when={supported()}>
      <View style={{ gap: space[4] }}>
        <If when={!pending() && !confirm() && !choices()}>
          <View style={buttons}>
            <If when={has("plan")}>
              <If
                when={props.account.lines?.length}
                else={button(
                  tr("Preview install", "查看安装步骤"),
                  () => void run({ action: "plan" }),
                )}
              >
                <Each of={props.account.lines ?? []}>
                  {(line) =>
                    button(
                      tr("Preview install", "查看安装步骤") +
                        " · " +
                        line().description,
                      () => void run({ action: "plan", line: line().line }),
                    )
                  }
                </Each>
              </If>
            </If>
            <If when={has("check")}>
              {button(
                tr("Check for updates", "检查更新"),
                () => void run({ action: "check" }),
              )}
            </If>
            <If when={has("upgrade") && !has("check")}>
              {button(tr("Upgrade", "升级"), () =>
                propose(tr("Upgrade", "升级"), { action: "upgrade" }),
              )}
            </If>
            <If when={has("login")}>
              {button(signIn(), () => propose(signIn(), { action: "login" }))}
            </If>
            <If
              when={has("logout") && props.account.auth?.kind !== "logged_out"}
            >
              {button(signOut(), () =>
                propose(signOut(), { action: "logout" }),
              )}
            </If>
            <If when={has("providers")}>
              {button(
                tr("Provider accounts", "供应商账号"),
                () => void run({ action: "providers" }),
              )}
            </If>
            {button(tr("Refresh status", "刷新状态"), refresh)}
          </View>
        </If>
        <If when={choices() && !confirm()}>
          <Field
            label={tr("Find a provider", "搜索供应商")}
            value={filter()}
            onChange={filter.set}
          />
          <If when={!visible().length}>
            <Label variant="small" tone="muted">
              {tr("No matching providers", "没有匹配的供应商")}
            </Label>
          </If>
          <Each of={visible()} key={(p) => p.id}>
            {(provider) => (
              <View style={buttons}>
                <Label variant="small">
                  {provider().name}
                  {provider().configured
                    ? " · " + tr("Configured", "已配置")
                    : ""}
                </Label>
                <Each of={provider().methods}>
                  {(method) =>
                    button(method() === "api_key" ? "API key" : "OAuth", () =>
                      propose(
                        signIn() + " · " + provider().name + " · " + method(),
                        {
                          action: "login",
                          provider: provider().id,
                          method: method(),
                        },
                      ),
                    )
                  }
                </Each>
                <If when={provider().configured && provider().canLogout}>
                  {button(signOut(), () =>
                    propose(signOut() + " · " + provider().name, {
                      action: "logout",
                      provider: provider().id,
                    }),
                  )}
                </If>
              </View>
            )}
          </Each>
          {button(uiText("close"), () => choices.set(undefined))}
        </If>
        <If when={confirm()}>
          {(choice) => (
            <View style={{ gap: space[4] }}>
              <Label variant="small">
                {choice().label + " · " + runtime + " · " + machine.name}
              </Label>
              <Each of={choice().details ?? []}>
                {(detail) => (
                  <Label variant="caption" tone="muted">
                    {detail()}
                  </Label>
                )}
              </Each>
              <View style={buttons}>
                <Button
                  label={tr("Confirm", "确认")}
                  size={control.sm}
                  onPress={() =>
                    void run({ ...choice().request, confirmed: true })
                  }
                />
                {button(uiText("cancel"), () => confirm.set(undefined))}
              </View>
            </View>
          )}
        </If>
        <If when={pending()}>
          {(login) => (
            <View style={{ gap: space[4] }}>
              <Label variant="small">
                {tr("Waiting for sign-in", "正在等待登录") +
                  " · " +
                  machine.name}
              </Label>
              <If when={login().url}>
                {(url) =>
                  button(
                    tr("Open sign-in page", "打开登录页"),
                    () => void openUrl(url()),
                  )
                }
              </If>
              <If when={login().instructions}>
                <Label variant="small">{login().instructions}</Label>
              </If>
              <If when={login().code}>
                <Label variant="small">{login().code}</Label>
              </If>
              <If when={login().prompt}>
                {(ask) => (
                  <View style={{ gap: space[4] }}>
                    <Label variant="small">{ask().message}</Label>
                    <If
                      when={ask().kind === "select"}
                      else={
                        <View style={{ ...row, gap: space[4] }}>
                          <Field
                            label={ask().message}
                            value={answer()}
                            onChange={answer.set}
                            masked={ask().kind !== "text"}
                            onSubmit={() => respond(answer())}
                            style={{ flex: 1 }}
                          />
                          {button(tr("Submit", "提交"), () =>
                            respond(answer()),
                          )}
                        </View>
                      }
                    >
                      <Each of={ask().options ?? []}>
                        {(option) =>
                          button(option().label, () => respond(option().id))
                        }
                      </Each>
                    </If>
                  </View>
                )}
              </If>
              {button(
                uiText("cancel"),
                () => void run({ action: "cancel", ticket: login().ticket }),
              )}
            </View>
          )}
        </If>
        <If when={busy() && !pending()}>
          <Label variant="small" tone="muted">
            {uiText("modelReadLoading")}
          </Label>
        </If>
        <If when={notice()}>
          <Label variant="small" tone="muted">
            {notice()}
          </Label>
        </If>
        <If when={error()}>
          <Label variant="small" tone="warning">
            {error()}
          </Label>
        </If>
      </View>
    </If>
  );
}
