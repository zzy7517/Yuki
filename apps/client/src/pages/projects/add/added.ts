import type {
  MachineView,
  PlaceRef,
  ProjectResults,
  ProjectView,
} from "@yuki/client-contracts";
import { untracked } from "nsh";
import { showToast } from "../../../components/toast";
import { uiText } from "../../../i18n";
import { follow, useHost } from "../../../services/host";
import { useSshHosts } from "../../../services/ssh-hosts";

/**
 * The toast that says what came of adding a folder, after orca's: a project (green), one that
 * was there already (blue, and it is opened all the same), one on an SSH host, or a folder that
 * is no repository.
 */
export function toastAdded(
  project: ProjectView,
  existed: boolean,
  remote: boolean,
): void {
  const title = existed
    ? "apAddedAlready"
    : remote
      ? "apAddedOnHost"
      : project.git === false
        ? "apFolderAdded"
        : "apAdded";
  showToast({
    title: uiText(title),
    body: project.name,
    tone: existed ? "blue" : "green",
  });
}

/** Several added at once (a folder's repositories): one toast, not one for each. */
export function toastAddedMany(count: number): void {
  showToast({
    title: uiText(count === 1 ? "apImportedOne" : "apImported", { count }),
    tone: "green",
  });
}

/**
 * Adding a folder as a project, and saying what came of it. A refusal is thrown back, for the
 * step that asked to say where it is (a folder the machine cannot read is said in the places'
 * words by `projectFailure`).
 */
export function useAddProject() {
  const host = useHost();
  const sshHosts = useSshHosts();
  follow(() => "places");
  follow(() => "machines");
  /** Whether the machine a project goes on is one reached with ssh, for the toast's word. */
  const remote = (machineId: string | undefined): boolean =>
    machineId !== undefined &&
    (untracked(sshHosts).some((one) => one.machineId === machineId) ||
      host
        .list<MachineView>("machines")
        .some((one) => one.id === machineId && one.kind === "ssh"));
  /** The folder as a project: the host makes the project, or says what it refuses. */
  async function add(
    folder: PlaceRef,
    machineId: string | undefined,
    onAdded: (id: string) => void,
    asGit = false,
  ): Promise<void> {
    const result = await host.call<ProjectResults["add"]>("projects", "add", {
      machineId,
      path: folder.path,
      ...(asGit ? { asGit: true } : {}),
    });
    toastAdded(result.project, result.existed, remote(machineId));
    // Remembered as used, so that what is made new is offered beside it; nothing turns on this.
    if (host.can("places.remember")) {
      void host
        .call("places", "remember", { machineId, path: folder.path })
        .catch(() => {});
    }
    onAdded(result.project.id);
  }
  return { add, remote };
}
