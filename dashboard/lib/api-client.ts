/**
 * api-client — shared client-side fetch helpers (#160).
 *
 * Panels used to swallow fetch failures in silent `catch` blocks, leaving
 * users with infinite spinners or misleading "no data" placeholders. These
 * helpers classify failures (network / auth / timeout / server) into a
 * user-friendly {@link ApiErrorState} so components can render an error UI
 * with a retry path instead of failing silently.
 */

export interface ApiErrorState {
  /** User-friendly message describing what went wrong. */
  message: string;
  /** Machine-readable category, e.g. 'NETWORK_ERROR'. */
  code?: string;
  /** Whether retrying the request may succeed. */
  retryable?: boolean;
}

/** Error thrown by {@link fetchJson}; carries the classified state. */
export class ApiRequestError extends Error {
  public readonly state: ApiErrorState;

  constructor(state: ApiErrorState) {
    super(state.message);
    this.name = 'ApiRequestError';
    this.state = state;
  }
}

/** Default request timeout (ms) so panels never hang on a stalled request. */
export const DEFAULT_TIMEOUT_MS = 10_000;

/** Map an HTTP response status to a user-friendly error state. */
export function errorStateFromHttpStatus(status: number): ApiErrorState {
  if (status === 401 || status === 403) {
    return {
      message: 'Your session has expired or lacks permission. Please sign in again.',
      code: 'AUTH_ERROR',
      retryable: false,
    };
  }
  if (status === 429) {
    return {
      message: 'Too many requests — please wait a moment and try again.',
      code: 'RATE_LIMITED',
      retryable: true,
    };
  }
  if (status >= 500) {
    return {
      message: `The server encountered an error (HTTP ${status}). Please try again.`,
      code: 'SERVER_ERROR',
      retryable: true,
    };
  }
  return {
    message: `Request failed (HTTP ${status}).`,
    code: 'HTTP_ERROR',
    retryable: status >= 400 && status < 500 ? false : true,
  };
}

/** Classify a thrown value (network failure, timeout, unknown) into an error state. */
export function errorStateFromException(err: unknown): ApiErrorState {
  if (err instanceof ApiRequestError) {
    return err.state;
  }
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return {
      message: 'The request timed out. The server may be busy — please try again.',
      code: 'TIMEOUT',
      retryable: true,
    };
  }
  // Browsers and Node throw a TypeError when the network request itself fails
  // (offline, DNS, CORS, connection refused).
  if (err instanceof TypeError) {
    return {
      message: 'Could not reach the server. Check your connection and try again.',
      code: 'NETWORK_ERROR',
      retryable: true,
    };
  }
  return {
    message: err instanceof Error ? err.message : 'An unknown error occurred.',
    code: 'UNKNOWN_ERROR',
    retryable: true,
  };
}

/**
 * Fetch a JSON endpoint with a timeout and structured error classification.
 * Never resolves on a failed response — throws {@link ApiRequestError} whose
 * `state` can be rendered directly in an error UI.
 */
export async function fetchJson<T = unknown>(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {}
): Promise<T> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, ...rest } = init;

  let res: Response;
  try {
    res = await fetch(url, {
      cache: 'no-store',
      ...rest,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new ApiRequestError(errorStateFromException(err));
  }

  if (!res.ok) {
    throw new ApiRequestError(errorStateFromHttpStatus(res.status));
  }

  try {
    return (await res.json()) as T;
  } catch (err) {
    throw new ApiRequestError(errorStateFromException(err));
  }
}
