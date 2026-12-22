/**
 * Portuguese connecting words that names use inconsistently ("Estação de Rio Tinto" / "Rio Tinto (Estação)").
 * Articles (a, o, as, os) are kept: alone they are also letters in names like "Bloco A".
 */
const STOP_WORDS = new Set(["de", "da", "do", "das", "dos", "e"]);

/** Lowercase, accent-free, punctuation collapsed to single spaces, stop words dropped. */
export function normalize(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((w) => w && !STOP_WORDS.has(w))
    .join(" ");
}

/**
 * Scores how well `text` matches an already-normalized query (0 = no match).
 * exact 100 > whole-word prefix 85 > prefix 80 > every query word prefixes a word 60 > substring 50.
 */
export function scoreText(text: string, q: string): number {
  if (!q) return 0;
  const n = normalize(text);
  if (n === q) return 100;
  if (n.startsWith(q + " ")) return 85;
  if (n.startsWith(q)) return 80;
  const words = n.split(" ");
  if (q.split(" ").every((qw) => words.some((w) => w.startsWith(qw)))) return 60;
  if (n.includes(q)) return 50;
  return 0;
}

/** What STCP's stop names shorten, as `normalize` leaves it: "HOSP. S. JOÃO", "LGO. DA CRUZ", "S.RA DA PAZ". Longest first. */
const SHORT: readonly (readonly [RegExp, string])[] = (
  [
    ["n s(?:ra| ra)", "nossa senhora"],
    ["v n gaia", "vila nova gaia"],
    ["s to", "santo"],
    ["s ta", "santa"],
    ["s ra", "senhora"],
    ["l go", "largo"],
    ["c c", "centro comercial"],
    ["c saude", "centro saude"],
    ["b v", "bombeiros voluntarios"],
    ["s", "sao"],
    ["sto", "santo"],
    ["sta", "santa"],
    ["sra", "senhora"],
    ["sr", "senhor"],
    // "D. João", but not "Vila d'Este".
    ["d(?= [^aeiou])", "dom"],
    ["av", "avenida"],
    ["tv", "travessa"],
    ["pr|pca", "praca"],
    ["lgo|lg", "largo"],
    ["rot", "rotunda"],
    ["br", "bairro"],
    ["urb", "urbanizacao"],
    ["hosp", "hospital"],
    ["esc", "escola"],
    ["sec", "secundaria"],
    ["univ", "universidade"],
    ["freg", "freguesia"],
    ["mte", "monte"],
    ["dr", "doutor"],
    ["prof", "professor"],
    ["eng", "engenheiro"],
  ] as const
).map(([from, to]) => [new RegExp(`(?<![^ ])(?:${from})(?![^ ])`, "g"), to]);

/** `normalize`, with the usual abbreviations written out: "HOSP. S. JOÃO" and "Hospital São João" give the same. */
export function expand(s: string): string {
  let out = normalize(s.replace(/(?<!\p{L})D\./giu, "dom "));
  // "R." is a street only in front: "JOÃO R. CABRILHO".
  out = out.replace(/^r (?=.)/, "rua ");
  for (const [from, to] of SHORT) out = out.replace(from, to);
  return out;
}

/** Deterministic string order that does not depend on the host locale. */
export function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Line numbers as people read them: "1M" < "10M" < "200" < "ZC". */
export function cmpLineNumber(a: string, b: string): number {
  const n = (s: string) => Number(/^\d+/.exec(s)?.[0] ?? Infinity);
  return (n(a) === n(b) ? 0 : n(a) < n(b) ? -1 : 1) || cmp(a, b);
}
