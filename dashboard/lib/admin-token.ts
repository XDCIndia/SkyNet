/**
 * Client-side admin token persistence (#184).
 *
 * The dashboard's admin pages (alert config, etc.) call protected API routes
 * that now require Authorization. Until a real session/login system exists,
 * the operator pastes an admin token (one of the keys in `API_KEYS`) into the
 * UI and that token is sent on subsequent write requests.
 *
 * Storage: `sessionStorage` so the token clears when the tab closes. We
 * deliberately avoid `localStorage` for a credential of this scope.
 */

const TOKEN_KEY = 'skynet.adminToken';

export function getAdminToken(): string | null {
  if (typeof window === 'undefined') return null;
  return window.sessionStorage.getItem(TOKEN_KEY);
}

export function setAdminToken(token: string): void {
  if (typeof window === 'undefined') return;
  if (!token) {
    window.sessionStorage.removeItem(TOKEN_KEY);
    return;
  }
  window.sessionStorage.setItem(TOKEN_KEY, token);
}

export function clearAdminToken(): void {
  if (typeof window === 'undefined') return;
  window.sessionStorage.removeItem(TOKEN_KEY);
}

/**
 * Same shape as `fetch` but injects `Authorization: Bearer <admin-token>` from
 * sessionStorage. Throws `MissingAdminTokenError` if no token is set so the
 * caller can prompt the user instead of getting a silent 401.
 *
 * On 401 the stored token is cleared so the next call will prompt again.
 */
export class MissingAdminTokenError extends Error {
  constructor() {
    super('Admin token required. Set it via the "Admin token" input on this page.');
    this.name = 'MissingAdminTokenError';
  }
}

export async function fetchWithAdminAuth(
  input: RequestInfo | URL,
  init: RequestInit = {}
): Promise<Response> {
  const token = getAdminToken();
  if (!token) {
    throw new MissingAdminTokenError();
  }

  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);

  const res = await fetch(input, { ...init, headers });

  if (res.status === 401) {
    // Token was rejected — clear so the next write prompts for a fresh token.
    clearAdminToken();
  }

  return res;
}
