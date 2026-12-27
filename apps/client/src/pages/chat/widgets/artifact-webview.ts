/**
 * Upgraded dual-layer sandbox document generator for HTML and strict read-only SVG artifacts.
 *
 * Security invariants:
 * - Outer `<WebView incognito>` holds a minimal bridge shell only; Host access tokens/cookies
 *   never enter the WebView.
 * - Inner `<iframe sandbox="allow-scripts allow-forms">` (HTML) omits `allow-same-origin`
 *   (opaque origin "null"), `allow-top-navigation`, and `allow-popups-to-escape-sandbox`.
 * - Inner `<iframe sandbox="">` (SVG) disables scripts completely (`script-src 'none'`).
 * - `window.yuki.sendPrompt` (and legacy `window.sendPrompt`) requires an `isTrusted` click.
 * - `window.yuki.kv` proxies per-artifact key-value storage over the per-instance `MessageChannel`
 *   to Host `artifacts.kv*` endpoints.
 */

import { artifactPickerScript } from "./artifact-picker";
import { artifactResources } from "./artifact-resources";

export type ArtifactWebViewMode = "html" | "svg";
export type SvgBackgroundMode = "light" | "dark" | "checker";

const htmlPolicy = [
  "default-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "style-src 'unsafe-inline' blob:",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data: blob:",
  "connect-src blob: data:",
  "worker-src 'none'",
  "script-src 'unsafe-inline' blob:",
].join("; ");

const svgInnerPolicy = [
  "default-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "script-src 'none'",
].join("; ");

const artifactStyle = `
*{box-sizing:border-box}
html,body{margin:0;width:100%;height:100%;background:var(--color-background-primary,transparent)}
body{color:var(--color-text-primary);font:14px/1.5 var(--font-sans);overflow:auto}
#root{min-height:100%;padding:12px;overflow-wrap:anywhere}
:root{
  --font-sans:system-ui,sans-serif;--font-mono:ui-monospace,monospace;
  --color-text-tertiary:color-mix(in oklab,var(--color-text-secondary) 70%,var(--color-background-primary));
  --color-border-secondary:color-mix(in oklab,var(--color-border-primary) 60%,var(--color-text-secondary));
  --color-background-info:color-mix(in oklab,var(--color-text-info) 14%,transparent);
  --color-background-success:color-mix(in oklab,var(--color-text-success) 14%,transparent);
  --color-background-warning:color-mix(in oklab,var(--color-text-warning) 14%,transparent);
  --color-background-danger:color-mix(in oklab,var(--color-text-danger) 14%,transparent);
  --color-series-1:#2f6fdf;--color-series-2:#159a7a;--color-series-3:#d98a10;
  --color-series-4:#d2453b;--color-series-5:#7a5bd6;--color-series-6:#6b7280;
}
:root[data-theme=dark]{
  --color-series-1:#6ea2ff;--color-series-2:#3cc9a4;--color-series-3:#f0b143;
  --color-series-4:#f0776d;--color-series-5:#a891f5;--color-series-6:#9ca3af;
}
h1,h2,h3,h4{margin:0 0 8px;font-weight:500;line-height:1.3}
p{margin:0 0 8px}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{padding:4px 8px;text-align:left;border-bottom:1px solid var(--color-border-tertiary)}
button,select,input{font:inherit;color:inherit}
button{background:transparent;border:1px solid var(--color-border-secondary);padding:4px 10px;cursor:pointer}
button:hover{background:var(--color-background-secondary)}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;

const htmlRuntime = `(() => {
  const root = document.querySelector("#root");
  let connected = false;
  addEventListener("message", function connect(event) {
    if (connected || !event.isTrusted || event.source !== parent ||
        event.data !== "yuki-artifact:connect" || !event.ports[0]) return;
    connected = true;
    removeEventListener("message", connect);
    const port = event.ports[0];
    const send = port.postMessage.bind(port);
    let finished = false;
    let mayDraft = false;
    let draftTimer;
    let kvEnabled = false;
    let nextReqId = 1;
    const pending = new Map();
    const themeState = { mode: "light", colors: {} };

    let runtime;
    const picker = (${artifactPickerScript})(anchor=>send({kind:"anchor",anchor}));
    ${artifactResources}
    function rpc(kind, params) {
      if (pending.size >= 64) return Promise.reject(new Error("Too many pending requests"));
      if (kind === "page" && new TextEncoder().encode(JSON.stringify(params)).length > 4 * 1024 * 1024 - 256)
        return Promise.reject(new RangeError("Artifact request exceeds the 4 MiB bridge limit"));
      const reqId = kind + "-" + nextReqId++;
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{
          pending.delete(reqId);
          reject(new Error("Artifact request timed out"));
        },15000);
        pending.set(reqId,{resolve,reject,timer});
        send({kind,reqId,...params});
      });
    }
    function configure(data) {
      kvEnabled = Boolean(data.kvEnabled);
      resourcesEnabled = Boolean(data.resources);
      if (finished || runtime || !data.script) return;
      // The authenticated client supplies the runtime before page scripts are attached.
      const installer = document.createElement("script");
      installer.textContent = "window.__artifactInstall = (" + data.script + ")";
      document.head.append(installer);
      installer.remove();
      const install = window.__artifactInstall;
      delete window.__artifactInstall;
      runtime = install(call => rpc("page",{call}),data.capabilities,data.hotState,localUrl);
    }

    addEventListener("click", (event) => {
      if (!finished || !event.isTrusted) return;
      mayDraft = true;
      clearTimeout(draftTimer);
      draftTimer = setTimeout(() => { mayDraft = false; }, 0);
    }, true);

    function sendPrompt(text) {
      if (!mayDraft || typeof text !== "string" || text.length > 8192) return;
      mayDraft = false;
      send({ kind: "draft", text });
    }

    function kvCall(op, key, value) {
      if (!kvEnabled) return Promise.reject(new Error("KV storage is unavailable"));
      return rpc("kv",{op,key,value});
    }

    const kvApi = Object.freeze({
      get: (key) => kvCall("get", key),
      set: (key, value) => kvCall("set", key, value),
      delete: (key) => kvCall("delete", key),
      del: (key) => kvCall("delete", key),
      keys: () => kvCall("keys"),
      clear: () => kvCall("clear"),
    });

    const yukiApi = Object.freeze({
      sendPrompt,
      kv: kvApi,
      get theme() {
        return Object.freeze({ mode: themeState.mode, colors: { ...themeState.colors } });
      },
    });

    Object.defineProperty(window, "yuki", { value: yukiApi, configurable: false });
    Object.defineProperty(window, "sendPrompt", { value: sendPrompt, configurable: false });

    const reduceMotion = matchMedia("(prefers-reduced-motion:reduce)");
    function patch(parentNode, fragment) {
      const children = [...fragment.childNodes];
      children.forEach((node, index) => {
        const previous = parentNode.childNodes[index];
        if (!previous) parentNode.append(node);
        else if (node.isEqualNode(previous)) return;
        else if (node.nodeType === 1 && previous.nodeName === node.nodeName &&
                 previous.namespaceURI === node.namespaceURI) {
          for (const attr of [...previous.attributes])
            if (!node.hasAttribute(attr.name)) previous.removeAttribute(attr.name);
          for (const attr of node.attributes) {
            if (previous.getAttribute(attr.name) === attr.value) continue;
            if (attr.namespaceURI) previous.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
            else previous.setAttribute(attr.name, attr.value);
          }
          patch(previous, node);
          return;
        } else previous.replaceWith(node);
        if (!reduceMotion.matches && node.nodeType === 1 && node.tagName !== "STYLE")
          node.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 160 });
      });
      while (parentNode.childNodes.length > children.length) parentNode.lastChild.remove();
    }

    async function run(scripts) {
      for (const [source, placeholder] of scripts) {
        const script = document.createElement("script");
        for (const name of ["type", "crossorigin", "integrity"])
          if (source.hasAttribute(name)) script.setAttribute(name, source.getAttribute(name));
        if (source.hasAttribute("src")) {
          script.src = source.getAttribute("src");
          script.referrerPolicy = "no-referrer";
        } else script.textContent = source.textContent;
        const loaded = script.hasAttribute("src") || script.type === "module"
          ? new Promise((resolve) => {
              script.addEventListener("load", resolve, { once: true });
              script.addEventListener("error", resolve, { once: true });
            }) : undefined;
        placeholder.replaceWith(script);
        if (loaded) await loaded;
      }
    }

    port.onmessage = async ({ data }) => {
      if (data.kind === "config") {
        configure(data);
      } else if(data.kind==="annotate") {
        picker(data.enabled);
      } else if(data.kind==="handoff") {
        send({kind:"handoff",value:await runtime?.capture()});
      } else if (data.kind === "kv-result" || data.kind === "rpc-result") {
        const entry = pending.get(data.reqId);
        if (!entry) return;
        clearTimeout(entry.timer);
        pending.delete(data.reqId);
        if (data.error) entry.reject(Object.assign(new Error(data.error),{code:data.code}));
        else entry.resolve(data.value);
      } else if (data.kind === "theme") {
        const element = document.documentElement;
        themeState.mode = data.mode;
        themeState.colors = data.colors || {};
        for (const [name, value] of Object.entries(themeState.colors))
          element.style.setProperty(name, value);
        element.style.colorScheme = data.mode;
        element.dataset.theme = data.mode;
      } else if (data.kind === "content") {
        if (data.reset) finished = false;
        if (finished) return;
        const template = document.createElement("template");
        template.innerHTML = data.html;
        const content = template.content;
        for (const entry of content.querySelectorAll("base, meta, frame, iframe, object, embed, link")) {
          if (data.final && resourcesEnabled && entry.matches('link[rel="stylesheet"]') && localPath(entry.getAttribute("href"))) continue;
          entry.remove();
        }
        const scripts = [];
        for (const source of content.querySelectorAll("script")) {
          const placeholder = document.createComment("artifact script");
          source.replaceWith(placeholder);
          scripts.push([source, placeholder]);
        }
        if (data.final) {
          finished = true;
          if (resourcesEnabled) await prepareResources(content,scripts);
          root.replaceChildren(content);
          root.inert = false;
          await run(scripts);
          runtime?.restore();
        } else {
          root.inert = true;
          for (const entry of content.querySelectorAll("*"))
            for (const attr of [...entry.attributes])
              if (attr.name.startsWith("on")) entry.removeAttribute(attr.name);
          patch(root, content);
        }
      }
    };
    send({ kind: "ready" });
  });
  parent.postMessage("yuki-artifact:ready", "*");
})();`;

const htmlInnerPage = (policy: string): string => `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<style>${artifactStyle}</style><div id="root" inert></div><script>${htmlRuntime}</script>`;

/**
 * Outer shell for HTML interactive artifacts: dual-layer sandbox with per-instance token
 * verification and MessageChannel handoff.
 */
export function artifactHtmlDocument(token: string, offline = true): string {
  const policy = offline
    ? htmlPolicy
    : `${
        htmlPolicy
      } https://cdnjs.cloudflare.com https://cdn.jsdelivr.net/npm/`;
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${policy}; frame-src about:">
<style>html,body,iframe{display:block;margin:0;border:0;width:100%;height:100%;background:transparent}html{overflow:hidden}</style>
<iframe title="Interactive artifact" sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer"
  allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'"></iframe>
<script>(() => {
  const token = ${JSON.stringify(token)};
  const frame = document.querySelector("iframe");
  let port;
  addEventListener("message", (event) => {
    if (event.source === frame.contentWindow) {
      if (port || event.data !== "yuki-artifact:ready") return;
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = ({ data }) => window.nsh.postMessage(JSON.stringify({ ...data, token }));
      frame.contentWindow.postMessage("yuki-artifact:connect", "*", [channel.port2]);
      return;
    }
    if (!port || typeof event.data !== "string") return;
    let envelope;
    try { envelope = JSON.parse(event.data); } catch { return; }
    if (envelope?.token === token) port.postMessage(envelope.message);
  });
  frame.srcdoc = ${JSON.stringify(htmlInnerPage(policy)).replaceAll("<", String.raw`\u003c`)};
})()</script>`;
}

/**
 * Strict read-only SVG shell: inner `<iframe sandbox="">` enforces `script-src 'none'` with zero
 * script permissions; outer shell updates `srcdoc` when the SVG text or background mode changes.
 */
export function artifactSvgDocument(token: string): string {
  const outerCsp = [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "style-src 'unsafe-inline'",
    "script-src 'unsafe-inline'",
    "frame-src about:",
  ].join("; ");
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${outerCsp}">
<style>html,body,iframe{display:block;margin:0;border:0;width:100%;height:100%;background:transparent}html{overflow:hidden}</style>
<iframe title="SVG artifact" sandbox="" referrerpolicy="no-referrer"></iframe>
<script>(() => {
  const token = ${JSON.stringify(token)};
  const frame = document.querySelector("iframe");
  const innerCsp = ${JSON.stringify(svgInnerPolicy)};
  function renderSvg(svgMarkup, bg) {
    const bgCss = bg === "dark"
      ? "background:#111113;color:#fafafa"
      : bg === "checker"
        ? "background-color:#f4f4f5;background-image:linear-gradient(45deg,#e4e4e7 25%,transparent 25%),linear-gradient(-45deg,#e4e4e7 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#e4e4e7 75%),linear-gradient(-45deg,transparent 75%,#e4e4e7 75%);background-size:16px 16px;background-position:0 0,0 8px,8px -8px,-8px 0"
        : "background:#ffffff;color:#111113";
    frame.srcdoc = "<!doctype html><meta charset='utf-8'><meta http-equiv='Content-Security-Policy' content='" + innerCsp + "'>"
      + "<style>html,body{margin:0;width:100%;height:100%;display:flex;align-items:center;justify-content:center;overflow:auto;" + bgCss + "}svg{max-width:100%;max-height:100%;height:auto}</style>"
      + "<body>" + svgMarkup + "</body>";
  }
  addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    let envelope;
    try { envelope = JSON.parse(event.data); } catch { return; }
    if (envelope?.token !== token) return;
    if (envelope.message?.kind === "svg") {
      renderSvg(String(envelope.message.svg || ""), envelope.message.bg || "light");
    }
  });
  window.nsh.postMessage(JSON.stringify({ kind: "ready", token }));
})()</script>`;
}
