import type { ProjectView } from "@eta/client-contracts";
import { signal } from "nsh";

/** The first selected directory is the cwd. Chat tasks inherit the chat's exact order. */
export function createDirectoryChoice(
  project: () => ProjectView | undefined,
  scope?: () => string[] | undefined,
) {
  const picked = signal<{ key: string; ids: string[] } | undefined>(undefined);
  const key = () => JSON.stringify([project()?.id, scope?.()]);
  const options = () => {
    const dirs = project()?.directories ?? [];
    const bound = scope?.();
    return bound
      ? bound.flatMap((id) => dirs.filter((d) => d.id === id))
      : dirs;
  };
  const ids = () => {
    const selection = picked();
    if (selection?.key === key()) return selection.ids;
    return (
      scope?.() ??
      options()
        .slice(0, 1)
        .map((d) => d.id)
    );
  };
  const supported = () => project()?.directories !== undefined;
  const valid = () =>
    !supported() ||
    (ids().length > 0 &&
      ids().every((id) => options().some((d) => d.id === id)));
  const toggle = (id: string) => {
    const selected = ids().filter((value) =>
      options().some((d) => d.id === value),
    );
    picked.set({
      key: key(),
      ids: selected.includes(id)
        ? selected.filter((value) => value !== id)
        : [...selected, id],
    });
  };
  return {
    options,
    ids,
    valid,
    toggle,
    visible: () => supported() && (options().length !== 1 || !valid()),
    first: () => options().find((d) => d.id === ids()[0]),
    args: () => (supported() ? { directoryIds: ids() } : {}),
  };
}
