import { describe, expect, it, vi } from "vitest";
import { alertRoutes } from "../src/routes/alerts.js";
import { AlertService, currentNotices, type Notice, parseAlertsPage, parseDateText } from "../src/services/alerts.js";
import type { FeedStore } from "../src/services/feed/index.js";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const TODAY = "2026-12-22";
const MINUTE = 60_000;

/** Five cards of the real page (2026-12-22), with the class names that matter and its stray whitespace. */
const SAMPLE = `<html><body><select><option value="200">200 - A-B</option></select><div class="list-changes">
<div class="card regular-shadow">
<div class="card-body">
<div class="row">
<div class="col-lg-3 order-lg-3">
<div class="date">A PARTIR 23 DEZEMBRO 2026</div>
</div>
<div class="col-lg order-lg-1">
<span class="list-change-title">ALTERAÇÃO PERCURSO - OBRAS - AV. DR. ANTÓNIO MACEDO - MATOSINHOS</span>
<div class="list-lines">
<div class="line csp-inline-b9b99980273d" >601</div>
</div>
<div class="resume">
</div>
<a href="/pt/viajar/alteracoes-de-servico/alteracao-percurso-obras-av-dr-antonio-macedo-matosinhos" class="view-details">Ver detalhes</a>
</div></div></div></div>
<div class="card regular-shadow">
<div class="card-body">
<div class="row">
<div class="col-lg-3 order-lg-3">
<div class="date">DIAS 22 A 24 DEZEMBRO 2026</div>
</div>
<div class="col-lg order-lg-1">
<span class="list-change-title">ALTERAÇÃO PERCURSO - OBRAS - AV. O COMÉRCIO LEIXÕES - MATOSINHOS</span>
<div class="list-lines">
<div class="line csp-inline-bf298b60ca7f" >507</div>
</div>
<div class="resume">
</div>
<a href="/pt/viajar/alteracoes-de-servico/alteracao-percurso-obras-av-o-comercio-leixoes-matosinhos" class="view-details">Ver detalhes</a>
</div></div></div></div>
<div class="card regular-shadow">
<div class="card-body">
<div class="row">
<div class="col-lg-3 order-lg-3">
<div class="date">DIA 22 DEZEMBRO 2026</div>
</div>
<div class="col-lg order-lg-1">
<span class="list-change-title">ALTERAÇÃO PERCURSO - OBRAS - R. CAMPO ALEGRE - PORTO</span>
<div class="list-lines">
<div class="line csp-inline-81483710ccdf" >200</div>
<div class="line csp-inline-81483710ccdf" >204</div>
<div class="line csp-inline-bf298b60ca7f" >503</div>
<div class="line csp-inline-06a1ac14d36c" >902</div>
<div class="line csp-inline-06a1ac14d36c" >903</div>
<div class="line csp-inline-427acf5a2bba" >1M</div>
<div class="line csp-inline-427acf5a2bba" >12M</div>
</div>
<div class="resume">
</div>
<a href="/pt/viajar/alteracoes-de-servico/alteracao-percurso-obras-r-campo-alegre-porto-1" class="view-details">Ver detalhes</a>
</div></div></div></div>
<div class="card regular-shadow">
<div class="card-body">
<div class="row">
<div class="col-lg-3 order-lg-3">
<div class="date">A PARTIR 16 SETEMBRO 2026</div>
</div>
<div class="col-lg order-lg-1">
<span class="list-change-title">RETORNO AO PERCURSO NORMAL - BOAVISTA - PORTO</span>
<div class="list-lines">
<div class="line csp-inline-81483710ccdf" >204</div>
<div class="line csp-inline-81483710ccdf" >209</div>
<div class="line csp-inline-81483710ccdf" >403</div>
<div class="line csp-inline-bf298b60ca7f" >508</div>
</div>
<div class="resume">
</div>
<a href="/pt/viajar/alteracoes-de-servico/retorno-ao-percurso-normal-boavista-porto" class="view-details">Ver detalhes</a>
</div></div></div></div>
<div class="card regular-shadow">
<div class="card-body">
<div class="row">
<div class="col-lg-3 order-lg-3">
<div class="date">A PARTIR 3 JUNHO</div>
</div>
<div class="col-lg order-lg-1">
<span class="list-change-title">PARAGEM DESATIVADA - OBRAS - VIA DO CASTELO DO QUEIJO - PORTO	</span>
<div class="list-lines">
<div class="line csp-inline-81483710ccdf" >205</div>
<div class="line csp-inline-bf298b60ca7f" >500</div>
<div class="line csp-inline-bf298b60ca7f" >502</div>
<div class="line csp-inline-427acf5a2bba" >1M</div>
</div>
<div class="resume">
</div>
<a href="/pt/viajar/alteracoes-de-servico/paragem-desativada-obras-via-do-castelo-do-queijo-porto-1" class="view-details">Ver detalhes</a>
</div></div></div></div>
</div></body></html>`;

/** Only what the service asks of a timetable. */
const timetable = {
  lines: ["200", "204", "500", "507", "601", "ZC"].map((id) => ({ id })),
  line: (id: string) => timetable.lines.find((l) => l.id === id.toUpperCase() || (id === "107" && l.id === "ZC")),
  stop: (id: string) => (id.toUpperCase() === "AAL1" ? { id: "AAL1", name: "ALIADOS" } : undefined),
  callsAt: () => [{ trip: { lineId: "601" } }],
};
const current = vi.fn(async () => ({ timetable }));
const feeds = { current } as unknown as FeedStore;

const html = (body: string, headers: Record<string, string> = {}) => new Response(body, { headers });
function service(answer: () => Response | Promise<Response> = () => html(SAMPLE, { etag: '"v1"' })) {
  const clock = { now: NOW };
  const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => answer());
  return { clock, fetchImpl, alerts: new AlertService(feeds, { fetchImpl: fetchImpl as unknown as typeof fetch, now: () => clock.now }) };
}

describe("date lines", () => {
  it.each<[string, string | null, string | null]>([
    ["A PARTIR 23 DEZEMBRO 2026", "2026-12-23", null],
    ["A PARTIR DE 12 DE MARÇO 2026", "2026-03-12", null],
    ["A PARTIR 20 OUTUBRO, 2026", "2026-10-20", null],
    ["DESDE 5 DEZEMBRO 2024", "2024-12-05", null],
    ["DIA 22 DEZEMBRO 2026", "2026-12-22", "2026-12-22"],
    ["DIAS 22 A 24 DEZEMBRO 2026", "2026-12-22", "2026-12-24"],
    ["DIAS 22 E 23 DEZEMBRO", "2026-12-22", "2026-12-23"],
    ["DIAS 30 NOVEMBRO A 2 DEZEMBRO 2026", "2026-11-30", "2026-12-02"],
    ["DIAS 30 DEZEMBRO A 2 JANEIRO 2027", "2026-12-30", "2027-01-02"],
    ["DIAS 30 DEZEMBRO 2026 A 2 JANEIRO 2027", "2026-12-30", "2027-01-02"],
    ["DE 1 A 3 DEZEMBRO", "2026-12-01", "2026-12-03"],
    ["A PARTIR 9 JANEIRO", "2027-01-09", null],
    ["DIA 31 ABRIL 2026", null, null],
    ["DIAS 24 A 22 DEZEMBRO 2026", null, null],
    ["DURANTE O NATAL", null, null],
    ["DIAS 5, 12 E 19 DEZEMBRO", null, null],
  ])("%s", (text, start, end) => {
    expect(parseDateText(text, TODAY)).toMatchObject({ start, end });
  });

  it("a missing year is the one nearest to the neighbouring notice, and says it was assumed", () => {
    expect(parseDateText("A PARTIR 3 JUNHO", "2026-06-03")).toEqual({ start: "2026-06-03", end: null, yearAssumed: true });
    expect(parseDateText("A PARTIR DE 22 DEZEMBRO", "2026-01-02").start).toBe("2025-12-22");
  });
});

describe("the page", () => {
  it("reads the cards of the real page", () => {
    const all = parseAlertsPage(SAMPLE, TODAY)!;
    expect(all.map((n) => [n.dateText, n.start, n.end])).toEqual([
      ["A PARTIR 23 DEZEMBRO 2026", "2026-12-23", null],
      ["DIAS 22 A 24 DEZEMBRO 2026", "2026-12-22", "2026-12-24"],
      ["DIA 22 DEZEMBRO 2026", "2026-12-22", "2026-12-22"],
      ["A PARTIR 16 SETEMBRO 2026", "2026-09-16", null],
      ["A PARTIR 3 JUNHO", "2026-06-03", null],
    ]);
    expect(all[2]).toMatchObject({
      title: "ALTERAÇÃO PERCURSO - OBRAS - R. CAMPO ALEGRE - PORTO",
      lines: ["200", "204", "503", "902", "903", "1M", "12M"],
      url: "https://stcp.pt/pt/viajar/alteracoes-de-servico/alteracao-percurso-obras-r-campo-alegre-porto-1",
    });
    expect(all[4]!.title).toBe("PARAGEM DESATIVADA - OBRAS - VIA DO CASTELO DO QUEIJO - PORTO");
  });

  it("is null when it is not the page we know", () => {
    expect(parseAlertsPage("<html><h1>Manutenção</h1></html>", TODAY)).toBeNull();
  });

  const card = (title: string, href = "/pt/x", extra = "") =>
    `<div class="date">DIA 22 DEZEMBRO 2026</div><span class="list-change-title">${title}</span>${extra}<a href="${href}" class="view-details">Ver</a>`;

  it("keeps only https stcp.pt links, never the disallowed /api", () => {
    for (const href of ["https://evil.example/x", "http://stcp.pt/x", "javascript:alert(1)", "//evil.example/x", "https://stcp.pt.evil.example/", "https://u:p@stcp.pt/x", "/api/alerts"]) {
      expect(parseAlertsPage(card("T", href), TODAY)![0]!.url, href).toBeNull();
    }
    expect(parseAlertsPage(card("T", "https://www.stcp.pt/pt/x"), TODAY)![0]!.url).toBe("https://www.stcp.pt/pt/x");
  });

  it("gives plain, capped text: no markup, control or bidirectional characters", () => {
    const [n] = parseAlertsPage(card(`<b>A</b> &amp; B&#x202E;\u0000 &lt;script&gt; ${"x".repeat(1000)}`, "/pt/x", `<!-- <div class="line">999</div> --><script><div class="line">998</div></script>`), TODAY)!;
    expect(n!.title.startsWith("A & B <script> xxx")).toBe(true);
    expect([...n!.title]).toHaveLength(200);
    expect(n!.lines).toEqual([]);
  });

  it("stays linear on hostile markup", () => {
    const hostile = [
      "<div ".repeat(200_000),
      '<div class="date"'.repeat(60_000),
      `<div class="date">`.repeat(50_000),
      card("T") + '<div class="line" '.repeat(100_000) + "<a ".repeat(100_000),
      "<!--".repeat(200_000),
      card("<".repeat(500_000)),
    ];
    const started = performance.now();
    for (const h of hostile) parseAlertsPage(h, TODAY);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe("what is still in force", () => {
  const n = (title: string, start: string | null, end: string | null = null, lines = ["200"]): Notice => ({
    dateText: "", title, lines, url: null, start, end, yearAssumed: false,
  });
  const change = n("ALTERAÇÃO DE PERCURSO - OBRAS - R. DE SOUSA DIAS - PORTO", "2026-04-28");
  const back = (title: string, start = "2026-10-20", lines = ["200", "204"]) => n(title, start, null, lines);
  const has = (all: Notice[]) => currentNotices(all, TODAY).current.includes(change);

  it("drops finished days and keeps open-ended and upcoming ones", () => {
    const all = [n("A", "2027-01-05"), n("B", "2026-12-21", "2026-12-21"), n("C", "2026-12-20", "2026-12-22"), n("D", "2025-01-01"), n("E", null)];
    const { current, past } = currentNotices(all, TODAY);
    expect(current.map((x) => x.title)).toEqual(["A", "C", "D", "E"]);
    expect(past).toBe(1);
  });

  it("ends a change only on a clear return to normal", () => {
    expect(has([back("NORMALIZAÇÃO DE PERCURSO - R. SOUSA DIAS - PORTO"), change])).toBe(false);
    expect(has([back("RETORNO AO PERCURSO NORMAL - R. SOUSA DIAS - PORTO"), change])).toBe(false);
    // Another street, another town, another kind of change, not all its lines, earlier, or not yet.
    expect(has([back("NORMALIZAÇÃO DE PERCURSO - R. FORMOSA - PORTO"), change])).toBe(true);
    expect(has([back("NORMALIZAÇÃO DE PERCURSO - R. SOUSA DIAS - MAIA"), change])).toBe(true);
    expect(has([back("NORMALIZAÇÃO PARAGEM - R. SOUSA DIAS - PORTO"), change])).toBe(true);
    expect(has([back("NORMALIZAÇÃO DE PERCURSO - R. SOUSA DIAS - PORTO", "2026-10-20", ["204"]), change])).toBe(true);
    expect(has([back("NORMALIZAÇÃO DE PERCURSO - R. SOUSA DIAS - PORTO", "2026-04-01"), change])).toBe(true);
    expect(has([back("NORMALIZAÇÃO DE PERCURSO - R. SOUSA DIAS - PORTO", "2027-01-05"), change])).toBe(true);
  });
});

describe("the service", () => {
  it("answers in unir's alert shape, newest first, with what was left out", async () => {
    const { alerts, fetchImpl } = service();
    const out = await alerts.list({ now: NOW, limit: 2 });
    expect(out.alerts.map((a) => a.dateText)).toEqual(["A PARTIR 23 DEZEMBRO 2026", "DIAS 22 A 24 DEZEMBRO 2026"]);
    expect(out.omitted).toEqual({ past: 0, overLimit: 3 });
    expect(out.alerts[1]).toMatchObject({
      id: "alteracao-percurso-obras-av-o-comercio-leixoes-matosinhos",
      start: "2026-12-22T00:00:00+00:00",
      end: "2026-12-25T00:00:00+00:00",
      activeNow: true,
      scope: "lines",
      lines: ["507"],
      stops: [],
      cause: "CONSTRUCTION",
      effect: "DETOUR",
      kind: "change",
    });
    expect(out.alerts[0]).toMatchObject({ activeNow: false, end: null, url: out.alerts[0]!.infoUrl });
    expect(out).not.toHaveProperty("stale");
    expect(current).not.toHaveBeenCalled();
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://stcp.pt/pt/alteracoes-de-servico");
    expect(JSON.stringify(init?.headers)).not.toContain("@");
    // Past notices are counted.
    expect((await alerts.list({ now: Date.parse("2026-12-25T12:00:00Z") })).omitted).toEqual({ past: 2, overLimit: 0 });
  });

  it("filters by line (number or route id) and by the lines at a stop", async () => {
    const { alerts } = service();
    const byLine = await alerts.list({ line: "200", now: NOW });
    expect(byLine.alerts.map((a) => a.dateText)).toEqual(["DIA 22 DEZEMBRO 2026"]);
    expect(byLine.alerts[0]!.unresolved).toEqual(["503", "902", "903", "1M", "12M"]);
    expect((await alerts.list({ line: "107", now: NOW }))).toMatchObject({ line: "ZC", alerts: [] });
    const byStop = await alerts.list({ stop: "aal1", now: NOW });
    expect(byStop).toMatchObject({ stop: { stopId: "AAL1", name: "ALIADOS" } });
    expect(byStop.alerts.map((a) => a.lines)).toEqual([["601"]]);
    await expect(alerts.list({ line: "999", now: NOW })).rejects.toMatchObject({ code: "LINE_NOT_FOUND" });
    await expect(alerts.list({ stop: "nope", now: NOW })).rejects.toMatchObject({ code: "STOP_NOT_FOUND" });
  });

  it("asks at most every 15 minutes, one request at a time, and conditionally", async () => {
    let n = 0;
    const { alerts, clock, fetchImpl } = service(() => (++n === 1 ? html(SAMPLE, { etag: '"v1"' }) : new Response(null, { status: 304 })));
    await Promise.all([alerts.list({ now: NOW }), alerts.list({ now: NOW })]);
    clock.now += 14 * MINUTE;
    await alerts.list({ now: NOW });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    clock.now += 2 * MINUTE;
    const out = await alerts.list({ now: NOW });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1]![1]?.headers).toMatchObject({ "if-none-match": '"v1"' });
    expect(out.alerts).toHaveLength(5);
    expect(out).not.toHaveProperty("stale");
  });

  it("serves a marked stale copy for up to 24 h when the site fails, then an error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let up = true;
    const { alerts, clock, fetchImpl } = service(() => (up ? html(SAMPLE) : new Response("no", { status: 500 })));
    await alerts.list({ now: NOW });
    up = false;
    clock.now += 60 * MINUTE;
    expect(await alerts.list({ now: NOW })).toMatchObject({ stale: true, checkedAt: "2026-12-22T12:00:00+00:00" });
    await alerts.list({ now: NOW });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    clock.now += 24 * 60 * MINUTE;
    await expect(alerts.list({ now: NOW })).rejects.toMatchObject({ status: 503, code: "ALERTS_UNAVAILABLE" });
    vi.restoreAllMocks();
  });

  it("an unreadable page or an oversized one is an error, never an empty list", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const body of ["<html>nothing</html>", "x".repeat(3 * 1024 * 1024)]) {
      await expect(service(() => html(body)).alerts.list({ now: NOW })).rejects.toMatchObject({ code: "ALERTS_UNAVAILABLE" });
    }
    vi.restoreAllMocks();
  });

  it("has a route", async () => {
    const { alerts } = service();
    const app = alertRoutes({ feeds, now: () => NOW } as never, alerts);
    const res = await app.request("/alerts?limit=1");
    expect(((await res.json()) as { alerts: unknown[] }).alerts).toHaveLength(1);
    expect((await app.request("/alerts?limit=0")).status).toBe(400);
  });
});
