import {
  Button,
  colors,
  dialogWidth,
  Field,
  Icon,
  Label,
  Modal,
  row,
  control,
  icon,
  space,
  weight,
} from "../../../ui";
import type {
  SshCredentialPrompt,
  SshHostResults,
} from "@yuki/client-contracts";
import { effect, signal, View, type JSX } from "nsh";

import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import {
  sshFailure,
  useSshHosts,
  useSshPrompt,
} from "../../../services/ssh-hosts";

/** What each kind of word is called, as the dialog's title names it. */
const titleKey = {
  passphrase: "sshPromptPassphraseTitle",
  password: "sshPromptPasswordTitle",
  verification: "sshPromptVerificationTitle",
} as const;
const lineKey = {
  passphrase: "sshPromptPassphrase",
  password: "sshPromptPassword",
  verification: "sshPromptVerification",
} as const;
const placeholderKey = {
  passphrase: "sshPromptPassphrasePlaceholder",
  password: "sshPromptPasswordPlaceholder",
  verification: "sshPromptVerificationPlaceholder",
} as const;

/** The field's label: what the word is for (a key's path, an account), or the server's question as it put it. */
function fieldLabel(prompt: SshCredentialPrompt): string {
  switch (prompt.kind) {
    case "passphrase":
      return uiText("sshPromptPassphraseFor", { detail: prompt.detail });
    case "password":
      return uiText("sshPromptPasswordFor", { detail: prompt.detail });
    default:
      return prompt.detail;
  }
}

/** The button that sends the word on: a key is unlocked, an account is connected to, a question is gone on from. */
function confirmLabel(kind: SshCredentialPrompt["kind"]): string {
  switch (kind) {
    case "passphrase":
      return uiText("sshPromptUnlock");
    case "password":
      return uiText("connect");
    default:
      return uiText("sshPromptContinue");
  }
}

/**
 * The word ssh is waiting for while a connection is being made (after orca's
 * `SshPassphraseDialog`): a key's passphrase, the account's password, or the answer to what
 * the server asked. It has no close of its own: the word is sent, or it is declined, which
 * ends that attempt as a refused sign-in. Drawn once, over everything.
 */
export function SshPromptDialog(props: { phone: boolean }): JSX.Element {
  const host = useHost();
  const c = colors();
  const prompt = useSshPrompt();
  const sshHosts = useSshHosts();
  const phone = (): boolean => props.phone;
  const value = signal("");
  const busy = signal(false);
  const failure = signal<string | undefined>();
  /** The prompt answered already, until the host takes it away. */
  const answered = signal<string | undefined>();
  const shown = (): SshCredentialPrompt | undefined => {
    const now = prompt();
    return now && now.id !== answered() ? now : undefined;
  };
  const name = (): string =>
    sshHosts().find((one) => one.id === prompt()?.hostId)?.name ??
    prompt()?.detail ??
    "";
  // Each word starts empty, with what was said of the last one gone.
  effect(() => {
    prompt()?.id;
    value.set("");
    failure.set(undefined);
  });

  /**
   * Whether the word is still waited for: a key's passphrase or an account's password is not
   * sent empty (the host would take an empty word for declining, and the sign-in would fail),
   * while a question's answer may be empty (orca's rule).
   */
  const waiting = (): boolean =>
    value() === "" && prompt()?.kind !== "verification";
  /** The answer: the word itself, or nothing for declining it. */
  async function submit(word: string | null): Promise<void> {
    const now = prompt();
    if (!now || busy() || !host.can("sshHosts.submit")) {
      return;
    }
    if (word !== null && waiting()) {
      return;
    }
    busy.set(true);
    failure.set(undefined);
    try {
      await host.call<SshHostResults["submit"]>("sshHosts", "submit", {
        promptId: now.id,
        value: word,
      });
      answered.set(now.id);
    } catch (problem) {
      failure.set(sshFailure(problem));
    } finally {
      busy.set(false);
    }
  }
  type Asked = () => SshCredentialPrompt;
  const body = (asked: Asked): JSX.Element => (
    <>
      <Label variant="small" tone="muted">
        {uiText(lineKey[asked().kind], { host: name() })}
      </Label>
      {/* What the word is for, said over the box: a key's path (to read which key is meant), an account. */}
      <View style={{ gap: space[4] }}>
        <Label variant="caption">{fieldLabel(asked())}</Label>
        <Field
          label={fieldLabel(asked())}
          placeholder={uiText(placeholderKey[asked().kind])}
          value={value()}
          masked
          autoFocus
          onChange={value.set}
          onSubmit={() => void submit(value())}
          style={{
            height: phone() ? control.touch : control.lg,
            paddingHorizontal: space[12],
            backgroundColor: c().canvas,
          }}
        />
      </View>
      <If when={failure()}>
        {(why) => (
          <Label variant="small" tone="red">
            {why()}
          </Label>
        )}
      </If>
    </>
  );
  const title = (asked: Asked): JSX.Element => (
    <View style={{ ...row, gap: space[8] }}>
      <Icon name="key" size={icon.md} tone="muted" />
      <Label weight={weight.strong} style={{ flex: 1 }}>
        {uiText(titleKey[asked().kind])}
      </Label>
    </View>
  );
  const buttons = (asked: Asked, size: number): JSX.Element => (
    <>
      <Button
        label={uiText("cancel")}
        exit
        tone="ghost"
        size={size}
        disabled={busy()}
        onPress={() => void submit(null)}
      />
      <Button
        label={confirmLabel(asked().kind)}
        tone="primary"
        size={size}
        busy={busy()}
        disabled={waiting()}
        onPress={() => void submit(value())}
      />
    </>
  );
  return (
    <If when={shown()}>
      {(asked) => (
        <Modal
          title={uiText(titleKey[asked().kind])}
          phone={phone()}
          sheet={phone()}
          overPhoneNavigation={phone()}
          hideHeader
          compact={!phone()}
          width={phone() ? undefined : dialogWidth.sm}
          modalFocus
          // Escape and the backdrop are a decline, as Cancel is; there is no other way out.
          onClose={() => void submit(null)}
        >
          <If
            when={phone()}
            else={
              <>
                {title(asked)}
                <View style={{ paddingTop: space[12], gap: space[8] }}>
                  {body(asked)}
                </View>
                <View
                  style={{
                    ...row,
                    justifyContent: "flex-end",
                    gap: space[8],
                    paddingTop: space[20],
                  }}
                >
                  {buttons(asked, control.md)}
                </View>
              </>
            }
          >
            <View
              style={{
                paddingHorizontal: space[16],
                paddingTop: space[12],
                gap: space[8],
              }}
            >
              {title(asked)}
              {body(asked)}
            </View>
            <View
              style={{
                padding: space[16],
                gap: space[8],
                flexDirection: "column",
              }}
            >
              <Button
                label={confirmLabel(asked().kind)}
                tone="primary"
                size={control.touch}
                busy={busy()}
                disabled={waiting()}
                onPress={() => void submit(value())}
              />
              <Button
                label={uiText("cancel")}
                exit
                tone="ghost"
                size={control.touch}
                disabled={busy()}
                onPress={() => void submit(null)}
              />
            </View>
          </If>
        </Modal>
      )}
    </If>
  );
}
