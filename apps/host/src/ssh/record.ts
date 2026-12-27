import type { SshHostView } from "@yuki/client-contracts";

/** A host as it is kept. Nothing here is a secret: the identity file is a path. */
export interface SshHostRecord {
  id: string;
  machineId: string;
  /** What the list calls it; empty is `user@host`, else the host. */
  label: string;
  /** What ssh is given: a host name, or an alias of the user's ssh config. */
  host: string;
  port: number;
  username: string;
  identityFile: string;
  proxyCommand: string;
  jumpHost: string;
  configHost: string | null;
  source: "manual" | "ssh-config";
  createdAt: number;
  updatedAt: number;
  lastTest: SshHostView["lastTest"];
}
