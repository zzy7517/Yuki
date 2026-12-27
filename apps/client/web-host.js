// RichEditor keeps the previous value until the platform confirms a clear.
// Web reports no marked range. A candidate sharing a prefix with that value
// can lose it both during composition and on a direct insert (no preedit).
// Confirm the empty field before either edit, using its current edit count.
function confirmEmptyInput(player) {
  if (!player?.root || !player.viewOf || !player.event) {
    return;
  }
  function confirm({ target }) {
    if (!(target instanceof HTMLTextAreaElement)) {
      return;
    }
    const { _composing: composing, _known: known, _count: count } = target;
    if (
      composing ||
      target.value !== "" ||
      known !== "" ||
      !count ||
      !target.closest('[data-testid="editor"]')
    ) {
      return;
    }
    const { _field: field, _id: id } = player.viewOf(target) ?? {};
    if (field === target) {
      player.event(id, "onChangeText", {
        text: "",
        count,
      });
    }
  }
  player.root.addEventListener("compositionstart", confirm, true);
  player.root.addEventListener(
    "beforeinput",
    (event) => {
      if (!event.isComposing && event.inputType === "insertText") {
        confirm(event);
      }
    },
    true,
  );
}

// nsh runs the client in a separate realm whose location is about:blank.
// Reload the page that actually serves Yuki. A stale persisted restart hint
// must not make this tab refresh twice for the same update.
export function createHost(player) {
  confirmEmptyInput(player);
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
