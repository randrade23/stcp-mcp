import { describe, expect, it } from "vitest";
import { portalZips } from "../src/services/feed/discovery.js";
import { safeGet } from "../src/services/feed/http.js";
import { ckan, fakeSources, PORTAL } from "./helpers.js";

const domains = ["cm-porto.pt"];

describe("portalZips", () => {
  it("orders by the date in the name and skips other formats, hosts and tiny files", () => {
    const json = JSON.parse(
      ckan(
        [`${PORTAL}/old`, "GTFS STCP - Actualizado 07-2022", "GTFS"],
        [`${PORTAL}/new`, "GTFS STCP 16-12-2026 Mais Recente"],
        [`${PORTAL}/mid`, "GTFS STCP 17-07-2026"],
        [`${PORTAL}/tiny`, "GTFS STCP 30-12-2026", "ZIP", 219_677],
        ["https://dadosabertos.cm-porto.pt/x.pdf", "Notas - Mais Recente", "PDF"],
        ["https://example.com/x.zip", "GTFS 01-12-2026"],
        ["http://dadosabertos.cm-porto.pt/plain.zip", "GTFS 01-12-2026"],
      ),
    );
    expect(portalZips(json, domains)).toEqual([`${PORTAL}/new`, `${PORTAL}/mid`, `${PORTAL}/old`]);
  });
  it("fails when the package or a usable file is gone", () => {
    expect(() => portalZips({ success: false }, domains)).toThrow(/no longer lists/);
    expect(() => portalZips(JSON.parse(ckan()), domains)).toThrow(/no usable GTFS/);
  });
});

describe("safeGet", () => {
  const get = (routes: Parameters<typeof fakeSources>[0], extra = {}) => {
    const fake = fakeSources(routes);
    return safeGet("https://dadosabertos.cm-porto.pt/a", { fetchImpl: fake.fetch, domains, maxBytes: 10, timeoutMs: 1000, ...extra }).then((r) => ({ r, fake }));
  };

  it("follows redirects on the same domain only", async () => {
    const { r, fake } = await get({ "https://dadosabertos.cm-porto.pt/a": { redirect: "/b" }, "https://dadosabertos.cm-porto.pt/b": "ok" });
    expect(r).toMatchObject({ notModified: false });
    expect(fake.requests[0]!.headers["user-agent"]).toMatch(/^stcp-mcp/);
    await expect(get({ "https://dadosabertos.cm-porto.pt/a": { redirect: "https://example.com/b" } })).rejects.toThrow(/not allowed/);
    await expect(get({ "https://dadosabertos.cm-porto.pt/a": { redirect: "http://dadosabertos.cm-porto.pt/b" } })).rejects.toThrow(/not allowed/);
    await expect(get({ "https://dadosabertos.cm-porto.pt/a": { redirect: "/a" } })).rejects.toThrow(/too many times/);
  });
  it("caps the download size and reports failures without the URL", async () => {
    await expect(get({ "https://dadosabertos.cm-porto.pt/a": "x".repeat(11) })).rejects.toThrow(/larger than allowed/);
    await expect(get({ "https://dadosabertos.cm-porto.pt/a": 500 })).rejects.toMatchObject({ name: "UpstreamError", upstreamStatus: 500 });
    await expect(get({ "https://dadosabertos.cm-porto.pt/a": new TypeError("fetch failed https://secret") })).rejects.toThrow("A data source could not be reached.");
  });
  it("lets a timeout stay a timeout", async () => {
    const err = Object.assign(new Error("t"), { name: "TimeoutError" });
    await expect(get({ "https://dadosabertos.cm-porto.pt/a": err })).rejects.toBe(err);
  });
});
