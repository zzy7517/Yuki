// JavaScript for Automation on macOS. Bind AX objects as Objective-C ids so
// child arrays and strings cross the bridge without losing element references.
export const netEaseMenu = `ObjC.import("Cocoa");
ObjC.import("ApplicationServices");
ObjC.bindFunction("AXUIElementCreateApplication", ["id", ["int"]]);
ObjC.bindFunction("AXUIElementCopyAttributeValue", ["int", ["id","id","id*"]]);
ObjC.bindFunction("AXUIElementSetAttributeValue", ["int", ["id","id","id"]]);
ObjC.bindFunction("AXUIElementPerformAction", ["int", ["id","id"]]);

function read(node, key) {
  const out = Ref();
  if (node && $.AXUIElementCopyAttributeValue(node, key, out) === 0) return out[0];
}

function children(node) {
  const list = read(node, "AXChildren");
  return list ? ObjC.unwrap(list) : [];
}

function title(node) {
  const text = read(node, "AXTitle");
  return text ? ObjC.unwrap(text).trim() : "";
}

function run(argv) {
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier("com.netease.163music");
  if (!apps.count) return "closed";
  if (!$.AXIsProcessTrusted()) return "permission";
  const app = $.AXUIElementCreateApplication(apps.firstObject.processIdentifier);
  // The Chromium client builds its menus lazily when accessibility is enabled.
  $.AXUIElementSetAttributeValue(app, "AXManualAccessibility", $(true));
  $.AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface", $(true));
  const labels = {
    previous: ["上一首", "上一曲", "Previous", "Previous Track"],
    "play-pause": ["播放", "暂停", "播放/暂停", "暂停/播放", "Play", "Pause", "Play/Pause"],
    next: ["下一首", "下一曲", "Next", "Next Track"]
  }[argv[0]];
  for (let n = 0; n < 3; n++) {
    const bar = read(app, "AXMenuBar");
    const entry = children(bar).find(node => ["控制", "Controls", "Control", "Playback"].includes(title(node)));
    const items = children(children(entry)[0]);
    const action = items.find(item => labels.includes(title(item)));
    if (action) return $.AXUIElementPerformAction(action, "AXPress") === 0 ? "ok" : "unavailable";
    delay(0.12);
  }
  return "unavailable";
}`;
