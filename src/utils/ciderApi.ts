/**
 * Thin client for Cider's local HTTP API (v2).
 *
 * Every response is `{ data, meta? }` on success and `{ error: { code, message } }`
 * on failure; failures are thrown as CiderApiError so callers can branch on `code`.
 */
import {
  APP_IMAGE,
  APP_NAME,
  REQUESTED_SCOPES,
  getApiSettings,
  resolveBaseUrl,
} from './apiConfig';

export class CiderApiError extends Error {
  code: string;
  /** HTTP status, or 0 when no response was received. */
  status: number;
  retryAfterMs?: number;

  constructor(code: string, message: string, status = 0, retryAfterMs?: number) {
    super(message);
    this.name = 'CiderApiError';
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface ApiResult<T> {
  data: T;
  meta?: { offset: number; limit: number; total: number };
}

export interface CallOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /** Defaults to the saved address (or the override). */
  baseUrl?: string;
  /** undefined sends the saved token, null sends none. */
  token?: string | null;
  timeoutMs?: number;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function callApi<T = any>(path: string, options: CallOptions = {}): Promise<ApiResult<T>> {
  const settings = getApiSettings();
  const base = (options.baseUrl ?? resolveBaseUrl(settings)).replace(/\/+$/, '');
  const token = options.token === undefined ? settings.token : options.token;
  const timeoutMs = options.timeoutMs ?? 30_000;

  let url: URL;
  try {
    url = new URL(`${base}/api/v2${path}`);
  } catch {
    throw new CiderApiError('NETWORK', `"${base}" isn't a valid server address.`);
  }
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }

  const headers: Record<string, string> = {};
  if (token) headers.apptoken = token;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  let text: string;
  try {
    response = await fetch(url.toString(), {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
    text = await response.text();
  } catch {
    if (controller.signal.aborted) {
      // The request may well have been processed, so callers treat this as "unknown outcome"
      throw new CiderApiError('TIMEOUT', `Cider didn't answer within ${Math.round(timeoutMs / 1000)} seconds.`);
    }
    throw new CiderApiError('NETWORK', `Couldn't reach Cider at ${base}.`);
  } finally {
    clearTimeout(timer);
  }

  let json: any = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      // handled below
    }
  }

  if (!response.ok) {
    const retryAfter = Number(response.headers.get('Retry-After'));
    throw new CiderApiError(
      json?.error?.code ?? `HTTP_${response.status}`,
      json?.error?.message ?? (response.statusText || `HTTP ${response.status}`),
      response.status,
      retryAfter > 0 ? retryAfter * 1000 : undefined
    );
  }
  if (text && json === null) {
    throw new CiderApiError('BAD_RESPONSE', "Cider's reply wasn't valid JSON.", response.status);
  }
  return { data: json?.data, meta: json?.meta };
}

// ── Retrying ───────────────────────────────────────────────────────────────────

export interface RetryOptions {
  /** Total tries, including the first. */
  attempts: number;
  retryOn: (error: CiderApiError) => boolean;
  baseDelayMs?: number;
  /** Give up instead of waiting longer than this (a long Retry-After, say). */
  maxWaitMs?: number;
}

export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof CiderApiError) || attempt >= options.attempts || !options.retryOn(error)) {
        throw error;
      }
      const wait = error.retryAfterMs ?? (options.baseDelayMs ?? 500) * 3 ** (attempt - 1);
      if (wait > (options.maxWaitMs ?? 30_000)) throw error;
      await sleep(wait);
    }
  }
}

/** Reads that failed in a way a second try can fix. */
export function isTransientRead(error: CiderApiError): boolean {
  if (error.code === 'TIMEOUT' || error.code === 'RPC_TIMEOUT') return true;
  if (error.code === 'AMAPI_ERROR' || error.code.startsWith('HTTP_')) {
    return error.status === 429 || error.status >= 500;
  }
  return false;
}

/** Apple answers 404 for an empty library playlist's tracks, which is a result, not a failure. */
export function isNotFound(error: unknown): boolean {
  return (
    error instanceof CiderApiError &&
    error.code === 'AMAPI_ERROR' &&
    (error.status === 404 || /\b404\b|not found/i.test(error.message))
  );
}

/** A write whose outcome we can't know: it may have gone through. */
export function isAmbiguousWrite(error: unknown): boolean {
  return error instanceof CiderApiError && (error.code === 'RPC_TIMEOUT' || error.code === 'TIMEOUT');
}

// ── Auth ───────────────────────────────────────────────────────────────────────

export interface TokenGrant {
  token: string;
  /** May be fewer than requested if the user unticked some in the dialog. */
  scopes: string[];
}

/**
 * Asks Cider for a token. Cider shows an approval dialog and this call waits
 * (up to two minutes) for the answer.
 */
export async function requestToken(baseUrl?: string, scopes: string[] = REQUESTED_SCOPES): Promise<TokenGrant> {
  const { data } = await callApi<{ token: string; scopes: string[] }>('/auth/request', {
    method: 'POST',
    token: null,
    baseUrl,
    body: { app_name: APP_NAME, app_image: APP_IMAGE, scopes },
    timeoutMs: 150_000,
  });
  if (!data?.token) throw new CiderApiError('BAD_RESPONSE', 'Cider approved the request but sent no token.');
  return { token: data.token, scopes: Array.isArray(data.scopes) ? data.scopes.map(String) : scopes };
}

export interface ClientInfo {
  framework: string;
  platform: string;
  osVersion: string;
  port: number;
  production: boolean;
  version: string;
}

export interface ConnectionReport {
  /** Something answered at the address. */
  reachable: boolean;
  tokenValid: boolean;
  info?: ClientInfo;
  scopes: { library: boolean; queue: boolean };
  /** The library probe failed for a reason other than permissions (e.g. Apple Music is signed out). */
  libraryError?: CiderApiError;
  /** Why the check stopped early, when it did. */
  error?: CiderApiError;
}

/**
 * Checks the address and token, and finds out which scopes the token has by
 * trying one call for each. A scope counts as missing only when Cider says
 * INSUFFICIENT_SCOPE; any other outcome means the permission check passed.
 */
export async function testConnection(baseUrl: string, token: string): Promise<ConnectionReport> {
  const report: ConnectionReport = {
    reachable: false,
    tokenValid: false,
    scopes: { library: false, queue: false },
  };

  try {
    report.info = (await callApi<ClientInfo>('/client/info', { baseUrl, token, timeoutMs: 5000 })).data;
    report.reachable = true;
    report.tokenValid = true;
  } catch (error) {
    if (!(error instanceof CiderApiError)) throw error;
    if (error.code === 'UNAUTHORIZED_APP_TOKEN') {
      report.reachable = true;
      return report;
    }
    report.reachable = error.code !== 'NETWORK' && error.code !== 'TIMEOUT';
    report.error = error;
    return report;
  }

  const probe = async (path: string, query?: CallOptions['query']): Promise<CiderApiError | null> => {
    try {
      await callApi(path, { baseUrl, token, query, timeoutMs: 15_000 });
      return null;
    } catch (error) {
      if (error instanceof CiderApiError) return error;
      throw error;
    }
  };

  const [library, queue] = await Promise.all([
    probe('/library/playlists', { limit: 1 }),
    probe('/queue/position'),
  ]);
  report.scopes.library = library?.code !== 'INSUFFICIENT_SCOPE';
  report.scopes.queue = queue?.code !== 'INSUFFICIENT_SCOPE';
  if (library && library.code !== 'INSUFFICIENT_SCOPE') report.libraryError = library;
  return report;
}

/** A user-facing sentence for an error. */
export function describeApiError(error: unknown): string {
  if (!(error instanceof CiderApiError)) {
    return error instanceof Error ? error.message : String(error);
  }
  const seconds = error.retryAfterMs ? Math.ceil(error.retryAfterMs / 1000) : 0;
  switch (error.code) {
    case 'NETWORK':
      return `${error.message} Check the server address under Overrides.`;
    case 'TIMEOUT':
      return error.message;
    case 'UNAUTHORIZED_APP_TOKEN':
      return 'Cider rejected the saved token. Reconnect, or paste a new one.';
    case 'INSUFFICIENT_SCOPE':
      return 'The token is missing a permission this needs. Reconnect and approve every permission.';
    case 'AUTH_REQUEST_DENIED':
      return 'The request was denied in Cider.';
    case 'AUTH_REQUEST_TIMEOUT':
      return 'Nobody approved the request in Cider within 2 minutes.';
    case 'AUTH_REQUEST_BUSY':
      return 'Cider is already showing another approval dialog. Finish that one, then try again.';
    case 'AUTH_REQUEST_COOLDOWN':
      return `Too many requests in a row. Try again in ${seconds || 5} seconds.`;
    case 'AUTH_REQUEST_BANNED':
      return seconds
        ? `Cider is blocking requests after repeated denials. Try again in ${Math.ceil(seconds / 60)} minutes.`
        : 'Cider is blocking requests for a while after repeated denials. Try again later.';
    case 'RPC_TIMEOUT':
      return "Cider's window didn't respond in time.";
    case 'HTTP_404':
      return "This version of Cider doesn't have the v2 API.";
    default:
      return error.message;
  }
}

// ── Now playing ────────────────────────────────────────────────────────────────

/**
 * The queue item that is playing right now, or null if nothing is.
 * (/playback/now-playing has no song id, but the queue item carries one.)
 */
export async function getCurrentQueueTrack(): Promise<any | null> {
  const { data: position } = await callApi<{ position: number | null; total: number }>('/queue/position', {
    timeoutMs: 5000,
  });
  if (!position || typeof position.position !== 'number' || position.position < 0 || !(position.total > 0)) {
    return null;
  }
  const { data } = await callApi<{ items: { track: any }[] }>('/queue', {
    query: { offset: position.position, limit: 1 },
    timeoutMs: 5000,
  });
  return data?.items?.[0]?.track ?? null;
}
