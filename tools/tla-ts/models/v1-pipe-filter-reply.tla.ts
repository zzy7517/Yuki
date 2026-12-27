// A probe of one pipe rule against REAL code (connection.ts, wire-service.ts, state-sender.ts,
// ring.ts): "A bad frame is an error frame, not a disconnect" (connection.ts header).
//
// The official client always sends a string as a subscribe frame's `filter`. This model asks what
// the pipe does when a frame carries a filter of another JSON type, which `handle` does not check:
// is the client answered with an error frame and left able to work, or is the frame half-applied?
//
// Modeled rather than checked: the socket, serve.ts's sink (copied) and hello's op listing.
import { clientHello } from "../../../packages/client-wire-proto/src/index.ts";
import { createConnection } from "../../../apps/host/src/pipe/connection.ts";
import { createWire } from "../../../packages/host-core/src/pipe/wire-service.ts";

let outbox: string[] = [];
/** How `handle()` settled for the odd frame: `null` while pending, "" when it resolved, else the error. */
let handleSettled: string | null = null;
/** What the module that owns the target got back from its next `wire.event`: "" or the error. */
let oddFrameSent = false;
let steps = 0;

Date.now = (): number => 0;

const wire = createWire({ warn: () => undefined, warnOnMissingState: false });

const sockets = new Map<
  number,
  { send: (frame: Record<string, unknown>) => void }
>();
wire.attachSink((addressed) => {
  if (addressed.socketId !== undefined) {
    sockets.get(addressed.socketId)?.send(addressed.frame as never);
    return;
  }
  for (const connection of sockets.values()) {
    connection.send(addressed.frame as never);
  }
});

wire.stateOf("t", { project: () => ({ sections: {}, revisions: {} }) });

const socket = {
  id: 1,
  send: (frame: Record<string, unknown>): void => {
    outbox.push(
      frame.type === "event"
        ? `event:${String(frame.name)}`
        : `${String(frame.type)}:`,
    );
  },
};
sockets.set(socket.id, socket);
const connection = createConnection(socket as never, {
  wire: { ...wire, descriptors: () => [] },
  mounted: () => [],
});
void connection.handle(clientHello());

export const clientSubscribes = () => {
  if (steps >= 4) {
    return;
  }
  steps += 1;
  void connection.handle('{"op":"subscribe","target":"t"}');
};

/** A subscribe frame whose filter is a number, an object, an array or a boolean. */
export const clientSendsOddFilter = (filter: "5" | "{}" | "[]" | "true") => {
  if (steps >= 4 || oddFrameSent) {
    return;
  }
  oddFrameSent = true;
  steps += 1;
  handleSettled = null;
  void connection
    .handle(`{"op":"subscribe","target":"t","filter":${filter}}`)
    .then(
      () => {
        handleSettled = "";
      },
      // The checker refuses to read the text Node writes for an error it throws, so the kind is kept.
      (error: unknown) => {
        handleSettled = error instanceof Error ? error.name : "non-error";
      },
    );
};

export const hostEmits = () => {
  if (steps >= 4) {
    return;
  }
  steps += 1;
  // Whether that event gets through is v1-pipe-filter-events' question, not this model's.
  try {
    wire.event("t", "tool:start", null);
  } catch {
    // Recorded there.
  }
};

/** A frame the pipe could not apply is answered with an error frame. */
export const oddFrameIsAnErrorFrame = () =>
  !oddFrameSent || handleSettled === null || outbox.includes("error:");

/** Handling a client frame never rejects: a failure is the client's error frame, not the pipe's. */
export const handleNeverRejects = () => !oddFrameSent || handleSettled === "";
