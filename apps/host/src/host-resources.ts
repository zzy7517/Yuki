/** Resources acquired while assembling one host. Startup failure and normal stop use the same order. */
import type { McpService } from "@yuki/machine-library/mcp";
import type { SkillsService } from "@yuki/machine-library/skills";
import type { DB } from "./db";
import type { LocalDaemon } from "./local-daemon";
import type { PipeServer } from "./pipe/serve";
import type { WireTransport } from "@yuki/host-core/pipe/wire-service";
import type { Product } from "./product";
import type { RelayBridge } from "./relay/bridge";
import type { Sessions } from "./sessions";
import type { SshHosts } from "./ssh/hosts";
import { messageOf } from "@yuki/host-core/store";
import type { Upgrader } from "./upgrade";

export class HostResources {
  db?: DB;
  wire?: WireTransport;
  ssh?: SshHosts;
  /** Once registration begins, the product owns SSH disposal, including failed registration. */
  productOwnsSsh = false;
  localDaemon?: LocalDaemon;
  sessions?: Sessions;
  mcp?: McpService;
  product?: Product;
  upgrade?: Upgrader;
  skills?: SkillsService;
  pipe?: PipeServer;
  relay?: RelayBridge;
  readonly observers: Array<() => void> = [];
  #stopping: Promise<void> | undefined;

  constructor(private readonly warn: (message: string) => void) {}

  stop(): Promise<void> {
    return (this.#stopping ??= this.#stop());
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
    for (const off of this.observers.reverse()) {
      release(off);
    }
    release(() => this.ssh?.halt());
    // Cancel isolated reviews and let plugins release their resources while
    // the underlying session service, wire and SQLite handle still exist.
    await finish(() => product?.plugins.stop(), "plugins");
    await finish(() => this.relay?.stop(), "relay");
    await finish(() => this.upgrade?.halt());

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
    if (!product || !(await finish(() => product.engine.shutdown(), "host"))) {
      await finish(() => sessions?.closeAll());
    }
    release(() => product?.places.cancelAll());
    await finish(() => this.mcp?.stop(), "mcp");
    release(() => this.skills?.stop());
    await finish(() => product?.tasks.browsers.dispose(), "browser");
    await finish(() => this.pipe?.stop());
    await finish(() => product?.dispose());
    if (!this.productOwnsSsh) {
      release(() => this.ssh?.dispose());
    }
    release(() => this.wire?.dispose());
    release(() => this.db?.close());
    if (failures.length > 0) {
      throw new AggregateError(failures, "Host cleanup failed");
    }
  }
}
