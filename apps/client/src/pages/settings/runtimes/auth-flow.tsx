import type {
  AgentRuntime,
  AgentRuntimeAccount,
  MachineView,
  RuntimeAction,
  RuntimeAdminRequest,
  RuntimeAdminResult,
  RuntimeProvider,
} from "@yuki/client-contracts";
import { cleanup, effect, openUrl, signal, View, type JSX } from "nsh";
import {
  Button,
  ConfirmDialog,
  CopyButton,
  Field,
  Label,
  SearchField,
  Selectable,
  border,
  colors,
  control,
  radius,
  row,
  space,
  weight,
} from "../../../ui";
import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { sameHostIdentity } from "../../../services/host-storage-key";
import { holdHostWhile } from "../host-switch";
import type { RuntimeListing } from "./listing";

export type { RuntimeListing } from "./listing";

type PendingLogin = Extract<RuntimeAdminResult, { kind: "pending" }>;
type ProviderChoices = Extract<RuntimeAdminResult, { kind: "providers" }>;
interface PlannedAction {
  request: RuntimeAdminRequest;
  label: string;
  details: string[];
}
interface SignOutTarget {
  providerId?: string;
  name: string;
}

function formatElapsed(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function submitLabelOf(
  kind: "secret" | "manual_code" | "select" | "text",
): string {
  if (kind === "secret") {
    return uiText("runtimeSaveApiKey");
  }
  if (kind === "manual_code") {
    return uiText("runtimeSubmitCode");
  }
  return uiText("runtimeSubmitAnswer");
}

export interface RuntimeAuthFlowProps {
  listing: RuntimeListing;
  machine: MachineView;
  runtime: AgentRuntime;
  runtimeLabel: string;
  account: AgentRuntimeAccount;
  installOnly?: boolean;
  phone: boolean;
  /** Present when managing an isolated account profile rather than the machine's default home. */
  profileId?: string;
  /** Optional display label for the isolated account profile. */
  profileLabel?: string;
  /** Immediately start sign-in when mounted (1-click sign-in from row or AgentEditor). */
  autoStartSignIn?: boolean;
  /** Called when sign-in, sign-out, install, or upgrade finishes. */
  onCompleted?: () => void;
}

/**
 * Interactive authentication and maintenance flow for a built-in runtime or
 * isolated account profile. Sign-in is 1-click (no extra confirm step); sign-out
 * confirms through `ConfirmDialog` with `tone="danger"`.
 */
export function RuntimeAuthFlow(props: RuntimeAuthFlowProps): JSX.Element {
  const host = useHost();
  const c = colors();
  const busy = signal(false);
  const pending = signal<PendingLogin | undefined>();
  const planned = signal<PlannedAction | undefined>();
  const signOutTarget = signal<SignOutTarget | undefined>();
  const choices = signal<ProviderChoices | undefined>();
  const filter = signal("");
  const notice = signal("");
  const error = signal("");
  const answer = signal("");
  const elapsed = signal(0);
  let autoStarted = false;
  let disposed = false;
  const isDisposed = (): boolean => disposed;
  let pollTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  let tickTimer: ReturnType<typeof setInterval> | undefined = undefined;

  holdHostWhile(() => busy() || pending() !== undefined || answer() !== "");

  const actions = (): RuntimeAction[] =>
    (props.account.actions ?? []).filter(
      (action) =>
        props.installOnly !== true || action === "plan" || action === "install",
    );
  const has = (action: RuntimeAction): boolean => actions().includes(action);
  const planLabel = (): string =>
    uiText(has("install") ? "runtimePreviewInstall" : "runtimeViewDiagnostics");
  const supported = (): boolean =>
    host.can("agents.runtimeAdmin") && actions().length > 0;
  const visibleProviders = (): RuntimeProvider[] => {
    const query = filter().trim().toLowerCase();
    return (choices()?.providers ?? []).filter((provider) =>
      `${provider.id} ${provider.name}`.toLowerCase().includes(query),
    );
  };

  const runtime = props.runtime;
  const machine = props.machine;
  const profileId = props.profileId;
  const service = host.address();

  const stopElapsed = (): void => {
    clearInterval(tickTimer);
    tickTimer = undefined;
  };

  const startElapsed = (): void => {
    if (tickTimer !== undefined) {
      return;
    }
    const startedAt = Date.now();
    elapsed.set(0);
    tickTimer = setInterval(() => {
      elapsed.set(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
  };

  const send = async (
    request: RuntimeAdminRequest,
  ): Promise<RuntimeAdminResult> => {
    const result = await host.call<RuntimeAdminResult>(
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
    return result;
  };

  const cancelTicket = async (ticket: string): Promise<void> => {
    if (
      service !== host.address() &&
      !sameHostIdentity(service, host.address())
    ) {
      return;
    }
    try {
      await send({ action: "cancel", ticket });
    } catch {
      // Ignore cancellation errors on teardown.
    }
  };

  cleanup(() => {
    disposed = true;
    clearTimeout(pollTimer);
    stopElapsed();
    const active = pending();
    if (active !== undefined) {
      void cancelTicket(active.ticket);
    }
    answer.set("");
  });

  const refreshAccount = (): void => {
    props.listing.loadAccount(machine, runtime, true, profileId);
  };

  const fail = (reason: string): void => {
    error.set(`${uiText("failed")} · ${reason}`);
    const active = pending();
    if (active !== undefined) {
      void cancelTicket(active.ticket);
    }
    pending.set(undefined);
    stopElapsed();
  };

  const handleResult = (
    value: RuntimeAdminResult,
    previousPromptId: string | undefined,
  ): void => {
    if (value.kind === "failed") {
      fail(value.reason);
      return;
    }
    pending.set(value.kind === "pending" ? value : undefined);
    if (value.kind !== "pending" || value.prompt?.id !== previousPromptId) {
      answer.set("");
    }
    if (value.kind !== "pending") {
      stopElapsed();
    }
    switch (value.kind) {
      case "account":
        break;
      case "plan":
        planned.set({
          label: has("install") ? uiText("runtimeInstall") : planLabel(),
          request: { action: "install", line: value.line, confirmed: true },
          details: [value.source, ...value.steps],
        });
        break;
      case "update":
        if (value.available && has("upgrade")) {
          planned.set({
            label: uiText("runtimeUpgrade"),
            request: { action: "upgrade", confirmed: true },
            details: [`${value.installed} → ${value.latest}`],
          });
        } else {
          notice.set(
            value.available
              ? `${value.installed} → ${value.latest}`
              : `${uiText("runtimeUpToDate")} · ${value.installed}`,
          );
        }
        break;
      case "providers":
        filter.set("");
        choices.set(value);
        break;
      case "pending":
        startElapsed();
        pollTimer = setTimeout(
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
          refreshAccount();
          if (profileId === undefined) {
            void props.listing.refreshRuntime(machine, runtime);
          }
          props.onCompleted?.();
        }
        break;
    }
  };

  async function run(request: RuntimeAdminRequest): Promise<void> {
    if (busy() || disposed) {
      return;
    }
    const polling = request.action === "poll";
    const previousPromptId = pending()?.prompt?.id;
    busy.set(true);
    clearTimeout(pollTimer);
    if (!polling) {
      planned.set(undefined);
      signOutTarget.set(undefined);
      answer.set("");
      choices.set(undefined);
      notice.set("");
      error.set("");
    }
    try {
      const value = await send(request);
      if (isDisposed()) {
        if (value.kind === "pending") {
          void cancelTicket(value.ticket);
        }
        return;
      }
      handleResult(value, previousPromptId);
    } catch {
      if (!isDisposed()) {
        fail(uiText("runtimeReachFailed"));
      }
    } finally {
      busy.set(false);
    }
  }

  effect(() => {
    if (
      props.autoStartSignIn === true &&
      !autoStarted &&
      supported() &&
      has("login") &&
      pending() === undefined
    ) {
      autoStarted = true;
      void run({ action: "login", confirmed: true });
    }
  });

  const respond = (text: string): void => {
    const active = pending();
    if (text.trim() === "" || active?.prompt === undefined) {
      return;
    }
    void run({
      action: "answer",
      ticket: active.ticket,
      promptId: active.prompt.id,
      answer: text,
    });
  };

  const signInLabel = (): string =>
    props.account.auth?.kind === "logged_in"
      ? uiText("runtimeSignInAgain")
      : uiText("signIn");

  const subject = (): string =>
    [props.runtimeLabel, props.profileLabel, machine.name]
      .filter((part): part is string => part !== undefined && part !== "")
      .join(" · ");

  const wrapRow = { ...row, flexWrap: "wrap" as const, gap: space[8] };

  return (
    <If when={supported()}>
      <View style={{ gap: space[8] }}>
        <If
          when={
            pending() === undefined &&
            planned() === undefined &&
            choices() === undefined
          }
        >
          <View style={wrapRow}>
            <If when={has("login")}>
              <Button
                label={signInLabel()}
                tone={
                  props.account.auth?.kind === "logged_in" ? "plain" : "primary"
                }
                size={control.sm}
                busy={busy()}
                onPress={() => void run({ action: "login", confirmed: true })}
              />
            </If>
            <If
              when={has("logout") && props.account.auth?.kind !== "logged_out"}
            >
              <Button
                label={uiText("runtimeSignOutEllipsis")}
                tone="ghost"
                size={control.sm}
                disabled={busy()}
                onPress={() => {
                  error.set("");
                  notice.set("");
                  signOutTarget.set({
                    name: props.profileLabel ?? props.runtimeLabel,
                  });
                }}
              />
            </If>
            <If when={has("plan")}>
              <If
                when={(props.account.lines?.length ?? 0) > 0}
                else={
                  <Button
                    label={planLabel()}
                    tone="plain"
                    size={control.sm}
                    disabled={busy()}
                    onPress={() => void run({ action: "plan" })}
                  />
                }
              >
                <Each of={props.account.lines ?? []}>
                  {(line) => (
                    <Button
                      label={`${planLabel()} · ${line().description}`}
                      tone="plain"
                      size={control.sm}
                      disabled={busy()}
                      onPress={() =>
                        void run({ action: "plan", line: line().line })
                      }
                    />
                  )}
                </Each>
              </If>
            </If>
            <If when={has("check")}>
              <Button
                label={uiText("runtimeCheckUpdates")}
                tone="ghost"
                size={control.sm}
                disabled={busy()}
                onPress={() => void run({ action: "check" })}
              />
            </If>
            <If when={has("upgrade") && !has("check")}>
              <Button
                label={uiText("runtimeUpgrade")}
                tone="ghost"
                size={control.sm}
                disabled={busy()}
                onPress={() => {
                  error.set("");
                  notice.set("");
                  planned.set({
                    label: uiText("runtimeUpgrade"),
                    request: { action: "upgrade", confirmed: true },
                    details: [],
                  });
                }}
              />
            </If>
            <If when={has("providers")}>
              <Button
                label={uiText("runtimeProviderAccounts")}
                tone="plain"
                size={control.sm}
                disabled={busy()}
                onPress={() => void run({ action: "providers" })}
              />
            </If>
            <If when={props.installOnly !== true}>
              <Button
                label={uiText("runtimeRefreshStatus")}
                tone="ghost"
                size={control.sm}
                disabled={busy()}
                onPress={refreshAccount}
              />
            </If>
          </View>
        </If>

        <If when={choices()}>
          <View style={{ gap: space[8] }}>
            <SearchField
              label={uiText("runtimeFindProvider")}
              value={filter()}
              onChange={(next) => {
                filter.set(next);
              }}
            />
            <If when={visibleProviders().length === 0}>
              <Label variant="small" tone="muted">
                {uiText("runtimeNoMatchingProviders")}
              </Label>
            </If>
            <Each of={visibleProviders()} key={(item) => item.id}>
              {(provider) => (
                <View style={wrapRow}>
                  <Label variant="small">
                    {provider().configured === true
                      ? `${provider().name} · ${uiText("runtimeProviderConfigured")}`
                      : provider().name}
                  </Label>
                  <Each of={provider().methods}>
                    {(method) => (
                      <Button
                        label={
                          method() === "api_key"
                            ? uiText("sourceApiKey")
                            : "OAuth"
                        }
                        tone="plain"
                        size={control.sm}
                        disabled={busy()}
                        onPress={() =>
                          void run({
                            action: "login",
                            provider: provider().id,
                            method: method(),
                            confirmed: true,
                          })
                        }
                      />
                    )}
                  </Each>
                  <If
                    when={
                      provider().configured === true && provider().canLogout
                    }
                  >
                    <Button
                      label={uiText("runtimeSignOutEllipsis")}
                      tone="ghost"
                      size={control.sm}
                      disabled={busy()}
                      onPress={() => {
                        signOutTarget.set({
                          providerId: provider().id,
                          name: provider().name,
                        });
                      }}
                    />
                  </If>
                </View>
              )}
            </Each>
            <View style={wrapRow}>
              <Button
                label={uiText("close")}
                tone="ghost"
                size={control.sm}
                onPress={() => {
                  choices.set(undefined);
                }}
              />
            </View>
          </View>
        </If>

        <If when={planned()}>
          {(plan) => (
            <View
              style={{
                gap: space[8],
                padding: space[12],
                borderWidth: border.hair,
                borderColor: c().border,
                borderRadius: radius.md,
                backgroundColor: c().surface,
              }}
            >
              <Label variant="small" weight={weight.medium}>
                {`${plan().label} · ${subject()}`}
              </Label>
              <Each of={plan().details}>
                {(detail) => (
                  <Label variant="caption" tone="muted">
                    {detail()}
                  </Label>
                )}
              </Each>
              <View style={wrapRow}>
                <If
                  when={plan().request.action !== "install" || has("install")}
                >
                  <Button
                    label={plan().label}
                    tone="primary"
                    size={control.sm}
                    busy={busy()}
                    onPress={() => void run(plan().request)}
                  />
                </If>
                <Button
                  label={uiText("cancel")}
                  tone="ghost"
                  exit
                  size={control.sm}
                  disabled={busy()}
                  onPress={() => {
                    planned.set(undefined);
                  }}
                />
              </View>
            </View>
          )}
        </If>

        <If when={pending()}>
          {(login) => (
            <View
              style={{
                gap: space[8],
                padding: space[12],
                borderWidth: border.hair,
                borderColor: c().border,
                borderRadius: radius.md,
                backgroundColor: c().surface,
              }}
            >
              <View
                style={{
                  ...row,
                  justifyContent: "space-between",
                  gap: space[8],
                }}
              >
                <Label variant="small" weight={weight.medium}>
                  {`${uiText(props.installOnly === true ? "runtimeInstalling" : "runtimeWaitingSignIn")} · ${
                    props.profileLabel !== undefined &&
                    props.profileLabel !== ""
                      ? `${props.profileLabel} · ${machine.name}`
                      : machine.name
                  }`}
                </Label>
                <Label variant="caption" tone="muted" mono>
                  {formatElapsed(elapsed())}
                </Label>
              </View>
              <If when={profileId !== undefined}>
                <Label variant="caption" tone="muted">
                  {uiText("runtimeIsolatedBrowserHint")}
                </Label>
              </If>
              <If when={login().url}>
                {(url) => (
                  <View style={wrapRow}>
                    <Button
                      label={uiText("openSignInPage")}
                      tone="primary"
                      size={control.sm}
                      onPress={() => void openUrl(url())}
                    />
                    <CopyButton
                      value={url()}
                      label={uiText("copyLink")}
                      copiedLabel={uiText("runtimeLinkCopied")}
                      tone="plain"
                      size={control.sm}
                    />
                  </View>
                )}
              </If>
              <If when={login().code}>
                {(code) => (
                  <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
                    <Selectable>
                      <Label
                        variant="body"
                        weight={weight.strong}
                        mono
                        tracking="code"
                      >
                        {code()}
                      </Label>
                    </Selectable>
                    <CopyButton
                      value={code()}
                      label={uiText("runtimeCopyCode")}
                      copiedLabel={uiText("runtimeCodeCopied")}
                      tone="plain"
                      size={control.sm}
                    />
                  </View>
                )}
              </If>
              <If when={login().instructions}>
                {(instructions) => (
                  <Selectable>
                    <Label variant="small" tone="muted">
                      {instructions()}
                    </Label>
                  </Selectable>
                )}
              </If>
              <If when={login().prompt}>
                {(ask) => (
                  <View style={{ gap: space[8] }}>
                    <Label variant="small">{ask().message}</Label>
                    <If
                      when={ask().kind === "select"}
                      else={
                        <View style={{ ...row, gap: space[8] }}>
                          <Field
                            label={ask().message}
                            value={answer()}
                            onChange={(next) => {
                              answer.set(next);
                            }}
                            masked={ask().kind === "secret"}
                            onSubmit={() => {
                              respond(answer());
                            }}
                            style={{ flex: 1 }}
                          />
                          <Button
                            label={submitLabelOf(ask().kind)}
                            tone="primary"
                            size={control.sm}
                            disabled={answer().trim() === "" || busy()}
                            onPress={() => {
                              respond(answer());
                            }}
                          />
                        </View>
                      }
                    >
                      <View style={wrapRow}>
                        <Each of={ask().options ?? []}>
                          {(option) => (
                            <Button
                              label={option().label}
                              tone="plain"
                              size={control.sm}
                              disabled={busy()}
                              onPress={() => {
                                respond(option().id);
                              }}
                            />
                          )}
                        </Each>
                      </View>
                    </If>
                  </View>
                )}
              </If>
              <View style={wrapRow}>
                <Button
                  label={uiText("cancel")}
                  tone="ghost"
                  exit
                  size={control.sm}
                  onPress={() =>
                    void run({ action: "cancel", ticket: login().ticket })
                  }
                />
              </View>
            </View>
          )}
        </If>

        <If when={busy() && pending() === undefined}>
          <Label variant="small" tone="muted">
            {uiText("modelReadLoading")}
          </Label>
        </If>
        <If when={notice() !== ""}>
          <Label variant="small" tone="muted">
            {notice()}
          </Label>
        </If>
        <If when={error() !== ""}>
          <Selectable>
            <Label variant="small" tone="warning">
              {error()}
            </Label>
          </Selectable>
        </If>
      </View>
      <If when={signOutTarget()}>
        {(target) => (
          <ConfirmDialog
            title={uiText("runtimeSignOutConfirmTitle", {
              name: target().name,
            })}
            description={uiText("runtimeSignOutConfirmDescription", {
              machine: machine.name,
            })}
            confirmLabel={uiText("signOut")}
            tone="danger"
            phone={props.phone}
            busy={busy()}
            modalFocus
            onConfirm={() => {
              const providerId = target().providerId;
              void run({
                action: "logout",
                ...(providerId === undefined ? {} : { provider: providerId }),
                confirmed: true,
              });
            }}
            onClose={() => {
              if (!busy()) {
                signOutTarget.set(undefined);
              }
            }}
          />
        )}
      </If>
    </If>
  );
}
