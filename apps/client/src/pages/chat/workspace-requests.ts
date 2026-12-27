/** An undefined result from a failed or superseded request never matches a live request. */
function sequence() {
  let current = 0;
  return {
    begin: () => ++current,
    current: () => current,
    isCurrent: (id: number | undefined) => id === current,
    invalidate: () => {
      current++;
    },
  };
}

export { sequence as requestSequence };

/** Status, open document and file tree can refresh independently. Closing a pane invalidates all three. */
export function workspaceRequests() {
  const status = sequence();
  const opened = sequence();
  const tree = sequence();
  return {
    status,
    opened,
    tree,
    invalidateAll(): void {
      status.invalidate();
      opened.invalidate();
      tree.invalidate();
    },
  };
}
