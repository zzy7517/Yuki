/**
 * Runs only inside the opaque frame. Resolve paths via the authenticated client's
 * version-bound message port. Relay and direct clients use the same byte stream.
 */
export const artifactResources = String.raw`
    let resourcesEnabled = false;
    const resources = new Map();
    const webFetch = window.fetch.bind(window);
    const rootUrl = "https://artifact.invalid/";
    function localPath(raw, base = "") {
      if (typeof raw !== "string" || !raw || /^(?:#|data:|blob:)/i.test(raw)) return;
      let url;
      try { url = new URL(raw, new URL(base, rootUrl)); } catch { return; }
      if (url.origin !== rootUrl.slice(0,-1)) {
        if (!["cdnjs.cloudflare.com","cdn.jsdelivr.net"].includes(url.hostname)) return;
        const file = url.pathname.split("/").pop().replace(/(?:\.production|\.umd|\.min|\.global)+(?=\.js$)/g, "");
        const name = file.toLowerCase();
        return ["react.js","react-dom.js","chart.js","d3.js","mermaid.js","katex.js","katex.css","three.js","marked.js","lucide.js"].includes(name)
          ? "_libs/" + name : undefined;
      }
      try { return decodeURIComponent(url.pathname.slice(1)); } catch { return; }
    }
    async function readBlob(path, module) {
      const parts = [];
      let offset = 0;
      for (;;) {
        const chunk = await rpc("resource",{path,offset,module});
        const raw = atob(chunk.data);
        const bytes = new Uint8Array(raw.length);
        for (let i=0;i<raw.length;i++) bytes[i] = raw.charCodeAt(i);
        parts.push(bytes);
        if (chunk.done) return new Blob(parts,{type:chunk.contentType});
        if (chunk.nextOffset <= offset) throw new Error("Empty resource chunk");
        offset = chunk.nextOffset;
      }
    }
    async function localUrl(raw, base, module) {
      const path = localPath(raw,base);
      if (!path) return raw;
      const key = module ? "module:" + path : path;
      if (!resources.has(key)) {
        const load = async () => {
          let blob = await readBlob(path, module);
          if (blob.type.startsWith("text/css")) {
            blob = new Blob([await localCss(await blob.text(),path)],{type:"text/css"});
          }
          return URL.createObjectURL(blob);
        };
        resources.set(key, load().catch(error => { resources.delete(key); throw error; }));
      }
      return resources.get(key);
    }
    async function localCss(css,base) {
      const matches = [...css.matchAll(/url\(\s*["']?([^"'()\s]+)["']?\s*\)/gi)];
      for (const [token,raw] of matches) {
        if (!localPath(raw,base) || /\.css(?:[?#]|$)/i.test(raw)) continue;
        try { css = css.replace(token, 'url("'+await localUrl(raw,base)+'")'); } catch {}
      }
      return css;
    }
    async function prepareResources(content,scripts) {
      window.fetch = async (input,options) => {
        const path = localPath(input);
        if (!path) return webFetch(input,options);
        if ((options?.method || "GET").toUpperCase() !== "GET") throw new TypeError("Read only");
        return new Response(await readBlob(path));
      };
      const nodes = [...content.querySelectorAll("link[href],img[src],audio[src],video[src],video[poster],source[src],style,[style]"), ...scripts.map(([source])=>source)];
      for (const node of nodes) {
        if (node.tagName === "STYLE") node.textContent = await localCss(node.textContent);
        if (node.hasAttribute("style")) node.setAttribute("style",await localCss(node.getAttribute("style")));
        for (const name of ["src","href","poster"]) {
          const raw = node.getAttribute(name);
          if (!localPath(raw)) continue;
          try {
            const module = node.tagName === "SCRIPT" && node.type.toLowerCase() === "module";
            node.setAttribute(name,await localUrl(raw, "", module));
            node.removeAttribute("integrity");
          } catch {
            node.removeAttribute(name);
            console.error("Artifact resource not found",raw);
          }
        }
      }
    }
`;
