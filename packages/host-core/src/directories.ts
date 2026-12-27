/**
 * Unified active working directories of a project across `local` (`project_directory`) and
 * `git` (`project_repo_checkout`) modes, optionally filtered to a single execution machine.
 */
export function effectiveDirectoriesOf<
  D extends { id: string; machineId: string },
>(
  project:
    | {
        mode: string;
        directories: readonly D[];
        checkouts: readonly { machineId: string; directory: D }[];
      }
    | undefined,
  machineId?: string | null,
): D[] {
  if (project === undefined) {
    return [];
  }
  if (project.mode !== "git") {
    const dirs = project.directories ?? [];
    if (machineId === undefined || machineId === null) {
      return [...dirs];
    }
    return dirs.filter((one) => one.machineId === machineId);
  }
  const seen = new Set<string>();
  const out: D[] = [];
  for (const checkout of project.checkouts ?? []) {
    if (
      machineId !== undefined &&
      machineId !== null &&
      checkout.machineId !== machineId
    ) {
      continue;
    }
    if (seen.has(checkout.directory.id)) {
      continue;
    }
    seen.add(checkout.directory.id);
    out.push(checkout.directory);
  }
  return out;
}
