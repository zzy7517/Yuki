/** Only the placement fields a machine library can observe. */
export interface AgentRecord {
  id: string;
  runtime: string;
  machineId: string | null;
}
export interface DirectoryRecord {
  id: string;
  machineId: string;
  path: string;
}
export interface ProjectRecord {
  id: string;
  mode: "git" | "local";
  machineId: string | null;
  name: string;
  primary: DirectoryRecord | null;
  directories: readonly DirectoryRecord[];
  checkouts: readonly { machineId: string; directory: DirectoryRecord }[];
}
