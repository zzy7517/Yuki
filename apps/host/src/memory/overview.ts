import type { MemoryHost } from "./memory-host";
import type { ProjectRecord } from "../projects";
import type { MemoryLogPlugin } from "../plugins/memory-log";
import type {
  MemoryOverviewResult,
  MemoryScopeOverview,
} from "@yuki/client-contracts";
import { PERSONAL, projectScope } from "./index";
import type { ScopeStatsRow } from "../plugins/memory-log/types";
import { join } from "node:path";
import { statSync } from "node:fs";

export function activeBrowserProjects(
  projects: MemoryHost["projects"],
): ProjectRecord[] {
  return projects.list().filter((p) => p.kind === "project" && !p.archived);
}
export function memoryOverview(
  memoryLog: MemoryLogPlugin,
  projects: MemoryHost["projects"],
  dataDir: string,
): MemoryOverviewResult {
  const activeProjects = activeBrowserProjects(projects);
  const stats = memoryLog.scopeStats([
    PERSONAL,
    ...activeProjects.map((p) => projectScope(p.id)),
  ]);
  const statOf = (s: string): ScopeStatsRow =>
    stats.get(s) ?? { notesCount: 0, sessionsCount: 0, updatedAt: null };
  const scopes: MemoryScopeOverview[] = [
    { scope: PERSONAL, kind: "personal", name: "", ...statOf(PERSONAL) },
    ...activeProjects
      .map((project): MemoryScopeOverview => {
        const scope = projectScope(project.id);
        const { notesCount, sessionsCount, updatedAt } = statOf(scope);
        return {
          scope,
          kind: "project",
          projectId: project.id,
          name: project.name,
          notesCount,
          sessionsCount,
          updatedAt,
        };
      })
      .toSorted(
        (a, b) =>
          (b.updatedAt ?? -1) - (a.updatedAt ?? -1) ||
          a.name.localeCompare(b.name),
      ),
  ];
  const longTermDbPath = join(dataDir, "leader-memory.db");
  const ltStat = statSync(longTermDbPath, { throwIfNoEntry: false });
  const ltWal = ltStat
    ? statSync(`${longTermDbPath}-wal`, { throwIfNoEntry: false })
    : undefined;
  return {
    dbPath: memoryLog.dbPath,
    dbSizeBytes: memoryLog.storageSizeBytes(),
    ...(ltStat
      ? {
          longTermDbPath,
          longTermDbSizeBytes: ltStat.size + (ltWal?.size ?? 0),
        }
      : {}),
    totalNotes: scopes.reduce((sum, s) => sum + s.notesCount, 0),
    totalSessions: scopes.reduce((sum, s) => sum + s.sessionsCount, 0),
    scopes,
  };
}
