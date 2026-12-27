/** An error with a stable code, for a client that translates it (see `ErrorProblem`). */
export class RefusalError extends Error {
  readonly problem: { code: string; params?: Record<string, string | number> };
  constructor(
    code: string,
    message: string,
    params?: Record<string, string | number>,
  ) {
    super(message);
    this.name = "RefusalError";
    this.problem = { code, ...(params === undefined ? {} : { params }) };
  }
}
