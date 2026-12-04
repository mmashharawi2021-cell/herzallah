/** Thin fetch client for the local Fastify API. In Electron (file://) it talks to 127.0.0.1 directly. */
const BASE = typeof location !== 'undefined' && location.protocol === 'file:' ? 'http://127.0.0.1:4317' : '';
const TOKEN_KEY = 'herzallah.token';
/** Desktop: the per-launch secret from preload; the local API refuses requests without it. */
const LAUNCH = typeof window !== 'undefined' ? window.electronAPI?.launchToken ?? null : null;
const launchHeader = (): Record<string, string> => (LAUNCH ? { 'x-herzallah-launch': LAUNCH } : {});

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
        ...launchHeader(),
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
    // an operation that needs an open day: the open-day dialog comes back even if it was skipped (SessionGate)
    if (e.code === 'session.none_open' && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('herzallah:session-required'));
    throw new ApiError(res.status, e.code ?? 'unknown', e.message ?? 'حدث خطأ', e.actions ?? []);
  }
  return data as T;
}

/** Downloads a protected file (e.g. Excel) and saves it with the given name. */
export async function downloadFile(path: string, filename: string) {
  const res = await fetch(BASE + path, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...launchHeader() } });
  if (!res.ok) {
    const e = (await res.json().catch(() => null))?.error ?? {};
    throw new ApiError(res.status, e.code ?? 'unknown', e.message ?? 'تعذر التنزيل');
  }
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Reads a local file as base64 (no data: prefix) for JSON upload. */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}
