import type { RelayResults, SshHostView } from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { cleanup, effect, signal, View, type JSX } from "nsh";
import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";
import { sshAddress } from "../../../services/ssh-hosts";
import {
  Button,
  CopyButton,
  Label,
  Modal,
  SettingRow,
  space,
} from "../../../ui";
import { PairingQr } from "../pairing-qr";

export function DevboxPairRow(props: { item: SshHostView }): JSX.Element {
  const open = signal(false);
  return (
    <>
      <SettingRow name={props.item.name} hint={sshAddress(props.item)}>
        <Button
          label={uiText("devboxPairPhone")}
          accessibilityLabel={uiText("devboxPairTarget", {
            name: props.item.name,
          })}
          onPress={() => {
            open.set(true);
          }}
        />
      </SettingRow>
      <If when={open()}>
        <DevboxPairing
          item={props.item}
          onClose={() => {
            open.set(false);
          }}
        />
      </If>
    </>
  );
}

export function DevboxPairing(props: {
  item: SshHostView;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const target = props.item;
  effect(() => {
    if (props.item.updatedAt !== target.updatedAt) {
      props.onClose();
    }
  });
  const code = signal<RelayResults["devboxPair"]>();
  const failure = signal("");
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  cleanup(() => {
    closed = true;
    clearTimeout(timer);
  });

  async function generate(): Promise<void> {
    failure.set("");
    try {
      const invite = await host.call<RelayResults["devboxPair"]>(
        "relay",
        "devboxPair",
        { hostId: target.id, updatedAt: target.updatedAt },
        { blocksHeartbeat: true },
      );
      if (closed) {
        return;
      }
      const remaining = invite.expiresAt - Date.now();
      if (remaining <= 0) {
        failure.set(uiText("devboxPairExpired"));
        return;
      }
      code.set(invite);
      timer = setTimeout(() => {
        code.set(undefined);
        failure.set(uiText("devboxPairExpired"));
      }, remaining);
    } catch (error) {
      if (!closed) {
        failure.set(
          error instanceof WireError &&
            error.problem?.code === "devbox_pair_failed"
            ? uiText("devboxPairFailed")
            : problemText(error, host.names),
        );
      }
    }
  }
  void generate();

  return (
    <Modal
      title={uiText("devboxPairPhone")}
      subtitle={target.name}
      modalFocus
      onClose={props.onClose}
    >
      <View
        style={{ alignItems: "center", padding: space[16], gap: space[12] }}
      >
        <If when={code()}>
          {(current) => (
            <>
              <PairingQr uri={current().uri} />
              <CopyButton
                label={uiText("relayCopyPairCode")}
                value={() => code()?.uri ?? ""}
                onError={(error) => {
                  failure.set(problemText(error, host.names));
                }}
              />
            </>
          )}
        </If>
        <If when={failure()}>
          <Label tone="red">{failure()}</Label>
        </If>
        <If when={!code()}>
          <Button
            label={
              failure()
                ? uiText("relayCreatePairCode")
                : uiText("loadingEllipsis")
            }
            busy={!failure()}
            disabled={!failure()}
            onPress={() => void generate()}
          />
        </If>
      </View>
    </Modal>
  );
}
