/**
 * Local sandboxed HTML document for rendering remote browser screencast frames inside nsh `<WebView>`.
 *
 * Security invariants:
 * - Strict CSP (`default-src 'none'`, `connect-src 'none'`, `frame-src 'none'`, `object-src 'none'`,
 *   no external scripts or fonts).
 * - Authenticated bidirectional bridge via per-instance 16-byte hex token over `window.nsh.postMessage`
 *   and `window.addEventListener("message", ...)`, matching `widgets/widget-document.ts`.
 * - Zero remote DOM/script execution: only decodes JPEG frames to `<canvas>` via `createImageBitmap`,
 *   immediately acknowledges each rendered frame (`ack`) for backpressure, coalesces pointer/wheel
 *   events at 16ms, captures CJK IME via a hidden `<textarea>`, and debounces `ResizeObserver` at 150ms.
 */

const PLAYER_CSP = [
  "default-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "img-src blob: data:",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
].join("; ");

const PLAYER_STYLE = `
*{box-sizing:border-box}
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:var(--bg,transparent);user-select:none;-webkit-user-select:none}
#stage{position:relative;width:100%;height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden;touch-action:none}
#canvas{display:block;max-width:100%;max-height:100%;background:transparent;cursor:default;outline:none}
#ime{position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;border:0;padding:0;margin:0;resize:none;outline:none;pointer-events:none;background:transparent;color:transparent;caret-color:transparent;font-size:16px}
`;

export function browserPlayerDocument(token: string): string {
  const safeToken = JSON.stringify(token).replaceAll("<", "\\u003c");
  const script = `(() => {
  const token = ${safeToken};
  const stage = document.getElementById("stage");
  const canvas = document.getElementById("canvas");
  const ime = document.getElementById("ime");
  const ctx = canvas.getContext("2d", { alpha: false });

  const CURSORS = new Set([
    "default","pointer","text","crosshair","move","not-allowed","wait","progress",
    "grab","grabbing","ew-resize","ns-resize","nesw-resize","nwse-resize","zoom-in","zoom-out"
  ]);
  const BUTTON_MAP = ["left", "middle", "right", "back", "forward"];

  let remoteWidth = 1280;
  let remoteHeight = 800;
  let drawing = false;
  let queuedFrame = null;
  let composing = false;
  let lastDownAt = 0;
  let lastDownX = 0;
  let lastDownY = 0;
  let lastDownButton = -1;
  let clickCount = 1;

  // 16ms coalescing buffers for high-frequency pointermove and wheel events.
  let pendingMove = null;
  let moveTimer = null;
  let pendingWheel = null;
  let wheelTimer = null;
  let resizeTimer = null;
  let pasteFallbackTimer = null;
  let lastSentWidth = 0;
  let lastSentHeight = 0;
  let lastSentDpr = 0;

  function send(payload) {
    if (!window.nsh || typeof window.nsh.postMessage !== "function") return;
    window.nsh.postMessage(JSON.stringify({ ...payload, token }));
  }

  function sendInput(event) {
    send({ kind: "input", event });
  }

  function readModifiers(e) {
    const mods = {};
    if (e.altKey) mods.alt = true;
    if (e.ctrlKey) mods.ctrl = true;
    if (e.metaKey) mods.meta = true;
    if (e.shiftKey) mods.shift = true;
    return Object.keys(mods).length ? mods : undefined;
  }

  function layoutCanvas() {
    const sw = Math.max(1, stage.clientWidth || window.innerWidth || 1);
    const sh = Math.max(1, stage.clientHeight || window.innerHeight || 1);
    const aspect = remoteWidth > 0 && remoteHeight > 0 ? remoteWidth / remoteHeight : sw / sh;
    let dw = sw;
    let dh = Math.round(dw / aspect);
    if (dh > sh) {
      dh = sh;
      dw = Math.round(dh * aspect);
    }
    canvas.style.width = Math.max(1, dw) + "px";
    canvas.style.height = Math.max(1, dh) + "px";
  }

  function mapCoords(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const rx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const ry = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    return {
      x: Math.round(rx * remoteWidth),
      y: Math.round(ry * remoteHeight),
    };
  }

  function decodeBase64ToBlob(base64) {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: "image/jpeg" });
  }

  async function drawFrame(frame) {
    const seq = frame.seq;
    try {
      if (typeof frame.cursor === "string" && CURSORS.has(frame.cursor)) {
        canvas.style.cursor = frame.cursor;
      }
      if (typeof frame.width === "number" && frame.width > 0) remoteWidth = frame.width;
      if (typeof frame.height === "number" && frame.height > 0) remoteHeight = frame.height;
      const blob = decodeBase64ToBlob(frame.jpegBase64);
      if (typeof createImageBitmap === "function") {
        const bitmap = await createImageBitmap(blob);
        try {
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
          }
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          layoutCanvas();
        } finally {
          if (typeof bitmap.close === "function") bitmap.close();
        }
      } else {
        const url = URL.createObjectURL(blob);
        try {
          await new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => {
              if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
                canvas.width = img.naturalWidth;
                canvas.height = img.naturalHeight;
              }
              ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
              layoutCanvas();
              resolve();
            };
            img.onerror = reject;
            img.src = url;
          });
        } finally {
          URL.revokeObjectURL(url);
        }
      }
    } catch {
      // Always ack even if a frame fails to decode so backpressure never deadlocks.
    } finally {
      send({ kind: "ack", seq });
    }
  }

  async function pumpFrames() {
    if (drawing) return;
    drawing = true;
    try {
      while (queuedFrame) {
        const next = queuedFrame;
        queuedFrame = null;
        await drawFrame(next);
      }
    } finally {
      drawing = false;
    }
  }

  function flushMove() {
    if (moveTimer !== null) {
      clearTimeout(moveTimer);
      moveTimer = null;
    }
    if (!pendingMove) return;
    const ev = pendingMove;
    pendingMove = null;
    sendInput(ev);
  }

  function flushWheel() {
    if (wheelTimer !== null) {
      clearTimeout(wheelTimer);
      wheelTimer = null;
    }
    if (!pendingWheel) return;
    const ev = pendingWheel;
    pendingWheel = null;
    sendInput(ev);
  }

  function focusIme() {
    try {
      ime.focus({ preventScroll: true });
    } catch {
      ime.focus();
    }
  }

  canvas.addEventListener("contextmenu", (e) => {
    e.preventDefault();
  });

  canvas.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    focusIme();
    const pos = mapCoords(e.clientX, e.clientY);
    if (!pos) return;
    flushMove();
    const now = Date.now();
    const sameSpot =
      Math.abs(pos.x - lastDownX) <= 6 &&
      Math.abs(pos.y - lastDownY) <= 6 &&
      e.button === lastDownButton;
    clickCount = sameSpot && now - lastDownAt <= 400 ? Math.min(3, clickCount + 1) : 1;
    lastDownAt = now;
    lastDownX = pos.x;
    lastDownY = pos.y;
    lastDownButton = e.button;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {}
    sendInput({
      kind: "mouse",
      action: "down",
      x: pos.x,
      y: pos.y,
      button: BUTTON_MAP[e.button] || "left",
      clickCount,
      modifiers: readModifiers(e),
    });
  });

  canvas.addEventListener("pointerup", (e) => {
    const pos = mapCoords(e.clientX, e.clientY);
    if (!pos) return;
    flushMove();
    try {
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    } catch {}
    sendInput({
      kind: "mouse",
      action: "up",
      x: pos.x,
      y: pos.y,
      button: BUTTON_MAP[e.button] || "left",
      clickCount,
      modifiers: readModifiers(e),
    });
  });

  canvas.addEventListener("pointermove", (e) => {
    const pos = mapCoords(e.clientX, e.clientY);
    if (!pos) return;
    pendingMove = {
      kind: "mouse",
      action: "move",
      x: pos.x,
      y: pos.y,
      button: "none",
      modifiers: readModifiers(e),
    };
    if (moveTimer === null) {
      moveTimer = setTimeout(flushMove, 16);
    }
  });

  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const pos = mapCoords(e.clientX, e.clientY);
    if (!pos) return;
    let dx = e.deltaX;
    let dy = e.deltaY;
    if (e.deltaMode === 1) {
      dx *= 16;
      dy *= 16;
    } else if (e.deltaMode === 2) {
      dx *= remoteWidth || 800;
      dy *= remoteHeight || 600;
    }
    if (pendingWheel) {
      pendingWheel.x = pos.x;
      pendingWheel.y = pos.y;
      pendingWheel.deltaX += dx;
      pendingWheel.deltaY += dy;
      pendingWheel.modifiers = readModifiers(e);
    } else {
      pendingWheel = {
        kind: "wheel",
        x: pos.x,
        y: pos.y,
        deltaX: dx,
        deltaY: dy,
        modifiers: readModifiers(e),
      };
    }
    if (wheelTimer === null) {
      wheelTimer = setTimeout(flushWheel, 16);
    }
  }, { passive: false });

  // Hidden textarea handles keyboard events and full CJK IME composition cleanly.
  ime.addEventListener("compositionstart", () => {
    composing = true;
  });

  ime.addEventListener("compositionupdate", () => {
    composing = true;
  });

  ime.addEventListener("compositionend", (e) => {
    composing = false;
    const text = (typeof e.data === "string" && e.data) || ime.value || "";
    ime.value = "";
    if (text) sendInput({ kind: "insertText", text });
  });

  ime.addEventListener("input", (e) => {
    if (composing || e.isComposing) return;
    const text = ime.value;
    ime.value = "";
    if (text) sendInput({ kind: "insertText", text });
  });

  ime.addEventListener("paste", (e) => {
    if (pasteFallbackTimer !== null) {
      clearTimeout(pasteFallbackTimer);
      pasteFallbackTimer = null;
    }
    e.preventDefault();
    const text = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
    ime.value = "";
    sendInput({ kind: "clipboard", action: "paste", ...(text ? { text } : {}) });
  });

  function isImeKey(e) {
    return (
      composing ||
      e.isComposing ||
      e.key === "Process" ||
      e.key === "Dead" ||
      e.key === "Unidentified" ||
      e.keyCode === 229
    );
  }

  ime.addEventListener("keydown", (e) => {
    if (isImeKey(e)) return;
    const primary = (e.metaKey || e.ctrlKey) && !e.altKey;
    const lower = e.key.toLowerCase();
    if (primary && !e.shiftKey) {
      if (lower === "c") {
        e.preventDefault();
        sendInput({ kind: "clipboard", action: "copy" });
        return;
      }
      if (lower === "x") {
        e.preventDefault();
        sendInput({ kind: "clipboard", action: "cut" });
        return;
      }
      if (lower === "a") {
        e.preventDefault();
        sendInput({ kind: "clipboard", action: "selectAll" });
        return;
      }
      if (lower === "v") {
        // Let native paste fire when supported; fall back to host/client clipboard sync when
        // native WebView sandboxes swallow the DOM paste event.
        if (pasteFallbackTimer !== null) clearTimeout(pasteFallbackTimer);
        pasteFallbackTimer = setTimeout(() => {
          pasteFallbackTimer = null;
          sendInput({ kind: "clipboard", action: "paste" });
        }, 30);
        return;
      }
    }
    e.preventDefault();
    const text =
      !e.ctrlKey && !e.metaKey && !e.altKey
        ? e.key === "Enter"
          ? "\\r"
          : e.key.length === 1
            ? e.key
            : undefined
        : undefined;
    sendInput({
      kind: "key",
      action: "down",
      key: e.key,
      code: e.code || undefined,
      ...(text !== undefined ? { text } : {}),
      ...(e.repeat ? { repeat: true } : {}),
      modifiers: readModifiers(e),
    });
  });

  ime.addEventListener("keyup", (e) => {
    if (isImeKey(e)) return;
    const primary = (e.metaKey || e.ctrlKey) && !e.altKey;
    const lower = e.key.toLowerCase();
    if (primary && !e.shiftKey && (lower === "c" || lower === "x" || lower === "v" || lower === "a")) {
      return;
    }
    sendInput({
      kind: "key",
      action: "up",
      key: e.key,
      code: e.code || undefined,
      modifiers: readModifiers(e),
    });
  });

  window.addEventListener("blur", () => {
    flushMove();
    flushWheel();
    if (pasteFallbackTimer !== null) {
      clearTimeout(pasteFallbackTimer);
      pasteFallbackTimer = null;
    }
  });

  function measureViewport() {
    const rect = stage.getBoundingClientRect();
    const width = Math.max(64, Math.round(rect.width || window.innerWidth || 1280));
    const height = Math.max(64, Math.round(rect.height || window.innerHeight || 800));
    const dpr = Math.max(0.25, Math.min(4, Math.round((window.devicePixelRatio || 1) * 100) / 100));
    return { width, height, dpr };
  }

  function emitResize() {
    resizeTimer = null;
    const rect = stage.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;
    const next = measureViewport();
    layoutCanvas();
    if (
      next.width === lastSentWidth &&
      next.height === lastSentHeight &&
      next.dpr === lastSentDpr
    ) {
      return;
    }
    lastSentWidth = next.width;
    lastSentHeight = next.height;
    lastSentDpr = next.dpr;
    send({ kind: "resize", width: next.width, height: next.height, dpr: next.dpr });
  }

  if (typeof ResizeObserver === "function") {
    new ResizeObserver(() => {
      layoutCanvas();
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(emitResize, 150);
    }).observe(stage);
  }

  window.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    let envelope;
    try {
      envelope = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!envelope || envelope.token !== token || !envelope.message) return;
    const msg = envelope.message;
    if (msg.kind === "theme") {
      if (typeof msg.background === "string") {
        document.documentElement.style.setProperty("--bg", msg.background);
      }
      if (msg.mode === "dark" || msg.mode === "light") {
        document.documentElement.style.colorScheme = msg.mode;
      }
    } else if (msg.kind === "frame" && typeof msg.jpegBase64 === "string" && typeof msg.seq === "number") {
      if (queuedFrame && typeof queuedFrame.seq === "number") {
        send({ kind: "ack", seq: queuedFrame.seq });
      }
      queuedFrame = msg;
      void pumpFrames();
    } else if (msg.kind === "clear") {
      queuedFrame = null;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    } else if (msg.kind === "focus") {
      focusIme();
    }
  });

  let readySent = false;
  function announceReady() {
    if (readySent) return;
    if (!window.nsh || typeof window.nsh.postMessage !== "function") return;
    readySent = true;
    const initial = measureViewport();
    lastSentWidth = initial.width;
    lastSentHeight = initial.height;
    lastSentDpr = initial.dpr;
    layoutCanvas();
    send({ kind: "ready", width: initial.width, height: initial.height, dpr: initial.dpr });
  }

  announceReady();
  if (!readySent) {
    window.addEventListener("load", announceReady, { once: true });
    let attempts = 0;
    const poll = setInterval(() => {
      attempts += 1;
      announceReady();
      if (readySent || attempts >= 40) clearInterval(poll);
    }, 50);
  }
})();`;

  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${PLAYER_CSP}">
<style>${PLAYER_STYLE}</style>
<div id="stage"><canvas id="canvas" width="1280" height="800"></canvas><textarea id="ime" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" aria-label="Browser keyboard input"></textarea></div>
<script>${script}</script>
</html>`;
}
