import createQr from "qrcode-generator";
import { computed, Image, type JSX } from "nsh";
import { uiText } from "../../i18n";
import { Label, radius } from "../../ui";

/** Encode a pairing URI as a high-contrast QR code data URL for `<Image>`, or null if too long. */
export function pairingQrDataUrl(uri: string): string | null {
  for (const level of ["M", "L"] as const) {
    try {
      const qr = createQr(0, level);
      qr.addData(uri);
      qr.make();
      return qr.createDataURL(4, 16);
    } catch {
      // Retry with lower error correction or fall back to copyable URI text.
    }
  }
  return null;
}

// Keep the white quiet zone inside the image even in dark mode.
const qrImageSize = 248;

export function PairingQr(props: { uri: string }): JSX.Element {
  const src = computed(() => pairingQrDataUrl(props.uri));
  return (
    <If
      when={src()}
      else={
        <Label variant="small" tone="muted">
          {uiText("relayQrTooLong")}
        </Label>
      }
    >
      {(data) => (
        <>
          <Image
            testID="relay-pairing-qr"
            src={data()}
            fadeDuration={0}
            style={{
              width: qrImageSize,
              height: qrImageSize,
              borderRadius: radius.sm,
            }}
          />
          <Label variant="small" tone="muted">
            {uiText("relayScanHint")}
          </Label>
        </>
      )}
    </If>
  );
}
