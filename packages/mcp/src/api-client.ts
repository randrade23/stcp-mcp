/** Minimal HTTP client for the stcp-mcp API. The MCP server holds no STCP logic of its own. */

type Query = Record<string, string | number | boolean | string[] | undefined>;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export class ApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token?: string,
    private readonly fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch,
  ) {}

  /** Whether the API container answers its own /healthz (local: it never touches the operator's service). */
  async ping(timeoutMs = 2_000): Promise<void> {
    const res = await this.fetchImpl(this.baseUrl.replace(/\/$/, "") + "/healthz", { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`API /healthz answered ${res.status}`);
  }

  get<T>(path: string, query?: Query): Promise<T> {
    return this.request<T>(withQuery(path, query));
  }

  private async request<T>(path: string): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let res: Response;
    try {
      res = await this.fetchImpl(this.baseUrl.replace(/\/$/, "") + path, { headers, signal: AbortSignal.timeout(60_000) });
    } catch (err) {
      throw new ApiError(0, "API_UNREACHABLE", `Could not reach the stcp-mcp API at ${this.baseUrl}: ${String(err)}`);
    }
    if (!res.ok) {
      const payload = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string; details?: unknown } };
      throw new ApiError(res.status, payload.error?.code ?? "HTTP_" + res.status, payload.error?.message ?? res.statusText, payload.error?.details);
    }
    return (await res.json()) as T;
  }
}

function withQuery(path: string, query?: Query): string {
  if (!query) return path;
  const qs = new URLSearchParams();
  // An array repeats the parameter.
  for (const [k, v] of Object.entries(query)) for (const one of Array.isArray(v) ? v : [v]) if (one !== undefined && one !== "") qs.append(k, String(one));
  const s = qs.toString();
  return s ? `${path}?${s}` : path;
}
