import { UpstreamError } from "../../lib/errors.js";

/** Generic on purpose: no personal details. */
export const USER_AGENT = "stcp-mcp (unofficial timetable reader)";

/** https only, on one of `domains` or a subdomain of it, with no credentials or odd port. */
export function isAllowedUrl(url: URL, domains: readonly string[]): boolean {
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    domains.some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`))
  );
}

export interface GetOptions {
  fetchImpl: typeof fetch;
  /** Hosts the request and every redirect must stay on. */
  domains: readonly string[];
  maxBytes: number;
  timeoutMs: number;
  etag?: string | null;
  lastModified?: string | null;
}

export type GetResult = { notModified: true } | { notModified: false; body: Uint8Array; etag: string | null; lastModified: string | null };

/** A GET with a timeout, a size cap, host-checked redirects and optional conditional headers. */
export async function safeGet(address: string, o: GetOptions): Promise<GetResult> {
  const signal = AbortSignal.timeout(o.timeoutMs);
  const headers: Record<string, string> = { "user-agent": USER_AGENT };
  if (o.etag) headers["if-none-match"] = o.etag;
  if (o.lastModified) headers["if-modified-since"] = o.lastModified;
  let url = new URL(address);
  try {
    for (let hop = 0; hop < 5; hop++) {
      if (!isAllowedUrl(url, o.domains)) throw new UpstreamError("A data source link points to a host that is not allowed.");
      const res = await o.fetchImpl(url, { headers, redirect: "manual", signal });
      if (res.status === 304) return { notModified: true };
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        await res.body?.cancel();
        url = new URL(res.headers.get("location")!, url);
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new UpstreamError(`A data source answered ${res.status}.`, res.status);
      }
      return { notModified: false, body: await readCapped(res, o.maxBytes), etag: res.headers.get("etag"), lastModified: res.headers.get("last-modified") };
    }
    throw new UpstreamError("A data source redirected too many times.");
  } catch (e) {
    if (e instanceof UpstreamError || (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError"))) throw e;
    throw new UpstreamError("A data source could not be reached.");
  }
}

/** Counts bytes as received (after any content-encoding), whatever Content-Length says. */
async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new UpstreamError("A download is larger than allowed.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
