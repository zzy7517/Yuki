import type {
  AgentRuntimeAccount,
  MachineView,
  RuntimeAdminRequest,
  RuntimeAdminResult,
  RuntimeAction,
  RuntimeProvider,
} from "@yuki/client-contracts";
import { cleanup, openUrl, signal, View, type JSX } from "nsh";
import {
  CopyButton,
  SearchField,
  Button,
  Field,
  Label,
  row,
  Selectable,
  space,
  control,
} from "../../../ui";

import { localizedText as tr, uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { sameHostIdentity } from "../../../services/host-storage-key";
import { holdHostWhile } from "../host-switch";
import type { RuntimeListing } from "./listing";

type Login = Extract<RuntimeAdminResult, { kind: "pending" }>;
type Providers = Extract<RuntimeAdminResult, { kind: "providers" }>;
type Confirmation = {
  request: RuntimeAdminRequest;
  label: string;
  details?: string[];
};

const signOut = (): string => tr("Sign out", "退出登录");

/** One row owns one sign-in attempt. No answers go in the settings store. */
export function RuntimeAdminPanel(props: {
  listing: RuntimeListing;
  machine: MachineView;
  runtime: string;
  account: AgentRuntimeAccount;
  /** Present when managing an isolated account profile rather than the machine's default home. */
  profileId?: string;
  /** Optional display label for the isolated account profile. */
  profileLabel?: string;
}): JSX.Element {
  const host = useHost();
  const busy = signal(false);
  const pending = signal<Login>();
  const confirm = signal<Confirmation>();
  const choices = signal<Providers>();
  const filter = signal("");
  const notice = signal("");
  const error = signal("");
  const answer = signal("");
  holdHostWhile(() => busy() || !!answer());
  const actions = (): RuntimeAction[] => props.account.actions ?? [];
  const has = (action: RuntimeAction): boolean => actions().includes(action);
  const supported = (): boolean =>
    host.can("agents.runtimeAdmin") && actions().length > 0;
  const visible = (): RuntimeProvider[] =>
    choices()?.providers.filter((p) =>
      `${p.id} ${p.name}`.toLowerCase().includes(filter().trim().toLowerCase()),
    ) ?? [];
  let disposed = false;
  const isDisposed = (): boolean => disposed;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const runtime = props.runtime;
  const machine = props.machine;
  const profileId = props.profileId;
  const send = async (
    request: RuntimeAdminRequest,
  ): Promise<RuntimeAdminResult> => {
    const response = await host.call<RuntimeAdminResult>(
      "agents",
      "runtimeAdmin",
      {
        runtime,
        ...(machine.kind === "primary" ? {} : { machineId: machine.id }),
        ...(profileId === undefined ? {} : { profileId }),
        request,
      },
      {
        timeoutMs:
          request.action === "install" || request.action === "upgrade"
            ? 690_000
            : 70_000,
      },
    );
    return response;
  };
  const service = host.address();
  const cancel = (ticket: string): void => {
    if (
      service !== host.address() &&
      !sameHostIdentity(service, host.address())
    ) {
      return;
    }
    void send({ action: "cancel", ticket }).catch(() => {});
  };
  cleanup(() => {
    disposed = true;
    clearTimeout(timer);
    const login = pending();
    if (login) {
      cancel(login.ticket);
    }
    answer.set("");
  });
  const refresh = (): void => {
    props.listing.loadAccount(machine, runtime, true, profileId);
  };
  const failed = (reason: string): void => {
    error.set(`${uiText("failed")} · ${reason}`);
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
    const polling = request.action === "poll";
    const previousPromptId = pending()?.prompt?.id;
    busy.set(true);
    clearTimeout(timer);
    if (!polling) {
      confirm.set(undefined);
      answer.set("");
      choices.set(undefined);
      notice.set("");
      error.set("");
    }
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
      if (value.kind !== "pending" || value.prompt?.id !== previousPromptId) {
        answer.set("");
      }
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
              details: [`${value.installed} → ${value.latest}`],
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
          // Keep polling even while a manual-code prompt is shown so callback
          // completion, process failures, or timeouts still settle cleanly.
          timer = setTimeout(
            () => void run({ action: "poll", ticket: value.ticket }),
            1100,
          );
          break;
        case "done":
          notice.set(
            value.status === "cancelled"
              ? uiText("taskCancelled")
              : `${uiText("completed")} · ${value.status}`,
          );
          if (value.status !== "cancelled") {
            refresh();
            if (profileId === undefined) {
              void props.listing.refresh(machine);
            }
          }
          break;
      }
    } catch {
      if (!isDisposed()) {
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
  const button = (label: string, onPress: () => void): JSX.Element => (
    <Button
      label={label}
      tone="ghost"
      size={control.sm}
      disabled={busy()}
      onPress={onPress}
    />
  );
  const signIn = (): string =>
    profileId !== undefined &&
    profileId !== "" &&
    props.account.auth?.kind === "logged_in"
      ? tr("Sign in again", "重新登录")
      : tr("Sign in", "登录");
  const subject = (): string =>
    [runtime, props.profileLabel, machine.name].filter(Boolean).join(" · ");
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
                      `${tr("Preview install", "查看安装步骤")} · ${
                        line().description
                      }`,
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
              {button(tr("Upgrade", "升级"), () => {
                propose(tr("Upgrade", "升级"), { action: "upgrade" });
              })}
            </If>
            <If when={has("login")}>
              {button(signIn(), () => {
                propose(signIn(), { action: "login" });
              })}
            </If>
            <If
              when={has("logout") && props.account.auth?.kind !== "logged_out"}
            >
              {button(signOut(), () => {
                propose(signOut(), { action: "logout" });
              })}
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
          <SearchField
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
                  {provider().configured === true
                    ? ` · ${tr("Configured", "已配置")}`
                    : ""}
                </Label>
                <Each of={provider().methods}>
                  {(method) =>
                    button(method() === "api_key" ? "API key" : "OAuth", () => {
                      propose(
                        `${signIn()} · ${provider().name} · ${method()}`,
                        {
                          action: "login",
                          provider: provider().id,
                          method: method(),
                        },
                      );
                    })
                  }
                </Each>
                <If when={provider().configured && provider().canLogout}>
                  {button(signOut(), () => {
                    propose(`${signOut()} · ${provider().name}`, {
                      action: "logout",
                      provider: provider().id,
                    });
                  })}
                </If>
              </View>
            )}
          </Each>
          {button(uiText("close"), () => {
            choices.set(undefined);
          })}
        </If>
        <If when={confirm()}>
          {(choice) => (
            <View style={{ gap: space[4] }}>
              <Label variant="small">
                {`${choice().label} · ${subject()}`}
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
                {button(uiText("cancel"), () => {
                  confirm.set(undefined);
                })}
              </View>
            </View>
          )}
        </If>
        <If when={pending()}>
          {(login) => (
            <View style={{ gap: space[4] }}>
              <Label variant="small">
                {`${tr("Waiting for sign-in", "正在等待登录")} · ${
                  props.profileLabel !== undefined && props.profileLabel !== ""
                    ? `${props.profileLabel} · ${machine.name}`
                    : machine.name
                }`}
              </Label>
              <If when={profileId !== undefined}>
                <Label variant="caption" tone="muted">
                  {tr(
                    "Copy the link below to sign in with another browser profile or private window.",
                    "请复制下方链接，在独立浏览器配置文件或无痕窗口中完成登录。",
                  )}
                </Label>
              </If>
              <If when={login().url}>
                {(url) => (
                  <View style={buttons}>
                    <CopyButton
                      value={url()}
                      label={tr("Copy sign-in link", "复制登录链接")}
                      copiedLabel={tr("Link copied", "已复制链接")}
                      tone="plain"
                      size={control.sm}
                    />
                    {button(
                      tr("Open sign-in page", "打开登录页"),
                      () => void openUrl(url()),
                    )}
                  </View>
                )}
              </If>
              <If when={login().instructions}>
                <Selectable>
                  <Label variant="small">{login().instructions}</Label>
                </Selectable>
              </If>
              <If when={login().code}>
                <Selectable>
                  <Label variant="small">{login().code}</Label>
                </Selectable>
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
                            onSubmit={() => {
                              respond(answer());
                            }}
                            style={{ flex: 1 }}
                          />
                          {button(tr("Submit", "提交"), () => {
                            respond(answer());
                          })}
                        </View>
                      }
                    >
                      <Each of={ask().options ?? []}>
                        {(option) =>
                          button(option().label, () => {
                            respond(option().id);
                          })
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
          <Selectable>
            <Label variant="small" tone="warning">
              {error()}
            </Label>
          </Selectable>
        </If>
      </View>
    </If>
  );
}
