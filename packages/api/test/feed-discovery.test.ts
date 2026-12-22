import { describe, expect, it } from "vitest";
import { findGtfsLink, portalZips } from "../src/services/feed/discovery.js";
import { safeGet } from "../src/services/feed/http.js";
import { ckan, fakeSources, OPERATOR_PAGE, OPERATOR_ZIP, page, PAGE_URL, PORTAL } from "./helpers.js";

const domains = ["metrodoporto.pt"];
const find = (html: string) => findGtfsLink(html, PAGE_URL, domains);

describe("findGtfsLink", () => {
  it("finds the zip by label and resolves it against the page", () => {
    expect(find(OPERATOR_PAGE)).toBe(OPERATOR_ZIP);
    expect(find(page(["ficheiro.zip?v=2&amp;x=1", "GTFS"]))).toBe("https://www.metrodoporto.pt/pages/ficheiro.zip?v=2&x=1");
  });
  it("finds it by file name when the label says nothing, on a subdomain too", () => {
    expect(find(page(["https://files.metrodoporto.pt/google_transit.zip", "Horários"]))).toBe("https://files.metrodoporto.pt/google_transit.zip");
  });
  it("counts one link listed twice once, and prefers the one matching label and name", () => {
    expect(find(page(["/google_transit.zip", "GTFS"], ["/google_transit.zip", "GTFS"]))).toBe("https://www.metrodoporto.pt/google_transit.zip");
    expect(find(page(["/antigo/google_transit.zip", "Arquivo"], ["/novo/gtfs.zip", "GTFS Horários"]))).toBe("https://www.metrodoporto.pt/novo/gtfs.zip");
  });
  it("fails rather than guess between several, or with none", () => {
    expect(() => find(page(["/a/gtfs.zip", "GTFS 2026"], ["/b/gtfs.zip", "GTFS 2027"]))).toThrow(/cannot be told apart/);
    expect(() => find(page(["/mapa.zip", "Mapa"], ["/gtfs.pdf", "GTFS"]))).toThrow(/No GTFS link/);
  });
  it.each([
    "http://www.metrodoporto.pt/gtfs.zip",
    "https://metrodoporto.pt.example.com/gtfs.zip",
    "https://evilmetrodoporto.pt/gtfs.zip",
    "https://user@www.metrodoporto.pt/gtfs.zip",
    "//example.com/gtfs.zip",
  ])("rejects %s", (href) => {
    expect(() => find(page([href, "GTFS"]))).toThrow(/No GTFS link/);
  });
});

describe("portalZips", () => {
  it("orders by the date in the name and skips other formats and hosts", () => {
    const json = JSON.parse(
      ckan(
        [`${PORTAL}/old`, "GTFS STCP 07-2022", "GTFS"],
        [`${PORTAL}/new`, "GTFS STCP 07-09-2026"],
        [`${PORTAL}/mid`, "GTFS STCP 17-07-2026"],
        ["https://www.metrodoporto.pt/pages/337", "Fonte - Mais Recente", ""],
        ["https://example.com/x.zip", "GTFS 01-12-2026"],
      ),
    );
    expect(portalZips(json, ["cm-porto.pt"])).toEqual([`${PORTAL}/new`, `${PORTAL}/mid`, `${PORTAL}/old`]);
  });
  it("fails when the package or a usable file is gone", () => {
    expect(() => portalZips({ result: { results: [] } }, ["cm-porto.pt"])).toThrow(/no longer lists/);
    expect(() => portalZips(JSON.parse(ckan()), ["cm-porto.pt"])).toThrow(/no usable GTFS/);
  });
});

describe("safeGet", () => {
  const get = (routes: Parameters<typeof fakeSources>[0], extra = {}) => {
    const fake = fakeSources(routes);
    return safeGet("https://www.metrodoporto.pt/a", { fetchImpl: fake.fetch, domains, maxBytes: 10, timeoutMs: 1000, ...extra }).then((r) => ({ r, fake }));
  };

  it("follows redirects on the same domain only", async () => {
    const { r, fake } = await get({ "https://www.metrodoporto.pt/a": { redirect: "/b" }, "https://www.metrodoporto.pt/b": "ok" });
    expect(r).toMatchObject({ notModified: false });
    expect(fake.requests[0]!.headers["user-agent"]).toMatch(/^stcp-mcp/);
    await expect(get({ "https://www.metrodoporto.pt/a": { redirect: "https://example.com/b" } })).rejects.toThrow(/not allowed/);
    await expect(get({ "https://www.metrodoporto.pt/a": { redirect: "http://www.metrodoporto.pt/b" } })).rejects.toThrow(/not allowed/);
    await expect(get({ "https://www.metrodoporto.pt/a": { redirect: "/a" } })).rejects.toThrow(/too many times/);
  });
  it("caps the download size and reports failures without the URL", async () => {
    await expect(get({ "https://www.metrodoporto.pt/a": "x".repeat(11) })).rejects.toThrow(/larger than allowed/);
    await expect(get({ "https://www.metrodoporto.pt/a": 500 })).rejects.toMatchObject({ name: "UpstreamError", upstreamStatus: 500 });
    await expect(get({ "https://www.metrodoporto.pt/a": new TypeError("fetch failed https://secret") })).rejects.toThrow("A data source could not be reached.");
  });
  it("lets a timeout stay a timeout", async () => {
    const err = Object.assign(new Error("t"), { name: "TimeoutError" });
    await expect(get({ "https://www.metrodoporto.pt/a": err })).rejects.toBe(err);
  });
});
