import type { ApiErrorResponse } from '@bursabrowser/shared';

const CSRF_STORAGE_KEY = 'bb_csrf_token';

let csrfTokenStore: string | null =
  typeof window !== 'undefined' ? window.sessionStorage.getItem(CSRF_STORAGE_KEY) : null;

export function setCsrfToken(token: string | null): void {
  csrfTokenStore = token;
  if (typeof window !== 'undefined') {
    if (token) {
      window.sessionStorage.setItem(CSRF_STORAGE_KEY, token);
    } else {
      window.sessionStorage.removeItem(CSRF_STORAGE_KEY);
    }
  }
}

export function getCsrfToken(): string | null {
  return csrfTokenStore;
}

export class ApiClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly requestId?: string
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

export async function apiRequest<T>(
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && csrfTokenStore) {
    headers.set('X-CSRF-Token', csrfTokenStore);
  }

  const res = await fetch(path, {
    ...init,
    headers,
    credentials: 'include'
  });

  if (!res.ok) {
    let parsed: ApiErrorResponse | null = null;
    try {
      parsed = (await res.json()) as ApiErrorResponse;
    } catch {
      parsed = null;
    }
    throw new ApiClientError(
      res.status,
      parsed?.error?.code ?? 'HTTP_ERROR',
      parsed?.error?.message ?? `Request failed with status ${res.status}`,
      parsed?.error?.requestId
    );
  }

  return (await res.json()) as T;
}

export function formatMalaysiaTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('en-MY', {
      timeZone: 'Asia/Kuala_Lumpur',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}
