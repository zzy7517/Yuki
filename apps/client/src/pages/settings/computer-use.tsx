import type {
  ComputerUseApp,
  ComputerUseApproval,
  ComputerUseResults,
  ComputerUseStatus,
} from "@yuki/client-contracts";
import { computed, effect, signal, untracked, View, type JSX } from "nsh";
import {
  Button,
  colors,
  grow,
  Label,
  row,
  Screen as useScreen,
  SmoothScroll,
} from "../../components";
import { control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { canLoosenComputerUse } from "../../services/computer-use";
import { follow, relativeTime, useHost } from "../../services/host";
import {
  Callout,
  CheckControl,
  ProofCode,
  SettingCell,
  SettingGroup,
  SettingRow,
  StatusDot,
  ToggleSwitch,
} from "../../ui";
import { FieldDialog } from "../../ui/dialogs";
import { SettingsPageContainer } from "./layout";

/** The three ways the rules are loosened from this page, each asking for the code. */
type Loosening = "enable" | "auto" | "resume";

/** The two macOS permissions, as the host names them. */
type Permission = "accessibility" | "screenRecording";

/** What the banner over the page says. */
interface Banner {
  title: string;
  description?: string;
}

/** The dialog's words for a loosening: what is about to change, and the button that changes it. */
interface DialogWords {
  title: string;
  action: string;
}

/**
 * The banner over the page: the first thing standing in the way, as the host names it
 * (`status.problem`); nothing while an agent could be let loose. A helper that is there and not
 * started yet (`idle`) is nothing wrong, so it says nothing; a code this does not know is not
 * worded here, for the host's words are not invented.
 */
export function computerUseBanner(
  status: ComputerUseStatus,
): Banner | undefined {
  if (status.problem === null) {
    return undefined;
  }
  switch (status.problem) {
    case "helper_missing":
      return {
        title: uiText("computerUseProblemHelperMissing"),
        description: uiText("computerUseProblemHelperFix"),
      };
    case "helper_mismatch":
      return {
        title: uiText("computerUseProblemHelperMismatch"),
        description: uiText("computerUseProblemHelperFix"),
      };
    case "helper_error":
      return { title: uiText("computerUseProblemHelperError") };
    case "accessibility_missing":
      return {
        title: uiText("computerUseProblemAccessibility"),
        description: uiText("computerUseProblemAccessibilityFix"),
      };
    case "screen_recording_missing":
      return {
        title: uiText("computerUseProblemScreenRecording"),
        description: uiText("computerUseProblemScreenRecordingFix"),
      };
    case "screen_recording_expired":
      return {
        title: uiText("computerUseProblemExpired"),
        description: uiText("computerUseProblemExpiredFix"),
      };
    default:
      return undefined;
  }
}

/** What a line of an allowed app says under its name: its bundle id, who signed it, when it was last used. */
export function computerUseAppMeta(app: ComputerUseApp): string {
  const lastUsed =
    app.lastUsedAt === null
      ? uiText("computerUseNeverUsed")
      : uiText("computerUseLastUsed", { time: relativeTime(app.lastUsedAt) });
  return [
    app.bundleId,
    app.signer === undefined
      ? undefined
      : uiText("computerUseSigner", { signer: app.signer }),
    lastUsed,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** How a permission stands, as its row says: allowed, not yet, or not known yet. */
function permissionWord(allowed: boolean | undefined): string {
  if (allowed === undefined) {
    return uiText("computerUsePermissionUnknown");
  }
  return allowed
    ? uiText("computerUsePermissionAllowed")
    : uiText("computerUsePermissionMissing");
}

function dialogWords(kind: Loosening): DialogWords {
  switch (kind) {
    case "enable":
      return {
        title: uiText("computerUseEnableTitle"),
        action: uiText("computerUseEnableAction"),
      };
    case "auto":
      return {
        title: uiText("computerUseAutoTitle"),
        action: uiText("computerUseAutoAction"),
      };
    case "resume":
      return {
        title: uiText("computerUseResumeTitle"),
        action: uiText("computerUseResumeAction"),
      };
    default:
      return { title: "", action: "" };
  }
}

/**
 * Settings › Computer use: the host's engine for letting an agent operate the apps of the Mac
 * it runs on. Host-level: there is no machine to pick, for the helper is on the host's own Mac.
 *
 * Loosening the rules (turning the switch on, switching to "Don't ask", resuming) asks a person
 * to type the four digits the host shows here, which no agent can read; tightening (turning off,
 * asking again, pausing, revoking an app) asks nothing. Every control is drawn only where the
 * host declares its operation: a host with only `computerUse.status` has no helper to talk to,
 * and gets the description and the banner and nothing else.
 */
export function ComputerUseSettings(
  props: { phone?: boolean; header?: JSX.Element } = {},
): JSX.Element {
  const host = useHost();
  const c = colors();
  const layout = useScreen();
  const phone = (): boolean => props.phone ?? layout() === "phone";
  const can = (action: string): boolean => host.can(`computerUse.${action}`);
  const loosen = (): boolean =>
    canLoosenComputerUse(props.phone === true ? "phone" : layout());
  const buttonSize = (): number | undefined =>
    phone() ? control.md : undefined;
  follow((): string | undefined => (can("status") ? "computerUse" : undefined));

  const status = (): ComputerUseStatus | undefined =>
    host.section<ComputerUseStatus>("computerUse", "status");
  const apps = (): ComputerUseApp[] =>
    host.section<ComputerUseApp[]>("computerUse", "apps") ?? [];

  /**
   * The code to type: the one the published status carries. The same for as long as the host
   * runs, so every screen showing it agrees; nothing here keeps a code of its own.
   */
  const code = (): string | undefined => status()?.proofCode;

  /**
   * Asking for the status is what makes the host start its helper, or try again one that failed
   * to start: done once when the page opens (and when the host comes back), never on a timer.
   * Its answer is not used; the state the page shows is what the host publishes.
   */
  async function askStatus(): Promise<void> {
    try {
      await host.call<ComputerUseResults["status"]>(
        "computerUse",
        "status",
        {},
      );
    } catch {
      // How the helper stands is the published status's to say; the banner shows it.
    }
  }
  // Asked when the host is first there to ask and when it comes back, and at no other change:
  // the whole state moves with every frame the host sends. Untracked, for a call reads signals
  // on its way out, and none of them is a reason to ask again.
  const reachable = computed(
    (): boolean => host.state().status === "open" && can("status"),
  );
  effect((): void => {
    if (reachable()) {
      void untracked(askStatus);
    }
  });

  const busy = signal(false);
  const requesting = signal<Permission | undefined>();
  const revoking = signal<string | undefined>();
  const loosening = signal<Loosening | undefined>();
  const typed = signal("");
  const saving = signal(false);
  const failure = signal("");

  /** A write the host may refuse: said by the host's own error line, as every page's is. */
  async function write(work: () => Promise<unknown>): Promise<void> {
    if (busy()) {
      return;
    }
    busy.set(true);
    try {
      await host.action(work);
    } finally {
      busy.set(false);
    }
  }
  /** One call of the computer use target, as `host.action` takes it: a failure is the
      host's error line's to say. */
  function callOf(action: string, args: unknown): () => Promise<unknown> {
    return async (): Promise<unknown> => {
      const result = await host.call("computerUse", action, args);
      return result;
    };
  }
  function setEnabled(enabled: boolean): void {
    void write(callOf("setEnabled", { enabled }));
  }
  function setApproval(approval: ComputerUseApproval): void {
    void write(callOf("setApproval", { approval }));
  }
  function pause(): void {
    void write(callOf("pause", {}));
  }
  async function revoke(bundleId: string): Promise<void> {
    if (revoking() !== undefined) {
      return;
    }
    revoking.set(bundleId);
    try {
      await host.action(callOf("revokeApp", { bundleId }));
    } finally {
      revoking.set(undefined);
    }
  }
  async function requestPermission(kind: Permission): Promise<void> {
    if (requesting() !== undefined) {
      return;
    }
    requesting.set(kind);
    try {
      // The answer is the status again, which the host publishes as well.
      await host.action(callOf("requestPermission", { kind }));
    } finally {
      requesting.set(undefined);
    }
  }

  /** The one way to "Don't ask": loosening, so it asks for the code where that may be done. */
  function chooseApproval(next: ComputerUseApproval): void {
    if (next === (status()?.approval ?? "ask")) {
      return;
    }
    if (next === "auto") {
      if (loosen()) {
        open("auto");
      }
      return;
    }
    setApproval(next);
  }

  function open(kind: Loosening): void {
    typed.set("");
    failure.set("");
    loosening.set(kind);
  }
  /** What a loosening writes, once the code has been read back. */
  async function loosenWith(kind: Loosening, proof: string): Promise<unknown> {
    if (kind === "enable") {
      const result = await host.call("computerUse", "setEnabled", {
        enabled: true,
        proof,
      });
      return result;
    }
    if (kind === "auto") {
      const result = await host.call("computerUse", "setApproval", {
        approval: "auto",
        proof,
      });
      return result;
    }
    const result = await host.call("computerUse", "resume", { proof });
    return result;
  }
  async function save(): Promise<void> {
    const kind = loosening();
    const proof = typed().trim();
    if (kind === undefined || saving()) {
      return;
    }
    if (proof === "") {
      failure.set(uiText("computerUseProofRequired"));
      return;
    }
    // The code shown here is the one that counts: one that differs from it never reaches the
    // host, and is said at once.
    if (proof !== code()) {
      failure.set(uiText("computerUseProofWrong"));
      typed.set("");
      return;
    }
    saving.set(true);
    failure.set("");
    const refused = await host.action(async (): Promise<unknown> => {
      const result = await loosenWith(kind, proof);
      return result;
    });
    saving.set(false);
    if (refused !== undefined) {
      loosening.set(undefined);
      return;
    }
    // Refused, and the host said why: the code's own refusals in this client's words, any other
    // in the host's sentence, on the dialog's error line as on every page's.
    failure.set(host.error());
  }

  /** The switch's state, said where the switch itself cannot stand. */
  function offWord(): JSX.Element {
    return (
      <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
        <StatusDot color={c().faint} />
        <Label variant="small" tone="mutedInk" lines={1}>
          {uiText("computerUseStateOff")}
        </Label>
      </View>
    );
  }

  function enableHint(current: ComputerUseStatus): string {
    if (current.enabled) {
      return uiText("computerUseEnabledHint");
    }
    return loosen()
      ? uiText("computerUseEnableHint")
      : uiText("computerUseEnableElsewhere");
  }

  /** The pause row's one line: what pausing does, or that the person paused it and where to resume. */
  function pauseHint(current: ComputerUseStatus): string {
    if (!current.paused) {
      return uiText("computerUsePauseHint");
    }
    // Only a person pauses it, from this page.
    const why = uiText("computerUsePausedUser");
    if (loosen() && can("resume")) {
      return why;
    }
    return `${why} · ${uiText("computerUseResumeElsewhere")}`;
  }

  function permissionColor(allowed: boolean | undefined): string {
    if (allowed === undefined) {
      return c().faint;
    }
    return allowed ? c().green : c().warning;
  }

  function permissionRow(
    current: ComputerUseStatus,
    kind: Permission,
  ): JSX.Element {
    const accessibility = kind === "accessibility";
    const allowed = current.permissions?.[kind];
    return (
      <SettingRow
        testID={`computer-use-${kind}`}
        name={uiText(
          accessibility
            ? "computerUseAccessibility"
            : "computerUseScreenRecording",
        )}
        hint={uiText(
          accessibility
            ? "computerUseAccessibilityHint"
            : "computerUseScreenRecordingHint",
        )}
      >
        <View style={{ ...row, gap: space[8], flexShrink: 0 }}>
          <StatusDot color={permissionColor(allowed)} />
          <Label variant="small" tone="mutedInk" lines={1}>
            {permissionWord(allowed)}
          </Label>
          {/* Allowed, there is nothing left to ask for; one that is not gets its button. */}
          <If when={allowed === false}>
            <Button
              label={uiText(
                accessibility
                  ? "computerUseAskPermission"
                  : "computerUseOpenSettings",
              )}
              tone="plain"
              size={buttonSize()}
              busy={requesting() === kind}
              disabled={requesting() !== undefined}
              onPress={(): void => {
                void requestPermission(kind);
              }}
            />
          </If>
        </View>
      </SettingRow>
    );
  }

  function approvalOption(
    current: ComputerUseStatus,
    value: ComputerUseApproval,
  ): JSX.Element {
    const ask = value === "ask";
    const label = uiText(
      ask ? "computerUseApprovalAsk" : "computerUseApprovalAuto",
    );
    return (
      <SettingCell testID={`computer-use-approval-${value}`}>
        <CheckControl
          role="radio"
          label={label}
          checked={current.approval === value}
          disabled={busy()}
          onChange={(checked): void => {
            if (checked) {
              chooseApproval(value);
            }
          }}
          size={icon.md}
          style={{
            ...row,
            alignItems: "flex-start",
            minHeight: control.touch,
            paddingHorizontal: space[16],
            paddingVertical: space[12],
            gap: space[12],
            cursor: busy() ? "default" : "pointer",
          }}
        >
          <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
            <Label weight={weight.medium}>{label}</Label>
            <Label variant="small" tone="muted">
              {uiText(
                ask
                  ? "computerUseApprovalAskHint"
                  : "computerUseApprovalAutoHint",
              )}
            </Label>
          </View>
        </CheckControl>
      </SettingCell>
    );
  }

  return (
    <>
      <SmoothScroll
        style={grow}
        scrollbar={false}
        testID="computer-use-settings"
      >
        <SettingsPageContainer phone={phone()}>
          {props.header}
          <If when={status()}>
            {(read): JSX.Element => {
              const current = (): ComputerUseStatus => read();
              const banner = (): Banner | undefined =>
                computerUseBanner(current());
              return (
                <>
                  <If when={banner()}>
                    {(shown): JSX.Element => (
                      <Callout
                        tone="warning"
                        title={shown().title}
                        description={shown().description}
                        style={{
                          marginHorizontal: space[16],
                          marginBottom: space[12],
                        }}
                      />
                    )}
                  </If>
                  <If when={can("setEnabled") || can("pause") || can("resume")}>
                    <SettingGroup testID="computer-use-general">
                      <If when={can("setEnabled")}>
                        <SettingRow
                          testID="computer-use-enable"
                          name={uiText("computerUseEnable")}
                          hint={enableHint(current())}
                        >
                          {/* Off where it cannot be turned on, the switch is not drawn: the row
                              says it is off and where to turn it on. On, it can still be turned
                              off. */}
                          <If
                            when={loosen() || current().enabled}
                            else={offWord()}
                          >
                            <ToggleSwitch
                              testID="computer-use-switch"
                              label={uiText("computerUseEnable")}
                              checked={current().enabled}
                              disabled={busy()}
                              onChange={(enabled): void => {
                                if (!enabled) {
                                  setEnabled(false);
                                } else if (loosen()) {
                                  open("enable");
                                }
                              }}
                            />
                          </If>
                        </SettingRow>
                      </If>
                      <If
                        when={
                          loosen() &&
                          (can("setEnabled") ||
                            can("setApproval") ||
                            can("resume"))
                        }
                      >
                        <SettingRow
                          testID="computer-use-proof"
                          name={uiText("computerUseProofRow")}
                          hint={uiText("computerUseProofHint")}
                        >
                          <Label
                            variant="subtitle"
                            mono
                            tracking="code"
                            weight={weight.strong}
                          >
                            {code()}
                          </Label>
                        </SettingRow>
                      </If>
                      <If when={can("pause") || can("resume")}>
                        <SettingRow
                          testID="computer-use-pause"
                          name={uiText("computerUsePauseRow")}
                          hint={pauseHint(current())}
                        >
                          <View
                            style={{ ...row, gap: space[8], flexShrink: 0 }}
                          >
                            <If when={current().paused}>
                              <StatusDot color={c().warning} />
                              <Label variant="small" tone="mutedInk" lines={1}>
                                {uiText("computerUseStatePaused")}
                              </Label>
                            </If>
                            <If
                              when={
                                current().paused
                                  ? loosen() && can("resume")
                                  : can("pause")
                              }
                            >
                              <Button
                                label={uiText(
                                  current().paused
                                    ? "computerUseResume"
                                    : "computerUsePause",
                                )}
                                tone="plain"
                                size={buttonSize()}
                                busy={busy()}
                                disabled={busy()}
                                onPress={(): void => {
                                  if (current().paused) {
                                    open("resume");
                                  } else {
                                    pause();
                                  }
                                }}
                              />
                            </If>
                          </View>
                        </SettingRow>
                      </If>
                    </SettingGroup>
                  </If>
                  <If when={can("requestPermission")}>
                    <SettingGroup
                      title={uiText("computerUsePermissionsGroup")}
                      testID="computer-use-permissions"
                    >
                      {permissionRow(current(), "accessibility")}
                      {permissionRow(current(), "screenRecording")}
                    </SettingGroup>
                  </If>
                  <If when={can("setApproval")}>
                    <SettingGroup
                      title={uiText("computerUseApprovalGroup")}
                      testID="computer-use-approval"
                    >
                      {approvalOption(current(), "ask")}
                      {/* "Don't ask" is the loosening way: not offered where the code cannot
                          be typed; chosen already, it can be left. */}
                      <If
                        when={loosen() || current().approval === "auto"}
                        else={
                          <SettingCell
                            testID="computer-use-approval-elsewhere"
                            style={{
                              paddingHorizontal: space[16],
                              paddingVertical: space[12],
                            }}
                          >
                            <Label variant="small" tone="muted">
                              {uiText("computerUseApprovalElsewhere")}
                            </Label>
                          </SettingCell>
                        }
                      >
                        {approvalOption(current(), "auto")}
                      </If>
                    </SettingGroup>
                  </If>
                  <If when={can("revokeApp")}>
                    <SettingGroup
                      title={uiText("computerUseAppsGroup")}
                      testID="computer-use-apps"
                    >
                      <If
                        when={apps().length > 0}
                        else={
                          <SettingCell
                            testID="computer-use-apps-empty"
                            style={{
                              paddingHorizontal: space[16],
                              paddingVertical: space[12],
                            }}
                          >
                            <Label variant="small" tone="muted">
                              {uiText("computerUseAppsEmpty")}
                            </Label>
                          </SettingCell>
                        }
                      >
                        <Each of={apps()} key={(app): string => app.bundleId}>
                          {(app, index): JSX.Element => (
                            <SettingCell
                              testID={`computer-use-app-${index()}`}
                              style={{
                                ...row,
                                gap: space[12],
                                paddingHorizontal: space[16],
                                paddingVertical: space[12],
                              }}
                            >
                              <View
                                style={{ flex: 1, minWidth: 0, gap: space[2] }}
                              >
                                <Label lines={1}>{app().appName}</Label>
                                <Label
                                  variant="small"
                                  tone="muted"
                                  mono
                                  lines={1}
                                >
                                  {computerUseAppMeta(app())}
                                </Label>
                              </View>
                              <Button
                                label={uiText("computerUseRevoke")}
                                accessibilityLabel={uiText(
                                  "computerUseRevokeApp",
                                  { app: app().appName },
                                )}
                                tone="plain"
                                size={buttonSize()}
                                busy={revoking() === app().bundleId}
                                disabled={revoking() !== undefined}
                                onPress={(): void => {
                                  void revoke(app().bundleId);
                                }}
                              />
                            </SettingCell>
                          )}
                        </Each>
                      </If>
                    </SettingGroup>
                  </If>
                </>
              );
            }}
          </If>
        </SettingsPageContainer>
      </SmoothScroll>
      <If when={loosening()}>
        {(kind): JSX.Element => (
          <FieldDialog
            title={dialogWords(kind()).title}
            label={uiText("computerUseProofField")}
            value={typed()}
            phone={phone()}
            busy={saving()}
            valid={typed().trim() !== ""}
            saveLabel={dialogWords(kind()).action}
            error={failure() === "" ? undefined : failure()}
            description={
              <View style={{ gap: space[8] }}>
                <Label variant="small" tone="muted">
                  {uiText("computerUseProofWhy")}
                </Label>
                {/* The dialog covers the page, so the code to type is shown here too. */}
                <ProofCode code={code() ?? ""} />
              </View>
            }
            onChange={(text): void => {
              typed.set(text);
            }}
            onSave={(): void => {
              void save();
            }}
            onClose={(): void => {
              loosening.set(undefined);
            }}
          />
        )}
      </If>
    </>
  );
}
