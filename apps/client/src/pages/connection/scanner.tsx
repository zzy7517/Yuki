import { fill, grow, media, layer } from "../../ui";
import { cleanup, platform, signal, View, WebView, type JSX } from "nsh";
import { BackHandler } from "nsh/mobile";
import decoder from "../../../assets/qr-decoder.txt?url";

import { uiText } from "../../i18n";
import { scannerDocument } from "./scanner-document";

const cameraOrigin = "https://yuki-camera.invalid/";

export function Scanner(props: {
  onCode: (text: string) => void;
  onClose: () => void;
  onUnavailable: () => void;
}): JSX.Element {
  const html = signal("");
  let closed = false;
  cleanup(() => {
    closed = true;
  });
  if (platform.os === "android") {
    cleanup(
      BackHandler.on("press", () => {
        props.onClose();
        return true;
      }),
    );
  }
  function unavailable(): void {
    if (!closed) {
      props.onUnavailable();
    }
  }
  void fetch(decoder)
    .then(async (response) => {
      if (!response.ok) {
        throw new Error("QR decoder unavailable");
      }
      const source = await response.text();
      if (!closed) {
        html.set(
          scannerDocument(source, {
            title: uiText("connectScanComputerCode"),
            hint: uiText("connectScannerPathHint"),
            close: uiText("close"),
          }),
        );
      }
    })
    .catch(unavailable);
  return (
    <View
      testID="pairing-scanner"
      style={{
        ...fill,
        zIndex: layer.sticky,
        backgroundColor: media.backdrop,
      }}
    >
      <If when={html()}>
        <WebView
          baseUrl={cameraOrigin}
          html={html()}
          style={grow}
          incognito
          scrollable={false}
          onError={unavailable}
          onMessage={({ data }) => {
            if (closed || data.length > 8192) {
              return;
            }
            try {
              const result = JSON.parse(data) as {
                code?: string;
                close?: boolean;
              };
              if (typeof result.code === "string") {
                props.onCode(result.code);
              } else if (result.close === true) {
                props.onClose();
              } else {
                unavailable();
              }
            } catch {
              unavailable();
            }
          }}
        />
      </If>
    </View>
  );
}
