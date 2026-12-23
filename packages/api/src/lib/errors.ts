/** Errors our API returns to callers, mapped to HTTP status codes by the app. */
export class AppError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 422 | 502 | 503,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const badRequest = (code: string, msg: string, details?: Record<string, unknown>) => new AppError(400, code, msg, details);
export const notFound = (code: string, msg: string, details?: Record<string, unknown>) => new AppError(404, code, msg, details);
export const conflict = (code: string, msg: string, details?: Record<string, unknown>) => new AppError(409, code, msg, details);

/**
 * A failure talking to a data source (operator website, open-data portal, live positions); the app answers 502.
 * The message reaches the caller, so it must not echo request arguments.
 */
export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly upstreamStatus?: number,
  ) {
    super(message);
    this.name = "UpstreamError";
  }
}
