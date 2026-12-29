import type { PairingOfferV2, RelayRouteMode } from "@yuki/relay-contract";
/* ------------------------------------------------------------------ relay */

export interface RelayStatusView {
  configured: boolean;
  url: string | null;
  /** True when the host is running its own built-in LAN relay server on demand. */
  managedLocal?: boolean;
  status: "disabled" | "connecting" | "connected" | "reconnecting" | "error";
  relayHostId: string;
  relayEpoch: number;
  activeClients: number;
  error: string | null;
}

export interface RelayDeviceView {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
  connected: boolean;
}

export interface RelayPairingCodeView {
  uri: string;
  offer: PairingOfferV2;
  expiresAt: number;
}

export type DevboxOffer = Pick<
  PairingOfferV2,
  | "relayHostId"
  | "hostX25519PubB64"
  | "hostEd25519PubB64"
  | "hostName"
  | "pairNonce"
  | "expiresAt"
> & { url: string; relayEpoch: number };

export interface DevboxRoute {
  ticket: string;
  offer?: DevboxOffer;
}

export interface RelayArgs {
  devboxPair: { hostId: string; updatedAt: number };
  devbox: { hostId: string; pairedHostId?: string; fallback: boolean };
  status: Record<string, never>;
  devices: Record<string, never>;
  configure: { url: string | null; joinSecret?: string };
  startLocal: Record<string, never>;
  createPairingCode: {
    mode?: RelayRouteMode;
  };
  revokeDevice: { deviceId: string };
}

export interface RelayResults {
  devboxPair: Pick<RelayPairingCodeView, "uri" | "expiresAt">;
  devbox: DevboxRoute;
  status: RelayStatusView;
  devices: { devices: RelayDeviceView[] };
  configure: RelayStatusView;
  startLocal: RelayStatusView;
  createPairingCode: RelayPairingCodeView;
  revokeDevice: { revoked: boolean };
}
