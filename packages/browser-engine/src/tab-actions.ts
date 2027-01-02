/** Agent actions and observations share the active document's ARIA reference map. */
import type { TabInteraction } from "./tab-access";
import { buildAriaSnapshot, parseRawAxNodes } from "./aria-snapshot";
import { BrowserEngineError } from "./errors";
import {
  readArray,
  readBoolean,
  readNumber,
  readRecord,
  readString,
} from "./json-guards";
import { hasNonShiftModifier, parseKeyChord } from "./key-map";
import {
  assertEvaluateSize,
  assertNotSecretTainted,
  clampWaitTimeoutMs,
  narrowUploadRoots,
  validateUploadPaths,
} from "./security";
import type {
  ActionActor,
  ActionEffects,
  ActionResult,
  ClickOptions,
  ElementTarget,
  EvaluateOptions,
  EvaluateResult,
  FillOptions,
  PressOptions,
  ScreenshotOptions,
  ScreenshotResult,
  ScrollOptions,
  SelectOptions,
  SnapshotOptions,
  SnapshotRefEntry,
  SnapshotResult,
  TypeOptions,
  UploadOptions,
  WaitOptions,
} from "./types";

function isRefString(text: string): boolean {
  return /^@e\d+$/u.test(text.trim());
}

function extractExceptionMessage(
  res: Readonly<Record<string, unknown>>,
): string | null {
  const details = readRecord(res, "exceptionDetails");
  if (details === undefined) {
    return null;
  }
  const exceptionObj = readRecord(details, "exception");
  return (
    (exceptionObj !== undefined
      ? readString(exceptionObj, "description")
      : undefined) ??
    readString(details, "text") ??
    "Script threw an exception"
  );
}

export interface TabActionGate extends TabInteraction {
  assertActorAllowed(actor: ActionActor): void;
  now(): number;
  runWithEffects<T extends Record<string, unknown>>(
    actor: ActionActor,
    fn: () => Promise<T>,
  ): Promise<T & { readonly effects: ActionEffects }>;
}

interface ActionAccess extends TabActionGate {
  readonly allowedUploadRoots: readonly string[];
  refreshPageMeta(): Promise<void>;
  cancellableSleep(ms: number): Promise<void>;
  url(): string;
  title(): string;
  hasInFlightRequests(): boolean;
}

export class TabActions {
  readonly #access: ActionAccess;
  readonly #refMap = new Map<string, SnapshotRefEntry>();
  #lastSnapshotKey: string | null = null;
  #lastSnapshotLines: readonly string[] | null = null;
  #resetEpoch = 0;

  constructor(access: ActionAccess) {
    this.#access = access;
  }

  reset(): void {
    this.#resetEpoch += 1;
    this.#refMap.clear();
    this.#lastSnapshotKey = null;
    this.#lastSnapshotLines = null;
  }
  public async snapshot(
    options: SnapshotOptions = {},
  ): Promise<SnapshotResult> {
    this.#access.assertOpen();
    assertNotSecretTainted(this.#access.secretTaint(), "snapshot");
    this.#access.touch();
    const epoch = this.#resetEpoch;
    await this.#access.refreshPageMeta();
    this.#access.assertOpen();
    assertNotSecretTainted(this.#access.secretTaint(), "snapshot");
    if (this.#resetEpoch !== epoch) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        "Document navigated while capturing snapshot.",
      );
    }

    const selector =
      options.selector !== undefined && options.selector.trim().length > 0
        ? options.selector.trim()
        : undefined;
    let rootBackendNodeId: number | undefined = undefined;
    if (selector !== undefined) {
      rootBackendNodeId = await this.#resolveSelectorBackendNodeId(selector);
    }

    const snapshotKey = JSON.stringify({
      interactive: options.interactive === true,
      selector: selector ?? null,
    });
    const compatiblePrevious =
      this.#lastSnapshotKey === snapshotKey ? this.#lastSnapshotLines : null;

    const axResult = await this.#access.session.send(
      "Accessibility.getFullAXTree",
    );
    this.#access.assertOpen();
    assertNotSecretTainted(this.#access.secretTaint(), "snapshot");
    if (this.#resetEpoch !== epoch) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        "Document navigated while capturing snapshot.",
      );
    }
    const rawNodes = parseRawAxNodes(readArray(axResult, "nodes") ?? []);
    const built = buildAriaSnapshot(rawNodes, options, {
      ...(rootBackendNodeId !== undefined ? { rootBackendNodeId } : {}),
      previousLines: compatiblePrevious,
    });

    this.#refMap.clear();
    for (const refEntry of built.refs) {
      this.#refMap.set(refEntry.ref, refEntry);
    }
    this.#lastSnapshotKey = snapshotKey;
    this.#lastSnapshotLines = built.lines;

    return {
      url: this.#access.url(),
      title: this.#access.title(),
      yaml: built.yaml,
      refs: built.refs,
      isDelta: built.isDelta,
      changed: built.changed,
      truncated: built.truncated,
      totalRefs: built.totalRefs,
      charCount: built.charCount,
    };
  }

  public async screenshot(
    options: ScreenshotOptions = {},
  ): Promise<ScreenshotResult> {
    this.#access.assertOpen();
    assertNotSecretTainted(this.#access.secretTaint(), "screenshot");
    this.#access.touch();
    const format = options.format ?? "png";
    const fullPage = options.fullPage === true;
    const params: Record<string, unknown> = {
      format,
      captureBeyondViewport: fullPage,
    };
    if (format === "jpeg" && options.quality !== undefined) {
      params.quality = options.quality;
    }

    const viewport = this.#access.screencast.currentViewport();
    let width = viewport.width;
    let height = viewport.height;
    if (fullPage) {
      try {
        const metrics = await this.#access.session.send(
          "Page.getLayoutMetrics",
        );
        const contentSize =
          readRecord(metrics, "cssContentSize") ??
          readRecord(metrics, "contentSize");
        const contentWidth =
          contentSize !== undefined
            ? readNumber(contentSize, "width")
            : undefined;
        const contentHeight =
          contentSize !== undefined
            ? readNumber(contentSize, "height")
            : undefined;
        if (contentWidth !== undefined && contentWidth > 0) {
          width = Math.round(contentWidth);
        }
        if (contentHeight !== undefined && contentHeight > 0) {
          height = Math.round(contentHeight);
        }
      } catch {
        // Keep viewport dimensions if getLayoutMetrics is unavailable
      }
    }

    assertNotSecretTainted(this.#access.secretTaint(), "screenshot");
    const result = await this.#access.session.send(
      "Page.captureScreenshot",
      params,
    );
    assertNotSecretTainted(this.#access.secretTaint(), "screenshot");
    const dataBase64 = readString(result, "data") ?? "";
    return {
      format,
      dataBase64,
      width,
      height,
    };
  }

  public async click(
    target: ElementTarget,
    options: ClickOptions = {},
  ): Promise<ActionResult> {
    this.#access.assertOpen();
    const actor = options.actor ?? "agent";
    this.#access.assertActorAllowed(actor);
    const result = await this.#access.runWithEffects(actor, async () => {
      const point = await this.#resolveClickPoint(target);
      const button = options.button ?? "left";
      const clickCount = Math.max(1, Math.floor(options.clickCount ?? 1));
      const modifiers = options.modifiers ?? 0;

      await this.#access.session.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: point.x,
        y: point.y,
        button: "none",
        modifiers,
      });
      for (let count = 1; count <= clickCount; count += 1) {
        await this.#access.session.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: point.x,
          y: point.y,
          button,
          clickCount: count,
          modifiers,
        });
        await this.#access.session.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: point.x,
          y: point.y,
          button,
          clickCount: count,
          modifiers,
        });
      }
      // Input acknowledgements and navigation history can arrive before the
      // renderer's console events. Round-trip through Runtime once per click.
      try {
        await this.#access.session.send("Runtime.getIsolateId", undefined, {
          timeoutMs: 1000,
        });
      } catch {
        // Navigation can replace the renderer. Never replay a dispatched click.
      }
      await this.#access.refreshPageMeta();
      return { ok: true as const };
    });
    return result;
  }

  public async fill(
    target: Exclude<ElementTarget, { readonly x: number; readonly y: number }>,
    value: string,
    options: FillOptions = {},
  ): Promise<ActionResult> {
    this.#access.assertOpen();
    const actor = options.actor ?? "agent";
    this.#access.assertActorAllowed(actor);
    const result = await this.#access.runWithEffects(actor, async () => {
      const backendNodeId = await this.#resolveTargetBackendNodeId(target);
      await this.#callElementFunction(
        backendNodeId,
        [{ value }],
        `function(val) {
          if (this.disabled || this.getAttribute?.("aria-disabled") === "true") {
            return { ok: false, reason: "element is disabled" };
          }
          if (this.readOnly || this.getAttribute?.("aria-readonly") === "true") {
            return { ok: false, reason: "element is read-only" };
          }
          if (typeof this.focus === "function") {
            this.focus();
          }
          if (this.isContentEditable) {
            this.textContent = val;
            this.dispatchEvent(new Event("input", { bubbles: true }));
            this.dispatchEvent(new Event("change", { bubbles: true }));
            return { ok: true };
          }
          if (this.tagName !== "INPUT" && this.tagName !== "TEXTAREA") {
            return { ok: false, reason: "target is not an input, textarea, or contentEditable element" };
          }
          const view = this.ownerDocument?.defaultView ?? window;
          const proto = this.tagName === "TEXTAREA"
            ? view.HTMLTextAreaElement.prototype
            : view.HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, "value");
          if (desc && typeof desc.set === "function") {
            desc.set.call(this, val);
          } else {
            this.value = val;
          }
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true };
        }`,
        "Fill",
      );
      await this.#access.refreshPageMeta();
      return { ok: true as const };
    });
    return result;
  }

  public async type(
    target:
      | Exclude<ElementTarget, { readonly x: number; readonly y: number }>
      | undefined,
    text: string,
    options: TypeOptions = {},
  ): Promise<ActionResult> {
    this.#access.assertOpen();
    const actor = options.actor ?? "agent";
    this.#access.assertActorAllowed(actor);
    const result = await this.#access.runWithEffects(actor, async () => {
      if (target !== undefined) {
        const backendNodeId = await this.#resolveTargetBackendNodeId(target);
        await this.#access.session.send("DOM.focus", { backendNodeId });
      }
      const delayMs = options.delayMs ?? 0;
      if (delayMs <= 0) {
        await this.#access.session.send("Input.insertText", { text });
      } else {
        for (const char of text) {
          await this.#access.session.send("Input.insertText", { text: char });
          await this.#access.cancellableSleep(delayMs);
        }
      }
      await this.#access.refreshPageMeta();
      return { ok: true as const };
    });
    return result;
  }

  public async press(
    key: string,
    options: PressOptions = {},
  ): Promise<ActionResult> {
    this.#access.assertOpen();
    const actor = options.actor ?? "agent";
    this.#access.assertActorAllowed(actor);
    const result = await this.#access.runWithEffects(actor, async () => {
      const parsed = parseKeyChord(key, options.modifiers ?? 0);
      const { definition, modifiers } = parsed;
      const suppressText = hasNonShiftModifier(modifiers);
      const textToEmit = suppressText ? undefined : definition.text;
      await this.#access.session.send("Input.dispatchKeyEvent", {
        type: textToEmit !== undefined ? "keyDown" : "rawKeyDown",
        key: definition.key,
        code: definition.code,
        windowsVirtualKeyCode: definition.windowsVirtualKeyCode,
        ...(textToEmit !== undefined ? { text: textToEmit } : {}),
        modifiers,
      });
      await this.#access.session.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: definition.key,
        code: definition.code,
        windowsVirtualKeyCode: definition.windowsVirtualKeyCode,
        modifiers,
      });
      await this.#access.refreshPageMeta();
      return { ok: true as const };
    });
    return result;
  }

  public async select(
    target: Exclude<ElementTarget, { readonly x: number; readonly y: number }>,
    values: string | readonly string[],
    options: SelectOptions = {},
  ): Promise<ActionResult> {
    this.#access.assertOpen();
    const actor = options.actor ?? "agent";
    this.#access.assertActorAllowed(actor);
    const result = await this.#access.runWithEffects(actor, async () => {
      const wanted = typeof values === "string" ? [values] : [...values];
      const backendNodeId = await this.#resolveTargetBackendNodeId(target);
      await this.#callElementFunction(
        backendNodeId,
        [{ value: wanted }],
        `function(wantedValues) {
          if (this.tagName !== "SELECT") {
            return { ok: false, reason: "target is not a <select> element" };
          }
          if (this.disabled || this.getAttribute?.("aria-disabled") === "true") {
            return { ok: false, reason: "select element is disabled" };
          }
          const opts = Array.from(this.options);
          const matchedFlags = opts.map(
            (opt) => wantedValues.includes(opt.value) || wantedValues.includes(opt.text.trim()),
          );
          const matched = matchedFlags.filter(Boolean).length;
          if (matched === 0) {
            return { ok: false, reason: "no matching option found" };
          }
          for (let i = 0; i < opts.length; i += 1) {
            opts[i].selected = Boolean(matchedFlags[i]);
          }
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true, matched };
        }`,
        "Select",
      );
      await this.#access.refreshPageMeta();
      return { ok: true as const };
    });
    return result;
  }

  public async scroll(options: ScrollOptions = {}): Promise<ActionResult> {
    this.#access.assertOpen();
    const actor = options.actor ?? "agent";
    this.#access.assertActorAllowed(actor);
    const result = await this.#access.runWithEffects(actor, async () => {
      if (options.target !== undefined) {
        const backendNodeId = await this.#resolveTargetBackendNodeId(
          options.target,
        );
        await this.#access.session.send("DOM.scrollIntoViewIfNeeded", {
          backendNodeId,
        });
      }
      const deltaX = options.deltaX ?? 0;
      const deltaY = options.deltaY ?? (options.target === undefined ? 400 : 0);
      if (deltaX !== 0 || deltaY !== 0) {
        const viewport = this.#access.screencast.currentViewport();
        this.#access.screencast.notifyMotionActivity();
        await this.#access.session.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: options.x ?? Math.round(viewport.width / 2),
          y: options.y ?? Math.round(viewport.height / 2),
          deltaX,
          deltaY,
        });
        if (!this.#access.secretTaint()) {
          // Wait for Chromium's compositor to commit the wheel delta before returning
          // so subsequent click/snapshot calls read post-scroll viewport coordinates.
          try {
            await this.#access.session.send("Runtime.evaluate", {
              expression:
                "new Promise(r => { const t = setTimeout(r, 80); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(); })); })",
              awaitPromise: true,
              returnByValue: true,
            });
          } catch {
            // Ignore when page context is navigating or mocked
          }
        }
      }
      await this.#access.refreshPageMeta();
      return { ok: true as const };
    });
    return result;
  }

  public async upload(
    target: Exclude<ElementTarget, { readonly x: number; readonly y: number }>,
    paths: readonly string[],
    options: UploadOptions = {},
  ): Promise<ActionResult> {
    this.#access.assertOpen();
    const actor = options.actor ?? "agent";
    this.#access.assertActorAllowed(actor);
    const roots =
      options.allowedRoots !== undefined
        ? await narrowUploadRoots(
            this.#access.allowedUploadRoots,
            options.allowedRoots,
          )
        : this.#access.allowedUploadRoots;
    // Fail-closed realpath validation BEFORE issuing any CDP command.
    const verifiedPaths = await validateUploadPaths(paths, roots);

    const result = await this.#access.runWithEffects(actor, async () => {
      const backendNodeId = await this.#resolveTargetBackendNodeId(target);
      await this.#access.session.send("DOM.setFileInputFiles", {
        backendNodeId,
        files: [...verifiedPaths],
      });
      await this.#access.refreshPageMeta();
      return { ok: true as const };
    });
    return result;
  }

  public async wait(options: WaitOptions): Promise<ActionResult> {
    this.#access.assertOpen();
    const actor = options.actor ?? "agent";
    this.#access.assertActorAllowed(actor);

    const assertWaitSecretTaint = (): void => {
      if (!this.#access.secretTaint()) {
        return;
      }
      if (options.text !== undefined) {
        assertNotSecretTainted(true, "waitText");
      }
      if (options.selector !== undefined || options.url !== undefined) {
        assertNotSecretTainted(true, "wait");
      }
    };
    assertWaitSecretTaint();

    if (
      options.delayMs !== undefined &&
      (!Number.isFinite(options.delayMs) || options.delayMs < 0)
    ) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        `wait() delayMs must be a non-negative finite number, got ${String(options.delayMs)}.`,
      );
    }

    const hasCondition =
      options.text !== undefined ||
      options.url !== undefined ||
      options.selector !== undefined ||
      options.networkIdle === true ||
      options.delayMs !== undefined;
    if (!hasCondition) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        "wait() requires at least one condition (text, url, selector, networkIdle, or delayMs).",
      );
    }

    this.#access.touch();
    const timeoutMs = clampWaitTimeoutMs(options.timeoutMs);

    const result = await this.#access.runWithEffects(actor, async () => {
      assertWaitSecretTaint();
      const deadline = this.#access.now() + timeoutMs;

      if (options.delayMs !== undefined && options.delayMs > 0) {
        const sleepMs = Math.min(options.delayMs, timeoutMs);
        await this.#access.cancellableSleep(sleepMs);
      }

      const hasPollCondition =
        options.text !== undefined ||
        options.url !== undefined ||
        options.selector !== undefined ||
        options.networkIdle === true;
      if (!hasPollCondition) {
        await this.#access.refreshPageMeta();
        return { ok: true as const };
      }

      let idleSince: number | null = null;
      const pollIntervalMs = 100;

      for (;;) {
        if (this.#access.isDisposed() || this.#access.session.isClosed()) {
          throw new BrowserEngineError(
            "CDP_DISCONNECTED",
            "Tab closed while waiting.",
          );
        }
        this.#access.assertActorAllowed(actor);
        assertWaitSecretTaint();

        const matched = await this.#checkWaitCondition(options, idleSince);
        if (matched.satisfied) {
          await this.#access.refreshPageMeta();
          return { ok: true as const };
        }
        idleSince = matched.idleSince;

        const remaining = deadline - this.#access.now();
        if (remaining <= 0) {
          throw new BrowserEngineError(
            "WAIT_TIMEOUT",
            `Wait timed out after ${String(timeoutMs)}ms.`,
            { details: { timeoutMs } },
          );
        }

        await this.#access.cancellableSleep(
          Math.min(pollIntervalMs, remaining),
        );
      }
    });
    return result;
  }

  public async evaluate(
    expression: string,
    options: EvaluateOptions = {},
  ): Promise<EvaluateResult> {
    this.#access.assertOpen();
    const actor = options.actor ?? "agent";
    this.#access.assertActorAllowed(actor);
    assertNotSecretTainted(this.#access.secretTaint(), "evaluate");
    assertEvaluateSize(expression);

    const result = await this.#access.runWithEffects(actor, async () => {
      assertNotSecretTainted(this.#access.secretTaint(), "evaluate");
      const res = await this.#access.session.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: options.awaitPromise ?? true,
      });
      assertNotSecretTainted(this.#access.secretTaint(), "evaluate");
      const exceptionText = extractExceptionMessage(res);
      if (exceptionText !== null) {
        return { value: undefined, exception: exceptionText };
      }
      const resultObj = readRecord(res, "result");
      const value = resultObj !== undefined ? resultObj.value : undefined;
      return { value };
    });
    return result;
  }

  async #callElementFunction(
    backendNodeId: number,
    args: readonly Readonly<Record<string, unknown>>[],
    functionDeclaration: string,
    actionLabel: string,
  ): Promise<void> {
    const objectId = await this.#resolveNodeObjectId(backendNodeId);
    try {
      const res = await this.#access.session.send("Runtime.callFunctionOn", {
        objectId,
        arguments: args,
        returnByValue: true,
        functionDeclaration,
      });
      const exceptionText = extractExceptionMessage(res);
      if (exceptionText !== null) {
        throw new BrowserEngineError(
          "ACTION_FAILED",
          `${actionLabel} failed: ${exceptionText}`,
        );
      }
      const resultObj = readRecord(res, "result");
      const valObj =
        resultObj !== undefined ? readRecord(resultObj, "value") : undefined;
      if (valObj !== undefined && readBoolean(valObj, "ok") === false) {
        const reason =
          readString(valObj, "reason") ?? `${actionLabel.toLowerCase()} failed`;
        throw new BrowserEngineError(
          "ACTION_FAILED",
          `${actionLabel} failed: ${reason}`,
        );
      }
    } finally {
      await this.#access.releaseRemoteObject(objectId);
    }
  }

  async #resolveClickPoint(
    target: ElementTarget,
  ): Promise<{ readonly x: number; readonly y: number }> {
    if (typeof target === "object" && "x" in target && "y" in target) {
      return { x: target.x, y: target.y };
    }
    const backendNodeId = await this.#resolveTargetBackendNodeId(target);

    // Prefer instant scrollIntoView + getBoundingClientRect() so click coordinates
    // are always exact viewport coordinates (immune to smooth-scroll lag) and
    // actionability (visible + not disabled) is always verified.
    try {
      const objectId = await this.#resolveNodeObjectId(backendNodeId);
      try {
        const rectRes = await this.#access.session.send(
          "Runtime.callFunctionOn",
          {
            objectId,
            returnByValue: true,
            functionDeclaration: `function() {
            if (this.disabled || this.getAttribute?.("aria-disabled") === "true") {
              return { x: 0, y: 0, width: 0, height: 0, disabled: true, hidden: false };
            }
            const style = window.getComputedStyle(this);
            if (style && (style.visibility === "hidden" || style.display === "none")) {
              return { x: 0, y: 0, width: 0, height: 0, disabled: false, hidden: true };
            }
            if (typeof this.scrollIntoView === "function") {
              this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
            }
            const r = this.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height, disabled: false, hidden: false };
          }`,
          },
        );
        const resultObj = readRecord(rectRes, "result");
        const rect =
          resultObj !== undefined ? readRecord(resultObj, "value") : undefined;
        if (rect !== undefined) {
          if (readBoolean(rect, "disabled") === true) {
            throw new BrowserEngineError(
              "ACTION_FAILED",
              "Target element is disabled and cannot be clicked.",
            );
          }
          if (readBoolean(rect, "hidden") === true) {
            throw new BrowserEngineError(
              "ACTION_FAILED",
              "Target element is hidden and cannot be clicked.",
            );
          }
          const width = readNumber(rect, "width") ?? 0;
          const height = readNumber(rect, "height") ?? 0;
          if (width <= 0 || height <= 0) {
            throw new BrowserEngineError(
              "ACTION_FAILED",
              "Target element is not visible (zero bounding box).",
            );
          }
          return {
            x: readNumber(rect, "x") ?? 0,
            y: readNumber(rect, "y") ?? 0,
          };
        }
      } finally {
        await this.#access.releaseRemoteObject(objectId);
      }
    } catch (error: unknown) {
      if (
        error instanceof BrowserEngineError &&
        error.code === "ACTION_FAILED"
      ) {
        throw error;
      }
      // Fall back to DOM.getBoxModel when Runtime.callFunctionOn is unavailable
    }

    try {
      await this.#access.session.send("DOM.scrollIntoViewIfNeeded", {
        backendNodeId,
      });
    } catch {
      // Element may already be in view or non-scrollable
    }
    const box = await this.#access.session.send("DOM.getBoxModel", {
      backendNodeId,
    });
    const model = readRecord(box, "model");
    const quad =
      model !== undefined
        ? (readArray(model, "content") ?? readArray(model, "border"))
        : undefined;
    if (quad !== undefined && quad.length >= 8) {
      const nums = quad.filter((val): val is number => typeof val === "number");
      if (nums.length >= 8) {
        const x =
          ((nums[0] ?? 0) + (nums[2] ?? 0) + (nums[4] ?? 0) + (nums[6] ?? 0)) /
          4;
        const y =
          ((nums[1] ?? 0) + (nums[3] ?? 0) + (nums[5] ?? 0) + (nums[7] ?? 0)) /
          4;
        return { x, y };
      }
    }
    throw new BrowserEngineError(
      "ACTION_FAILED",
      "Could not resolve clickable bounding box for target element.",
    );
  }

  async #resolveTargetBackendNodeId(
    target: Exclude<ElementTarget, { readonly x: number; readonly y: number }>,
  ): Promise<number> {
    if (typeof target === "string") {
      if (isRefString(target)) {
        return this.#lookupRefBackendNodeId(target.trim());
      }
      const nodeId = await this.#resolveSelectorBackendNodeId(target);
      return nodeId;
    }
    if ("ref" in target) {
      return this.#lookupRefBackendNodeId(target.ref.trim());
    }
    const nodeId = await this.#resolveSelectorBackendNodeId(target.selector);
    return nodeId;
  }

  #lookupRefBackendNodeId(ref: string): number {
    const entry = this.#refMap.get(ref);
    if (entry === undefined) {
      throw new BrowserEngineError(
        "REF_NOT_FOUND",
        `Unknown snapshot reference "${ref}". Run snapshot() first to obtain current @eN refs.`,
        { details: { ref } },
      );
    }
    return entry.backendDOMNodeId;
  }

  async #resolveSelectorBackendNodeId(selector: string): Promise<number> {
    const doc = await this.#access.session.send("DOM.getDocument", {
      depth: 0,
    });
    const root = readRecord(doc, "root");
    const rootNodeId =
      root !== undefined ? readNumber(root, "nodeId") : undefined;
    if (rootNodeId === undefined) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        "Failed to resolve document root node.",
      );
    }
    const query = await this.#access.session.send("DOM.querySelector", {
      nodeId: rootNodeId,
      selector,
    });
    const nodeId = readNumber(query, "nodeId");
    if (nodeId === undefined || nodeId === 0) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        `Element not found for selector "${selector}".`,
        { details: { selector } },
      );
    }
    const desc = await this.#access.session.send("DOM.describeNode", {
      nodeId,
    });
    const node = readRecord(desc, "node");
    const backendNodeId =
      node !== undefined ? readNumber(node, "backendNodeId") : undefined;
    if (backendNodeId === undefined) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        `Could not resolve backendNodeId for selector "${selector}".`,
      );
    }
    return backendNodeId;
  }

  async #resolveNodeObjectId(backendNodeId: number): Promise<string> {
    const resolved = await this.#access.session.send("DOM.resolveNode", {
      backendNodeId,
    });
    const obj = readRecord(resolved, "object");
    const objectId =
      obj !== undefined ? readString(obj, "objectId") : undefined;
    if (objectId === undefined) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        `Target node (${String(backendNodeId)}) is no longer attached to the DOM.`,
      );
    }
    return objectId;
  }

  async #checkWaitCondition(
    options: WaitOptions,
    prevIdleSince: number | null,
  ): Promise<{
    readonly satisfied: boolean;
    readonly idleSince: number | null;
  }> {
    if (options.url !== undefined) {
      await this.#access.refreshPageMeta();
      if (!this.#access.url().includes(options.url)) {
        return { satisfied: false, idleSince: null };
      }
    }

    if (options.selector !== undefined) {
      try {
        await this.#resolveSelectorBackendNodeId(options.selector);
      } catch (error: unknown) {
        // Only retry missing elements; propagate syntax / protocol / disconnect errors immediately.
        if (
          error instanceof BrowserEngineError &&
          error.code === "ACTION_FAILED"
        ) {
          return { satisfied: false, idleSince: null };
        }
        throw error;
      }
    }

    if (options.text !== undefined) {
      try {
        const evalRes = await this.#access.session.send("Runtime.evaluate", {
          expression: `Boolean(document.body && document.body.innerText && document.body.innerText.includes(${JSON.stringify(options.text)}))`,
          returnByValue: true,
        });
        const resultObj = readRecord(evalRes, "result");
        const found =
          resultObj !== undefined ? readBoolean(resultObj, "value") : false;
        if (found !== true) {
          return { satisfied: false, idleSince: null };
        }
      } catch (error: unknown) {
        // Retry transient execution-context errors mid-navigation.
        if (
          error instanceof BrowserEngineError &&
          error.code === "CDP_PROTOCOL_ERROR"
        ) {
          return { satisfied: false, idleSince: null };
        }
        throw error;
      }
    }

    if (options.networkIdle === true) {
      if (this.#access.hasInFlightRequests()) {
        return { satisfied: false, idleSince: null };
      }
      const nowMs = this.#access.now();
      const idleSince = prevIdleSince ?? nowMs;
      if (nowMs - idleSince < 300) {
        return { satisfied: false, idleSince };
      }
      return { satisfied: true, idleSince };
    }

    return { satisfied: true, idleSince: prevIdleSince };
  }
}
