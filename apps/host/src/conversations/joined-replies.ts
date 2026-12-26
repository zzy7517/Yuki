export function joinedRepliesOf(
  data: Record<string, unknown>,
): object | undefined {
  const replies = data.joinedReplies;
  return typeof replies === "object" &&
    replies !== null &&
    !Array.isArray(replies)
    ? replies
    : undefined;
}

/** Only an absent entry permits recovery from the older, recipient-only joined list.
 * A malformed value is still present and must not confirm a different attempt. */
export function joinedReplyOf(
  data: Record<string, unknown>,
  agentId: string,
): unknown {
  const replies = joinedRepliesOf(data);
  return replies === undefined ? undefined : Reflect.get(replies, agentId);
}
