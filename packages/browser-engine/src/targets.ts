/** Decode CDP target events and validate the session before a tab can adopt it. */
import { randomUUID } from "node:crypto";
import type { CdpConnection, CdpResult } from "./cdp";
import { CdpSession } from "./cdp-session";
import { BrowserEngineError } from "./errors";
import { readRecord, readString } from "./json-guards";

export function newTabId(): string {
  return `tab_${randomUUID().slice(0, 12)}`;
}

export function targetIdOf(target: CdpResult): string | undefined {
  return readString(target, "targetId");
}

export function popupTarget(
  params: CdpResult,
): { targetId: string; openerId: string } | undefined {
  const info = readRecord(params, "targetInfo");
  if (info === undefined || readString(info, "type") !== "page") {
    return undefined;
  }
  const targetId = targetIdOf(info);
  const openerId = readString(info, "openerId");
  return openerId !== undefined && targetId !== undefined
    ? { targetId, openerId }
    : undefined;
}

export function attachedSession(
  connection: CdpConnection,
  attached: CdpResult,
  engineClosed: boolean,
): CdpSession {
  const sessionId = readString(attached, "sessionId");
  if (sessionId === undefined) {
    throw new BrowserEngineError(
      "CDP_PROTOCOL_ERROR",
      "Target.attachToTarget did not return a sessionId.",
    );
  }
  if (engineClosed || connection.isClosed()) {
    throw new BrowserEngineError(
      "ENGINE_CLOSED",
      "BrowserEngine was closed while attaching to a tab target.",
    );
  }

  return new CdpSession(connection, sessionId);
}
