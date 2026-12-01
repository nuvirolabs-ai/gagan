import type { SessionStore, SessionTokens } from "./sessionStore";

export type SessionRequestOptions = RequestInit & { timeoutMs?: number };

interface SessionFetchOptions {
  baseUrl: string;
  refreshPath: string;
  store: SessionStore;
  fetcher?: typeof fetch;
  onUnauthorized?: () => void;
}

export class SessionFetchError extends Error {
  constructor(public readonly status: number, public readonly body: any) {
    super(typeof body.error === "string" ? body.error : `Request failed with status ${status}`);
  }
}

/**
 * True only when the server itself refused the session. A dropped connection,
 * a DNS failure or a 5xx outage is not an authentication failure — a field app
 * must not sign a salesperson out because they walked into a basement.
 */
export function isAuthenticationFailure(error: unknown): boolean {
  return error instanceof SessionFetchError && (error.status === 401 || error.status === 403);
}

export function createSessionFetch(options: SessionFetchOptions) {
  const fetcher = options.fetcher ?? fetch;
  let refreshPromise: Promise<SessionTokens> | null = null;
  const readBody = (response: Response) => response.json().catch(() => ({}));

  async function refresh() {
    if (!refreshPromise) {
      refreshPromise = (async () => {
        const current = await options.store.load();
        if (!current) throw new SessionFetchError(401, { error: "session_required" });
        const response = await fetcher(`${options.baseUrl}${options.refreshPath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refreshToken: current.refreshToken }),
        });
        const body = await readBody(response);
        if (!response.ok || typeof body.accessToken !== "string" || typeof body.refreshToken !== "string") {
          throw new SessionFetchError(response.status, body);
        }
        const next = { accessToken: body.accessToken, refreshToken: body.refreshToken };
        await options.store.save(next);
        return next;
      })().finally(() => { refreshPromise = null; });
    }
    return refreshPromise;
  }

  async function request(path: string, requestOptions: SessionRequestOptions = {}, auth = true, allowRefresh = true): Promise<any> {
    const { timeoutMs = 20_000, ...fetchOptions } = requestOptions;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(requestOptions.headers as Record<string, string> | undefined),
    };
    if (auth) {
      const current = await options.store.load();
      if (current) headers.Authorization = `Bearer ${current.accessToken}`;
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetcher(`${options.baseUrl}${path}`, {
        ...fetchOptions,
        headers,
        signal: requestOptions.signal ?? controller.signal,
      });
    } catch (err: any) {
      if (err?.name === "AbortError") {
        throw new SessionFetchError(504, { error: "Server response timed out. Please check your internet connection and try again." });
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }
    const body = await readBody(response);
    if (response.status === 401 && auth && allowRefresh) {
      try {
        await refresh();
        return request(path, requestOptions, true, false);
      } catch (error) {
        // An expired access token plus a temporary refresh outage is not a
        // revoked login. Preserve the refresh credential for the next attempt.
        if (isAuthenticationFailure(error)) {
          await options.store.clear();
          options.onUnauthorized?.();
        }
        throw error;
      }
    }
    if (!response.ok) throw new SessionFetchError(response.status, body);
    return body;
  }

  return request;
}
