import type {
  SshConfigHostResolved,
  SshConfigHostView,
  SshHostResults,
  SshHostView,
} from "@yuki/client-contracts";
import { type JSX, type ViewStyle, cleanup, effect, signal, View } from "nsh";

import { showToast } from "../../../components/toast";
import { shownWhile } from "../../../ui/pending";

import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import {
  DEFAULT_PORT,
  parseSshTarget,
  sshAddress,
  sshFailure,
  useSshConnections,
} from "../../../services/ssh-hosts";
import {
  Callout,
  createFieldValidation,
  Disclosure,
  FormField,
  Button,
  colors,
  dialogWidth,
  Field,
  grow,
  Icon,
  Label,
  Modal,
  row,
  Selectable,
  SmoothScroll,
  textFaces,
  textStyle,
  Badge,
  SearchField,
  control,
  icon,
  opacity,
  space,
  weight,
} from "../../../ui";

/** The dialog's height off phones: the form, Advanced or the alias picker scroll within. */
const dialogHeight = 520;
/** The footer bar with the form's buttons. */
const footerHeight = 56;
/** A row of one alias in the picker: a name, its address, and maybe its key. */
const aliasRowHeight = 64;

/**
 * Add an SSH host, or edit one (after orca's Add SSH host): a name, the host or an ssh config
 * alias, the user, the port, an identity file (empty is the agent's), and under Advanced a
 * proxy command and a jump host, each with a word of what it is (a proxy command runs in a
 * shell on this computer; the two are one way in, not two). One alias of `~/.ssh/config`
 * fills the form in, as `ssh -G` resolves it, from a page of its own where every alias not
 * added yet can be imported at once. Adding connects to nothing: the host is connected, or a
 * connection tested, from its row.
 */
export function SshHostForm(props: {
  phone: boolean;
  editing?: SshHostView | undefined;
  onClose: () => void;
  /** The host that was added, or saved as changed. */
  onSaved?: (host: SshHostView) => void;
}): JSX.Element {
  const host = useHost();
  const keeps = useSshConnections();
  const c = colors();
  const type = textFaces();
  const phone = (): boolean => props.phone;
  const editing = (): SshHostView | undefined => props.editing;
  const page = signal<"form" | "config">("form");
  const name = signal(props.editing?.name ?? "");
  const target = signal(props.editing?.host ?? "");
  const username = signal(props.editing?.username ?? "");
  const port = signal(String(props.editing?.port ?? DEFAULT_PORT));
  const identityFile = signal(props.editing?.identityFile ?? "");
  const proxyCommand = signal(props.editing?.proxyCommand ?? "");
  const jumpHost = signal(props.editing?.jumpHost ?? "");
  const advanced = signal(
    (props.editing?.proxyCommand ?? "") !== "" ||
      (props.editing?.jumpHost ?? "") !== "",
  );
  /** The keys the config names for the alias last filled in, shown under the identity file. */
  const configKeys = signal<string[]>([]);
  /** The aliases of ~/.ssh/config: undefined while read, null when they could not be. */
  const config = signal<SshConfigHostView[] | null | undefined>();
  /** Said to be being read only once that has lasted a moment (DESIGN §12); the button that needs them is closed from the first moment. */
  const reading = shownWhile(
    () => page() === "config" && config() === undefined,
  );
  const filter = signal("");
  const busy = signal(false);
  /** Why the host refused what was sent, or why an alias could not be read. */
  const failure = signal<string | undefined>();
  let alive = true;
  cleanup(() => {
    alive = false;
  });

  const portNumber = (): number => Number(port().trim());
  const portOk = (): boolean =>
    /^\d+$/u.test(port().trim()) && portNumber() >= 1 && portNumber() <= 65_535;
  const hostField = createFieldValidation(() =>
    target().trim() ? undefined : uiText("sshHostRequired"),
  );
  const portField = createFieldValidation(() =>
    portOk() ? undefined : uiText("sshPortRange"),
  );
  const valid = (): boolean => hostField.valid() && portField.valid();
  /** Return from the alias picker to the form, clearing any blur error from leaving the form. */
  const backToForm = (): void => {
    hostField.reset();
    page.set("form");
  };
  const close = (): void => {
    if (busy()) {
      return;
    }
    props.onClose();
  };

  /** The aliases of ~/.ssh/config, read when the picker is opened (never before, as opening the form is no reason to run `ssh -G` over them). */
  async function readConfig(): Promise<void> {
    if (!host.can("sshHosts.configHosts")) {
      config.set([]);
      return;
    }
    config.set(undefined);
    const result = await host.action(() =>
      host.call<SshHostResults["configHosts"]>("sshHosts", "configHosts", {}),
    );
    if (alive) {
      config.set(result?.hosts ?? null);
    }
  }
  effect(() => {
    if (page() === "config" && config() === undefined) {
      void readConfig();
    }
  });

  /** An alias as `ssh -G` resolves it fills the form in. The identity file is left empty, so that every key the config names for the alias is offered, as orca's form does. */
  async function fill(alias: string): Promise<void> {
    if (busy()) {
      return;
    }
    busy.set(true);
    failure.set(undefined);
    try {
      const resolved = await host.call<SshConfigHostResolved>(
        "sshHosts",
        "resolveConfigHost",
        { alias },
      );
      // The alias is what ssh is given: everything the config says of it still applies.
      target.set(resolved.alias);
      username.set(resolved.username);
      port.set(String(resolved.port));
      proxyCommand.set(resolved.proxyCommand);
      jumpHost.set(resolved.jumpHost);
      if (resolved.proxyCommand !== "" || resolved.jumpHost !== "") {
        advanced.set(true);
      }
      identityFile.set("");
      configKeys.set(resolved.identityFiles);
      if (name().trim() === "") {
        name.set(resolved.alias);
      }
      hostField.reset();
      portField.reset();
      page.set("form");
      showToast({ title: uiText("sshConfigFilled", { alias }) });
    } catch (problem) {
      hostField.reset();
      page.set("form");
      failure.set(sshFailure(problem));
    } finally {
      busy.set(false);
    }
  }

  /** Every new alias not added yet (skipping ones previously removed by the user). */
  async function importAll(): Promise<void> {
    const aliases = (config() ?? [])
      .filter((one) => !one.alreadyAdded && one.previouslyRemoved !== true)
      .map((one) => one.alias);
    if (aliases.length === 0 || busy()) {
      return;
    }
    busy.set(true);
    failure.set(undefined);
    try {
      const result = await host.action(() =>
        host.call<SshHostResults["importConfig"]>("sshHosts", "importConfig", {
          aliases,
        }),
      );
      if (result !== undefined) {
        showToast({
          title: uiText(
            result.added === 1 ? "sshHostsImportedOne" : "sshHostsImported",
            { count: result.added },
          ),
          tone: "green",
        });
        props.onClose();
      }
    } finally {
      busy.set(false);
    }
  }

  async function save(): Promise<void> {
    if (busy()) {
      return;
    }
    hostField.reveal();
    portField.reveal();
    if (!valid()) {
      return;
    }
    busy.set(true);
    failure.set(undefined);
    // A user or a port typed with the host fills the field left as it was (orca's form).
    const typed = parseSshTarget(target());
    const portDefault =
      port().trim() === "" || port().trim() === String(DEFAULT_PORT);
    const fields = {
      name: name().trim(),
      host: typed?.host ?? target().trim(),
      port:
        typed?.port !== undefined && portDefault ? typed.port : portNumber(),
      username: username().trim() || (typed?.username ?? "") || "",
      identityFile: identityFile().trim(),
      proxyCommand: proxyCommand().trim(),
      jumpHost: jumpHost().trim(),
    };
    try {
      let saved: SshHostView;
      if (editing() !== undefined) {
        saved = (
          await host.call<SshHostResults["update"]>("sshHosts", "update", {
            hostId: editing()!.id,
            ...fields,
          })
        ).host;
      } else {
        const result = await host.call<SshHostResults["add"]>(
          "sshHosts",
          "add",
          fields,
        );
        saved = result.host;
        showToast({
          title: uiText(
            result.existed ? "sshHostAddedAlready" : "sshHostAdded",
            { name: result.host.name },
          ),
          tone: result.existed ? "blue" : "green",
        });
      }
      props.onSaved?.(saved);
      props.onClose();
    } catch (problem) {
      failure.set(sshFailure(problem));
    } finally {
      busy.set(false);
    }
  }

  const field = {
    height: phone() ? control.touch : control.lg,
    paddingHorizontal: space[12],
    ...textStyle(type("small")),
    borderColor: c().strong,
  };
  /** A field above its box, with a hint under it. */
  const fieldBox = (
    label: string,
    hint: string | undefined,
    box: JSX.Element,
    error?: () => string | undefined,
  ): JSX.Element => (
    <FormField label={label} hint={hint} error={error?.()}>
      {box}
    </FormField>
  );
  /** A field's share of a row off a phone; the whole width on one. */
  const cell = (share: number): ViewStyle =>
    phone() ? { width: "100%" } : { flex: share, minWidth: 0 };
  const notAdded = (): number =>
    (config() ?? []).filter(
      (one) => !one.alreadyAdded && one.previouslyRemoved !== true,
    ).length;
  const aliases = (): SshConfigHostView[] => {
    const words = filter().trim().toLowerCase();
    const all = config() ?? [];
    return words
      ? all.filter(
          (one) =>
            one.alias.toLowerCase().includes(words) ||
            one.hostname.toLowerCase().includes(words),
        )
      : all;
  };
  const addressOf = (one: SshConfigHostView): string =>
    sshAddress({
      host: one.hostname,
      port: one.port,
      username: one.username,
    });
  const title = (): string =>
    page() === "config"
      ? uiText("sshConfigPickerTitle")
      : uiText(editing() ? "sshHostEditTitle" : "sshHostAddTitle");
  const canFill = (): boolean =>
    !editing() &&
    host.can("sshHosts.configHosts") &&
    host.can("sshHosts.resolveConfigHost");
  const size = (): 28 | 44 => (phone() ? control.touch : control.md);

  /** The way to the config's aliases, at the footer's left. */
  const fillButton = (): JSX.Element => (
    <Button
      label={uiText("sshFromConfigPicker")}
      tone="ghost"
      labelTone="muted"
      hoverTone="ink"
      size={size()}
      disabled={busy()}
      style={{
        marginRight: phone() ? 0 : "auto",
        alignSelf: phone() ? "flex-start" : undefined,
      }}
      onPress={() => {
        failure.set(undefined);
        page.set("config");
      }}
    />
  );

  const picker = (): JSX.Element => (
    <>
      <SmoothScroll style={grow} scrollbar={false}>
        <View
          style={{
            paddingHorizontal: space[16],
            paddingTop: space[16],
            gap: space[12],
          }}
        >
          <Label variant="small" tone="muted">
            {uiText("sshConfigPickerHint")}
          </Label>
          <SearchField
            label={uiText("sshFilterHosts")}
            placeholder={uiText("sshConfigFilterPlaceholder")}
            value={filter()}
            autoFocus={!phone()}
            onChange={filter.set}
            inputStyle={{
              ...field,
              paddingLeft: space[12],
              backgroundColor: c().canvas,
            }}
          />
          <If when={reading()}>
            <Label variant="small" tone="muted">
              {uiText("sshConfigReading")}
            </Label>
          </If>
          <If when={config() === null}>
            <Callout
              tone="danger"
              inline
              title={uiText("sshConfigFailed")}
              actions={
                <Button
                  label={uiText("retry")}
                  tone="ghost"
                  size={control.sm}
                  labelTone="muted"
                  hoverTone="ink"
                  onPress={() => void readConfig()}
                />
              }
            />
          </If>
          <If when={config()?.length === 0}>
            <View style={{ gap: space[4] }}>
              <Label variant="small" tone="mutedInk">
                {uiText("sshNoConfigHosts")}
              </Label>
              <Label variant="small" tone="muted">
                {uiText("sshConfigNoHostsHint")}
              </Label>
            </View>
          </If>
          <If when={(config()?.length ?? 0) > 0 && aliases().length === 0}>
            <View style={{ gap: space[4] }}>
              <Label variant="small" tone="mutedInk">
                {uiText("sshConfigNoMatch")}
              </Label>
              <Label variant="small" tone="muted">
                {uiText("sshConfigNoMatchHint")}
              </Label>
            </View>
          </If>
        </View>
        {/* The aliases, each with its address and the key the config names for it; one added
            already is whole disabled, and says so. While one is being filled in, or all added,
            none is to be pressed. */}
        <Each of={aliases()} key={(one) => one.alias}>
          {(one, index) => {
            const closed = (): boolean => one().alreadyAdded || busy();
            return (
              <View
                role="button"
                accessibilityLabel={one().alias}
                accessibilityState={{ disabled: closed() }}
                onPress={closed() ? undefined : () => void fill(one().alias)}
                hoverStyle={
                  closed() ? undefined : { backgroundColor: c().selected }
                }
                style={{
                  ...row,
                  alignItems: "flex-start",
                  minHeight: aliasRowHeight,
                  marginTop: index() === 0 ? space[12] : 0,
                  paddingHorizontal: space[16],
                  paddingVertical: space[8],
                  gap: space[12],
                  borderBottomWidth: 1,
                  borderColor: c().border,
                  cursor: closed() ? "default" : "pointer",
                  opacity: closed() ? opacity.disabled : 1,
                }}
              >
                <View style={{ width: icon.md, paddingTop: space[4] }}>
                  <Icon name="terminal" size={icon.md} tone="muted" />
                </View>
                <View style={{ ...grow, gap: space[2] }}>
                  <View style={{ ...row, gap: space[8] }}>
                    <Label lines={1} weight={weight.strong}>
                      {one().alias}
                    </Label>
                    <If when={one().alreadyAdded}>
                      <Badge label={uiText("sshAlreadyAdded")} tone="green" />
                    </If>
                  </View>
                  <Label variant="small" tone="mutedInk" lines={1}>
                    {addressOf(one())}
                  </Label>
                  <If when={one().identityFile}>
                    <Label variant="caption" tone="muted" lines={1}>
                      {one().identityFile}
                    </Label>
                  </If>
                </View>
              </View>
            );
          }}
        </Each>
      </SmoothScroll>
      <View
        style={{
          ...row,
          height: phone() ? undefined : footerHeight,
          minHeight: footerHeight,
          justifyContent: "space-between",
          alignItems: "center",
          gap: space[8],
          paddingHorizontal: space[16],
          paddingVertical: phone() ? space[12] : 0,
          borderTopWidth: 1,
          borderColor: c().border,
        }}
      >
        <Button
          label={
            notAdded() > 0
              ? uiText("sshConfigAddAll", { count: notAdded() })
              : uiText("sshConfigNoNew")
          }
          tone={notAdded() > 0 ? "primary" : "plain"}
          size={size()}
          busy={busy()}
          disabled={
            notAdded() === 0 ||
            config() === undefined ||
            config() === null ||
            !host.can("sshHosts.importConfig")
          }
          onPress={() => void importAll()}
        />
        <Button
          label={uiText("back")}
          tone="ghost"
          size={size()}
          disabled={busy()}
          onPress={backToForm}
        />
      </View>
    </>
  );

  const form = (): JSX.Element => (
    <>
      <SmoothScroll style={grow} scrollbar={false}>
        <View
          style={{
            padding: space[16],
            gap: space[16],
            ...(phone() ? { flexDirection: "column" as const } : {}),
          }}
        >
          <If when={editing() === undefined && keeps()}>
            <Label variant="small" tone="muted">
              {uiText("sshSigninNote")}
            </Label>
          </If>
          <If when={editing() === undefined && !keeps()}>
            <Label variant="small" tone="muted">
              {uiText("sshKeysOnly")}
            </Label>
          </If>
          <If when={editing() !== undefined}>
            <Label variant="small" tone="muted">
              {uiText("sshChangesApply")}
            </Label>
          </If>
          {/* Two columns off a phone (orca's grid): the name and the host, the user and the
              port; the identity file and Advanced take the whole width. A phone stacks them. */}
          <View
            style={{
              ...row,
              flexDirection: phone() ? "column" : "row",
              gap: space[16],
              alignItems: "stretch",
            }}
          >
            <View style={cell(1)}>
              {fieldBox(
                uiText("sshHostNameLabel"),
                undefined,
                <Field
                  label={uiText("sshHostNameLabel")}
                  placeholder={uiText("sshHostNamePlaceholder")}
                  value={name()}
                  onChange={name.set}
                  style={field}
                />,
              )}
            </View>
            <View style={cell(2)}>
              {fieldBox(
                `${uiText("sshHostField")} *`,
                undefined,
                <Field
                  label={uiText("sshHostField")}
                  placeholder={uiText("sshHostPlaceholder")}
                  value={target()}
                  // The field a person starts with, focused as the form opens off a phone.
                  autoFocus={!phone()}
                  onChange={target.set}
                  onSubmit={() => void save()}
                  invalid={(hostField.error() ?? "") !== ""}
                  onBlur={() => {
                    if (page() === "form") {
                      hostField.reveal();
                    }
                  }}
                  style={field}
                />,
                hostField.error,
              )}
            </View>
          </View>
          <View
            style={{
              ...row,
              flexDirection: phone() ? "column" : "row",
              gap: space[16],
              alignItems: "stretch",
            }}
          >
            <View style={cell(1)}>
              {fieldBox(
                uiText("sshUsername"),
                undefined,
                <Field
                  label={uiText("sshUsername")}
                  placeholder="deploy"
                  value={username()}
                  onChange={username.set}
                  style={field}
                />,
              )}
            </View>
            <View style={cell(1)}>
              {fieldBox(
                uiText("sshPort"),
                undefined,
                <Field
                  label={uiText("sshPort")}
                  placeholder={String(DEFAULT_PORT)}
                  value={port()}
                  onChange={port.set}
                  invalid={(portField.error() ?? "") !== ""}
                  onBlur={() => {
                    if (page() === "form") {
                      portField.reveal();
                    }
                  }}
                  onSubmit={() => void save()}
                  style={field}
                />,
                portField.error,
              )}
            </View>
          </View>
          {fieldBox(
            uiText("sshIdentityFile"),
            uiText("sshIdentityHint"),
            <Field
              label={uiText("sshIdentityFile")}
              placeholder="~/.ssh/id_ed25519"
              value={identityFile()}
              onChange={identityFile.set}
              style={field}
            />,
          )}
          <If when={configKeys().length > 0}>
            <Selectable>
              <Label variant="small" tone="muted">
                {uiText("sshConfigKeys", { keys: configKeys().join(", ") })}
              </Label>
            </Selectable>
          </If>
          {/* Above Advanced, not under it: with Advanced open the form is taller than the
              dialog, and a refusal the host makes of one of its two fields (both ways in at
              once) would be out of sight when "Add host" seems to do nothing. */}
          <If when={failure()}>
            {(why) => <Callout tone="danger" inline title={why()} />}
          </If>
          <Disclosure.Root open={advanced} onOpenChange={advanced.set}>
            <Disclosure.Trigger
              label={uiText("sshAdvanced")}
              style={{ paddingVertical: space[4] }}
            />
            <Disclosure.Content>
              <View style={{ gap: space[16], paddingTop: space[8] }}>
                {/* Each says what it is: a proxy command is run in a shell on this computer, and the two are one way in, not two. */}
                {fieldBox(
                  uiText("sshProxyCommand"),
                  uiText("sshProxyCommandHint"),
                  <Field
                    label={uiText("sshProxyCommand")}
                    placeholder="nc %h %p"
                    value={proxyCommand()}
                    onChange={proxyCommand.set}
                    style={field}
                  />,
                )}
                {fieldBox(
                  uiText("sshJumpHost"),
                  uiText("sshJumpHostHint"),
                  <Field
                    label={uiText("sshJumpHost")}
                    placeholder="user@bastion"
                    value={jumpHost()}
                    onChange={jumpHost.set}
                    style={field}
                  />,
                )}
              </View>
            </Disclosure.Content>
          </Disclosure.Root>
        </View>
      </SmoothScroll>
      {/* Off a phone, the config's button at the left and the two others at the right; on a
          phone the three have not the width for one row, and the config's goes above. */}
      <View
        style={{
          flexDirection: phone() ? "column" : "row",
          justifyContent: "flex-end",
          alignItems: phone() ? "stretch" : "center",
          gap: space[8],
          paddingHorizontal: space[16],
          paddingVertical: space[12],
          borderTopWidth: 1,
          borderColor: c().border,
        }}
      >
        <If when={phone()}>
          <If when={canFill()}>{fillButton()}</If>
        </If>
        <View
          style={{
            ...row,
            justifyContent: "flex-end",
            alignItems: "center",
            gap: space[8],
          }}
        >
          <If when={!phone()}>{canFill() ? fillButton() : undefined}</If>
          <Button
            label={uiText("cancel")}
            exit
            tone="ghost"
            size={size()}
            disabled={busy()}
            onPress={close}
          />
          <Button
            label={uiText(editing() ? "save" : "sshAddHost")}
            tone="primary"
            size={size()}
            busy={busy()}
            disabled={!valid()}
            onPress={() => void save()}
          />
        </View>
      </View>
    </>
  );

  return (
    <Modal
      title={title()}
      phone={phone()}
      sheet={phone()}
      phonePage={phone()}
      overPhoneNavigation={phone()}
      modalFocus
      dismissible={!busy()}
      width={phone() ? undefined : dialogWidth.lg}
      height={phone() ? "100%" : dialogHeight}
      // X, Esc or the backdrop: from the alias picker that is Back, elsewhere it closes.
      beforeClose={() => {
        if (page() === "config") {
          backToForm();
          return false;
        }
        return true;
      }}
      onClose={close}
    >
      <If when={page() === "config"} else={form()}>
        {picker()}
      </If>
    </Modal>
  );
}
