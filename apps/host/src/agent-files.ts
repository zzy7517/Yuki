/*
 * Where the files a message, a task's comment or a task's description carries are, as the agent
 * that reads them finds them: its own machine's paths where it works here, a copy pushed onto the
 * machine it works on where it does not (`Attachments.tell`), and whether that machine's runtime
 * takes images at all.
 *
 * Every caller that hands files over asks both questions about the same agent — a comment's lanes,
 * a task's description, a conversation's briefing and its held replies — and each used to answer
 * them its own way. What a runtime takes is that machine's to say (`Sessions.takesImages`: a
 * runtime installed on an SSH host is not this host's); which machine the agent's is, and whether
 * a file of this host's is already where it works, is here.
 *
 * `onThisHost` is the whole of "is this machine this host's own", which callers need for more than
 * files: a run on another machine is one the host is a thin client of, and a page is told which
 * machine a project is on before it asks anything of it. A machine nobody named (an agent pinned
 * to none) is this one, and an id equal to the host's own is. What a machine can be asked to do is
 * `Machine` (`machine-work.ts`); this answers only whether the machine an agent is on is this one.
 */
import type { AgentSnapshot } from "./agents";

/** Whether a machine is this host's own: the one whose files these are, and whose paths an agent opens. */
export function onThisHost(
  primaryId: string | undefined,
  machineId: string | null | undefined,
): boolean {
  return (
    machineId === null || machineId === undefined || machineId === primaryId
  );
}

/** What an agent's files are told of before the files themselves: where they are, and what it takes. */
export interface Handing {
  /** The bytes are on this host (`onThisHost`): the file's own path is the one its agent opens. */
  readonly onThisMachine: boolean;
  /** Whether that agent's runtime takes images. False: each image is named with why, and none is handed over. */
  readonly images: boolean;
}

/** The files of this host, as the agents that read them find them. */
export class AgentFiles {
  /**
   * This host's own machine, as an id: what a machine nobody named reads as. Absent where the
   * caller has no table of machines, and then no named machine is this one.
   */
  readonly #primary: () => string | undefined;
  /** Whether a runtime on a machine takes images, as that machine's installation or open session says (`Sessions.takesImages`). */
  readonly #takesImages: (
    runtimeId: string,
    machineId?: string | null,
    sessionId?: string | null,
  ) => Promise<boolean>;

  constructor(deps: {
    primary: () => string | undefined;
    takesImages: (
      runtimeId: string,
      machineId?: string | null,
      sessionId?: string | null,
    ) => Promise<boolean>;
  }) {
    this.#primary = deps.primary;
    this.#takesImages = deps.takesImages;
  }

  /**
   * What one agent's files are told of: whether the bytes are on the machine it works on, and
   * whether that machine's runtime or open session takes images.
   *
   * An agent that is not there reads as this machine's, taking none: its prompt is never given an
   * image no runtime of its would accept, and a file stays named rather than handed over.
   */
  async handedTo(
    agent: Pick<AgentSnapshot, "runtime" | "machineId"> | undefined,
    options?: {
      sessionId?: string | null | undefined;
      images?: boolean | undefined;
    },
  ): Promise<Handing> {
    if (agent === undefined) {
      return { onThisMachine: true, images: false };
    }
    return {
      onThisMachine: onThisHost(this.#primary(), agent.machineId),
      images:
        options?.images !== undefined
          ? options.images
          : await this.#takesImages(
              agent.runtime,
              agent.machineId,
              options?.sessionId,
            ),
    };
  }
}
