/** Acknowledgements use the same token through all three daemon guard phases. */
export function scheduleGuardReply(params: Record<string, unknown>) {
  const { token, phase } = params;
  if (phase === "prepare") {
    return { token, status: "ready" };
  }
  if (phase === "apply") {
    return { token, status: "applied" };
  }
  if (phase === "release") {
    return { token, status: "released" };
  }
  throw new Error("Unexpected guard phase");
}
