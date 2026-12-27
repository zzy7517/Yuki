/** A failed fixture lookup should fail at the lookup site, before a test calls into the product. */
export function expectPresent<T>(
  value: T,
  description = "fixture value",
): NonNullable<T> {
  if (value === undefined || value === null) {
    throw new Error(`Expected ${description} to be present`);
  }
  return value;
}
