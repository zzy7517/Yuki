import type { AvailableInstallation } from "@botiverse/oar";
import { isRecord, isStringArray } from "@yuki/json";
import { isAbsolute } from "node:path";
import type {
  MethodName,
  ParamsOf,
  RemoteProfileRef,
  ReplyOf,
} from "@yuki/remote-protocol";
import { isValidProfileId } from "@yuki/runtimes";
import type { Client } from "./daemon-state";
import { badRequest } from "./errors";

/** What answers one method of the protocol: who asked, the request's id, and what it carried. */
export type Handling = (
  client: Client,
  id: number,
  params: Record<string, unknown>,
) => void | Promise<void>;

export interface Transport {
  respond(client: Client, id: number, result: unknown): void;
  respondAfter(
    client: Client,
    id: number,
    result: unknown,
    sessionId: string,
    targetSeq: number,
  ): void;
}

export interface Call<M extends MethodName> {
  readonly client: Client;
  readonly params: ParamsOf<M>;
  readonly reply: (result: ReplyOf<M>) => void;
  readonly after: (
    result: ReplyOf<M>,
    sessionId: string,
    targetSeq: number,
  ) => void;
}

/** The catalog checks every handler's inputs and replies. Handlers still
 * validate fields at runtime because the connection carries untrusted JSON. */
export function rpcGroup<K extends MethodName>(
  transport: Transport,
  methods: { [M in K]: (call: Call<M>) => void | Promise<void> },
): Record<K, Handling> {
  const group: Record<string, Handling> = {};
  for (const method in methods) {
    if (!Object.hasOwn(methods, method)) {
      continue;
    }
    group[method] = (client, id, params): void | Promise<void> =>
      methods[method]({
        client,
        params,
        reply: (result) => {
          transport.respond(client, id, result);
        },
        after: (result, sessionId, targetSeq) => {
          transport.respondAfter(client, id, result, sessionId, targetSeq);
        },
      });
  }
  return group;
}

/** The directory asked of, absolute: a relative one is this process's, which is nobody's. */
export function directory(raw: unknown, name: string): string {
  const path = typeof raw === "string" ? raw : "";
  if (!isAbsolute(path)) {
    throw badRequest(`${name} must be an absolute path`);
  }
  return path;
}

export const text = (params: Record<string, unknown>, name: string): string => {
  const value = params[name];
  if (typeof value !== "string" || value === "") {
    throw badRequest(`${name} must be a word`);
  }
  return value;
};

export function parseRemoteProfileRef(
  raw: unknown,
): RemoteProfileRef | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw badRequest("Invalid profile reference");
  }
  if (typeof raw.id !== "string" || !isValidProfileId(raw.id)) {
    throw badRequest("Invalid profile id");
  }
  return {
    id: raw.id,
    ...(typeof raw.sharedHostAssets === "boolean"
      ? { sharedHostAssets: raw.sharedHostAssets }
      : {}),
  };
}

/** Older same-protocol clients can omit the "available" tag when returning a probe result. */
export function availableInstallation(
  raw: unknown,
  action: string,
): AvailableInstallation {
  if (!isRecord(raw) || (raw.kind !== undefined && raw.kind !== "available")) {
    throw badRequest(`${action} needs the installation`);
  }
  if (raw.via === "bundled") {
    return { kind: "available", via: "bundled" };
  }
  if (
    raw.via !== "executable" ||
    typeof raw.command !== "string" ||
    raw.command === ""
  ) {
    throw badRequest(`${action} needs an available installation`);
  }
  return {
    kind: "available",
    via: "executable",
    command: raw.command,
    ...(typeof raw.version === "string" ? { version: raw.version } : {}),
    ...(isStringArray(raw.shadowed) ? { shadowed: raw.shadowed } : {}),
  };
}
