import { randomBytes } from "node:crypto";
import { previewMarkup, previewPolicy } from "./preview";

const style = `
:root{color-scheme:light dark;font:14px system-ui,sans-serif}
*{box-sizing:border-box}
body{margin:0;display:flex;flex-direction:column;height:100dvh}
header,form{display:flex;gap:12px;padding:10px 16px;align-items:center}
header{border-bottom:1px solid color-mix(in srgb,CanvasText 16%,transparent)}
strong{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-right:auto}
span{opacity:.65}
button,input{font:inherit;border:1px solid color-mix(in srgb,CanvasText 28%,transparent);border-radius:6px;padding:6px 10px}
button{cursor:pointer;white-space:nowrap}
iframe{width:100%;border:0;flex:1;min-height:0;background:white}
aside{border-top:1px solid color-mix(in srgb,CanvasText 16%,transparent);max-height:40vh;overflow:auto}
p{margin:12px 16px;overflow-wrap:anywhere}
input{min-width:0;flex:1}
`;

const install = `
if ("serviceWorker" in navigator) navigator.serviceWorker.register("./app-sw.js").catch(()=>{});
const button = document.querySelector("button");
addEventListener("beforeinstallprompt", event => {
  event.preventDefault();
  button.hidden = false;
  button.onclick = () => {
    button.hidden = true;
    button.onclick = null;
    event.prompt();
  };
});
addEventListener("appinstalled", () => button.hidden = true);
`;

const guest = `
const panel = document.querySelector("aside"), list = document.querySelector("section");
const form = document.querySelector("form"), input = form.querySelector("input");
const status = document.querySelector("output");
async function comments(post) {
  const version = Number(panel.dataset.version);
  try {
    const response = await fetch("./comments", post ? {
      method: "POST", headers: {"Content-Type":"application/json"},
      body: JSON.stringify({body:input.value, version})
    } : {});
    if (!response.ok) throw new Error();
    const rows = await response.json();
    if (post) input.value = "";
    list.replaceChildren(...rows.map(row => {
      const p = document.createElement("p");
      p.textContent = row.body;
      return p;
    }));
    status.textContent = "";
  } catch {
    status.textContent = status.dataset.failed;
  }
}
document.querySelector("button").onclick = () => {
  panel.hidden = !panel.hidden;
  if (!panel.hidden) comments(false);
};
form.onsubmit = async event => {
  event.preventDefault();
  const send = form.querySelector("button");
  if (!input.value.trim() || send.disabled) return;
  send.disabled = true;
  await comments(true);
  send.disabled = false;
};
`;

/** No message handlers. The page gets only a read-only URL under /p/. */
export function viewerShell(
  title: string,
  version: number,
  page: string,
  lan: boolean,
  zh: boolean,
) {
  const nonce = randomBytes(18).toString("base64");
  const safe = title
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const policy = [
    "default-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'",
    "script-src 'nonce-" + nonce + "'",
    "style-src 'nonce-" + nonce + "'",
    "frame-src " + page,
    ...(lan
      ? ["connect-src 'self'"]
      : ["img-src 'self'", "manifest-src 'self'", "worker-src 'self'"]),
  ].join("; ");
  const comment = zh ? "访客留言" : "Guest comments";
  const html = `<!doctype html>
<html lang="${zh ? "zh" : "en"}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${safe}</title>
${lan ? "" : '<link rel="manifest" href="./app.webmanifest"><link rel="icon" href="./icon-192.png">'}
<style nonce="${nonce}">${style}</style></head><body>
<header><strong>${safe}</strong><span>v${version}</span>
${lan ? `<button>${comment}</button>` : `<button hidden>${zh ? "安装应用" : "Install app"}</button>`}
</header>
<iframe title="${zh ? "只读预览" : "Read-only preview"}" sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer" allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'" src="${page}"></iframe>
${
  lan
    ? `<aside hidden data-version="${version}">
<form><input required maxlength="2000" autocomplete="off" aria-label="${comment}" placeholder="${zh ? "仅链接访客可见" : "Shared with other guests"}">
<button>${zh ? "留言" : "Post"}</button></form>
<output data-failed="${zh ? "无法更新留言，请刷新页面。" : "Could not update comments. Reload the page."}"></output>
<section></section></aside>`
    : ""
}
<script nonce="${nonce}">${lan ? guest : install}</script></body></html>`;
  return { html, policy };
}

// A separate response avoids srcdoc inheriting the privileged shell's base URI and CSP.
export function readOnlyPage(content: string, page: string) {
  const policy =
    previewPolicy(page)
      .replace("frame-ancestors 'none'", "frame-ancestors 'self'")
      .replace("frame-src about:", "frame-src 'none'") +
    "; sandbox allow-scripts allow-forms";
  const html = previewMarkup(
    '<script>Object.defineProperty(window,"claude",{value:Object.freeze({use:async()=>null})})</script>' +
      content,
    page,
  );
  return { html, policy };
}
