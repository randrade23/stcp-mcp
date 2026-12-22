/**
 * The operator's announcements of special service days that the timetable feed does not know about. Reviewed by hand;
 * see docs/data-sources.md ("Service notices") for how to add one. `text` is in our own words, never copied.
 */
import type { Notice } from "./notices.js";

export const NOTICES: readonly Notice[] = [
  {
    id: "natal-2026",
    sourceUrl: "https://www.metrodoporto.pt/pages/630?news_id=665",
    publishedAt: "2026-12-21",
    text:
      "Natal 2026: a 24 de dezembro o STCP fecha mais cedo, ficando encerrado às 21h00, com as últimas viagens a saírem dos términos entre as 20h00 e as 20h25. " +
      "A 25 de dezembro o serviço só começa por volta das 09h00 (primeiras partidas às 08h36 da Póvoa de Varzim e às 09h10 do Aeroporto) e segue o horário de feriado. " +
      "As horas listadas vêm do horário de feriado e podem não coincidir com as primeiras partidas anunciadas.",
    rules: [
      { serviceDate: "2026-12-24", lastStart: "20:25", uncertain: { startFrom: "20:00", callsAfter: "21:00" } },
      // 5782 is Aeroporto.
      { serviceDate: "2026-12-25", firstStart: "08:36", stops: { "5782": { firstStart: "09:10" } }, uncertain: { startBefore: "09:10" } },
    ],
  },
];
