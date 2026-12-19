// nsh runs the client in a separate realm whose location is about:blank.
// Reload the page that actually serves Yuki. A stale persisted restart hint
// must not make this tab refresh twice for the same update.
export function createHost() {
  return {
    call(name, automaticId) {
      if (name !== "reloadAfterUpgrade") {
        throw new Error("Unknown page action");
      }
      if (typeof automaticId === "string") {
        const key = "yuki.lastUpgradeReload";
        if (sessionStorage.getItem(key) === automaticId) {
          return false;
        }
        sessionStorage.setItem(key, automaticId);
      }
      window.location.reload();
      return true;
    },
  };
}
