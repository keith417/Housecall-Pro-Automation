// Minimal Housecall Pro public API client (https://docs.housecallpro.com).
// Auth: "Authorization: Token <api key>" with a company API key.

export const HCP_BASE_URL = 'https://api.housecallpro.com';

export type Query = Record<string, string | number | boolean | string[] | undefined | null>;

export class HcpError extends Error {
  constructor(
    public status: number,
    public body: string,
    public path: string,
  ) {
    super(`Housecall Pro API ${status} on ${path}: ${body.slice(0, 2000)}`);
  }
}

export class HcpClient {
  constructor(private apiKey: string) {}

  private buildUrl(path: string, query?: Query): string {
    const url = new URL(path.startsWith('/') ? path : `/${path}`, HCP_BASE_URL);
    if (url.origin !== HCP_BASE_URL) throw new Error('Refusing to call a host other than api.housecallpro.com');
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === '') continue;
      if (Array.isArray(value)) {
        // Rails-style array params: key[]=a&key[]=b
        for (const v of value) url.searchParams.append(`${key}[]`, String(v));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  async request<T = unknown>(method: string, path: string, opts: { query?: Query; body?: unknown } = {}): Promise<T> {
    const url = this.buildUrl(path, opts.query);
    const headers: Record<string, string> = {
      Authorization: `Token ${this.apiKey}`,
      Accept: 'application/json',
    };
    let body: string | FormData | undefined;
    if (opts.body instanceof FormData) {
      body = opts.body; // fetch sets the multipart Content-Type with its boundary
    } else if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    const res = await fetch(url, { method, headers, body });
    const text = await res.text();
    if (!res.ok) throw new HcpError(res.status, text, `${method} ${new URL(url).pathname}`);
    if (!text) return { ok: true, status: res.status } as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  get<T = unknown>(path: string, query?: Query) {
    return this.request<T>('GET', path, { query });
  }
  post<T = unknown>(path: string, body?: unknown) {
    return this.request<T>('POST', path, { body });
  }
  put<T = unknown>(path: string, body?: unknown) {
    return this.request<T>('PUT', path, { body });
  }
  delete<T = unknown>(path: string) {
    return this.request<T>('DELETE', path);
  }
}

/** Drop undefined values (and empty objects) so we never send fields the caller didn't set. */
export function compact<T>(value: T): T {
  if (Array.isArray(value)) return value.map(compact) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      const c = compact(v);
      if (c && typeof c === 'object' && !Array.isArray(c) && Object.keys(c).length === 0) continue;
      out[k] = c;
    }
    return out as T;
  }
  return value;
}
