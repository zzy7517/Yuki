/**
 * Local sandboxed HTML document for rendering remote browser screencast frames inside nsh `<WebView>`.
 *
 * Strict CSP (`default-src 'none'`), token-authenticated `window.nsh.postMessage` bridge,
 * `createImageBitmap` JPEG decode + immediate `ack`, 16ms coalesced pointer/wheel with drag button
 * preservation, blur/cancel/capture-loss key & pointer release, click-anchored CJK IME, DPR watcher,
 * and native WebView `Cmd/Ctrl+V` clipboard fallback.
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
#ime{user-select:text;-webkit-user-select:text;position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;border:0;padding:0;margin:0;resize:none;outline:none;pointer-events:none;background:transparent;color:transparent;caret-color:transparent;font-size:16px}
`;

export function browserPlayerDocument(token: string): string {
  const safeToken = JSON.stringify(token).replaceAll("<", String.raw`\u003c`);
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
  const heldKeys = new Map();

  let remoteWidth = 1280, remoteHeight = 800;
  let drawing = false, queuedFrame = null, composing = false, pressedPointer = null;
  let lastDownAt = 0, lastDownX = 0, lastDownY = 0, lastDownButton = -1, clickCount = 1;
  let pendingMove = null, moveTimer = null, pendingWheel = null, wheelTimer = null;
  let resizeTimer = null, pasteFallbackTimer = null, dprMedia = null;
  let lastSentWidth = 0, lastSentHeight = 0, lastSentDpr = 0;

  const send = (p) => window.nsh?.postMessage?.(JSON.stringify({ ...p, token }));
  const sendInput = (event) => send({ kind: "input", event });

  function readModifiers(e) {
    const m = {};
    if (e.altKey) m.alt = true;
    if (e.ctrlKey) m.ctrl = true;
    if (e.metaKey) m.meta = true;
    if (e.shiftKey) m.shift = true;
    return Object.keys(m).length ? m : undefined;
  }

  function activeMoveButton(e) {
    if (e.buttons & 1) return "left";
    if (e.buttons & 2) return "right";
    if (e.buttons & 4) return "middle";
    if (e.buttons & 8) return "back";
    if (e.buttons & 16) return "forward";
    return pressedPointer ? pressedPointer.button : "none";
  }

  function layoutCanvas() {
    const sw = Math.max(1, stage.clientWidth || window.innerWidth || 1);
    const sh = Math.max(1, stage.clientHeight || window.innerHeight || 1);
    const aspect = remoteWidth > 0 && remoteHeight > 0 ? remoteWidth / remoteHeight : sw / sh;
    let dw = sw, dh = Math.round(dw / aspect);
    if (dh > sh) { dh = sh; dw = Math.round(dh * aspect); }
    canvas.style.width = Math.max(1, dw) + "px";
    canvas.style.height = Math.max(1, dh) + "px";
  }

  function mapCoords(clientX, clientY) {
    const r = canvas.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return {
      x: Math.round(Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * remoteWidth),
      y: Math.round(Math.max(0, Math.min(1, (clientY - r.top) / r.height)) * remoteHeight),
    };
  }

  function decodeBase64ToBlob(base64) {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: "image/jpeg" });
  }

  async function drawFrame(frame) {
    const seq = frame.seq;
    try {
      if (typeof frame.cursor === "string" && CURSORS.has(frame.cursor)) canvas.style.cursor = frame.cursor;
      if (typeof frame.width === "number" && frame.width > 0) remoteWidth = frame.width;
      if (typeof frame.height === "number" && frame.height > 0) remoteHeight = frame.height;
      const bitmap = await createImageBitmap(decodeBase64ToBlob(frame.jpegBase64));
      try {
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
        }
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        layoutCanvas();
      } finally {
        bitmap.close?.();
      }
    } catch {
      // Always ack so decode failure never deadlocks backpressure.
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
    if (moveTimer !== null) { clearTimeout(moveTimer); moveTimer = null; }
    if (!pendingMove) return;
    const ev = pendingMove; pendingMove = null; sendInput(ev);
  }

  function flushWheel() {
    if (wheelTimer !== null) { clearTimeout(wheelTimer); wheelTimer = null; }
    if (!pendingWheel) return;
    const ev = pendingWheel; pendingWheel = null;
    sendInput({ ...ev, deltaX: Math.round(ev.deltaX), deltaY: Math.round(ev.deltaY) });
  }

  function resetIme() { composing = false; ime.value = ""; }

  function releaseHeldKeys() {
    for (const item of heldKeys.values()) {
      sendInput({ kind: "key", action: "up", key: item.key, ...(item.code ? { code: item.code } : {}) });
    }
    heldKeys.clear();
  }

  function releasePressedPointer(pos, modifiers) {
    if (!pressedPointer) return;
    const active = pressedPointer;
    pressedPointer = null;
    flushMove();
    sendInput({
      kind: "mouse", action: "up",
      x: pos ? pos.x : active.x, y: pos ? pos.y : active.y,
      button: active.button, clickCount,
      ...(modifiers ? { modifiers } : {}),
    });
  }

  function focusIme() {
    try { ime.focus({ preventScroll: true }); } catch { ime.focus(); }
  }

  canvas.addEventListener("contextmenu", (e) => e.preventDefault());

  canvas.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    ime.style.left = Math.max(0, Math.min((window.innerWidth || 1) - 2, Math.round(e.clientX))) + "px";
    ime.style.top = Math.max(0, Math.min((window.innerHeight || 1) - 2, Math.round(e.clientY))) + "px";
    focusIme();
    const pos = mapCoords(e.clientX, e.clientY);
    if (!pos) return;
    flushMove();
    const now = Date.now();
    const sameSpot = Math.abs(pos.x - lastDownX) <= 6 && Math.abs(pos.y - lastDownY) <= 6 && e.button === lastDownButton;
    clickCount = sameSpot && now - lastDownAt <= 400 ? Math.min(3, clickCount + 1) : 1;
    lastDownAt = now; lastDownX = pos.x; lastDownY = pos.y; lastDownButton = e.button;
    const button = BUTTON_MAP[e.button] || "left";
    pressedPointer = { pointerId: e.pointerId, button, x: pos.x, y: pos.y };
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    sendInput({ kind: "mouse", action: "down", x: pos.x, y: pos.y, button, clickCount, modifiers: readModifiers(e) });
  });

  canvas.addEventListener("pointerup", (e) => {
    const pos = mapCoords(e.clientX, e.clientY);
    const matched = pressedPointer && pressedPointer.pointerId === e.pointerId ? pressedPointer : null;
    if (matched) pressedPointer = null;
    flushMove();
    try { if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId); } catch {}
    const out = pos || (matched ? { x: matched.x, y: matched.y } : null);
    if (!out) return;
    sendInput({
      kind: "mouse", action: "up", x: out.x, y: out.y,
      button: matched?.button || BUTTON_MAP[e.button] || "left",
      clickCount, modifiers: readModifiers(e),
    });
  });

  function onPointerInterrupted(e) {
    if (pressedPointer && pressedPointer.pointerId === e.pointerId) {
      releasePressedPointer(mapCoords(e.clientX, e.clientY), readModifiers(e));
    }
  }
  canvas.addEventListener("pointercancel", onPointerInterrupted);
  canvas.addEventListener("lostpointercapture", onPointerInterrupted);

  canvas.addEventListener("pointermove", (e) => {
    const pos = mapCoords(e.clientX, e.clientY);
    if (!pos) return;
    if (pressedPointer && pressedPointer.pointerId === e.pointerId) {
      pressedPointer.x = pos.x; pressedPointer.y = pos.y;
    }
    pendingMove = { kind: "mouse", action: "move", x: pos.x, y: pos.y, button: activeMoveButton(e), modifiers: readModifiers(e) };
    if (moveTimer === null) moveTimer = setTimeout(flushMove, 16);
  });

  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const pos = mapCoords(e.clientX, e.clientY);
    if (!pos) return;
    let dx = e.deltaX, dy = e.deltaY;
    if (e.deltaMode === 1) { dx *= 16; dy *= 16; }
    else if (e.deltaMode === 2) { dx *= remoteWidth || 800; dy *= remoteHeight || 600; }
    if (pendingWheel) {
      pendingWheel.x = pos.x; pendingWheel.y = pos.y;
      pendingWheel.deltaX += dx; pendingWheel.deltaY += dy;
      pendingWheel.modifiers = readModifiers(e);
    } else {
      pendingWheel = { kind: "wheel", x: pos.x, y: pos.y, deltaX: dx, deltaY: dy, modifiers: readModifiers(e) };
    }
    if (wheelTimer === null) wheelTimer = setTimeout(flushWheel, 16);
  }, { passive: false });

  // A desktop WebView can regain keyboard focus on the document body.
  window.addEventListener("focus", focusIme);
  ime.addEventListener("compositionstart", () => { composing = true; });
  ime.addEventListener("compositionupdate", () => { composing = true; });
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
    if (pasteFallbackTimer !== null) {
      clearTimeout(pasteFallbackTimer); pasteFallbackTimer = null;
      sendInput({ kind: "clipboard", action: "paste", ...(text ? { text } : {}) });
      return;
    }
    if (text) sendInput({ kind: "insertText", text });
  });
  ime.addEventListener("blur", () => { resetIme(); releaseHeldKeys(); });

  document.addEventListener("paste", (e) => {
    if (pasteFallbackTimer !== null) { clearTimeout(pasteFallbackTimer); pasteFallbackTimer = null; }
    e.preventDefault();
    const text = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
    ime.value = "";
    sendInput({ kind: "clipboard", action: "paste", ...(text ? { text } : {}) });
  });

  const isImeKey = (e) =>
    composing || e.isComposing || e.key === "Process" || e.key === "Dead" || e.key === "Unidentified" || e.keyCode === 229;

  function clipboardShortcut(e) {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return null;
    const lower = e.key.toLowerCase();
    if (lower === "c" || e.code === "KeyC") return "copy";
    if (lower === "x" || e.code === "KeyX") return "cut";
    if (lower === "a" || e.code === "KeyA") return "selectAll";
    if (lower === "v" || e.code === "KeyV") return "paste";
    return null;
  }

  document.addEventListener("keydown", (e) => {
    if (isImeKey(e)) return;
    const shortcut = clipboardShortcut(e);
    if (shortcut) {
      if (shortcut === "paste") {
        if (pasteFallbackTimer !== null) clearTimeout(pasteFallbackTimer);
        pasteFallbackTimer = setTimeout(() => {
          pasteFallbackTimer = null;
          sendInput({ kind: "clipboard", action: "paste" });
        }, 30);
        return;
      }
      e.preventDefault();
      sendInput({ kind: "clipboard", action: shortcut });
      return;
    }
    e.preventDefault();
    heldKeys.set(e.code || e.key, { key: e.key, code: e.code || undefined });
    const text = !e.ctrlKey && !e.metaKey && !e.altKey
      ? (e.key === "Enter" ? "\\r" : e.key.length === 1 ? e.key : undefined)
      : undefined;
    sendInput({
      kind: "key", action: "down", key: e.key, code: e.code || undefined,
      ...(text !== undefined ? { text } : {}),
      ...(e.repeat ? { repeat: true } : {}),
      modifiers: readModifiers(e),
    });
  });

  document.addEventListener("keyup", (e) => {
    if (isImeKey(e) || clipboardShortcut(e)) return;
    heldKeys.delete(e.code || e.key);
    sendInput({ kind: "key", action: "up", key: e.key, code: e.code || undefined, modifiers: readModifiers(e) });
  });

  window.addEventListener("blur", () => {
    flushMove(); flushWheel(); resetIme(); releaseHeldKeys(); releasePressedPointer(null, undefined);
  });

  function measureViewport() {
    const r = stage.getBoundingClientRect();
    return {
      width: Math.max(64, Math.round(r.width || window.innerWidth || 1280)),
      height: Math.max(64, Math.round(r.height || window.innerHeight || 800)),
      dpr: Math.max(0.25, Math.min(4, Math.round((window.devicePixelRatio || 1) * 100) / 100)),
    };
  }

  function emitResize() {
    resizeTimer = null;
    const r = stage.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;
    const next = measureViewport();
    layoutCanvas();
    if (next.width === lastSentWidth && next.height === lastSentHeight && next.dpr === lastSentDpr) return;
    lastSentWidth = next.width; lastSentHeight = next.height; lastSentDpr = next.dpr;
    send({ kind: "resize", width: next.width, height: next.height, dpr: next.dpr });
  }

  function scheduleResize() {
    layoutCanvas();
    if (resizeTimer !== null) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(emitResize, 150);
  }

  if (typeof ResizeObserver === "function") new ResizeObserver(scheduleResize).observe(stage);

  function watchDpr() {
    if (dprMedia) { dprMedia.removeEventListener("change", onDprChange); dprMedia = null; }
    if (typeof window.matchMedia !== "function") return;
    dprMedia = window.matchMedia("(resolution: " + (window.devicePixelRatio || 1) + "dppx)");
    dprMedia.addEventListener("change", onDprChange, { once: true });
  }
  function onDprChange() { watchDpr(); scheduleResize(); }
  watchDpr();

  window.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    let env;
    try { env = JSON.parse(event.data); } catch { return; }
    if (!env || env.token !== token || !env.message) return;
    const msg = env.message;
    if (msg.kind === "focus") {
      focusIme();
    } else if (msg.kind === "theme") {
      if (typeof msg.background === "string") document.documentElement.style.setProperty("--bg", msg.background);
      if (msg.mode === "dark" || msg.mode === "light") document.documentElement.style.colorScheme = msg.mode;
    } else if (msg.kind === "frame" && typeof msg.jpegBase64 === "string" && typeof msg.seq === "number") {
      if (queuedFrame && typeof queuedFrame.seq === "number") send({ kind: "ack", seq: queuedFrame.seq });
      queuedFrame = msg;
      void pumpFrames();
    }
  });

  let readySent = false;
  function announceReady() {
    if (readySent || !window.nsh?.postMessage) return;
    readySent = true;
    const initial = measureViewport();
    lastSentWidth = initial.width; lastSentHeight = initial.height; lastSentDpr = initial.dpr;
    layoutCanvas();
    send({ kind: "ready", width: initial.width, height: initial.height, dpr: initial.dpr });
  }
  announceReady();
  if (!readySent) {
    window.addEventListener("load", announceReady, { once: true });
    let attempts = 0;
    const poll = setInterval(() => {
      attempts += 1; announceReady();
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
