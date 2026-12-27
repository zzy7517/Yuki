import type {
  SshHostResults,
  SshHostView,
  SshRemoteInfo,
} from "@yuki/client-contracts";
import { cleanup, effect, signal, View, type JSX } from "nsh";

import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import {
  Descriptions,
  dialogWidth,
  Modal,
  SmoothScroll,
  space,
} from "../../../ui";
import { MachineResourcePanel } from "../machines/machine-resources";

/**
 * The program's build as a fact says it: a digest is named by its first characters, as the
 * host's log names it; anything else (a version) as it is.
 */
const shortDigest = (value: string | undefined): string | undefined =>
  value !== undefined && value !== "" && /^[0-9a-f]{40,}$/u.test(value)
    ? value.slice(0, 7)
    : value;

/** A machine's own name for its system, which it writes lowercase ("linux", "darwin"), as a name. */
const capitalized = (word: string): string =>
  word.charAt(0).toUpperCase() + word.slice(1);

/** What the system a host said it has is called, as people name the two usual ones. */
const systemOf = (os: string | null): string | undefined =>
  os === null
    ? undefined
    : os === "linux"
      ? "Linux"
      : os === "darwin"
        ? "macOS"
        : os;

/**
 * A host's Details: what the program on the computer said of itself and of the
 * computer once connected. Host logs live in Settings › Logs, and per-host
 * experimental features live in Settings › Beta.
 */
export function SshDetailsDialog(props: {
  item: SshHostView;
  phone: boolean;
  onTask?: (id: string, returnToPage?: boolean) => void;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const phone = (): boolean => props.phone;
  /** The fresh host view returned by `sshHosts.details`, when available. */
  const kept = signal<SshHostView | undefined>();
  const remote = (): SshRemoteInfo | null | undefined =>
    kept()?.connection?.remote ?? props.item.connection?.remote;
  const info = (): SshHostView => kept() ?? props.item;
  let alive = true;
  cleanup(() => {
    alive = false;
  });
  effect(() => {
    if (!host.can("sshHosts.details")) {
      kept.set(undefined);
      return;
    }
    const id = props.item.id;
    let current = true;
    cleanup(() => {
      current = false;
    });
    kept.set(undefined);
    host
      .call<SshHostResults["details"]>("sshHosts", "details", { hostId: id })
      .then(
        (value) => {
          if (current && alive) {
            kept.set(value.host);
          }
        },
        () => {
          if (current && alive) {
            kept.set(undefined);
          }
        },
      );
  });
  return (
    <Modal
      title={uiText("sshDetailsTitle", { name: props.item.name })}
      phone={phone()}
      sheet={phone()}
      plainSheetHeader={phone()}
      overPhoneNavigation={phone()}
      compact={!phone()}
      width={phone() ? undefined : dialogWidth.lg}
      modalFocus={!phone()}
      onClose={props.onClose}
    >
      <SmoothScroll style={{ flexShrink: 1 }}>
        <View
          style={{
            padding: space[16],
          }}
        >
          <Descriptions
            layout={phone() ? "vertical" : "horizontal"}
            items={[
              {
                label: uiText("sshDetailsSystem"),
                value: systemOf(info().os) ?? uiText("sshUnknown"),
              },
              {
                label: uiText("sshDetailsHome"),
                value: info().home ?? uiText("sshUnknown"),
              },
              {
                label: uiText("sshDetailsVersion"),
                value: shortDigest(remote()?.version) ?? uiText("sshUnknown"),
              },
              {
                label: uiText("sshDetailsNode"),
                value: remote()?.nodeVersion ?? uiText("sshUnknown"),
              },
              {
                label: uiText("sshDetailsArch"),
                value: remote()
                  ? [
                      capitalized(remote()!.platform),
                      remote()!.arch,
                      remote()!.libc,
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  : uiText("sshUnknown"),
              },
            ]}
          />
        </View>
        <MachineResourcePanel
          machineId={info().machineId}
          online={
            info().connection?.status === "connected" &&
            info().connection?.program?.status !== "failed"
          }
          initial={info().resources ?? null}
          phone={phone()}
          onTask={props.onTask}
        />
      </SmoothScroll>
    </Modal>
  );
}
