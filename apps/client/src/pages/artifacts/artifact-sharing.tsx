import { Clipboard, openUrl, signal, View, type JSX } from "nsh";

import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import {
  ActionItem,
  Modal,
  Button,
  Label,
  row,
  Screen,
  control,
  space,
} from "../../ui";

function failed(error: unknown): void {
  showToast({
    title: uiText("artifactShareFailed"),
    body: problemText(error),
    tone: "red",
  });
}

export function ArtifactSharingActions(props: {
  artifactId: string;
  version: number;
  onShare: (id: string) => void;
}): JSX.Element {
  const host = useHost();
  // A shell link always points at the Host's loopback, never at a remote client's.
  const canOpen = (): boolean => {
    const address = host.address();
    return (
      host.can("artifacts.openBrowser") &&
      !!address &&
      !address.relay &&
      ((address.local ?? false) ||
        /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/u.test(
          address.origin,
        ))
    );
  };
  async function open(): Promise<void> {
    if (!canOpen()) {
      return;
    }
    try {
      const { url } = await host.call("artifacts", "openBrowser", {
        artifactId: props.artifactId,
        version: props.version,
      });
      if (!/^http:\/\/127\.0\.0\.1:\d+\//u.test(url)) {
        throw new Error(uiText("artifactInvalidLink"));
      }
      await openUrl(url);
    } catch (error) {
      failed(error);
    }
  }
  return (
    <>
      <If when={canOpen()}>
        <ActionItem
          label={uiText("artifactBrowser")}
          onSelect={() => void open()}
        />
      </If>
      <If when={host.can("artifacts.lan")}>
        <ActionItem
          label={uiText("artifactLan")}
          onSelect={() => {
            props.onShare(props.artifactId);
          }}
        />
      </If>
    </>
  );
}

/** Query once when the dialog opens. Never start a listener just by viewing the library. */
export function ArtifactShareDialog(props: {
  artifactId: string;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const url = signal<string | null | undefined>();
  const busy = signal(false);
  const phone = (): boolean => layout() === "phone";
  const layout = Screen();
  async function copyUrl(): Promise<void> {
    const current = url();
    if (current === undefined || current === null || current === "") {
      return;
    }
    try {
      await Clipboard.writeText(current);
      showToast({ title: uiText("copied") });
    } catch (error) {
      failed(error);
    }
  }

  async function change(action: "status" | "start" | "stop"): Promise<void> {
    if (busy() || !host.can("artifacts.lan")) {
      return;
    }
    busy.set(true);
    try {
      const result = await host.call("artifacts", "lan", {
        artifactId: props.artifactId,
        action,
      });
      url.set(result.url);
      if (action === "stop") {
        props.onClose();
      }
    } catch (error) {
      failed(error);
      if (action === "status") {
        props.onClose();
      }
    } finally {
      busy.set(false);
    }
  }
  void change("status");
  return (
    <Modal
      title={uiText("artifactLan")}
      phone={phone()}
      dismissible={!busy()}
      onClose={props.onClose}
    >
      <View style={{ padding: space[16], gap: space[12] }}>
        <Label variant="small" tone="muted">
          {uiText("artifactLanHint")}
        </Label>
        <If when={url() === undefined}>
          <Label tone="muted">{uiText("artifactLoading")}</Label>
        </If>
        <If when={url() === null}>
          <Button
            label={uiText("artifactLanStart")}
            disabled={busy()}
            size={phone() ? control.touch : control.md}
            onPress={() => void change("start")}
          />
        </If>
        <If when={(url() ?? "") !== ""}>
          <Label mono variant="small">
            {url() ?? ""}
          </Label>
          <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
            <Button
              label={uiText("artifactLanCopy")}
              disabled={busy()}
              size={phone() ? control.touch : control.md}
              onPress={() => void copyUrl()}
            />
            <Button
              label={uiText("artifactLanStop")}
              tone="ghost"
              disabled={busy()}
              size={phone() ? control.touch : control.md}
              onPress={() => void change("stop")}
            />
          </View>
        </If>
      </View>
    </Modal>
  );
}
