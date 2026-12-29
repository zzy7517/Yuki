/** Resources acquired while assembling one host. Startup failure and normal stop use the same order. */
import type { SkillsService } from "@yuki/machine-library/skills";
import type { Product } from "./product";
import type { Sessions } from "./sessions";
import type { SshHosts } from "./ssh/hosts";
import { messageOf } from "@yuki/host-core/store";
import type { Upgrader } from "./upgrade";

interface Stoppable {
  stop(): Promise<void>;
}
export class HostResources {
  lease?: { close(): void };
  devbox?: Stoppable;
  db?: { close(): void };
  wire?: { dispose(): void };
  ssh?: SshHosts;
  /** Once registration begins, the product owns SSH disposal, including failed registration. */
  productOwnsSsh = false;
  localDaemon?: { detach(): void };
  sessions?: Sessions;
  mcp?: Stoppable;
  library?: Stoppable;
  product?: Product;
  upgrade?: Upgrader;
  skills?: SkillsService;
  pipe?: Stoppable;
  relay?: Stoppable;
  readonly observers: Array<() => void> = [];
  #stopping: Promise<void> | undefined;

  constructor(private readonly warn: (message: string) => void) {}

  async monitor(job: Promise<unknown>, label: string): Promise<void> {
    try {
      await job;
    } catch (error) {
      this.warn(`${label} ${messageOf(error)}`);
    }
  }

  async stop(): Promise<void> {
    await (this.#stopping ??= this.#stop());
  }

  async #stop(): Promise<void> {
    const { product, sessions } = this;
    const failures: unknown[] = [];
    // A failed disposer cannot strand the port, subscriptions or database that follow it.
    const release = <T>(action: () => T): T | undefined => {
      try {
        return action();
      } catch (error) {
        failures.push(error);
        return undefined;
      }
    };
    const finish = async (
      action: () => Promise<void> | undefined,
      warnOnly?: string,
    ): Promise<boolean> => {
      try {
        await action();
        return true;
      } catch (error) {
        if (warnOnly !== undefined && warnOnly !== "") {
          release(() => {
            this.warn(`[${warnOnly}] ${messageOf(error)}`);
          });
        } else {
          failures.push(error);
        }
        return false;
      }
    };

    // Stop producing work before ending connections. SSH masters must go before any slow waits.
    release(() => product?.memory.stop());
    release(() => product?.channels.stop());
    release(() => product?.schedules.stop());
    for (const off of this.observers.toReversed()) {
      release(off);
    }
    release(() => this.ssh?.halt());
    // Cancel isolated reviews and let plugins release their resources while
    // the underlying session service, wire and SQLite handle still exist.
    await finish(async () => {
      await product?.plugins.stop();
    }, "plugins");
    await finish(async () => {
      await this.devbox?.stop();
    });
    await finish(() => this.relay?.stop(), "relay");
    await finish(() => this.upgrade?.halt());

    // Drain active local scheduled runs (including Blood abort/dispose and worktree cleanup)
    // while the Blood Broker socket and SQLite handle are still open.
    await finish(async () => {
      await product?.schedules.drain();
    }, "schedules");

    // Withdraw held requests while the broker socket is still available. Mark remote turns
    // detached synchronously, disconnect, then close the MCP endpoints so calls can be replayed.
    await finish(() => product?.engine.withdrawQueuedHolds(), "host");
    release(() => sessions?.closing());
    const closeTools = release(() =>
      sessions?.detachRemote({ deferToolClose: true }),
    );
    release(() => this.localDaemon?.detach());
    release(() => closeTools?.());
    await finish(() => product?.tasks.detach(), "host");
    if (
      !product ||
      !(await finish(async () => {
        await product.engine.shutdown();
      }, "host"))
    ) {
      await finish(() => sessions?.closeAll());
    }
    release(() => product?.places.cancelAll());
    await finish(() => this.mcp?.stop(), "mcp");
    release(() => this.skills?.stop());
    await finish(async () => {
      await this.library?.stop();
    }, "mcp");
    await finish(() => product?.tasks.browsers.dispose(), "browser");
    await finish(() => this.pipe?.stop());
    await finish(async () => {
      await product?.dispose();
    });
    if (!this.productOwnsSsh) {
      release(() => this.ssh?.dispose());
    }
    release(() => this.wire?.dispose());
    release(() => this.db?.close());
    release(() => this.lease?.close());
    if (failures.length > 0) {
      throw new AggregateError(failures, "Host cleanup failed");
    }
  }
}
