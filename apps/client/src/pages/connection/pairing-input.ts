import { cleanup, signal, type Signal } from "nsh";
import { parsePairingOffer } from "@yuki/relay-contract";
import type { HostAddress } from "../../services/host";
import {
  createRelayProfileFromOffer,
  ExpiredPairingError,
} from "../../services/relay-transport";
import { uiText } from "../../i18n";

export function createPairingInput(begin: (address: HostAddress) => void): {
  pairingLink: Signal<string>;
  pasteOpen: Signal<boolean>;
  scanned: Signal<boolean>;
  scanFailure: Signal<"unavailable" | "invalid" | undefined>;
  formError: Signal<string>;
  preparing: Signal<boolean>;
  scan: () => void;
  scanNotice: () => string;
  unavailable: () => void;
  code: (text: string) => void;
  pair: (text: string, fromScanner: boolean) => Promise<void>;
  editPairingLink: (value: string) => void;
} {
  const pairingLink = signal("");
  const pasteOpen = signal(false);
  const scanned = signal(false);
  const scanFailure = signal<"unavailable" | "invalid">();
  const formError = signal("");
  const preparing = signal(false);
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  function code(text: string): void {
    scanned.set(false);
    void pair(text, true);
  }

  async function pair(text: string, fromScanner: boolean): Promise<void> {
    if (preparing()) {
      return;
    }
    const invalid = (): void => {
      if (fromScanner) {
        scanFailure.set("invalid");
      } else {
        formError.set(uiText("connectInvalidCode"));
      }
    };
    const offer = parsePairingOffer(text);
    if (!offer) {
      invalid();
      return;
    }
    formError.set("");
    scanFailure.set(undefined);
    preparing.set(true);
    try {
      const profiled = await createRelayProfileFromOffer(offer);
      if (!disposed) {
        pairingLink.set("");
        pasteOpen.set(false);
        begin(profiled);
      }
    } catch (error) {
      if (disposed) {
        return;
      }
      if (error instanceof ExpiredPairingError) {
        formError.set(uiText("connectPairingExpired"));
      } else {
        invalid();
      }
    } finally {
      if (!disposed) {
        preparing.set(false);
      }
    }
  }

  function editPairingLink(value: string): void {
    pairingLink.set(value);
    if (formError() !== "") {
      formError.set("");
    }
    if (scanFailure() !== undefined) {
      scanFailure.set(undefined);
    }
  }

  return {
    pairingLink,
    pasteOpen,
    scanned,
    scanFailure,
    formError,
    preparing,
    scan() {
      formError.set("");
      scanFailure.set(undefined);
      scanned.set(true);
    },
    scanNotice: () =>
      scanFailure() === "invalid"
        ? uiText("connectInvalidCode")
        : uiText("connectScannerUnavailableLink"),
    unavailable() {
      scanned.set(false);
      scanFailure.set("unavailable");
      pasteOpen.set(true);
    },
    code,
    pair,
    editPairingLink,
  };
}
