/** Human keyboard, pointer and clipboard input and transient DOM select popups. */
import type { TabInteraction } from "./tab-access";
import { detectPlatform } from "./discovery";
import { randomUUID } from "node:crypto";
import {
  isRecord,
  readArray,
  readBoolean,
  readNumber,
  readRecord,
  readString,
} from "./json-guards";
import { resolveKeyDefinition } from "./key-map";
import type {
  ClipboardActionKind,
  HumanInputEvent,
  PlatformKind,
  SelectPopupInfo,
  SelectPopupOption,
} from "./types";

interface PendingSelectPopup {
  readonly objectId: string;
  readonly multiple: boolean;
  readonly optionCount: number;
}

export class TabInput {
  readonly #access: TabInteraction;
  readonly #platform: PlatformKind;
  readonly #onSelectPopup: ((popup: SelectPopupInfo) => void) | undefined;
  #documentRevision = 0;
  readonly #pendingSelectPopups = new Map<string, PendingSelectPopup>();

  constructor(
    access: TabInteraction,
    options: {
      readonly platform?: PlatformKind;
      readonly onSelectPopup?: (popup: SelectPopupInfo) => void;
    },
  ) {
    this.#access = access;
    this.#platform = options.platform ?? detectPlatform();
    this.#onSelectPopup = options.onSelectPopup;
  }

  public async dispatchHumanInput(event: HumanInputEvent): Promise<void> {
    this.#access.assertOpen();
    this.#access.touch();
    switch (event.kind) {
      case "mouse": {
        let type = "mouseReleased";
        if (event.action === "move") {
          type = "mouseMoved";
        } else if (event.action === "down") {
          type = "mousePressed";
        }
        await this.#access.session.send("Input.dispatchMouseEvent", {
          type,
          x: event.x,
          y: event.y,
          button: event.button ?? (event.action === "move" ? "none" : "left"),
          clickCount: event.clickCount ?? (event.action === "move" ? 0 : 1),
          modifiers: event.modifiers ?? 0,
        });
        if (
          event.action === "down" &&
          (event.button === undefined || event.button === "left")
        ) {
          await this.#maybeEmitSelectPopupAtPoint(event.x, event.y);
        }
        return;
      }
      case "wheel": {
        this.#access.screencast.notifyMotionActivity();
        await this.#access.session.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: event.x,
          y: event.y,
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          modifiers: event.modifiers ?? 0,
        });
        return;
      }
      case "key": {
        const type = event.action === "down" ? "keyDown" : "keyUp";
        const resolved = resolveKeyDefinition(event.key);
        const code = event.code ?? resolved.code;
        const vk =
          event.windowsVirtualKeyCode ??
          (resolved.windowsVirtualKeyCode > 0
            ? resolved.windowsVirtualKeyCode
            : undefined);
        await this.#access.session.send("Input.dispatchKeyEvent", {
          type,
          key: event.key,
          ...(code.length > 0 ? { code } : {}),
          ...(event.text !== undefined ? { text: event.text } : {}),
          ...(vk !== undefined ? { windowsVirtualKeyCode: vk } : {}),
          modifiers: event.modifiers ?? 0,
        });
        if (
          event.action === "down" &&
          (event.key === " " ||
            event.key === "Spacebar" ||
            event.key === "F4" ||
            (event.key === "ArrowDown" && ((event.modifiers ?? 0) & 1) !== 0))
        ) {
          await this.#maybeEmitSelectPopupForActive();
        }
        return;
      }
      case "insertText": {
        await this.#access.session.send("Input.insertText", {
          text: event.text,
        });
      }
    }
  }

  /**
   * Apply a human-selected `<select>` popup choice (or dismiss when `selectedIndices === null`),
   * updating the DOM `<select>` value and firing `input` + `change` events.
   */
  public async respondToSelectPopup(
    popupId: string,
    selectedIndices: readonly number[] | null,
  ): Promise<boolean> {
    this.#access.assertOpen();
    this.#access.touch();
    const pending = this.#pendingSelectPopups.get(popupId);
    if (pending === undefined) {
      return false;
    }
    this.#pendingSelectPopups.delete(popupId);
    try {
      if (selectedIndices === null) {
        return true;
      }
      const validIndices = selectedIndices.filter(
        (idx) => Number.isInteger(idx) && idx >= 0 && idx < pending.optionCount,
      );
      await this.#access.session.send("Runtime.callFunctionOn", {
        objectId: pending.objectId,
        arguments: [{ value: validIndices }],
        returnByValue: true,
        functionDeclaration: `function(indices) {
          if (!this || this.tagName !== "SELECT" || this.disabled) return false;
          const opts = Array.from(this.options || []);
          const wanted = new Set(indices);
          if (this.multiple) {
            for (let i = 0; i < opts.length; i += 1) {
              const opt = opts[i];
              if (opt && !opt.disabled && !(opt.parentElement && opt.parentElement.disabled)) {
                opt.selected = wanted.has(i);
              }
            }
          } else {
            const picked = indices.find((i) => {
              const opt = opts[i];
              return opt && !opt.disabled && !(opt.parentElement && opt.parentElement.disabled);
            });
            if (picked === undefined) return false;
            this.selectedIndex = picked;
            for (let i = 0; i < opts.length; i += 1) {
              if (opts[i]) opts[i].selected = i === picked;
            }
          }
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        }`,
      });
      this.#access.screencast.notifyMotionActivity();
      return true;
    } finally {
      await this.#access.releaseRemoteObject(pending.objectId);
    }
  }

  /**
   * Perform a human clipboard action (`copy` / `cut` / `paste` / `selectAll`) safely across
   * `<input>`, `<textarea>`, `contentEditable`, and regular document selections while strictly
   * respecting `secretTaint` and `<input type="password">`.
   */
  public async clipboardAction(
    action: ClipboardActionKind,
    text?: string,
  ): Promise<string | undefined> {
    this.#access.assertOpen();
    this.#access.touch();
    switch (action) {
      case "paste": {
        if (text !== undefined && text.length > 0) {
          await this.#access.session.send("Input.insertText", { text });
          this.#access.screencast.notifyMotionActivity();
        }
        return undefined;
      }
      case "selectAll": {
        const mod = this.#platform === "darwin" ? 4 : 2;
        await this.#access.session.send("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: "a",
          code: "KeyA",
          windowsVirtualKeyCode: 65,
          commands: ["selectAll"],
          modifiers: mod,
        });
        await this.#access.session.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "a",
          code: "KeyA",
          windowsVirtualKeyCode: 65,
          modifiers: mod,
        });
        return undefined;
      }
      case "copy":
      case "cut": {
        if (this.#access.secretTaint()) {
          return undefined;
        }
        const isCut = action === "cut";
        const res = await this.#access.session.send("Runtime.evaluate", {
          expression: `(() => {
            let active = document.activeElement;
            while (active && active.shadowRoot && active.shadowRoot.activeElement) {
              active = active.shadowRoot.activeElement;
            }
            if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) {
              if (active.tagName === "INPUT" && String(active.type || "").toLowerCase() === "password") {
                return "";
              }
              const val = typeof active.value === "string" ? active.value : "";
              const start = typeof active.selectionStart === "number" ? active.selectionStart : 0;
              const end = typeof active.selectionEnd === "number" ? active.selectionEnd : start;
              const selected = end > start ? val.slice(start, end) : "";
              if (${String(isCut)} && selected.length > 0 && !active.readOnly && !active.disabled) {
                active.value = val.slice(0, start) + val.slice(end);
                try {
                  active.setSelectionRange(start, start);
                } catch {}
                active.dispatchEvent(new Event("input", { bubbles: true }));
                active.dispatchEvent(new Event("change", { bubbles: true }));
              }
              return selected;
            }
            const sel = String(window.getSelection?.()?.toString() ?? "");
            if (${String(isCut)} && sel.length > 0) {
              try {
                document.execCommand?.("cut");
              } catch {}
            }
            return sel;
          })()`,
          returnByValue: true,
        });
        if (isCut) {
          this.#access.screencast.notifyMotionActivity();
        }
        const resultObj = readRecord(res, "result");
        const val = resultObj !== undefined ? resultObj.value : undefined;
        return typeof val === "string" ? val : "";
      }
      default: {
        const unreachable: never = action;
        return unreachable;
      }
    }
  }

  reset(): void {
    this.#documentRevision++;
    this.#clearPendingSelectPopups();
  }

  #clearPendingSelectPopups(): void {
    if (this.#pendingSelectPopups.size === 0) {
      return;
    }
    const entries = [...this.#pendingSelectPopups.values()];
    this.#pendingSelectPopups.clear();
    for (const item of entries) {
      void this.#access.releaseRemoteObject(item.objectId);
    }
  }

  async #maybeEmitSelectPopupAtPoint(x: number, y: number): Promise<void> {
    if (this.#onSelectPopup === undefined || this.#access.isDisposed()) {
      return;
    }
    const revision = this.#documentRevision;
    try {
      const res = await this.#access.session.send("Runtime.evaluate", {
        expression: `(() => {
          let el = document.elementFromPoint(${String(x)}, ${String(y)});
          while (el && el.shadowRoot) {
            const inner = el.shadowRoot.elementFromPoint(${String(x)}, ${String(y)});
            if (!inner || inner === el) break;
            el = inner;
          }
          const sel = el && typeof el.closest === "function" ? el.closest("select") : null;
          if (!sel || sel.disabled || (sel.size || 0) > 1) return null;
          return sel;
        })()`,
        returnByValue: false,
      });
      await this.#inspectSelectRemoteResult(res, revision);
    } catch {
      // Ignore probe failures on restricted pages or mock CDP servers without elementFromPoint.
    }
  }

  async #maybeEmitSelectPopupForActive(): Promise<void> {
    if (this.#onSelectPopup === undefined || this.#access.isDisposed()) {
      return;
    }
    const revision = this.#documentRevision;
    try {
      const res = await this.#access.session.send("Runtime.evaluate", {
        expression: `(() => {
          let el = document.activeElement;
          while (el && el.shadowRoot && el.shadowRoot.activeElement) {
            el = el.shadowRoot.activeElement;
          }
          if (!el || el.tagName !== "SELECT" || el.disabled || (el.size || 0) > 1) return null;
          return el;
        })()`,
        returnByValue: false,
      });
      await this.#inspectSelectRemoteResult(res, revision);
    } catch {
      // Ignore probe failures.
    }
  }

  async #inspectSelectRemoteResult(
    res: Readonly<Record<string, unknown>>,
    revision: number,
  ): Promise<void> {
    if (this.#onSelectPopup === undefined || this.#access.isDisposed()) {
      return;
    }
    const resultObj = readRecord(res, "result");
    const objectId =
      resultObj !== undefined ? readString(resultObj, "objectId") : undefined;
    if (objectId === undefined) {
      return;
    }
    let retained = false;
    try {
      if (revision !== this.#documentRevision) {
        return;
      }
      const details = await this.#access.session.send(
        "Runtime.callFunctionOn",
        {
          objectId,
          returnByValue: true,
          functionDeclaration: `function() {
          if (!this || this.tagName !== "SELECT" || this.disabled || (this.size || 0) > 1) {
            return null;
          }
          const r = this.getBoundingClientRect();
          const options = Array.from(this.options || []).map((opt, index) => {
            const parent = opt.parentElement;
            const inGroup = parent && parent.tagName === "OPTGROUP";
            return {
              index,
              label: String(opt.label || opt.text || ""),
              disabled: Boolean(opt.disabled || (inGroup && parent.disabled)),
              selected: Boolean(opt.selected),
              ...(inGroup && parent.label ? { groupLabel: String(parent.label) } : {}),
            };
          });
          return {
            bounds: {
              x: Math.round(r.left),
              y: Math.round(r.top),
              width: Math.max(1, Math.round(r.width)),
              height: Math.max(1, Math.round(r.height)),
            },
            multiple: Boolean(this.multiple),
            options,
          };
        }`,
        },
      );
      if (this.#access.isDisposed() || revision !== this.#documentRevision) {
        return;
      }
      const detailObj = readRecord(details, "result");
      const value =
        detailObj !== undefined ? readRecord(detailObj, "value") : undefined;
      if (value === undefined) {
        return;
      }
      const rawBounds = readRecord(value, "bounds");
      const rawOptions = readArray(value, "options");
      if (rawBounds === undefined || rawOptions === undefined) {
        return;
      }
      const bx = readNumber(rawBounds, "x") ?? 0;
      const by = readNumber(rawBounds, "y") ?? 0;
      const bw = readNumber(rawBounds, "width") ?? 160;
      const bh = readNumber(rawBounds, "height") ?? 28;
      const multiple = readBoolean(value, "multiple") === true;
      const options: SelectPopupOption[] = [];
      for (const item of rawOptions) {
        if (!isRecord(item)) {
          continue;
        }
        const index = readNumber(item, "index");
        const label = readString(item, "label");
        if (index === undefined || label === undefined) {
          continue;
        }
        const disabled = readBoolean(item, "disabled");
        const selected = readBoolean(item, "selected");
        const groupLabel = readString(item, "groupLabel");
        options.push({
          index,
          label,
          ...(disabled === true ? { disabled: true } : {}),
          ...(selected === true ? { selected: true } : {}),
          ...(groupLabel !== undefined && groupLabel.length > 0
            ? { groupLabel }
            : {}),
        });
      }
      if (options.length === 0) {
        return;
      }
      this.#clearPendingSelectPopups();
      const popupId = `sel_${randomUUID().slice(0, 12)}`;
      this.#pendingSelectPopups.set(popupId, {
        objectId,
        multiple,
        optionCount: options.length,
      });
      retained = true;
      this.#onSelectPopup({
        popupId,
        bounds: { x: bx, y: by, width: bw, height: bh },
        multiple,
        options,
      });
    } finally {
      if (!retained) {
        await this.#access.releaseRemoteObject(objectId);
      }
    }
  }
}
