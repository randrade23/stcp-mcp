/** Which files the open-data portal offers. It is STCP's only source. */
import { UpstreamError } from "../../lib/errors.js";
import { cmp } from "../../lib/text.js";
import { isAllowedUrl } from "./http.js";

export const DEFAULT_CKAN_URL = "https://dadosabertos.cm-porto.pt";
export const CKAN_PACKAGE = "horarios-paragens-e-rotas-stcp";
/** Real feeds are 3 MB and up; the portal also holds a 0.2 MB upload that is not one. */
const MIN_DECLARED_BYTES = 500_000;

/**
 * The portal's GTFS zips from a `package_show` answer, newest first. "Newest" is the date in the resource name
 * ("... 16-12-2026" or "07-2022"), then CKAN's last_modified (which alone is useless: old files were uploaded
 * together), then the URL.
 */
export function portalZips(json: unknown, domains: readonly string[]): string[] {
  const pkg = (json as { result?: { resources?: unknown } } | null)?.result;
  if (!pkg || !Array.isArray(pkg.resources)) throw new UpstreamError("The open-data portal no longer lists the STCP timetable.");
  const zips: { url: string; date: string; modified: string }[] = [];
  for (const r of pkg.resources as ({ url?: unknown; name?: unknown; format?: unknown; size?: unknown; last_modified?: unknown } | null)[]) {
    if (typeof r?.url !== "string" || !/^(zip|gtfs)$/i.test(String(r.format))) continue;
    if (typeof r.size === "number" && r.size > 0 && r.size < MIN_DECLARED_BYTES) continue;
    let url: URL;
    try {
      url = new URL(r.url);
    } catch {
      continue;
    }
    if (!isAllowedUrl(url, domains)) continue;
    const m = /(?:(\d{2})-)?(\d{2})-(20\d{2})/.exec(String(r.name ?? ""));
    zips.push({ url: url.href, date: m ? `${m[3]}-${m[2]}-${m[1] ?? "00"}` : "", modified: String(r.last_modified ?? "") });
  }
  if (!zips.length) throw new UpstreamError("The open-data portal has no usable GTFS file.");
  return zips.sort((a, b) => cmp(b.date, a.date) || cmp(b.modified, a.modified) || cmp(a.url, b.url)).map((z) => z.url);
}
