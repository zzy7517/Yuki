import type { ProjectView } from "@eta/client-contracts";
import { signal } from "nsh";

/** The first selected directory is the cwd. Chat tasks inherit the chat's exact order. */
export function createDirectoryChoice(
  project: () => ProjectView | undefined,
  scope?: () => string[] | undefined,
  /**
   * What is chosen before anything is ticked, among all of the project's folders (a topic's
   * own), in the order given; a folder the project no longer has is left out. `scope` instead
   * narrows the folders there are to choose among.
   */
  initial?: () => string[] | undefined,
) {
  const picked = signal<{ key: string; ids: string[] } | undefined>(undefined);
  const key = (): string => JSON.stringify([project()?.id, scope?.()]);
  const options = () => {
    const dirs = project()?.directories ?? [];
    const bound = scope?.();
    return bound
      ? bound.flatMap((id) => dirs.filter((d) => d.id === id))
      : dirs;
  };
  const ids = (): string[] => {
    const selection = picked();
    if (selection?.key === key()) {
      return selection.ids;
    }
    // What was chosen to open on, when it says (a topic that has folders of its own).
    const had = initial?.();
    if (had !== undefined) {
      return had.filter((id) => options().some((d) => d.id === id));
    }
    return (
      scope?.() ??
      options()
        .slice(0, 1)
        .map((d) => d.id)
    );
  };
  const supported = (): boolean => project()?.directories !== undefined;
  const valid = (): boolean =>
    !supported() ||
    (ids().length > 0 &&
      ids().every((id) => options().some((d) => d.id === id)));
  const toggle = (id: string): void => {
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
    visible: (): boolean => supported() && (options().length !== 1 || !valid()),
    first: () => options().find((d): boolean => d.id === ids()[0]),
    args: (): { directoryIds: string[] } | { directoryIds?: undefined } =>
      supported() ? { directoryIds: ids() } : {},
  };
}
