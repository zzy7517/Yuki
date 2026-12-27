// Serialize Store initialization and each workspace separately. Different mounts can overlap.
const pending = new Map<string, Promise<void>>();
export async function serializeLayer<T>(
  key: string,
  action: () => Promise<T>,
): Promise<T> {
  const before = pending.get(key) ?? Promise.resolve();
  const result = before.then(action);
  const done = result.then(
    () => undefined,
    () => undefined,
  );
  pending.set(key, done);
  try {
    return await result;
  } finally {
    if (pending.get(key) === done) {
      pending.delete(key);
    }
  }
}
