// Replays V1 (subscribe with a non-string filter) of docs/tla-ts-findings.md.
// Replays, on the real pipe code under plain Node, the two traces TLA-ts found.
// In-memory only: no socket, no database, no files.
import { clientHello } from "../../../packages/client-wire-proto/src/index.ts";
import { createConnection } from "../../../apps/host/src/pipe/connection.ts";
import { createWire } from "../../../packages/host-core/src/pipe/wire-service.ts";

const wire = createWire({ warn: () => undefined, warnOnMissingState: false });
const sockets = new Map<
  number,
  { send: (frame: Record<string, unknown>) => void }
>();
const outbox = (id: number): string[] => {
  const list: string[] = [];
  sockets.set(id, {
    send: (frame) => {
      list.push(
        frame.type === "event"
          ? `event:${String(frame.name)}`
          : `${String(frame.type)}:`,
      );
    },
  });
  return list;
};
wire.attachSink((addressed) => {
  if (addressed.socketId !== undefined) {
    return void sockets.get(addressed.socketId)?.send(addressed.frame as never);
  }
  for (const connection of sockets.values()) {
    connection.send(addressed.frame as never);
  }
});
wire.stateOf("t", { project: () => ({ sections: {}, revisions: {} }) });
const connect = (id: number) =>
  createConnection(
    { id, send: (frame) => sockets.get(id)?.send(frame as never) } as never,
    {
      wire: { ...wire, descriptors: () => [] },
      mounted: () => [],
    },
  );

for (const filterText of ["null", "[]", "5", "{}", "true", '"tool"']) {
  const got1 = outbox(1);
  const got2 = outbox(2);
  const one = connect(1);
  const two = connect(2);
  await one.handle(clientHello());
  await two.handle(clientHello());
  got1.length = 0;
  got2.length = 0;
  await two.handle('{"op":"subscribe","target":"t"}');

  let handleOutcome = "resolved";
  await one
    .handle(`{"op":"subscribe","target":"t","filter":${filterText}}`)
    .then(
      () => undefined,
      (error: unknown) => {
        handleOutcome = `rejected: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
      },
    );
  const afterBadFrame = [...got1];

  let emitOutcome = "returned";
  try {
    wire.event("t", "tool:start", null);
  } catch (error) {
    emitOutcome = `threw: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
  }
  let directOutcome = "returned";
  try {
    directOutcome = `returned ${String(wire.eventTo(2, "t", "tool:start", null))}`;
  } catch (error) {
    directOutcome = `threw: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
  }
  console.log(
    `filter ${filterText.padEnd(6)} | handle ${handleOutcome} | client 1 got ${JSON.stringify(afterBadFrame)} | emit ${emitOutcome} | eventTo(client 2) ${directOutcome} | client 2 got ${JSON.stringify(got2)}`,
  );
  one.close();
  two.close();
}
