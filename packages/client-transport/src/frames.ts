import type { MountedPlugin, ServerFrame } from "@yuki/client-contracts";
import { isErrorProblem } from "@yuki/client-wire-proto";
import { isList, isOneOf, isRecord, parseJson } from "@yuki/json";

function optionalText(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function validPlugin(value: unknown): value is MountedPlugin {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    !isOneOf(value.source, ["bundled", "user"]) ||
    !optionalText(value.error) ||
    !optionalText(value.version)
  ) {
    return false;
  }
  const panel = value.descriptor;
  return (
    panel === undefined ||
    (isRecord(panel) &&
      typeof panel.name === "string" &&
      typeof panel.title === "string" &&
      isOneOf(panel.slot, ["sidebar", "panel", "overlay", "statusbar"]) &&
      optionalText(panel.entry) &&
      optionalText(panel.state) &&
      (panel.multiple === undefined || typeof panel.multiple === "boolean"))
  );
}

function validDiagnostics(value: unknown): boolean {
  return (
    value === undefined ||
    (isRecord(value) &&
      typeof value.stableChars === "number" &&
      typeof value.adaptiveChars === "number" &&
      isList(value.sections) &&
      value.sections.every(
        (item) =>
          isRecord(item) &&
          typeof item.name === "string" &&
          typeof item.stable === "boolean" &&
          typeof item.text === "string",
      ))
  );
}

function validOps(value: unknown): boolean {
  return (
    isList(value) &&
    value.every(
      (op) =>
        isRecord(op) &&
        typeof op.action === "string" &&
        op.action !== "" &&
        typeof op.target === "string" &&
        op.target !== "" &&
        op.name === `${op.target}.${op.action}` &&
        optionalText(op.description),
    )
  );
}

function validState(value: unknown): boolean {
  return (
    isRecord(value) &&
    isRecord(value.sections) &&
    isRecord(value.revisions) &&
    Object.values(value.revisions).every(
      (revision) => typeof revision === "string",
    )
  );
}

function validHello(frame: Record<string, unknown>): boolean {
  return (
    Number.isSafeInteger(frame.protocolVersion) &&
    validOps(frame.ops) &&
    isList(frame.mounted) &&
    frame.mounted.every(validPlugin) &&
    isRecord(frame.state) &&
    Object.values(frame.state).every((value) => validState(value)) &&
    validDiagnostics(frame.diagnostics) &&
    (frame.heartbeat === undefined || frame.heartbeat === true)
  );
}

/** Keep payloads opaque here. The target owns its sections, event data and replies. */
function isFrame(
  frame: Record<string, unknown>,
): frame is Record<string, unknown> & ServerFrame {
  switch (frame.type) {
    case "hello":
      return validHello(frame);
    case "ops":
      return validOps(frame.ops);
    case "state":
      return (
        typeof frame.target === "string" &&
        Number.isSafeInteger(frame.version) &&
        (frame.snapshot === undefined
          ? validState(frame.patch)
          : frame.patch === undefined && validState(frame.snapshot))
      );
    case "event":
      return (
        typeof frame.target === "string" &&
        typeof frame.name === "string" &&
        (frame.at === undefined || typeof frame.at === "number")
      );
    case "reply":
      return (
        typeof frame.requestId === "string" &&
        (frame.ok === true ||
          (frame.ok === false &&
            typeof frame.error === "string" &&
            (frame.problem === undefined || isErrorProblem(frame.problem))))
      );
    case "error":
      return (
        typeof frame.message === "string" &&
        (frame.code === undefined || frame.code === "protocol_mismatch") &&
        (frame.protocolVersion === undefined ||
          Number.isSafeInteger(frame.protocolVersion))
      );
    case "pong":
      return true;
    default:
      return false;
  }
}

/** A malformed first frame cannot supply capabilities or bypass the protocol check. */
export function incoming(text: string): ServerFrame | "invalid-hello" | null {
  try {
    const frame = parseJson(text);
    if (!isRecord(frame)) {
      return null;
    }
    if (isFrame(frame)) {
      return frame;
    }
    return frame.type === "hello" ? "invalid-hello" : null;
  } catch {
    return null;
  }
}
