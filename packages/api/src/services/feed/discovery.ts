import { UpstreamError } from "../../lib/errors.js";
import { cmp } from "../../lib/text.js";
import { isAllowedUrl } from "./http.js";

export const DEFAULT_PAGE_URL = "https://www.metrodoporto.pt/pages/337";
export const DEFAULT_CKAN_URL = "https://dadosabertos.cm-porto.pt";
export const CKAN_PACKAGE = "horarios-paragens-e-rotas-metro-porto";

const decodeAttr = (s: string) => s.replace(/&amp;/g, "&").replace(/&#38;/g, "&").trim();

/** Far more than any real page has: beyond these a link is cut short or ignored. */
const MAX_LINKS = 5000;
const MAX_ATTRS = 4000;
const MAX_LABEL = 2000;

/**
 * Every `<a …>…</a>` as [attributes, content], in time proportional to the page: each search carries on from where
 * the last one stopped, so tags that are never closed cannot make it rescan.
 */
export function* anchors(html: string, maxInner = MAX_LABEL): Generator<[attrs: string, inner: string]> {
  const open = /<a(?=[\s/>])/gi;
  const close = /<\/a(?=[\s>])/gi;
  for (let n = 0; n < MAX_LINKS && open.exec(html); n++) {
    const from = open.lastIndex;
    const end = html.indexOf(">", from);
    if (end < 0) return;
    close.lastIndex = end + 1;
    const c = close.exec(html);
    if (!c) return;
    yield [html.slice(from, Math.min(end, from + MAX_ATTRS)), html.slice(end + 1, Math.min(c.index, end + 1 + maxInner))];
    open.lastIndex = close.lastIndex;
  }
}

/**
 * Finds the GTFS zip link on the operator's page. A candidate is a link to a ".zip" whose label says GTFS or whose
 * file name looks like one ("gtfs", "google_transit"). If several differ, those matching both win; if that does not
 * leave exactly one, this fails rather than guess.
 */
export function findGtfsLink(html: string, pageUrl: string, domains: readonly string[]): string {
  const found = new Map<string, { label: boolean; name: boolean }>();
  for (const [attrs, inner] of anchors(html)) {
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    if (!href) continue;
    let url: URL;
    try {
      url = new URL(decodeAttr(href[1] ?? href[2] ?? ""), pageUrl);
    } catch {
      continue;
    }
    if (!url.pathname.toLowerCase().endsWith(".zip") || !isAllowedUrl(url, domains)) continue;
    const label = /gtfs/i.test(inner.replace(/<[^<>]*>/g, " "));
    const name = /gtfs|google[_-]?transit/i.test(url.pathname.slice(url.pathname.lastIndexOf("/") + 1));
    if (!label && !name) continue;
    url.hash = "";
    const prev = found.get(url.href);
    found.set(url.href, { label: label || !!prev?.label, name: name || !!prev?.name });
  }
  let links = [...found.keys()];
  if (links.length > 1) links = links.filter((l) => found.get(l)!.label && found.get(l)!.name);
  if (links.length === 1) return links[0]!;
  throw new UpstreamError(
    found.size ? "The operator's page has several GTFS links that cannot be told apart." : "No GTFS link was found on the operator's page.",
  );
}

/**
 * The portal's GTFS zips, newest first. "Newest" is the date in the resource name ("... 07-09-2026" or "07-2022"),
 * then CKAN's last_modified (which alone is useless: old files were uploaded together), then the URL.
 */
export function portalZips(json: unknown, domains: readonly string[]): string[] {
  const results = (json as { result?: { results?: unknown } } | null)?.result?.results;
  const pkg = Array.isArray(results) ? (results as { name?: string; resources?: unknown }[]).find((p) => p.name === CKAN_PACKAGE) : undefined;
  if (!pkg || !Array.isArray(pkg.resources)) throw new UpstreamError("The open-data portal no longer lists the STCP timetable.");
  const zips: { url: string; date: string; modified: string }[] = [];
  for (const r of pkg.resources as { url?: unknown; name?: unknown; format?: unknown; last_modified?: unknown }[]) {
    if (typeof r.url !== "string" || !/^(zip|gtfs)$/i.test(String(r.format))) continue;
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
