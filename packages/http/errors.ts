/**
 * ====================================================================================================
 * SHARED — error types.
 * WHAT:   HttpError                  -> an error that is safe to show the client (status + code + message)
 *         DependencyUnavailableError -> database problem; client sees only 503, details stay in server logs
 *         withDb(fn)                 -> wraps any DB call so a DB failure becomes DependencyUnavailableError
 * USED BY: all routes and services.   NEXT: packages/http/common.ts errorHandler turns these into responses.
 * ====================================================================================================
 */
/** An error whose code and message are safe to show to the client. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** A storage failure. The cause is logged server-side but never returned to the client. */
export class DependencyUnavailableError extends Error {
  constructor(override readonly cause: unknown) {
    super("dependency unavailable");
  }
}

export async function withDb<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new DependencyUnavailableError(err);
  }
}

export const unauthorized = () => new HttpError(401, "unauthorized", "Authentication required.");
export const forbidden = () => new HttpError(403, "forbidden", "Request not allowed.");
