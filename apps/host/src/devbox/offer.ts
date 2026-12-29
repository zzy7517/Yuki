import { isRecord, parseJson } from "@yuki/json";
import type { DevboxOffer } from "@yuki/client-contracts";

export const hostPattern = /^[A-Za-z0-9_-]{8,64}$/u;
export function readOffer(stdout: string): DevboxOffer {
  const offer = parseJson(stdout);
  if (
    !isRecord(offer) ||
    typeof offer.relayHostId !== "string" ||
    !hostPattern.test(offer.relayHostId) ||
    typeof offer.hostX25519PubB64 !== "string" ||
    typeof offer.hostEd25519PubB64 !== "string" ||
    typeof offer.pairNonce !== "string" ||
    typeof offer.hostName !== "string" ||
    typeof offer.expiresAt !== "number" ||
    typeof offer.relayEpoch !== "number" ||
    typeof offer.url !== "string" ||
    (offer.url !== "" && !/^wss?:\/\//u.test(offer.url))
  ) {
    throw new Error("Invalid Devbox pairing response");
  }
  return {
    relayHostId: offer.relayHostId,
    hostX25519PubB64: offer.hostX25519PubB64,
    hostEd25519PubB64: offer.hostEd25519PubB64,
    pairNonce: offer.pairNonce,
    hostName: offer.hostName,
    expiresAt: offer.expiresAt,
    relayEpoch: offer.relayEpoch,
    url: offer.url,
  };
}
