import { addProjectMessages } from "./add-project";
import { artifactsMessages } from "./artifacts";
import { chatMessages } from "./chat";
import { commonMessages } from "./common";
import { computerUseMessages } from "./computer-use";
import { connectionMessages } from "./connection";
import { conversationsMessages } from "./conversations";
import { machinesMessages } from "./machines";
import { mcpMessages } from "./mcp";
import { onboardingMessages } from "./onboarding";
import { projectsMessages } from "./projects";
import { promptsMessages } from "./prompts";
import { rustAccelerationMessages } from "./rust-acceleration";
import { schedulesMessages } from "./schedules";
import { settingsMessages } from "./settings";
import { sshMessages } from "./ssh";
import { skillLibraryMessages } from "./skill-library";
import { skillsMessages } from "./skills";
import { tasksMessages } from "./tasks";
import { taskWorkspaceMessages } from "./task-workspace";
import { updatesMessages } from "./updates";
import { workspacesMessages } from "./workspaces";
import { channelsMessages } from "./channels";
import { usageMessages } from "./usage";
import { inboxMessages } from "./inbox";
import { islandMessages } from "./island";
import { leaderMessages } from "./leader";

/**
 * The words of the client, one file per part of it. A key belongs to one of them:
 * `mergeMessages` says so when it flattens them, and `test/i18n-messages.test.ts` checks the
 * same of this list.
 */
export const messageGroups = [
  addProjectMessages,
  artifactsMessages,
  chatMessages,
  commonMessages,
  computerUseMessages,
  connectionMessages,
  conversationsMessages,
  machinesMessages,
  mcpMessages,
  onboardingMessages,
  projectsMessages,
  promptsMessages,
  rustAccelerationMessages,
  schedulesMessages,
  settingsMessages,
  sshMessages,
  skillLibraryMessages,
  skillsMessages,
  tasksMessages,
  taskWorkspaceMessages,
  updatesMessages,
  workspacesMessages,
  channelsMessages,
  usageMessages,
  inboxMessages,
  islandMessages,
  leaderMessages,
] as const;

/** A union of objects as the one object spreading each of them into it makes. */
type UnionToIntersection<Union> = (
  Union extends unknown
    ? (one: Union) => void
    : never
) extends (all: infer All) => void
  ? All
  : never;

type Merged<Groups extends readonly object[]> = UnionToIntersection<
  Groups[number]
>;

/**
 * The groups flattened into the one table `uiText` reads. Two of them giving a key would leave
 * the other text dead, silently, with nothing to say which was meant: this is an error instead.
 */
export function mergeMessages<
  Groups extends readonly Record<string, readonly string[]>[],
>(groups: Groups): Merged<Groups> {
  const table = new Map<string, readonly string[]>();
  const twice: string[] = [];
  for (const group of groups) {
    for (const [key, text] of Object.entries(group)) {
      if (table.has(key)) twice.push(key);
      table.set(key, text);
    }
  }
  if (twice.length > 0) {
    throw new Error(`two message objects define ${twice.join(", ")}`);
  }
  return Object.fromEntries(table) as Merged<Groups>;
}

export const clientMessages = mergeMessages(messageGroups);
