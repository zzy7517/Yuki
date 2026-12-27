import type { SshFailure } from "@yuki/client-contracts";
import { Refusal } from "@yuki/host-core/wire";

/**
 * A stage that could not be done: the page's sentence and step. What the machine or a program of
 * this computer said of it is for the Details of the host alone (`said`): the sentence is a
 * page's, naming no code, program or path.
 */
export class DeployFailure extends Refusal {
  readonly failure: SshFailure;
  /** What was said of it, as it came; null when nothing was. */
  readonly said: string | null;
  constructor(text: string, next: string, said: string | null = null) {
    super("remote_deploy_failed", text);
    this.failure = { kind: "other", text, next };
    this.said = said;
  }
}
