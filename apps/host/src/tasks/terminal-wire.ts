import type { TaskWorkspaceResults } from "@yuki/client-contracts";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { op } from "@yuki/host-core/wire";
import type { TaskTerminals } from "./terminal";
import { ptyBackend } from "../terminal/pty";
import { workspaceOwner, type directoryFor } from "./workspace-owner";

// The workspaces' interactive terminals (`terminal.ts`): a person at a keyboard, not a
// session tool. Declared only when this machine can open a PTY (`pty.ts`); a host that
// cannot declares nothing, and the client draws no terminal entry. Every op names the
// workspace like the panel's others — the host resolves the machine and the directory —
// and is unordered, so a key does not wait behind the calls around it.

export function registerTerminalOps(
  offs: (() => void)[],
  wire: Wire,
  terminals: TaskTerminals,
  panelDirectory: ReturnType<typeof directoryFor>,
): void {
  if (!ptyBackend()) {
    return;
  }
  offs.push(
    op(
      wire,
      "taskWorkspace",
      "terminalOpen",
      (args): Promise<TaskWorkspaceResults["terminalOpen"]> =>
        terminals.open(
          workspaceOwner(args),
          panelDirectory(args),
          args.optionalInteger("cols"),
          args.optionalInteger("rows"),
        ),
      { unordered: true },
    ),
  );
  offs.push(
    op(
      wire,
      "taskWorkspace",
      "terminalList",
      (args): Promise<TaskWorkspaceResults["terminalList"]> =>
        terminals.list(workspaceOwner(args), panelDirectory(args)),
      { unordered: true },
    ),
  );
  offs.push(
    op(
      wire,
      "taskWorkspace",
      "terminalAttach",
      (args): Promise<TaskWorkspaceResults["terminalAttach"]> =>
        terminals.attach(
          workspaceOwner(args),
          panelDirectory(args),
          args.string("terminalId"),
        ),
      { unordered: true },
    ),
  );
  offs.push(
    op(
      wire,
      "taskWorkspace",
      "terminalInput",
      (args): Promise<TaskWorkspaceResults["terminalInput"]> =>
        terminals.input(
          workspaceOwner(args),
          panelDirectory(args),
          args.string("terminalId"),
          args.optionalString("data") ?? "",
        ),
      { unordered: true },
    ),
  );
  offs.push(
    op(
      wire,
      "taskWorkspace",
      "terminalResize",
      (args): Promise<TaskWorkspaceResults["terminalResize"]> =>
        terminals.resize(
          workspaceOwner(args),
          panelDirectory(args),
          args.string("terminalId"),
          args.integer("cols"),
          args.integer("rows"),
        ),
      { unordered: true },
    ),
  );
  offs.push(
    op(
      wire,
      "taskWorkspace",
      "terminalClose",
      (args): Promise<TaskWorkspaceResults["terminalClose"]> =>
        terminals.close(
          workspaceOwner(args),
          panelDirectory(args),
          args.string("terminalId"),
        ),
      { unordered: true },
    ),
  );
}
