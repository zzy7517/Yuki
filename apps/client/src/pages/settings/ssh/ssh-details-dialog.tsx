import type { SshHostResults, SshHostView } from "@yuki/client-contracts";
import { cleanup, effect, signal, View } from "nsh";
import { dialogWidth, Modal, SmoothScroll } from "../../../components";
import { space } from "../../../components/tokens";
import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { sshUp } from "../../../services/ssh-hosts";
import { Descriptions } from "../../../ui";
import { LayerPanel } from "../layerfs-panel";
import { RustAccelerationPanel } from "../rust-acceleration-panel";

/**
 * The program's build as a fact says it: a digest is named by its first characters, as the
 * host's log names it; anything else (a version) as it is.
 */
const shortDigest = (value: string | undefined): string | undefined =>
  value && /^[0-9a-f]{40,}$/.test(value) ? value.slice(0, 7) : value;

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
 * computer once connected, plus the machine's LayerFS and Rust acceleration
 * panels. Host logs live in Settings › Logs.
 */
export function SshDetailsDialog(props: {
  item: SshHostView;
  phone: boolean;
  onConversation?: (id: string) => void;
  onClose: () => void;
}) {
  const host = useHost();
  const phone = () => props.phone;
  /** The fresh host view returned by `sshHosts.details`, when available. */
  const kept = signal<SshHostView | undefined>(undefined);
  const remote = () =>
    kept()?.connection?.remote ?? props.item.connection?.remote;
  const info = () => kept() ?? props.item;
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
          if (current && alive) kept.set(value.host);
        },
        () => {
          if (current && alive) kept.set(undefined);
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
        <LayerPanel
          phone={phone()}
          onConversation={props.onConversation}
          machineName={props.item.name}
          machineId={props.item.machineId}
          online={sshUp(props.item)}
        />
        <RustAccelerationPanel
          machineId={props.item.machineId}
          machineName={props.item.name}
          online={sshUp(props.item)}
          phone={phone()}
        />
      </SmoothScroll>
    </Modal>
  );
}
