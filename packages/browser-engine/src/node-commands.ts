/** Validate the actor at each policy boundary before reaching any tab or download method. */
import {
  type BrowserCommand,
  BROWSER_DOWNLOAD_CHUNK_BYTES,
  BROWSER_MAX_EVALUATE_CHARS,
  BROWSER_MAX_WAIT_TIMEOUT_MS,
  fitsBrowserViewport,
  isAllowedBrowserUrl,
  type BrowserActionEffects,
  type BrowserCommandResult,
  type BrowserConsoleEntry,
  type BrowserInputEvent,
  type BrowserInputModifiers,
  type BrowserNetworkEntry,
  type BrowserNodeCommandParams,
} from "@yuki/client-contracts/browser";
import { isAbsolute, resolve as resolvePath } from "node:path";

import { resolveKeyDefinition } from "./key-map";
import type { BrowserTab } from "./tab";
import type { ElementTarget } from "./types";

import {
  BrowserNodeRunnerError,
  wrapRunnerError,
  toBrowserTabState,
  toContractEffects,
  mergeContractEffects,
  emptyEffects,
  mapConsoleLevel,
  type TrackedTab,
} from "./node-contract";

function modifierBitmask(modifiers: BrowserInputModifiers | undefined): number {
  if (modifiers === undefined) {
    return 0;
  }
  let mask = 0;
  if (modifiers.alt === true) {
    mask |= 1;
  }
  if (modifiers.ctrl === true) {
    mask |= 2;
  }
  if (modifiers.meta === true) {
    mask |= 4;
  }
  if (modifiers.shift === true) {
    mask |= 8;
  }
  return mask;
}

interface Scope {
  readonly tab: BrowserTab;
  readonly tracked: TrackedTab;
  readonly now: () => number;
  readonly actor: BrowserNodeCommandParams["actor"];
  readonly allowUpload: boolean;
  readonly workspaceRoot: string | undefined;
}

function actionState(
  scope: Scope,
  effects?: BrowserActionEffects,
): BrowserCommandResult {
  const { tab, now } = scope;
  const info = tab.info();
  return {
    kind: "action",
    state: toBrowserTabState(info, tab.currentViewport(), now()),
    effects: effects ?? emptyEffects(info.url, info.title),
  };
}

function checkAgentControl({ actor, tab }: Scope, action: string): void {
  if (actor !== "agent") {
    return;
  }
  if (tab.secretTaint()) {
    throw new BrowserNodeRunnerError(
      "browser_policy_denied",
      `Agent cannot ${action} while secret taint is active.`,
    );
  }
  if (tab.controller() === "human") {
    throw new BrowserNodeRunnerError(
      "browser_control_conflict",
      `Agent cannot ${action} while human is in control.`,
    );
  }
}

async function executeInputEvent(
  tab: BrowserTab,
  event: BrowserInputEvent,
  now: () => number,
): Promise<BrowserCommandResult> {
  switch (event.kind) {
    case "mouse": {
      if (event.button === "back" || event.button === "forward") {
        if (event.action === "down") {
          const nav =
            event.button === "back"
              ? await tab.back({ actor: "human" })
              : await tab.forward({ actor: "human" });
          return {
            kind: "action",
            state: toBrowserTabState(tab.info(), tab.currentViewport(), now()),
            effects: toContractEffects(nav.effects),
          };
        }
        const info = tab.info();
        return {
          kind: "action",
          state: toBrowserTabState(info, tab.currentViewport(), now()),
          effects: emptyEffects(info.url, info.title),
        };
      }
      await tab.dispatchHumanInput({
        kind: "mouse",
        action: event.action,
        x: event.x,
        y: event.y,
        ...(event.button !== undefined ? { button: event.button } : {}),
        ...(event.clickCount !== undefined
          ? { clickCount: event.clickCount }
          : {}),
        modifiers: modifierBitmask(event.modifiers),
      });
      const info = tab.info();
      return {
        kind: "action",
        state: toBrowserTabState(info, tab.currentViewport(), now()),
        effects: emptyEffects(info.url, info.title),
      };
    }
    case "wheel": {
      await tab.dispatchHumanInput({
        kind: "wheel",
        x: event.x,
        y: event.y,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        modifiers: modifierBitmask(event.modifiers),
      });
      const info = tab.info();
      return {
        kind: "action",
        state: toBrowserTabState(info, tab.currentViewport(), now()),
        effects: emptyEffects(info.url, info.title),
      };
    }
    case "key": {
      const def = resolveKeyDefinition(event.key);
      const code = event.code ?? def.code;
      const vk =
        def.windowsVirtualKeyCode > 0 ? def.windowsVirtualKeyCode : undefined;
      await tab.dispatchHumanInput({
        kind: "key",
        action: event.action,
        key: event.key,
        ...(code.length > 0 ? { code } : {}),
        ...(event.action === "down" && event.text !== undefined
          ? { text: event.text }
          : {}),
        ...(vk !== undefined ? { windowsVirtualKeyCode: vk } : {}),
        modifiers: modifierBitmask(event.modifiers),
      });
      const info = tab.info();
      return {
        kind: "action",
        state: toBrowserTabState(info, tab.currentViewport(), now()),
        effects: emptyEffects(info.url, info.title),
      };
    }
    case "insertText": {
      await tab.dispatchHumanInput({
        kind: "insertText",
        text: event.text,
      });
      const info = tab.info();
      return {
        kind: "action",
        state: toBrowserTabState(info, tab.currentViewport(), now()),
        effects: emptyEffects(info.url, info.title),
      };
    }
    case "clipboard": {
      const clipboardText = await tab.clipboardAction(event.action, event.text);
      const info = tab.info();
      return {
        kind: "action",
        state: toBrowserTabState(info, tab.currentViewport(), now()),
        effects: emptyEffects(info.url, info.title),
        ...(clipboardText !== undefined ? { clipboardText } : {}),
      };
    }
    case "selectPopupResponse": {
      await tab.respondToSelectPopup(event.popupId, event.selectedIndices);
      const info = tab.info();
      return {
        kind: "action",
        state: toBrowserTabState(info, tab.currentViewport(), now()),
        effects: emptyEffects(info.url, info.title),
      };
    }
    case "dialogResponse": {
      const info = tab.info();
      return {
        kind: "action",
        state: toBrowserTabState(info, tab.currentViewport(), now()),
        effects: emptyEffects(info.url, info.title),
      };
    }
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

async function navigate(
  scope: Scope,
  cmd: Extract<
    BrowserCommand,
    { kind: "navigate" | "back" | "forward" | "reload" | "stop" }
  >,
): Promise<BrowserCommandResult> {
  const { tab, actor } = scope;
  switch (cmd.kind) {
    case "navigate": {
      if (!isAllowedBrowserUrl(cmd.url)) {
        throw new BrowserNodeRunnerError(
          "browser_policy_denied",
          `Disallowed navigation URL: ${cmd.url}`,
        );
      }
      const res = await tab.navigate(cmd.url, {
        actor,
        ...(cmd.timeoutMs !== undefined ? { timeoutMs: cmd.timeoutMs } : {}),
      });
      return actionState(scope, toContractEffects(res.effects));
    }
    case "back": {
      const res = await tab.back({ actor });
      return actionState(scope, toContractEffects(res.effects));
    }
    case "forward": {
      const res = await tab.forward({ actor });
      return actionState(scope, toContractEffects(res.effects));
    }
    case "reload": {
      const res = await tab.reload({
        actor,
        ...(cmd.ignoreCache !== undefined
          ? { ignoreCache: cmd.ignoreCache }
          : {}),
      });
      return actionState(scope, toContractEffects(res.effects));
    }
    case "stop": {
      const res = await tab.stop({ actor });
      return actionState(scope, toContractEffects(res.effects));
    }
    default: {
      const exhaustive: never = cmd;
      return exhaustive;
    }
  }
}

async function readTab(
  scope: Scope,
  cmd: Extract<
    BrowserCommand,
    { kind: "snapshot" | "screenshot" | "console" | "network" }
  >,
): Promise<BrowserCommandResult> {
  const { tab, actor } = scope;
  switch (cmd.kind) {
    case "snapshot": {
      const res = await tab.snapshot({
        ...(cmd.interactive !== undefined
          ? { interactive: cmd.interactive }
          : {}),
        ...(cmd.delta !== undefined ? { delta: cmd.delta } : {}),
        ...(cmd.selector !== undefined ? { selector: cmd.selector } : {}),
        ...(cmd.maxChars !== undefined ? { maxChars: cmd.maxChars } : {}),
        ...(cmd.maxRefs !== undefined ? { maxRefs: cmd.maxRefs } : {}),
      });
      return {
        kind: "snapshot",
        tree: res.yaml,
        refCount: res.refs.length,
        truncated: res.truncated,
        delta: res.isDelta,
        url: res.url,
        title: res.title,
      };
    }
    case "screenshot": {
      const res = await tab.screenshot({
        ...(cmd.fullPage !== undefined ? { fullPage: cmd.fullPage } : {}),
        ...(cmd.format !== undefined ? { format: cmd.format } : {}),
        ...(cmd.quality !== undefined ? { quality: cmd.quality } : {}),
      });
      return {
        kind: "screenshot",
        mime: res.format === "jpeg" ? "image/jpeg" : "image/png",
        width: res.width,
        height: res.height,
        dataBase64: res.dataBase64,
      };
    }
    case "console": {
      const rawEntries = tab.console({
        ...(cmd.limit !== undefined ? { limit: cmd.limit } : {}),
        ...(cmd.level !== undefined ? { level: cmd.level } : {}),
      });
      // The viewer requests 20 entries. Bound page-controlled strings
      // before JSON encoding, including escaping, on the SSH connection.
      const display = (value: string): string =>
        actor === "human" && value.length > 4096
          ? `${value.slice(0, 4095)}…`
          : value;
      const entries: BrowserConsoleEntry[] = [];
      for (const entry of rawEntries) {
        entries.push({
          level: mapConsoleLevel(entry.level),
          text: display(entry.text),
          timestamp: entry.timestamp,
          ...(entry.url !== undefined ? { url: display(entry.url) } : {}),
          ...(entry.lineNumber !== undefined
            ? { lineNumber: entry.lineNumber }
            : {}),
        });
      }
      return {
        kind: "console",
        entries,
        droppedCount: tab.consoleDroppedCount(),
      };
    }
    case "network": {
      const rawEntries = await tab.network({
        ...(cmd.limit !== undefined ? { limit: cmd.limit } : {}),
        ...(cmd.includeBody !== undefined
          ? { includeBody: cmd.includeBody }
          : {}),
      });
      const entries: BrowserNetworkEntry[] = [];
      for (const entry of rawEntries) {
        entries.push({
          requestId: entry.requestId,
          url: entry.url,
          method: entry.method,
          ...(entry.resourceType !== undefined
            ? { resourceType: entry.resourceType }
            : {}),
          ...(entry.status !== undefined ? { status: entry.status } : {}),
          ...(entry.statusText !== undefined
            ? { statusText: entry.statusText }
            : {}),
          ...(entry.mimeType !== undefined ? { mimeType: entry.mimeType } : {}),
          requestHeaders: entry.requestHeaders,
          responseHeaders: entry.responseHeaders,
          ...(entry.failed !== undefined ? { failed: entry.failed } : {}),
          ...(entry.errorText !== undefined
            ? { errorText: entry.errorText }
            : {}),
          timestamp: entry.startedAt,
          ...(entry.finishedAt !== undefined
            ? {
                durationMs: Math.max(0, entry.finishedAt - entry.startedAt),
              }
            : {}),
          ...(entry.responseBody !== undefined
            ? { responseBody: entry.responseBody }
            : {}),
        });
      }
      return {
        kind: "network",
        entries,
        droppedCount: tab.networkDroppedCount(),
      };
    }
    default: {
      const exhaustive: never = cmd;
      return exhaustive;
    }
  }
}

async function interact(
  scope: Scope,
  cmd: Extract<
    BrowserCommand,
    { kind: "click" | "fill" | "type" | "press" | "select" | "scroll" }
  >,
): Promise<BrowserCommandResult> {
  const { tab, actor } = scope;
  switch (cmd.kind) {
    case "click": {
      let target: ElementTarget | null = null;
      if (cmd.ref !== undefined && cmd.ref.trim().length > 0) {
        target = cmd.ref;
      } else if (cmd.x !== undefined && cmd.y !== undefined) {
        target = { x: cmd.x, y: cmd.y };
      }
      if (target === null) {
        throw new BrowserNodeRunnerError(
          "bad_request",
          "click requires either ref or both x and y coordinates.",
        );
      }
      let button: "left" | "middle" | "right" = "left";
      if (cmd.button !== undefined) {
        if (
          cmd.button !== "left" &&
          cmd.button !== "middle" &&
          cmd.button !== "right"
        ) {
          throw new BrowserNodeRunnerError(
            "bad_request",
            `Unsupported click button "${cmd.button}".`,
          );
        }
        button = cmd.button;
      }
      const res = await tab.click(target, {
        actor,
        button,
        ...(cmd.clickCount !== undefined ? { clickCount: cmd.clickCount } : {}),
      });
      return actionState(scope, toContractEffects(res.effects));
    }
    case "fill": {
      const res = await tab.fill(cmd.ref, cmd.value, { actor });
      return actionState(scope, toContractEffects(res.effects));
    }
    case "type": {
      const typed = await tab.type(cmd.ref, cmd.text, { actor });
      let effects = toContractEffects(typed.effects);
      if (cmd.submit === true) {
        const submitted = await tab.press("Enter", { actor });
        effects = mergeContractEffects(
          effects,
          toContractEffects(submitted.effects),
        );
      }
      return actionState(scope, effects);
    }
    case "press": {
      const res = await tab.press(cmd.key, {
        actor,
        modifiers: modifierBitmask(cmd.modifiers),
      });
      return actionState(scope, toContractEffects(res.effects));
    }
    case "select": {
      const res = await tab.select(cmd.ref, cmd.values, { actor });
      return actionState(scope, toContractEffects(res.effects));
    }
    case "scroll": {
      const res = await tab.scroll({
        actor,
        ...(cmd.ref !== undefined ? { target: cmd.ref } : {}),
        ...(cmd.deltaX !== undefined ? { deltaX: cmd.deltaX } : {}),
        ...(cmd.deltaY !== undefined ? { deltaY: cmd.deltaY } : {}),
      });
      return actionState(scope, toContractEffects(res.effects));
    }
    default: {
      const exhaustive: never = cmd;
      return exhaustive;
    }
  }
}

async function workspaceAction(
  scope: Scope,
  cmd: Extract<BrowserCommand, { kind: "upload" | "wait" | "evaluate" }>,
): Promise<BrowserCommandResult> {
  const { tab, tracked, now, actor, allowUpload } = scope;
  switch (cmd.kind) {
    case "upload": {
      if (!allowUpload) {
        throw new BrowserNodeRunnerError(
          "browser_policy_denied",
          "Workspace file uploads are not permitted on this browser node.",
        );
      }
      if (cmd.paths.length === 0) {
        throw new BrowserNodeRunnerError(
          "bad_request",
          "upload requires at least one file path.",
        );
      }
      const effectiveRoot = tracked.workspaceRoot ?? scope.workspaceRoot;
      if (effectiveRoot === undefined || effectiveRoot.trim().length === 0) {
        throw new BrowserNodeRunnerError(
          "browser_policy_denied",
          "upload requires a workspace root bound to this node.",
        );
      }
      const resolvedPaths = cmd.paths.map((item) =>
        isAbsolute(item) ? item : resolvePath(effectiveRoot, item),
      );
      const res = await tab.upload(cmd.ref, resolvedPaths, {
        actor,
        allowedRoots: [effectiveRoot],
      });
      return actionState(scope, toContractEffects(res.effects));
    }
    case "wait": {
      const clampedTimeout =
        cmd.timeoutMs !== undefined
          ? Math.min(
              Math.max(0, Math.floor(cmd.timeoutMs)),
              BROWSER_MAX_WAIT_TIMEOUT_MS,
            )
          : undefined;
      const res = await tab.wait({
        actor,
        ...(cmd.text !== undefined ? { text: cmd.text } : {}),
        ...(cmd.url !== undefined ? { url: cmd.url } : {}),
        ...(cmd.selector !== undefined ? { selector: cmd.selector } : {}),
        ...(cmd.networkIdle !== undefined
          ? { networkIdle: cmd.networkIdle }
          : {}),
        ...(clampedTimeout !== undefined ? { timeoutMs: clampedTimeout } : {}),
      });
      return {
        kind: "wait",
        matched: true,
        state: toBrowserTabState(tab.info(), tab.currentViewport(), now()),
        effects: toContractEffects(res.effects),
      };
    }
    case "evaluate": {
      if (cmd.expression.length > BROWSER_MAX_EVALUATE_CHARS) {
        throw new BrowserNodeRunnerError(
          "browser_policy_denied",
          `Evaluate expression exceeds ${String(BROWSER_MAX_EVALUATE_CHARS)} character limit.`,
        );
      }
      const res = await tab.evaluate(cmd.expression, { actor });
      if (res.exception !== undefined) {
        throw new BrowserNodeRunnerError(
          "runtime_error",
          `Evaluate threw: ${res.exception}`,
        );
      }
      return { kind: "evaluate", value: res.value };
    }
    default: {
      const exhaustive: never = cmd;
      return exhaustive;
    }
  }
}

async function control(
  scope: Scope,
  cmd: Extract<
    BrowserCommand,
    {
      kind:
        | "input"
        | "control"
        | "setViewport"
        | "readDownload"
        | "discardDownload";
    }
  >,
): Promise<BrowserCommandResult> {
  const { tab, tracked, actor } = scope;
  switch (cmd.kind) {
    case "input": {
      if (actor !== "human") {
        throw new BrowserNodeRunnerError(
          "browser_policy_denied",
          "Direct browser input events require a human actor.",
        );
      }
      return executeInputEvent(tab, cmd.event, scope.now);
    }
    case "control": {
      if (actor !== "human") {
        throw new BrowserNodeRunnerError(
          "browser_policy_denied",
          "Browser takeover and secretTaint controls require a human actor.",
        );
      }
      const action = cmd.action;
      switch (action.kind) {
        case "takeover": {
          if (!tab.secretTaint()) {
            tab.setController("human");
          }
          break;
        }
        case "release": {
          tab.setSecretTaint(false);
          tab.setController("idle");
          break;
        }
        case "secretTaint": {
          if (action.enabled) {
            tab.setController("human");
            tab.setSecretTaint(true);
          } else {
            tab.setSecretTaint(false);
          }
          break;
        }
        default: {
          const unreachable: never = action;
          return unreachable;
        }
      }
      return actionState(scope);
    }
    case "setViewport": {
      checkAgentControl(scope, "change viewport");
      if (!fitsBrowserViewport(cmd.viewport)) {
        throw new BrowserNodeRunnerError(
          "bad_request",
          "Viewport dimensions or dpr exceed allowed bounds.",
        );
      }
      await tab.setViewport(cmd.viewport);
      return actionState(scope);
    }
    case "readDownload": {
      checkAgentControl(scope, "read downloads");
      const clampedMax = Math.max(
        1,
        Math.min(BROWSER_DOWNLOAD_CHUNK_BYTES, Math.floor(cmd.maxBytes)),
      );
      const chunk = await tracked.engineEntry.engine.readDownloadChunk(
        cmd.downloadId,
        cmd.offset,
        clampedMax,
        cmd.discardOnEof === true,
        { expectedTabId: tracked.browserId, actor },
      );
      return {
        kind: "downloadChunk",
        downloadId: chunk.downloadId,
        dataBase64: chunk.dataBase64,
        totalBytes: chunk.totalBytes,
        eof: chunk.eof,
      };
    }
    case "discardDownload": {
      checkAgentControl(scope, "discard downloads");
      await tracked.engineEntry.engine.discardDownload(cmd.downloadId, {
        expectedTabId: tracked.browserId,
      });
      return actionState(scope);
    }
    default: {
      const exhaustive: never = cmd;
      return exhaustive;
    }
  }
}

export async function executeBrowserCommand(
  scope: Scope,
  cmd: BrowserCommand,
): Promise<BrowserCommandResult> {
  try {
    switch (cmd.kind) {
      case "navigate":
      case "back":
      case "forward":
      case "reload":
      case "stop":
        return await navigate(scope, cmd);
      case "snapshot":
      case "screenshot":
      case "console":
      case "network":
        return await readTab(scope, cmd);
      case "click":
      case "fill":
      case "type":
      case "press":
      case "select":
      case "scroll":
        return await interact(scope, cmd);
      case "upload":
      case "wait":
      case "evaluate":
        return await workspaceAction(scope, cmd);
      case "input":
      case "control":
      case "setViewport":
      case "readDownload":
      case "discardDownload":
        return await control(scope, cmd);
      default: {
        const exhaustive: never = cmd;
        return exhaustive;
      }
    }
  } catch (error) {
    throw wrapRunnerError(error);
  }
}
