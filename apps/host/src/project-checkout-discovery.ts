import type { ProjectGitOpsDeps } from "./project-git-context";
import { op, Refusal } from "@yuki/host-core/wire";
import type { DiscoveredCheckoutView } from "@yuki/client-contracts";
import { inspectCheckout } from "./git-remotes";

export function registerCheckoutDiscovery({
  wire,
  projects,
  places,
  ssh,
  primary,
  machineOf,
}: ProjectGitOpsDeps): () => void {
  return op(
    wire,
    "projects",
    "discoverCheckouts",
    async (args) => {
      const project = projects.require(args.string("projectId"));
      if (project.mode !== "git") {
        throw new Refusal(
          "not_git_project",
          `${project.name} is not a Git project.`,
        );
      }
      const machineId = args.nullableString("machineId") ?? primary.id;
      if (machineId !== primary.id) {
        ssh.requireProgram(machineId);
      }
      const machine = machineOf(machineId);
      const rules = await machine.rules();
      const repoByKey = new Map(
        project.repos.map((one) => [one.canonicalKey, one]),
      );

      const candidatePaths = new Map<string, string | null>();
      for (const repo of project.repos) {
        for (const dir of projects.knownDirectoriesByCanonical(
          machineId,
          repo.canonicalKey,
        )) {
          candidatePaths.set(dir.path, dir.id);
        }
      }
      for (const other of projects.list()) {
        if (other.mode === "local" && other.machineId === machineId) {
          for (const dir of other.directories) {
            if (dir.git === true && !candidatePaths.has(dir.path)) {
              candidatePaths.set(dir.path, dir.id);
            }
          }
        }
      }

      const scanRoots = new Set<string>();
      const caps = await machine.place({ op: "capabilities" }).catch(() => {});
      const home = caps?.home ?? rules.home;
      if (home) {
        for (const folder of [
          "projects",
          "Developer",
          "code",
          "src",
          "workspace",
          "repos",
        ]) {
          scanRoots.add(rules.join(home, folder));
        }
      }
      if (machineId === primary.id) {
        for (const recent of places.recent().slice(0, 6)) {
          if (recent.parent) {
            scanRoots.add(recent.parent.path);
          }
        }
      }
      for (const root of scanRoots) {
        const found = await machine.scanNested(root).catch(() => {});
        if (found === undefined) {
          continue;
        }
        if (found.itself && !candidatePaths.has(root)) {
          candidatePaths.set(root, null);
        }
        for (const nested of found.repositories.slice(0, 40)) {
          if (!candidatePaths.has(nested.path)) {
            candidatePaths.set(nested.path, null);
          }
        }
      }

      const candidates: DiscoveredCheckoutView[] = [];
      const seen = new Set<string>();
      for (const [path, knownDirectoryId] of candidatePaths) {
        const inspected = await inspectCheckout(machine, path, {
          checkClean: true,
        }).catch(() => {});
        if (inspected === undefined || !inspected.repository) {
          continue;
        }
        for (const remote of inspected.remotes) {
          if (remote.sanitized === null) {
            continue;
          }
          const repo = repoByKey.get(remote.sanitized.canonicalKey);
          if (repo === undefined) {
            continue;
          }
          const dedup = `${repo.id}\u0000${inspected.path}`;
          if (seen.has(dedup)) {
            continue;
          }
          seen.add(dedup);
          candidates.push({
            repoId: repo.id,
            machineId,
            path: inspected.path,
            display: rules.display(inspected.path),
            remoteName: remote.name,
            remoteUrl: remote.sanitized.remoteUrl,
            canonicalKey: remote.sanitized.canonicalKey,
            branch: inspected.branch,
            clean: inspected.clean,
            knownDirectoryId,
          });
        }
      }
      return { machineId, candidates };
    },
    { unordered: true },
  );
}
