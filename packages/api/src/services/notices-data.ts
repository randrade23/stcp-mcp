/**
 * What riders must know and the timetable feed may not reflect: special service days, strikes, closures. Reviewed by
 * hand. To add one: give the announcement's page as `sourceUrl` and say it in our own words in `text` (never copied,
 * at most 500 characters: transportai cuts longer ones) and the same in English in `textEn`, with the same limit. Then give a `period` for anything that lasts from one moment
 * to another: it shows until it ends and then disappears by itself, with nothing to deploy. Its `uncertain: true` marks
 * the calls inside it as ones that may not happen (`lines` limits that to some lines). Add `rules` only for what the
 * published timetable can contradict.
 */
import type { Notice } from "./notices.js";

/** The lines of Vila Nova de Gaia, whose schools break later. */
const GAIA = ["900", "901", "902", "903", "904", "905", "906", "907"];
/** The night lines announced for the early hours of 25 December. */
const NIGHT = ["1M", "3M", "4M", "5M", "7M", "10M"];
/** Lines whose central terminal moves on New Year's Eve, or (11M) a night line the announcement does not name. */
const NEW_YEAR = [
  ...["200", "201", "202", "207", "208", "300", "301", "302", "303", "304", "305", "400", "501", "600", "703", "801", "901", "904", "905", "906"],
  ...["1M", "2M", "3M", "4M", "5M", "7M", "8M", "9M", "10M", "11M", "12M", "13M"],
];
/** How the feed's ids for a school-day service start, e.g. "UTIL ESCOLAR:FLUXO 3 20261210". */
const SCHOOL_DAY = "UTIL ESCOLAR";

export const NOTICES: readonly Notice[] = [
  {
    id: "ferias-natal-2026",
    sourceUrl: "https://stcp.pt/pt/noticias/stcp-ajusta-horarios-durante-as-ferias-escolares-e-a-epoca-de-natal",
    publishedAt: "2026-12-16",
    text:
      "Horários de férias escolares de 16 de dezembro de 2026 a 4 de janeiro de 2027 em todas as linhas; nas linhas 900 a 907 (Vila Nova de Gaia) só a partir de 21 de dezembro. " +
      "24 de dezembro: madrugada normal, durante o dia horário de sábado, serviço reduzido progressivamente a partir das 19h30 e, depois das 21h00, só as linhas 200, 204, 205, 305, 500, 502, 600, 602, 700, 701, 702, 800, 801, 901 e 905. " +
      "25 de dezembro: de madrugada só as linhas 1M, 3M, 4M, 5M, 7M e 10M; de dia horário de domingo e feriado, com as primeiras viagens a partir das 07h00.",
    textEn:
      "School holiday timetables from 16 December 2026 to 4 January 2027 on all lines; on lines 900 to 907 (Vila Nova de Gaia) only from 21 December. " +
      "24 December: normal night service, Saturday timetable by day, fewer buses from 19:30 and, after 21:00, only lines 200, 204, 205, 305, 500, 502, 600, 602, 700, 701, 702, 800, 801, 901 and 905. " +
      "25 December: overnight only lines 1M, 3M, 4M, 5M, 7M and 10M; by day the Sunday and holiday timetable, with first trips from 07:00.",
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
      "Passagem de ano: das 18h00 de 31 de dezembro às 08h00 de 1 de janeiro, muitas linhas mudam de término no centro do Porto (lista na página da STCP). " +
      "Das 21h00 às 00h30 há reforço nas linhas 600 (de 12 em 12 min), 701 e 702 (15), 501 e 502 (25), 200, 305, 602, 700, 800 e 801 (30). " +
      "Das 00h30 às 06h00 circulam as linhas 1M, 2M, 3M, 4M, 5M, 7M, 8M, 9M, 12M e 13M. " +
      "Elétricos 1 e 18 no horário habitual; o 22 termina mais cedo, sem hora indicada.",
    textEn:
      "New Year's Eve: from 18:00 on 31 December to 08:00 on 1 January, many lines end at a different stop in central Porto (list on STCP's page). " +
      "From 21:00 to 00:30 there are more buses on lines 600 (every 12 min), 701 and 702 (15), 501 and 502 (25), 200, 305, 602, 700, 800 and 801 (30). " +
      "From 00:30 to 06:00, lines 1M, 2M, 3M, 4M, 5M, 7M, 8M, 9M, 12M and 13M run. " +
      "Trams 1 and 18 run as usual; 22 ends early, no time given.",
    period: { from: "2026-12-31T18:00", until: "2027-01-01T08:00", uncertain: true, lines: NEW_YEAR },
  },
];
