/**
 * What riders must know and the timetable feed may not reflect: special service days, strikes, closures. Reviewed by
 * hand. To add one: give the announcement's page as `sourceUrl` and say it in our own words in `text` (never copied,
 * at most 500 characters: transportai cuts longer ones). Then give a `period` for anything that lasts from one moment
 * to another: it shows until it ends and then disappears by itself, with nothing to deploy. Its `uncertain: true` marks
 * the calls inside it as ones that may not happen (`lines` limits that to some lines). Add `rules` only for what the
 * published timetable can contradict.
 */
import type { Notice } from "./notices.js";

/** The lines of Vila Nova de Gaia, whose schools break later. */
const GAIA = ["900", "901", "902", "903", "904", "905", "906", "907"];
/** The night lines announced for the early hours of 25 December. */
const NIGHT = ["1M", "3M", "4M", "5M", "7M", "10M"];
/** Lines whose central terminal or route changes on New Year's Eve. */
const NEW_YEAR = [
  ...["200", "201", "202", "207", "208", "300", "301", "302", "303", "304", "305", "400", "401"],
  ...["500", "501", "502", "507", "600", "601", "602", "700", "701", "702", "703", "800", "801", "900", "901", "904", "905", "906"],
  ...["1M", "2M", "3M", "4M", "5M", "7M", "8M", "9M", "10M", "11M", "12M", "13M"],
];
/** Lines diverted in the centre for the New Year concerts, on each of the three days. */
const CONCERTS = ["200", "201", "202", "208", "304", "305", "400", "501", "600", "703", "801", "901", "904", "905", "906"];
/** How the feed's ids for a school-day service start, e.g. "UTIL ESCOLAR:FLUXO 3 20261210". */
const SCHOOL_DAY = "UTIL ESCOLAR";

export const NOTICES: readonly Notice[] = [
  {
    id: "ferias-natal-2026",
    sourceUrl: "https://stcp.pt/pt/noticias/stcp-ajusta-horarios-durante-as-ferias-escolares-e-a-epoca-de-natal",
    publishedAt: "2026-12-16",
    text:
      "Horários de férias escolares de 16 de dezembro de 2026 a 4 de janeiro de 2027 em todas as linhas, exceto a 31 de dezembro (horário de sábado) e a 1 de janeiro (horário de feriado).",
    rules: [
      { from: "2026-12-16", until: "2027-01-04", exceptLines: GAIA, service: SCHOOL_DAY },
      { from: "2026-12-21", until: "2027-01-04", lines: GAIA, service: SCHOOL_DAY },
      // Christmas Eve runs as a Saturday: a weekday service after the small hours contradicts that.
      { from: "2026-12-24", until: "2026-12-24", service: "UTIL", startFrom: "05:00" },
      // An ordinary Saturday service knows nothing of the evening reduction.
      { from: "2026-12-24", until: "2026-12-24", service: "SABADO", callsAfter: "19:30" },
      { from: "2026-12-25", until: "2026-12-25", exceptLines: NIGHT, startBefore: "07:00" },
    ],
  },
  {
    id: "passagem-de-ano-2026",
    sourceUrl: "https://stcp.pt/pt/noticias/stcp-mobiliza-operacao-especial-para-assegurar-transporte-durante-toda-a-noite-de-ano-novo",
    publishedAt: "2026-12-28",
    text:
      "Passagem de ano: a 31 de dezembro há horário de sábado e a 1 de janeiro horário de feriado. " +
      "Das 18h00 de 31 de dezembro às 08h00 de 1 de janeiro, muitas linhas mudam de término no centro do Porto (lista na página da STCP) e o elétrico 22 não circula. " +
      "Das 21h00 às 00h30 há reforço nas linhas 600 (de 12 em 12 min), 701 e 702 (15), 501 e 502 (25), 200, 305, 602, 700, 800 e 801 (30). " +
      "Das 00h30 às 06h00 circulam as linhas 1M, 2M, 3M, 4M, 5M, 7M, 8M, 9M, 12M e 13M.",
    period: { from: "2026-12-31T18:00", until: "2027-01-01T08:00", uncertain: true, lines: NEW_YEAR },
    // Only where the feed has a weekday service for them. 26 December was a Saturday and the 27th a Sunday, which holidays share.
    days: [
      { date: "2026-12-31", as: "2026-12-26", service: "UTIL" },
      { date: "2027-01-01", as: "2026-12-27", service: "UTIL" },
    ],
  },
  {
    id: "concertos-ano-novo-2027-01-01",
    sourceUrl: "https://stcp.pt/pt/viajar/alteracoes-de-servico/alteracao-de-percurso-concertos-de-ano-novo-porto",
    publishedAt: "2026-12-30",
    text:
      "Concertos de Ano Novo no Porto: a 1 de janeiro, das 15h00 às 19h00, há desvios ou outros términos no centro nas linhas 200, 201, 202, 208, 304, 305, 400, 501, 600, 703, 801, 901, 904, 905 e 906. " +
      "Percursos na página da STCP.",
    period: { from: "2027-01-01T15:00", until: "2027-01-01T19:00", uncertain: true, lines: CONCERTS },
  },
  {
    id: "concertos-ano-novo-2027-01-02",
    sourceUrl: "https://stcp.pt/pt/viajar/alteracoes-de-servico/alteracao-de-percurso-concertos-de-ano-novo-porto",
    publishedAt: "2026-12-30",
    text:
      "Concertos de Ano Novo no Porto: a 2 de janeiro, das 16h00 às 21h00, há desvios ou outros términos no centro nas linhas 200, 201, 202, 207, 208, 300, 301, 304, 305, 400, 501, 600, 703, 801, 901, 904, 905 e 906; o elétrico 22 não circula. " +
      "Percursos na página da STCP.",
    period: { from: "2027-01-02T16:00", until: "2027-01-02T21:00", uncertain: true, lines: [...CONCERTS, "207", "300", "301"] },
  },
  {
    id: "concertos-ano-novo-2027-01-03",
    sourceUrl: "https://stcp.pt/pt/viajar/alteracoes-de-servico/alteracao-de-percurso-concertos-de-ano-novo-porto",
    publishedAt: "2026-12-30",
    text:
      "Concertos de Ano Novo no Porto: a 3 de janeiro, das 16h00 às 21h00, há desvios ou outros términos no centro nas linhas 200, 201, 202, 207, 208, 300, 301, 304, 305, 400, 501, 600, 703, 801, 901, 904, 905 e 906; o elétrico 22 não circula. " +
      "Percursos na página da STCP.",
    period: { from: "2027-01-03T16:00", until: "2027-01-03T21:00", uncertain: true, lines: [...CONCERTS, "207", "300", "301"] },
  },
];
