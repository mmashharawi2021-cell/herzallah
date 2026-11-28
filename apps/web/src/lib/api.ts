/** Thin fetch client for the local Fastify API. In Electron (file://) it talks to 127.0.0.1 directly. */
const BASE = typeof location !== 'undefined' && location.protocol === 'file:' ? 'http://127.0.0.1:4317' : '';
const TOKEN_KEY = 'herzallah.token';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly actions: string[] = [],
  ) {
    super(message);
  }
}

let token: string | null = (() => {
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
})();

export function setToken(t: string | null) {
  token = t;
  try {
    if (t) sessionStorage.setItem(TOKEN_KEY, t);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable — token stays in memory */
  }
}

export function hasToken() {
  return !!token;
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: {
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'network', 'تعذر الاتصال بالخادم المحلي');
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const e = data?.error ?? {};
    if (res.status === 401) {
      setToken(null);
      onUnauthorized();
    }
    throw new ApiError(res.status, e.code ?? 'unknown', e.message ?? 'حدث خطأ', e.actions ?? []);
  }
  return data as T;
}
