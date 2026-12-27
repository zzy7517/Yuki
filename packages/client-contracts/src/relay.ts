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

export interface RelayArgs {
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
  status: RelayStatusView;
  devices: { devices: RelayDeviceView[] };
  configure: RelayStatusView;
  startLocal: RelayStatusView;
  createPairingCode: RelayPairingCodeView;
  revokeDevice: { revoked: boolean };
}
