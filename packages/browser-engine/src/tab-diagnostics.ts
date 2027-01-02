/** Bounded CDP console and network history. Every entry records taint when captured. */
import type { TabAccess } from "./tab-access";
import { BrowserEngineError } from "./errors";
import {
  isRecord,
  readArray,
  readBoolean,
  readNumber,
  readRecord,
  readString,
} from "./json-guards";
import { RingBuffer } from "./ring-buffer";
import { assertNotSecretTainted, stripSensitiveHeaders } from "./security";
import type {
  ConsoleEntry,
  ConsoleLevel,
  ConsoleOptions,
  NetworkEntry,
  NetworkOptions,
} from "./types";

const MAX_CONSOLE_ENTRIES = 200;
const MAX_NETWORK_ENTRIES = 500;
export const MAX_NETWORK_BYTES = 16 * 1024 * 1024;
export const MAX_NETWORK_RESOURCE_BYTES = 4 * 1024 * 1024;
const MAX_EFFECT_CONSOLE_ERRORS = 5;
interface StoredConsoleEntry extends ConsoleEntry {
  readonly tainted: boolean;
}

interface MutableNetworkRecord {
  readonly requestId: string;
  url: string;
  method: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  failed?: boolean;
  errorText?: string;
  startedAt: number;
  finishedAt?: number;
  encodedDataLength?: number;
  tainted: boolean;
}

function estimateNetworkEntryBytes(entry: MutableNetworkRecord): number {
  let bytes = entry.url.length + entry.method.length + 128;
  for (const [k, v] of Object.entries(entry.requestHeaders)) {
    bytes += k.length + v.length;
  }
  for (const [k, v] of Object.entries(entry.responseHeaders)) {
    bytes += k.length + v.length;
  }
  if (entry.errorText !== undefined) {
    bytes += entry.errorText.length;
  }
  return bytes;
}

function normalizeConsoleLevel(rawType: string | undefined): ConsoleLevel {
  if (rawType === undefined) {
    return "other";
  }
  switch (rawType) {
    case "log":
      return "log";
    case "info":
      return "info";
    case "warning":
    case "warn":
      return "warn";
    case "error":
    case "assert":
      return "error";
    case "debug":
      return "debug";
    case "trace":
      return "trace";
    default:
      return "other";
  }
}

function formatRemoteObject(arg: Record<string, unknown>): string {
  const description = readString(arg, "description");
  const value = arg.value;
  if (typeof value === "string") {
    return value;
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null
  ) {
    return String(value);
  }
  if (description !== undefined) {
    return description;
  }
  const type = readString(arg, "type");
  return type ?? "[object]";
}

interface DiagnosticsAccess extends TabAccess {
  now(): number;
  emitState(): void;
  loadFailed(reason: string): void;
}

export class TabDiagnostics {
  readonly #access: DiagnosticsAccess;
  readonly #unsubscribers: (() => void)[] = [];
  readonly #consoleBuffer = new RingBuffer<StoredConsoleEntry>({
    maxItems: MAX_CONSOLE_ENTRIES,
    onEvict: (entry): void => {
      if (entry.level === "error" && !entry.tainted) {
        this.#consoleErrorCount -= 1;
      }
    },
  });
  readonly #networkById = new Map<string, MutableNetworkRecord>();
  readonly #inFlightRequests = new Set<string>();
  readonly #networkBuffer: RingBuffer<MutableNetworkRecord>;
  #consoleErrorCount = 0;

  constructor(access: DiagnosticsAccess) {
    this.#access = access;
    this.#networkBuffer = new RingBuffer<MutableNetworkRecord>({
      maxItems: MAX_NETWORK_ENTRIES,
      maxBytes: MAX_NETWORK_BYTES,
      measureBytes: estimateNetworkEntryBytes,
      onEvict: (evicted): void => {
        if (this.#networkById.get(evicted.requestId) === evicted) {
          this.#networkById.delete(evicted.requestId);
        }
        this.#inFlightRequests.delete(evicted.requestId);
      },
    });
  }

  public consoleDroppedCount(): number {
    return this.#consoleBuffer.droppedCount();
  }

  public networkDroppedCount(): number {
    return this.#networkBuffer.droppedCount();
  }

  resetNavigation(): void {
    this.#inFlightRequests.clear();
  }

  hasInFlightRequests(): boolean {
    return this.#inFlightRequests.size > 0;
  }
  errorCount(): number {
    return this.#consoleErrorCount;
  }
  consoleSequence(): number {
    return this.#consoleBuffer.currentSeq();
  }
  errorsSince(seq: number): string[] {
    if (this.#access.secretTaint()) {
      return [];
    }
    return this.#consoleBuffer
      .since(seq)
      .filter((entry) => !entry.tainted && entry.level === "error")
      .slice(0, MAX_EFFECT_CONSOLE_ERRORS)
      .map((entry) => entry.text);
  }

  public console(options: ConsoleOptions = {}): readonly ConsoleEntry[] {
    this.#access.assertOpen();
    assertNotSecretTainted(this.#access.secretTaint(), "console");
    this.#access.touch();
    // Never expose entries captured while secretTaint was active.
    const entries = this.#consoleBuffer
      .list()
      .filter((entry) => !entry.tainted)
      .map(
        ({ tainted: _tainted, ...publicEntry }): ConsoleEntry => publicEntry,
      );
    const filtered =
      options.level !== undefined
        ? entries.filter((entry) => entry.level === options.level)
        : entries;
    if (options.limit === undefined) {
      return filtered;
    }
    const limit = Math.max(0, Math.floor(options.limit));
    return limit === 0 ? [] : filtered.slice(-limit);
  }

  public async network(
    options: NetworkOptions = {},
  ): Promise<readonly NetworkEntry[]> {
    this.#access.assertOpen();
    assertNotSecretTainted(
      this.#access.secretTaint(),
      options.includeBody === true ? "networkBody" : "network",
    );
    this.#access.touch();
    // Never expose requests captured while secretTaint was active.
    let entries = this.#networkBuffer.list().filter((entry) => !entry.tainted);
    if (options.urlContains !== undefined && options.urlContains.length > 0) {
      const needle = options.urlContains;
      entries = entries.filter((entry) => entry.url.includes(needle));
    }
    if (options.limit !== undefined) {
      const limit = Math.max(0, Math.floor(options.limit));
      entries = limit === 0 ? [] : entries.slice(-limit);
    }

    const result: NetworkEntry[] = [];
    for (const item of entries) {
      let responseBody: string | undefined = undefined;
      let responseBodyBase64Encoded: boolean | undefined = undefined;
      // Never read response bodies for requests captured during secretTaint.
      if (
        options.includeBody === true &&
        !this.#access.secretTaint() &&
        !item.tainted
      ) {
        try {
          const bodyRes = await this.#access.session.send(
            "Network.getResponseBody",
            {
              requestId: item.requestId,
            },
          );
          assertNotSecretTainted(
            this.#access.secretTaint() || item.tainted,
            "networkBody",
          );
          responseBody = readString(bodyRes, "body");
          responseBodyBase64Encoded = readBoolean(bodyRes, "base64Encoded");
        } catch (error: unknown) {
          if (
            error instanceof BrowserEngineError &&
            error.code === "SECRET_TAINT_BLOCKED"
          ) {
            throw error;
          }
          // Body may no longer be cached by Chromium
        }
      }
      result.push({
        requestId: item.requestId,
        url: item.url,
        method: item.method,
        ...(item.resourceType !== undefined
          ? { resourceType: item.resourceType }
          : {}),
        ...(item.status !== undefined ? { status: item.status } : {}),
        ...(item.statusText !== undefined
          ? { statusText: item.statusText }
          : {}),
        ...(item.mimeType !== undefined ? { mimeType: item.mimeType } : {}),
        requestHeaders: stripSensitiveHeaders(item.requestHeaders),
        responseHeaders: stripSensitiveHeaders(item.responseHeaders),
        ...(item.failed !== undefined ? { failed: item.failed } : {}),
        ...(item.errorText !== undefined ? { errorText: item.errorText } : {}),
        startedAt: item.startedAt,
        ...(item.finishedAt !== undefined
          ? { finishedAt: item.finishedAt }
          : {}),
        ...(item.encodedDataLength !== undefined
          ? { encodedDataLength: item.encodedDataLength }
          : {}),
        ...(responseBody !== undefined ? { responseBody } : {}),
        ...(responseBodyBase64Encoded !== undefined
          ? { responseBodyBase64Encoded }
          : {}),
      });
    }
    assertNotSecretTainted(
      this.#access.secretTaint(),
      options.includeBody === true ? "networkBody" : "network",
    );
    return result;
  }

  public async networkBody(
    requestId: string,
  ): Promise<{ readonly body: string; readonly base64Encoded: boolean }> {
    this.#access.assertOpen();
    assertNotSecretTainted(this.#access.secretTaint(), "networkBody");
    const recorded = this.#networkById.get(requestId);
    if (recorded === undefined) {
      throw new BrowserEngineError(
        "SECRET_TAINT_BLOCKED",
        `Response body for unknown or evicted request "${requestId}" is denied (fail-closed).`,
        { details: { requestId } },
      );
    }
    if (recorded.tainted) {
      throw new BrowserEngineError(
        "SECRET_TAINT_BLOCKED",
        `Response body for request "${requestId}" was captured while secretTaint was active and cannot be read.`,
        { details: { requestId } },
      );
    }
    this.#access.touch();
    const res = await this.#access.session.send("Network.getResponseBody", {
      requestId,
    });
    assertNotSecretTainted(
      this.#access.secretTaint() || recorded.tainted,
      "networkBody",
    );
    return {
      body: readString(res, "body") ?? "",
      base64Encoded: readBoolean(res, "base64Encoded") ?? false,
    };
  }

  bind(): void {
    this.#unsubscribers.push(
      this.#access.session.onEvent("Runtime.consoleAPICalled", (params) => {
        const level = normalizeConsoleLevel(readString(params, "type"));
        const args = readArray(params, "args") ?? [];
        const stack = readRecord(params, "stackTrace");
        const caller = stack && readArray(stack, "callFrames")?.[0];
        const url = isRecord(caller) ? readString(caller, "url") : undefined;
        const parts: string[] = [];
        for (const arg of args) {
          if (isRecord(arg)) {
            parts.push(formatRemoteObject(arg));
          }
        }
        this.#pushConsoleEntry({
          timestamp: this.#access.now(),
          level,
          text: parts.join(" "),
          source: "console",
          ...(url !== undefined && url !== "" ? { url } : {}),
        });
      }),
    );

    this.#unsubscribers.push(
      this.#access.session.onEvent("Runtime.exceptionThrown", (params) => {
        const details = readRecord(params, "exceptionDetails");
        const exception =
          details !== undefined ? readRecord(details, "exception") : undefined;
        const text =
          (exception !== undefined
            ? readString(exception, "description")
            : undefined) ??
          (details !== undefined ? readString(details, "text") : undefined) ??
          "Uncaught exception";
        const url =
          details !== undefined ? readString(details, "url") : undefined;
        const lineNumber =
          details !== undefined ? readNumber(details, "lineNumber") : undefined;
        this.#pushConsoleEntry({
          timestamp: this.#access.now(),
          level: "error",
          text,
          source: "exception",
          ...(url !== undefined ? { url } : {}),
          ...(lineNumber !== undefined ? { lineNumber } : {}),
        });
      }),
    );

    this.#unsubscribers.push(
      this.#access.session.onEvent("Log.entryAdded", (params) => {
        const entry = readRecord(params, "entry");
        if (entry === undefined) {
          return;
        }
        const level = normalizeConsoleLevel(readString(entry, "level"));
        const text = readString(entry, "text") ?? "";
        const url = readString(entry, "url");
        const lineNumber = readNumber(entry, "lineNumber");
        this.#pushConsoleEntry({
          timestamp: this.#access.now(),
          level,
          text,
          source: "log",
          ...(url !== undefined ? { url } : {}),
          ...(lineNumber !== undefined ? { lineNumber } : {}),
        });
      }),
    );

    this.#unsubscribers.push(
      this.#access.session.onEvent("Network.requestWillBeSent", (params) => {
        const requestId = readString(params, "requestId");
        const request = readRecord(params, "request");
        if (requestId === undefined || request === undefined) {
          return;
        }
        const url = readString(request, "url") ?? "";
        const method = readString(request, "method") ?? "GET";
        const resourceType = readString(params, "type");
        const requestHeaders = stripSensitiveHeaders(
          readRecord(request, "headers"),
        );

        const existing = this.#networkById.get(requestId);
        if (existing !== undefined) {
          // HTTP redirect reuses requestId: update in place instead of duplicating.
          existing.url = url;
          existing.method = method;
          if (resourceType !== undefined) {
            existing.resourceType = resourceType;
          }
          existing.requestHeaders = {
            ...existing.requestHeaders,
            ...requestHeaders,
          };
          existing.startedAt = this.#access.now();
          if (this.#access.secretTaint()) {
            existing.tainted = true;
          }
          this.#inFlightRequests.add(requestId);
          this.#networkBuffer.updateBytes(existing);
          return;
        }

        const record: MutableNetworkRecord = {
          requestId,
          url,
          method,
          ...(resourceType !== undefined ? { resourceType } : {}),
          requestHeaders,
          responseHeaders: {},
          startedAt: this.#access.now(),
          tainted: this.#access.secretTaint(),
        };
        this.#inFlightRequests.add(requestId);
        this.#networkById.set(requestId, record);
        this.#networkBuffer.push(record);
      }),
    );

    this.#unsubscribers.push(
      this.#access.session.onEvent(
        "Network.requestWillBeSentExtraInfo",
        (params) => {
          const requestId = readString(params, "requestId");
          if (requestId === undefined) {
            return;
          }
          const existing = this.#networkById.get(requestId);
          if (existing === undefined) {
            return;
          }
          existing.requestHeaders = {
            ...existing.requestHeaders,
            ...stripSensitiveHeaders(readRecord(params, "headers")),
          };
          if (this.#access.secretTaint()) {
            existing.tainted = true;
          }
          this.#networkBuffer.updateBytes(existing);
        },
      ),
    );

    this.#unsubscribers.push(
      this.#access.session.onEvent("Network.responseReceived", (params) => {
        const requestId = readString(params, "requestId");
        const response = readRecord(params, "response");
        if (requestId === undefined || response === undefined) {
          return;
        }
        const existing = this.#networkById.get(requestId);
        if (existing === undefined) {
          return;
        }
        const status = readNumber(response, "status");
        const statusText = readString(response, "statusText");
        const mimeType = readString(response, "mimeType");
        if (status !== undefined) {
          existing.status = status;
        }
        if (statusText !== undefined) {
          existing.statusText = statusText;
        }
        if (mimeType !== undefined) {
          existing.mimeType = mimeType;
        }
        // Merge headers so earlier responseReceivedExtraInfo headers are preserved.
        existing.responseHeaders = {
          ...existing.responseHeaders,
          ...stripSensitiveHeaders(readRecord(response, "headers")),
        };
        if (this.#access.secretTaint()) {
          existing.tainted = true;
        }
        this.#networkBuffer.updateBytes(existing);
      }),
    );

    this.#unsubscribers.push(
      this.#access.session.onEvent(
        "Network.responseReceivedExtraInfo",
        (params) => {
          const requestId = readString(params, "requestId");
          if (requestId === undefined) {
            return;
          }
          const existing = this.#networkById.get(requestId);
          if (existing === undefined) {
            return;
          }
          existing.responseHeaders = {
            ...existing.responseHeaders,
            ...stripSensitiveHeaders(readRecord(params, "headers")),
          };
          if (this.#access.secretTaint()) {
            existing.tainted = true;
          }
          this.#networkBuffer.updateBytes(existing);
        },
      ),
    );

    this.#unsubscribers.push(
      this.#access.session.onEvent("Network.loadingFinished", (params) => {
        const requestId = readString(params, "requestId");
        if (requestId === undefined) {
          return;
        }
        this.#inFlightRequests.delete(requestId);
        const existing = this.#networkById.get(requestId);
        if (existing !== undefined) {
          existing.finishedAt = this.#access.now();
          if (this.#access.secretTaint()) {
            existing.tainted = true;
          }
          const encoded = readNumber(params, "encodedDataLength");
          if (encoded !== undefined) {
            existing.encodedDataLength = encoded;
          }
        }
      }),
    );

    this.#unsubscribers.push(
      this.#access.session.onEvent("Network.loadingFailed", (params) => {
        const requestId = readString(params, "requestId");
        if (requestId === undefined) {
          return;
        }
        this.#inFlightRequests.delete(requestId);
        const existing = this.#networkById.get(requestId);
        const errorText = readString(params, "errorText") ?? "Network error";
        const resourceType =
          readString(params, "type") ?? existing?.resourceType;
        if (existing !== undefined) {
          existing.failed = true;
          existing.errorText = errorText;
          existing.finishedAt = this.#access.now();
          if (this.#access.secretTaint()) {
            existing.tainted = true;
          }
          this.#networkBuffer.updateBytes(existing);
        }
        if (resourceType === "Document") {
          this.#access.loadFailed(errorText);
        }
      }),
    );
  }

  #pushConsoleEntry(entry: Omit<ConsoleEntry, "seq">): void {
    const previousCount = this.#consoleErrorCount;
    const seq = this.#consoleBuffer.currentSeq() + 1;
    this.#consoleBuffer.push({
      ...entry,
      seq,
      tainted: this.#access.secretTaint(),
    });
    if (entry.level === "error" && !this.#access.secretTaint()) {
      this.#consoleErrorCount += 1;
    }
    if (previousCount !== this.#consoleErrorCount) {
      this.#access.emitState();
    }
  }

  dispose(): void {
    for (const unsub of this.#unsubscribers) {
      unsub();
    }
    this.#unsubscribers.length = 0;
    this.#networkById.clear();
    this.#inFlightRequests.clear();
    this.#networkBuffer.clear();
    this.#consoleBuffer.clear();
  }
}
