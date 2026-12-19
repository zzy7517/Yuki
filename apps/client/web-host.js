// nsh 0.9.0 RichEditor keeps the previous text of its hidden input until
// the platform confirms a clear (e.g. after Backspace or a caret move).
// If the first composition update already starts with that text, the
// editor can strip it from the committed candidate as a stale prefix.
// Confirm the empty input before nsh starts holding composition edits.
// Reuse the current edit count. Never write the field or replay a commit.
function confirmEmptyInput(player) {
  if (!player?.root || !player.viewOf || !player.event) return;
  player.root.addEventListener(
    "compositionstart",
    ({ target }) => {
      if (
        !(target instanceof HTMLTextAreaElement) ||
        target.value !== "" ||
        target._known !== "" ||
        !target._count ||
        !target.closest('[data-testid="eta-editor"]')
      )
        return;
      const view = player.viewOf(target);
      if (view?._field === target)
        player.event(view._id, "onChangeText", {
          text: "",
          count: target._count,
        });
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
      if (name !== "reloadAfterUpgrade") throw new Error("Unknown page action");
      if (typeof automaticId === "string") {
        const key = "yuki.lastUpgradeReload";
        if (sessionStorage.getItem(key) === automaticId) return false;
        sessionStorage.setItem(key, automaticId);
      }
      window.location.reload();
      return true;
    },
  };
}
