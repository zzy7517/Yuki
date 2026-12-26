/**
 * Runs in the opaque document before user scripts. Never sends a prompt. Coordinates
 * are fractions of the target's box, so the anchor survives viewport size changes.
 */
export const artifactPickerScript = String.raw`(onAnchor) => {
  let enabled = false, drag, suppressClick = false;
  const box = document.createElement("div");
  box.setAttribute("aria-hidden","true");
  box.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;outline:2px solid var(--color-text-info,Highlight);background:color-mix(in oklab,var(--color-text-info,Highlight) 10%,transparent)";
  const mode = document.createElement("style");
  mode.textContent = "*{cursor:crosshair!important;touch-action:none!important;user-select:none!important}[data-uncommentable],[data-uncommentable] *{cursor:default!important}";
  function setMode(next) {
    enabled = Boolean(next);
    drag = undefined;
    box.remove();
    if (enabled) {
      document.head.append(mode);
      window.focus();
    } else mode.remove();
  }
  function show(left,top,width,height) {
    Object.assign(box.style,{left:left+"px",top:top+"px",width:width+"px",height:height+"px"});
    if (!box.isConnected) document.documentElement.append(box);
  }
  function target(node) {
    if (!node || !node.isConnected || node.nodeType !== 1 || node.closest("[data-uncommentable]")) return;
    return node.closest("[data-comment-target]") || node;
  }
  function pathOf(node) {
    const parts = [];
    for (let el=node; el; el=el.parentElement) {
      if (/^[a-zA-Z_][a-zA-Z0-9_-]{0,127}$/.test(el.id) && document.querySelectorAll("#"+el.id).length === 1) {
        parts.unshift("#"+el.id);
        break;
      }
      if (el === document.body || el === document.documentElement) {
        parts.unshift(el.localName);
        break;
      }
      let index = 1;
      for (let s=el.previousElementSibling; s; s=s.previousElementSibling)
        if (s.localName === el.localName) index++;
      parts.unshift(el.localName+":nth-of-type("+index+")");
      if (parts.length >= 32) break;
    }
    return parts.join(">").slice(-1024);
  }
  function describe(node) {
    const label = node.getAttribute("aria-label") || node.getAttribute("alt") || node.getAttribute("title");
    const controls = "input,textarea,select,[contenteditable],[data-uncommentable]";
    const text = label || (node.closest(controls) || node.querySelector(controls) ? "" : node.innerText) || "";
    return text.slice(0,1024).replace(/[\s\u0000-\u001f\u007f-\u009f\u200b\u2028-\u202e\u2066-\u2069\ufeff]+/g," ").trim().slice(0,240);
  }
  function pick(node,left,top,width,height) {
    if (!node) return;
    const rect = node.getBoundingClientRect();
    const unit = n => Math.max(0,Math.min(1,n));
    const anchor = {
      selector:pathOf(node),tag:node.localName.toLowerCase(),excerpt:describe(node),
      x:unit((left-rect.left)/(rect.width || 1)), y:unit((top-rect.top)/(rect.height || 1))
    };
    if (width !== undefined) {
      anchor.width = unit(Math.max(1,width)/(rect.width || 1));
      anchor.height = unit(Math.max(1,height)/(rect.height || 1));
    }
    setMode(false);
    onAnchor(anchor);
  }
  function stop(event) { event.preventDefault(); event.stopImmediatePropagation(); }
  function area(event) {
    const x=event.clientX,y=event.clientY;
    const w=Math.abs(x-drag.x),h=Math.abs(y-drag.y);
    return {left:Math.min(drag.x,x),top:Math.min(drag.y,y),w,h,moved:Math.hypot(w,h)>=12};
  }
  addEventListener("pointerdown",event => {
    if (!event.isTrusted || !event.isPrimary) return;
    suppressClick = false;
    if (!enabled) return;
    stop(event);
    const node = target(event.target);
    if (event.button !== 0 || !node) return;
    drag = {node,x:event.clientX,y:event.clientY,id:event.pointerId};
    document.documentElement.setPointerCapture?.(event.pointerId);
  },true);
  addEventListener("pointermove",event => {
    if (!enabled || !event.isTrusted || !event.isPrimary) return;
    stop(event);
    if (drag && drag.id === event.pointerId) {
      const a=area(event);
      if (a.moved) show(a.left,a.top,a.w,a.h);
      else box.remove();
    } else {
      const r=target(event.target)?.getBoundingClientRect();
      if (r) show(r.left,r.top,r.width,r.height);
      else box.remove();
    }
  },true);
  addEventListener("pointerup",event => {
    if (!enabled || !event.isTrusted) return;
    stop(event);
    if (!drag || event.pointerId !== drag.id) return;
    const a=area(event), start=drag;
    drag=undefined;
    box.remove();
    suppressClick = true;
    if (!a.moved) pick(target(start.node),start.x,start.y);
    else pick(target(document.elementFromPoint(a.left+a.w/2,a.top+a.h/2)),a.left,a.top,a.w,a.h);
  },true);
  addEventListener("pointercancel",event => {
    if (event.isTrusted && drag?.id === event.pointerId) { drag=undefined; box.remove(); }
  },true);
  addEventListener("click",event => {
    if (!event.isTrusted || (!enabled && !suppressClick)) return;
    stop(event);
    if (suppressClick) { suppressClick=false; return; }
    pick(target(event.target),event.clientX,event.clientY);
  },true);
  for (const kind of ["mousedown","mouseup","dblclick","auxclick","submit","contextmenu"]) {
    addEventListener(kind,event => { if (enabled && event.isTrusted) stop(event); },true);
  }
  addEventListener("keydown",event => {
    if (enabled && event.isTrusted && event.key === "Escape") {
      stop(event);
      setMode(false);
      onAnchor(null);
    }
  },true);
  addEventListener("scroll",()=>box.remove(),true);
  return setMode;
}`;
